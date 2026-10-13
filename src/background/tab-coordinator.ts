/**
 * Scan coordinator: runs a scan of one tab from start to finish and owns its results.
 *
 * A scan injects the content script into every frame the extension may access, collects
 * what each frame found, adds what the network observer recorded for the tab, builds the
 * result list and then inspects each source. Results are persisted in session storage so
 * the popup can be closed and reopened, and so they survive service worker restarts.
 *
 * Results belong to a page, not a tab. Whenever the tab stops showing the page that was
 * scanned, in-flight work is cancelled and stored results are discarded rather than being
 * attributed to the new page.
 */
import { applyAssessment, buildDiscoveredVideos, removeChildSources, sortVideos } from '../discovery/discovery-engine';
import { candidateFromObservedRequest } from '../discovery/network-detector';
import { toUserError, userError, UvdError } from '../shared/errors';
import { createLogger } from '../shared/logger';
import { parseFrameScanResult, type ContentCommand, type TabView, type UiEvent } from '../shared/messages';
import type { KeyValueArea } from '../shared/settings';
import type {
  AccessState,
  DiscoveredVideo,
  FrameInfo,
  FrameScanResult,
  ObservedRequest,
  RawCandidate,
  Settings,
  SourceAssessment,
  TabScanState,
  UserError,
} from '../shared/types';
import { isScannablePageUrl, normalizeForDedupe, parseHttpUrl, samePage } from '../shared/url-utils';

const log = createLogger('scan');

export const SCANS_KEY = 'scans';
const MAX_STORED_TABS = 15;
const FRAME_TIMEOUT_MS = 6000;
const INSPECTION_BUDGET_MS = 25_000;
const INSPECTION_CONCURRENCY = 4;

export interface TabLike {
  id?: number;
  url?: string;
  title?: string;
}

export interface InspectContext {
  pageUrl: string;
  access: AccessState;
  settings: Settings;
  signal: AbortSignal;
}

export interface ScanDeps {
  tabs: {
    get(tabId: number): Promise<TabLike>;
    query(query: { active: boolean; lastFocusedWindow: boolean }): Promise<TabLike[]>;
    sendMessage(tabId: number, message: ContentCommand, options: { frameId: number }): Promise<unknown>;
  };
  scripting: {
    executeScript(injection: { target: { tabId: number; allFrames: boolean }; files: string[] }): Promise<{ frameId: number }[]>;
  };
  storage: KeyValueArea;
  observer: { getForTab(tabId: number): Promise<ObservedRequest[]>; clearTab(tabId: number): Promise<void> };
  getSettings(): Promise<Settings>;
  getAccess(): Promise<AccessState>;
  inspect(video: DiscoveredVideo, ctx: InspectContext): Promise<SourceAssessment | null>;
  emit(event: UiEvent): void;
  now?: () => number;
  contentScriptFile?: string;
}

interface Session {
  scanId: string;
  pageUrl: string;
  abort: AbortController;
  frames: Map<number, FrameScanResult>;
  childUrls: Set<string>;
  /** Evidence fingerprint each listed video was last inspected with. */
  inspected: Map<string, string>;
  /** A frame reported again while the list was being built or inspected. */
  dirty?: boolean;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new UvdError('TIMEOUT')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Maps a scripting/tabs failure to what it means for the user. */
export function injectionError(error: unknown): UserError {
  const message = error instanceof Error ? error.message : String(error);
  if (/no tab with id|tab was closed|frame with id \d+ (was removed|is showing error)/i.test(message)) return userError('TAB_CLOSED', { detail: message });
  if (/cannot be scripted|extensions gallery|chrome:\/\/|chrome-extension:\/\/|cannot access a chrome|error page/i.test(message)) {
    return userError('RESTRICTED_PAGE', { detail: message });
  }
  if (/cannot access contents|permission|manifest must request/i.test(message)) return userError('NO_ACCESS', { detail: message });
  return userError('NO_ACCESS', { detail: message });
}

/** What about a video, if it changed, would change the outcome of inspecting it. */
function evidence(video: DiscoveredVideo): string {
  return `${video.sourceType}|${video.downloadability}|${video.verified ? 1 : 0}|${video.sourceUrl ? normalizeForDedupe(video.sourceUrl) : ''}`;
}

export class ScanCoordinator {
  private readonly sessions = new Map<number, Session>();
  private states: Record<string, TabScanState> = {};
  private readonly ready: Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: ScanDeps) {
    this.now = deps.now ?? Date.now;
    this.ready = this.load();
  }

  // -------------------------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------------------------

  private async load(): Promise<void> {
    try {
      const stored = await this.deps.storage.get(SCANS_KEY);
      const value = stored[SCANS_KEY];
      if (value && typeof value === 'object') this.states = value as Record<string, TabScanState>;
    } catch {
      this.states = {};
    }
    // A scan that was running when the service worker stopped cannot be resumed.
    for (const state of Object.values(this.states)) {
      if (state.status === 'scanning' || state.status === 'inspecting') {
        state.status = 'failed';
        state.error = userError('INTERRUPTED', { message: 'The scan was interrupted before it finished.', suggestion: 'Scan again.' });
      }
    }
  }

  private async save(): Promise<void> {
    const keys = Object.keys(this.states);
    if (keys.length > MAX_STORED_TABS) {
      keys.sort((a, b) => (this.states[a]!.startedAt ?? 0) - (this.states[b]!.startedAt ?? 0));
      for (const key of keys.slice(0, keys.length - MAX_STORED_TABS)) delete this.states[key];
    }
    try {
      await this.deps.storage.set({ [SCANS_KEY]: this.states });
    } catch (error) {
      log.warn('could not persist scan state', error);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------------------------

  private async resolveTab(tabId: number | undefined): Promise<TabLike | null> {
    try {
      if (tabId !== undefined) return await this.deps.tabs.get(tabId);
      const [tab] = await this.deps.tabs.query({ active: true, lastFocusedWindow: true });
      return tab ?? null;
    } catch {
      return null;
    }
  }

  async getTabView(tabId: number | undefined): Promise<TabView> {
    await this.ready;
    const [tab, access] = await Promise.all([this.resolveTab(tabId), this.deps.getAccess()]);
    if (!tab || tab.id === undefined) return { tabId: null, scannable: false, scan: null, access };
    const view: TabView = { tabId: tab.id, scannable: tab.url === undefined ? true : isScannablePageUrl(tab.url), scan: null, access };
    if (tab.url) view.pageUrl = tab.url;
    if (tab.title) view.pageTitle = tab.title;
    const state = this.states[String(tab.id)];
    // Only hand out results for the page the tab is showing right now.
    if (state && !state.stale && (tab.url === undefined || samePage(tab.url, state.pageUrl))) view.scan = state;
    return view;
  }

  async findVideo(tabId: number, videoId: string): Promise<DiscoveredVideo | null> {
    await this.ready;
    const state = this.states[String(tabId)];
    if (!state || state.stale) return null;
    return state.videos.find((video) => video.id === videoId) ?? null;
  }

  // -------------------------------------------------------------------------------------------
  // Scanning
  // -------------------------------------------------------------------------------------------

  /**
   * Scans a tab. Resolves once the frames have reported and the preliminary list exists;
   * inspection continues in the background and is reported through events. The returned
   * promise of `done` (for tests and callers that want it) settles when everything is finished.
   */
  async scan(tabId: number | undefined, scanId: string): Promise<{ view: TabView; done: Promise<void> }> {
    await this.ready;
    const [tab, access, settings] = await Promise.all([this.resolveTab(tabId), this.deps.getAccess(), this.deps.getSettings()]);
    if (!tab || tab.id === undefined) {
      throw new UvdError('TAB_CLOSED', { message: 'There is no active tab to scan.' });
    }
    const id = tab.id;
    const startedAt = this.now();

    const fail = async (error: UserError, pageUrl: string): Promise<{ view: TabView; done: Promise<void> }> => {
      const state: TabScanState = {
        tabId: id,
        scanId,
        pageUrl,
        pageTitle: tab.title ?? '',
        status: 'failed',
        videos: [],
        startedAt,
        completedAt: this.now(),
        framesScanned: 0,
        framesSkipped: 0,
        notes: [],
        error,
      };
      this.states[String(id)] = state;
      await this.save();
      this.deps.emit({ type: 'DISCOVERY_FAILED', tabId: id, scanId, error });
      const view: TabView = { tabId: id, scannable: error.code !== 'RESTRICTED_PAGE', scan: state, access };
      if (tab.url) view.pageUrl = tab.url;
      if (tab.title) view.pageTitle = tab.title;
      return { view, done: Promise.resolve() };
    };

    // Without a visible URL the extension has not been granted access to this tab.
    if (tab.url === undefined) return fail(userError('NO_ACCESS'), '');
    if (!isScannablePageUrl(tab.url)) return fail(userError('RESTRICTED_PAGE'), tab.url);
    const pageUrl = tab.url;
    log.debug('scan started', { tabId: id, pageUrl });

    this.sessions.get(id)?.abort.abort();
    const session: Session = { scanId, pageUrl, abort: new AbortController(), frames: new Map(), childUrls: new Set(), inspected: new Map() };
    this.sessions.set(id, session);

    const state: TabScanState = {
      tabId: id,
      scanId,
      pageUrl,
      pageTitle: tab.title ?? '',
      status: 'scanning',
      videos: [],
      startedAt,
      framesScanned: 0,
      framesSkipped: 0,
      notes: [],
    };
    this.states[String(id)] = state;
    this.deps.emit({ type: 'DISCOVERY_PROGRESS', tabId: id, scanId, status: 'scanning', done: 0, total: 0 });

    // 1. Inject the scanner into every frame we are allowed to touch.
    let injected: { frameId: number }[];
    const files = [this.deps.contentScriptFile ?? 'content/content-script.js'];
    try {
      injected = await this.deps.scripting.executeScript({ target: { tabId: id, allFrames: true }, files });
    } catch (allFramesError) {
      // Some frame refused the script. The page itself may still be accessible, so fall
      // back to the main frame alone rather than giving up on the whole scan.
      try {
        injected = await this.deps.scripting.executeScript({ target: { tabId: id, allFrames: false }, files });
        state.notes.push('Embedded frames could not be scanned; only the page itself was.');
      } catch (error) {
        log.debug('injection failed', allFramesError, error);
        this.sessions.delete(id);
        return fail(injectionError(error), pageUrl);
      }
    }
    if (session.abort.signal.aborted) return fail(userError('NAVIGATED'), pageUrl);

    // 2. Ask each frame what it sees. A frame that does not answer is skipped, not fatal.
    const frameIds = Array.from(new Set(injected.map((result) => result.frameId)));
    const command: ContentCommand = { type: 'SCAN_FRAME', scanId, watch: settings.watchForChanges };
    await Promise.all(
      frameIds.map(async (frameId) => {
        try {
          const reply = await withTimeout(this.deps.tabs.sendMessage(id, command, { frameId }), FRAME_TIMEOUT_MS);
          const result = parseFrameScanResult(reply);
          if (result) session.frames.set(frameId, result);
          else state.framesSkipped++;
        } catch {
          state.framesSkipped++;
        }
      }),
    );
    state.framesScanned = session.frames.size;

    // 3. Make sure the answers describe the page we set out to scan.
    if (session.abort.signal.aborted || this.sessions.get(id) !== session) return fail(userError('NAVIGATED'), pageUrl);
    const top = session.frames.get(0) ?? Array.from(session.frames.values()).find((frame) => frame.isTopFrame);
    if (!top) {
      this.sessions.delete(id);
      return fail(
        userError('NO_ACCESS', { message: 'The page did not respond to the scan.', suggestion: 'Reload the page and try again.' }),
        pageUrl,
      );
    }
    const current = await this.resolveTab(id);
    if (!current) {
      this.sessions.delete(id);
      return fail(userError('TAB_CLOSED'), pageUrl);
    }
    if (!samePage(top.frameUrl, pageUrl) || (current.url !== undefined && !samePage(current.url, pageUrl))) {
      this.sessions.delete(id);
      return fail(userError('NAVIGATED'), pageUrl);
    }
    state.pageTitle = top.pageTitle || state.pageTitle;

    // 4. Build the preliminary list.
    const observed = await this.deps.observer.getForTab(id);
    const { videos, hiddenCount } = this.buildList(session, observed, top, access, settings);
    state.videos = videos;
    state.status = 'inspecting';
    log.debug('preliminary list', { frames: session.frames.size, observedRequests: observed.length, sources: videos.map((video) => `${video.sourceType} ${video.sourceUrl ?? ''}`) });
    for (const frame of session.frames.values()) {
      for (const failure of frame.strategyErrors) state.notes.push(`The ${failure.strategy} detector failed in one frame; other detectors still ran.`);
      if (frame.truncated) state.notes.push('One frame had more sources than can be listed; the list was shortened.');
    }
    if (hiddenCount > 0) state.notes.push(`${hiddenCount} more source(s) were found but are not listed.`);
    if (state.framesSkipped > 0) state.notes.push(`${state.framesSkipped} frame(s) did not answer and were skipped.`);
    state.notes = Array.from(new Set(state.notes)).slice(0, 8);
    await this.save();
    for (const video of videos) this.deps.emit({ type: 'VIDEO_DISCOVERED', tabId: id, scanId, video });

    const view: TabView = { tabId: id, scannable: true, scan: state, access, pageUrl };
    if (state.pageTitle) view.pageTitle = state.pageTitle;

    // 5. Inspect in the background.
    const done = this.inspectAll(id, session, state, access, settings).catch((error) => {
      log.error('inspection failed', error);
    });
    return { view, done };
  }

  private buildList(session: Session, observed: ObservedRequest[], top: FrameScanResult, access: AccessState, settings: Settings) {
    const candidates: RawCandidate[] = [];
    const declaredFrames: FrameInfo[] = [];
    const scannedFrameUrls: string[] = [];
    for (const frame of session.frames.values()) {
      candidates.push(...frame.candidates);
      declaredFrames.push(...frame.frames);
      scannedFrameUrls.push(frame.frameUrl);
    }
    for (const request of observed) {
      const frameUrl = session.frames.get(request.frameId)?.frameUrl ?? session.pageUrl;
      const candidate = candidateFromObservedRequest(request, frameUrl);
      if (candidate) candidates.push(candidate);
    }
    return buildDiscoveredVideos({
      pageUrl: session.pageUrl,
      pageTitle: top.pageTitle,
      pageThumbnail: top.pageThumbnail,
      candidates,
      declaredFrames,
      scannedFrameUrls,
      access,
      settings,
      now: this.now(),
    });
  }

  private isCurrent(tabId: number, session: Session): boolean {
    return this.sessions.get(tabId) === session && !session.abort.signal.aborted;
  }

  /** Inspects the given videos (all un-inspected ones by default) and finalises the state. */
  private async inspectAll(tabId: number, session: Session, state: TabScanState, access: AccessState, settings: Settings, only?: Set<string>): Promise<void> {
    const pending = state.videos.filter((video) => {
      if (only && !only.has(video.id)) return false;
      if (!video.sourceUrl || video.downloadability === 'unsupported') return false;
      return video.sourceType === 'file' || video.sourceType === 'hls' || video.sourceType === 'dash';
    });
    const total = pending.length;
    let done = 0;
    const budget = new AbortController();
    const budgetTimer = setTimeout(() => budget.abort(), INSPECTION_BUDGET_MS);
    const signal = AbortSignal.any([session.abort.signal, budget.signal]);
    const queue = [...pending];

    const worker = async () => {
      for (;;) {
        const video = queue.shift();
        if (!video) return;
        if (signal.aborted) continue;
        const before = evidence(video);
        let assessment: SourceAssessment | null = null;
        try {
          assessment = await this.deps.inspect(video, { pageUrl: session.pageUrl, access, settings, signal });
        } catch (error) {
          log.debug('inspection error', error);
        }
        if (!this.isCurrent(tabId, session)) return;
        done++;
        if (assessment) {
          for (const url of assessment.childUrls) session.childUrls.add(url);
          const index = state.videos.findIndex((item) => item.id === video.id);
          if (index !== -1) {
            const updated = applyAssessment(state.videos[index]!, assessment);
            state.videos[index] = updated;
            this.deps.emit({ type: 'VIDEO_DISCOVERED', tabId, scanId: session.scanId, video: updated });
          }
        }
        session.inspected.set(video.id, before);
        this.deps.emit({ type: 'DISCOVERY_PROGRESS', tabId, scanId: session.scanId, status: 'inspecting', done, total });
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(INSPECTION_CONCURRENCY, Math.max(1, total)) }, worker));
    } finally {
      clearTimeout(budgetTimer);
    }
    if (!this.isCurrent(tabId, session)) return;

    if (budget.signal.aborted && done < total) {
      state.notes.push('Checking some sources took too long; they are listed without having been verified.');
    }
    // Variant playlists, track files and segments belong to a stream that is already listed.
    state.videos = sortVideos(removeChildSources(state.videos, session.childUrls));
    state.status = 'completed';
    state.completedAt = this.now();
    await this.save();
    this.deps.emit({ type: 'DISCOVERY_COMPLETED', tabId, scanId: session.scanId, state });

    if (session.dirty) {
      session.dirty = false;
      await this.refresh(tabId, session, state);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Late discoveries and invalidation
  // -------------------------------------------------------------------------------------------

  /** A frame found something new after its initial scan. */
  async handleFrameUpdate(tabId: number, frameId: number, scanId: string, result: FrameScanResult): Promise<void> {
    await this.ready;
    const session = this.sessions.get(tabId);
    const state = this.states[String(tabId)];
    // Updates for an older scan, or for a page that has since changed, are stale.
    if (!session || !state || session.scanId !== scanId || state.scanId !== scanId || state.stale || session.abort.signal.aborted) return;
    if (frameId === 0 && !samePage(result.frameUrl, session.pageUrl)) return;
    session.frames.set(frameId, result);
    if (state.status !== 'completed') {
      // The scan is still working on its list; pick the newer frame data up when it is done.
      session.dirty = true;
      return;
    }
    await this.refresh(tabId, session, state);
  }

  /** Rebuilds the list from the frames' latest reports and inspects whatever is new or changed. */
  private async refresh(tabId: number, session: Session, state: TabScanState): Promise<void> {
    const top = session.frames.get(0) ?? Array.from(session.frames.values()).find((frame) => frame.isTopFrame);
    if (!top) return;
    const [access, settings, observed] = await Promise.all([this.deps.getAccess(), this.deps.getSettings(), this.deps.observer.getForTab(tabId)]);
    if (!this.isCurrent(tabId, session)) return;
    const { videos } = this.buildList(session, observed, top, access, settings);
    const fresh = removeChildSources(videos, session.childUrls);

    const known = new Map(state.videos.map((video) => [video.id, video]));
    const changed = new Set<string>();
    const next: DiscoveredVideo[] = [];
    for (const video of fresh) {
      const existing = known.get(video.id);
      if (existing && session.inspected.get(video.id) === evidence(video)) {
        // Same evidence as when it was inspected: keep the inspected verdict, refresh metadata.
        next.push({
          ...existing,
          duration: existing.duration ?? video.duration,
          width: existing.width ?? video.width,
          height: existing.height ?? video.height,
          thumbnailUrl: existing.thumbnailUrl ?? video.thumbnailUrl,
        });
      } else {
        next.push(video);
        changed.add(video.id);
      }
    }
    if (changed.size === 0) return;
    state.videos = next;
    state.status = 'inspecting';
    for (const video of next) {
      if (changed.has(video.id)) this.deps.emit({ type: 'VIDEO_DISCOVERED', tabId, scanId: session.scanId, video });
    }
    await this.inspectAll(tabId, session, state, access, settings, changed);
  }

  /**
   * The tab now shows `url` (or is unloading). Discards results that belong to another
   * page and cancels work in flight, so nothing is attributed to the wrong page.
   */
  async handlePageChange(tabId: number, url: string | undefined, unloading = false): Promise<void> {
    await this.ready;
    const state = this.states[String(tabId)];
    const session = this.sessions.get(tabId);
    const reference = session?.pageUrl ?? state?.pageUrl;
    if (!reference) return;
    if (!unloading && url !== undefined && parseHttpUrl(url) && samePage(url, reference)) return;
    if (!unloading && url === undefined) return;

    if (session) {
      session.abort.abort();
      this.sessions.delete(tabId);
    }
    if (state && !state.stale) {
      const wasRunning = state.status === 'scanning' || state.status === 'inspecting';
      state.stale = true;
      state.videos = [];
      if (wasRunning) {
        state.status = 'failed';
        state.error = userError('NAVIGATED');
        this.deps.emit({ type: 'DISCOVERY_FAILED', tabId, scanId: state.scanId, error: state.error });
      }
      await this.save();
      this.deps.emit({ type: 'TAB_INVALIDATED', tabId });
    }
  }

  async handleTabRemoved(tabId: number): Promise<void> {
    await this.ready;
    this.sessions.get(tabId)?.abort.abort();
    this.sessions.delete(tabId);
    await this.deps.observer.clearTab(tabId);
    if (this.states[String(tabId)]) {
      delete this.states[String(tabId)];
      await this.save();
    }
  }

  /** Converts a thrown error to a reply-friendly shape (used by the message router). */
  static errorFor(error: unknown): UserError {
    return toUserError(error);
  }
}
