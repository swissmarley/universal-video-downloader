/**
 * Popup controller. The popup holds no authoritative state: it asks the service worker
 * for the current tab's scan and the task list, then keeps itself in sync through events
 * pushed over a port. It can be closed and reopened at any point without losing anything.
 */
import { userError } from '../shared/errors';
import { sendUiRequest, UI_PORT_NAME, type TabView, type UiEvent } from '../shared/messages';
import { requestAllSitesAccess } from '../shared/permissions';
import type { DiscoveredVideo, DownloadTask, TabScanState, UserError } from '../shared/types';
import { randomId } from '../shared/url-utils';
import { byId, h, setHidden, setText } from './components/dom';
import { isTaskActive, pageLabel } from './components/format';
import { renderSummary } from './components/summary';
import { TaskView } from './components/task-view';
import { VideoItemView, type ItemHandlers } from './components/video-item';

// When opened in a tab (development and end-to-end tests) the target tab is given explicitly.
const params = new URLSearchParams(location.search);
const explicitTabId = params.has('tabId') ? Number(params.get('tabId')) : undefined;
if (explicitTabId !== undefined) document.documentElement.classList.add('in-tab');

const el = {
  pageLabel: byId('page-label'),
  scan: byId<HTMLButtonElement>('scan'),
  settings: byId<HTMLButtonElement>('open-settings'),
  summary: byId('summary'),
  summaryBar: byId('summary-bar'),
  summaryLegend: byId('summary-legend'),
  statusLine: byId('status-line'),
  notice: byId('notice'),
  noticeMessage: byId('notice-message'),
  noticeSuggestion: byId('notice-suggestion'),
  noticeDetails: byId('notice-details'),
  noticeDetail: byId('notice-detail'),
  list: byId<HTMLUListElement>('list'),
  empty: byId('empty'),
  emptyTitle: byId('empty-title'),
  emptyBody: byId('empty-body'),
  otherDownloads: byId('other-downloads'),
  otherDownloadsList: byId<HTMLUListElement>('other-downloads-list'),
  notes: byId<HTMLUListElement>('notes'),
  access: byId('access'),
  grantAccess: byId<HTMLButtonElement>('grant-access'),
};

interface State {
  view: TabView | null;
  scan: TabScanState | null;
  /** Scan this popup started and is waiting on. */
  pendingScanId: string | null;
  progress: { done: number; total: number } | null;
  tasks: Map<string, DownloadTask>;
  /** A problem that is not tied to a scan (for example a failed download request). */
  error: UserError | null;
  message: string;
}

const state: State = { view: null, scan: null, pendingScanId: null, progress: null, tasks: new Map(), error: null, message: '' };
const items = new Map<string, VideoItemView>();
const otherTaskViews = new Map<string, { view: TaskView; element: HTMLLIElement }>();

function isScanning(): boolean {
  return state.pendingScanId !== null || state.scan?.status === 'scanning' || state.scan?.status === 'inspecting';
}

// ---------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------

async function startScan(): Promise<void> {
  if (state.pendingScanId) return;
  const requestId = randomId();
  state.pendingScanId = requestId;
  state.error = null;
  state.message = '';
  state.progress = null;
  state.scan = null;
  render();

  const reply = await sendUiRequest({ type: 'SCAN_ACTIVE_TAB', requestId, tabId: explicitTabId });
  if (state.pendingScanId !== requestId) return; // superseded by a newer scan
  state.pendingScanId = null;
  if (!reply.ok) {
    state.error = reply.error;
    render();
    return;
  }
  state.view = reply.data;
  const incoming = reply.data.scan;
  const current = state.scan as TabScanState | null;
  if (incoming && current && current.scanId === incoming.scanId) {
    // Events for this scan may have arrived before the reply; they are at least as new.
    if (current.status !== 'completed' && current.status !== 'failed') {
      const known = new Map(current.videos.map((video) => [video.id, video]));
      const merged = incoming.videos.map((video) => known.get(video.id) ?? video);
      for (const video of current.videos) {
        if (!merged.some((item) => item.id === video.id)) merged.push(video);
      }
      state.scan = { ...incoming, videos: merged };
    }
  } else {
    state.scan = incoming;
  }
  render();
}

const handlers: ItemHandlers = {
  async onDownload(videoId, formatId) {
    const tabId = state.view?.tabId;
    if (tabId === null || tabId === undefined) return;
    state.error = null;
    const reply = await sendUiRequest({ type: 'START_DOWNLOAD', requestId: randomId(), tabId, videoId, formatId });
    if (reply.ok) state.tasks.set(reply.data.task.id, reply.data.task);
    else state.error = reply.error;
    render();
  },
  async onCancel(taskId) {
    const reply = await sendUiRequest({ type: 'CANCEL_DOWNLOAD', taskId });
    if (reply.ok && reply.data.task) state.tasks.set(taskId, reply.data.task);
    render();
  },
  async onShow(taskId) {
    await sendUiRequest({ type: 'SHOW_DOWNLOAD', taskId });
  },
  async onDismiss(taskId) {
    const reply = await sendUiRequest({ type: 'DISMISS_TASK', taskId });
    if (reply.ok && reply.data.removed) state.tasks.delete(taskId);
    render();
  },
  onGrantAccess() {
    void grantAccess();
  },
};

async function grantAccess(): Promise<void> {
  // Must run directly inside the click handler: Chrome only shows the prompt for a user gesture.
  const granted = await requestAllSitesAccess();
  const reply = await sendUiRequest({ type: 'ACCESS_CHANGED' });
  if (reply.ok && state.view) state.view = { ...state.view, access: reply.data.access };
  state.message = granted
    ? 'Access allowed. Reload the page, start the video, then scan again so its network requests can be seen.'
    : 'Access was not changed.';
  render();
}

// ---------------------------------------------------------------------------------------------
// Events from the service worker
// ---------------------------------------------------------------------------------------------

function upsertVideo(scan: TabScanState, video: DiscoveredVideo): void {
  const index = scan.videos.findIndex((item) => item.id === video.id);
  if (index === -1) scan.videos.push(video);
  else scan.videos[index] = video;
}

function onEvent(event: UiEvent): void {
  const tabId = state.view?.tabId ?? explicitTabId ?? null;
  switch (event.type) {
    case 'DOWNLOAD_PROGRESS':
    case 'DOWNLOAD_COMPLETED':
    case 'DOWNLOAD_FAILED':
      state.tasks.set(event.task.id, event.task);
      scheduleRender();
      return;
    case 'TASK_REMOVED':
      state.tasks.delete(event.taskId);
      scheduleRender();
      return;
    case 'TAB_INVALIDATED':
      if (event.tabId !== tabId) return;
      state.scan = null;
      state.pendingScanId = null;
      state.progress = null;
      state.message = 'The page changed. Scan again to see what is on it now.';
      void refreshTabView();
      scheduleRender();
      return;
    default:
      break;
  }

  // Scan events: ignore anything for another tab or for a scan that is not the current one.
  if (tabId !== null && event.tabId !== tabId) return;
  const expected = state.pendingScanId ?? state.scan?.scanId;
  if (expected !== undefined && expected !== null && event.scanId !== expected) return;

  switch (event.type) {
    case 'VIDEO_DISCOVERED': {
      if (!state.scan || state.scan.scanId !== event.scanId) {
        state.scan = {
          tabId: event.tabId,
          scanId: event.scanId,
          pageUrl: state.view?.pageUrl ?? '',
          pageTitle: state.view?.pageTitle ?? '',
          status: 'inspecting',
          videos: [],
          startedAt: Date.now(),
          framesScanned: 0,
          framesSkipped: 0,
          notes: [],
        };
      }
      upsertVideo(state.scan, event.video);
      break;
    }
    case 'DISCOVERY_PROGRESS':
      state.progress = event.status === 'inspecting' ? { done: event.done, total: event.total } : null;
      if (state.scan && state.scan.scanId === event.scanId && state.scan.status !== 'completed') state.scan.status = event.status;
      break;
    case 'DISCOVERY_COMPLETED':
      state.scan = event.state;
      state.progress = null;
      break;
    case 'DISCOVERY_FAILED':
      state.progress = null;
      if (state.scan && state.scan.scanId === event.scanId) {
        state.scan = { ...state.scan, status: 'failed', error: event.error, videos: [] };
      } else {
        state.error = event.error;
      }
      break;
  }
  scheduleRender();
}

async function refreshTabView(): Promise<void> {
  const reply = await sendUiRequest({ type: 'GET_TAB_STATE', tabId: explicitTabId });
  if (reply.ok) {
    state.view = reply.data;
    if (!state.pendingScanId && reply.data.scan) state.scan = reply.data.scan;
    render();
  }
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

let renderQueued = false;
function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

/** Most relevant task for a video: a running one if there is one, otherwise the latest. */
function taskFor(videoId: string): DownloadTask | undefined {
  let best: DownloadTask | undefined;
  for (const task of state.tasks.values()) {
    if (task.videoId !== videoId) continue;
    if (!best || (isTaskActive(task) && !isTaskActive(best)) || (isTaskActive(task) === isTaskActive(best) && task.createdAt > best.createdAt)) best = task;
  }
  return best;
}

function renderNotice(error: UserError | null): void {
  setHidden(el.notice, !error);
  if (!error) return;
  setText(el.noticeMessage, error.message);
  setText(el.noticeSuggestion, error.suggestion ?? '');
  setHidden(el.noticeDetails, !error.detail);
  setText(el.noticeDetail, error.detail ?? '');
}

function renderList(videos: readonly DiscoveredVideo[]): void {
  const access = state.view?.access ?? { allSites: false };
  const seen = new Set<string>();
  videos.forEach((video, index) => {
    seen.add(video.id);
    let item = items.get(video.id);
    if (!item) {
      item = new VideoItemView(video, handlers);
      items.set(video.id, item);
    }
    item.update(video, taskFor(video.id), access);
    // Keep DOM order in step with the list without touching rows that are already in place.
    if (el.list.children[index] !== item.element) el.list.insertBefore(item.element, el.list.children[index] ?? null);
  });
  for (const [id, item] of items) {
    if (!seen.has(id)) {
      item.element.remove();
      items.delete(id);
    }
  }
}

function renderOtherDownloads(listedVideoIds: ReadonlySet<string>): void {
  const others = Array.from(state.tasks.values())
    .filter((task) => !listedVideoIds.has(task.videoId))
    .sort((a, b) => b.createdAt - a.createdAt);
  const seen = new Set<string>();
  others.forEach((task, index) => {
    seen.add(task.id);
    let entry = otherTaskViews.get(task.id);
    if (!entry) {
      const view = new TaskView(handlers);
      const element = h('li', {}, [h('p', { class: 'downloads__name', text: task.title }), view.element]);
      entry = { view, element };
      otherTaskViews.set(task.id, entry);
    }
    entry.view.update(task);
    if (el.otherDownloadsList.children[index] !== entry.element) el.otherDownloadsList.insertBefore(entry.element, el.otherDownloadsList.children[index] ?? null);
  });
  for (const [id, entry] of otherTaskViews) {
    if (!seen.has(id)) {
      entry.element.remove();
      otherTaskViews.delete(id);
    }
  }
  setHidden(el.otherDownloads, others.length === 0);
}

function render(): void {
  const { view, scan } = state;
  const scanning = isScanning();
  const videos = scan && scan.status !== 'failed' ? scan.videos : [];
  const hasScan = scan !== null;

  setText(el.pageLabel, pageLabel(view?.pageUrl) || (view && view.tabId === null ? 'No active tab' : ''));
  el.pageLabel.title = view?.pageTitle ?? '';

  // Scan button
  const scannable = view?.scannable !== false;
  el.scan.disabled = scanning || !scannable;
  setText(el.scan, scanning ? 'Scanning…' : hasScan ? 'Scan again' : 'Scan page');
  el.scan.setAttribute('aria-busy', String(scanning));

  // Summary bars
  setHidden(el.summary, !scanning && videos.length === 0);
  renderSummary(el.summaryBar, el.summaryLegend, videos, scanning);

  // Status line
  let status = state.message;
  if (state.pendingScanId || scan?.status === 'scanning') status = 'Looking for videos on this page…';
  else if (scan?.status === 'inspecting') {
    status = state.progress && state.progress.total > 0 ? `Checking sources, ${state.progress.done} of ${state.progress.total}…` : 'Checking sources…';
  } else if (scan?.status === 'completed' && !state.message) {
    status = videos.length === 1 ? '1 source found.' : videos.length > 1 ? `${videos.length} sources found.` : '';
  }
  setText(el.statusLine, status);

  // Problems
  const restricted = view && !view.scannable && !scan?.error ? userError('RESTRICTED_PAGE') : null;
  renderNotice(state.error ?? scan?.error ?? restricted);

  renderList(videos);
  renderOtherDownloads(new Set(videos.map((video) => video.id)));

  // Empty states: an invitation to act, worded for what actually happened.
  const showEmpty = !scanning && videos.length === 0 && !state.error && !scan?.error && !restricted;
  setHidden(el.empty, !showEmpty);
  if (showEmpty) {
    if (scan?.status === 'completed') {
      setText(el.emptyTitle, 'No videos found');
      setText(
        el.emptyBody,
        view?.access.allSites
          ? 'If there is a video on the page, start playing it and scan again. Players often load the video only once it starts.'
          : 'Start playing the video and scan again. Streaming players can only be detected by watching network requests, which needs access to all sites.',
      );
    } else {
      setText(el.emptyTitle, 'Nothing scanned yet');
      setText(el.emptyBody, 'Open a page with a video and select Scan page. Videos are easier to find once they have started playing.');
    }
  }

  // Notes from the scan
  const notes = scan?.status === 'completed' ? scan.notes : [];
  el.notes.replaceChildren(...notes.map((note) => h('li', { text: note })));
  setHidden(el.notes, notes.length === 0);

  setHidden(el.access, view?.access.allSites !== false);
}

// ---------------------------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------------------------

function connect(attempt = 0): void {
  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connect({ name: UI_PORT_NAME });
  } catch {
    return;
  }
  port.onMessage.addListener((message) => onEvent(message as UiEvent));
  port.onDisconnect.addListener(() => {
    // The service worker restarted. Reconnect and resynchronise from stored state.
    void chrome.runtime.lastError;
    if (attempt < 5) {
      setTimeout(() => {
        connect(attempt + 1);
        void load();
      }, 300);
    }
  });
}

async function load(): Promise<void> {
  const [tabReply, tasksReply] = await Promise.all([sendUiRequest({ type: 'GET_TAB_STATE', tabId: explicitTabId }), sendUiRequest({ type: 'GET_ACTIVE_TASKS' })]);
  if (tabReply.ok) {
    state.view = tabReply.data;
    if (!state.pendingScanId) state.scan = tabReply.data.scan;
  } else {
    state.error = tabReply.error;
  }
  if (tasksReply.ok) state.tasks = new Map(tasksReply.data.tasks.map((task) => [task.id, task]));
  render();
}

el.scan.addEventListener('click', () => void startScan());
el.grantAccess.addEventListener('click', () => void grantAccess());
el.settings.addEventListener('click', () => void chrome.runtime.openOptionsPage());

connect();
render();
void load();
