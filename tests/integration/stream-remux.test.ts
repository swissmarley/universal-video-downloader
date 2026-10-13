/**
 * End-to-end tests of the media pipeline under Node: real manifests, real segments served
 * over HTTP by the fixture server, real MP4 output inspected with ffprobe and fully
 * decoded with ffmpeg. A `.mp4` extension proves nothing; these tests check the container,
 * the streams inside it and that every frame decodes.
 */
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseMpd } from '../../src/media/dash-parser';
import { planDashDownload } from '../../src/media/dash-processor';
import { planHlsDownload } from '../../src/media/hls-processor';
import { validateMp4Buffer } from '../../src/media/isobmff';
import { convertFileToMp4, describeOutcome, remuxPlanToMp4, type ConversionSummary } from '../../src/media/mp4-converter';
import { createStrictFetch, fetchRange, fetchText, type FetchPolicy } from '../../src/media/safe-fetch';
import type { StreamPlan } from '../../src/media/stream-plan';
import { UvdError } from '../../src/shared/errors';
import { startFixtureServer, type FixtureServer } from '../support/fixture-server';
import { createFileSink, createTempDir, decodeErrors, hasFfmpeg, probe, type FileSink } from '../support/media-tools';

let server: FixtureServer;
let policy: FetchPolicy;
let tmp: { dir: string; cleanup: () => void };
let counter = 0;

beforeAll(async () => {
  server = await startFixtureServer();
  // The page is local too, so local media is permitted by the private-network rule.
  policy = { pageUrl: server.url('/pages/hls.html') };
  tmp = createTempDir();
});

afterAll(async () => {
  await server.close();
  tmp.cleanup();
});

beforeEach(() => {
  server.reset();
});

const newSink = (): FileSink => createFileSink(join(tmp.dir, `out-${++counter}.mp4`));

const planHls = (path: string, variantIndex = -1) =>
  planHlsDownload({
    manifestUrl: server.url(path),
    variantIndex,
    pageUrl: policy.pageUrl,
    preferredQuality: 'highest',
    fetchText: (url) => fetchText(url, policy),
  });

const planDash = async (path: string) => {
  const { text, finalUrl } = await fetchText(server.url(path), policy);
  return planDashDownload({
    manifest: parseMpd(text, finalUrl),
    pageUrl: policy.pageUrl,
    preferredQuality: 'highest',
    fetchRange: async (url, range) => (await fetchRange(url, range, policy)).bytes,
  });
};

async function remux(plan: StreamPlan, sink = newSink(), signal?: AbortSignal): Promise<{ sink: FileSink; summary: ConversionSummary }> {
  const summary = await remuxPlanToMp4(plan, { fetchImpl: createStrictFetch(policy), writable: sink.writable, signal });
  return { sink, summary };
}

/** Asserts the output is a genuine MP4 with decodable H.264 video and AAC audio. */
async function expectValidMp4(sink: FileSink, expected: { width: number; height: number; frames: number; seconds: number; video?: string; audio?: string }) {
  expect(sink.stats.closed).toBe(true);
  const report = await validateMp4Buffer(sink.read(), { video: true, audio: true });
  expect(report.reason).toBeUndefined();
  expect(report.valid).toBe(true);
  expect(report.topLevelBoxes[0]).toBe('ftyp');

  if (!hasFfmpeg) return;
  const info = probe(sink.path);
  expect(info.formatName).toContain('mp4');
  expect(info.video?.codec_name).toBe(expected.video ?? 'h264');
  expect(info.audio?.codec_name).toBe(expected.audio ?? 'aac');
  expect(info.video?.width).toBe(expected.width);
  expect(info.video?.height).toBe(expected.height);
  expect(Number(info.video?.nb_frames)).toBe(expected.frames);
  expect(info.duration).toBeGreaterThan(expected.seconds - 0.25);
  expect(info.duration).toBeLessThan(expected.seconds + 0.25);
  expect(decodeErrors(sink.path)).toBe('');
}

describe('HLS VOD → MP4 (requirement 6)', () => {
  it('remuxes an MPEG-TS stream, choosing the best variant by default', async () => {
    const plan = await planHls('/media/hls-ts/master.m3u8');
    expect(plan.height).toBe(180);
    expect(plan.video?.segments).toHaveLength(3);
    const { sink, summary } = await remux(plan);
    await expectValidMp4(sink, { width: 320, height: 180, frames: 90, seconds: 6 });
    expect(summary.reencoded).toBe(false);
    expect(summary.tracks.map((t) => `${t.codec}:${t.action}`).sort()).toEqual(['AAC:copied', 'H.264:copied']);
    expect(describeOutcome(summary, 'stream')).toMatch(/without re-encoding/);
  });

  it('honours an explicit variant selection', async () => {
    const plan = await planHls('/media/hls-ts/master.m3u8', 1);
    const { sink } = await remux(plan);
    await expectValidMp4(sink, { width: 160, height: 90, frames: 90, seconds: 6 });
    // Only the chosen variant's segments were fetched.
    expect(server.requests.some((r) => r.path.includes('/hls-ts/v0/seg'))).toBe(false);
  });

  it('accepts a bare media playlist', async () => {
    const plan = await planHls('/media/hls-ts/v1/index.m3u8');
    const { sink } = await remux(plan);
    await expectValidMp4(sink, { width: 160, height: 90, frames: 90, seconds: 6 });
  });

  it('combines fragmented-MP4 video with a separate audio rendition', async () => {
    const plan = await planHls('/media/hls-fmp4/master.m3u8');
    expect(plan.video?.segments[0]?.init?.url).toContain('/hls-fmp4/video/init_1.mp4');
    expect(plan.audio?.segments.length).toBeGreaterThan(0);
    const { sink } = await remux(plan);
    await expectValidMp4(sink, { width: 320, height: 180, frames: 90, seconds: 6 });
  });

  it('never requests anything outside the validated plan', async () => {
    const plan = await planHls('/media/hls-ts/master.m3u8', 0);
    server.reset();
    await remux(plan);
    const allowed = new Set(plan.video!.segments.map((s) => new URL(s.url).pathname));
    for (const request of server.requests) expect(allowed.has(request.path)).toBe(true);
  });
});

describe('MPEG-DASH → MP4 (requirement 7)', () => {
  it.each([
    ['SegmentTemplate with SegmentTimeline', '/media/dash-timeline/manifest.mpd'],
    ['SegmentTemplate with @duration', '/media/dash-number/manifest.mpd'],
    ['SegmentList with byte ranges in one file', '/media/dash-single/manifest.mpd'],
    ['SegmentBase with a sidx index', '/media/dash-sidx/manifest.mpd'],
    ['SegmentList with explicit URLs and inherited BaseURL', '/manifests/dash-segmentlist.mpd'],
  ])('assembles separate audio and video tracks: %s', async (_name, path) => {
    const plan = await planDash(path);
    expect(plan.video).toBeDefined();
    expect(plan.audio).toBeDefined();
    const { sink, summary } = await remux(plan);
    await expectValidMp4(sink, { width: 320, height: 180, frames: 90, seconds: 6 });
    expect(summary.reencoded).toBe(false);
  });

  it('reads the sidx index with range requests instead of downloading the file to plan it', async () => {
    const plan = await planDash('/media/dash-sidx/manifest.mpd');
    const planning = server.requests.filter((r) => r.path.endsWith('/dash-sidx/video.mp4'));
    expect(planning).toHaveLength(1);
    expect(planning[0]!.range).toBe('bytes=760-835');
    expect(plan.video!.segments).toHaveLength(3);
    expect(plan.video!.segments[0]!.init?.byteRange).toEqual({ offset: 0, length: 760 });
    expect(plan.video!.segments[0]!.byteRange?.offset).toBe(836);
  });
});

describe('streams that must be refused (requirement 9)', () => {
  it('refuses AES-128 encrypted HLS before fetching any key or segment', async () => {
    await expect(planHls('/manifests/hls-aes128.m3u8')).rejects.toMatchObject({ code: 'ENCRYPTED' });
    expect(server.requests.map((r) => r.path)).toEqual(['/manifests/hls-aes128.m3u8']);
  });

  it('refuses DRM-protected HLS (FairPlay sample encryption)', async () => {
    await expect(planHls('/manifests/hls-fairplay.m3u8')).rejects.toMatchObject({ code: 'PROTECTED' });
    expect(server.requests).toHaveLength(1);
  });

  it('refuses live HLS playlists', async () => {
    await expect(planHls('/manifests/hls-live.m3u8')).rejects.toMatchObject({ code: 'LIVE' });
  });

  it('refuses DRM-protected DASH', async () => {
    await expect(planDash('/manifests/dash-drm.mpd')).rejects.toMatchObject({ code: 'PROTECTED' });
    expect(server.requests).toHaveLength(1);
  });

  it('refuses live (dynamic) DASH', async () => {
    await expect(planDash('/manifests/dash-live.mpd')).rejects.toMatchObject({ code: 'LIVE' });
  });

  it('refuses multi-period DASH with a specific explanation', async () => {
    await expect(planDash('/manifests/dash-multiperiod.mpd')).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT', message: expect.stringContaining('2 periods') });
  });

  it('refuses a playlist whose segments point into a private network from a public page', async () => {
    const publicPolicy: FetchPolicy = { pageUrl: 'https://videos.example.com/watch' };
    const text = (await fetchText(server.url('/manifests/hls-private-segment.m3u8'), policy)).text;
    await expect(
      planHlsDownload({
        manifestUrl: 'https://cdn.example.com/stream/index.m3u8',
        variantIndex: -1,
        pageUrl: publicPolicy.pageUrl,
        preferredQuality: 'highest',
        fetchText: async (url) => ({ text, finalUrl: url }),
      }),
    ).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });
  });
});

describe('failure handling', () => {
  it('reports a missing segment instead of producing a truncated file', async () => {
    const plan = await planHls('/media/hls-ts/master.m3u8', 0);
    server.failPaths.add('/media/hls-ts/v0/seg001.ts');
    const sink = newSink();
    const error = await remux(plan, sink).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(UvdError);
    expect((error as UvdError).code).toBe('MISSING_SEGMENTS');
  });

  it('reports a forbidden segment as an access problem', async () => {
    const plan = await planHls('/media/hls-ts/master.m3u8', 0);
    server.forbiddenPaths.add('/media/hls-ts/v0/seg000.ts');
    await expect(remux(plan)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('stops promptly when cancelled', async () => {
    const plan = await planHls('/media/hls-ts/master.m3u8', 0);
    const controller = new AbortController();
    const sink = newSink();
    sink.onFirstWrite = () => controller.abort();
    await expect(remux(plan, sink, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('rejects a cancelled job before doing any network work', async () => {
    const plan = await planHls('/media/hls-ts/master.m3u8', 0);
    server.reset();
    const controller = new AbortController();
    controller.abort();
    await expect(remux(plan, newSink(), controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(server.requests).toHaveLength(0);
  });
});

describe('large media is streamed, not buffered (requirement 12)', () => {
  it('fetches segments on demand and writes output incrementally', async () => {
    // A long stream built by repeating the fixture segments. Each repetition gets a
    // distinct URL (the server ignores the query) so every segment is a separate fetch,
    // and starts with a discontinuity because its timestamps restart.
    const base = await planHls('/media/hls-ts/v1/index.m3u8');
    const repeats = 20;
    const segments = Array.from({ length: repeats }, (_, round) =>
      base.video!.segments.map((segment, i) => ({ ...segment, url: `${segment.url}?part=${round}`, discontinuity: round > 0 && i === 0 })),
    ).flat();
    const plan: StreamPlan = { ...base, video: { segments }, duration: base.duration * repeats };
    server.reset();

    const sink = newSink();
    let requestsAtFirstWrite = -1;
    sink.onFirstWrite = () => {
      requestsAtFirstWrite = server.requests.length;
    };
    await remux(plan, sink);

    const total = segments.length;
    expect(server.requests.length).toBeGreaterThanOrEqual(total);
    // Output started flowing while most of the stream had not even been requested yet.
    expect(requestsAtFirstWrite).toBeGreaterThan(0);
    expect(requestsAtFirstWrite).toBeLessThan(total / 2);
    // The file was written in many small pieces, never as one buffer.
    expect(sink.stats.writes).toBeGreaterThan(total);
    expect(sink.stats.maxChunk).toBeLessThan(sink.size() / 10);

    const report = await validateMp4Buffer(sink.read(), { video: true, audio: true });
    expect(report.valid).toBe(true);
    if (hasFfmpeg) {
      const info = probe(sink.path);
      expect(Number(info.video?.nb_frames)).toBe(90 * repeats);
      expect(info.duration).toBeGreaterThan(6 * repeats - 1);
      expect(decodeErrors(sink.path)).toBe('');
    }
  });
});

describe('file conversion to MP4', () => {
  const convert = async (path: string, reencode = false) => {
    const sink = newSink();
    const summary = await convertFileToMp4(server.url(path), { fetchImpl: createStrictFetch(policy), writable: sink.writable }, { reencode });
    return { sink, summary };
  };

  it('repackages QuickTime (H.264/AAC) as MP4 without re-encoding', async () => {
    const { sink, summary } = await convert('/media/sample.mov');
    await expectValidMp4(sink, { width: 320, height: 180, frames: 45, seconds: 3 });
    expect(summary.reencoded).toBe(false);
    expect(describeOutcome(summary, 'file')).toMatch(/Repackaged .* without re-encoding/);
  });

  it('repackages WebM (VP9/Opus) into MP4 and warns about player compatibility', async () => {
    const { sink, summary } = await convert('/media/sample.webm');
    await expectValidMp4(sink, { width: 320, height: 180, frames: 45, seconds: 3, video: 'vp9', audio: 'opus' });
    expect(summary.reencoded).toBe(false);
    expect(summary.warnings.join(' ')).toMatch(/VP9 inside MP4/);
  });

  it('copies tracks that are already H.264 and AAC even when re-encoding was requested', async () => {
    // Needs no encoder at all, so it also works here under Node.
    const { sink, summary } = await convert('/media/sample.mov', true);
    await expectValidMp4(sink, { width: 320, height: 180, frames: 45, seconds: 3 });
    expect(summary.reencoded).toBe(false);
    expect(summary.tracks.every((track) => track.action === 'copied')).toBe(true);
  });

  it('says so when the environment has no codecs to re-encode with', async () => {
    // Node has no WebCodecs. The request must fail with the reason, not produce a wrong file.
    const error = await convert('/media/sample.webm', true).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: 'UNSUPPORTED_CODEC' });
    expect((error as UvdError).message).toMatch(/VP9|Opus/);
    expect((error as UvdError).message).toMatch(/cannot decode|no encoder available/);
  });

  it('works against a server that ignores Range requests', async () => {
    const { sink } = await convert('/no-range/media/sample.mov');
    await expectValidMp4(sink, { width: 320, height: 180, frames: 45, seconds: 3 });
  });

  it('rejects a resource that is not media', async () => {
    await expect(convert('/fake/login.mp4')).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
  });

  it('will not follow an HLS playlist handed to the file converter', async () => {
    await expect(convert('/media/hls-ts/master.m3u8')).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
    expect(server.requests.every((r) => r.path === '/media/hls-ts/master.m3u8')).toBe(true);
  });
});
