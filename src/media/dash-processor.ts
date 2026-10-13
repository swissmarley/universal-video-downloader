/**
 * Turns a DASH manifest into a StreamPlan, or explains precisely why it cannot.
 *
 * DASH and HLS with fragmented-MP4 (CMAF) segments describe the same thing in two
 * notations: an initialisation segment followed by media segments. So a representation's
 * addressing (SegmentTemplate, SegmentList or SegmentBase) is expanded into the same
 * segment list an HLS playlist would give, and the rest of the pipeline is shared.
 */
import { UvdError } from '../shared/errors';
import type { QualityPreference } from '../shared/types';
import { checkFetchAllowed, parseHttpUrl } from '../shared/url-utils';
import { expandTemplate, type MpdManifest, type MpdPeriod, type MpdRepresentation } from './dash-parser';
import { bestDashAudio, chooseDefaultFormat, formatsForDash } from './format-selector';
import type { ByteRange } from './hls-parser';
import { locateTopLevelBoxes, parseSidx } from './isobmff';
import type { PlanInit, PlanSegment, StreamPlan, TrackPlan } from './stream-plan';
import { MAX_PLAN_SEGMENTS } from './hls-processor';

export type RangeFetcher = (url: string, range: ByteRange) => Promise<Uint8Array>;

const SIDX_PROBE_BYTES = 128 * 1024;

/** Representations of the first period that this pipeline can remux (ISO BMFF only). */
export function selectableRepresentations(manifest: MpdManifest): { video: MpdRepresentation[]; audio: MpdRepresentation[]; skippedWebm: number } {
  const period = manifest.periods[0];
  const video: MpdRepresentation[] = [];
  const audio: MpdRepresentation[] = [];
  let skippedWebm = 0;
  for (const rep of period?.representations ?? []) {
    if (/webm|matroska/i.test(rep.mimeType)) {
      if (rep.contentType === 'video' || rep.contentType === 'audio') skippedWebm++;
      continue;
    }
    if (rep.contentType === 'video') video.push(rep);
    else if (rep.contentType === 'audio') audio.push(rep);
  }
  return { video, audio, skippedWebm };
}

function resolveAgainst(base: string, relative: string | undefined, pageUrl: string | undefined): string {
  const url = relative === undefined || relative === '' ? parseHttpUrl(base) : parseHttpUrl(relative, base);
  if (!url) throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH manifest contains an invalid segment address.' });
  const check = checkFetchAllowed(url.href, pageUrl);
  if (!check.ok) throw new UvdError(check.code, { message: `A stream segment points to an address that is not allowed. ${check.message}` });
  return url.href;
}

function withInit(segments: PlanSegment[], init: PlanInit | undefined): PlanSegment[] {
  if (init && segments[0]) segments[0].init = init;
  return segments;
}

function guardCount(count: number): void {
  if (!Number.isFinite(count) || count < 0) {
    throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH manifest does not say how many segments the stream has.' });
  }
  if (count > MAX_PLAN_SEGMENTS) throw new UvdError('TOO_LARGE');
}

export interface DashTrackDeps {
  pageUrl: string | undefined;
  fetchRange: RangeFetcher;
  /** Fallback duration (seconds) when the period does not declare one. */
  presentationDuration?: number;
}

export async function representationToTrack(rep: MpdRepresentation, period: MpdPeriod, deps: DashTrackDeps): Promise<TrackPlan> {
  const periodDuration = period.duration ?? deps.presentationDuration;
  const { pageUrl } = deps;
  const vars = { representationId: rep.id, bandwidth: rep.bandwidth };
  const addressing = rep.addressing;

  if (addressing.type === 'template') {
    const template = addressing.template;
    if (!template.media) throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH SegmentTemplate has no media address.' });
    const init: PlanInit | undefined = template.initialization
      ? { url: resolveAgainst(rep.baseUrl, expandTemplate(template.initialization, vars), pageUrl) }
      : undefined;
    const segments: PlanSegment[] = [];
    const push = (number: number, time: number, durationUnits: number) => {
      guardCount(segments.length + 1);
      segments.push({
        url: resolveAgainst(rep.baseUrl, expandTemplate(template.media!, { ...vars, number, time }), pageUrl),
        duration: durationUnits / template.timescale,
      });
    };

    if (template.timeline && template.timeline.length > 0) {
      let time = 0;
      let number = template.startNumber;
      const periodEnd = periodDuration !== undefined ? periodDuration * template.timescale : undefined;
      for (const entry of template.timeline) {
        if (entry.t !== undefined) time = entry.t;
        let repeat = entry.r;
        if (repeat < 0) {
          // "Repeat until the end of the period."
          repeat = periodEnd !== undefined ? Math.max(0, Math.ceil((periodEnd - time) / entry.d - 1e-9) - 1) : 0;
        }
        guardCount(segments.length + repeat + 1);
        for (let i = 0; i <= repeat; i++) {
          push(number, time, entry.d);
          time += entry.d;
          number++;
        }
      }
    } else if (template.duration) {
      let count: number;
      if (template.endNumber !== undefined) count = template.endNumber - template.startNumber + 1;
      else if (periodDuration !== undefined) count = Math.ceil((periodDuration * template.timescale) / template.duration - 1e-9);
      else count = NaN;
      guardCount(count);
      for (let i = 0; i < count; i++) push(template.startNumber + i, i * template.duration, template.duration);
    } else {
      throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH SegmentTemplate has neither a duration nor a timeline.' });
    }
    if (segments.length === 0) throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH representation lists no segments.' });
    return { segments: withInit(segments, init) };
  }

  if (addressing.type === 'list') {
    const list = addressing.list;
    guardCount(list.segments.length);
    if (list.segments.length === 0) throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH SegmentList is empty.' });
    const each = list.duration ? list.duration / list.timescale : (periodDuration ?? 0) / list.segments.length;
    const init: PlanInit | undefined = list.initialization
      ? { url: resolveAgainst(rep.baseUrl, list.initialization.url, pageUrl), ...(list.initialization.range ? { byteRange: list.initialization.range } : {}) }
      : undefined;
    const segments = list.segments.map((segment): PlanSegment => {
      const planned: PlanSegment = { url: resolveAgainst(rep.baseUrl, segment.url, pageUrl), duration: each };
      if (segment.range) planned.byteRange = segment.range;
      return planned;
    });
    return { segments: withInit(segments, init) };
  }

  // SegmentBase or a bare BaseURL: the representation is a single file.
  const url = resolveAgainst(rep.baseUrl, undefined, pageUrl);
  const wholeFile: TrackPlan = { segments: [{ url, duration: periodDuration ?? 0 }] };
  if (addressing.type === 'file') return wholeFile;

  const base = addressing.base;
  let indexOffset: number | undefined;
  let sidxBytes: Uint8Array | undefined;
  if (base.indexRange) {
    indexOffset = base.indexRange.offset;
    sidxBytes = await deps.fetchRange(url, base.indexRange);
  } else {
    // No index range declared: look for the sidx box near the start of the file.
    const prefix = await deps.fetchRange(url, { offset: 0, length: SIDX_PROBE_BYTES });
    const sidxBox = locateTopLevelBoxes(prefix).find((box) => box.type === 'sidx');
    if (sidxBox && sidxBox.offset + sidxBox.size <= prefix.byteLength) {
      indexOffset = sidxBox.offset;
      sidxBytes = prefix.subarray(sidxBox.offset, sidxBox.offset + sidxBox.size);
    }
  }
  const sidx = sidxBytes ? parseSidx(sidxBytes, 0) : null;
  if (!sidx || indexOffset === undefined || sidx.references.length === 0 || sidx.references.some((ref) => ref.referencesIndex)) {
    // No usable (or a hierarchical) index: read the file as one self-initialising unit.
    return wholeFile;
  }
  guardCount(sidx.references.length);

  const initRange = base.initialization?.range ?? { offset: 0, length: indexOffset };
  const init: PlanInit = { url: resolveAgainst(rep.baseUrl, base.initialization?.url, pageUrl), byteRange: initRange };
  let offset = indexOffset + sidx.boxSize + sidx.firstOffset;
  const segments = sidx.references.map((ref): PlanSegment => {
    const planned: PlanSegment = { url, duration: ref.duration, byteRange: { offset, length: ref.size } };
    offset += ref.size;
    return planned;
  });
  return { segments: withInit(segments, init) };
}

/** Throws LIVE, PROTECTED or UNSUPPORTED_FORMAT for manifests this pipeline must refuse. */
export function assertDownloadableManifest(manifest: MpdManifest): void {
  if (manifest.type === 'dynamic') throw new UvdError('LIVE');
  if (manifest.periods.length > 1) {
    throw new UvdError('UNSUPPORTED_FORMAT', {
      message: `This DASH stream is split into ${manifest.periods.length} periods, which is not supported.`,
      suggestion: 'Multi-period streams (often used for inserted clips) cannot be assembled yet.',
    });
  }
}

export interface DashPlanRequest {
  manifest: MpdManifest;
  videoId?: string;
  audioId?: string;
  pageUrl: string | undefined;
  preferredQuality: QualityPreference;
  fetchRange: RangeFetcher;
}

export async function planDashDownload(request: DashPlanRequest): Promise<StreamPlan> {
  const { manifest } = request;
  assertDownloadableManifest(manifest);
  const period = manifest.periods[0]!;
  const selectable = selectableRepresentations(manifest);
  const { skippedWebm } = selectable;
  // Prefer tracks in the clear; if every track of a kind is protected the check below refuses.
  const preferClear = (reps: MpdRepresentation[]) => (reps.some((rep) => !rep.isProtected) ? reps.filter((rep) => !rep.isProtected) : reps);
  const video = preferClear(selectable.video);
  const audio = preferClear(selectable.audio);
  const warnings = [...manifest.warnings];

  if (video.length === 0 && audio.length === 0) {
    if (skippedWebm > 0) {
      throw new UvdError('UNSUPPORTED_FORMAT', { message: 'This DASH stream only offers WebM tracks, which cannot be assembled into MP4 by this extension.' });
    }
    throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH manifest lists no audio or video tracks.' });
  }

  let videoRep = request.videoId !== undefined ? video.find((rep) => rep.id === request.videoId) : undefined;
  let audioRep = request.audioId !== undefined ? audio.find((rep) => rep.id === request.audioId) : undefined;
  if (!videoRep && !(request.videoId === undefined && request.audioId !== undefined && video.length === 0)) {
    const formats = formatsForDash(video, audio);
    const chosen = formats.find((format) => format.id === chooseDefaultFormat(formats, request.preferredQuality)) ?? formats[0];
    videoRep = video.find((rep) => rep.id === chosen?.dashVideoId) ?? video[0];
    audioRep ??= audio.find((rep) => rep.id === chosen?.dashAudioId);
  }
  audioRep ??= bestDashAudio(audio);

  for (const rep of [videoRep, audioRep]) {
    if (rep?.isProtected) {
      throw new UvdError('PROTECTED', { detail: `ContentProtection: ${rep.protectionSchemes.join(', ')}` });
    }
  }

  const deps: DashTrackDeps = { pageUrl: request.pageUrl, fetchRange: request.fetchRange, presentationDuration: manifest.duration };
  const plan: StreamPlan = {
    protocol: 'dash',
    duration: period.duration ?? manifest.duration ?? 0,
    bandwidth: (videoRep?.bandwidth ?? 0) + (audioRep?.bandwidth ?? 0),
    warnings,
  };
  if (videoRep) {
    plan.video = await representationToTrack(videoRep, period, deps);
    if (videoRep.width) plan.width = videoRep.width;
    if (videoRep.height) plan.height = videoRep.height;
  }
  if (audioRep) plan.audio = await representationToTrack(audioRep, period, deps);
  if (videoRep && !audioRep) warnings.push('This stream has no audio track.');
  if (audio.length > 1 && audioRep) warnings.push('Only one audio track is included.');
  if (period.representations.some((rep) => rep.contentType === 'text')) warnings.push('Subtitles are not included in the download.');
  return plan;
}
