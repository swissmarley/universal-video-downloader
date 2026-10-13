/**
 * Watches a document for players that appear after the initial scan: videos inserted by
 * script, `src` changes, lazy-loaded embeds, and media requests that start later.
 *
 * The watcher is deliberately cheap and bounded:
 *  - mutation batches are only *classified* (is anything video-related?), never rescanned
 *    one by one; a single debounced callback does the actual work;
 *  - it stops by itself after a time limit or a maximum number of notifications;
 *  - `stop()` disconnects every observer, listener and timer it created.
 */
import { classifySource } from '../discovery/source-classifier';

export interface DomWatcherOptions {
  onChange: () => void;
  debounceMs?: number;
  maxDurationMs?: number;
  maxNotifications?: number;
}

export interface DomWatcher {
  stop(): void;
  readonly active: boolean;
}

const RELEVANT_TAGS = new Set(['VIDEO', 'SOURCE', 'IFRAME']);
const MAX_RECORDS_INSPECTED = 200;
const MAX_NODES_PER_RECORD = 50;

/** Decides whether a batch of mutations could have added or changed a video source. */
export function isRelevantMutation(records: readonly MutationRecord[]): boolean {
  const limit = Math.min(records.length, MAX_RECORDS_INSPECTED);
  for (let i = 0; i < limit; i++) {
    const record = records[i]!;
    if (record.type === 'attributes') {
      if (RELEVANT_TAGS.has(record.target.nodeName)) return true;
      continue;
    }
    const added = record.addedNodes;
    const nodeLimit = Math.min(added.length, MAX_NODES_PER_RECORD);
    for (let j = 0; j < nodeLimit; j++) {
      const node = added[j]!;
      if (node.nodeType !== 1) continue;
      if (RELEVANT_TAGS.has(node.nodeName)) return true;
      const element = node as Element;
      if (element.firstElementChild && element.querySelector('video, source, iframe')) return true;
    }
    if (added.length > nodeLimit) return true;
  }
  // Too many records to classify cheaply: assume relevant. The debounce bounds the cost.
  return records.length > limit;
}

export function createDomWatcher(doc: Document, options: DomWatcherOptions): DomWatcher {
  const debounceMs = options.debounceMs ?? 500;
  const maxDurationMs = options.maxDurationMs ?? 120_000;
  const maxNotifications = options.maxNotifications ?? 20;

  let active = true;
  let notifications = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  const fire = () => {
    debounceTimer = undefined;
    if (!active) return;
    notifications++;
    try {
      options.onChange();
    } finally {
      if (notifications >= maxNotifications) stop();
    }
  };
  const schedule = () => {
    if (!active || debounceTimer !== undefined) return;
    debounceTimer = setTimeout(fire, debounceMs);
  };

  const mutationObserver = new MutationObserver((records) => {
    if (isRelevantMutation(records)) schedule();
  });
  const root = doc.documentElement ?? doc;
  mutationObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'type', 'poster'] });

  // Media events do not bubble, but they can be captured at the document.
  const onMediaEvent = (event: Event) => {
    if ((event.target as Node | null)?.nodeName === 'VIDEO') schedule();
  };
  doc.addEventListener('loadedmetadata', onMediaEvent, true);
  doc.addEventListener('emptied', onMediaEvent, true);

  // A player may start requesting a stream without touching the DOM at all.
  let performanceObserver: PerformanceObserver | undefined;
  if (typeof PerformanceObserver === 'function') {
    try {
      performanceObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const contentType = (entry as PerformanceResourceTiming & { contentType?: string }).contentType;
          const kind = classifySource(entry.name, contentType).kind;
          if (kind === 'hls' || kind === 'dash' || kind === 'file') {
            schedule();
            return;
          }
        }
      });
      performanceObserver.observe({ type: 'resource', buffered: false });
    } catch {
      performanceObserver = undefined;
    }
  }

  const lifetimeTimer = setTimeout(() => stop(), maxDurationMs);

  function stop(): void {
    if (!active) return;
    active = false;
    mutationObserver.disconnect();
    performanceObserver?.disconnect();
    doc.removeEventListener('loadedmetadata', onMediaEvent, true);
    doc.removeEventListener('emptied', onMediaEvent, true);
    clearTimeout(lifetimeTimer);
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }

  return {
    stop,
    get active() {
      return active;
    },
  };
}
