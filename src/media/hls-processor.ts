/**
 * Turns an HLS playlist into a StreamPlan, or explains precisely why it cannot.
 *
 * Only finite, unencrypted streams are planned. Anything else is refused here, before a
 * single segment is requested: live playlists, AES-128 encryption, sample encryption and
 * DRM key formats. Nothing in this extension decrypts media.
 */
import { UvdError } from '../shared/errors';
import type { QualityPreference } from '../shared/types';
import { checkFetchAllowed } from '../shared/url-utils';
import { chooseDefaultFormat, formatsForHlsMaster } from './format-selector';
import {
  defaultAudioRendition,
  isDrmKey,
  parseHlsPlaylist,
  type HlsKey,
  type HlsMasterPlaylist,
  type HlsMediaPlaylist,
  type HlsVariant,
} from './hls-parser';
import type { PlanSegment, StreamPlan, TrackPlan } from './stream-plan';

export type PlaylistFetcher = (url: string) => Promise<{ text: string; finalUrl: string }>;

export const MAX_PLAN_SEGMENTS = 50_000;

/** Throws PROTECTED or ENCRYPTED when any key is present. */
export function assertNotEncrypted(keys: readonly HlsKey[]): void {
  if (keys.length === 0) return;
  if (keys.some(isDrmKey)) {
    throw new UvdError('PROTECTED', { detail: `Key methods: ${keys.map((k) => `${k.method}${k.keyFormat ? `/${k.keyFormat}` : ''}`).join(', ')}` });
  }
  throw new UvdError('ENCRYPTED', {
    message: `This stream is encrypted (${keys.map((k) => k.method).join(', ')}) and cannot be downloaded.`,
    detail: 'The playlist declares EXT-X-KEY.',
  });
}

/** Checks that a media playlist is a finite, clear, complete stream. */
export function assertDownloadableMedia(media: HlsMediaPlaylist): void {
  assertNotEncrypted(media.keys);
  if (!media.endList) throw new UvdError('LIVE');
  if (media.iFramesOnly) {
    throw new UvdError('UNSUPPORTED_FORMAT', { message: 'This playlist only contains key frames (a trick-play track), not the full video.' });
  }
  if (media.segments.length === 0) {
    throw new UvdError('MALFORMED_MANIFEST', { message: 'The HLS playlist lists no media segments.' });
  }
  if (media.segments.length > MAX_PLAN_SEGMENTS) throw new UvdError('TOO_LARGE');
  const gaps = media.segments.filter((segment) => segment.gap).length;
  if (gaps > 0) {
    throw new UvdError('MISSING_SEGMENTS', { message: `The playlist marks ${gaps} segment(s) as unavailable, so a complete file cannot be produced.` });
  }
}

/** Converts a validated media playlist into a track, checking every URL against the policy. */
export function mediaPlaylistToTrack(media: HlsMediaPlaylist, pageUrl: string | undefined): TrackPlan {
  assertDownloadableMedia(media);
  const allow = (url: string) => {
    const check = checkFetchAllowed(url, pageUrl);
    if (!check.ok) throw new UvdError(check.code, { message: `A stream segment points to an address that is not allowed. ${check.message}` });
  };
  const segments: PlanSegment[] = media.segments.map((segment) => {
    allow(segment.url);
    const planned: PlanSegment = { url: segment.url, duration: segment.duration };
    if (segment.byteRange) planned.byteRange = segment.byteRange;
    if (segment.map) {
      allow(segment.map.url);
      planned.init = segment.map.byteRange ? { url: segment.map.url, byteRange: segment.map.byteRange } : { url: segment.map.url };
    }
    if (segment.discontinuity) planned.discontinuity = true;
    return planned;
  });
  return { segments };
}

/** Resolves which variant a selection refers to; -1 (or an invalid index) means "use the preference". */
export function selectVariant(master: HlsMasterPlaylist, variantIndex: number, preference: QualityPreference): { variant: HlsVariant; index: number } {
  if (master.variants.length === 0) {
    throw new UvdError('UNSUPPORTED_FORMAT', { message: 'The HLS master playlist only lists trick-play (I-frame) streams.' });
  }
  const explicit = variantIndex >= 0 ? master.variants[variantIndex] : undefined;
  if (explicit) return { variant: explicit, index: variantIndex };
  const formats = formatsForHlsMaster(master);
  const chosenId = chooseDefaultFormat(formats, preference);
  const chosen = formats.find((format) => format.id === chosenId) ?? formats[0];
  const index = chosen?.hlsVariantIndex ?? 0;
  return { variant: master.variants[index] ?? master.variants[0]!, index };
}

export interface HlsPlanRequest {
  manifestUrl: string;
  /** Index into the master's variant list, or -1 to choose by preference. */
  variantIndex: number;
  pageUrl: string | undefined;
  preferredQuality: QualityPreference;
  fetchText: PlaylistFetcher;
}

async function loadMedia(url: string, fetchText: PlaylistFetcher, what: string): Promise<HlsMediaPlaylist> {
  const { text, finalUrl } = await fetchText(url);
  const parsed = parseHlsPlaylist(text, finalUrl);
  if (parsed.kind !== 'media') {
    throw new UvdError('MALFORMED_MANIFEST', { message: `The ${what} playlist is not a media playlist.` });
  }
  return parsed;
}

export async function planHlsDownload(request: HlsPlanRequest): Promise<StreamPlan> {
  const { text, finalUrl } = await request.fetchText(request.manifestUrl);
  const root = parseHlsPlaylist(text, finalUrl);
  const warnings = [...root.warnings];

  if (root.kind === 'media') {
    const video = mediaPlaylistToTrack(root, request.pageUrl);
    if (root.hasDiscontinuity) warnings.push('The stream has discontinuities (for example inserted clips); timestamps are stitched together.');
    return { protocol: 'hls', video, duration: root.totalDuration, warnings };
  }

  assertNotEncrypted(root.sessionKeys);
  const { variant } = selectVariant(root, request.variantIndex, request.preferredQuality);
  const videoMedia = await loadMedia(variant.url, request.fetchText, 'video');
  warnings.push(...videoMedia.warnings);
  const plan: StreamPlan = {
    protocol: 'hls',
    video: mediaPlaylistToTrack(videoMedia, request.pageUrl),
    duration: videoMedia.totalDuration,
    bandwidth: variant.bandwidth,
    warnings,
  };
  if (variant.width) plan.width = variant.width;
  if (variant.height) plan.height = variant.height;
  if (videoMedia.hasDiscontinuity) warnings.push('The stream has discontinuities (for example inserted clips); timestamps are stitched together.');

  const audio = defaultAudioRendition(root, variant);
  if (audio?.url) {
    const audioMedia = await loadMedia(audio.url, request.fetchText, 'audio');
    warnings.push(...audioMedia.warnings);
    plan.audio = mediaPlaylistToTrack(audioMedia, request.pageUrl);
    const alternatives = root.renditions.filter((r) => r.type === 'AUDIO' && r.groupId === variant.audioGroup).length;
    if (alternatives > 1) {
      warnings.push(`Only the default audio track${audio.name ? ` (${audio.name})` : ''} is included; ${alternatives - 1} other audio track(s) are not.`);
    }
  }
  if (root.renditions.some((r) => r.type === 'SUBTITLES')) warnings.push('Subtitles are not included in the download.');

  return plan;
}
