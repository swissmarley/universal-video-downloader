import { describe, expect, it } from 'vitest';
import { dedupeCandidates } from '../../src/discovery/deduplicator';
import { applyAssessment, buildDiscoveredVideos, removeChildSources, runStrategies, sortVideos, type EngineInput, type StrategyModule } from '../../src/discovery/discovery-engine';
import { findUnscannedFrames } from '../../src/discovery/iframe-detector';
import { candidateFromObservation } from '../../src/discovery/network-detector';
import type { DiscoveredVideo, FrameInfo, RawCandidate } from '../../src/shared/types';

const PAGE = 'https://videos.example.com/watch?v=1';
let clock = 1000;

const cand = (overrides: Partial<RawCandidate> & Pick<RawCandidate, 'url'>): RawCandidate => ({
  strategy: 'html5',
  kind: 'file',
  frameUrl: PAGE,
  observedAt: clock++,
  ...overrides,
});

const build = (candidates: RawCandidate[], extra: Partial<EngineInput> = {}) =>
  buildDiscoveredVideos({
    pageUrl: PAGE,
    pageTitle: 'Cooking basics',
    candidates,
    declaredFrames: [],
    scannedFrameUrls: [PAGE],
    access: { allSites: true },
    settings: { preferredQuality: 'highest' },
    now: 5000,
    ...extra,
  });

describe('deduplication (requirement 5)', () => {
  it('merges the same resource seen by several strategies into one entry', () => {
    const url = 'https://cdn.example.com/v/clip.mp4';
    const merged = dedupeCandidates([
      cand({ url, strategy: 'html5', playable: true, duration: 12, width: 1280, height: 720, elementKey: 'v0' }),
      cand({ url: `${url}#t=5`, strategy: 'html5', elementKey: 'v1' }),
      cand({ url, strategy: 'metadata', mimeType: 'video/mp4', title: 'From Open Graph' }),
      cand({ url: `${url}?cb=998877`, strategy: 'resource-timing', resourceType: 'video' }),
      cand({ url, strategy: 'network', mimeType: 'video/mp4; codecs=avc1', resourceType: 'media', statusCode: 206, totalBytes: 5_000_000, partial: true }),
    ]);
    expect(merged).toHaveLength(1);
    const entry = merged[0]!;
    expect(entry.strategies.sort()).toEqual(['html5', 'metadata', 'network', 'resource-timing']);
    expect(entry).toMatchObject({ playable: true, fetchedByMediaElement: true, duration: 12, width: 1280, height: 720, totalBytes: 5_000_000, title: 'From Open Graph' });
    // The response header is more trustworthy than a type attribute.
    expect(entry.mimeType).toBe('video/mp4; codecs=avc1');
    expect(entry.elementKeys).toEqual(['v0', 'v1']);
  });

  it('shows the merged resource once in the results', () => {
    const url = 'https://cdn.example.com/v/clip.mp4';
    const { videos } = build([
      cand({ url, strategy: 'html5', playable: true }),
      cand({ url, strategy: 'metadata' }),
      cand({ url, strategy: 'network', mimeType: 'video/mp4', resourceType: 'media', statusCode: 200 }),
    ]);
    expect(videos).toHaveLength(1);
    expect(videos[0]!.detectedBy.sort()).toEqual(['html5', 'metadata', 'network']);
    expect(videos[0]!.downloadability).toBe('direct');
  });

  it('keeps sources apart when they meaningfully differ', () => {
    const { videos } = build([
      cand({ url: 'https://cdn.example.com/v/clip.mp4?quality=720', playable: true }),
      cand({ url: 'https://cdn.example.com/v/clip.mp4?quality=1080', playable: true }),
      cand({ url: 'https://cdn.example.com/v/other.mp4', playable: true }),
    ]);
    expect(videos).toHaveLength(3);
    expect(new Set(videos.map((v) => v.id)).size).toBe(3);
  });

  it('lets the more specific classification win', () => {
    const url = 'https://cdn.example.com/stream';
    const merged = dedupeCandidates([cand({ url, kind: 'unknown', strategy: 'html5' }), cand({ url, kind: 'hls', strategy: 'network', mimeType: 'application/vnd.apple.mpegurl' })]);
    expect(merged[0]!.kind).toBe('hls');
  });

  it('is stable across repeated scans', () => {
    const candidates = [cand({ url: 'https://cdn.example.com/a.mp4', playable: true }), cand({ url: 'https://cdn.example.com/b.mp4', playable: true })];
    const first = build(candidates).videos.map((v) => v.id);
    const second = build([...candidates, ...candidates]).videos.map((v) => v.id);
    expect(second).toEqual(first);
  });
});

describe('multiple videos (requirement 4)', () => {
  it('lists every supported source and does not assume the first is the main one', () => {
    const { videos } = build([
      cand({ url: 'https://cdn.example.com/ad.mp4', playable: true, width: 300, height: 250, elementKey: 'v0' }),
      cand({ url: 'https://cdn.example.com/feature.mp4', playable: true, width: 1920, height: 1080, elementKey: 'v1', title: 'Feature' }),
      cand({ url: 'https://cdn.example.com/clip.webm', playable: true, width: 640, height: 360, elementKey: 'v2' }),
      cand({ url: 'https://cdn.example.com/live/master.m3u8', kind: 'hls', strategy: 'network' }),
    ]);
    expect(videos).toHaveLength(4);
    // Direct files first, largest first; then the stream; then the conversion candidate.
    expect(videos.map((v) => v.downloadability)).toEqual(['direct', 'direct', 'requires-assembly', 'requires-conversion']);
    expect(videos[0]!.title).toBe('Feature');
    expect(videos[0]!.height).toBe(1080);
  });

  it('numbers sources that would otherwise share a title', () => {
    const { videos } = build([
      cand({ url: 'https://cdn.example.com/a.mp4', playable: true }),
      cand({ url: 'https://cdn.example.com/b.mp4', playable: true }),
      cand({ url: 'https://cdn.example.com/c.mp4', playable: true }),
    ]);
    expect(videos.map((v) => v.title)).toEqual(['Cooking basics', 'Cooking basics (2)', 'Cooking basics (3)']);
  });

  it('caps very long lists and says how many were left out', () => {
    const many = Array.from({ length: 80 }, (_, i) => cand({ url: `https://cdn.example.com/v/${i}.mp4`, playable: true }));
    const { videos, hiddenCount } = build(many);
    expect(videos).toHaveLength(60);
    expect(hiddenCount).toBe(20);
  });
});

describe('classification of what was found', () => {
  it('distinguishes the five kinds of downloadability', () => {
    const { videos } = build([
      cand({ url: 'https://cdn.example.com/ready.mp4', playable: true }),
      cand({ url: 'https://cdn.example.com/stream.mpd', kind: 'dash', strategy: 'network' }),
      cand({ url: 'https://cdn.example.com/clip.mov', playable: true }),
      cand({ url: 'https://cdn.example.com/linked.mp4', strategy: 'metadata', playable: false }),
      cand({ url: 'https://cdn.example.com/locked.mp4', playable: true, isProtected: true }),
    ]);
    const by = Object.fromEntries(videos.map((v) => [v.sourceUrl!.split('/').pop()!, v]));
    expect(by['ready.mp4']).toMatchObject({ downloadability: 'direct', conversionRequired: false, verified: true });
    expect(by['stream.mpd']).toMatchObject({ downloadability: 'requires-assembly', sourceType: 'dash' });
    expect(by['clip.mov']).toMatchObject({ downloadability: 'requires-conversion', conversionRequired: true });
    expect(by['clip.mov']!.formats.map((f) => f.id)).toEqual(['convert', 'convert-h264', 'original']);
    expect(by['linked.mp4']).toMatchObject({ downloadability: 'investigate', verified: false });
    expect(by['linked.mp4']!.formats[0]).toMatchObject({ kind: 'direct', unverified: true });
    expect(by['locked.mp4']).toMatchObject({ downloadability: 'unsupported', isProtected: true });
  });

  it('never offers a download for an unsupported source', () => {
    const { videos } = build([cand({ url: 'https://cdn.example.com/locked.mp4', playable: true, isProtected: true })]);
    expect(videos[0]!.formats).toEqual([]);
    expect(videos[0]!.defaultFormatId).toBeUndefined();
    expect(videos[0]!.reason).toMatch(/DRM/);
  });

  it('does not treat script-fetched media as a complete file', () => {
    const fragment = candidateFromObservation(
      { url: 'https://cdn.example.com/videoplayback?itag=137&range=0-99999', frameUrl: PAGE, observedAt: 1, mimeType: 'video/mp4', resourceType: 'xmlhttprequest', statusCode: 200 },
      'network',
    )!;
    expect(fragment.kind).toBe('unknown');
    const { videos } = build([fragment]);
    expect(videos[0]!.downloadability).toBe('investigate');
    expect(videos[0]!.reason).toMatch(/requested by a script/);
  });

  it('treats a media-element request as a complete file', () => {
    const whole = candidateFromObservation(
      { url: 'https://cdn.example.com/media?id=9', frameUrl: PAGE, observedAt: 1, mimeType: 'video/mp4', resourceType: 'media', statusCode: 206, totalBytes: 1234567 },
      'network',
    )!;
    expect(whole).toMatchObject({ kind: 'file', partial: true, totalBytes: 1234567 });
    expect(build([whole]).videos[0]).toMatchObject({ downloadability: 'direct', sizeBytes: 1234567 });
  });

  it('ignores failed requests, segments and non-media', () => {
    const obs = (extra: object) => candidateFromObservation({ url: 'https://cdn.example.com/a.mp4', frameUrl: PAGE, observedAt: 1, ...extra }, 'network');
    expect(obs({ statusCode: 404, mimeType: 'video/mp4' })).toBeNull();
    expect(obs({ statusCode: 200, mimeType: 'text/html' })).toBeNull();
    expect(candidateFromObservation({ url: 'https://cdn.example.com/seg1.ts', frameUrl: PAGE, observedAt: 1, mimeType: 'video/mp2t' }, 'network')).toBeNull();
    expect(candidateFromObservation({ url: 'javascript:alert(1)', frameUrl: PAGE, observedAt: 1, mimeType: 'video/mp4' }, 'network')).toBeNull();
  });

  it('marks an open-ended element as live', () => {
    const { videos } = build([cand({ url: 'https://radio.example.com/stream.mp4', playable: true, isLive: true })]);
    expect(videos[0]).toMatchObject({ downloadability: 'unsupported', isLive: true });
  });
});

describe('Media Source Extensions players', () => {
  const mse = cand({ url: 'blob:https://videos.example.com/3f1e', kind: 'mse', playable: true, duration: 600, width: 1920, height: 1080, poster: 'https://cdn.example.com/p.jpg', elementKey: 'v0' });

  it('explains that the stream was not observed, without a download action', () => {
    const { videos } = build([mse], { access: { allSites: false } });
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({ sourceType: 'mse', downloadability: 'investigate', formats: [] });
    expect(videos[0]!.sourceUrl).toBeUndefined();
    expect(videos[0]!.suggestion).toMatch(/Allow access to all sites/);
  });

  it('folds into the observed manifest and lends it the element metadata', () => {
    const { videos } = build([mse, cand({ url: 'https://cdn.example.com/hls/master.m3u8', kind: 'hls', strategy: 'network' })]);
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({ sourceType: 'hls', duration: 600, width: 1920, height: 1080, thumbnailUrl: 'https://cdn.example.com/p.jpg' });
  });

  it('carries a DRM flag from the element to its only manifest', () => {
    const { videos } = build([{ ...mse, isProtected: true }, cand({ url: 'https://cdn.example.com/dash/manifest.mpd', kind: 'dash', strategy: 'network' })]);
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({ downloadability: 'unsupported', isProtected: true });
  });
});

describe('embedded frames (requirement 8)', () => {
  const player: FrameInfo = { url: 'https://player.video-host.example/embed/abc', width: 640, height: 360, looksLikePlayer: true };
  const ad: FrameInfo = { url: 'https://ads.example.net/slot/1', width: 300, height: 250, looksLikePlayer: false };

  it('reports player frames that could not be scanned, but not ad frames', () => {
    expect(findUnscannedFrames([player, ad], [PAGE])).toEqual([player]);
    const { videos } = build([], { declaredFrames: [player, ad], access: { allSites: false } });
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({ sourceType: 'frame', downloadability: 'investigate', formats: [] });
    expect(videos[0]!.title).toBe('Embedded player (player.video-host.example)');
    expect(videos[0]!.suggestion).toMatch(/Allow access to all sites/);
  });

  it('does not report a frame that a content script ran in', () => {
    expect(findUnscannedFrames([player], [PAGE, 'https://player.video-host.example/embed/abc?autoplay=1'])).toEqual([]);
    const { videos } = build([cand({ url: 'https://cdn.video-host.example/v.mp4', playable: true, frameUrl: player.url })], {
      declaredFrames: [player],
      scannedFrameUrls: [PAGE, player.url],
    });
    expect(videos.map((v) => v.sourceType)).toEqual(['file']);
    expect(videos[0]!.frameUrl).toBe(player.url);
  });
});

describe('strategy isolation', () => {
  it('keeps going when one strategy throws', () => {
    const strategies: StrategyModule[] = [
      { name: 'html5', run: () => [cand({ url: 'https://cdn.example.com/a.mp4' })] },
      {
        name: 'metadata',
        run: () => {
          throw new Error('boom https://cdn.example.com/secret?token=abc');
        },
      },
      { name: 'resource-timing', run: () => [cand({ url: 'https://cdn.example.com/b.mp4', strategy: 'resource-timing' })] },
    ];
    const result = runStrategies(strategies, { document: {} as Document, frameUrl: PAGE, now: 1 });
    expect(result.candidates.map((c) => c.url)).toEqual(['https://cdn.example.com/a.mp4', 'https://cdn.example.com/b.mp4']);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.strategy).toBe('metadata');
  });
});

describe('post-processing', () => {
  const video = (id: string, overrides: Partial<DiscoveredVideo>): DiscoveredVideo => ({
    id,
    title: id,
    pageUrl: PAGE,
    sourceType: 'file',
    downloadability: 'direct',
    conversionRequired: false,
    formats: [],
    warnings: [],
    detectedBy: ['html5'],
    verified: true,
    discoveredAt: 1,
    ...overrides,
  });

  it('removes sources that are parts of a listed stream', () => {
    const videos = [
      video('master', { sourceUrl: 'https://cdn.example.com/master.m3u8', sourceType: 'hls' }),
      video('variant', { sourceUrl: 'https://cdn.example.com/720p/index.m3u8?_=123', sourceType: 'hls' }),
      video('file', { sourceUrl: 'https://cdn.example.com/trailer.mp4' }),
    ];
    const kept = removeChildSources(videos, ['https://cdn.example.com/720p/index.m3u8']);
    expect(kept.map((v) => v.id)).toEqual(['master', 'file']);
  });

  it('applies an inspection verdict without losing measured metadata', () => {
    const before = video('v', { duration: 61.5, width: 1280, height: 720, downloadability: 'requires-assembly', reason: 'pending' });
    const after = applyAssessment(before, {
      downloadability: 'unsupported',
      formats: [{ id: 'x', kind: 'stream', label: 'MP4', extension: 'mp4' }],
      conversionRequired: false,
      verified: true,
      reason: 'This content is protected by DRM and cannot be downloaded.',
      warnings: ['w1', 'w1'],
      isProtected: true,
      duration: 999,
      width: 1,
      height: 1,
      childUrls: [],
    });
    expect(after.downloadability).toBe('unsupported');
    expect(after.formats).toEqual([]); // unsupported never keeps formats
    expect(after.duration).toBe(61.5);
    expect(after.width).toBe(1280);
    expect(after.warnings).toEqual(['w1']);
    expect(after.isProtected).toBe(true);
  });

  it('sorts downloadable sources ahead of uncertain and unsupported ones', () => {
    const sorted = sortVideos([
      video('u', { downloadability: 'unsupported' }),
      video('i', { downloadability: 'investigate', verified: false }),
      video('c', { downloadability: 'requires-conversion' }),
      video('a', { downloadability: 'requires-assembly' }),
      video('d', { downloadability: 'direct' }),
    ]);
    expect(sorted.map((v) => v.id)).toEqual(['d', 'a', 'c', 'i', 'u']);
  });
});
