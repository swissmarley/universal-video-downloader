/**
 * Frame inventory.
 *
 * A document cannot look inside a cross-origin iframe. The extension reaches such frames
 * only by running its own content script in them, which requires host access to the
 * frame's origin. This module lists the iframes a document contains so the coordinator
 * can tell the user which embedded players were *not* scanned, instead of silently
 * reporting "no videos".
 */
import type { FrameInfo } from '../shared/types';
import { parseHttpUrl } from '../shared/url-utils';
import type { DetectionContext } from './html5-detector';

const MAX_FRAMES = 50;
const MIN_PLAYER_WIDTH = 200;
const MIN_PLAYER_HEIGHT = 110;
const PLAYER_URL_HINT = /(?:^|[/._-])(embed|player|video|videos|watch|vod|stream|iframe)(?:[/._?-]|$)/i;
const PLAYER_ALLOW_HINT = /autoplay|encrypted-media|picture-in-picture|fullscreen/i;

function looksLikePlayer(frame: HTMLIFrameElement, url: URL, width: number, height: number): boolean {
  if (width < MIN_PLAYER_WIDTH || height < MIN_PLAYER_HEIGHT) return false;
  if (frame.hasAttribute('allowfullscreen')) return true;
  if (PLAYER_ALLOW_HINT.test(frame.getAttribute('allow') ?? '')) return true;
  return PLAYER_URL_HINT.test(url.pathname) || PLAYER_URL_HINT.test(url.hostname);
}

export function detectFrames(ctx: DetectionContext): FrameInfo[] {
  const base = ctx.document.baseURI || ctx.frameUrl;
  const frames: FrameInfo[] = [];
  const seen = new Set<string>();
  const elements = Array.from(ctx.document.querySelectorAll('iframe')).slice(0, MAX_FRAMES * 4);
  for (const frame of elements) {
    if (frames.length >= MAX_FRAMES) break;
    const url = parseHttpUrl(frame.getAttribute('src') ?? '', base);
    if (!url || seen.has(url.href)) continue;
    seen.add(url.href);
    const rect = typeof frame.getBoundingClientRect === 'function' ? frame.getBoundingClientRect() : { width: 0, height: 0 };
    const width = Math.round(rect.width) || Number(frame.getAttribute('width')) || 0;
    const height = Math.round(rect.height) || Number(frame.getAttribute('height')) || 0;
    frames.push({ url: url.href, width, height, looksLikePlayer: looksLikePlayer(frame, url, width, height) });
  }
  return frames;
}

function originAndPath(raw: string): { origin: string; path: string } | null {
  try {
    const url = new URL(raw);
    return { origin: url.origin, path: url.pathname };
  } catch {
    return null;
  }
}

/**
 * Returns the player-like iframes that no content script reported from.
 *
 * An iframe's `src` attribute can differ from the document it currently shows (redirects,
 * in-frame navigation), so a frame counts as scanned when any scanned document shares
 * its origin.
 */
export function findUnscannedFrames(declared: FrameInfo[], scannedFrameUrls: string[]): FrameInfo[] {
  const scannedOrigins = new Set<string>();
  for (const url of scannedFrameUrls) {
    const parsed = originAndPath(url);
    if (parsed) scannedOrigins.add(parsed.origin);
  }
  const result: FrameInfo[] = [];
  const seen = new Set<string>();
  for (const frame of declared) {
    if (!frame.looksLikePlayer) continue;
    const parsed = originAndPath(frame.url);
    if (!parsed || scannedOrigins.has(parsed.origin)) continue;
    const key = `${parsed.origin}${parsed.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(frame);
  }
  return result;
}
