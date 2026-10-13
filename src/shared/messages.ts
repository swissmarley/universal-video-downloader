/**
 * Typed message protocol between extension components, with runtime validation.
 *
 * Trust levels differ by sender:
 *  - Extension pages (popup, options, offscreen) are trusted code, but payloads are still
 *    shape-checked so a bug cannot corrupt background state.
 *  - Content scripts run inside web page processes. Their payloads are treated as hostile:
 *    every string is length-capped, every number range-checked, every array bounded.
 */
import type {
  AccessState,
  CandidateKind,
  DetectionStrategy,
  DiscoveredVideo,
  DownloadTask,
  FrameInfo,
  FrameScanResult,
  QualityPreference,
  RawCandidate,
  ScanStatus,
  Settings,
  TabScanState,
  TaskProgress,
  UserError,
} from './types';
import { MAX_URL_LENGTH, parseHttpUrl } from './url-utils';

// ---------------------------------------------------------------------------------------------
// UI (popup / options) -> background
// ---------------------------------------------------------------------------------------------

export type UiRequest =
  | { type: 'SCAN_ACTIVE_TAB'; requestId: string; tabId?: number }
  | { type: 'GET_TAB_STATE'; tabId?: number }
  | { type: 'START_DOWNLOAD'; requestId: string; tabId: number; videoId: string; formatId: string }
  | { type: 'CANCEL_DOWNLOAD'; taskId: string }
  | { type: 'DISMISS_TASK'; taskId: string }
  | { type: 'SHOW_DOWNLOAD'; taskId: string }
  | { type: 'GET_ACTIVE_TASKS' }
  | { type: 'GET_SETTINGS' }
  | { type: 'UPDATE_SETTINGS'; patch: Partial<Settings> }
  | { type: 'ACCESS_CHANGED' };

/** What the popup needs to know about a tab. */
export interface TabView {
  tabId: number | null;
  pageUrl?: string;
  pageTitle?: string;
  /** False for browser pages, the Web Store and other pages extensions cannot script. */
  scannable: boolean;
  scan: TabScanState | null;
  access: AccessState;
}

export interface UiResponseMap {
  SCAN_ACTIVE_TAB: TabView;
  GET_TAB_STATE: TabView;
  START_DOWNLOAD: { task: DownloadTask };
  CANCEL_DOWNLOAD: { task: DownloadTask | null };
  DISMISS_TASK: { removed: boolean };
  SHOW_DOWNLOAD: { shown: boolean };
  GET_ACTIVE_TASKS: { tasks: DownloadTask[] };
  GET_SETTINGS: { settings: Settings };
  UPDATE_SETTINGS: { settings: Settings };
  ACCESS_CHANGED: { access: AccessState };
}

export type Reply<T> = { ok: true; data: T } | { ok: false; error: UserError };

// ---------------------------------------------------------------------------------------------
// background -> UI (pushed over a long-lived port)
// ---------------------------------------------------------------------------------------------

export const UI_PORT_NAME = 'uvd-ui';

export type UiEvent =
  | { type: 'VIDEO_DISCOVERED'; tabId: number; scanId: string; video: DiscoveredVideo }
  | { type: 'DISCOVERY_PROGRESS'; tabId: number; scanId: string; status: ScanStatus; done: number; total: number }
  | { type: 'DISCOVERY_COMPLETED'; tabId: number; scanId: string; state: TabScanState }
  | { type: 'DISCOVERY_FAILED'; tabId: number; scanId: string; error: UserError }
  | { type: 'DOWNLOAD_PROGRESS'; task: DownloadTask }
  | { type: 'DOWNLOAD_COMPLETED'; task: DownloadTask }
  | { type: 'DOWNLOAD_FAILED'; task: DownloadTask }
  | { type: 'TASK_REMOVED'; taskId: string }
  | { type: 'TAB_INVALIDATED'; tabId: number };

// ---------------------------------------------------------------------------------------------
// background <-> content script
// ---------------------------------------------------------------------------------------------

export type ContentCommand = { type: 'SCAN_FRAME'; scanId: string; watch: boolean } | { type: 'STOP_WATCHING' };

export type ContentEvent =
  /** A frame found new or changed sources after its initial scan. */
  | { type: 'VIDEO_DISCOVERED'; scanId: string; result: FrameScanResult }
  /**
   * The top document is no longer the page that was scanned: its URL changed without a
   * full navigation (single-page app routing), or it is being unloaded (`unloading`).
   */
  | { type: 'PAGE_CHANGED'; url: string; unloading?: boolean };

// ---------------------------------------------------------------------------------------------
// background <-> offscreen document
// ---------------------------------------------------------------------------------------------

/** What every job needs to know; the offscreen document has no access to chrome.storage. */
interface OffscreenJobBase {
  jobId: string;
  /** Page the media was found on; decides whether local-network addresses are permitted. */
  pageUrl: string;
  /** 'include' only when the user granted the extension access to all sites. */
  credentials: 'include' | 'omit';
  preferredQuality: QualityPreference;
}

export type OffscreenJob =
  | (OffscreenJobBase & { kind: 'hls'; manifestUrl: string; variantIndex: number })
  | (OffscreenJobBase & { kind: 'dash'; manifestUrl: string; videoId?: string; audioId?: string })
  | (OffscreenJobBase & { kind: 'convert'; sourceUrl: string; reencode: boolean });

export type OffscreenCommand =
  | { target: 'offscreen'; type: 'OFFSCREEN_START'; job: OffscreenJob }
  | { target: 'offscreen'; type: 'OFFSCREEN_CANCEL'; jobId: string }
  /** The browser has taken (or abandoned) the output; free the blob URL and temp file. */
  | { target: 'offscreen'; type: 'OFFSCREEN_RELEASE'; jobId: string }
  | { target: 'offscreen'; type: 'OFFSCREEN_STATUS' };

export interface OffscreenStatus {
  /** Jobs that are still being processed or whose output is waiting to be saved. */
  activeJobIds: string[];
}

export type OffscreenEvent =
  | { type: 'JOB_PROGRESS'; jobId: string; progress: TaskProgress }
  | { type: 'JOB_READY'; jobId: string; blobUrl: string; sizeBytes: number; outcome: string; warnings: string[]; extension: string }
  | { type: 'JOB_FAILED'; jobId: string; error: UserError };

// ---------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------

type Rec = Record<string, unknown>;

export function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

function id(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9:_.\-]{1,128}$/.test(value) ? value : undefined;
}

function num(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function int(value: unknown, min: number, max: number): number | undefined {
  const n = num(value, min, max);
  return n !== undefined && Number.isInteger(n) ? n : undefined;
}

const TAB_ID_MAX = 2 ** 31 - 1;

// ---------------------------------------------------------------------------------------------
// UI requests
// ---------------------------------------------------------------------------------------------

export function parseUiRequest(value: unknown): UiRequest | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null;
  switch (value.type) {
    case 'SCAN_ACTIVE_TAB': {
      const requestId = id(value.requestId);
      if (!requestId) return null;
      const tabId = value.tabId === undefined ? undefined : int(value.tabId, 0, TAB_ID_MAX);
      if (value.tabId !== undefined && tabId === undefined) return null;
      return { type: 'SCAN_ACTIVE_TAB', requestId, tabId };
    }
    case 'GET_TAB_STATE': {
      const tabId = value.tabId === undefined ? undefined : int(value.tabId, 0, TAB_ID_MAX);
      if (value.tabId !== undefined && tabId === undefined) return null;
      return { type: 'GET_TAB_STATE', tabId };
    }
    case 'START_DOWNLOAD': {
      const requestId = id(value.requestId);
      const tabId = int(value.tabId, 0, TAB_ID_MAX);
      const videoId = id(value.videoId);
      const formatId = id(value.formatId);
      if (!requestId || tabId === undefined || !videoId || !formatId) return null;
      return { type: 'START_DOWNLOAD', requestId, tabId, videoId, formatId };
    }
    case 'CANCEL_DOWNLOAD':
    case 'DISMISS_TASK':
    case 'SHOW_DOWNLOAD': {
      const taskId = id(value.taskId);
      return taskId ? { type: value.type, taskId } : null;
    }
    case 'GET_ACTIVE_TASKS':
    case 'GET_SETTINGS':
    case 'ACCESS_CHANGED':
      return { type: value.type };
    case 'UPDATE_SETTINGS':
      return isRecord(value.patch) ? { type: 'UPDATE_SETTINGS', patch: value.patch as Partial<Settings> } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Content script payloads (hostile input)
// ---------------------------------------------------------------------------------------------

export const MAX_CANDIDATES_PER_FRAME = 200;
export const MAX_FRAMES_PER_DOCUMENT = 50;

const STRATEGIES: readonly DetectionStrategy[] = ['html5', 'resource-timing', 'network', 'metadata', 'iframe'];
const KINDS: readonly CandidateKind[] = ['file', 'hls', 'dash', 'segment', 'mse', 'unknown'];

function candidateUrl(value: unknown, kind: CandidateKind): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return undefined;
  if (kind === 'mse') {
    // MSE players expose an opaque blob: URL. It is only used as an identity, never fetched.
    return value.startsWith('blob:') ? value : undefined;
  }
  return parseHttpUrl(value)?.href;
}

export function parseRawCandidate(value: unknown): RawCandidate | null {
  if (!isRecord(value)) return null;
  const strategy = STRATEGIES.includes(value.strategy as DetectionStrategy) ? (value.strategy as DetectionStrategy) : undefined;
  const kind = KINDS.includes(value.kind as CandidateKind) ? (value.kind as CandidateKind) : undefined;
  if (!strategy || !kind) return null;
  const url = candidateUrl(value.url, kind);
  const frameUrl = parseHttpUrl(value.frameUrl)?.href;
  if (!url || !frameUrl) return null;

  const candidate: RawCandidate = {
    url,
    strategy,
    kind,
    frameUrl,
    observedAt: num(value.observedAt, 0, Number.MAX_SAFE_INTEGER) ?? Date.now(),
  };
  const mimeType = str(value.mimeType, 120);
  if (mimeType) candidate.mimeType = mimeType;
  const title = str(value.title, 300);
  if (title) candidate.title = title;
  const poster = parseHttpUrl(value.poster)?.href;
  if (poster) candidate.poster = poster;
  const duration = num(value.duration, 0, 60 * 60 * 24 * 30);
  if (duration !== undefined && duration > 0) candidate.duration = duration;
  const width = int(value.width, 1, 32768);
  if (width !== undefined) candidate.width = width;
  const height = int(value.height, 1, 32768);
  if (height !== undefined) candidate.height = height;
  const elementKey = str(value.elementKey, 64);
  if (elementKey) candidate.elementKey = elementKey;
  if (typeof value.playable === 'boolean') candidate.playable = value.playable;
  if (typeof value.isProtected === 'boolean') candidate.isProtected = value.isProtected;
  if (typeof value.isLive === 'boolean') candidate.isLive = value.isLive;
  const resourceType = str(value.resourceType, 40);
  if (resourceType) candidate.resourceType = resourceType;
  const statusCode = int(value.statusCode, 100, 599);
  if (statusCode !== undefined) candidate.statusCode = statusCode;
  const totalBytes = int(value.totalBytes, 0, Number.MAX_SAFE_INTEGER);
  if (totalBytes !== undefined) candidate.totalBytes = totalBytes;
  if (typeof value.partial === 'boolean') candidate.partial = value.partial;
  return candidate;
}

function parseFrameInfo(value: unknown): FrameInfo | null {
  if (!isRecord(value)) return null;
  const url = parseHttpUrl(value.url)?.href;
  if (!url) return null;
  return {
    url,
    width: int(value.width, 0, 100000) ?? 0,
    height: int(value.height, 0, 100000) ?? 0,
    looksLikePlayer: value.looksLikePlayer === true,
  };
}

export function parseFrameScanResult(value: unknown): FrameScanResult | null {
  if (!isRecord(value)) return null;
  const frameUrl = parseHttpUrl(value.frameUrl)?.href;
  if (!frameUrl) return null;
  const rawCandidates = Array.isArray(value.candidates) ? value.candidates : [];
  const rawFrames = Array.isArray(value.frames) ? value.frames : [];
  const rawErrors = Array.isArray(value.strategyErrors) ? value.strategyErrors : [];

  const candidates: RawCandidate[] = [];
  for (const raw of rawCandidates.slice(0, MAX_CANDIDATES_PER_FRAME)) {
    const parsed = parseRawCandidate(raw);
    if (parsed) candidates.push(parsed);
  }
  const frames: FrameInfo[] = [];
  for (const raw of rawFrames.slice(0, MAX_FRAMES_PER_DOCUMENT)) {
    const parsed = parseFrameInfo(raw);
    if (parsed) frames.push(parsed);
  }
  const strategyErrors: FrameScanResult['strategyErrors'] = [];
  for (const raw of rawErrors.slice(0, STRATEGIES.length)) {
    if (isRecord(raw) && STRATEGIES.includes(raw.strategy as DetectionStrategy)) {
      strategyErrors.push({ strategy: raw.strategy as DetectionStrategy, message: str(raw.message, 200) ?? 'failed' });
    }
  }
  const result: FrameScanResult = {
    frameUrl,
    isTopFrame: value.isTopFrame === true,
    pageTitle: str(value.pageTitle, 300) ?? '',
    candidates,
    frames,
    strategyErrors,
    truncated: value.truncated === true || rawCandidates.length > MAX_CANDIDATES_PER_FRAME,
  };
  const pageThumbnail = parseHttpUrl(value.pageThumbnail)?.href;
  if (pageThumbnail) result.pageThumbnail = pageThumbnail;
  return result;
}

export function parseContentEvent(value: unknown): ContentEvent | null {
  if (!isRecord(value)) return null;
  if (value.type === 'VIDEO_DISCOVERED') {
    const scanId = id(value.scanId);
    const result = parseFrameScanResult(value.result);
    return scanId && result ? { type: 'VIDEO_DISCOVERED', scanId, result } : null;
  }
  if (value.type === 'PAGE_CHANGED') {
    const url = parseHttpUrl(value.url)?.href;
    return url ? { type: 'PAGE_CHANGED', url, unloading: value.unloading === true } : null;
  }
  return null;
}

export function parseContentCommand(value: unknown): ContentCommand | null {
  if (!isRecord(value)) return null;
  if (value.type === 'SCAN_FRAME') {
    const scanId = id(value.scanId);
    return scanId ? { type: 'SCAN_FRAME', scanId, watch: value.watch === true } : null;
  }
  if (value.type === 'STOP_WATCHING') return { type: 'STOP_WATCHING' };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Offscreen messages
// ---------------------------------------------------------------------------------------------

const QUALITY_VALUES: readonly QualityPreference[] = ['highest', '1080', '720', '480', 'lowest'];

function parseJob(value: unknown): OffscreenJob | null {
  if (!isRecord(value)) return null;
  const jobId = id(value.jobId);
  const pageUrl = parseHttpUrl(value.pageUrl)?.href;
  if (!jobId || !pageUrl) return null;
  const base = {
    jobId,
    pageUrl,
    credentials: value.credentials === 'include' ? ('include' as const) : ('omit' as const),
    preferredQuality: QUALITY_VALUES.includes(value.preferredQuality as QualityPreference) ? (value.preferredQuality as QualityPreference) : ('highest' as const),
  };
  if (value.kind === 'hls') {
    const manifestUrl = parseHttpUrl(value.manifestUrl)?.href;
    const variantIndex = int(value.variantIndex, -1, 10000);
    return manifestUrl && variantIndex !== undefined ? { ...base, kind: 'hls', manifestUrl, variantIndex } : null;
  }
  if (value.kind === 'dash') {
    const manifestUrl = parseHttpUrl(value.manifestUrl)?.href;
    if (!manifestUrl) return null;
    return { ...base, kind: 'dash', manifestUrl, videoId: str(value.videoId, 200), audioId: str(value.audioId, 200) };
  }
  if (value.kind === 'convert') {
    const sourceUrl = parseHttpUrl(value.sourceUrl)?.href;
    return sourceUrl ? { ...base, kind: 'convert', sourceUrl, reencode: value.reencode === true } : null;
  }
  return null;
}

export function parseOffscreenCommand(value: unknown): OffscreenCommand | null {
  if (!isRecord(value) || value.target !== 'offscreen') return null;
  switch (value.type) {
    case 'OFFSCREEN_START': {
      const job = parseJob(value.job);
      return job ? { target: 'offscreen', type: 'OFFSCREEN_START', job } : null;
    }
    case 'OFFSCREEN_CANCEL':
    case 'OFFSCREEN_RELEASE': {
      const jobId = id(value.jobId);
      return jobId ? { target: 'offscreen', type: value.type, jobId } : null;
    }
    case 'OFFSCREEN_STATUS':
      return { target: 'offscreen', type: 'OFFSCREEN_STATUS' };
    default:
      return null;
  }
}

function parseProgress(value: unknown): TaskProgress {
  if (!isRecord(value)) return {};
  const progress: TaskProgress = {};
  const fraction = num(value.fraction, 0, 1);
  if (fraction !== undefined) progress.fraction = fraction;
  const bytesReceived = num(value.bytesReceived, 0, Number.MAX_SAFE_INTEGER);
  if (bytesReceived !== undefined) progress.bytesReceived = bytesReceived;
  const totalBytes = num(value.totalBytes, 0, Number.MAX_SAFE_INTEGER);
  if (totalBytes !== undefined) progress.totalBytes = totalBytes;
  const stage = str(value.stage, 120);
  if (stage) progress.stage = stage;
  return progress;
}

function parseUserError(value: unknown): UserError {
  if (!isRecord(value)) return { code: 'INTERNAL', message: 'Unknown error.' };
  const error: UserError = {
    code: str(value.code, 40) ?? 'INTERNAL',
    message: str(value.message, 500) ?? 'Unknown error.',
  };
  const suggestion = str(value.suggestion, 500);
  if (suggestion) error.suggestion = suggestion;
  const detail = str(value.detail, 1000);
  if (detail) error.detail = detail;
  return error;
}

export function parseOffscreenEvent(value: unknown): OffscreenEvent | null {
  if (!isRecord(value)) return null;
  const jobId = id(value.jobId);
  if (!jobId) return null;
  switch (value.type) {
    case 'JOB_PROGRESS':
      return { type: 'JOB_PROGRESS', jobId, progress: parseProgress(value.progress) };
    case 'JOB_READY': {
      const blobUrl = typeof value.blobUrl === 'string' && value.blobUrl.startsWith('blob:') ? value.blobUrl : undefined;
      const sizeBytes = num(value.sizeBytes, 0, Number.MAX_SAFE_INTEGER);
      if (!blobUrl || sizeBytes === undefined) return null;
      const warnings = Array.isArray(value.warnings)
        ? value.warnings.filter((w): w is string => typeof w === 'string').slice(0, 20).map((w) => w.slice(0, 300))
        : [];
      return {
        type: 'JOB_READY',
        jobId,
        blobUrl,
        sizeBytes,
        outcome: str(value.outcome, 300) ?? '',
        warnings,
        extension: str(value.extension, 5) ?? 'mp4',
      };
    }
    case 'JOB_FAILED':
      return { type: 'JOB_FAILED', jobId, error: parseUserError(value.error) };
    default:
      return null;
  }
}

/** Type-safe wrapper used by the popup and options page. */
export async function sendUiRequest<K extends UiRequest['type']>(
  request: Extract<UiRequest, { type: K }>,
): Promise<Reply<UiResponseMap[K]>> {
  try {
    const reply = (await chrome.runtime.sendMessage(request)) as Reply<UiResponseMap[K]> | undefined;
    if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean') {
      return { ok: false, error: { code: 'INTERNAL', message: 'The extension background did not answer.', suggestion: 'Close and reopen this popup.' } };
    }
    return reply;
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: 'Could not reach the extension background.',
        suggestion: 'Close and reopen this popup. If it keeps happening, reload the extension.',
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
