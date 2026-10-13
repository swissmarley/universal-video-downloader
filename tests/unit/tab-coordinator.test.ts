import { describe, expect, it } from 'vitest';
import { injectionError, ScanCoordinator, SCANS_KEY, type InspectContext, type ScanDeps, type TabLike } from '../../src/background/tab-coordinator';
import type { ContentCommand } from '../../src/shared/messages';
import type { DiscoveredVideo, FrameScanResult, ObservedRequest, RawCandidate, SourceAssessment, TabScanState } from '../../src/shared/types';
import { eventRecorder, MemoryStorage, settingsProvider } from '../support/fake-chrome';

const PAGE = 'https://videos.example.com/watch?v=1';
const OTHER_PAGE = 'https://videos.example.com/watch?v=2';
const TAB = 5;

const candidate = (url: string, extra: Partial<RawCandidate> = {}): RawCandidate => ({ url, strategy: 'html5', kind: 'file', frameUrl: PAGE, observedAt: 1, playable: true, ...extra });

const frame = (overrides: Partial<FrameScanResult> = {}): FrameScanResult => ({
  frameUrl: PAGE,
  isTopFrame: true,
  pageTitle: 'Cooking basics',
  candidates: [candidate('https://cdn.example.com/v/clip.mp4')],
  frames: [],
  strategyErrors: [],
  truncated: false,
  ...overrides,
});

/** A promise that resolves when the test says so. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface WorldOptions {
  tab?: TabLike | null;
  frames?: Record<number, FrameScanResult | Error | 'never'>;
  injectError?: string;
  observed?: ObservedRequest[];
  inspect?: (video: DiscoveredVideo, ctx: InspectContext) => Promise<SourceAssessment | null>;
  allSites?: boolean;
  settings?: Parameters<typeof settingsProvider>[0];
}

function world(options: WorldOptions = {}) {
  const storage = new MemoryStorage();
  const recorder = eventRecorder();
  const state = {
    tab: options.tab === undefined ? ({ id: TAB, url: PAGE, title: 'Cooking basics' } as TabLike) : options.tab,
    frames: options.frames ?? { 0: frame() },
    injectError: options.injectError,
    /** Injection into all frames fails, but the main frame alone is accessible. */
    allFramesError: undefined as string | undefined,
    observed: options.observed ?? [],
    commands: [] as { frameId: number; command: ContentCommand }[],
    injections: 0,
    clearedTabs: [] as number[],
    inspected: [] as string[],
    /** Runs between injection and the frames' answers. */
    beforeFramesAnswer: undefined as undefined | (() => Promise<void> | void),
  };

  const deps: ScanDeps = {
    tabs: {
      get: async (tabId) => {
        if (!state.tab || state.tab.id !== tabId) throw new Error(`No tab with id: ${tabId}.`);
        return { ...state.tab };
      },
      query: async () => (state.tab ? [{ ...state.tab }] : []),
      sendMessage: async (_tabId, command, { frameId }) => {
        state.commands.push({ frameId, command });
        await state.beforeFramesAnswer?.();
        const reply = state.frames[frameId];
        if (reply === 'never') return new Promise(() => {});
        if (reply instanceof Error) throw reply;
        return structuredClone(reply);
      },
    },
    scripting: {
      executeScript: async (injection) => {
        state.injections++;
        if (state.injectError) throw new Error(state.injectError);
        if (injection.target.allFrames && state.allFramesError) throw new Error(state.allFramesError);
        const ids = Object.keys(state.frames).map(Number);
        return (injection.target.allFrames ? ids : ids.filter((id) => id === 0)).map((frameId) => ({ frameId }));
      },
    },
    storage,
    observer: {
      getForTab: async () => state.observed,
      clearTab: async (tabId) => {
        state.clearedTabs.push(tabId);
      },
    },
    getSettings: settingsProvider(options.settings),
    getAccess: async () => ({ allSites: options.allSites ?? true }),
    inspect: async (video, ctx) => {
      state.inspected.push(video.id);
      return options.inspect ? options.inspect(video, ctx) : null;
    },
    emit: recorder.emit,
    now: () => 1_700_000_000_000,
  };
  const create = () => new ScanCoordinator(deps);
  return { state, storage, recorder, deps, coordinator: create(), create };
}

const storedState = (w: ReturnType<typeof world>): TabScanState | undefined => (w.storage.data[SCANS_KEY] as Record<string, TabScanState> | undefined)?.[String(TAB)];

describe('scanning a tab', () => {
  it('injects the scanner, collects frames, builds the list and completes', async () => {
    const w = world();
    const { view, done } = await w.coordinator.scan(TAB, 'scan-1');
    expect(w.state.injections).toBe(1);
    expect(w.state.commands).toEqual([{ frameId: 0, command: { type: 'SCAN_FRAME', scanId: 'scan-1', watch: true } }]);
    expect(view.scan).toMatchObject({ tabId: TAB, scanId: 'scan-1', pageUrl: PAGE, framesScanned: 1 });
    expect(view.scan!.videos).toHaveLength(1);
    expect(view.scan!.videos[0]).toMatchObject({ downloadability: 'direct', title: 'Cooking basics', sourceUrl: 'https://cdn.example.com/v/clip.mp4' });

    await done;
    expect(storedState(w)).toMatchObject({ status: 'completed', scanId: 'scan-1' });
    const types = w.recorder.events.map((e) => e.type);
    expect(types[0]).toBe('DISCOVERY_PROGRESS');
    expect(types).toContain('VIDEO_DISCOVERED');
    expect(types.at(-1)).toBe('DISCOVERY_COMPLETED');
  });

  it('scans the active tab when none is named', async () => {
    const w = world();
    const { view } = await w.coordinator.scan(undefined, 'scan-1');
    expect(view.tabId).toBe(TAB);
  });

  it('respects the setting that turns off watching', async () => {
    const w = world({ settings: { watchForChanges: false } });
    await w.coordinator.scan(TAB, 'scan-1');
    expect(w.state.commands[0]!.command).toMatchObject({ watch: false });
  });

  it('aggregates several frames and attributes sources to the frame they were found in (requirement 8)', async () => {
    const embedUrl = 'https://player.video-host.example/embed/abc';
    const w = world({
      frames: {
        0: frame({ candidates: [], frames: [{ url: embedUrl, width: 640, height: 360, looksLikePlayer: true }] }),
        7: frame({ frameUrl: embedUrl, isTopFrame: false, pageTitle: 'Player', candidates: [candidate('https://cdn.video-host.example/v.mp4', { frameUrl: embedUrl, title: 'Embedded clip' })] }),
      },
    });
    const { view, done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    expect(view.scan!.framesScanned).toBe(2);
    expect(view.scan!.videos).toHaveLength(1);
    expect(view.scan!.videos[0]).toMatchObject({ title: 'Embedded clip', frameUrl: embedUrl, sourceType: 'file', pageUrl: PAGE });
  });

  it('reports an embedded player it could not look into instead of saying nothing', async () => {
    const embedUrl = 'https://player.video-host.example/embed/abc';
    const w = world({ allSites: false, frames: { 0: frame({ candidates: [], frames: [{ url: embedUrl, width: 640, height: 360, looksLikePlayer: true }] }) } });
    const { view } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan!.videos).toHaveLength(1);
    expect(view.scan!.videos[0]).toMatchObject({ sourceType: 'frame', downloadability: 'investigate', formats: [] });
  });

  it('keeps going when one frame does not answer or throws', async () => {
    const w = world({ frames: { 0: frame(), 3: new Error('Could not establish connection. Receiving end does not exist.'), 4: frame({ frameUrl: 'not a url' }) } });
    const { view, done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    expect(view.scan).toMatchObject({ framesScanned: 1, framesSkipped: 2 });
    expect(view.scan!.videos).toHaveLength(1);
    expect(storedState(w)!.notes.join(' ')).toMatch(/2 frame\(s\) did not answer/);
  });

  it('falls back to the main frame when injecting into every frame is refused', async () => {
    const w = world({ frames: { 0: frame(), 9: frame({ frameUrl: 'https://other.example.net/embed', isTopFrame: false }) } });
    w.state.allFramesError = 'Cannot access contents of url "https://other.example.net/embed".';
    const { view, done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    expect(w.state.injections).toBe(2);
    expect(w.state.commands.map((c) => c.frameId)).toEqual([0]);
    expect(view.scan).toMatchObject({ status: 'completed', framesScanned: 1 });
    expect(view.scan!.videos).toHaveLength(1);
    expect(storedState(w)!.notes.join(' ')).toMatch(/Embedded frames could not be scanned/);
  });

  it('adds what the network observer recorded, deduplicated against the DOM', async () => {
    const w = world({
      observed: [
        { url: 'https://cdn.example.com/v/clip.mp4', tabId: TAB, frameId: 0, resourceType: 'media', mimeType: 'video/mp4', statusCode: 206, totalBytes: 9_000_000, observedAt: 2 },
        { url: 'https://cdn.example.com/hls/master.m3u8', tabId: TAB, frameId: 0, resourceType: 'xmlhttprequest', mimeType: 'application/vnd.apple.mpegurl', statusCode: 200, observedAt: 3 },
      ],
    });
    const { view } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan!.videos.map((v) => v.sourceType).sort()).toEqual(['file', 'hls']);
    const file = view.scan!.videos.find((v) => v.sourceType === 'file')!;
    expect(file.detectedBy.sort()).toEqual(['html5', 'network']);
    expect(file.sizeBytes).toBe(9_000_000);
  });

  it('surfaces detector failures as notes rather than failing the scan', async () => {
    const w = world({ frames: { 0: frame({ strategyErrors: [{ strategy: 'metadata', message: 'bad json' }], truncated: true }) } });
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    const notes = storedState(w)!.notes.join(' ');
    expect(notes).toMatch(/metadata detector failed/);
    expect(notes).toMatch(/list was shortened/);
    expect(storedState(w)!.status).toBe('completed');
  });
});

describe('inspection', () => {
  const hlsFrame = frame({ candidates: [candidate('https://cdn.example.com/hls/master.m3u8', { kind: 'hls', playable: false }), candidate('https://cdn.example.com/hls/720p/index.m3u8', { kind: 'hls', playable: false })] });

  it('applies verdicts and removes sources that turn out to be parts of a stream', async () => {
    const w = world({
      frames: { 0: hlsFrame },
      inspect: async (video) =>
        video.sourceUrl!.endsWith('master.m3u8')
          ? {
              downloadability: 'requires-assembly',
              formats: [{ id: 'hls:0', kind: 'stream', label: 'MP4, 720p', extension: 'mp4', height: 720, hlsVariantIndex: 0 }],
              defaultFormatId: 'hls:0',
              conversionRequired: false,
              verified: true,
              warnings: [],
              duration: 600,
              childUrls: ['https://cdn.example.com/hls/720p/index.m3u8'],
            }
          : null,
    });
    const { view, done } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan!.videos).toHaveLength(2); // preliminary list still has the variant
    await done;
    const final = storedState(w)!;
    expect(final.videos).toHaveLength(1);
    expect(final.videos[0]).toMatchObject({ sourceUrl: 'https://cdn.example.com/hls/master.m3u8', downloadability: 'requires-assembly', duration: 600, verified: true });
    expect(final.videos[0]!.formats).toHaveLength(1);
  });

  it('shows protected streams as unsupported without a download option (requirement 9)', async () => {
    const w = world({
      frames: { 0: frame({ candidates: [candidate('https://cdn.example.com/drm/manifest.mpd', { kind: 'dash', playable: false })] }) },
      inspect: async () => ({
        downloadability: 'unsupported',
        formats: [],
        conversionRequired: false,
        verified: true,
        warnings: [],
        isProtected: true,
        reason: 'This content is protected by DRM and cannot be downloaded.',
        suggestion: 'This extension does not bypass content protection.',
        childUrls: [],
      }),
    });
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    const video = storedState(w)!.videos[0]!;
    expect(video).toMatchObject({ downloadability: 'unsupported', isProtected: true, formats: [] });
    expect(video.reason).toMatch(/DRM/);
  });

  it('does not inspect sources that are already known to be unsupported', async () => {
    const w = world({ frames: { 0: frame({ candidates: [candidate('https://cdn.example.com/locked.mp4', { isProtected: true })] }) } });
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    expect(w.state.inspected).toEqual([]);
  });

  it('survives an inspector that throws', async () => {
    const w = world({
      inspect: async () => {
        throw new Error('unexpected');
      },
    });
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    expect(storedState(w)).toMatchObject({ status: 'completed' });
    expect(storedState(w)!.videos).toHaveLength(1);
  });
});

describe('pages that cannot be scanned', () => {
  it.each([
    ['chrome://extensions/', 'RESTRICTED_PAGE'],
    ['https://chromewebstore.google.com/detail/abc', 'RESTRICTED_PAGE'],
    ['file:///Users/me/clip.html', 'RESTRICTED_PAGE'],
    [undefined, 'NO_ACCESS'],
  ])('explains why %s cannot be scanned', async (url, code) => {
    const w = world({ tab: { id: TAB, url, title: 't' } });
    const { view } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan).toMatchObject({ status: 'failed', error: { code } });
    expect(w.state.injections).toBe(0);
    expect(w.recorder.ofType('DISCOVERY_FAILED')).toHaveLength(1);
  });

  it('maps injection failures to what they mean', async () => {
    expect(injectionError(new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.')).code).toBe('NO_ACCESS');
    expect(injectionError(new Error('No tab with id: 12.')).code).toBe('TAB_CLOSED');
    expect(injectionError(new Error('The extensions gallery cannot be scripted.')).code).toBe('RESTRICTED_PAGE');
    expect(injectionError(new Error('Cannot access a chrome:// URL')).code).toBe('RESTRICTED_PAGE');

    const w = world({ injectError: 'Cannot access contents of the page. Extension manifest must request permission to access the respective host.' });
    const { view } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan).toMatchObject({ status: 'failed', error: { code: 'NO_ACCESS' } });
  });

  it('fails clearly when there is no tab or it closed', async () => {
    await expect(world({ tab: null }).coordinator.scan(undefined, 'scan-1')).rejects.toMatchObject({ code: 'TAB_CLOSED' });
    const w = world();
    w.state.beforeFramesAnswer = () => {
      w.state.tab = null; // the tab closes mid-scan
    };
    const { view } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan).toMatchObject({ status: 'failed', error: { code: 'TAB_CLOSED' } });
  });
});

describe('navigation during scanning (requirement 15)', () => {
  it('discards results when the tab navigated before the frames answered', async () => {
    const w = world();
    w.state.beforeFramesAnswer = () => {
      // The user navigates; the old document's scanner still answers with its own URL.
      w.state.tab = { id: TAB, url: OTHER_PAGE, title: 'Another video' };
    };
    const { view } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan).toMatchObject({ status: 'failed', error: { code: 'NAVIGATED' }, videos: [] });
    // Nothing found on the old page is attributed to the new one.
    const now = await w.coordinator.getTabView(TAB);
    expect(now.pageUrl).toBe(OTHER_PAGE);
    expect(now.scan).toBeNull();
    expect(await w.coordinator.findVideo(TAB, view.scan!.videos[0]?.id ?? 'any')).toBeNull();
  });

  it('discards results when the answering document is not the page that was scanned', async () => {
    // The new page loaded quickly enough to answer the scan request itself.
    const w = world({ frames: { 0: frame({ frameUrl: OTHER_PAGE, candidates: [candidate('https://cdn.example.com/other.mp4', { frameUrl: OTHER_PAGE })] }) } });
    const { view } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan).toMatchObject({ status: 'failed', error: { code: 'NAVIGATED' } });
    expect(view.scan!.videos).toEqual([]);
  });

  it('cancels inspection in flight and drops its results when the page changes', async () => {
    const gate = deferred<SourceAssessment | null>();
    let signal: AbortSignal | undefined;
    const w = world({
      inspect: (_video, ctx) => {
        signal = ctx.signal;
        return gate.promise;
      },
    });
    const { view, done } = await w.coordinator.scan(TAB, 'scan-1');
    expect(view.scan!.videos).toHaveLength(1);
    const videoId = view.scan!.videos[0]!.id;

    await w.coordinator.handlePageChange(TAB, OTHER_PAGE);
    expect(signal?.aborted).toBe(true);
    expect(w.recorder.ofType('DISCOVERY_FAILED').at(-1)).toMatchObject({ scanId: 'scan-1', error: { code: 'NAVIGATED' } });
    expect(w.recorder.ofType('TAB_INVALIDATED')).toEqual([{ type: 'TAB_INVALIDATED', tabId: TAB }]);

    // The inspection finishes late. Its verdict must not be stored or announced.
    const eventsBefore = w.recorder.events.length;
    gate.resolve({ downloadability: 'direct', formats: [], conversionRequired: false, verified: true, warnings: [], childUrls: [] });
    await done;
    expect(w.recorder.events.length).toBe(eventsBefore);
    expect(w.recorder.ofType('DISCOVERY_COMPLETED')).toEqual([]);
    expect(storedState(w)).toMatchObject({ stale: true, videos: [] });
    expect(await w.coordinator.findVideo(TAB, videoId)).toBeNull();
  });

  it('a new scan supersedes one still in progress', async () => {
    const gate = deferred<SourceAssessment | null>();
    let calls = 0;
    const w = world({ inspect: () => (++calls === 1 ? gate.promise : Promise.resolve(null)) });
    const first = await w.coordinator.scan(TAB, 'scan-1');
    const second = await w.coordinator.scan(TAB, 'scan-2');
    await second.done;
    gate.resolve(null);
    await first.done;
    expect(storedState(w)).toMatchObject({ scanId: 'scan-2', status: 'completed' });
    expect(w.recorder.ofType('DISCOVERY_COMPLETED').map((e) => e.scanId)).toEqual(['scan-2']);
  });

  it('keeps results across fragment-only changes and same-page updates', async () => {
    const w = world();
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    await w.coordinator.handlePageChange(TAB, `${PAGE}#comments`);
    await w.coordinator.handlePageChange(TAB, PAGE);
    await w.coordinator.handlePageChange(TAB, undefined);
    expect(storedState(w)).toMatchObject({ status: 'completed' });
    expect(storedState(w)!.stale).toBeUndefined();
    expect(w.recorder.ofType('TAB_INVALIDATED')).toEqual([]);
  });

  it('invalidates results when the document unloads or a single-page app changes route', async () => {
    const w = world();
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    await w.coordinator.handlePageChange(TAB, PAGE, true); // same URL, but the document is going away
    expect(storedState(w)).toMatchObject({ stale: true, videos: [] });
    expect((await w.coordinator.getTabView(TAB)).scan).toBeNull();

    const spa = world();
    await (await spa.coordinator.scan(TAB, 'scan-1')).done;
    await spa.coordinator.handlePageChange(TAB, OTHER_PAGE);
    expect(storedState(spa)).toMatchObject({ stale: true });
  });

  it('never hands out results for a page the tab no longer shows', async () => {
    const w = world();
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    expect((await w.coordinator.getTabView(TAB)).scan).not.toBeNull();
    // The tab moved on without the coordinator being told (events can be missed).
    w.state.tab = { id: TAB, url: OTHER_PAGE, title: 'Another video' };
    const view = await w.coordinator.getTabView(TAB);
    expect(view.scan).toBeNull();
    expect(view.pageUrl).toBe(OTHER_PAGE);
  });
});

describe('late discoveries from the page (requirement 3)', () => {
  const late = frame({ candidates: [candidate('https://cdn.example.com/v/clip.mp4'), candidate('https://cdn.example.com/v/late.mp4', { title: 'Late arrival' })] });

  it('adds a video that appears after the scan and inspects only that one', async () => {
    const w = world();
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await done;
    const inspectedBefore = [...w.state.inspected];
    await w.coordinator.handleFrameUpdate(TAB, 0, 'scan-1', late);
    const state = storedState(w)!;
    expect(state.videos.map((v) => v.sourceUrl).sort()).toEqual(['https://cdn.example.com/v/clip.mp4', 'https://cdn.example.com/v/late.mp4']);
    expect(state.status).toBe('completed');
    expect(w.state.inspected.length - inspectedBefore.length).toBe(1);
    expect(w.recorder.ofType('DISCOVERY_COMPLETED')).toHaveLength(2);
  });

  it('ignores a repeated report that brings nothing new', async () => {
    const w = world();
    await (await w.coordinator.scan(TAB, 'scan-1')).done;
    await w.coordinator.handleFrameUpdate(TAB, 0, 'scan-1', late);
    const events = w.recorder.events.length;
    await w.coordinator.handleFrameUpdate(TAB, 0, 'scan-1', late);
    expect(w.recorder.events.length).toBe(events);
    expect(storedState(w)!.videos).toHaveLength(2);
  });

  it('ignores reports for an older scan, another page or a stale tab', async () => {
    const w = world();
    await (await w.coordinator.scan(TAB, 'scan-1')).done;
    await (await w.coordinator.scan(TAB, 'scan-2')).done;
    await w.coordinator.handleFrameUpdate(TAB, 0, 'scan-1', late); // out-of-order message from the old scan
    expect(storedState(w)!.videos).toHaveLength(1);
    await w.coordinator.handleFrameUpdate(TAB, 0, 'scan-2', frame({ frameUrl: OTHER_PAGE, candidates: late.candidates }));
    expect(storedState(w)!.videos).toHaveLength(1);
    await w.coordinator.handleFrameUpdate(99, 0, 'scan-2', late); // unknown tab
    await w.coordinator.handlePageChange(TAB, OTHER_PAGE);
    await w.coordinator.handleFrameUpdate(TAB, 0, 'scan-2', late);
    expect(storedState(w)!.videos).toEqual([]);
  });

  it('folds in a report that arrives while the scan is still inspecting', async () => {
    const gate = deferred<SourceAssessment | null>();
    let first = true;
    const w = world({
      inspect: () => {
        if (first) {
          first = false;
          return gate.promise;
        }
        return Promise.resolve(null);
      },
    });
    const { done } = await w.coordinator.scan(TAB, 'scan-1');
    await w.coordinator.handleFrameUpdate(TAB, 0, 'scan-1', late);
    expect(storedState(w)!.videos).toHaveLength(1); // not yet
    gate.resolve(null);
    await done;
    expect(storedState(w)!.videos).toHaveLength(2);
  });
});

describe('persistence and service worker restarts', () => {
  it('serves stored results to a popup opened later', async () => {
    const w = world();
    await (await w.coordinator.scan(TAB, 'scan-1')).done;
    const restarted = w.create();
    const view = await restarted.getTabView(TAB);
    expect(view.scan).toMatchObject({ scanId: 'scan-1', status: 'completed' });
    expect(await restarted.findVideo(TAB, view.scan!.videos[0]!.id)).not.toBeNull();
  });

  it('reports a scan that was cut off by a restart as interrupted, not as still scanning', async () => {
    const w = world({ inspect: () => new Promise(() => {}) });
    await w.coordinator.scan(TAB, 'scan-1');
    expect(storedState(w)!.status).toBe('inspecting');
    const view = await w.create().getTabView(TAB);
    expect(view.scan).toMatchObject({ status: 'failed', error: { code: 'INTERRUPTED' } });
  });

  it('forgets a tab when it closes', async () => {
    const w = world();
    await (await w.coordinator.scan(TAB, 'scan-1')).done;
    await w.coordinator.handleTabRemoved(TAB);
    expect(storedState(w)).toBeUndefined();
    expect(w.state.clearedTabs).toEqual([TAB]);
  });

  it('describes tabs it knows nothing about', async () => {
    const w = world();
    expect(await w.coordinator.getTabView(TAB)).toMatchObject({ tabId: TAB, scannable: true, scan: null, pageUrl: PAGE });
    expect(await world({ tab: { id: TAB, url: 'chrome://settings/' } }).coordinator.getTabView(TAB)).toMatchObject({ scannable: false });
    expect(await world({ tab: null }).coordinator.getTabView(undefined)).toMatchObject({ tabId: null, scannable: false, scan: null });
  });
});
