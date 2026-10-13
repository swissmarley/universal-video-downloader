/**
 * Classifies a resource from its URL and (when available) MIME type.
 *
 * MIME type wins over the file extension: plenty of media is served from opaque URLs
 * with no extension, and plenty of non-media URLs end in something that looks like one
 * (a `.ts` file is far more often TypeScript than MPEG-TS).
 */
import type { CandidateKind, Container } from '../shared/types';
import { extensionOf } from '../shared/url-utils';

export interface Classification {
  kind: CandidateKind | 'ignore';
  container: Container;
  /** True when the decision rests only on the file extension. */
  byExtensionOnly: boolean;
}

const HLS_MIMES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'application/mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  'vnd.apple.mpegurl',
]);

const DASH_MIMES = new Set(['application/dash+xml']);

const SEGMENT_MIMES = new Set(['video/mp2t', 'video/iso.segment', 'audio/iso.segment', 'video/vnd.dlna.mpeg-tts']);

const CONTAINER_BY_MIME: Record<string, Container> = {
  'video/mp4': 'mp4',
  'video/x-m4v': 'mp4',
  'application/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/ogg': 'ogg',
  'application/ogg': 'ogg',
  'video/x-matroska': 'mkv',
  'video/x-flv': 'flv',
  'video/3gpp': '3gp',
  'video/3gpp2': '3gp',
  'video/x-msvideo': 'avi',
  'video/avi': 'avi',
  'video/mp2t': 'mpegts',
};

const CONTAINER_BY_EXT: Record<string, Container> = {
  mp4: 'mp4',
  m4v: 'mp4',
  webm: 'webm',
  mov: 'mov',
  qt: 'mov',
  ogv: 'ogg',
  mkv: 'mkv',
  flv: 'flv',
  '3gp': '3gp',
  '3g2': '3gp',
  avi: 'avi',
};

/** Extensions that are essentially always stream fragments. */
const SEGMENT_EXTS = new Set(['m4s', 'm4f', 'cmfv', 'cmfa', 'cmft']);

/** MIME types that say nothing about the content, so the extension may be consulted. */
const GENERIC_MIMES = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/binary', 'application/x-binary']);

export function normalizeMime(raw: string | undefined | null): string {
  if (!raw) return '';
  const semi = raw.indexOf(';');
  return (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
}

export function containerForMime(mime: string | undefined): Container {
  return CONTAINER_BY_MIME[normalizeMime(mime)] ?? 'unknown';
}

export function containerForExtension(ext: string): Container {
  return CONTAINER_BY_EXT[ext.toLowerCase()] ?? 'unknown';
}

/** File extension to use when saving a container in its original form. */
export function extensionForContainer(container: Container): string {
  switch (container) {
    case 'mp4':
      return 'mp4';
    case 'webm':
      return 'webm';
    case 'mov':
      return 'mov';
    case 'ogg':
      return 'ogv';
    case 'mkv':
      return 'mkv';
    case 'flv':
      return 'flv';
    case '3gp':
      return '3gp';
    case 'avi':
      return 'avi';
    case 'mpegts':
      return 'ts';
    default:
      return '';
  }
}

export function classifySource(url: string, rawMime?: string | null): Classification {
  const mime = normalizeMime(rawMime);
  const ext = extensionOf(url);

  if (HLS_MIMES.has(mime)) return { kind: 'hls', container: 'unknown', byExtensionOnly: false };
  if (DASH_MIMES.has(mime)) return { kind: 'dash', container: 'unknown', byExtensionOnly: false };
  if (SEGMENT_MIMES.has(mime)) return { kind: 'segment', container: 'mpegts', byExtensionOnly: false };

  if (mime.startsWith('video/') || mime === 'application/mp4' || mime === 'application/ogg') {
    if (SEGMENT_EXTS.has(ext)) return { kind: 'segment', container: 'mp4', byExtensionOnly: false };
    const container = CONTAINER_BY_MIME[mime] ?? containerForExtension(ext);
    return { kind: 'file', container, byExtensionOnly: false };
  }

  // A specific, non-media MIME type means this is not a video, whatever the URL looks like.
  // Playlists are the exception: they are routinely served as text/plain or text/xml.
  const generic = GENERIC_MIMES.has(mime);
  const textual = mime.startsWith('text/') || mime === 'application/xml' || mime === 'application/json';
  if (ext === 'm3u8' && (generic || textual)) return { kind: 'hls', container: 'unknown', byExtensionOnly: true };
  if (ext === 'mpd' && (generic || textual)) return { kind: 'dash', container: 'unknown', byExtensionOnly: true };
  if (!generic) return { kind: 'ignore', container: 'unknown', byExtensionOnly: false };

  if (SEGMENT_EXTS.has(ext)) return { kind: 'segment', container: 'mp4', byExtensionOnly: true };
  // `.ts` is only treated as MPEG-TS when the server gave no better information.
  if (ext === 'ts' && mime !== '') return { kind: 'segment', container: 'mpegts', byExtensionOnly: true };
  const container = containerForExtension(ext);
  if (container !== 'unknown') return { kind: 'file', container, byExtensionOnly: true };
  return { kind: 'ignore', container: 'unknown', byExtensionOnly: false };
}

/** True when a container can be downloaded and called MP4 without touching its bytes. */
export function isMp4Container(container: Container): boolean {
  return container === 'mp4';
}
