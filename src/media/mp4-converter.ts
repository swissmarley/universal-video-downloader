/**
 * Produces MP4 files, using Mediabunny for demuxing and muxing.
 *
 *  - {@link remuxPlanToMp4}: fetches the segments of a StreamPlan (HLS or DASH) and writes
 *    them into one MP4. Encoded audio and video are copied; nothing is re-encoded.
 *  - {@link convertFileToMp4}: repackages a complete non-MP4 file (WebM, MOV, MKV…) as MP4.
 *    By default tracks are copied untouched (MP4 can carry every codec the library reads).
 *    On request, tracks that are not H.264 / AAC are re-encoded through WebCodecs so the
 *    result plays in every player; tracks already in those codecs are still copied.
 *
 * Output is streamed to the provided writable in position-addressed chunks as it is
 * produced. Neither the source nor the result is ever held in memory as a whole.
 *
 * This module is environment-neutral: the offscreen document runs it against OPFS, and
 * the test suite runs the same code under Node against a file.
 */
import {
  BufferSource,
  Conversion,
  ConversionCanceledError,
  CustomPathedSource,
  HLS_FORMATS,
  Input,
  InputDisposedError,
  Logging,
  LogLevel,
  MATROSKA,
  MP4,
  MPEG_TS,
  Mp4OutputFormat,
  OGG,
  Output,
  QTFF,
  QUALITY_HIGH,
  StreamTarget,
  UrlSource,
  WEBM,
  type InputTrack,
  type MediaCodec,
  type StreamTargetChunk,
} from 'mediabunny';
import { codeForHttpStatus, UvdError, type ErrorCode } from '../shared/errors';
import { createLogger } from '../shared/logger';
import { buildVirtualPlaylists, type StreamPlan } from './stream-plan';

const log = createLogger('converter');

export type OutputChunk = StreamTargetChunk;

export interface ConvertProgress {
  /** 0..1 */
  fraction: number;
  /** Seconds of media processed so far. */
  processedSeconds: number;
}

export interface ConvertDeps {
  /** Policy-enforcing fetch that rejects non-2xx responses (see safe-fetch's createStrictFetch). */
  fetchImpl: typeof fetch;
  /** Receives the output as position-addressed chunks. Closed when the file is complete. */
  writable: WritableStream<OutputChunk>;
  signal?: AbortSignal;
  onProgress?: (progress: ConvertProgress) => void;
}

export interface TrackOutcome {
  type: 'video' | 'audio';
  codec: string;
  action: 'copied' | 'transcoded';
}

export interface ConversionSummary {
  tracks: TrackOutcome[];
  /** True when at least one track was re-encoded. */
  reencoded: boolean;
  hasVideo: boolean;
  hasAudio: boolean;
  warnings: string[];
}

const CODEC_NAMES: Record<string, string> = {
  avc: 'H.264',
  hevc: 'H.265',
  vp8: 'VP8',
  vp9: 'VP9',
  av1: 'AV1',
  prores: 'ProRes',
  aac: 'AAC',
  opus: 'Opus',
  mp3: 'MP3',
  vorbis: 'Vorbis',
  flac: 'FLAC',
  ac3: 'AC-3',
  eac3: 'E-AC-3',
  dts: 'DTS',
};

/** Codecs that essentially every MP4 player handles. Others are valid in MP4 but less portable. */
const WIDELY_PLAYABLE = new Set(['avc', 'hevc', 'aac', 'mp3']);

export function codecName(codec: string | null | undefined): string {
  if (!codec) return 'an unknown codec';
  return CODEC_NAMES[codec] ?? codec.toUpperCase();
}

let libraryLogsRouted = false;

/** Mediabunny logs errors with raw URLs; silence its console output and route it through our redacting logger. */
function routeLibraryLogs(): void {
  if (libraryLogsRouted) return;
  libraryLogsRouted = true;
  Logging.level = LogLevel.Silent;
  Logging.on('error', (args) => log.debug('library error', ...args));
  Logging.on('warn', (args) => log.debug('library warning', ...args));
}

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['NETWORK', 'TIMEOUT', 'HTTP_STATUS']);
const MAX_ATTEMPTS = 3;

/** Retry transient failures a few times with backoff; give up immediately on definitive ones. */
export function retryDelay(previousAttempts: number, error: unknown): number | null {
  if (error instanceof DOMException && error.name === 'AbortError') return null;
  if (error instanceof UvdError && !RETRYABLE.has(error.code)) return null;
  if (previousAttempts >= MAX_ATTEMPTS) return null;
  return Math.min(4, 0.5 * 2 ** (previousAttempts - 1));
}

interface Unhandled {
  error?: unknown;
}

function mapError(error: unknown, unhandled: Unhandled, signal?: AbortSignal): UvdError {
  if (signal?.aborted || error instanceof ConversionCanceledError || error instanceof InputDisposedError) {
    return new UvdError('CANCELLED', { cause: error });
  }
  if (error instanceof DOMException && error.name === 'AbortError') return new UvdError('CANCELLED', { cause: error });
  if (error instanceof UvdError) return error;
  if (unhandled.error instanceof UvdError) return unhandled.error;
  if (error instanceof DOMException && (error.name === 'QuotaExceededError' || error.name === 'NoModificationAllowedError' || error.name === 'InvalidStateError')) {
    return new UvdError('DISK', { detail: error.message, cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  const status = /Error fetching .*?: (\d{3})\b/.exec(message);
  if (status) return new UvdError(codeForHttpStatus(Number(status[1])), { detail: `HTTP ${status[1]}`, cause: error });
  return new UvdError('CONVERSION_FAILED', { detail: message, cause: error });
}

/** Codecs a re-encoding conversion produces. */
export const COMPATIBLE_TARGETS = { video: 'avc', audio: 'aac' } as const;

function describeDiscard(reason: string, codec: string | null, reencoding: boolean): string {
  const name = codecName(codec);
  switch (reason) {
    case 'unknown_source_codec':
      return 'uses a codec this extension does not recognise';
    case 'undecodable_source_codec':
      return `uses ${name}, which this browser cannot decode in order to re-encode it`;
    case 'no_encodable_target_codec':
      return `uses ${name}, and this browser has no encoder available to convert it`;
    case 'cannot_copy':
      return reencoding ? `uses ${name}, which could neither be copied nor re-encoded` : `uses ${name}, which cannot be copied into MP4 as it is`;
    default:
      return `could not be included (${reason})`;
  }
}

async function runConversion(
  input: Input,
  deps: ConvertDeps,
  options: { tracks: 'primary' | 'all'; reencode: boolean; unhandled: Unhandled },
): Promise<ConversionSummary> {
  routeLibraryLogs();
  const { unhandled } = options;
  if (deps.signal?.aborted) throw new UvdError('CANCELLED');

  const format = new Mp4OutputFormat({ fastStart: false });
  const output = new Output({ format, target: new StreamTarget(deps.writable) });
  const supported = new Set<MediaCodec>(format.getSupportedCodecs());
  const warnings: string[] = [];
  const { reencode } = options;

  let conversion: Conversion;
  try {
    conversion = await Conversion.init({
      input,
      output,
      tracks: options.tracks,
      // Re-encoding asks for H.264 + AAC, track by track. A track that already uses the
      // target codec gets no options at all: any option (even a matching codec with a
      // quality) would make the library re-encode it, and copying is lossless.
      ...(reencode
        ? {
            video: async (track: InputTrack) => ((await track.getCodec()) === COMPATIBLE_TARGETS.video ? {} : { codec: COMPATIBLE_TARGETS.video, bitrate: QUALITY_HIGH }),
            audio: async (track: InputTrack) => ((await track.getCodec()) === COMPATIBLE_TARGETS.audio ? {} : { codec: COMPATIBLE_TARGETS.audio, bitrate: QUALITY_HIGH }),
          }
        : {}),
      // shiftTolerance: streams rarely start at exactly t=0. Allowing the timeline to be
      // shifted keeps the copy path available; audio/video sync is preserved regardless.
      copy: { mode: reencode ? 'preferred' : 'forced', shiftTolerance: Infinity },
      showWarnings: false,
    });
  } catch (error) {
    throw mapError(error, unhandled, deps.signal);
  }

  const utilized = conversion.utilizedTracks;
  const utilizedTypes = new Set(utilized.map((track) => track.type));
  const hardReasons = new Set(['unknown_source_codec', 'undecodable_source_codec', 'no_encodable_target_codec', 'cannot_copy']);
  const fatal: string[] = [];
  for (const discarded of conversion.discardedTracks) {
    const { track, reason } = discarded;
    if (track.type !== 'video' && track.type !== 'audio') {
      warnings.push(`A ${track.type} track was not included.`);
      continue;
    }
    if (!hardReasons.has(reason)) continue;
    const codec = await track.getCodec().catch(() => null);
    const text = `The ${track.type} track ${describeDiscard(reason, codec, reencode)}.`;
    // Dropping the only video or the only audio track would silently produce a broken result.
    if (!utilizedTypes.has(track.type)) fatal.push(text);
    else warnings.push(`An additional ${track.type} track was left out: it ${describeDiscard(reason, codec, reencode)}.`);
  }
  if (fatal.length > 0 || !conversion.isValid || utilized.length === 0) {
    await output.cancel().catch(() => {});
    throw new UvdError('UNSUPPORTED_CODEC', {
      message: fatal.length > 0 ? fatal.join(' ') : 'None of the tracks in this media can be placed in an MP4 file.',
      detail: conversion.discardedTracks.map((d) => `${d.track.type}:${d.reason}`).join(', '),
    });
  }

  const tracks: TrackOutcome[] = [];
  for (const track of utilized as InputTrack[]) {
    if (track.type !== 'video' && track.type !== 'audio') continue;
    const codec = await track.getCodec().catch(() => null);
    const target = reencode ? COMPATIBLE_TARGETS[track.type] : undefined;
    // A track is copied when no other codec was asked for and MP4 can carry it.
    const action = (target === undefined || codec === target) && codec !== null && supported.has(codec) ? 'copied' : 'transcoded';
    tracks.push({ type: track.type, codec: action === 'copied' ? codecName(codec) : codecName(target ?? null), action });
    if (action === 'copied' && codec && !WIDELY_PLAYABLE.has(codec)) {
      warnings.push(
        `The ${track.type} is ${codecName(codec)} inside MP4. That is valid and plays in Chrome, Firefox and VLC, but some players (for example QuickTime) do not support it.`,
      );
    }
    if (action === 'transcoded') {
      warnings.push(`The ${track.type} track was re-encoded from ${codecName(codec)} to ${codecName(target ?? null)}; this loses a little quality.`);
    }
  }

  conversion.onProgress = (fraction, processedSeconds) => {
    deps.onProgress?.({ fraction: Math.min(1, Math.max(0, fraction)), processedSeconds });
  };
  const onAbort = () => {
    void conversion.cancel().catch(() => {});
  };
  deps.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await conversion.execute();
  } catch (error) {
    await output.cancel().catch(() => {});
    throw mapError(error, unhandled, deps.signal);
  } finally {
    deps.signal?.removeEventListener('abort', onAbort);
  }
  if (deps.signal?.aborted) throw new UvdError('CANCELLED');

  return {
    tracks,
    reencoded: tracks.some((track) => track.action === 'transcoded'),
    hasVideo: tracks.some((track) => track.type === 'video'),
    hasAudio: tracks.some((track) => track.type === 'audio'),
    warnings,
  };
}

const SEGMENT_CACHE_BYTES = 32 * 1024 * 1024;
const FILE_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Fetches and remuxes a planned stream into MP4. Tracks are always copied, never
 * re-encoded: if a codec cannot be carried by MP4 the job fails with an explanation.
 */
export async function remuxPlanToMp4(plan: StreamPlan, deps: ConvertDeps): Promise<ConversionSummary> {
  const virtual = buildVirtualPlaylists(plan);
  const encoder = new TextEncoder();
  const unhandled: Unhandled = {};

  const source = new CustomPathedSource(virtual.rootPath, (request) => {
    const playlist = virtual.files.get(request.path);
    if (playlist !== undefined) return new BufferSource(encoder.encode(playlist));
    if (!virtual.allowedUrls.has(request.path)) {
      // Defence in depth: the playlists were generated by us, so this should be unreachable.
      throw new UvdError('UNSAFE_URL', { message: 'The stream tried to load a resource that is not part of its validated plan.' });
    }
    return new UrlSource(request.path, {
      fetchFn: deps.fetchImpl,
      getRetryDelay: retryDelay,
      maxCacheSize: SEGMENT_CACHE_BYTES,
      handleUnhandledError: (error) => {
        unhandled.error ??= error;
      },
    });
  });

  const input = new Input({ formats: HLS_FORMATS, source, formatOptions: { hls: { offsetTimestampsByDateTime: false } } });
  try {
    const summary = await runConversion(input, deps, { tracks: 'primary', reencode: false, unhandled });
    summary.warnings.unshift(...plan.warnings);
    if (plan.video && !summary.hasVideo) {
      throw new UvdError('CONVERSION_FAILED', { message: 'The stream was read, but no video track could be recovered from it.' });
    }
    return summary;
  } catch (error) {
    const mapped = mapError(error, unhandled, deps.signal);
    // A segment that is gone means the stream can no longer be completed.
    if (mapped.code === 'NOT_FOUND' || mapped.code === 'EXPIRED') {
      throw new UvdError('MISSING_SEGMENTS', { detail: mapped.detail, cause: mapped });
    }
    throw mapped;
  } finally {
    input.dispose();
  }
}

/**
 * Repackages a complete media file as MP4. HLS is deliberately not among the accepted
 * formats, so a URL that turns out to be a playlist can never make the library follow
 * unvalidated references.
 */
export async function convertFileToMp4(url: string, deps: ConvertDeps, options: { reencode: boolean }): Promise<ConversionSummary> {
  const unhandled: Unhandled = {};
  const source = new UrlSource(url, {
    fetchFn: deps.fetchImpl,
    getRetryDelay: retryDelay,
    maxCacheSize: FILE_CACHE_BYTES,
    handleUnhandledError: (error) => {
      unhandled.error ??= error;
    },
  });
  const input = new Input({ formats: [MP4, QTFF, WEBM, MATROSKA, OGG, MPEG_TS], source });
  try {
    let readable: boolean;
    try {
      readable = await input.canRead();
    } catch (error) {
      throw mapError(error, unhandled, deps.signal);
    }
    if (!readable) {
      throw new UvdError('UNSUPPORTED_FORMAT', {
        message: 'The file is not in a media format this extension can convert.',
        suggestion: 'Download the original format instead.',
      });
    }
    return await runConversion(input, deps, { tracks: 'all', reencode: options.reencode, unhandled });
  } finally {
    input.dispose();
  }
}

/** One-line description of what a conversion did, for the task's outcome text. */
export function describeOutcome(summary: ConversionSummary, source: 'stream' | 'file'): string {
  const parts = summary.tracks.map((track) => `${track.codec} ${track.type}`);
  const list = parts.length > 0 ? parts.join(' + ') : 'media';
  if (summary.reencoded) {
    const copied = summary.tracks.filter((t) => t.action === 'copied').map((t) => t.type);
    const tail = copied.length > 0 ? ` (${copied.join(' and ')} copied unchanged)` : '';
    return `Re-encoded to MP4 as ${list}${tail}.`;
  }
  return source === 'stream'
    ? `Assembled ${list} into MP4 without re-encoding.`
    : `Repackaged ${list} into MP4 without re-encoding.`;
}
