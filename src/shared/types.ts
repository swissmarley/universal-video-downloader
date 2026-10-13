/**
 * Shared domain model. Every module (content script, service worker, offscreen document,
 * popup) speaks in these types, so keep them serialisable: no classes, no functions.
 */

/** How (and whether) a discovered source can be turned into a file. */
export type Downloadability =
  | 'direct' // a complete file the browser can download as-is
  | 'requires-assembly' // a segmented stream that must be fetched and remuxed
  | 'requires-conversion' // a complete file in a non-MP4 container
  | 'investigate' // found, but not verified as a complete downloadable file
  | 'unsupported'; // known not to be downloadable (protected, live, inaccessible…)

/** What kind of thing was found. */
export type SourceType = 'file' | 'hls' | 'dash' | 'mse' | 'frame';

export type Protocol = 'progressive' | 'hls' | 'dash' | 'mse';

export type Container = 'mp4' | 'webm' | 'mov' | 'ogg' | 'mkv' | 'flv' | '3gp' | 'avi' | 'mpegts' | 'unknown';

/** Independent detection strategies. Each can fail without affecting the others. */
export type DetectionStrategy = 'html5' | 'resource-timing' | 'network' | 'metadata' | 'iframe';

/** How an output is produced for a given format option. */
export type FormatKind =
  | 'direct' // browser-managed download of an MP4 file
  | 'original' // browser-managed download of a non-MP4 (or unverified) file, untouched
  | 'stream' // fetch segments and remux to MP4 without re-encoding
  | 'convert'; // repackage a complete file as MP4: codecs copied, or re-encoded to H.264/AAC on request

export interface FormatOption {
  id: string;
  kind: FormatKind;
  /** Short label for the format picker, e.g. "MP4, 1080p". */
  label: string;
  /** File extension of the output, without the dot. Empty when the browser should decide. */
  extension: string;
  width?: number;
  height?: number;
  /** Bits per second, as declared by the manifest. */
  bitrate?: number;
  /** Extra explanation shown under the picker. */
  note?: string;
  /** True when the source was not verified to be a complete media file. */
  unverified?: boolean;
  /** Conversion only: re-encode to H.264 + AAC instead of keeping the original codecs. */
  reencode?: boolean;
  /** HLS: index of the chosen variant in the master playlist (-1 for a bare media playlist). */
  hlsVariantIndex?: number;
  /** DASH: representation ids of the chosen tracks. */
  dashVideoId?: string;
  dashAudioId?: string;
}

/** A normalised result shown to the user. */
export interface DiscoveredVideo {
  id: string;
  title: string;
  pageUrl: string;
  /** URL of the frame the source was found in (may differ from pageUrl for iframes). */
  frameUrl?: string;
  sourceUrl?: string;
  thumbnailUrl?: string;
  duration?: number;
  width?: number;
  height?: number;
  mimeType?: string;
  sourceType: SourceType;
  protocol?: Protocol;
  container?: Container;
  downloadability: Downloadability;
  conversionRequired: boolean;
  /** Output choices. Empty when the source is unsupported. */
  formats: FormatOption[];
  defaultFormatId?: string;
  sizeBytes?: number;
  isLive?: boolean;
  isProtected?: boolean;
  /** Why the source has its status; always set for `investigate` and `unsupported`. */
  reason?: string;
  /** What the user can try next. */
  suggestion?: string;
  warnings: string[];
  detectedBy: DetectionStrategy[];
  /** True once the source has been confirmed by playback metadata, response headers or a probe. */
  verified: boolean;
  discoveredAt: number;
}

/**
 * The verdict on one source: what it is, whether it can be downloaded and how. Produced
 * first from discovery evidence alone, then refined by inspecting the resource itself.
 */
export interface SourceAssessment {
  downloadability: Downloadability;
  formats: FormatOption[];
  defaultFormatId?: string;
  conversionRequired: boolean;
  verified: boolean;
  reason?: string;
  suggestion?: string;
  warnings: string[];
  isLive?: boolean;
  isProtected?: boolean;
  duration?: number;
  width?: number;
  height?: number;
  sizeBytes?: number;
  mimeType?: string;
  container?: Container;
  sourceType?: SourceType;
  protocol?: Protocol;
  /** URLs that are parts of this source (variant playlists, track files) and must not be listed separately. */
  childUrls: string[];
}

/** Hints about what a candidate URL is, before inspection. */
export type CandidateKind = 'file' | 'hls' | 'dash' | 'segment' | 'mse' | 'unknown';

/**
 * A raw observation produced by one detection strategy. Many candidates may describe the
 * same resource; the deduplicator merges them.
 */
export interface RawCandidate {
  url: string;
  strategy: DetectionStrategy;
  kind: CandidateKind;
  frameUrl: string;
  observedAt: number;
  mimeType?: string;
  title?: string;
  poster?: string;
  duration?: number;
  width?: number;
  height?: number;
  /** Groups candidates that belong to the same <video> element. */
  elementKey?: string;
  /** A media element has loaded metadata from exactly this URL. */
  playable?: boolean;
  /** The element (or its page) uses Encrypted Media Extensions. */
  isProtected?: boolean;
  /** The element reports an unbounded duration. */
  isLive?: boolean;
  /** webRequest resource type, or resource-timing initiator type. */
  resourceType?: string;
  statusCode?: number;
  /** Size of the complete resource in bytes, when known. */
  totalBytes?: number;
  /** The response was a 206 for part of the resource. */
  partial?: boolean;
}

/** An iframe seen in a document, used to report frames that could not be scanned. */
export interface FrameInfo {
  url: string;
  width: number;
  height: number;
  /** Looks like an embedded media player rather than an ad or widget. */
  looksLikePlayer: boolean;
}

/** What a single frame's content script reports back. */
export interface FrameScanResult {
  frameUrl: string;
  isTopFrame: boolean;
  pageTitle: string;
  pageThumbnail?: string;
  candidates: RawCandidate[];
  frames: FrameInfo[];
  /** Strategies that threw, with a short message. Other strategies still ran. */
  strategyErrors: { strategy: DetectionStrategy; message: string }[];
  truncated: boolean;
}

/** A media-like network response observed through webRequest. */
export interface ObservedRequest {
  url: string;
  tabId: number;
  frameId: number;
  resourceType: string;
  mimeType?: string;
  statusCode: number;
  contentLength?: number;
  /** Total size parsed from Content-Range, for 206 responses. */
  totalBytes?: number;
  observedAt: number;
}

export type ScanStatus = 'idle' | 'scanning' | 'inspecting' | 'completed' | 'failed';

export interface UserError {
  code: string;
  message: string;
  suggestion?: string;
  /** Redacted technical detail for the diagnostics panel. */
  detail?: string;
}

/** Which kinds of access the extension currently has. */
export interface AccessState {
  /** The broad optional host permission has been granted. */
  allSites: boolean;
}

/** Everything the popup needs to render one tab. */
export interface TabScanState {
  tabId: number;
  scanId: string;
  pageUrl: string;
  pageTitle: string;
  status: ScanStatus;
  videos: DiscoveredVideo[];
  startedAt: number;
  completedAt?: number;
  framesScanned: number;
  framesSkipped: number;
  /** Non-fatal notes, e.g. a strategy that failed. */
  notes: string[];
  error?: UserError;
  /** Set when the page navigated after the scan; results no longer apply. */
  stale?: boolean;
}

export type TaskState = 'queued' | 'running' | 'saving' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface TaskProgress {
  /** 0..1 when the total is known. */
  fraction?: number;
  bytesReceived?: number;
  totalBytes?: number;
  /** Human-readable phase, e.g. "Fetching segments". */
  stage?: string;
}

export interface DownloadTask {
  id: string;
  videoId: string;
  tabId?: number;
  title: string;
  filename: string;
  formatId: string;
  formatLabel: string;
  kind: FormatKind;
  state: TaskState;
  progress: TaskProgress;
  /** chrome.downloads id, once the browser owns the transfer. */
  downloadId?: number;
  /** What actually happened, e.g. "Remuxed H.264/AAC to MP4 without re-encoding". */
  outcome?: string;
  warnings: string[];
  error?: UserError;
  createdAt: number;
  updatedAt: number;
}

export type QualityPreference = 'highest' | '1080' | '720' | '480' | 'lowest';

export interface Settings {
  preferredQuality: QualityPreference;
  askWhereToSave: boolean;
  includeResolutionInFilename: boolean;
  /** Keep watching the page for late-loading players for a bounded time after a scan. */
  watchForChanges: boolean;
  /** When converting a file to MP4, default to re-encoding as H.264 + AAC for compatibility. */
  preferCompatibleCodecs: boolean;
  debugLogging: boolean;
}
