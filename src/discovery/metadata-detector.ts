/**
 * Detects media declared in page metadata rather than in a player: Open Graph / Twitter
 * tags, schema.org JSON-LD, preload hints and plain links to media files.
 *
 * These are declarations, not proof. Nothing here has been loaded by the browser, so
 * candidates are never marked playable and end up as "needs investigation" until probed.
 */
import type { RawCandidate } from '../shared/types';
import { parseHttpUrl } from '../shared/url-utils';
import type { DetectionContext } from './html5-detector';
import { classifySource } from './source-classifier';

const MAX_JSON_LD_BYTES = 200_000;
const MAX_JSON_LD_NODES = 2000;
const MAX_LINKS = 40;
const MAX_ANCHORS_SCANNED = 3000;

function metaContent(doc: Document, selector: string): string | undefined {
  const value = doc.querySelector(selector)?.getAttribute('content');
  return value ? value.trim() : undefined;
}

export interface PageInfo {
  title: string;
  thumbnail?: string;
}

/** Title and thumbnail for the page as a whole. */
export function readPageInfo(doc: Document, frameUrl: string): PageInfo {
  const base = doc.baseURI || frameUrl;
  const title = metaContent(doc, 'meta[property="og:title"]') ?? metaContent(doc, 'meta[name="twitter:title"]') ?? doc.title ?? '';
  const image = metaContent(doc, 'meta[property="og:image"]') ?? metaContent(doc, 'meta[name="twitter:image"]');
  const info: PageInfo = { title: title.replace(/\s+/g, ' ').trim().slice(0, 300) };
  const thumbnail = parseHttpUrl(image, base)?.href;
  if (thumbnail) info.thumbnail = thumbnail;
  return info;
}

interface JsonLdVideo {
  contentUrl?: string;
  name?: string;
  thumbnail?: string;
  duration?: number;
}

/** Parses ISO 8601 durations such as PT1H2M3S. */
export function parseIsoDuration(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value.trim());
  if (!match) return undefined;
  const [, d, h, m, s] = match;
  const total = Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
  return total > 0 ? total : undefined;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.find((item): item is string => typeof item === 'string');
  if (value && typeof value === 'object' && typeof (value as { url?: unknown }).url === 'string') return (value as { url: string }).url;
  return undefined;
}

function collectJsonLdVideos(root: unknown): JsonLdVideo[] {
  const found: JsonLdVideo[] = [];
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0 && visited < MAX_JSON_LD_NODES) {
    const node = stack.pop();
    visited++;
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    if (!node || typeof node !== 'object') continue;
    const record = node as Record<string, unknown>;
    const type = record['@type'];
    const isVideo = type === 'VideoObject' || (Array.isArray(type) && type.includes('VideoObject'));
    if (isVideo) {
      found.push({
        contentUrl: firstString(record.contentUrl),
        name: firstString(record.name),
        thumbnail: firstString(record.thumbnailUrl),
        duration: parseIsoDuration(record.duration),
      });
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return found;
}

export function detectPageMetadata(ctx: DetectionContext): RawCandidate[] {
  const doc = ctx.document;
  const base = doc.baseURI || ctx.frameUrl;
  const candidates: RawCandidate[] = [];
  const seen = new Set<string>();

  const push = (raw: string | undefined, extra: Partial<RawCandidate> = {}, declaredType?: string) => {
    const url = parseHttpUrl(raw, base)?.href;
    if (!url || seen.has(url)) return;
    const classified = classifySource(url, declaredType);
    // og:video frequently points at an HTML embed page; only keep real media addresses.
    if (classified.kind !== 'file' && classified.kind !== 'hls' && classified.kind !== 'dash') return;
    seen.add(url);
    const candidate: RawCandidate = {
      url,
      strategy: 'metadata',
      kind: classified.kind,
      frameUrl: ctx.frameUrl,
      observedAt: ctx.now,
      playable: false,
      ...extra,
    };
    if (declaredType) candidate.mimeType = declaredType;
    candidates.push(candidate);
  };

  // Open Graph / Twitter
  const ogType = metaContent(doc, 'meta[property="og:video:type"]');
  const ogWidth = Number(metaContent(doc, 'meta[property="og:video:width"]'));
  const ogHeight = Number(metaContent(doc, 'meta[property="og:video:height"]'));
  const ogExtra: Partial<RawCandidate> = {};
  if (Number.isInteger(ogWidth) && ogWidth > 0) ogExtra.width = ogWidth;
  if (Number.isInteger(ogHeight) && ogHeight > 0) ogExtra.height = ogHeight;
  for (const selector of ['meta[property="og:video:secure_url"]', 'meta[property="og:video:url"]', 'meta[property="og:video"]']) {
    push(metaContent(doc, selector), ogExtra, ogType);
  }
  push(metaContent(doc, 'meta[name="twitter:player:stream"]'), {}, metaContent(doc, 'meta[name="twitter:player:stream:content_type"]'));

  // schema.org JSON-LD
  for (const script of Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).slice(0, 20)) {
    const text = script.textContent ?? '';
    if (!text || text.length > MAX_JSON_LD_BYTES) continue;
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      continue; // Malformed JSON-LD is common and not our problem.
    }
    for (const video of collectJsonLdVideos(data)) {
      const extra: Partial<RawCandidate> = {};
      if (video.name) extra.title = video.name.replace(/\s+/g, ' ').trim().slice(0, 200);
      const poster = parseHttpUrl(video.thumbnail, base)?.href;
      if (poster) extra.poster = poster;
      if (video.duration) extra.duration = video.duration;
      push(video.contentUrl, extra);
    }
  }

  // <link rel="preload" as="video">
  for (const link of Array.from(doc.querySelectorAll('link[rel~="preload"][as="video"]')).slice(0, 20)) {
    push(link.getAttribute('href') ?? undefined, {}, link.getAttribute('type') ?? undefined);
  }

  // Plain links to media files, e.g. "Download video" anchors.
  const anchors = doc.querySelectorAll('a[href]');
  let links = 0;
  for (let i = 0; i < anchors.length && i < MAX_ANCHORS_SCANNED && links < MAX_LINKS; i++) {
    const anchor = anchors[i] as HTMLAnchorElement;
    const href = anchor.getAttribute('href');
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    const url = parseHttpUrl(href, base)?.href;
    if (!url) continue;
    const kind = classifySource(url).kind;
    if (kind !== 'file' && kind !== 'hls' && kind !== 'dash') continue;
    const before = candidates.length;
    const label = (anchor.getAttribute('download') || anchor.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    push(url, label ? { title: label } : {});
    if (candidates.length > before) links++;
  }

  return candidates;
}
