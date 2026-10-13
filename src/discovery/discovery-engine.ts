/**
 * The discovery engine.
 *
 * Detection strategies are independent modules that each turn some view of the page into
 * RawCandidates. The engine runs them in isolation (one failing never stops the others),
 * merges what they found, and produces the normalised DiscoveredVideo list. New
 * strategies or site-specific adapters plug in by implementing {@link StrategyModule}.
 *
 * Everything here is pure: no DOM, no network, no chrome APIs.
 */
import { formatsForFile } from '../media/format-selector';
import { userError } from '../shared/errors';
import type {
  AccessState,
  Container,
  DetectionStrategy,
  DiscoveredVideo,
  Downloadability,
  FrameInfo,
  RawCandidate,
  Settings,
  SourceAssessment,
} from '../shared/types';
import { basenameOf, hashString, hostnameOf, normalizeForDedupe } from '../shared/url-utils';
import { emptyAssessment, unsupported } from './assessment';
import { dedupeCandidates, type MergedCandidate } from './deduplicator';
import type { DetectionContext } from './html5-detector';
import { findUnscannedFrames } from './iframe-detector';
import { classifySource, containerForMime } from './source-classifier';

// ---------------------------------------------------------------------------------------------
// Strategy runner
// ---------------------------------------------------------------------------------------------

export interface StrategyModule {
  name: DetectionStrategy;
  run(ctx: DetectionContext): RawCandidate[];
}

export interface StrategyRunResult {
  candidates: RawCandidate[];
  errors: { strategy: DetectionStrategy; message: string }[];
}

/** Runs every strategy; a strategy that throws is reported and skipped. */
export function runStrategies(strategies: readonly StrategyModule[], ctx: DetectionContext): StrategyRunResult {
  const candidates: RawCandidate[] = [];
  const errors: StrategyRunResult['errors'] = [];
  for (const strategy of strategies) {
    try {
      candidates.push(...strategy.run(ctx));
    } catch (error) {
      errors.push({ strategy: strategy.name, message: error instanceof Error ? error.message.slice(0, 200) : 'failed' });
    }
  }
  return { candidates, errors };
}

// ---------------------------------------------------------------------------------------------
// Building results
// ---------------------------------------------------------------------------------------------

export const MAX_RESULTS = 60;

export interface EngineInput {
  pageUrl: string;
  pageTitle: string;
  pageThumbnail?: string;
  candidates: readonly RawCandidate[];
  /** Iframes declared by scanned documents. */
  declaredFrames: readonly FrameInfo[];
  /** Documents a content script actually ran in. */
  scannedFrameUrls: readonly string[];
  access: AccessState;
  settings: Pick<Settings, 'preferredQuality'> & Partial<Pick<Settings, 'preferCompatibleCodecs'>>;
  now: number;
}

export interface EngineOutput {
  videos: DiscoveredVideo[];
  /** Sources left out because the list was capped. */
  hiddenCount: number;
}

const MSE_REASON = 'This player streams through Media Source Extensions, so the video element has no file address. The underlying stream was not observed.';

/** First verdict for a single-URL file, from discovery evidence alone. */
export function assessFileCandidate(candidate: MergedCandidate, preferCompatible = false): SourceAssessment {
  const classified = classifySource(candidate.url, candidate.mimeType);
  let container: Container = classified.container;
  if (container === 'unknown') container = containerForMime(candidate.mimeType);
  const base: SourceAssessment = { ...emptyAssessment(), sourceType: 'file', protocol: 'progressive', container, mimeType: candidate.mimeType };
  if (candidate.totalBytes) base.sizeBytes = candidate.totalBytes;

  if (candidate.isProtected) return unsupported('PROTECTED', {}, base);
  if (candidate.isLive) {
    return unsupported('LIVE', { message: 'This source is an open-ended live stream, so there is no complete file to download.' }, base);
  }

  // Strong evidence: a media element is playing it, or fetched it itself over the network.
  const strong = candidate.kind === 'file' && (candidate.playable || candidate.fetchedByMediaElement);
  const info = { width: candidate.width, height: candidate.height, verified: strong };
  const formats = formatsForFile(container, info, preferCompatible);

  if (!strong) {
    const fromScript = candidate.kind === 'unknown' && candidate.strategies.some((s) => s === 'network' || s === 'resource-timing');
    return {
      ...base,
      downloadability: 'investigate',
      formats,
      defaultFormatId: formats[0]?.id,
      conversionRequired: false,
      reason: fromScript
        ? 'This media was requested by a script rather than by a video element. It may be one fragment of a stream instead of a complete file.'
        : 'The page refers to this address, but nothing has confirmed that it is a complete, playable video file.',
      suggestion: 'You can try downloading it as-is. If the result does not play, start playback on the page and scan again.',
    };
  }

  if (container === 'mp4') {
    return { ...base, downloadability: 'direct', formats, defaultFormatId: formats[0]?.id, verified: true };
  }
  if (container === 'unknown') {
    return {
      ...base,
      downloadability: 'investigate',
      formats,
      defaultFormatId: formats[0]?.id,
      verified: false,
      reason: 'The browser is playing this source, but its file format could not be determined from the address.',
      suggestion: 'It can be downloaded unchanged. Allowing access to all sites lets the extension inspect the file and offer MP4.',
    };
  }
  return {
    ...base,
    downloadability: 'requires-conversion',
    formats,
    defaultFormatId: formats[0]?.id,
    conversionRequired: true,
    verified: true,
    reason: `This video is in ${container.toUpperCase()} format. It can be repackaged as MP4 or downloaded in its original format.`,
  };
}

function preliminaryAssessment(candidate: MergedCandidate, access: AccessState, preferCompatible: boolean): SourceAssessment {
  switch (candidate.kind) {
    case 'hls':
    case 'dash': {
      const protocol = candidate.kind;
      const base: SourceAssessment = { ...emptyAssessment(), sourceType: protocol, protocol };
      if (candidate.isProtected) return unsupported('PROTECTED', {}, base);
      return {
        ...base,
        downloadability: 'requires-assembly',
        reason: 'The stream manifest has not been inspected yet.',
      };
    }
    case 'mse': {
      const base: SourceAssessment = { ...emptyAssessment(), sourceType: 'mse', protocol: 'mse' };
      if (candidate.isProtected) return unsupported('PROTECTED', {}, base);
      return {
        ...base,
        downloadability: 'investigate',
        reason: MSE_REASON,
        suggestion: access.allSites
          ? 'Reload the page, start playback, then scan again so the stream requests can be observed.'
          : 'Allow access to all sites so the extension can observe the stream requests, then reload the page, start playback and scan again.',
      };
    }
    default:
      return assessFileCandidate(candidate, preferCompatible);
  }
}

function titleFor(candidate: MergedCandidate, pageTitle: string): string {
  if (candidate.title) return candidate.title;
  if (pageTitle) return pageTitle;
  if (candidate.kind !== 'mse') {
    const name = basenameOf(candidate.url);
    if (name) return name;
  }
  return 'Video';
}

/** Applies an assessment on top of a video, keeping what discovery already knew. */
export function applyAssessment(video: DiscoveredVideo, assessment: SourceAssessment): DiscoveredVideo {
  const next: DiscoveredVideo = {
    ...video,
    downloadability: assessment.downloadability,
    conversionRequired: assessment.conversionRequired,
    formats: assessment.downloadability === 'unsupported' ? [] : assessment.formats,
    verified: assessment.verified,
    warnings: Array.from(new Set([...video.warnings, ...assessment.warnings])).slice(0, 12),
  };
  next.defaultFormatId = next.formats.some((f) => f.id === assessment.defaultFormatId) ? assessment.defaultFormatId : next.formats[0]?.id;
  if (assessment.reason !== undefined) next.reason = assessment.reason;
  else delete next.reason;
  if (assessment.suggestion !== undefined) next.suggestion = assessment.suggestion;
  else delete next.suggestion;
  if (assessment.sourceType) next.sourceType = assessment.sourceType;
  if (assessment.protocol) next.protocol = assessment.protocol;
  if (assessment.container && assessment.container !== 'unknown') next.container = assessment.container;
  if (assessment.mimeType) next.mimeType = assessment.mimeType;
  if (assessment.isLive !== undefined) next.isLive = assessment.isLive;
  if (assessment.isProtected !== undefined) next.isProtected = assessment.isProtected;
  // Dimensions and duration measured from real playback win over manifest declarations.
  next.duration ??= assessment.duration;
  next.width ??= assessment.width;
  next.height ??= assessment.height;
  next.sizeBytes ??= assessment.sizeBytes;
  return next;
}

const RANK: Record<Downloadability, number> = { direct: 0, 'requires-assembly': 1, 'requires-conversion': 2, investigate: 3, unsupported: 4 };

/** Most useful first: downloadable before uncertain, verified before unverified, bigger before smaller. */
export function sortVideos(videos: DiscoveredVideo[]): DiscoveredVideo[] {
  return [...videos].sort((a, b) => {
    const rank = RANK[a.downloadability] - RANK[b.downloadability];
    if (rank !== 0) return rank;
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    const frameA = a.sourceType === 'frame' ? 1 : 0;
    const frameB = b.sourceType === 'frame' ? 1 : 0;
    if (frameA !== frameB) return frameA - frameB;
    const area = (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0);
    if (area !== 0) return area;
    return a.discoveredAt - b.discoveredAt;
  });
}

/** Removes sources that are parts of another source (variant playlists, track files, segments). */
export function removeChildSources(videos: DiscoveredVideo[], childUrls: Iterable<string>): DiscoveredVideo[] {
  const children = new Set<string>();
  for (const url of childUrls) children.add(normalizeForDedupe(url));
  if (children.size === 0) return videos;
  return videos.filter((video) => !video.sourceUrl || !children.has(normalizeForDedupe(video.sourceUrl)));
}

function uniquifyTitles(videos: DiscoveredVideo[]): void {
  const counts = new Map<string, number>();
  for (const video of videos) counts.set(video.title, (counts.get(video.title) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const video of videos) {
    if ((counts.get(video.title) ?? 0) < 2) continue;
    const n = (seen.get(video.title) ?? 0) + 1;
    seen.set(video.title, n);
    if (n > 1) video.title = `${video.title} (${n})`;
  }
}

export function videoIdFor(key: string): string {
  return `v${hashString(key)}`;
}

function frameVideo(frame: FrameInfo, input: EngineInput): DiscoveredVideo {
  const host = hostnameOf(frame.url) || 'embedded frame';
  return {
    id: videoIdFor(`frame:${frame.url}`),
    title: `Embedded player (${host})`,
    pageUrl: input.pageUrl,
    frameUrl: frame.url,
    sourceType: 'frame',
    downloadability: 'investigate',
    conversionRequired: false,
    formats: [],
    reason: input.access.allSites
      ? 'This embedded frame could not be scanned. The browser restricts extensions in some frames (sandboxed or special pages).'
      : 'This player is embedded from another site. The browser only lets the extension look inside it if it has access to that site.',
    suggestion: input.access.allSites
      ? 'Open the embedded player in its own tab, if the site allows it, and scan there.'
      : 'Allow access to all sites, then scan again to include embedded players.',
    warnings: [],
    detectedBy: ['iframe'],
    verified: false,
    discoveredAt: input.now,
    width: frame.width || undefined,
    height: frame.height || undefined,
  };
}

export function buildDiscoveredVideos(input: EngineInput): EngineOutput {
  const merged = dedupeCandidates(input.candidates).filter((candidate) => candidate.kind !== 'segment');
  const manifests = merged.filter((candidate) => candidate.kind === 'hls' || candidate.kind === 'dash');
  const mseElements = merged.filter((candidate) => candidate.kind === 'mse');

  // An MSE-backed element and an observed manifest are two views of the same player. Keep
  // the manifest (it is what can be downloaded) and lend it what the element knows.
  let listed = merged;
  if (manifests.length > 0 && mseElements.length > 0) {
    listed = merged.filter((candidate) => candidate.kind !== 'mse');
    if (manifests.length === 1 && mseElements.length === 1) {
      const manifest = manifests[0]!;
      const element = mseElements[0]!;
      manifest.title ??= element.title;
      manifest.poster ??= element.poster;
      manifest.duration ??= element.duration;
      manifest.width ??= element.width;
      manifest.height ??= element.height;
      manifest.isProtected ||= element.isProtected;
      manifest.isLive ||= element.isLive;
    }
  }

  const drmOnPage = mseElements.some((element) => element.isProtected);
  const playableCount = listed.filter((candidate) => candidate.playable || candidate.kind === 'hls' || candidate.kind === 'dash').length;

  const videos: DiscoveredVideo[] = listed.map((candidate) => {
    const assessment = preliminaryAssessment(candidate, input.access, input.settings.preferCompatibleCodecs === true);
    const video: DiscoveredVideo = {
      id: videoIdFor(candidate.key),
      title: titleFor(candidate, input.pageTitle),
      pageUrl: input.pageUrl,
      frameUrl: candidate.frameUrl,
      sourceType: assessment.sourceType ?? 'file',
      downloadability: 'investigate',
      conversionRequired: false,
      formats: [],
      warnings: [],
      detectedBy: [...candidate.strategies],
      verified: false,
      discoveredAt: candidate.firstSeen,
    };
    if (candidate.kind !== 'mse') video.sourceUrl = candidate.url;
    if (candidate.poster) video.thumbnailUrl = candidate.poster;
    else if (input.pageThumbnail && playableCount <= 1) video.thumbnailUrl = input.pageThumbnail;
    if (candidate.duration !== undefined) video.duration = candidate.duration;
    if (candidate.width !== undefined) video.width = candidate.width;
    if (candidate.height !== undefined) video.height = candidate.height;
    if (candidate.mimeType) video.mimeType = candidate.mimeType;
    const applied = applyAssessment(video, assessment);
    if (drmOnPage && manifests.length > 1 && (candidate.kind === 'hls' || candidate.kind === 'dash')) {
      applied.warnings.push('A player on this page uses DRM. Protected streams cannot be downloaded.');
    }
    return applied;
  });

  for (const frame of findUnscannedFrames([...input.declaredFrames], [...input.scannedFrameUrls])) {
    videos.push(frameVideo(frame, input));
  }

  const sorted = sortVideos(videos);
  const visible = sorted.slice(0, MAX_RESULTS);
  uniquifyTitles(visible);
  return { videos: visible, hiddenCount: sorted.length - visible.length };
}

/** A result explaining that scanning found nothing, used for diagnostics text. */
export function emptyResultHint(access: AccessState): string {
  return access.allSites
    ? 'No video sources were found. If a video is on the page, start playing it and scan again.'
    : userError('NO_ACCESS', {
        message:
          'No video sources were found. Players that stream in small pieces can only be detected by observing network requests, which needs access to all sites.',
      }).message;
}
