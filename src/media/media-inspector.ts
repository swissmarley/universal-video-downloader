/**
 * Media inspection: looks at the resource itself to confirm or correct what discovery
 * assumed, before a download is offered.
 *
 *  - Files: a single small range request. The first bytes identify the real container
 *    (extensions and MIME types both lie), and the headers give size and range support.
 *  - HLS / DASH: fetch and parse the manifest to list variants and to detect live,
 *    encrypted and DRM-protected streams up front.
 *
 * Inspection never downloads media. A file probe reads at most a few kilobytes.
 */
import { assessmentFromError, unsupported } from '../discovery/assessment';
import { assessDash } from '../discovery/dash-detector';
import { assessHlsMaster, assessHlsMedia } from '../discovery/hls-detector';
import { containerForMime, normalizeMime } from '../discovery/source-classifier';
import { UvdError } from '../shared/errors';
import type { Container, DiscoveredVideo, Settings, SourceAssessment } from '../shared/types';
import { looksLikeMpd, parseMpd } from './dash-parser';
import { formatsForFile } from './format-selector';
import { looksLikeHls, parseHlsPlaylist, type HlsMediaPlaylist } from './hls-parser';
import { selectVariant } from './hls-processor';
import { sniffContainer } from './isobmff';
import { fetchRange, fetchText, type FetchPolicy } from './safe-fetch';

export interface InspectorDeps {
  policy: FetchPolicy;
  settings: Pick<Settings, 'preferredQuality'> & Partial<Pick<Settings, 'preferCompatibleCodecs'>>;
  signal?: AbortSignal;
}

const PROBE_BYTES = 4096;
const CONTAINERS: readonly Container[] = ['mp4', 'webm', 'mov', 'ogg', 'mkv', 'flv', '3gp', 'avi', 'mpegts'];

export async function inspectHls(url: string, deps: InspectorDeps, preloaded?: { text: string; finalUrl: string }): Promise<SourceAssessment> {
  try {
    const { text, finalUrl } = preloaded ?? (await fetchText(url, deps.policy, { signal: deps.signal }));
    if (!looksLikeHls(text)) {
      throw new UvdError('MALFORMED_MANIFEST', { message: 'The address was expected to be an HLS playlist, but the server returned something else.' });
    }
    const playlist = parseHlsPlaylist(text, finalUrl);
    if (playlist.kind === 'media') return assessHlsMedia(playlist);

    // Live/encrypted status lives in the media playlists, so look at the default variant.
    let media: HlsMediaPlaylist | Error;
    try {
      const { variant } = selectVariant(playlist, -1, deps.settings.preferredQuality);
      const loaded = await fetchText(variant.url, deps.policy, { signal: deps.signal });
      const parsed = parseHlsPlaylist(loaded.text, loaded.finalUrl);
      media = parsed.kind === 'media' ? parsed : new UvdError('MALFORMED_MANIFEST', { message: 'An HLS variant points at another master playlist.' });
    } catch (error) {
      media = error instanceof Error ? error : new Error(String(error));
    }
    return assessHlsMaster(playlist, media, deps.settings);
  } catch (error) {
    return assessmentFromError(error, { sourceType: 'hls', protocol: 'hls' });
  }
}

export async function inspectDash(url: string, deps: InspectorDeps, preloaded?: { text: string; finalUrl: string }): Promise<SourceAssessment> {
  try {
    const { text, finalUrl } = preloaded ?? (await fetchText(url, deps.policy, { signal: deps.signal }));
    if (!looksLikeMpd(text)) {
      throw new UvdError('MALFORMED_MANIFEST', { message: 'The address was expected to be a DASH manifest, but the server returned something else.' });
    }
    return assessDash(parseMpd(text, finalUrl), deps.settings);
  } catch (error) {
    return assessmentFromError(error, { sourceType: 'dash', protocol: 'dash' });
  }
}

/**
 * Probes a single-URL source. `current` is the verdict from discovery evidence; the
 * result refines it. When the probe cannot be made (no access, network trouble) the
 * current verdict stands and a note says it was not checked.
 */
export async function inspectFile(url: string, current: SourceAssessment, hints: { width?: number; height?: number }, deps: InspectorDeps): Promise<SourceAssessment> {
  let probe;
  try {
    probe = await fetchRange(url, { offset: 0, length: PROBE_BYTES }, deps.policy, { signal: deps.signal, strict: false });
  } catch (error) {
    if (error instanceof UvdError && (error.code === 'PRIVATE_NETWORK' || error.code === 'UNSAFE_URL' || error.code === 'INVALID_URL')) {
      return assessmentFromError(error, { sourceType: 'file', protocol: 'progressive', container: current.container });
    }
    const why = error instanceof UvdError && error.code === 'CROSS_ORIGIN' ? 'the extension has no access to the media server' : 'the media server could not be reached';
    return { ...current, warnings: [...current.warnings, `Not checked in advance: ${why}.`] };
  }

  const base: SourceAssessment = { ...current, warnings: [...current.warnings] };
  if (probe.totalBytes) base.sizeBytes = probe.totalBytes;

  if (probe.status === 401 || probe.status === 403) {
    if (current.verified) {
      base.warnings.push('The server refused a test request from the extension. The download may only work while you are signed in on the page.');
      return base;
    }
    return assessmentFromError(new UvdError('FORBIDDEN'), { sourceType: 'file', protocol: 'progressive', container: current.container });
  }
  if (probe.status === 404 || probe.status === 410) {
    if (current.verified) {
      base.warnings.push('The server did not find this address when the extension asked for it. The link may be tied to the page session.');
      return base;
    }
    return unsupported(probe.status === 410 ? 'EXPIRED' : 'NOT_FOUND', {}, { sourceType: 'file', protocol: 'progressive', container: current.container });
  }
  if (probe.status < 200 || probe.status >= 300) {
    base.warnings.push(`The server answered a test request with HTTP ${probe.status}.`);
    return base;
  }

  const mime = normalizeMime(probe.contentType);
  const sniffed = sniffContainer(probe.bytes);

  if (sniffed === 'hls') return inspectHls(probe.finalUrl, deps);
  if (sniffed === 'dash') return inspectDash(probe.finalUrl, deps);
  if (sniffed === 'html' || mime === 'text/html' || mime === 'application/xhtml+xml') {
    return unsupported(
      'UNSUPPORTED_FORMAT',
      {
        message: 'This address returns a web page, not a video file. It may be a player page, or it may require signing in.',
        suggestion: 'Open the page, start playback, and scan again.',
      },
      { sourceType: 'file', protocol: 'progressive', mimeType: mime || undefined },
    );
  }
  if (sniffed === 'segment') {
    return unsupported(
      'UNSUPPORTED_FORMAT',
      {
        message: 'This is one fragment of a segmented stream, not a complete video.',
        suggestion: 'Look for the stream entry (HLS or DASH) in the list. If there is none, allow access to all sites, reload the page, start playback and scan again.',
      },
      { sourceType: 'file', protocol: 'progressive', mimeType: mime || undefined },
    );
  }

  let container: Container = 'unknown';
  let verified = false;
  if ((CONTAINERS as readonly string[]).includes(sniffed)) {
    container = sniffed as Container;
    verified = true;
  } else if (mime.startsWith('video/') || mime === 'application/mp4') {
    container = containerForMime(mime);
    if (container === 'unknown') container = current.container ?? 'unknown';
    // The server says it is video, but the bytes are not a container we recognise.
    verified = container !== 'unknown';
  } else {
    container = current.container ?? 'unknown';
    verified = current.verified;
    if (mime && !mime.startsWith('video/') && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') {
      base.warnings.push(`The server labels this resource as "${mime}", which is not a video type.`);
      verified = false;
    }
  }

  const formats = formatsForFile(container, { width: hints.width, height: hints.height, verified }, deps.settings.preferCompatibleCodecs === true);
  const next: SourceAssessment = {
    ...base,
    sourceType: 'file',
    protocol: 'progressive',
    container,
    mimeType: mime || current.mimeType,
    formats,
    defaultFormatId: formats[0]?.id,
    verified,
    conversionRequired: false,
  };
  delete next.reason;
  delete next.suggestion;

  if (!verified) {
    next.downloadability = 'investigate';
    next.reason = 'The file could not be confirmed as a complete, playable video.';
    next.suggestion = 'You can try downloading it as-is.';
  } else if (container === 'mp4') {
    next.downloadability = 'direct';
  } else {
    next.downloadability = 'requires-conversion';
    next.conversionRequired = true;
    next.reason = `This video is in ${container.toUpperCase()} format. It can be repackaged as MP4 or downloaded in its original format.`;
  }
  if (!probe.acceptsRanges && next.downloadability === 'requires-conversion') {
    next.warnings.push('The server does not support partial requests, so conversion has to read the file from start to end.');
  }
  return next;
}

/** Dispatches on what the source currently appears to be. Returns null when there is nothing to inspect. */
export async function inspectVideo(video: DiscoveredVideo, deps: InspectorDeps): Promise<SourceAssessment | null> {
  if (!video.sourceUrl || video.isProtected) return null;
  if (video.sourceType === 'hls') return inspectHls(video.sourceUrl, deps);
  if (video.sourceType === 'dash') return inspectDash(video.sourceUrl, deps);
  if (video.sourceType !== 'file' || video.downloadability === 'unsupported') return null;
  const current: SourceAssessment = {
    downloadability: video.downloadability,
    formats: video.formats,
    defaultFormatId: video.defaultFormatId,
    conversionRequired: video.conversionRequired,
    verified: video.verified,
    reason: video.reason,
    suggestion: video.suggestion,
    warnings: [],
    container: video.container,
    mimeType: video.mimeType,
    sourceType: 'file',
    protocol: 'progressive',
    childUrls: [],
  };
  return inspectFile(video.sourceUrl, current, { width: video.width, height: video.height }, deps);
}
