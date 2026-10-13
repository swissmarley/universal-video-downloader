/**
 * Observes response *metadata* of media-like requests through chrome.webRequest.
 *
 * What this does and does not do:
 *  - It only ever sees requests to hosts the extension has been granted access to. With
 *    the default permissions that is nothing beyond the invoked tab's own origin.
 *  - It never sees response bodies; webRequest does not provide them.
 *  - It records a request only if its URL or Content-Type identifies it as a stream
 *    manifest or a video file. Everything else is dropped immediately, so no general
 *    browsing history is retained.
 *  - It keeps URL, MIME type, status and size. Headers (cookies, authorization) are never
 *    stored or logged.
 *  - Records are per tab, bounded, cleared on navigation and on tab close, and live only
 *    in session storage (wiped when the browser closes).
 */
import { classifySource } from '../discovery/source-classifier';
import type { KeyValueArea } from '../shared/settings';
import type { ObservedRequest } from '../shared/types';
import { normalizeForDedupe, parseHttpUrl } from '../shared/url-utils';

export const OBSERVED_KEY = 'observed';
export const MAX_REQUESTS_PER_TAB = 150;
export const MAX_TABS = 40;

const RESOURCE_TYPES = ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'object', 'other'] as const;

export interface HeadersReceivedDetails {
  url: string;
  tabId: number;
  frameId: number;
  type: string;
  method?: string;
  statusCode: number;
  responseHeaders?: { name: string; value?: string }[];
}

function header(details: HeadersReceivedDetails, name: string): string | undefined {
  const lower = name.toLowerCase();
  return details.responseHeaders?.find((h) => h.name.toLowerCase() === lower)?.value;
}

type Store = Record<string, ObservedRequest[]>;

export class RequestObserver {
  private store: Store = {};
  private readonly ready: Promise<void>;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly deps: { storage: KeyValueArea; now?: () => number; persistDelayMs?: number },
  ) {
    this.ready = this.load();
  }

  /**
   * Registers the listener. Must be called synchronously when the service worker starts,
   * otherwise events that woke the worker are lost.
   */
  start(webRequest: Pick<typeof chrome.webRequest, 'onHeadersReceived'> | undefined): void {
    if (!webRequest?.onHeadersReceived) return;
    webRequest.onHeadersReceived.addListener(
      (details) => {
        this.handleHeaders(details as unknown as HeadersReceivedDetails);
        return undefined;
      },
      { urls: ['http://*/*', 'https://*/*'], types: [...RESOURCE_TYPES] as chrome.webRequest.ResourceType[] },
      ['responseHeaders'],
    );
  }

  private async load(): Promise<void> {
    try {
      const stored = await this.deps.storage.get(OBSERVED_KEY);
      const value = stored[OBSERVED_KEY];
      if (value && typeof value === 'object') this.store = value as Store;
    } catch {
      this.store = {};
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer !== undefined) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.deps.storage.set({ [OBSERVED_KEY]: this.store }).catch(() => {});
    }, this.deps.persistDelayMs ?? 400);
  }

  /** Processes one response. Exposed for tests. */
  handleHeaders(details: HeadersReceivedDetails): void {
    if (details.tabId < 0) return; // not associated with a tab (service workers, extensions…)
    if (details.method && details.method !== 'GET') return;

    if (details.type === 'main_frame') {
      // A new document replaces whatever the tab was showing.
      void this.ready.then(() => this.removeTab(details.tabId));
    }
    if (details.statusCode < 200 || details.statusCode >= 400) return;

    const url = parseHttpUrl(details.url)?.href;
    if (!url) return;
    const mimeType = header(details, 'content-type');
    const kind = classifySource(url, mimeType).kind;
    if (kind !== 'hls' && kind !== 'dash' && kind !== 'file') return;

    const record: ObservedRequest = {
      url,
      tabId: details.tabId,
      frameId: details.frameId,
      resourceType: details.type,
      statusCode: details.statusCode,
      observedAt: (this.deps.now ?? Date.now)(),
    };
    if (mimeType) record.mimeType = mimeType.slice(0, 120);
    const length = Number(header(details, 'content-length'));
    if (Number.isFinite(length) && length >= 0) record.contentLength = length;
    const range = /\/(\d+)\s*$/.exec(header(details, 'content-range') ?? '');
    if (range) record.totalBytes = Number(range[1]);

    void this.ready.then(() => this.add(record));
  }

  private add(record: ObservedRequest): void {
    const key = String(record.tabId);
    const list = this.store[key] ?? [];
    const identity = normalizeForDedupe(record.url);
    const existing = list.findIndex((item) => normalizeForDedupe(item.url) === identity);
    if (existing !== -1) {
      const previous = list[existing]!;
      // Keep what earlier responses told us that this one does not.
      record.totalBytes ??= previous.totalBytes;
      if (previous.resourceType === 'media') record.resourceType = 'media';
      list.splice(existing, 1);
    }
    list.push(record);
    if (list.length > MAX_REQUESTS_PER_TAB) list.splice(0, list.length - MAX_REQUESTS_PER_TAB);
    this.store[key] = list;

    const tabs = Object.keys(this.store);
    if (tabs.length > MAX_TABS) {
      const newest = (tabKey: string) => this.store[tabKey]!.reduce((max, item) => Math.max(max, item.observedAt), 0);
      tabs.sort((a, b) => newest(a) - newest(b));
      for (const stale of tabs.slice(0, tabs.length - MAX_TABS)) delete this.store[stale];
    }
    this.schedulePersist();
  }

  async getForTab(tabId: number): Promise<ObservedRequest[]> {
    await this.ready;
    return [...(this.store[String(tabId)] ?? [])];
  }

  /** Synchronous removal, so it stays ordered with records queued right after it. */
  private removeTab(tabId: number): void {
    if (this.store[String(tabId)]) {
      delete this.store[String(tabId)];
      this.schedulePersist();
    }
  }

  async clearTab(tabId: number): Promise<void> {
    await this.ready;
    this.removeTab(tabId);
  }
}
