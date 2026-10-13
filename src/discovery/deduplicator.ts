/**
 * Merges raw candidates that describe the same resource.
 *
 * The same video is routinely seen by several strategies: as the <video> source, as a
 * network response, as a Resource Timing entry and in page metadata. They collapse into
 * one entry that keeps the best evidence from each. Sources whose URLs meaningfully
 * differ (another path, another non-volatile query parameter) stay separate.
 */
import type { CandidateKind, DetectionStrategy, RawCandidate } from '../shared/types';
import { normalizeForDedupe } from '../shared/url-utils';
import { isMediaElementRequest } from './network-detector';

export interface MergedCandidate {
  /** Canonical identity used for deduplication. */
  key: string;
  /** Most recently observed concrete URL (freshest token for signed URLs). */
  url: string;
  kind: CandidateKind;
  strategies: DetectionStrategy[];
  frameUrl: string;
  mimeType?: string;
  title?: string;
  poster?: string;
  duration?: number;
  width?: number;
  height?: number;
  elementKeys: string[];
  /** A media element loaded metadata from this URL. */
  playable: boolean;
  /** A media element (not a script) requested this URL over the network. */
  fetchedByMediaElement: boolean;
  isProtected: boolean;
  isLive: boolean;
  statusCode?: number;
  totalBytes?: number;
  firstSeen: number;
  lastSeen: number;
}

/** When strategies disagree about what a URL is, the more specific claim wins. */
const KIND_RANK: Record<CandidateKind, number> = { hls: 6, dash: 5, file: 4, mse: 3, unknown: 2, segment: 1 };

/** Response headers beat attributes written by the page author. */
const MIME_RANK: Record<DetectionStrategy, number> = { network: 4, 'resource-timing': 3, html5: 2, metadata: 1, iframe: 0 };

export function candidateKey(candidate: Pick<RawCandidate, 'url' | 'kind'>): string {
  // blob: URLs identify one MediaSource attachment; they are already unique.
  return candidate.kind === 'mse' ? candidate.url : normalizeForDedupe(candidate.url);
}

export function dedupeCandidates(candidates: readonly RawCandidate[]): MergedCandidate[] {
  const merged = new Map<string, MergedCandidate>();
  const mimeRank = new Map<string, number>();

  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    let entry = merged.get(key);
    if (!entry) {
      entry = {
        key,
        url: candidate.url,
        kind: candidate.kind,
        strategies: [],
        frameUrl: candidate.frameUrl,
        elementKeys: [],
        playable: false,
        fetchedByMediaElement: false,
        isProtected: false,
        isLive: false,
        firstSeen: candidate.observedAt,
        lastSeen: candidate.observedAt,
      };
      merged.set(key, entry);
    }

    if (!entry.strategies.includes(candidate.strategy)) entry.strategies.push(candidate.strategy);
    if (KIND_RANK[candidate.kind] > KIND_RANK[entry.kind]) entry.kind = candidate.kind;
    if (candidate.observedAt >= entry.lastSeen) {
      entry.lastSeen = candidate.observedAt;
      entry.url = candidate.url;
    }
    entry.firstSeen = Math.min(entry.firstSeen, candidate.observedAt);

    if (candidate.mimeType) {
      const rank = MIME_RANK[candidate.strategy];
      if (rank >= (mimeRank.get(key) ?? -1)) {
        entry.mimeType = candidate.mimeType;
        mimeRank.set(key, rank);
      }
    }
    // The DOM knows which frame a player lives in; network records may only know the tab.
    if (candidate.strategy === 'html5') entry.frameUrl = candidate.frameUrl;

    entry.title ??= candidate.title;
    entry.poster ??= candidate.poster;
    if (candidate.duration !== undefined && (entry.duration === undefined || candidate.playable)) entry.duration = candidate.duration;
    if (candidate.width !== undefined && (entry.width === undefined || candidate.playable)) entry.width = candidate.width;
    if (candidate.height !== undefined && (entry.height === undefined || candidate.playable)) entry.height = candidate.height;
    if (candidate.elementKey && !entry.elementKeys.includes(candidate.elementKey)) entry.elementKeys.push(candidate.elementKey);

    entry.playable ||= candidate.playable === true;
    entry.fetchedByMediaElement ||= isMediaElementRequest(candidate.resourceType);
    entry.isProtected ||= candidate.isProtected === true;
    entry.isLive ||= candidate.isLive === true;
    if (candidate.statusCode !== undefined) entry.statusCode = candidate.statusCode;
    if (candidate.totalBytes !== undefined) entry.totalBytes = Math.max(entry.totalBytes ?? 0, candidate.totalBytes);
  }

  return Array.from(merged.values());
}
