/**
 * Turns observed network activity into candidates. Two sources feed it:
 *
 *  - Resource Timing entries read by the content script. Needs no extra permission, but
 *    only covers the frame's own requests and has a small browser-side buffer.
 *  - webRequest response metadata recorded by the service worker. Needs host access, but
 *    sees MIME types, sizes and requests from every frame.
 *
 * Neither gives access to response bodies, and a request is not necessarily a complete
 * file: players fetch streams in many small pieces. The resource type tells them apart.
 */
import type { ObservedRequest, RawCandidate } from '../shared/types';
import { parseHttpUrl } from '../shared/url-utils';
import { classifySource } from './source-classifier';

/** A network observation, independent of where it came from. */
export interface NetworkObservation {
  url: string;
  frameUrl: string;
  observedAt: number;
  mimeType?: string;
  /** webRequest ResourceType or Resource Timing initiatorType. */
  resourceType?: string;
  statusCode?: number;
  contentLength?: number;
  totalBytes?: number;
}

/** Requests issued by a media element itself, i.e. progressive playback of a whole file. */
const MEDIA_ELEMENT_TYPES = new Set(['media', 'video', 'audio']);
/** Top-level navigations to a media file (the browser's built-in player page). */
const DOCUMENT_TYPES = new Set(['main_frame', 'sub_frame', 'navigation']);

export function isMediaElementRequest(resourceType: string | undefined): boolean {
  return resourceType !== undefined && MEDIA_ELEMENT_TYPES.has(resourceType);
}

export function candidateFromObservation(obs: NetworkObservation, strategy: 'network' | 'resource-timing'): RawCandidate | null {
  const url = parseHttpUrl(obs.url)?.href;
  if (!url) return null;
  if (obs.statusCode !== undefined && (obs.statusCode >= 400 || obs.statusCode < 200)) return null;
  // 204/304 carry no body; a cached revalidation still tells us the URL is real media.
  const classified = classifySource(url, obs.mimeType);
  if (classified.kind === 'ignore' || classified.kind === 'segment') return null;

  const candidate: RawCandidate = {
    url,
    strategy,
    kind: classified.kind,
    frameUrl: obs.frameUrl,
    observedAt: obs.observedAt,
  };
  if (obs.mimeType) candidate.mimeType = obs.mimeType;
  if (obs.resourceType) candidate.resourceType = obs.resourceType;
  if (obs.statusCode !== undefined) candidate.statusCode = obs.statusCode;

  if (classified.kind === 'file') {
    const fromElement = isMediaElementRequest(obs.resourceType);
    const fromDocument = obs.resourceType !== undefined && DOCUMENT_TYPES.has(obs.resourceType);
    if (!fromElement && !fromDocument) {
      // Fetched by script: most likely a fragment handed to Media Source Extensions.
      candidate.kind = 'unknown';
    }
    const total = obs.totalBytes ?? (obs.statusCode === 200 ? obs.contentLength : undefined);
    if (total !== undefined && total > 0) candidate.totalBytes = total;
    if (obs.statusCode === 206) candidate.partial = true;
  }
  return candidate;
}

/** Converts a webRequest record kept by the service worker. */
export function candidateFromObservedRequest(request: ObservedRequest, frameUrl: string): RawCandidate | null {
  return candidateFromObservation(
    {
      url: request.url,
      frameUrl,
      observedAt: request.observedAt,
      mimeType: request.mimeType,
      resourceType: request.resourceType,
      statusCode: request.statusCode,
      contentLength: request.contentLength,
      totalBytes: request.totalBytes,
    },
    'network',
  );
}

const MAX_TIMING_ENTRIES = 3000;

interface TimingEntryLike {
  name: string;
  initiatorType?: string;
  contentType?: string;
  responseStatus?: number;
  decodedBodySize?: number;
}

/** Reads the frame's Resource Timing buffer. */
export function collectResourceTimings(perf: Pick<Performance, 'getEntriesByType'> | undefined, frameUrl: string, now: number): RawCandidate[] {
  if (!perf || typeof perf.getEntriesByType !== 'function') return [];
  const entries = perf.getEntriesByType('resource') as unknown as TimingEntryLike[];
  const start = Math.max(0, entries.length - MAX_TIMING_ENTRIES);
  const byUrl = new Map<string, RawCandidate>();
  for (let i = start; i < entries.length; i++) {
    const entry = entries[i]!;
    if (typeof entry.name !== 'string') continue;
    const status = typeof entry.responseStatus === 'number' && entry.responseStatus > 0 ? entry.responseStatus : undefined;
    const candidate = candidateFromObservation(
      {
        url: entry.name,
        frameUrl,
        observedAt: now,
        mimeType: typeof entry.contentType === 'string' && entry.contentType ? entry.contentType : undefined,
        resourceType: entry.initiatorType,
        statusCode: status,
      },
      'resource-timing',
    );
    if (candidate) byUrl.set(candidate.url, candidate);
  }
  return Array.from(byUrl.values());
}
