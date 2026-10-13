/**
 * Detects <video> elements and their sources. Runs inside a frame's content script, but
 * only depends on the DOM, so it can be unit-tested against any Document implementation.
 */
import type { CandidateKind, RawCandidate } from '../shared/types';
import { parseHttpUrl } from '../shared/url-utils';
import { classifySource } from './source-classifier';

export interface DetectionContext {
  document: Document;
  frameUrl: string;
  now: number;
}

const MAX_VIDEOS = 100;
const MAX_ELEMENTS_FOR_SHADOW_SEARCH = 20000;
const MAX_SHADOW_DEPTH = 4;
const HAVE_METADATA = 1;

/**
 * Finds video elements in the document and in open shadow roots. The shadow search is
 * bounded so a huge DOM cannot stall the page.
 */
export function collectVideoElements(root: Document | ShadowRoot, depth = 0, budget = { remaining: MAX_ELEMENTS_FOR_SHADOW_SEARCH }): HTMLVideoElement[] {
  const found: HTMLVideoElement[] = Array.from(root.querySelectorAll('video'));
  if (depth >= MAX_SHADOW_DEPTH || budget.remaining <= 0) return found;
  const all = root.querySelectorAll('*');
  const limit = Math.min(all.length, budget.remaining);
  budget.remaining -= limit;
  for (let i = 0; i < limit && found.length < MAX_VIDEOS; i++) {
    const shadow = (all[i] as Element).shadowRoot;
    if (shadow) found.push(...collectVideoElements(shadow, depth + 1, budget));
  }
  return found.slice(0, MAX_VIDEOS);
}

function cleanText(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 200) : undefined;
}

/** A title that belongs to this particular element, if the page provides one. */
function elementTitle(video: HTMLVideoElement): string | undefined {
  const own = cleanText(video.getAttribute('title')) ?? cleanText(video.getAttribute('aria-label')) ?? cleanText(video.getAttribute('data-title'));
  if (own) return own;
  const figure = typeof video.closest === 'function' ? video.closest('figure') : null;
  return cleanText(figure?.querySelector('figcaption')?.textContent);
}

function finitePositive(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function kindFor(url: string, typeAttr: string | undefined, playable: boolean): { kind: CandidateKind; mime?: string } {
  const classified = classifySource(url, typeAttr);
  switch (classified.kind) {
    case 'hls':
    case 'dash':
    case 'file':
      return { kind: classified.kind, mime: typeAttr };
    case 'segment':
      return { kind: 'unknown', mime: typeAttr };
    default:
      // No recognisable extension or type. If the browser is playing it, it is a media
      // file of some kind; otherwise we only know that the page pointed a player at it.
      return { kind: playable ? 'file' : 'unknown', mime: typeAttr };
  }
}

export function detectHtml5Videos(ctx: DetectionContext): RawCandidate[] {
  const base = ctx.document.baseURI || ctx.frameUrl;
  const videos = collectVideoElements(ctx.document);
  const candidates: RawCandidate[] = [];

  videos.forEach((video, index) => {
    const currentSrc = typeof video.currentSrc === 'string' ? video.currentSrc : '';
    const hasMetadata = (video.readyState ?? 0) >= HAVE_METADATA;
    const duration = typeof video.duration === 'number' ? video.duration : NaN;

    const shared = {
      strategy: 'html5' as const,
      frameUrl: ctx.frameUrl,
      observedAt: ctx.now,
      elementKey: `v${index}`,
      title: elementTitle(video),
      poster: parseHttpUrl(video.getAttribute('poster') ?? '', base)?.href,
      duration: finitePositive(duration),
      width: finitePositive(video.videoWidth),
      height: finitePositive(video.videoHeight),
      isProtected: video.mediaKeys != null ? true : undefined,
      isLive: duration === Infinity ? true : undefined,
    };

    // url -> declared type, in document order; currentSrc first because it is what plays.
    const sources = new Map<string, string | undefined>();
    const add = (raw: string | null | undefined, type?: string | null) => {
      if (!raw) return;
      const url = parseHttpUrl(raw, base)?.href;
      if (url && !sources.has(url)) sources.set(url, cleanText(type));
      else if (url && type && !sources.get(url)) sources.set(url, cleanText(type));
    };

    if (currentSrc.startsWith('blob:')) {
      // Media Source Extensions: the element is fed by script, there is no file URL here.
      candidates.push({ ...shared, url: currentSrc, kind: 'mse', playable: hasMetadata });
    } else {
      add(currentSrc);
    }
    add(video.getAttribute('src'));
    for (const source of Array.from(video.querySelectorAll('source'))) {
      add(source.getAttribute('src'), source.getAttribute('type'));
    }

    for (const [url, type] of sources) {
      const playable = url === currentSrc && hasMetadata;
      const { kind, mime } = kindFor(url, type, playable);
      const candidate: RawCandidate = { ...shared, url, kind, playable };
      if (mime) candidate.mimeType = mime;
      if (!playable) {
        // Dimensions and duration describe what is loaded, not the alternative sources.
        delete candidate.duration;
        delete candidate.width;
        delete candidate.height;
        delete candidate.isLive;
      }
      candidates.push(candidate);
    }
  });

  return candidates;
}
