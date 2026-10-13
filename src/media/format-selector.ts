/**
 * Builds the list of output formats offered for a source and picks the default one
 * according to the user's quality preference.
 */
import { extensionForContainer } from '../discovery/source-classifier';
import type { Container, FormatOption, QualityPreference } from '../shared/types';
import type { HlsMasterPlaylist } from './hls-parser';
import { videoVariants } from './hls-parser';
import type { MpdRepresentation } from './dash-parser';

export function resolutionLabel(height: number | undefined, width?: number): string {
  if (height && height > 0) return `${Math.round(height)}p`;
  if (width && width > 0) return `${Math.round(width)}w`;
  return '';
}

export function bitrateLabel(bitsPerSecond: number | undefined): string {
  if (!bitsPerSecond || bitsPerSecond <= 0) return '';
  if (bitsPerSecond >= 1_000_000) return `${(bitsPerSecond / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bitsPerSecond / 1000)} kbps`;
}

function joinLabel(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part && part.length > 0).join(', ');
}

/**
 * Ranks a CODECS string by how widely the result will play. Real manifests list the same
 * resolution several times (H.264 and HEVC, AAC and Dolby audio, redundant CDNs); only
 * one option per resolution is offered, and this decides which.
 */
export function compatibilityScore(codecs: string | undefined): number {
  if (!codecs) return 1.5;
  const list = codecs.toLowerCase();
  let score = 0;
  if (/avc[13]/.test(list)) score += 2;
  else if (!/hvc1|hev1|dvh|vp0?[89]|av01/.test(list)) score += 1;
  if (/mp4a/.test(list)) score += 1;
  else if (!/ac-3|ec-3|dts|opus|flac/.test(list)) score += 0.5;
  return score;
}

/** Keeps the best entry of each group: highest compatibility first, then highest bitrate. */
function bestPerGroup<T>(items: readonly T[], groupOf: (item: T) => string, codecsOf: (item: T) => string | undefined, bitrateOf: (item: T) => number): T[] {
  const best = new Map<string, T>();
  for (const item of items) {
    const key = groupOf(item);
    const current = best.get(key);
    if (!current) {
      best.set(key, item);
      continue;
    }
    const delta = compatibilityScore(codecsOf(item)) - compatibilityScore(codecsOf(current));
    if (delta > 0 || (delta === 0 && bitrateOf(item) > bitrateOf(current))) best.set(key, item);
  }
  return Array.from(best.values());
}

/**
 * Formats for a complete file addressed by one URL. For non-MP4 containers there are two
 * ways to get an MP4 (keep the codecs, or re-encode for compatibility) plus the original;
 * `preferCompatible` decides which MP4 variant comes first and is therefore the default.
 */
export function formatsForFile(container: Container, info: { width?: number; height?: number; verified: boolean }, preferCompatible = false): FormatOption[] {
  const size = { width: info.width, height: info.height };
  if (container === 'mp4') {
    return [
      {
        id: 'direct',
        kind: 'direct',
        label: joinLabel('MP4', resolutionLabel(info.height), info.verified ? undefined : 'unverified'),
        extension: 'mp4',
        unverified: !info.verified,
        note: info.verified ? 'Downloaded as-is by the browser.' : 'Not confirmed to be a complete video file; downloaded as-is.',
        ...size,
      },
    ];
  }
  if (container === 'unknown') {
    return [
      {
        id: 'original',
        kind: 'original',
        label: 'Original file, unverified',
        extension: '',
        unverified: true,
        note: 'The file type could not be determined. The browser will download it unchanged and choose the name.',
        ...size,
      },
    ];
  }
  const extension = extensionForContainer(container);
  const name = extension.toUpperCase();
  const keepCodecs: FormatOption = {
    id: 'convert',
    kind: 'convert',
    label: joinLabel('MP4', resolutionLabel(info.height), 'original codecs'),
    extension: 'mp4',
    note: `Repackaged from ${name} into MP4 without re-encoding: fast and lossless. Less common codecs (such as VP9) do not play in every player.`,
    unverified: !info.verified,
    ...size,
  };
  const compatible: FormatOption = {
    id: 'convert-h264',
    kind: 'convert',
    reencode: true,
    label: joinLabel('MP4', resolutionLabel(info.height), 'H.264 + AAC'),
    extension: 'mp4',
    note: 'Re-encoded so it plays in every player. Slower, and loses a little quality. Tracks already in H.264 or AAC are copied.',
    unverified: !info.verified,
    ...size,
  };
  return [
    ...(preferCompatible ? [compatible, keepCodecs] : [keepCodecs, compatible]),
    {
      id: 'original',
      kind: 'original',
      label: joinLabel(`Original ${name}`, resolutionLabel(info.height)),
      extension,
      note: 'Downloaded as-is by the browser, in its original format.',
      unverified: !info.verified,
      ...size,
    },
  ];
}

/** One MP4 option per resolution offered by an HLS master playlist, best first. */
export function formatsForHlsMaster(master: HlsMasterPlaylist): FormatOption[] {
  const candidates = videoVariants(master);
  // Variants without a declared resolution cannot be grouped by it; keep them apart by bitrate.
  const chosen = bestPerGroup(
    candidates,
    ({ variant }) => (variant.height ? `h${variant.height}` : `b${variant.bandwidth}`),
    ({ variant }) => variant.codecs,
    ({ variant }) => variant.bandwidth,
  ).sort((a, b) => (b.variant.height ?? 0) - (a.variant.height ?? 0) || b.variant.bandwidth - a.variant.bandwidth);

  return chosen.map(({ variant, index }) => {
    const audioOnly = !variant.width && !variant.height && !!variant.codecs && !/avc|hvc|hev|vp0?9|av01|dvh/i.test(variant.codecs);
    return {
      id: `hls:${index}`,
      kind: 'stream' as const,
      label: joinLabel(audioOnly ? 'Audio only (M4A)' : 'MP4', resolutionLabel(variant.height, variant.width), bitrateLabel(variant.bandwidth)),
      extension: audioOnly ? 'm4a' : 'mp4',
      width: variant.width,
      height: variant.height,
      bitrate: variant.bandwidth,
      hlsVariantIndex: index,
      note: 'Segments are fetched and remuxed into MP4 without re-encoding.',
    };
  });
}

/** The single option for a bare HLS media playlist. */
export function formatForHlsMedia(info: { width?: number; height?: number }): FormatOption {
  return {
    id: 'hls:-1',
    kind: 'stream',
    label: joinLabel('MP4', resolutionLabel(info.height)),
    extension: 'mp4',
    width: info.width,
    height: info.height,
    hlsVariantIndex: -1,
    note: 'Segments are fetched and remuxed into MP4 without re-encoding.',
  };
}

/** The audio track to pair with video: the most widely playable codec, then the highest bitrate. */
export function bestDashAudio(audio: readonly MpdRepresentation[]): MpdRepresentation | undefined {
  return [...audio].sort((a, b) => compatibilityScore(b.codecs) - compatibilityScore(a.codecs) || b.bandwidth - a.bandwidth)[0];
}

/** One MP4 option per resolution offered by a DASH manifest, each paired with the best audio. */
export function formatsForDash(video: MpdRepresentation[], audio: MpdRepresentation[]): FormatOption[] {
  const bestAudio = bestDashAudio(audio);
  const sorted = bestPerGroup(
    video,
    (rep) => (rep.height ? `h${rep.height}` : `b${rep.bandwidth}:${rep.id}`),
    (rep) => rep.codecs,
    (rep) => rep.bandwidth,
  ).sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || b.bandwidth - a.bandwidth);
  if (sorted.length === 0 && bestAudio) {
    return [
      {
        id: `dash::${bestAudio.id}`,
        kind: 'stream',
        label: joinLabel('Audio only (M4A)', bitrateLabel(bestAudio.bandwidth)),
        extension: 'm4a',
        bitrate: bestAudio.bandwidth,
        dashAudioId: bestAudio.id,
        note: 'Segments are fetched and remuxed without re-encoding.',
      },
    ];
  }
  return sorted.map((rep, index) => ({
    id: `dash:${index}`,
    kind: 'stream' as const,
    label: joinLabel('MP4', resolutionLabel(rep.height, rep.width), bitrateLabel(rep.bandwidth + (bestAudio?.bandwidth ?? 0))),
    extension: 'mp4',
    width: rep.width,
    height: rep.height,
    bitrate: rep.bandwidth + (bestAudio?.bandwidth ?? 0),
    dashVideoId: rep.id,
    dashAudioId: bestAudio?.id,
    note: bestAudio
      ? 'Separate video and audio tracks are fetched and combined into MP4 without re-encoding.'
      : 'Segments are fetched and remuxed into MP4 without re-encoding. This stream has no audio track.',
  }));
}

const TARGET_HEIGHT: Record<Exclude<QualityPreference, 'highest' | 'lowest'>, number> = { '1080': 1080, '720': 720, '480': 480 };

/**
 * Picks the default format: the tallest option that does not exceed the preferred
 * height, falling back to the smallest one above it. Formats without a known height
 * keep their listed order (best first).
 */
export function chooseDefaultFormat(formats: readonly FormatOption[], preference: QualityPreference): string | undefined {
  if (formats.length === 0) return undefined;
  // Options of the leading kind are the alternatives of one ladder (e.g. the HLS variants).
  const ladder = formats.filter((format) => format.kind === formats[0]!.kind);
  const withHeight = ladder.filter((format) => typeof format.height === 'number' && format.height > 0);
  if (withHeight.length < 2) return formats[0]!.id;

  const byHeight = [...withHeight].sort((a, b) => b.height! - a.height! || (b.bitrate ?? 0) - (a.bitrate ?? 0));
  if (preference === 'highest') return byHeight[0]!.id;
  if (preference === 'lowest') return byHeight[byHeight.length - 1]!.id;
  const target = TARGET_HEIGHT[preference];
  const atOrBelow = byHeight.find((format) => format.height! <= target);
  if (atOrBelow) return atOrBelow.id;
  return byHeight[byHeight.length - 1]!.id;
}
