/**
 * In-memory stand-ins for the chrome.* APIs the background components depend on. The
 * components take these through constructor injection, so no global mocking is needed.
 */
import type { DownloadDeltaLike, DownloadItemLike, DownloadsApi, OffscreenPort } from '../../src/background/download-manager';
import type { OffscreenJob, UiEvent } from '../../src/shared/messages';
import { DEFAULT_SETTINGS, type KeyValueArea } from '../../src/shared/settings';
import type { Settings } from '../../src/shared/types';

/** A chrome.storage area. Survives "service worker restarts" as long as the object does. */
export class MemoryStorage implements KeyValueArea {
  data: Record<string, unknown> = {};
  writes = 0;

  async get(key: string): Promise<Record<string, unknown>> {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }

  async set(items: Record<string, unknown>): Promise<void> {
    this.writes++;
    for (const [key, value] of Object.entries(items)) this.data[key] = structuredClone(value);
  }

  async remove(key: string | string[]): Promise<void> {
    for (const k of Array.isArray(key) ? key : [key]) delete this.data[k];
  }
}

/** chrome.downloads, with manual control over how each transfer progresses. */
export class FakeDownloads implements DownloadsApi {
  items = new Map<number, DownloadItemLike>();
  calls: { url: string; filename?: string; conflictAction?: string; saveAs?: boolean }[] = [];
  cancelled: number[] = [];
  shown: number[] = [];
  /** When set, the next download() call rejects with this message. */
  failNext: string | null = null;
  private nextId = 1;

  async download(options: { url: string; filename?: string; conflictAction?: 'uniquify'; saveAs?: boolean }): Promise<number> {
    this.calls.push({ ...options });
    if (this.failNext) {
      const message = this.failNext;
      this.failNext = null;
      throw new Error(message);
    }
    const id = this.nextId++;
    this.items.set(id, { id, state: 'in_progress', bytesReceived: 0, totalBytes: 0, filename: `/Users/test/Downloads/${options.filename ?? 'download'}`, mime: 'video/mp4', exists: true });
    return id;
  }

  async search(query: { id: number }): Promise<DownloadItemLike[]> {
    const item = this.items.get(query.id);
    return item ? [{ ...item }] : [];
  }

  async cancel(id: number): Promise<void> {
    this.cancelled.push(id);
    const item = this.items.get(id);
    if (item && item.state === 'in_progress') {
      item.state = 'interrupted';
      item.error = 'USER_CANCELED';
    }
  }

  show(id: number): void {
    this.shown.push(id);
  }

  /** Simulates bytes arriving. */
  progress(id: number, bytesReceived: number, totalBytes: number): void {
    Object.assign(this.items.get(id)!, { bytesReceived, totalBytes });
  }

  /** Simulates Chrome settling on the final path (for example after uniquifying the name). */
  rename(id: number, path: string): DownloadDeltaLike {
    this.items.get(id)!.filename = path;
    return { id, filename: { current: path } };
  }

  /** Simulates completion and returns the onChanged delta Chrome would fire. */
  complete(id: number, extra: Partial<DownloadItemLike> = {}): DownloadDeltaLike {
    const item = this.items.get(id)!;
    const size = extra.fileSize ?? (item.totalBytes || 1024);
    Object.assign(item, { state: 'complete', bytesReceived: size, totalBytes: size, fileSize: size, ...extra });
    return { id, state: { current: 'complete' } };
  }

  /** Simulates an interruption and returns the onChanged delta Chrome would fire. */
  interrupt(id: number, reason: string): DownloadDeltaLike {
    Object.assign(this.items.get(id)!, { state: 'interrupted', error: reason });
    return { id, state: { current: 'interrupted' }, error: { current: reason } };
  }
}

/** The offscreen document as the service worker sees it. */
export class FakeOffscreen implements OffscreenPort {
  started: OffscreenJob[] = [];
  cancelled: string[] = [];
  released: string[] = [];
  /** Jobs the document is "still working on". null means the document does not exist. */
  active: string[] | null = [];
  failStart: string | null = null;

  async start(job: OffscreenJob): Promise<void> {
    if (this.failStart) throw new Error(this.failStart);
    this.started.push(job);
    this.active = [...(this.active ?? []), job.jobId];
  }

  async cancel(jobId: string): Promise<void> {
    this.cancelled.push(jobId);
  }

  async release(jobId: string): Promise<void> {
    this.released.push(jobId);
    if (this.active) this.active = this.active.filter((id) => id !== jobId);
  }

  async activeJobs(): Promise<string[] | null> {
    return this.active ? [...this.active] : null;
  }
}

export function eventRecorder(): { events: UiEvent[]; emit: (event: UiEvent) => void; ofType: <T extends UiEvent['type']>(type: T) => Extract<UiEvent, { type: T }>[] } {
  const events: UiEvent[] = [];
  return {
    events,
    emit: (event) => events.push(structuredClone(event)),
    ofType: (type) => events.filter((event) => event.type === type) as never,
  };
}

export function settingsProvider(overrides: Partial<Settings> = {}): () => Promise<Settings> {
  return async () => ({ ...DEFAULT_SETTINGS, ...overrides });
}

export function sequentialIds(prefix = 'task'): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}
