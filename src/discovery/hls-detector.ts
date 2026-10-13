/**
 * HLS detection: recognising playlists and judging whether a parsed playlist can be
 * downloaded. Fetching is done by the media inspector; everything here is pure.
 */
import { chooseDefaultFormat, formatForHlsMedia, formatsForHlsMaster } from '../media/format-selector';
import { isDrmKey, type HlsMasterPlaylist, type HlsMediaPlaylist } from '../media/hls-parser';
import { assertDownloadableMedia, assertNotEncrypted } from '../media/hls-processor';
import { UvdError } from '../shared/errors';
import type { CandidateKind, Settings, SourceAssessment } from '../shared/types';
import { assessmentFromError, emptyAssessment } from './assessment';
import { classifySource } from './source-classifier';

const MAX_CHILD_URLS = 5000;

export function isHlsSource(url: string, mimeType?: string): boolean {
  return classifySource(url, mimeType).kind === 'hls';
}

export function isHlsKind(kind: CandidateKind): boolean {
  return kind === 'hls';
}

function base(): SourceAssessment {
  return { ...emptyAssessment(), sourceType: 'hls', protocol: 'hls', mimeType: 'application/vnd.apple.mpegurl' };
}

function mediaChildUrls(media: HlsMediaPlaylist): string[] {
  const urls = new Set<string>();
  for (const segment of media.segments) {
    if (urls.size >= MAX_CHILD_URLS) break;
    urls.add(segment.url);
    if (segment.map) urls.add(segment.map.url);
  }
  return Array.from(urls);
}

/** Assesses a bare media playlist (no master). */
export function assessHlsMedia(media: HlsMediaPlaylist, known: { width?: number; height?: number } = {}): SourceAssessment {
  const childUrls = mediaChildUrls(media);
  try {
    assertDownloadableMedia(media);
  } catch (error) {
    return assessmentFromError(error, { ...base(), childUrls, isLive: !media.endList, isProtected: media.keys.some(isDrmKey) || media.keys.length > 0 });
  }
  const format = formatForHlsMedia(known);
  const warnings = [...media.warnings];
  if (media.hasDiscontinuity) warnings.push('The stream contains discontinuities (for example inserted clips).');
  return {
    ...base(),
    downloadability: 'requires-assembly',
    formats: [format],
    defaultFormatId: format.id,
    verified: true,
    duration: media.totalDuration > 0 ? media.totalDuration : undefined,
    warnings,
    childUrls,
    ...known,
  };
}

/**
 * Assesses a master playlist. `defaultMedia` is the media playlist of the variant that
 * would be downloaded by default: whether a stream is live or encrypted is only stated
 * there, not in the master. Pass the error instead when it could not be loaded.
 */
export function assessHlsMaster(master: HlsMasterPlaylist, defaultMedia: HlsMediaPlaylist | Error, settings: Pick<Settings, 'preferredQuality'>): SourceAssessment {
  const childUrls = [...master.variants.map((variant) => variant.url), ...master.renditions.flatMap((rendition) => (rendition.url ? [rendition.url] : []))];
  try {
    assertNotEncrypted(master.sessionKeys);
  } catch (error) {
    return assessmentFromError(error, { ...base(), childUrls });
  }
  const formats = formatsForHlsMaster(master);
  if (formats.length === 0) {
    return assessmentFromError(new UvdError('UNSUPPORTED_FORMAT', { message: 'The HLS master playlist lists no playable variants.' }), { ...base(), childUrls });
  }
  if (defaultMedia instanceof Error) {
    return assessmentFromError(defaultMedia, { ...base(), childUrls });
  }
  const mediaAssessment = assessHlsMedia(defaultMedia);
  childUrls.push(...mediaAssessment.childUrls.slice(0, MAX_CHILD_URLS));
  if (mediaAssessment.downloadability !== 'requires-assembly') {
    return { ...mediaAssessment, childUrls };
  }
  const defaultFormatId = chooseDefaultFormat(formats, settings.preferredQuality);
  const chosen = formats.find((format) => format.id === defaultFormatId) ?? formats[0]!;
  const warnings = [...master.warnings, ...mediaAssessment.warnings];
  if (master.renditions.some((r) => r.type === 'SUBTITLES')) warnings.push('Subtitles are not included in the download.');
  return {
    ...base(),
    downloadability: 'requires-assembly',
    formats,
    defaultFormatId,
    verified: true,
    duration: mediaAssessment.duration,
    width: chosen.width,
    height: chosen.height,
    warnings,
    childUrls,
  };
}
