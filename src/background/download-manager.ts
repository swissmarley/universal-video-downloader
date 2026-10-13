/**
 * Download manager.
 *
 * Two kinds of work end up as a file in the user's download folder:
 *
 *  - Browser-managed downloads (`direct`, `original`): the URL is handed to
 *    chrome.downloads. Chrome streams it to disk; the extension never touches the bytes.
 *  - Assembled downloads (`stream`, `convert`): the offscreen document produces an MP4 on
 *    disk-backed storage and returns a blob URL, which is then handed to chrome.downloads
 *    in the same way.
 *
 * Tasks are persisted in session storage. The service worker can be stopped at any time;
 * when it starts again, {@link DownloadManager.restore} reconciles every unfinished task
 * with what the browser and the offscreen document actually know, so the UI never shows
 * a download as running when it is not.
 */
import { containerForMime, extensionForContainer } from '../discovery/source-classifier';
import { toUserError, userError, userErrorForInterruptReason, UvdError } from '../shared/errors';
import { buildFilename } from '../shared/filename-utils';
import { createLogger } from '../shared/logger';
import type { OffscreenEvent, OffscreenJob, UiEvent } from '../shared/messages';
import type { KeyValueArea } from '../shared/settings';
import type { AccessState, DiscoveredVideo, DownloadTask, FormatOption, Settings, TaskState } from '../shared/types';
import { checkFetchAllowed } from '../shared/url-utils';

const log = createLogger('downloads');

export const TASKS_KEY = 'tasks';
export const MAX_ACTIVE_JOBS = 2;
const MAX_FINISHED_TASKS = 20;
const PERSIST_INTERVAL_MS = 1000;

const FINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>(['completed', 'failed', 'cancelled', 'interrupted']);

export function isFinal(state: TaskState): boolean {
  return FINAL_STATES.has(state);
}

export interface DownloadItemLike {
  id: number;
  state: 'in_progress' | 'interrupted' | 'complete';
  bytesReceived: number;
  totalBytes: number;
  fileSize?: number;
  filename?: string;
  mime?: string;
  error?: string;
  exists?: boolean;
}

export interface DownloadDeltaLike {
  id: number;
  state?: { current?: string };
  error?: { current?: string };
  filename?: { current?: string };
}

export interface DownloadsApi {
  download(options: { url: string; filename?: string; conflictAction?: 'uniquify'; saveAs?: boolean }): Promise<number>;
  search(query: { id: number }): Promise<DownloadItemLike[]>;
  cancel(id: number): Promise<void>;
  show(id: number): void;
}

/** The offscreen document, as seen from the service worker. */
export interface OffscreenPort {
  start(job: OffscreenJob): Promise<void>;
  cancel(jobId: string): Promise<void>;
  release(jobId: string): Promise<void>;
  /** Ids of jobs the offscreen document is working on, or null when there is no document. */
  activeJobs(): Promise<string[] | null>;
}

export interface DownloadDeps {
  downloads: DownloadsApi;
  storage: KeyValueArea;
  offscreen: OffscreenPort;
  getSettings(): Promise<Settings>;
  getAccess(): Promise<AccessState>;
  emit(event: UiEvent): void;
  now?: () => number;
  newId?: () => string;
}

/** MIME types that mean a "video" download actually delivered a document. */
function looksLikeDocument(mime: string | undefined): boolean {
  if (!mime) return false;
  const lower = mime.toLowerCase();
  return lower.startsWith('text/') || lower === 'application/json' || lower === 'application/xml' || lower === 'application/xhtml+xml';
}

function basename(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

function megabytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export class DownloadManager {
  private tasks = new Map<string, DownloadTask>();
  /** Jobs waiting for a free slot, with what is needed to start them. Not persisted. */
  private readonly pending = new Map<string, OffscreenJob>();
  private readonly lastPersist = new Map<string, number>();
  readonly ready: Promise<void>;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: DownloadDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.ready = this.restore();
  }

  // -------------------------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------------------------

  list(): DownloadTask[] {
    return Array.from(this.tasks.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(taskId: string): DownloadTask | undefined {
    return this.tasks.get(taskId);
  }

  private async persist(): Promise<void> {
    const all = this.list();
    const finished = all.filter((task) => isFinal(task.state));
    for (const old of finished.slice(MAX_FINISHED_TASKS)) this.tasks.delete(old.id);
    try {
      await this.deps.storage.set({ [TASKS_KEY]: this.list() });
    } catch (error) {
      log.warn('could not persist tasks', error);
    }
  }

  private async update(task: DownloadTask, patch: Partial<DownloadTask>, options: { persist?: 'always' | 'throttled' } = {}): Promise<void> {
    Object.assign(task, patch, { updatedAt: this.now() });
    const final = isFinal(task.state);
    const event: UiEvent =
      task.state === 'completed'
        ? { type: 'DOWNLOAD_COMPLETED', task: { ...task } }
        : final
          ? { type: 'DOWNLOAD_FAILED', task: { ...task } }
          : { type: 'DOWNLOAD_PROGRESS', task: { ...task } };
    this.deps.emit(event);

    const last = this.lastPersist.get(task.id) ?? 0;
    if (options.persist !== 'throttled' || final || this.now() - last >= PERSIST_INTERVAL_MS) {
      this.lastPersist.set(task.id, this.now());
      await this.persist();
    }
    if (final) {
      this.lastPersist.delete(task.id);
      await this.pump();
    }
  }

  /**
   * Rebuilds in-memory state after a service worker (re)start and reconciles each
   * unfinished task with reality.
   */
  async restore(): Promise<void> {
    let stored: DownloadTask[] = [];
    try {
      const value = (await this.deps.storage.get(TASKS_KEY))[TASKS_KEY];
      if (Array.isArray(value)) stored = value as DownloadTask[];
    } catch {
      stored = [];
    }
    this.tasks = new Map(stored.filter((task) => task && typeof task.id === 'string').map((task) => [task.id, task]));

    const unfinished = this.list().filter((task) => !isFinal(task.state));
    if (unfinished.length === 0) return;

    let activeJobs: string[] | null = null;
    try {
      activeJobs = await this.deps.offscreen.activeJobs();
    } catch {
      activeJobs = null;
    }

    for (const task of unfinished) {
      if (task.downloadId !== undefined) {
        // The browser owns this transfer and kept going without us.
        await this.reconcileWithBrowser(task);
        continue;
      }
      const isJob = task.kind === 'stream' || task.kind === 'convert';
      if (isJob && activeJobs?.includes(task.id)) continue; // still being processed
      Object.assign(task, { state: 'interrupted' satisfies TaskState, error: userError('INTERRUPTED'), updatedAt: this.now() });
    }
    await this.persist();
  }

  private async reconcileWithBrowser(task: DownloadTask): Promise<void> {
    if (task.downloadId === undefined) return;
    let item: DownloadItemLike | undefined;
    try {
      [item] = await this.deps.downloads.search({ id: task.downloadId });
    } catch {
      item = undefined;
    }
    if (!item) {
      Object.assign(task, {
        state: 'interrupted' satisfies TaskState,
        error: userError('INTERRUPTED', { message: 'The browser no longer knows about this download.' }),
        updatedAt: this.now(),
      });
      return;
    }
    if (item.state === 'complete') await this.onBrowserComplete(task, item, false);
    else if (item.state === 'interrupted') await this.onBrowserInterrupted(task, item.error, false);
    else {
      task.state = task.kind === 'stream' || task.kind === 'convert' ? 'saving' : 'running';
      task.progress = this.progressFrom(item, task);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Starting
  // -------------------------------------------------------------------------------------------

  async start(video: DiscoveredVideo, formatId: string, tabId: number | undefined): Promise<DownloadTask> {
    await this.ready;
    if (video.downloadability === 'unsupported') {
      throw new UvdError('UNSUPPORTED_FORMAT', { message: video.reason ?? 'This source cannot be downloaded.', suggestion: video.suggestion });
    }
    const format = video.formats.find((option) => option.id === formatId);
    if (!format) throw new UvdError('BAD_REQUEST', { message: 'That format is not available for this video.', suggestion: 'Scan the page again.' });
    if (!video.sourceUrl) throw new UvdError('INVALID_URL');
    const check = checkFetchAllowed(video.sourceUrl, video.pageUrl);
    if (!check.ok) throw new UvdError(check.code, { message: check.message });

    // Clicking Download twice must not start the same work twice.
    const duplicate = this.list().find((task) => task.videoId === video.id && task.formatId === formatId && !isFinal(task.state));
    if (duplicate) return duplicate;

    const settings = await this.deps.getSettings();
    const filename = format.extension
      ? buildFilename({
          title: video.title,
          extension: format.extension,
          height: format.height ?? video.height,
          includeResolution: settings.includeResolutionInFilename,
        })
      : '';

    const now = this.now();
    const task: DownloadTask = {
      id: this.newId(),
      videoId: video.id,
      title: video.title,
      filename,
      formatId,
      formatLabel: format.label,
      kind: format.kind,
      state: 'queued',
      progress: {},
      warnings: [],
      createdAt: now,
      updatedAt: now,
    };
    if (tabId !== undefined) task.tabId = tabId;
    this.tasks.set(task.id, task);
    log.debug('download requested', { kind: format.kind, source: video.sourceUrl, filename });

    if (format.kind === 'direct' || format.kind === 'original') {
      await this.startBrowserDownload(task, video.sourceUrl, settings);
    } else {
      this.pending.set(task.id, this.jobFor(task, video, format, settings, await this.deps.getAccess()));
      await this.update(task, { progress: { stage: 'Waiting to start' } });
      await this.pump();
    }
    return task;
  }

  private jobFor(task: DownloadTask, video: DiscoveredVideo, format: FormatOption, settings: Settings, access: AccessState): OffscreenJob {
    const sourceUrl = video.sourceUrl!;
    const base = {
      jobId: task.id,
      pageUrl: video.pageUrl,
      // Cookies are only sent where the user granted the extension access to the site.
      credentials: access.allSites ? ('include' as const) : ('omit' as const),
      preferredQuality: settings.preferredQuality,
    };
    if (format.kind === 'convert') return { ...base, kind: 'convert', sourceUrl, reencode: format.reencode === true };
    if (video.sourceType === 'dash') {
      return { ...base, kind: 'dash', manifestUrl: sourceUrl, videoId: format.dashVideoId, audioId: format.dashAudioId };
    }
    return { ...base, kind: 'hls', manifestUrl: sourceUrl, variantIndex: format.hlsVariantIndex ?? -1 };
  }

  private async startBrowserDownload(task: DownloadTask, url: string, settings: Settings): Promise<void> {
    try {
      const options: Parameters<DownloadsApi['download']>[0] = { url, conflictAction: 'uniquify', saveAs: settings.askWhereToSave };
      if (task.filename) options.filename = task.filename;
      const downloadId = await this.deps.downloads.download(options);
      const stage = task.kind === 'stream' || task.kind === 'convert' ? 'Saving file' : 'Downloading';
      await this.update(task, { downloadId, state: task.kind === 'stream' || task.kind === 'convert' ? 'saving' : 'running', progress: { ...task.progress, stage } });
    } catch (error) {
      await this.releaseJob(task);
      await this.update(task, {
        state: 'failed',
        error: userError('DOWNLOAD_FAILED', { message: 'The browser refused to start the download.', detail: error instanceof Error ? error.message : String(error) }),
      });
    }
  }

  /** Starts queued jobs while there are free slots. */
  private async pump(): Promise<void> {
    for (;;) {
      const running = this.list().filter((task) => (task.kind === 'stream' || task.kind === 'convert') && task.state === 'running').length;
      if (running >= MAX_ACTIVE_JOBS) return;
      const next = this.list()
        .reverse()
        .find((task) => task.state === 'queued' && this.pending.has(task.id));
      if (!next) return;
      const job = this.pending.get(next.id)!;
      this.pending.delete(next.id);
      // Mark it running before awaiting, so a concurrent pump cannot start it twice.
      next.state = 'running';
      try {
        await this.deps.offscreen.start(job);
        await this.update(next, { state: 'running', progress: { stage: 'Preparing' } });
      } catch (error) {
        await this.update(next, { state: 'failed', error: toUserError(error) });
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Events from the offscreen document
  // -------------------------------------------------------------------------------------------

  async handleOffscreenEvent(event: OffscreenEvent): Promise<void> {
    await this.ready;
    const task = this.tasks.get(event.jobId);
    if (!task || isFinal(task.state)) {
      // A result for a task we no longer track (cancelled, dismissed): free its resources.
      if (event.type === 'JOB_READY') await this.deps.offscreen.release(event.jobId).catch(() => {});
      return;
    }
    switch (event.type) {
      case 'JOB_PROGRESS':
        if (task.state === 'running') await this.update(task, { progress: event.progress }, { persist: 'throttled' });
        return;
      case 'JOB_READY': {
        task.outcome = event.outcome;
        task.warnings = event.warnings;
        task.progress = { fraction: 1, totalBytes: event.sizeBytes, bytesReceived: 0, stage: 'Saving file' };
        const settings = await this.deps.getSettings();
        await this.startBrowserDownload(task, event.blobUrl, settings);
        return;
      }
      case 'JOB_FAILED':
        await this.update(task, event.error.code === 'CANCELLED' ? { state: 'cancelled', error: event.error } : { state: 'failed', error: event.error });
        return;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Events from chrome.downloads
  // -------------------------------------------------------------------------------------------

  private byDownloadId(id: number): DownloadTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.downloadId === id) return task;
    }
    return undefined;
  }

  private progressFrom(item: DownloadItemLike, task: DownloadTask) {
    const total = item.totalBytes > 0 ? item.totalBytes : undefined;
    const progress = { ...task.progress, bytesReceived: item.bytesReceived };
    if (total) {
      progress.totalBytes = total;
      progress.fraction = Math.min(1, item.bytesReceived / total);
    }
    return progress;
  }

  private async releaseJob(task: DownloadTask): Promise<void> {
    if (task.kind !== 'stream' && task.kind !== 'convert') return;
    await this.deps.offscreen.release(task.id).catch(() => {});
  }

  private async onBrowserComplete(task: DownloadTask, item: DownloadItemLike | undefined, notify = true): Promise<void> {
    await this.releaseJob(task);
    const patch: Partial<DownloadTask> = { state: 'completed', progress: { ...task.progress, fraction: 1, stage: 'Done' } };
    if (item?.filename) patch.filename = basename(item.filename);
    const size = item?.fileSize || item?.totalBytes || item?.bytesReceived || 0;

    if (task.kind === 'direct' || task.kind === 'original') {
      // The browser saved whatever the server sent. If that was a web page or an empty
      // body, saying "completed" would be a lie: the file is not a video.
      if (looksLikeDocument(item?.mime) || size === 0) {
        patch.state = 'failed';
        patch.error = userError('OUTPUT_INVALID', {
          message:
            size === 0
              ? 'The server sent an empty file instead of the video.'
              : `The server sent a ${item?.mime ?? 'non-video'} document instead of the video (often a sign-in or error page).`,
          suggestion: `The file was saved as "${patch.filename ?? task.filename}" but is not a playable video; you can delete it. Reload the page, start playback and scan again.`,
        });
      } else {
        patch.outcome =
          task.kind === 'direct' ? `Downloaded the original MP4 file unchanged (${megabytes(size)}).` : `Downloaded the original file unchanged (${megabytes(size)}).`;
        // The name was chosen before the transfer. If the server says the content is
        // another video format, the extension on the file may be wrong: tell the user.
        const actual = containerForMime(item?.mime);
        const named = (patch.filename ?? task.filename).toLowerCase();
        if (actual !== 'unknown' && actual !== 'mp4' && named.endsWith('.mp4')) {
          patch.warnings = [...task.warnings, `The server reports this file as ${item!.mime}, not MP4. It was saved unchanged; if it does not play, rename it to .${extensionForContainer(actual)}.`];
        }
      }
    } else if (size > 0 && task.outcome) {
      patch.outcome = `${task.outcome} (${megabytes(size)})`;
    }
    if (notify) await this.update(task, patch);
    else Object.assign(task, patch, { updatedAt: this.now() });
  }

  private async onBrowserInterrupted(task: DownloadTask, reason: string | undefined, notify = true): Promise<void> {
    await this.releaseJob(task);
    const error = userErrorForInterruptReason(reason);
    const patch: Partial<DownloadTask> = { state: error.code === 'CANCELLED' ? 'cancelled' : 'failed', error };
    if (notify) await this.update(task, patch);
    else Object.assign(task, patch, { updatedAt: this.now() });
  }

  async handleDownloadChanged(delta: DownloadDeltaLike): Promise<void> {
    await this.ready;
    const task = this.byDownloadId(delta.id);
    if (!task || isFinal(task.state)) return;
    if (delta.filename?.current) task.filename = basename(delta.filename.current);
    const state = delta.state?.current;
    if (state === 'complete') {
      const [item] = await this.deps.downloads.search({ id: delta.id }).catch(() => [] as DownloadItemLike[]);
      await this.onBrowserComplete(task, item);
    } else if (state === 'interrupted') {
      await this.onBrowserInterrupted(task, delta.error?.current);
    } else if (delta.filename?.current) {
      await this.update(task, {}, { persist: 'throttled' });
    }
  }

  /** Refreshes byte counts of browser-managed transfers. Called on a timer while a UI is open. */
  async pollProgress(): Promise<void> {
    await this.ready;
    for (const task of this.list()) {
      if (task.downloadId === undefined || isFinal(task.state)) continue;
      let item: DownloadItemLike | undefined;
      try {
        [item] = await this.deps.downloads.search({ id: task.downloadId });
      } catch {
        continue;
      }
      if (!item || isFinal(task.state)) continue;
      // onChanged normally reports these; this also catches an event missed while asleep.
      if (item.state === 'complete') await this.onBrowserComplete(task, item);
      else if (item.state === 'interrupted') await this.onBrowserInterrupted(task, item.error);
      else await this.update(task, { progress: this.progressFrom(item, task) }, { persist: 'throttled' });
    }
  }

  hasActiveTransfers(): boolean {
    return this.list().some((task) => !isFinal(task.state));
  }

  // -------------------------------------------------------------------------------------------
  // User actions
  // -------------------------------------------------------------------------------------------

  async cancel(taskId: string): Promise<DownloadTask | null> {
    await this.ready;
    const task = this.tasks.get(taskId);
    if (!task) return null;
    if (isFinal(task.state)) return task;
    this.pending.delete(taskId);
    if (task.downloadId !== undefined) {
      await this.deps.downloads.cancel(task.downloadId).catch(() => {});
    }
    if (task.kind === 'stream' || task.kind === 'convert') {
      await this.deps.offscreen.cancel(taskId).catch(() => {});
      await this.deps.offscreen.release(taskId).catch(() => {});
    }
    await this.update(task, { state: 'cancelled', error: userError('CANCELLED') });
    return task;
  }

  /** Removes a finished task from the list. */
  async dismiss(taskId: string): Promise<boolean> {
    await this.ready;
    const task = this.tasks.get(taskId);
    if (!task || !isFinal(task.state)) return false;
    this.tasks.delete(taskId);
    await this.persist();
    this.deps.emit({ type: 'TASK_REMOVED', taskId });
    return true;
  }

  /** Reveals a completed download in the system file manager. */
  async show(taskId: string): Promise<boolean> {
    await this.ready;
    const task = this.tasks.get(taskId);
    if (!task || task.downloadId === undefined || task.state !== 'completed') return false;
    try {
      this.deps.downloads.show(task.downloadId);
      return true;
    } catch {
      return false;
    }
  }
}
