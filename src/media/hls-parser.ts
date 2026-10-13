/**
 * HLS (M3U8) playlist parser.
 *
 * Deliberately strict about what it accepts and explicit about what it found, because its
 * output decides whether a stream is offered for download at all: live playlists, any
 * form of encryption and DRM key formats are surfaced so callers can refuse them.
 */
import { UvdError } from '../shared/errors';
import { extensionOf, parseHttpUrl } from '../shared/url-utils';

export interface ByteRange {
  offset: number;
  length: number;
}

export interface HlsKey {
  method: string;
  uri?: string;
  keyFormat?: string;
}

export interface HlsInitSegment {
  url: string;
  byteRange?: ByteRange;
}

export interface HlsSegment {
  url: string;
  duration: number;
  byteRange?: ByteRange;
  /** Initialisation segment in effect for this segment (fragmented MP4 streams). */
  map?: HlsInitSegment;
  discontinuity: boolean;
  /** Encryption in effect for this segment; undefined when in the clear. */
  key?: HlsKey;
  /** EXT-X-GAP: the segment is declared missing. */
  gap: boolean;
}

export interface HlsVariant {
  url: string;
  bandwidth: number;
  averageBandwidth?: number;
  width?: number;
  height?: number;
  frameRate?: number;
  codecs?: string;
  audioGroup?: string;
  videoGroup?: string;
  subtitlesGroup?: string;
  name?: string;
}

export type HlsRenditionType = 'AUDIO' | 'VIDEO' | 'SUBTITLES' | 'CLOSED-CAPTIONS';

export interface HlsRendition {
  type: HlsRenditionType;
  groupId: string;
  name: string;
  language?: string;
  isDefault: boolean;
  autoselect: boolean;
  url?: string;
  channels?: string;
}

export interface HlsMasterPlaylist {
  kind: 'master';
  url: string;
  variants: HlsVariant[];
  iframeVariantCount: number;
  renditions: HlsRendition[];
  sessionKeys: HlsKey[];
  warnings: string[];
}

export type HlsSegmentFormat = 'ts' | 'fmp4' | 'aac' | 'mp3' | 'unknown';

export interface HlsMediaPlaylist {
  kind: 'media';
  url: string;
  version?: number;
  targetDuration: number;
  mediaSequence: number;
  playlistType?: 'VOD' | 'EVENT';
  /** EXT-X-ENDLIST present: the playlist is finite. Absent means a live stream. */
  endList: boolean;
  iFramesOnly: boolean;
  segments: HlsSegment[];
  totalDuration: number;
  /** Distinct encryption keys used by any segment (method other than NONE). */
  keys: HlsKey[];
  hasDiscontinuity: boolean;
  segmentFormat: HlsSegmentFormat;
  warnings: string[];
}

export type HlsPlaylist = HlsMasterPlaylist | HlsMediaPlaylist;

const MAX_LINES = 400_000;
const MAX_SEGMENTS = 100_000;

/** Parses an attribute list such as `BANDWIDTH=1280000,CODECS="avc1.4d401f,mp4a.40.2"`. */
export function parseAttributeList(input: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /\s*([A-Za-z0-9_-]+)\s*=\s*("(?:[^"]*)"|[^,]*)\s*(?:,|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    if (match[0].length === 0) {
      pattern.lastIndex++;
      continue;
    }
    let value = match[2]!;
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    attributes.set(match[1]!.toUpperCase(), value);
  }
  return attributes;
}

function parseByteRange(value: string, previousEnd: number | undefined): ByteRange | undefined {
  const match = /^(\d+)(?:@(\d+))?$/.exec(value.trim());
  if (!match) return undefined;
  const length = Number(match[1]);
  const offset = match[2] !== undefined ? Number(match[2]) : (previousEnd ?? 0);
  if (!Number.isSafeInteger(length) || !Number.isSafeInteger(offset) || length <= 0) return undefined;
  return { offset, length };
}

/** Key formats that identify a DRM system rather than a plain key file. */
const DRM_KEY_FORMATS = ['com.apple.streamingkeydelivery', 'com.microsoft.playready', 'urn:uuid:', 'com.widevine', 'prm'];

/**
 * True when a key describes DRM (FairPlay, Widevine, PlayReady, sample encryption).
 * AES-128 with the default "identity" key format is transport encryption: still refused
 * by this extension, but reported differently.
 */
export function isDrmKey(key: HlsKey): boolean {
  const method = key.method.toUpperCase();
  if (method.startsWith('SAMPLE-AES') || method === 'ISO-23001-7') return true;
  const format = (key.keyFormat ?? 'identity').toLowerCase();
  if (format !== 'identity' && DRM_KEY_FORMATS.some((prefix) => format.startsWith(prefix))) return true;
  if (key.uri && /^skd:/i.test(key.uri)) return true;
  return false;
}

function segmentFormatFor(segments: HlsSegment[]): HlsSegmentFormat {
  const first = segments[0];
  if (!first) return 'unknown';
  if (first.map) return 'fmp4';
  switch (extensionOf(first.url)) {
    case 'ts':
    case 'tsv':
    case 'tsa':
      return 'ts';
    case 'm4s':
    case 'mp4':
    case 'm4v':
    case 'm4a':
    case 'm4f':
    case 'cmfv':
    case 'cmfa':
      return 'fmp4';
    case 'aac':
      return 'aac';
    case 'mp3':
      return 'mp3';
    default:
      return 'unknown';
  }
}

const BYTE_ORDER_MARK = 0xfeff;

export function looksLikeHls(text: string): boolean {
  const body = text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text;
  return /^\s*#EXTM3U/.test(body);
}

/**
 * Parses a playlist. `baseUrl` must be the final URL the playlist was served from
 * (after redirects), since relative URIs resolve against it.
 */
export function parseHlsPlaylist(text: string, baseUrl: string): HlsPlaylist {
  if (!looksLikeHls(text)) {
    throw new UvdError('MALFORMED_MANIFEST', { message: 'The HLS playlist does not start with #EXTM3U.' });
  }
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_LINES) {
    throw new UvdError('TOO_LARGE', { message: 'The HLS playlist is too large to process.' });
  }

  const warnings: string[] = [];
  const variables = new Map<string, string>();
  const substitute = (value: string): string =>
    value.includes('{$') ? value.replace(/\{\$([A-Za-z0-9_-]+)\}/g, (whole, name: string) => variables.get(name) ?? whole) : value;
  const resolve = (uri: string): string | null => parseHttpUrl(substitute(uri), baseUrl)?.href ?? null;

  // Master playlist state
  const variants: HlsVariant[] = [];
  const renditions: HlsRendition[] = [];
  const sessionKeys: HlsKey[] = [];
  let iframeVariantCount = 0;
  let pendingVariant: Map<string, string> | null = null;

  // Media playlist state
  const segments: HlsSegment[] = [];
  const keys: HlsKey[] = [];
  let isMedia = false;
  let version: number | undefined;
  let targetDuration = 0;
  let mediaSequence = 0;
  let playlistType: 'VOD' | 'EVENT' | undefined;
  let endList = false;
  let iFramesOnly = false;
  let hasDiscontinuity = false;
  let currentKey: HlsKey | undefined;
  let currentMap: HlsInitSegment | undefined;
  let pendingDuration: number | undefined;
  let pendingByteRange: string | undefined;
  let pendingDiscontinuity = false;
  let pendingGap = false;
  const rangeEnds = new Map<string, number>();

  const keyFromAttributes = (attributes: Map<string, string>): HlsKey | undefined => {
    const method = (attributes.get('METHOD') ?? 'NONE').toUpperCase();
    if (method === 'NONE') return undefined;
    const key: HlsKey = { method };
    const uri = attributes.get('URI');
    if (uri) key.uri = uri;
    const keyFormat = attributes.get('KEYFORMAT');
    if (keyFormat) key.keyFormat = keyFormat;
    return key;
  };
  const rememberKey = (list: HlsKey[], key: HlsKey) => {
    if (!list.some((k) => k.method === key.method && k.uri === key.uri && k.keyFormat === key.keyFormat)) list.push(key);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;

    if (!line.startsWith('#')) {
      // A URI line.
      if (pendingVariant) {
        const attributes = pendingVariant;
        pendingVariant = null;
        const url = resolve(line);
        if (!url) {
          warnings.push('A variant stream has an invalid address and was skipped.');
          continue;
        }
        const variant: HlsVariant = { url, bandwidth: Number(attributes.get('BANDWIDTH') ?? 0) || 0 };
        const average = Number(attributes.get('AVERAGE-BANDWIDTH'));
        if (average > 0) variant.averageBandwidth = average;
        const resolution = /^(\d+)x(\d+)$/i.exec(attributes.get('RESOLUTION') ?? '');
        if (resolution) {
          variant.width = Number(resolution[1]);
          variant.height = Number(resolution[2]);
        }
        const frameRate = Number(attributes.get('FRAME-RATE'));
        if (frameRate > 0) variant.frameRate = frameRate;
        const codecs = attributes.get('CODECS');
        if (codecs) variant.codecs = codecs;
        const audio = attributes.get('AUDIO');
        if (audio) variant.audioGroup = audio;
        const video = attributes.get('VIDEO');
        if (video) variant.videoGroup = video;
        const subtitles = attributes.get('SUBTITLES');
        if (subtitles) variant.subtitlesGroup = subtitles;
        const name = attributes.get('NAME');
        if (name) variant.name = name;
        variants.push(variant);
        continue;
      }
      if (pendingDuration !== undefined) {
        const url = resolve(line);
        if (!url) {
          throw new UvdError('MALFORMED_MANIFEST', { message: 'The HLS playlist contains a segment with an invalid or unsupported address.' });
        }
        if (segments.length >= MAX_SEGMENTS) {
          throw new UvdError('TOO_LARGE', { message: 'The HLS playlist has too many segments to process.' });
        }
        const segment: HlsSegment = { url, duration: pendingDuration, discontinuity: pendingDiscontinuity, gap: pendingGap };
        if (pendingByteRange !== undefined) {
          const range = parseByteRange(pendingByteRange, rangeEnds.get(url));
          if (!range) throw new UvdError('MALFORMED_MANIFEST', { message: 'The HLS playlist contains an invalid byte range.' });
          segment.byteRange = range;
          rangeEnds.set(url, range.offset + range.length);
        }
        if (currentMap) segment.map = currentMap;
        if (currentKey) segment.key = currentKey;
        segments.push(segment);
        pendingDuration = undefined;
        pendingByteRange = undefined;
        pendingDiscontinuity = false;
        pendingGap = false;
      }
      continue;
    }

    if (!line.startsWith('#EXT')) continue; // comment

    const colon = line.indexOf(':');
    const tag = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : substitute(line.slice(colon + 1));

    switch (tag) {
      case '#EXT-X-VERSION':
        version = Number(value) || undefined;
        break;
      case '#EXT-X-DEFINE': {
        const attributes = parseAttributeList(value);
        const name = attributes.get('NAME');
        if (name && attributes.has('VALUE')) variables.set(name, attributes.get('VALUE')!);
        else warnings.push('The playlist imports variables that are not available; some addresses may be wrong.');
        break;
      }
      case '#EXT-X-STREAM-INF':
        pendingVariant = parseAttributeList(value);
        break;
      case '#EXT-X-I-FRAME-STREAM-INF':
        iframeVariantCount++;
        break;
      case '#EXT-X-MEDIA': {
        const attributes = parseAttributeList(value);
        const type = (attributes.get('TYPE') ?? '').toUpperCase() as HlsRenditionType;
        const groupId = attributes.get('GROUP-ID');
        if (!groupId || !['AUDIO', 'VIDEO', 'SUBTITLES', 'CLOSED-CAPTIONS'].includes(type)) break;
        const rendition: HlsRendition = {
          type,
          groupId,
          name: attributes.get('NAME') ?? '',
          isDefault: (attributes.get('DEFAULT') ?? '').toUpperCase() === 'YES',
          autoselect: (attributes.get('AUTOSELECT') ?? '').toUpperCase() === 'YES',
        };
        const language = attributes.get('LANGUAGE');
        if (language) rendition.language = language;
        const channels = attributes.get('CHANNELS');
        if (channels) rendition.channels = channels;
        const uri = attributes.get('URI');
        if (uri) {
          const url = resolve(uri);
          if (url) rendition.url = url;
        }
        renditions.push(rendition);
        break;
      }
      case '#EXT-X-SESSION-KEY': {
        const key = keyFromAttributes(parseAttributeList(value));
        if (key) rememberKey(sessionKeys, key);
        break;
      }
      case '#EXT-X-TARGETDURATION':
        isMedia = true;
        targetDuration = Number(value) || 0;
        break;
      case '#EXT-X-MEDIA-SEQUENCE':
        isMedia = true;
        mediaSequence = Number(value) || 0;
        break;
      case '#EXT-X-PLAYLIST-TYPE': {
        isMedia = true;
        const upper = value.trim().toUpperCase();
        if (upper === 'VOD' || upper === 'EVENT') playlistType = upper;
        break;
      }
      case '#EXT-X-I-FRAMES-ONLY':
        isMedia = true;
        iFramesOnly = true;
        break;
      case '#EXT-X-ENDLIST':
        isMedia = true;
        endList = true;
        break;
      case '#EXT-X-KEY': {
        isMedia = true;
        currentKey = keyFromAttributes(parseAttributeList(value));
        if (currentKey) rememberKey(keys, currentKey);
        break;
      }
      case '#EXT-X-MAP': {
        isMedia = true;
        const attributes = parseAttributeList(value);
        const url = resolve(attributes.get('URI') ?? '');
        if (!url) throw new UvdError('MALFORMED_MANIFEST', { message: 'The HLS playlist has an invalid initialisation segment address.' });
        const map: HlsInitSegment = { url };
        const range = attributes.get('BYTERANGE');
        if (range) {
          const parsed = parseByteRange(range, 0);
          if (!parsed) throw new UvdError('MALFORMED_MANIFEST', { message: 'The HLS playlist has an invalid initialisation byte range.' });
          map.byteRange = parsed;
        }
        currentMap = map;
        break;
      }
      case '#EXTINF': {
        isMedia = true;
        const duration = parseFloat(value);
        pendingDuration = Number.isFinite(duration) && duration >= 0 ? duration : 0;
        break;
      }
      case '#EXT-X-BYTERANGE':
        pendingByteRange = value;
        break;
      case '#EXT-X-DISCONTINUITY':
        isMedia = true;
        pendingDiscontinuity = true;
        hasDiscontinuity = true;
        break;
      case '#EXT-X-GAP':
        pendingGap = true;
        break;
      default:
        break;
    }
  }

  if (variants.length > 0 && segments.length === 0 && !isMedia) {
    return { kind: 'master', url: baseUrl, variants, iframeVariantCount, renditions, sessionKeys, warnings };
  }
  if (variants.length > 0 && segments.length > 0) {
    throw new UvdError('MALFORMED_MANIFEST', { message: 'The HLS playlist mixes variant streams and media segments.' });
  }
  if (variants.length === 0 && !isMedia && segments.length === 0) {
    if (iframeVariantCount > 0) {
      return { kind: 'master', url: baseUrl, variants, iframeVariantCount, renditions, sessionKeys, warnings };
    }
    throw new UvdError('MALFORMED_MANIFEST', { message: 'The HLS playlist contains neither variant streams nor media segments.' });
  }

  const totalDuration = segments.reduce((sum, segment) => sum + segment.duration, 0);
  const media: HlsMediaPlaylist = {
    kind: 'media',
    url: baseUrl,
    targetDuration,
    mediaSequence,
    endList,
    iFramesOnly,
    segments,
    totalDuration,
    keys,
    hasDiscontinuity,
    segmentFormat: segmentFormatFor(segments),
    warnings,
  };
  if (version !== undefined) media.version = version;
  if (playlistType) media.playlistType = playlistType;
  return media;
}

/** Variants that carry video, ordered from highest to lowest quality. */
export function videoVariants(master: HlsMasterPlaylist): { variant: HlsVariant; index: number }[] {
  const indexed = master.variants.map((variant, index) => ({ variant, index }));
  const isAudioOnly = (v: HlsVariant) => {
    if (v.width || v.height) return false;
    if (!v.codecs) return false;
    const codecs = v.codecs.split(',').map((c) => c.trim().toLowerCase());
    return codecs.every((c) => /^(mp4a|ac-3|ec-3|opus|flac|mp3|alac)/.test(c));
  };
  const withVideo = indexed.filter(({ variant }) => !isAudioOnly(variant));
  const list = withVideo.length > 0 ? withVideo : indexed;
  return list.sort((a, b) => (b.variant.height ?? 0) - (a.variant.height ?? 0) || b.variant.bandwidth - a.variant.bandwidth);
}

/** The audio rendition a player would pick by default for a variant, if it is a separate playlist. */
export function defaultAudioRendition(master: HlsMasterPlaylist, variant: HlsVariant): HlsRendition | undefined {
  if (!variant.audioGroup) return undefined;
  const group = master.renditions.filter((r) => r.type === 'AUDIO' && r.groupId === variant.audioGroup);
  const chosen = group.find((r) => r.isDefault) ?? group.find((r) => r.autoselect) ?? group[0];
  // A rendition without a URI means the audio is muxed into the variant itself.
  if (!chosen?.url || chosen.url === variant.url) return undefined;
  return chosen;
}
