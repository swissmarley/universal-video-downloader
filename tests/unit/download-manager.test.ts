import { beforeEach, describe, expect, it } from 'vitest';
import { DownloadManager, isFinal, MAX_ACTIVE_JOBS, TASKS_KEY } from '../../src/background/download-manager';
import { userErrorForInterruptReason } from '../../src/shared/errors';
import type { DiscoveredVideo, DownloadTask, FormatOption } from '../../src/shared/types';
import { eventRecorder, FakeDownloads, FakeOffscreen, MemoryStorage, sequentialIds, settingsProvider } from '../support/fake-chrome';

const PAGE = 'https://videos.example.com/watch?v=1';

const directFormat: FormatOption = { id: 'direct', kind: 'direct', label: 'MP4, 1080p', extension: 'mp4', height: 1080 };

function mp4Video(overrides: Partial<DiscoveredVideo> = {}): DiscoveredVideo {
  return {
    id: 'vid-1',
    title: 'Cooking basics: knife skills',
    pageUrl: PAGE,
    sourceUrl: 'https://cdn.example.com/media/9f8e7d?token=SECRET-SIGNATURE&exp=1700000000',
    sourceType: 'file',
    container: 'mp4',
    downloadability: 'direct',
    conversionRequired: false,
    formats: [directFormat],
    defaultFormatId: 'direct',
    height: 1080,
    warnings: [],
    detectedBy: ['html5'],
    verified: true,
    discoveredAt: 1,
    ...overrides,
  };
}

function hlsVideo(id = 'hls-1'): DiscoveredVideo {
  return mp4Video({
    id,
    title: 'Live replay',
    sourceUrl: 'https://cdn.example.com/hls/master.m3u8?token=abc',
    sourceType: 'hls',
    downloadability: 'requires-assembly',
    formats: [
      { id: 'hls:1', kind: 'stream', label: 'MP4, 1080p', extension: 'mp4', height: 1080, hlsVariantIndex: 1 },
      { id: 'hls:0', kind: 'stream', label: 'MP4, 360p', extension: 'mp4', height: 360, hlsVariantIndex: 0 },
    ],
    defaultFormatId: 'hls:1',
  });
}

interface World {
  storage: MemoryStorage;
  downloads: FakeDownloads;
  offscreen: FakeOffscreen;
  recorder: ReturnType<typeof eventRecorder>;
  manager: DownloadManager;
  /** Creates a fresh manager over the same storage and browser, as after a service worker restart. */
  restart(): Promise<DownloadManager>;
}

function world(settings = {}, access = { allSites: false }): World {
  const storage = new MemoryStorage();
  const downloads = new FakeDownloads();
  const offscreen = new FakeOffscreen();
  const recorder = eventRecorder();
  let clock = 1000;
  const newId = sequentialIds();
  const create = () =>
    new DownloadManager({ downloads, storage, offscreen, getSettings: settingsProvider(settings), getAccess: async () => access, emit: recorder.emit, now: () => (clock += 10), newId });
  const w: World = {
    storage,
    downloads,
    offscreen,
    recorder,
    manager: create(),
    async restart() {
      w.manager = create();
      await w.manager.ready;
      return w.manager;
    },
  };
  return w;
}

const stored = (w: World) => (w.storage.data[TASKS_KEY] as DownloadTask[]) ?? [];

describe('direct downloads', () => {
  let w: World;
  beforeEach(() => {
    w = world();
  });

  it('hands the URL to the browser instead of fetching it (requirement 12)', async () => {
    const task = await w.manager.start(mp4Video(), 'direct', 7);
    expect(w.downloads.calls).toEqual([
      { url: 'https://cdn.example.com/media/9f8e7d?token=SECRET-SIGNATURE&exp=1700000000', filename: 'Cooking_basics_knife_skills_1080p.mp4', conflictAction: 'uniquify', saveAs: false },
    ]);
    expect(task).toMatchObject({ state: 'running', kind: 'direct', downloadId: 1, tabId: 7 });
    // No offscreen work, so nothing in the extension ever buffers the media.
    expect(w.offscreen.started).toEqual([]);
  });

  it('builds a safe filename that never contains the signed query string (requirement 14)', async () => {
    const task = await w.manager.start(mp4Video({ title: '../../etc/passwd?token=SECRET' }), 'direct', 1);
    expect(task.filename).toBe('etc_passwd_token=SECRET_1080p.mp4');
    expect(task.filename).not.toMatch(/[\\/?]/);
    const fromUrlOnly = await w.manager.start(mp4Video({ id: 'v2', title: '' }), 'direct', 1);
    expect(fromUrlOnly.filename).toBe('video_1080p.mp4');
    expect(fromUrlOnly.filename).not.toContain('SECRET-SIGNATURE');
  });

  it('avoids overwriting by asking the browser to uniquify, and honours the save-as setting', async () => {
    const asking = world({ askWhereToSave: true, includeResolutionInFilename: false });
    await asking.manager.start(mp4Video(), 'direct', 1);
    expect(asking.downloads.calls[0]).toMatchObject({ conflictAction: 'uniquify', saveAs: true, filename: 'Cooking_basics_knife_skills.mp4' });
  });

  it('reports progress and completion', async () => {
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    w.downloads.progress(1, 2_500_000, 10_000_000);
    await w.manager.pollProgress();
    expect(w.manager.get(task.id)!.progress).toMatchObject({ bytesReceived: 2_500_000, totalBytes: 10_000_000, fraction: 0.25 });

    await w.manager.handleDownloadChanged(w.downloads.rename(1, '/Users/test/Downloads/Cooking_basics_knife_skills_1080p (1).mp4'));
    expect(w.manager.get(task.id)!.filename).toBe('Cooking_basics_knife_skills_1080p (1).mp4');
    await w.manager.handleDownloadChanged(w.downloads.complete(1, { fileSize: 10_000_000 }));
    const done = w.manager.get(task.id)!;
    expect(done.state).toBe('completed');
    expect(done.filename).toBe('Cooking_basics_knife_skills_1080p (1).mp4');
    expect(done.outcome).toMatch(/original MP4 file unchanged \(9\.5 MB\)/);
    expect(w.recorder.ofType('DOWNLOAD_COMPLETED')).toHaveLength(1);
  });

  it('warns when the server says the ".mp4" it saved is really another format', async () => {
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    await w.manager.handleDownloadChanged(w.downloads.complete(1, { mime: 'video/webm', fileSize: 4096 }));
    const done = w.manager.get(task.id)!;
    expect(done.state).toBe('completed');
    expect(done.warnings.join(' ')).toMatch(/reports this file as video\/webm, not MP4.*rename it to \.webm/);
    // A plain MP4 gets no such warning.
    const other = await w.manager.start(mp4Video({ id: 'v2' }), 'direct', 1);
    await w.manager.handleDownloadChanged(w.downloads.complete(2, { mime: 'video/mp4', fileSize: 4096 }));
    expect(w.manager.get(other.id)!.warnings).toEqual([]);
  });

  it('does not start the same download twice', async () => {
    const first = await w.manager.start(mp4Video(), 'direct', 1);
    const second = await w.manager.start(mp4Video(), 'direct', 1);
    expect(second.id).toBe(first.id);
    expect(w.downloads.calls).toHaveLength(1);
  });

  it('can reveal a finished download and remove it from the list', async () => {
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    expect(await w.manager.show(task.id)).toBe(false); // not finished yet
    expect(await w.manager.dismiss(task.id)).toBe(false); // cannot dismiss a running task
    await w.manager.handleDownloadChanged(w.downloads.complete(1));
    expect(await w.manager.show(task.id)).toBe(true);
    expect(w.downloads.shown).toEqual([1]);
    expect(await w.manager.dismiss(task.id)).toBe(true);
    expect(w.manager.list()).toEqual([]);
    expect(w.recorder.ofType('TASK_REMOVED')).toEqual([{ type: 'TASK_REMOVED', taskId: task.id }]);
  });
});

describe('download failures are reported, never swallowed (requirement 11)', () => {
  let w: World;
  beforeEach(() => {
    w = world();
  });

  it.each([
    ['SERVER_FORBIDDEN', 'FORBIDDEN', /refused access/],
    ['SERVER_UNAUTHORIZED', 'FORBIDDEN', /refused access/],
    ['SERVER_BAD_CONTENT', 'NOT_FOUND', /not found/],
    ['NETWORK_FAILED', 'NETWORK', /network request failed/],
    ['NETWORK_TIMEOUT', 'TIMEOUT', /too long/],
    ['FILE_NO_SPACE', 'DISK', /could not be written/],
    ['FILE_ACCESS_DENIED', 'DISK', /could not be written/],
    ['FILE_BLOCKED', 'DOWNLOAD_FAILED', /blocked this download/],
    ['SOMETHING_NEW', 'DOWNLOAD_FAILED', /could not complete/],
  ])('maps %s to a clear message', async (reason, code, message) => {
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    await w.manager.handleDownloadChanged(w.downloads.interrupt(1, reason));
    const failed = w.manager.get(task.id)!;
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatchObject({ code });
    expect(failed.error!.message).toMatch(message);
    expect(failed.error!.detail).toContain(reason);
    expect(w.recorder.ofType('DOWNLOAD_FAILED').at(-1)!.task.id).toBe(task.id);
  });

  it('treats a user cancellation in the browser as cancelled, not failed', async () => {
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    await w.manager.handleDownloadChanged(w.downloads.interrupt(1, 'USER_CANCELED'));
    expect(w.manager.get(task.id)!.state).toBe('cancelled');
    expect(userErrorForInterruptReason('USER_CANCELED').code).toBe('CANCELLED');
  });

  it('reports when the browser refuses to start a download at all', async () => {
    w.downloads.failNext = 'Invalid URL';
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    expect(task.state).toBe('failed');
    expect(task.error).toMatchObject({ code: 'DOWNLOAD_FAILED', detail: 'Invalid URL' });
  });

  it('does not call a saved web page a successful video download', async () => {
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    await w.manager.handleDownloadChanged(w.downloads.complete(1, { mime: 'text/html', fileSize: 2048 }));
    const result = w.manager.get(task.id)!;
    expect(result.state).toBe('failed');
    expect(result.error).toMatchObject({ code: 'OUTPUT_INVALID' });
    expect(result.error!.message).toMatch(/text\/html document instead of the video/);
  });

  it('does not call an empty file a successful download', async () => {
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    const delta = w.downloads.complete(1, { fileSize: 0 });
    Object.assign(w.downloads.items.get(1)!, { fileSize: 0, totalBytes: 0, bytesReceived: 0 });
    await w.manager.handleDownloadChanged(delta);
    expect(w.manager.get(task.id)!.error).toMatchObject({ code: 'OUTPUT_INVALID', message: expect.stringMatching(/empty file/) });
  });

  it('rejects requests it must not act on (requirement 10)', async () => {
    await expect(w.manager.start(mp4Video({ downloadability: 'unsupported', formats: [], reason: 'This content is protected by DRM and cannot be downloaded.' }), 'direct', 1)).rejects.toMatchObject({
      code: 'UNSUPPORTED_FORMAT',
      message: expect.stringMatching(/DRM/),
    });
    await expect(w.manager.start(mp4Video(), 'no-such-format', 1)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(w.manager.start(mp4Video({ sourceUrl: undefined }), 'direct', 1)).rejects.toMatchObject({ code: 'INVALID_URL' });
    await expect(w.manager.start(mp4Video({ sourceUrl: 'javascript:alert(1)' }), 'direct', 1)).rejects.toMatchObject({ code: 'UNSAFE_URL' });
    await expect(w.manager.start(mp4Video({ sourceUrl: 'file:///etc/passwd' }), 'direct', 1)).rejects.toMatchObject({ code: 'UNSAFE_URL' });
    await expect(w.manager.start(mp4Video({ sourceUrl: 'http://192.168.1.1/admin/backup.mp4' }), 'direct', 1)).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });
    expect(w.downloads.calls).toEqual([]);
    expect(w.manager.list()).toEqual([]);
  });
});

describe('assembled downloads', () => {
  it('sends a fully specified job to the offscreen document', async () => {
    const w = world({ preferredQuality: '720' }, { allSites: true });
    const task = await w.manager.start(hlsVideo(), 'hls:0', 3);
    expect(task).toMatchObject({ state: 'running', kind: 'stream' });
    expect(w.offscreen.started).toEqual([
      { kind: 'hls', jobId: task.id, manifestUrl: 'https://cdn.example.com/hls/master.m3u8?token=abc', pageUrl: PAGE, variantIndex: 0, credentials: 'include', preferredQuality: '720' },
    ]);
    // Nothing has been handed to the browser yet.
    expect(w.downloads.calls).toEqual([]);
  });

  it('never sends cookies without site access', async () => {
    const w = world({}, { allSites: false });
    await w.manager.start(hlsVideo(), 'hls:1', 3);
    expect(w.offscreen.started[0]).toMatchObject({ credentials: 'omit' });
  });

  it('builds DASH and conversion jobs from the chosen format', async () => {
    const w = world();
    const dash = mp4Video({
      id: 'dash-1',
      sourceUrl: 'https://cdn.example.com/dash/manifest.mpd',
      sourceType: 'dash',
      downloadability: 'requires-assembly',
      formats: [{ id: 'dash:0', kind: 'stream', label: 'MP4, 720p', extension: 'mp4', height: 720, dashVideoId: 'v720', dashAudioId: 'a1' }],
    });
    await w.manager.start(dash, 'dash:0', 1);
    expect(w.offscreen.started[0]).toMatchObject({ kind: 'dash', manifestUrl: 'https://cdn.example.com/dash/manifest.mpd', videoId: 'v720', audioId: 'a1' });

    const webm = mp4Video({
      id: 'webm-1',
      sourceUrl: 'https://cdn.example.com/clip.webm',
      container: 'webm',
      downloadability: 'requires-conversion',
      formats: [
        { id: 'convert', kind: 'convert', label: 'MP4, original codecs', extension: 'mp4' },
        { id: 'convert-h264', kind: 'convert', reencode: true, label: 'MP4, H.264 + AAC', extension: 'mp4' },
        { id: 'original', kind: 'original', label: 'Original WEBM', extension: 'webm' },
      ],
    });
    await w.manager.start(webm, 'convert', 1);
    expect(w.offscreen.started[1]).toMatchObject({ kind: 'convert', sourceUrl: 'https://cdn.example.com/clip.webm', reencode: false });
    // Re-encoding happens only when the user picks the format that says so.
    // (Finish one job first: only a bounded number run at once.)
    await w.manager.handleOffscreenEvent({ type: 'JOB_FAILED', jobId: w.offscreen.started[0]!.jobId, error: { code: 'NETWORK', message: 'x' } });
    await w.manager.start(webm, 'convert-h264', 1);
    expect(w.offscreen.started[2]).toMatchObject({ kind: 'convert', sourceUrl: 'https://cdn.example.com/clip.webm', reencode: true });

    const original = await w.manager.start(webm, 'original', 1);
    expect(original.filename).toBe('Cooking_basics_knife_skills_1080p.webm');
    expect(w.downloads.calls.at(-1)).toMatchObject({ url: 'https://cdn.example.com/clip.webm' });
  });

  it('follows a job from progress to a saved file, then frees its resources', async () => {
    const w = world();
    const task = await w.manager.start(hlsVideo(), 'hls:1', 3);
    await w.manager.handleOffscreenEvent({ type: 'JOB_PROGRESS', jobId: task.id, progress: { fraction: 0.4, stage: 'Fetching and assembling segments' } });
    expect(w.manager.get(task.id)!.progress).toMatchObject({ fraction: 0.4, stage: 'Fetching and assembling segments' });

    await w.manager.handleOffscreenEvent({
      type: 'JOB_READY',
      jobId: task.id,
      blobUrl: 'blob:chrome-extension://abc/1234',
      sizeBytes: 50_000_000,
      outcome: 'Assembled H.264 video + AAC audio into MP4 without re-encoding.',
      warnings: ['Subtitles are not included in the download.'],
      extension: 'mp4',
    });
    expect(w.manager.get(task.id)!).toMatchObject({ state: 'saving', downloadId: 1 });
    expect(w.downloads.calls).toEqual([{ url: 'blob:chrome-extension://abc/1234', filename: 'Live_replay_1080p.mp4', conflictAction: 'uniquify', saveAs: false }]);
    expect(w.offscreen.released).toEqual([]);

    await w.manager.handleDownloadChanged(w.downloads.complete(1, { fileSize: 50_000_000 }));
    const done = w.manager.get(task.id)!;
    expect(done.state).toBe('completed');
    expect(done.outcome).toBe('Assembled H.264 video + AAC audio into MP4 without re-encoding. (47.7 MB)');
    expect(done.warnings).toEqual(['Subtitles are not included in the download.']);
    expect(w.offscreen.released).toEqual([task.id]);
  });

  it('reports a failed job with the precise reason', async () => {
    const w = world();
    const task = await w.manager.start(hlsVideo(), 'hls:1', 3);
    await w.manager.handleOffscreenEvent({
      type: 'JOB_FAILED',
      jobId: task.id,
      error: { code: 'ENCRYPTED', message: 'This stream is encrypted (AES-128) and cannot be downloaded.', suggestion: 'This extension does not decrypt protected streams.' },
    });
    expect(w.manager.get(task.id)!).toMatchObject({ state: 'failed', error: { code: 'ENCRYPTED' } });
    expect(w.downloads.calls).toEqual([]);
  });

  it('frees the job when saving the result is interrupted', async () => {
    const w = world();
    const task = await w.manager.start(hlsVideo(), 'hls:1', 3);
    await w.manager.handleOffscreenEvent({ type: 'JOB_READY', jobId: task.id, blobUrl: 'blob:chrome-extension://abc/1', sizeBytes: 10, outcome: 'ok', warnings: [], extension: 'mp4' });
    await w.manager.handleDownloadChanged(w.downloads.interrupt(1, 'FILE_NO_SPACE'));
    expect(w.manager.get(task.id)!).toMatchObject({ state: 'failed', error: { code: 'DISK' } });
    expect(w.offscreen.released).toEqual([task.id]);
  });

  it('runs a bounded number of jobs at once and queues the rest', async () => {
    const w = world();
    const tasks = [];
    for (let i = 0; i < MAX_ACTIVE_JOBS + 2; i++) tasks.push(await w.manager.start(hlsVideo(`hls-${i}`), 'hls:1', 1));
    expect(w.offscreen.started).toHaveLength(MAX_ACTIVE_JOBS);
    expect(tasks.map((t) => w.manager.get(t.id)!.state)).toEqual(['running', 'running', 'queued', 'queued']);

    await w.manager.handleOffscreenEvent({ type: 'JOB_FAILED', jobId: tasks[0]!.id, error: { code: 'NETWORK', message: 'x' } });
    expect(w.offscreen.started.map((j) => j.jobId)).toEqual([tasks[0]!.id, tasks[1]!.id, tasks[2]!.id]);
    expect(w.manager.get(tasks[2]!.id)!.state).toBe('running');
    expect(w.manager.get(tasks[3]!.id)!.state).toBe('queued');
  });

  it('ignores stale events and releases results nobody is waiting for', async () => {
    const w = world();
    await w.manager.handleOffscreenEvent({ type: 'JOB_PROGRESS', jobId: 'unknown', progress: { fraction: 0.5 } });
    await w.manager.handleOffscreenEvent({ type: 'JOB_READY', jobId: 'unknown', blobUrl: 'blob:chrome-extension://abc/1', sizeBytes: 1, outcome: '', warnings: [], extension: 'mp4' });
    expect(w.offscreen.released).toEqual(['unknown']);
    expect(w.downloads.calls).toEqual([]);

    const task = await w.manager.start(hlsVideo(), 'hls:1', 1);
    await w.manager.cancel(task.id);
    // A late, out-of-order progress message must not resurrect a cancelled task.
    await w.manager.handleOffscreenEvent({ type: 'JOB_PROGRESS', jobId: task.id, progress: { fraction: 0.9 } });
    expect(w.manager.get(task.id)!.state).toBe('cancelled');
  });
});

describe('cancellation', () => {
  it('cancels a browser download', async () => {
    const w = world();
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    const cancelled = await w.manager.cancel(task.id);
    expect(cancelled).toMatchObject({ state: 'cancelled' });
    expect(w.downloads.cancelled).toEqual([1]);
    // The browser's own notification about the cancellation changes nothing.
    await w.manager.handleDownloadChanged({ id: 1, state: { current: 'interrupted' }, error: { current: 'USER_CANCELED' } });
    expect(w.manager.get(task.id)!.state).toBe('cancelled');
  });

  it('cancels a running job and a queued job', async () => {
    const w = world();
    const tasks = [];
    for (let i = 0; i < MAX_ACTIVE_JOBS + 1; i++) tasks.push(await w.manager.start(hlsVideo(`hls-${i}`), 'hls:1', 1));
    const queued = tasks[MAX_ACTIVE_JOBS]!;
    await w.manager.cancel(queued.id);
    expect(w.manager.get(queued.id)!.state).toBe('cancelled');
    await w.manager.cancel(tasks[0]!.id);
    expect(w.offscreen.cancelled).toContain(tasks[0]!.id);
    expect(w.offscreen.released).toContain(tasks[0]!.id);
    // The cancelled queued job is never started when a slot frees up.
    expect(w.offscreen.started.map((j) => j.jobId)).not.toContain(queued.id);
  });

  it('is a no-op for unknown and finished tasks', async () => {
    const w = world();
    expect(await w.manager.cancel('nope')).toBeNull();
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    await w.manager.handleDownloadChanged(w.downloads.complete(1));
    expect((await w.manager.cancel(task.id))!.state).toBe('completed');
  });
});

describe('service worker restart (requirement 13)', () => {
  it('persists tasks so a restarted worker still knows them', async () => {
    const w = world();
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    expect(stored(w).map((t) => t.id)).toEqual([task.id]);
    const restarted = await w.restart();
    expect(restarted.get(task.id)).toMatchObject({ state: 'running', downloadId: 1 });
  });

  it('picks up a browser download that finished while the worker was stopped', async () => {
    const w = world();
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    w.downloads.complete(1, { fileSize: 3_000_000 }); // no event delivered: the worker was asleep
    const restarted = await w.restart();
    expect(restarted.get(task.id)).toMatchObject({ state: 'completed' });
    expect(restarted.get(task.id)!.outcome).toMatch(/2\.9 MB/);
  });

  it('picks up a browser download that failed while the worker was stopped', async () => {
    const w = world();
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    w.downloads.interrupt(1, 'NETWORK_FAILED');
    const restarted = await w.restart();
    expect(restarted.get(task.id)).toMatchObject({ state: 'failed', error: { code: 'NETWORK' } });
  });

  it('keeps showing a download that is still in progress, with current numbers', async () => {
    const w = world();
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    w.downloads.progress(1, 600, 1000);
    const restarted = await w.restart();
    expect(restarted.get(task.id)).toMatchObject({ state: 'running', progress: { bytesReceived: 600, totalBytes: 1000, fraction: 0.6 } });
  });

  it('keeps a job that the offscreen document is still working on', async () => {
    const w = world();
    const task = await w.manager.start(hlsVideo(), 'hls:1', 1);
    const restarted = await w.restart();
    expect(restarted.get(task.id)!.state).toBe('running');
    // …and its result is still accepted after the restart.
    await restarted.handleOffscreenEvent({ type: 'JOB_READY', jobId: task.id, blobUrl: 'blob:chrome-extension://abc/9', sizeBytes: 5, outcome: 'ok', warnings: [], extension: 'mp4' });
    expect(restarted.get(task.id)!.state).toBe('saving');
  });

  it('tells the truth when a job did not survive: interrupted, not "running"', async () => {
    const w = world();
    const running = await w.manager.start(hlsVideo('a'), 'hls:1', 1);
    const alsoRunning = await w.manager.start(hlsVideo('b'), 'hls:1', 1);
    const queued = await w.manager.start(hlsVideo('c'), 'hls:1', 1);
    w.offscreen.active = null; // the offscreen document is gone
    const restarted = await w.restart();
    for (const task of [running, alsoRunning, queued]) {
      expect(restarted.get(task.id)).toMatchObject({ state: 'interrupted', error: { code: 'INTERRUPTED' } });
      expect(restarted.get(task.id)!.error!.suggestion).toMatch(/Start the download again/);
    }
    expect(stored(w).every((t) => isFinal(t.state))).toBe(true);
  });

  it('reports a download the browser has forgotten as interrupted', async () => {
    const w = world();
    const task = await w.manager.start(mp4Video(), 'direct', 1);
    w.downloads.items.clear();
    const restarted = await w.restart();
    expect(restarted.get(task.id)).toMatchObject({ state: 'interrupted' });
  });

  it('survives corrupted stored state', async () => {
    const w = world();
    w.storage.data[TASKS_KEY] = 'not an array';
    expect((await w.restart()).list()).toEqual([]);
    w.storage.data[TASKS_KEY] = [null, { nonsense: true }, 42];
    expect((await w.restart()).list()).toEqual([]);
  });

  it('keeps only a bounded history of finished tasks', async () => {
    const w = world();
    for (let i = 0; i < 30; i++) {
      await w.manager.start(mp4Video({ id: `v${i}` }), 'direct', 1);
      await w.manager.handleDownloadChanged(w.downloads.complete(i + 1));
    }
    expect(w.manager.list().length).toBeLessThanOrEqual(21);
    expect(stored(w).length).toBeLessThanOrEqual(21);
  });
});
