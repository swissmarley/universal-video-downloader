/**
 * Service worker entry point: wires browser events to the coordinator, the download
 * manager and the request observer, and routes messages.
 *
 * Manifest V3 service workers are stopped when idle and restarted on the next event, so
 * nothing here relies on memory surviving. Every listener is registered synchronously at
 * the top level (events that woke the worker would otherwise be missed), and all durable
 * state lives in chrome.storage.
 */
import { inspectVideo } from '../media/media-inspector';
import { toUserError, userError } from '../shared/errors';
import { createLogger, setDebugLogging } from '../shared/logger';
import {
  parseContentEvent,
  parseOffscreenEvent,
  parseUiRequest,
  UI_PORT_NAME,
  type OffscreenCommand,
  type Reply,
  type UiEvent,
  type UiRequest,
  type UiResponseMap,
} from '../shared/messages';
import { hasAllSitesAccess } from '../shared/permissions';
import { loadSettings, saveSettings, SETTINGS_KEY, type KeyValueArea } from '../shared/settings';
import type { AccessState, Settings } from '../shared/types';
import { DownloadManager, type DownloadsApi } from './download-manager';
import { OFFSCREEN_PATH, OffscreenClient } from './offscreen-client';
import { RequestObserver } from './request-observer';
import { ScanCoordinator } from './tab-coordinator';

const log = createLogger('background');

const sessionArea: KeyValueArea = {
  get: (key) => chrome.storage.session.get(key),
  set: (items) => chrome.storage.session.set(items),
  remove: (key) => chrome.storage.session.remove(key),
};
const localArea: KeyValueArea = {
  get: (key) => chrome.storage.local.get(key),
  set: (items) => chrome.storage.local.set(items),
  remove: (key) => chrome.storage.local.remove(key),
};

// ---------------------------------------------------------------------------------------------
// Settings and access
// ---------------------------------------------------------------------------------------------

let settingsCache: Promise<Settings> | null = null;
function getSettings(): Promise<Settings> {
  settingsCache ??= loadSettings(localArea).then((settings) => {
    setDebugLogging(settings.debugLogging);
    return settings;
  });
  return settingsCache;
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && SETTINGS_KEY in changes) {
    settingsCache = null;
    void getSettings();
  }
});
void getSettings();

async function getAccess(): Promise<AccessState> {
  return { allSites: await hasAllSitesAccess() };
}

// ---------------------------------------------------------------------------------------------
// UI event fan-out
// ---------------------------------------------------------------------------------------------

const uiPorts = new Set<chrome.runtime.Port>();
let pollTimer: ReturnType<typeof setInterval> | undefined;

function emit(event: UiEvent): void {
  for (const port of uiPorts) {
    try {
      port.postMessage(event);
    } catch {
      uiPorts.delete(port);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------------------------

const observer = new RequestObserver({ storage: sessionArea });
observer.start(chrome.webRequest);

const offscreenClient = new OffscreenClient({
  offscreen: chrome.offscreen as unknown as ConstructorParameters<typeof OffscreenClient>[0]['offscreen'],
  getContexts: (filter) => chrome.runtime.getContexts(filter as chrome.runtime.ContextFilter),
  getURL: (path) => chrome.runtime.getURL(path),
  sendMessage: (message: OffscreenCommand) => chrome.runtime.sendMessage(message),
});

const downloads = new DownloadManager({
  downloads: {
    download: (options) => chrome.downloads.download(options),
    search: (query) => chrome.downloads.search(query) as unknown as ReturnType<DownloadsApi['search']>,
    cancel: (id) => chrome.downloads.cancel(id),
    show: (id) => chrome.downloads.show(id),
  },
  storage: sessionArea,
  offscreen: offscreenClient,
  getSettings,
  getAccess,
  emit,
});

const scans = new ScanCoordinator({
  tabs: {
    get: (tabId) => chrome.tabs.get(tabId),
    query: (query) => chrome.tabs.query(query),
    sendMessage: (tabId, message, options) => chrome.tabs.sendMessage(tabId, message, options),
  },
  scripting: {
    executeScript: async (injection) => {
      const results = await chrome.scripting.executeScript(injection);
      return results.map((result) => ({ frameId: result.frameId }));
    },
  },
  storage: sessionArea,
  observer,
  getSettings,
  getAccess,
  inspect: (video, ctx) =>
    inspectVideo(video, {
      policy: {
        pageUrl: ctx.pageUrl,
        // Cookies are only sent where the user granted the extension access to the site.
        credentials: ctx.access.allSites ? 'include' : 'omit',
        timeoutMs: 8000,
        blameAccessOnNetworkError: !ctx.access.allSites,
      },
      settings: ctx.settings,
      signal: ctx.signal,
    }),
  emit,
});

// ---------------------------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------------------------

const extensionOrigin = chrome.runtime.getURL('');
const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);

async function handleUiRequest(request: UiRequest): Promise<UiResponseMap[UiRequest['type']]> {
  switch (request.type) {
    case 'SCAN_ACTIVE_TAB': {
      const { view } = await scans.scan(request.tabId, request.requestId);
      return view;
    }
    case 'GET_TAB_STATE':
      return scans.getTabView(request.tabId);
    case 'START_DOWNLOAD': {
      const video = await scans.findVideo(request.tabId, request.videoId);
      if (!video) throw userError('NOT_FOUND_ITEM');
      return { task: await downloads.start(video, request.formatId, request.tabId) };
    }
    case 'CANCEL_DOWNLOAD':
      return { task: await downloads.cancel(request.taskId) };
    case 'DISMISS_TASK':
      return { removed: await downloads.dismiss(request.taskId) };
    case 'SHOW_DOWNLOAD':
      return { shown: await downloads.show(request.taskId) };
    case 'GET_ACTIVE_TASKS':
      await downloads.ready;
      return { tasks: downloads.list() };
    case 'GET_SETTINGS':
      return { settings: await getSettings() };
    case 'UPDATE_SETTINGS': {
      const settings = await saveSettings(localArea, request.patch);
      settingsCache = Promise.resolve(settings);
      setDebugLogging(settings.debugLogging);
      return { settings };
    }
    case 'ACCESS_CHANGED':
      return { access: await getAccess() };
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // Messages from other extensions or from web pages are never accepted.
  if (sender.id !== chrome.runtime.id) return false;
  const senderUrl = sender.url ?? '';
  const fromExtensionPage = senderUrl.startsWith(extensionOrigin);

  if (fromExtensionPage && senderUrl.startsWith(offscreenUrl)) {
    const event = parseOffscreenEvent(message);
    if (!event) return false;
    void downloads.handleOffscreenEvent(event).catch((error) => log.error('offscreen event failed', error));
    return false;
  }

  if (!fromExtensionPage) {
    // A content script. It can report what it saw; it can never start downloads or change settings.
    const event = parseContentEvent(message);
    const tabId = sender.tab?.id;
    if (!event || tabId === undefined) return false;
    if (event.type === 'VIDEO_DISCOVERED') {
      void scans.handleFrameUpdate(tabId, sender.frameId ?? 0, event.scanId, event.result).catch((error) => log.error('frame update failed', error));
    } else if ((sender.frameId ?? 0) === 0) {
      void scans.handlePageChange(tabId, event.url, event.unloading === true).catch((error) => log.error('page change failed', error));
    }
    return false;
  }

  const request = parseUiRequest(message);
  if (!request) return false;
  handleUiRequest(request).then(
    (data) => sendResponse({ ok: true, data } satisfies Reply<unknown>),
    (error: unknown) => {
      log.debug('request failed', request.type, error);
      sendResponse({ ok: false, error: toUserError(error) } satisfies Reply<unknown>);
    },
  );
  return true; // respond asynchronously
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== UI_PORT_NAME || port.sender?.id !== chrome.runtime.id) return;
  uiPorts.add(port);
  // Byte counts of browser-managed downloads are only available by asking, so poll while
  // someone is watching. An open port also keeps the service worker alive.
  pollTimer ??= setInterval(() => {
    void downloads.pollProgress().catch(() => {});
  }, 500);
  port.onDisconnect.addListener(() => {
    uiPorts.delete(port);
    if (uiPorts.size === 0 && pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Browser events
// ---------------------------------------------------------------------------------------------

chrome.downloads.onChanged.addListener((delta) => {
  void downloads.handleDownloadChanged(delta).catch((error) => log.error('download change failed', error));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void scans.handleTabRemoved(tabId).catch((error) => log.error('tab cleanup failed', error));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // `url` is only present for tabs the extension may see. Fragment-only changes are ignored inside.
  if (changeInfo.url !== undefined) {
    void scans.handlePageChange(tabId, changeInfo.url).catch((error) => log.error('navigation handling failed', error));
  }
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    void chrome.runtime.openOptionsPage().catch(() => {});
  }
});
