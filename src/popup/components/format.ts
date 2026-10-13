/** Text formatting for the popup. Pure functions, unit-tested. */
import type { DetectionStrategy, DiscoveredVideo, Downloadability, DownloadTask } from '../../shared/types';
import { basenameOf, extensionOf, hostnameOf, redactUrl } from '../../shared/url-utils';

export const STATUS_ORDER: readonly Downloadability[] = ['direct', 'requires-assembly', 'requires-conversion', 'investigate', 'unsupported'];

export const STATUS_LABEL: Record<Downloadability, string> = {
  direct: 'Ready to download',
  'requires-assembly': 'Stream, assembled into MP4',
  'requires-conversion': 'Other format, can be converted',
  investigate: 'Not verified',
  unsupported: "Can't be downloaded",
};

/** Short names for the summary legend. */
export const STATUS_SHORT: Record<Downloadability, string> = {
  direct: 'ready',
  'requires-assembly': 'stream',
  'requires-conversion': 'to convert',
  investigate: 'unverified',
  unsupported: 'unavailable',
};

const STRATEGY_LABEL: Record<DetectionStrategy, string> = {
  html5: 'video element',
  'resource-timing': 'page requests',
  network: 'network observation',
  metadata: 'page metadata',
  iframe: 'embedded frame',
};

export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatResolution(video: Pick<DiscoveredVideo, 'width' | 'height'>): string {
  if (video.height && video.height > 0) return `${video.height}p`;
  return '';
}

export function sourceLabel(video: DiscoveredVideo): string {
  switch (video.sourceType) {
    case 'hls':
      return 'HLS stream';
    case 'dash':
      return 'DASH stream';
    case 'mse':
      return 'Streaming player';
    case 'frame':
      return 'Embedded player';
    default:
      return video.container && video.container !== 'unknown' ? `${video.container.toUpperCase()} file` : 'Media file';
  }
}

export function detectedByLabel(strategies: readonly DetectionStrategy[]): string {
  return strategies.map((strategy) => STRATEGY_LABEL[strategy]).join(', ');
}

/** Shortens long text in the middle, keeping both ends readable. */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = Math.max(4, Math.floor((max - 1) / 2));
  return `${text.slice(0, keep)}…${text.slice(text.length - keep)}`;
}

/** Address shown in diagnostics: never includes the query string or fragment. */
export function displayAddress(url: string | undefined): string {
  return url ? truncateMiddle(redactUrl(url), 90) : '';
}

export function pageLabel(url: string | undefined): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return truncateMiddle(`${parsed.host}${path}`, 60);
  } catch {
    return '';
  }
}

/**
 * File name from the address (never the query string), to tell apart sources that share
 * the page's title. Empty for addresses without a recognisable file name.
 */
export function fileLabel(url: string | undefined): string {
  if (!url) return '';
  const extension = extensionOf(url);
  const name = basenameOf(url);
  if (!extension || !name) return '';
  return truncateMiddle(`${name}.${extension}`, 28);
}

export function hostLabel(video: DiscoveredVideo): string {
  return hostnameOf(video.sourceUrl) || hostnameOf(video.frameUrl) || hostnameOf(video.pageUrl);
}

export function taskStage(task: DownloadTask): string {
  switch (task.state) {
    case 'queued':
      return 'Waiting to start';
    case 'running':
      return task.progress.stage ?? 'Working';
    case 'saving':
      return 'Saving file';
    case 'completed':
      return 'Saved';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'interrupted':
      return 'Interrupted';
  }
}

export function taskNumbers(task: DownloadTask): string {
  if (task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled' || task.state === 'interrupted') return '';
  const { fraction, bytesReceived, totalBytes } = task.progress;
  const parts: string[] = [];
  if (fraction !== undefined) parts.push(`${Math.round(fraction * 100)}%`);
  if (bytesReceived && totalBytes && (task.kind === 'direct' || task.kind === 'original' || task.state === 'saving')) {
    parts.push(`${formatBytes(bytesReceived)} of ${formatBytes(totalBytes)}`);
  } else if (bytesReceived) {
    parts.push(formatBytes(bytesReceived));
  }
  return parts.join('  ');
}

export function isTaskActive(task: DownloadTask | undefined): boolean {
  return task !== undefined && (task.state === 'queued' || task.state === 'running' || task.state === 'saving');
}
