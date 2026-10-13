/**
 * MPEG-DASH detection: recognising manifests and judging whether a parsed manifest can
 * be downloaded. Fetching is done by the media inspector; everything here is pure.
 */
import type { MpdManifest } from '../media/dash-parser';
import { assertDownloadableManifest, selectableRepresentations } from '../media/dash-processor';
import { chooseDefaultFormat, formatsForDash } from '../media/format-selector';
import { UvdError } from '../shared/errors';
import type { Settings, SourceAssessment } from '../shared/types';
import { assessmentFromError, emptyAssessment } from './assessment';
import { classifySource } from './source-classifier';

export function isDashSource(url: string, mimeType?: string): boolean {
  return classifySource(url, mimeType).kind === 'dash';
}

function base(): SourceAssessment {
  return { ...emptyAssessment(), sourceType: 'dash', protocol: 'dash', mimeType: 'application/dash+xml' };
}

/** Files that make up single-file representations; players fetch them directly, so they show up as separate requests. */
function childUrls(manifest: MpdManifest): string[] {
  const urls = new Set<string>();
  for (const period of manifest.periods) {
    for (const rep of period.representations) {
      if (rep.addressing.type === 'base' || rep.addressing.type === 'file') urls.add(rep.baseUrl);
    }
  }
  return Array.from(urls);
}

export function assessDash(manifest: MpdManifest, settings: Pick<Settings, 'preferredQuality'>): SourceAssessment {
  const children = childUrls(manifest);
  const common = { ...base(), childUrls: children, duration: manifest.duration };

  try {
    assertDownloadableManifest(manifest);
  } catch (error) {
    return assessmentFromError(error, common);
  }

  const { video, audio, skippedWebm } = selectableRepresentations(manifest);
  const tracks = [...video, ...audio];
  if (tracks.length === 0) {
    return assessmentFromError(
      new UvdError(skippedWebm > 0 ? 'UNSUPPORTED_FORMAT' : 'MALFORMED_MANIFEST', {
        message:
          skippedWebm > 0
            ? 'This DASH stream only offers WebM tracks, which cannot be assembled into MP4 by this extension.'
            : 'The DASH manifest lists no audio or video tracks.',
      }),
      common,
    );
  }

  // Protection is declared per adaptation set. If the video is protected there is nothing
  // useful to download, even when some other track happens to be in the clear.
  const clearVideo = video.filter((rep) => !rep.isProtected);
  const clearAudio = audio.filter((rep) => !rep.isProtected);
  if ((video.length > 0 && clearVideo.length === 0) || (video.length === 0 && clearAudio.length === 0)) {
    const schemes = Array.from(new Set(tracks.flatMap((rep) => rep.protectionSchemes)));
    return assessmentFromError(new UvdError('PROTECTED', { detail: `ContentProtection: ${schemes.join(', ')}` }), common);
  }

  const formats = formatsForDash(clearVideo, clearAudio);
  const defaultFormatId = chooseDefaultFormat(formats, settings.preferredQuality);
  const chosen = formats.find((format) => format.id === defaultFormatId) ?? formats[0]!;
  const warnings = [...manifest.warnings];
  if (skippedWebm > 0) warnings.push('WebM tracks in this stream are not offered; only MP4 tracks can be assembled.');
  if (manifest.isProtected) warnings.push('Some tracks in this stream are DRM-protected and are not offered.');
  if (manifest.periods[0]?.representations.some((rep) => rep.contentType === 'text')) warnings.push('Subtitles are not included in the download.');

  return {
    ...common,
    downloadability: 'requires-assembly',
    formats,
    defaultFormatId,
    verified: true,
    width: chosen.width,
    height: chosen.height,
    warnings,
  };
}
