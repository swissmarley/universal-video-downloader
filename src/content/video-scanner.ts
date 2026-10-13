/**
 * Scans one frame's document by running the DOM-side detection strategies.
 */
import { runStrategies, type StrategyModule } from '../discovery/discovery-engine';
import { detectHtml5Videos, type DetectionContext } from '../discovery/html5-detector';
import { detectFrames } from '../discovery/iframe-detector';
import { detectPageMetadata, readPageInfo } from '../discovery/metadata-detector';
import { collectResourceTimings } from '../discovery/network-detector';
import { MAX_CANDIDATES_PER_FRAME } from '../shared/messages';
import type { FrameInfo, FrameScanResult, RawCandidate } from '../shared/types';

/**
 * Strategies that run inside the page. Site-specific adapters can be appended here
 * without touching the generic ones.
 */
export const FRAME_STRATEGIES: readonly StrategyModule[] = [
  { name: 'html5', run: detectHtml5Videos },
  { name: 'metadata', run: detectPageMetadata },
  { name: 'resource-timing', run: (ctx) => collectResourceTimings(globalThis.performance, ctx.frameUrl, ctx.now) },
];

export function scanFrame(doc: Document = document, win: Window = window, strategies: readonly StrategyModule[] = FRAME_STRATEGIES): FrameScanResult {
  const frameUrl = win.location.href;
  const ctx: DetectionContext = { document: doc, frameUrl, now: Date.now() };
  const { candidates, errors } = runStrategies(strategies, ctx);

  let frames: FrameInfo[] = [];
  try {
    frames = detectFrames(ctx);
  } catch (error) {
    errors.push({ strategy: 'iframe', message: error instanceof Error ? error.message.slice(0, 200) : 'failed' });
  }

  let isTopFrame = false;
  try {
    isTopFrame = win.top === win;
  } catch {
    isTopFrame = false;
  }

  let pageTitle = '';
  let pageThumbnail: string | undefined;
  try {
    const info = readPageInfo(doc, frameUrl);
    pageTitle = info.title;
    pageThumbnail = info.thumbnail;
  } catch {
    pageTitle = doc.title ?? '';
  }

  const result: FrameScanResult = {
    frameUrl,
    isTopFrame,
    pageTitle,
    candidates: candidates.slice(0, MAX_CANDIDATES_PER_FRAME),
    frames,
    strategyErrors: errors,
    truncated: candidates.length > MAX_CANDIDATES_PER_FRAME,
  };
  if (pageThumbnail) result.pageThumbnail = pageThumbnail;
  return result;
}

/** Compact fingerprint of what a scan found, used to tell whether a rescan produced anything new. */
export function scanSignature(candidates: readonly RawCandidate[]): Set<string> {
  const signature = new Set<string>();
  for (const c of candidates) {
    signature.add(`${c.kind}|${c.url}|${c.playable ? 1 : 0}|${c.width ?? 0}x${c.height ?? 0}|${c.duration ? 1 : 0}|${c.isProtected ? 1 : 0}`);
  }
  return signature;
}

export function hasNewEntries(previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  for (const entry of next) {
    if (!previous.has(entry)) return true;
  }
  return false;
}
