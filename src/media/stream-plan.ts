/**
 * A StreamPlan is the single, sanitised description of a segmented stream that the
 * remuxer accepts. Both HLS playlists and DASH manifests are reduced to it.
 *
 * The remuxing library (Mediabunny) reads HLS natively, so a plan is serialised back into
 * minimal, canonical playlists that are handed to the library from memory. This has two
 * security properties that passing the original manifest URL would not:
 *
 *  1. The library never sees tags we did not validate. In particular there is no way for
 *     an `EXT-X-KEY` to reach it, so it can never be made to decrypt a stream.
 *  2. Every URL the library may request is known up front. The request handler refuses
 *     anything outside that set, so a manifest cannot redirect fetches elsewhere.
 */
import type { ByteRange } from './hls-parser';

export interface PlanInit {
  url: string;
  byteRange?: ByteRange;
}

export interface PlanSegment {
  url: string;
  /** Seconds. */
  duration: number;
  byteRange?: ByteRange;
  /** Initialisation segment that applies from this segment onwards (fragmented MP4). */
  init?: PlanInit;
  discontinuity?: boolean;
}

export interface TrackPlan {
  segments: PlanSegment[];
}

export interface StreamPlan {
  protocol: 'hls' | 'dash';
  /** Video, or muxed audio+video. */
  video?: TrackPlan;
  /** Separate audio rendition, when audio is not muxed into the video segments. */
  audio?: TrackPlan;
  /** Expected duration in seconds. */
  duration: number;
  bandwidth?: number;
  width?: number;
  height?: number;
  warnings: string[];
}

export const PLAN_SCHEME = 'uvd-plan://job/';
const VIDEO_PATH = `${PLAN_SCHEME}video.m3u8`;
const AUDIO_PATH = `${PLAN_SCHEME}audio.m3u8`;
const MASTER_PATH = `${PLAN_SCHEME}master.m3u8`;

function formatRange(range: ByteRange): string {
  return `${range.length}@${range.offset}`;
}

function sameInit(a: PlanInit | undefined, b: PlanInit | undefined): boolean {
  if (!a || !b) return a === b;
  return a.url === b.url && a.byteRange?.offset === b.byteRange?.offset && a.byteRange?.length === b.byteRange?.length;
}

/**
 * Serialises one track as a finite (VOD) media playlist with absolute URLs.
 * URL strings come from `URL.href`, which percent-encodes quotes and line breaks, so
 * they cannot break out of a line or a quoted attribute.
 */
export function serializeTrackPlaylist(track: TrackPlan): string {
  const maxDuration = track.segments.reduce((max, segment) => Math.max(max, segment.duration), 0);
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(maxDuration))}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  let currentInit: PlanInit | undefined;
  for (const segment of track.segments) {
    if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
    if (segment.init && !sameInit(segment.init, currentInit)) {
      currentInit = segment.init;
      const range = currentInit.byteRange ? `,BYTERANGE="${formatRange(currentInit.byteRange)}"` : '';
      lines.push(`#EXT-X-MAP:URI="${currentInit.url}"${range}`);
    }
    lines.push(`#EXTINF:${segment.duration.toFixed(6)},`);
    if (segment.byteRange) lines.push(`#EXT-X-BYTERANGE:${formatRange(segment.byteRange)}`);
    lines.push(segment.url);
  }
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\n');
}

export interface VirtualPlaylists {
  /** Entry point to give to the reader. */
  rootPath: string;
  /** In-memory playlist files, keyed by virtual path. */
  files: Map<string, string>;
  /** Every network URL the plan references. Nothing else may be fetched. */
  allowedUrls: Set<string>;
  segmentCount: number;
}

export function countSegments(plan: StreamPlan): number {
  return (plan.video?.segments.length ?? 0) + (plan.audio?.segments.length ?? 0);
}

export function collectPlanUrls(plan: StreamPlan): Set<string> {
  const urls = new Set<string>();
  for (const track of [plan.video, plan.audio]) {
    if (!track) continue;
    for (const segment of track.segments) {
      urls.add(segment.url);
      if (segment.init) urls.add(segment.init.url);
    }
  }
  return urls;
}

export function buildVirtualPlaylists(plan: StreamPlan): VirtualPlaylists {
  const files = new Map<string, string>();
  let rootPath: string;

  if (plan.video && plan.audio) {
    files.set(VIDEO_PATH, serializeTrackPlaylist(plan.video));
    files.set(AUDIO_PATH, serializeTrackPlaylist(plan.audio));
    const bandwidth = Math.max(1, Math.round(plan.bandwidth ?? 1_000_000));
    files.set(
      MASTER_PATH,
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio",DEFAULT=YES,AUTOSELECT=YES,URI="${AUDIO_PATH}"`,
        `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},AUDIO="audio"`,
        VIDEO_PATH,
        '',
      ].join('\n'),
    );
    rootPath = MASTER_PATH;
  } else if (plan.video) {
    files.set(VIDEO_PATH, serializeTrackPlaylist(plan.video));
    rootPath = VIDEO_PATH;
  } else if (plan.audio) {
    files.set(AUDIO_PATH, serializeTrackPlaylist(plan.audio));
    rootPath = AUDIO_PATH;
  } else {
    throw new Error('A stream plan needs at least one track.');
  }

  return { rootPath, files, allowedUrls: collectPlanUrls(plan), segmentCount: countSegments(plan) };
}
