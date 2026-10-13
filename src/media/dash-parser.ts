/**
 * MPEG-DASH manifest (MPD) parser.
 *
 * Resolves the inheritance DASH uses (BaseURL, SegmentTemplate/List/Base attributes and
 * ContentProtection flowing from Period to AdaptationSet to Representation) into flat,
 * self-contained representations. Segment URLs are expanded later by the processor.
 */
import { UvdError } from '../shared/errors';
import { parseHttpUrl } from '../shared/url-utils';
import type { ByteRange } from './hls-parser';
import { childrenNamed, firstChild, parseXml, type XmlElement } from './xml';

export interface MpdTimelineEntry {
  /** Explicit start time in timescale units, when given. */
  t?: number;
  d: number;
  /** Repeat count; -1 means "until the end of the period". */
  r: number;
}

export interface MpdSegmentTemplate {
  initialization?: string;
  media?: string;
  timescale: number;
  /** Segment duration in timescale units (duration-based addressing). */
  duration?: number;
  startNumber: number;
  endNumber?: number;
  timeline?: MpdTimelineEntry[];
}

export interface MpdUrlRange {
  url?: string;
  range?: ByteRange;
}

export interface MpdSegmentList {
  initialization?: MpdUrlRange;
  timescale: number;
  duration?: number;
  segments: MpdUrlRange[];
}

export interface MpdSegmentBase {
  indexRange?: ByteRange;
  initialization?: MpdUrlRange;
}

export type MpdAddressing =
  | { type: 'template'; template: MpdSegmentTemplate }
  | { type: 'list'; list: MpdSegmentList }
  | { type: 'base'; base: MpdSegmentBase }
  /** Only a BaseURL: the representation is one self-contained file. */
  | { type: 'file' };

export type MpdContentType = 'video' | 'audio' | 'text' | 'unknown';

export interface MpdRepresentation {
  id: string;
  bandwidth: number;
  width?: number;
  height?: number;
  frameRate?: number;
  codecs?: string;
  mimeType: string;
  contentType: MpdContentType;
  lang?: string;
  /** Absolute base URL that segment addresses resolve against. */
  baseUrl: string;
  isProtected: boolean;
  protectionSchemes: string[];
  addressing: MpdAddressing;
}

export interface MpdPeriod {
  id?: string;
  /** Seconds from the start of the presentation. */
  start: number;
  duration?: number;
  representations: MpdRepresentation[];
}

export interface MpdManifest {
  url: string;
  type: 'static' | 'dynamic';
  /** Total presentation duration in seconds, when declared. */
  duration?: number;
  periods: MpdPeriod[];
  isProtected: boolean;
  warnings: string[];
}

export function looksLikeMpd(text: string): boolean {
  return /<MPD[\s>]/.test(text.slice(0, 4096));
}

/** Parses xs:duration values such as PT1H2M3.5S or P0Y0M0DT0H1M0.000S. */
export function parseXsDuration(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
    value.trim(),
  );
  if (!match) return undefined;
  const [, y, mo, d, h, m, s] = match;
  return (
    Number(y ?? 0) * 31536000 + Number(mo ?? 0) * 2592000 + Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0)
  );
}

function parseRange(value: string | undefined): ByteRange | undefined {
  if (!value) return undefined;
  const match = /^(\d+)-(\d+)$/.exec(value.trim());
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return undefined;
  return { offset: start, length: end - start + 1 };
}

function numberAttr(element: XmlElement | undefined, name: string): number | undefined {
  const raw = element?.attributes[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function parseFrameRate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const [num, den] = value.split('/').map(Number);
  if (!num || !Number.isFinite(num)) return undefined;
  const rate = den && Number.isFinite(den) ? num / den : num;
  return rate > 0 ? rate : undefined;
}

function resolveBase(current: string, element: XmlElement): string | null {
  const base = firstChild(element, 'BaseURL')?.text;
  if (!base) return current;
  return parseHttpUrl(base, current)?.href ?? null;
}

function contentTypeFor(attrs: { contentType?: string; mimeType?: string; codecs?: string; width?: number }): MpdContentType {
  const declared = attrs.contentType?.toLowerCase();
  if (declared === 'video' || declared === 'audio' || declared === 'text') return declared;
  const mime = attrs.mimeType?.toLowerCase() ?? '';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('text/') || mime.includes('ttml') || mime.includes('vtt')) return 'text';
  if (attrs.width) return 'video';
  const codecs = attrs.codecs?.toLowerCase() ?? '';
  if (/^(avc|hev|hvc|vp0?[89]|av01|dvh)/.test(codecs)) return 'video';
  if (/^(mp4a|opus|ac-3|ec-3|flac|vorbis)/.test(codecs)) return 'audio';
  if (/^(stpp|wvtt)/.test(codecs)) return 'text';
  return 'unknown';
}

/** The chain of elements whose segment information a representation inherits, outermost first. */
type Chain = XmlElement[];

function mergedTemplate(chain: Chain): MpdSegmentTemplate | undefined {
  const levels = chain.map((el) => firstChild(el, 'SegmentTemplate')).filter((el): el is XmlElement => el !== undefined);
  if (levels.length === 0) return undefined;
  const attr = (name: string): string | undefined => {
    for (let i = levels.length - 1; i >= 0; i--) {
      const value = levels[i]!.attributes[name];
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const template: MpdSegmentTemplate = {
    timescale: Number(attr('timescale') ?? 1) || 1,
    startNumber: Number(attr('startNumber') ?? 1),
  };
  const initialization = attr('initialization');
  if (initialization !== undefined) template.initialization = initialization;
  const media = attr('media');
  if (media !== undefined) template.media = media;
  const duration = Number(attr('duration'));
  if (duration > 0) template.duration = duration;
  const endNumber = Number(attr('endNumber'));
  if (attr('endNumber') !== undefined && Number.isInteger(endNumber)) template.endNumber = endNumber;
  if (!Number.isInteger(template.startNumber) || template.startNumber < 0) template.startNumber = 1;

  for (let i = levels.length - 1; i >= 0; i--) {
    const timeline = firstChild(levels[i]!, 'SegmentTimeline');
    if (timeline) {
      template.timeline = parseTimeline(timeline);
      break;
    }
  }
  return template;
}

function parseTimeline(timeline: XmlElement): MpdTimelineEntry[] {
  const entries: MpdTimelineEntry[] = [];
  for (const s of childrenNamed(timeline, 'S')) {
    const d = numberAttr(s, 'd');
    if (d === undefined || d <= 0) continue;
    const entry: MpdTimelineEntry = { d, r: numberAttr(s, 'r') ?? 0 };
    const t = numberAttr(s, 't');
    if (t !== undefined) entry.t = t;
    entries.push(entry);
  }
  return entries;
}

function mergedList(chain: Chain): MpdSegmentList | undefined {
  const levels = chain.map((el) => firstChild(el, 'SegmentList')).filter((el): el is XmlElement => el !== undefined);
  const innermost = levels[levels.length - 1];
  if (!innermost) return undefined;
  const attr = (name: string): string | undefined => {
    for (let i = levels.length - 1; i >= 0; i--) {
      const value = levels[i]!.attributes[name];
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const list: MpdSegmentList = { timescale: Number(attr('timescale') ?? 1) || 1, segments: [] };
  const duration = Number(attr('duration'));
  if (duration > 0) list.duration = duration;
  for (let i = levels.length - 1; i >= 0; i--) {
    const init = firstChild(levels[i]!, 'Initialization');
    if (init) {
      list.initialization = { url: init.attributes.sourceURL, range: parseRange(init.attributes.range) };
      break;
    }
  }
  for (const segment of childrenNamed(innermost, 'SegmentURL')) {
    list.segments.push({ url: segment.attributes.media, range: parseRange(segment.attributes.mediaRange) });
  }
  return list;
}

function mergedBase(chain: Chain): MpdSegmentBase | undefined {
  const levels = chain.map((el) => firstChild(el, 'SegmentBase')).filter((el): el is XmlElement => el !== undefined);
  const innermost = levels[levels.length - 1];
  if (!innermost) return undefined;
  const base: MpdSegmentBase = {};
  const indexRange = parseRange(innermost.attributes.indexRange);
  if (indexRange) base.indexRange = indexRange;
  const init = firstChild(innermost, 'Initialization');
  if (init) base.initialization = { url: init.attributes.sourceURL, range: parseRange(init.attributes.range) };
  return base;
}

function protectionSchemes(elements: XmlElement[]): string[] {
  const schemes: string[] = [];
  for (const element of elements) {
    for (const protection of childrenNamed(element, 'ContentProtection')) {
      const scheme = (protection.attributes.schemeIdUri ?? 'unknown').toLowerCase();
      if (!schemes.includes(scheme)) schemes.push(scheme);
    }
  }
  return schemes;
}

export function parseMpd(text: string, manifestUrl: string): MpdManifest {
  const root = parseXml(text);
  if (root.local !== 'MPD') {
    throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH manifest has no MPD root element.' });
  }
  const warnings: string[] = [];
  const type = root.attributes.type === 'dynamic' ? 'dynamic' : 'static';
  const totalDuration = parseXsDuration(root.attributes.mediaPresentationDuration);
  const mpdBase = resolveBase(manifestUrl, root);
  if (!mpdBase) throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH manifest has an invalid BaseURL.' });

  const periodElements = childrenNamed(root, 'Period');
  if (periodElements.length === 0) {
    throw new UvdError('MALFORMED_MANIFEST', { message: 'The DASH manifest contains no Period.' });
  }

  const periods: MpdPeriod[] = [];
  let anyProtected = false;
  let cursor = 0;

  periodElements.forEach((periodEl, periodIndex) => {
    const start = parseXsDuration(periodEl.attributes.start) ?? cursor;
    let duration = parseXsDuration(periodEl.attributes.duration);
    if (duration === undefined) {
      const next = periodElements[periodIndex + 1];
      const nextStart = next ? parseXsDuration(next.attributes.start) : undefined;
      if (nextStart !== undefined) duration = nextStart - start;
      else if (!next && totalDuration !== undefined) duration = totalDuration - start;
    }
    cursor = start + (duration ?? 0);

    const periodBase = resolveBase(mpdBase, periodEl);
    const period: MpdPeriod = { start, representations: [] };
    if (periodEl.attributes.id) period.id = periodEl.attributes.id;
    if (duration !== undefined && duration > 0) period.duration = duration;

    for (const setEl of childrenNamed(periodEl, 'AdaptationSet')) {
      const setBase = periodBase ? resolveBase(periodBase, setEl) : null;
      for (const repEl of childrenNamed(setEl, 'Representation')) {
        const inherit = (name: string): string | undefined => repEl.attributes[name] ?? setEl.attributes[name];
        const baseUrl = setBase ? resolveBase(setBase, repEl) : null;
        if (!baseUrl) {
          warnings.push('A representation has an invalid BaseURL and was skipped.');
          continue;
        }
        const width = Number(inherit('width')) || undefined;
        const height = Number(inherit('height')) || undefined;
        const codecs = inherit('codecs');
        const mimeType = inherit('mimeType') ?? '';
        const schemes = protectionSchemes([setEl, repEl]);
        if (schemes.length > 0) anyProtected = true;

        const chain: Chain = [periodEl, setEl, repEl];
        const template = mergedTemplate(chain);
        const list = template ? undefined : mergedList(chain);
        const base = template || list ? undefined : mergedBase(chain);
        const addressing: MpdAddressing = template
          ? { type: 'template', template }
          : list
            ? { type: 'list', list }
            : base
              ? { type: 'base', base }
              : { type: 'file' };

        const representation: MpdRepresentation = {
          id: repEl.attributes.id ?? `${period.representations.length}`,
          bandwidth: Number(repEl.attributes.bandwidth) || 0,
          mimeType,
          contentType: contentTypeFor({ contentType: inherit('contentType'), mimeType, codecs, width }),
          baseUrl,
          isProtected: schemes.length > 0,
          protectionSchemes: schemes,
          addressing,
        };
        if (width) representation.width = width;
        if (height) representation.height = height;
        if (codecs) representation.codecs = codecs;
        const frameRate = parseFrameRate(inherit('frameRate'));
        if (frameRate) representation.frameRate = frameRate;
        const lang = inherit('lang');
        if (lang) representation.lang = lang;
        period.representations.push(representation);
      }
    }
    periods.push(period);
  });

  const manifest: MpdManifest = { url: manifestUrl, type, periods, isProtected: anyProtected, warnings };
  if (totalDuration !== undefined) manifest.duration = totalDuration;
  return manifest;
}

/** Expands `$RepresentationID$`, `$Number%05d$`, `$Bandwidth$`, `$Time$` and `$$`. */
export function expandTemplate(template: string, vars: { representationId: string; bandwidth: number; number?: number; time?: number }): string {
  return template.replace(/\$(?:(RepresentationID|Number|Bandwidth|Time)(?:%0(\d+)d)?)?\$/g, (whole, name: string | undefined, width: string | undefined) => {
    if (name === undefined) return '$';
    let value: string;
    switch (name) {
      case 'RepresentationID':
        return vars.representationId;
      case 'Number':
        if (vars.number === undefined) return whole;
        value = String(vars.number);
        break;
      case 'Bandwidth':
        value = String(vars.bandwidth);
        break;
      case 'Time':
        if (vars.time === undefined) return whole;
        value = String(vars.time);
        break;
      default:
        return whole;
    }
    return width ? value.padStart(Number(width), '0') : value;
  });
}
