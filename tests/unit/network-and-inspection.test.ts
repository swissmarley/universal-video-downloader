import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MAX_REQUESTS_PER_TAB, OBSERVED_KEY, RequestObserver, type HeadersReceivedDetails } from '../../src/background/request-observer';
import { inspectDash, inspectFile, inspectHls, inspectVideo } from '../../src/media/media-inspector';
import { retryDelay } from '../../src/media/mp4-converter';
import { createGuardedFetch, createStrictFetch, fetchRange, fetchText, readCapped } from '../../src/media/safe-fetch';
import { UvdError } from '../../src/shared/errors';
import type { DiscoveredVideo, ObservedRequest, SourceAssessment } from '../../src/shared/types';
import { MemoryStorage } from '../support/fake-chrome';
import { FIXTURES_DIR } from '../support/fixture-server';

const PUBLIC_PAGE = 'https://videos.example.com/watch';
const fixtureBytes = (path: string) => new Uint8Array(readFileSync(join(FIXTURES_DIR, path)));
const fixtureText = (path: string) => readFileSync(join(FIXTURES_DIR, path), 'utf8');

/** A fetch backed by a route table; records every call. */
function fakeFetch(routes: Record<string, (request: { url: string; init?: RequestInit }) => Response | Promise<Response>>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    const route = routes[url] ?? routes['*'];
    if (!route) return new Response('not found', { status: 404 });
    return route({ url, init });
  }) as typeof fetch;
  return { impl, calls };
}

/** A Response whose `url` (final URL after redirects) can be set. */
function response(body: BodyInit | null, init: ResponseInit & { url?: string } = {}): Response {
  const res = new Response(body, init);
  if (init.url) Object.defineProperty(res, 'url', { value: init.url });
  return res;
}

describe('guarded fetch: the single gate for network access', () => {
  it('refuses unsafe and private targets before any request is made (requirement 10)', async () => {
    const { impl, calls } = fakeFetch({ '*': () => new Response('ok') });
    const guarded = createGuardedFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: impl });
    await expect(guarded('http://127.0.0.1:8080/admin')).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });
    await expect(guarded('http://169.254.169.254/latest/meta-data/')).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });
    await expect(guarded('file:///etc/passwd')).rejects.toMatchObject({ code: 'UNSAFE_URL' });
    await expect(guarded('https://user:pw@cdn.example.com/a.mp4')).rejects.toMatchObject({ code: 'UNSAFE_URL' });
    await expect(guarded('nonsense')).rejects.toMatchObject({ code: 'INVALID_URL' });
    expect(calls).toEqual([]);
  });

  it('discards a response that was redirected into a private network', async () => {
    const cancel = vi.fn(async () => {});
    const { impl } = fakeFetch({
      'https://cdn.example.com/v.mp4': () => {
        const res = response('router admin page', { url: 'http://192.168.1.1/admin' });
        Object.defineProperty(res, 'body', { value: { cancel } });
        return res;
      },
    });
    const guarded = createGuardedFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: impl });
    await expect(guarded('https://cdn.example.com/v.mp4')).rejects.toMatchObject({ code: 'PRIVATE_NETWORK', message: expect.stringContaining('redirected') });
    expect(cancel).toHaveBeenCalled();
  });

  it('sends no cookies and no referrer unless told to', async () => {
    const { impl, calls } = fakeFetch({ '*': () => new Response('ok') });
    await createGuardedFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: impl })('https://cdn.example.com/a');
    expect(calls[0]!.init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'follow' });
    await createGuardedFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: impl, credentials: 'include' })('https://cdn.example.com/a');
    expect(calls[1]!.init).toMatchObject({ credentials: 'include' });
  });

  it('times out a server that never answers', async () => {
    const impl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch;
    const guarded = createGuardedFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: impl, timeoutMs: 20 });
    await expect(guarded('https://slow.example.com/a')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('distinguishes cancellation from failure', async () => {
    const impl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch;
    const controller = new AbortController();
    const pending = createGuardedFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: impl })('https://cdn.example.com/a', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('names the likely cause of a failed request depending on access', async () => {
    const failing = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await expect(createGuardedFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: failing })('https://cdn.example.com/a')).rejects.toMatchObject({ code: 'NETWORK' });
    const blamed = createGuardedFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: failing, blameAccessOnNetworkError: true })('https://cdn.example.com/a');
    await expect(blamed).rejects.toMatchObject({ code: 'CROSS_ORIGIN', suggestion: expect.stringContaining('Allow access to all sites') });
  });

  it('turns HTTP errors into precise codes without leaking the query string', async () => {
    const { impl } = fakeFetch({
      'https://cdn.example.com/a?token=SECRET': () => new Response('', { status: 403 }),
      'https://cdn.example.com/b': () => new Response('', { status: 404 }),
      'https://cdn.example.com/c': () => new Response('', { status: 410 }),
      'https://cdn.example.com/d': () => new Response('', { status: 503 }),
    });
    const strict = createStrictFetch({ pageUrl: PUBLIC_PAGE, fetchImpl: impl });
    const forbidden = await strict('https://cdn.example.com/a?token=SECRET').catch((e: UvdError) => e);
    expect(forbidden).toMatchObject({ code: 'FORBIDDEN' });
    expect(JSON.stringify(forbidden)).not.toContain('SECRET');
    await expect(strict('https://cdn.example.com/b')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(strict('https://cdn.example.com/c')).rejects.toMatchObject({ code: 'EXPIRED' });
    await expect(strict('https://cdn.example.com/d')).rejects.toMatchObject({ code: 'HTTP_STATUS' });
  });

  it('caps how much it reads', async () => {
    const big = new Uint8Array(10_000).fill(65);
    await expect(readCapped(new Response(big), 1000, false)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect((await readCapped(new Response(big), 1000, true)).byteLength).toBe(1000);
    expect((await readCapped(new Response(big), 20_000, false)).byteLength).toBe(10_000);
    const { impl } = fakeFetch({ '*': () => new Response(big) });
    await expect(fetchText('https://cdn.example.com/huge.m3u8', { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, { maxBytes: 100 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('requests exactly the byte range it needs and tolerates servers that ignore ranges at offset zero', async () => {
    const body = new Uint8Array(5000).map((_, i) => i % 251);
    const { impl, calls } = fakeFetch({
      'https://cdn.example.com/ranged': ({ init }) => {
        const match = /bytes=(\d+)-(\d+)/.exec((init?.headers as Record<string, string>).Range)!;
        const [start, end] = [Number(match[1]), Number(match[2])];
        return new Response(body.slice(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/5000`, 'content-type': 'video/mp4' } });
      },
      'https://cdn.example.com/whole': () => new Response(body, { status: 200, headers: { 'content-length': '5000' } }),
    });
    const policy = { pageUrl: PUBLIC_PAGE, fetchImpl: impl };
    const ranged = await fetchRange('https://cdn.example.com/ranged', { offset: 100, length: 50 }, policy);
    expect((calls[0]!.init!.headers as Record<string, string>).Range).toBe('bytes=100-149');
    expect(Array.from(ranged.bytes)).toEqual(Array.from(body.slice(100, 150)));
    expect(ranged).toMatchObject({ status: 206, totalBytes: 5000, acceptsRanges: true });

    const prefix = await fetchRange('https://cdn.example.com/whole', { offset: 0, length: 64 }, policy);
    expect(prefix.bytes.byteLength).toBe(64);
    expect(prefix).toMatchObject({ status: 200, totalBytes: 5000, acceptsRanges: false });
    // …but not when the bytes would be the wrong ones.
    await expect(fetchRange('https://cdn.example.com/whole', { offset: 100, length: 64 }, policy)).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
  });

  it('retries transient failures only, and only a few times', () => {
    expect(retryDelay(1, new UvdError('NETWORK'))).toBeGreaterThan(0);
    expect(retryDelay(2, new UvdError('TIMEOUT'))).toBeGreaterThan(retryDelay(1, new UvdError('TIMEOUT'))!);
    expect(retryDelay(1, new UvdError('HTTP_STATUS'))).not.toBeNull();
    expect(retryDelay(3, new UvdError('NETWORK'))).toBeNull();
    for (const code of ['FORBIDDEN', 'NOT_FOUND', 'EXPIRED', 'PRIVATE_NETWORK', 'UNSAFE_URL', 'CROSS_ORIGIN'] as const) {
      expect(retryDelay(1, new UvdError(code)), code).toBeNull();
    }
    expect(retryDelay(1, new DOMException('aborted', 'AbortError'))).toBeNull();
  });
});

describe('media inspector', () => {
  const settings = { preferredQuality: 'highest' as const };
  const current = (overrides: Partial<SourceAssessment> = {}): SourceAssessment => ({
    downloadability: 'investigate',
    formats: [],
    conversionRequired: false,
    verified: false,
    warnings: [],
    childUrls: [],
    container: 'unknown',
    ...overrides,
  });
  const probeRoute = (bytes: Uint8Array, contentType: string, status = 206) => () =>
    new Response(bytes.slice(0, 4096), { status, headers: { 'content-type': contentType, 'content-range': `bytes 0-4095/${bytes.byteLength}` } });

  it('identifies an opaque, mislabelled URL as MP4 from its bytes (requirement 2)', async () => {
    const mp4 = fixtureBytes('media/sample.mp4');
    const { impl, calls } = fakeFetch({ 'https://cdn.example.com/media/9f8e7d': probeRoute(mp4, 'application/octet-stream') });
    const result = await inspectFile('https://cdn.example.com/media/9f8e7d', current(), { height: 180 }, { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings });
    expect(result).toMatchObject({ downloadability: 'direct', container: 'mp4', verified: true, sizeBytes: mp4.byteLength });
    expect(result.formats[0]).toMatchObject({ kind: 'direct', extension: 'mp4', height: 180 });
    expect(result.reason).toBeUndefined();
    // One small range request; the media itself is never downloaded for inspection.
    expect(calls).toHaveLength(1);
    expect((calls[0]!.init!.headers as Record<string, string>).Range).toBe('bytes=0-4095');
  });

  it('corrects a wrong extension: a ".mp4" that is really WebM needs conversion', async () => {
    const { impl } = fakeFetch({ 'https://cdn.example.com/clip.mp4': probeRoute(fixtureBytes('media/sample.webm'), 'video/mp4') });
    const result = await inspectFile('https://cdn.example.com/clip.mp4', current({ container: 'mp4', downloadability: 'direct', verified: true }), {}, { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings });
    expect(result).toMatchObject({ downloadability: 'requires-conversion', container: 'webm', conversionRequired: true });
    expect(result.formats.map((f) => [f.id, f.extension])).toEqual([
      ['convert', 'mp4'],
      ['convert-h264', 'mp4'],
      ['original', 'webm'],
    ]);
  });

  it('reports a web page behind a video-looking address as unsupported', async () => {
    const { impl } = fakeFetch({ 'https://site.example.com/members/video.mp4': () => new Response('<!doctype html><html><body>Sign in</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }) });
    const result = await inspectFile('https://site.example.com/members/video.mp4', current({ container: 'mp4' }), {}, { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings });
    expect(result).toMatchObject({ downloadability: 'unsupported', formats: [] });
    expect(result.reason).toMatch(/web page, not a video file/);
  });

  it('reports a stream fragment as not being a complete video', async () => {
    const { impl } = fakeFetch({ 'https://cdn.example.com/x/chunk.mp4': probeRoute(fixtureBytes('media/dash-timeline/chunk-stream0-00001.m4s'), 'video/mp4') });
    const result = await inspectFile('https://cdn.example.com/x/chunk.mp4', current({ container: 'mp4' }), {}, { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings });
    expect(result.downloadability).toBe('unsupported');
    expect(result.reason).toMatch(/fragment of a segmented stream/);
  });

  it('handles refused, missing and expired resources according to the evidence', async () => {
    const status = (code: number) => fakeFetch({ '*': () => new Response('', { status: code }) }).impl;
    const deps = (impl: typeof fetch) => ({ policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings });
    const unverified = current({ container: 'mp4' });
    const playing = current({ container: 'mp4', downloadability: 'direct', verified: true });

    expect(await inspectFile('https://cdn.example.com/a.mp4', unverified, {}, deps(status(403)))).toMatchObject({ downloadability: 'investigate', reason: expect.stringMatching(/refused access/) });
    expect(await inspectFile('https://cdn.example.com/a.mp4', unverified, {}, deps(status(404)))).toMatchObject({ downloadability: 'unsupported', reason: expect.stringMatching(/not found/) });
    expect(await inspectFile('https://cdn.example.com/a.mp4', unverified, {}, deps(status(410)))).toMatchObject({ downloadability: 'unsupported', reason: expect.stringMatching(/expired/) });

    // A video the page is actually playing stays downloadable; the user is warned instead.
    const stillDirect = await inspectFile('https://cdn.example.com/a.mp4', playing, {}, deps(status(403)));
    expect(stillDirect.downloadability).toBe('direct');
    expect(stillDirect.warnings.join(' ')).toMatch(/refused a test request/);
  });

  it('keeps the existing verdict, with a note, when the probe cannot be made', async () => {
    const failing = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    const playing = current({ container: 'mp4', downloadability: 'direct', verified: true, formats: [{ id: 'direct', kind: 'direct', label: 'MP4', extension: 'mp4' }] });
    const noAccess = await inspectFile('https://cdn.example.com/a.mp4', playing, {}, { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: failing, blameAccessOnNetworkError: true }, settings });
    expect(noAccess.downloadability).toBe('direct');
    expect(noAccess.formats).toHaveLength(1);
    expect(noAccess.warnings.join(' ')).toMatch(/no access to the media server/);
  });

  it('refuses to probe private addresses for a public page (requirement 10)', async () => {
    const { impl, calls } = fakeFetch({ '*': () => new Response('secret') });
    const result = await inspectFile('http://192.168.0.1/backup.mp4', current({ container: 'mp4' }), {}, { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings });
    expect(result).toMatchObject({ downloadability: 'unsupported', formats: [] });
    expect(result.reason).toMatch(/[Pp]rivate and local network addresses are blocked/);
    expect(calls).toEqual([]);
  });

  it('reads an HLS master and its default variant, and nothing else', async () => {
    const base = 'https://cdn.example.com/hls-ts/';
    const { impl, calls } = fakeFetch({
      [`${base}master.m3u8`]: () => new Response(fixtureText('media/hls-ts/master.m3u8')),
      [`${base}v0/index.m3u8`]: () => new Response(fixtureText('media/hls-ts/v0/index.m3u8')),
    });
    const result = await inspectHls(`${base}master.m3u8`, { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings });
    expect(result).toMatchObject({ downloadability: 'requires-assembly', sourceType: 'hls', verified: true });
    expect(result.formats.map((f) => f.height)).toEqual([180, 90]);
    expect(result.duration).toBeCloseTo(6);
    expect(result.childUrls).toEqual(expect.arrayContaining([`${base}v0/index.m3u8`, `${base}v1/index.m3u8`, `${base}v0/seg000.ts`]));
    expect(calls.map((c) => c.url)).toEqual([`${base}master.m3u8`, `${base}v0/index.m3u8`]); // no segments, no keys
  });

  it('marks encrypted, protected and live streams unsupported without fetching keys or segments (requirement 9)', async () => {
    const routes = {
      'https://cdn.example.com/m/aes.m3u8': () => new Response(fixtureText('manifests/hls-aes128.m3u8')),
      'https://cdn.example.com/m/fairplay.m3u8': () => new Response(fixtureText('manifests/hls-fairplay.m3u8')),
      'https://cdn.example.com/m/live.m3u8': () => new Response(fixtureText('manifests/hls-live.m3u8')),
      'https://cdn.example.com/m/drm.mpd': () => new Response(fixtureText('manifests/dash-drm.mpd')),
      'https://cdn.example.com/m/live.mpd': () => new Response(fixtureText('manifests/dash-live.mpd')),
    };
    const { impl, calls } = fakeFetch(routes);
    const deps = { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings };
    const aes = await inspectHls('https://cdn.example.com/m/aes.m3u8', deps);
    const fairplay = await inspectHls('https://cdn.example.com/m/fairplay.m3u8', deps);
    const live = await inspectHls('https://cdn.example.com/m/live.m3u8', deps);
    const drm = await inspectDash('https://cdn.example.com/m/drm.mpd', deps);
    const liveDash = await inspectDash('https://cdn.example.com/m/live.mpd', deps);
    for (const result of [aes, fairplay, live, drm, liveDash]) {
      expect(result.downloadability).toBe('unsupported');
      expect(result.formats).toEqual([]);
      expect(result.reason).toBeTruthy();
    }
    expect(aes.reason).toMatch(/encrypted/);
    expect(fairplay.reason).toMatch(/DRM/);
    expect(drm).toMatchObject({ isProtected: true });
    expect(live).toMatchObject({ isLive: true });
    expect(calls.map((c) => c.url).sort()).toEqual(Object.keys(routes).sort());
  });

  it('explains when a manifest cannot be read for lack of access, and what to do', async () => {
    const failing = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    const result = await inspectHls('https://cdn.example.com/x/master.m3u8', { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: failing, blameAccessOnNetworkError: true }, settings });
    expect(result).toMatchObject({ downloadability: 'investigate', formats: [], sourceType: 'hls' });
    expect(result.suggestion).toMatch(/Allow access to all sites/);
  });

  it('rejects a manifest address that returns something else', async () => {
    const { impl } = fakeFetch({ '*': () => new Response('<html>404</html>', { headers: { 'content-type': 'text/html' } }) });
    const deps = { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings };
    expect(await inspectHls('https://cdn.example.com/x.m3u8', deps)).toMatchObject({ downloadability: 'unsupported', reason: expect.stringMatching(/returned something else/) });
    expect(await inspectDash('https://cdn.example.com/x.mpd', deps)).toMatchObject({ downloadability: 'unsupported' });
  });

  it('follows an opaque URL that turns out to be a playlist', async () => {
    const { impl } = fakeFetch({
      'https://cdn.example.com/play?id=7': () => new Response(fixtureText('media/hls-ts/v0/index.m3u8'), { headers: { 'content-type': 'text/plain' } }),
    });
    const result = await inspectFile('https://cdn.example.com/play?id=7', current(), {}, { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: impl }, settings });
    expect(result).toMatchObject({ sourceType: 'hls', downloadability: 'requires-assembly' });
  });

  it('skips sources with nothing to inspect', async () => {
    const base: DiscoveredVideo = { id: 'v', title: 't', pageUrl: PUBLIC_PAGE, sourceType: 'mse', downloadability: 'investigate', conversionRequired: false, formats: [], warnings: [], detectedBy: ['html5'], verified: false, discoveredAt: 1 };
    const deps = { policy: { pageUrl: PUBLIC_PAGE, fetchImpl: fakeFetch({}).impl }, settings };
    expect(await inspectVideo(base, deps)).toBeNull();
    expect(await inspectVideo({ ...base, sourceType: 'frame' }, deps)).toBeNull();
    expect(await inspectVideo({ ...base, sourceType: 'file', sourceUrl: 'https://cdn.example.com/a.mp4', isProtected: true }, deps)).toBeNull();
  });
});

describe('request observer', () => {
  const details = (overrides: Partial<HeadersReceivedDetails>): HeadersReceivedDetails => ({
    url: 'https://cdn.example.com/v/clip.mp4',
    tabId: 4,
    frameId: 0,
    type: 'media',
    method: 'GET',
    statusCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
    ...overrides,
  });

  async function observe(events: Partial<HeadersReceivedDetails>[], storage = new MemoryStorage()) {
    const observer = new RequestObserver({ storage, persistDelayMs: 0, now: (() => { let t = 0; return () => ++t; })() });
    for (const event of events) observer.handleHeaders(details(event));
    return { observer, storage, records: await observer.getForTab(4) };
  }

  it('records media and manifests, with MIME type, size and nothing else', async () => {
    const { records } = await observe([
      {
        type: 'media',
        statusCode: 206,
        responseHeaders: [
          { name: 'content-type', value: 'video/mp4' },
          { name: 'Content-Range', value: 'bytes 0-999/5000000' },
          { name: 'Content-Length', value: '1000' },
          { name: 'Set-Cookie', value: 'session=TOP-SECRET' },
          { name: 'Authorization', value: 'Bearer TOKEN' },
        ],
      },
      { url: 'https://cdn.example.com/hls/master.m3u8?sig=abc', type: 'xmlhttprequest', responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }] },
      { url: 'https://cdn.example.com/opaque/42', type: 'media', responseHeaders: [{ name: 'Content-Type', value: 'video/webm' }] },
    ]);
    expect(records).toHaveLength(3);
    expect(records[0]).toEqual({ url: 'https://cdn.example.com/v/clip.mp4', tabId: 4, frameId: 0, resourceType: 'media', statusCode: 206, mimeType: 'video/mp4', contentLength: 1000, totalBytes: 5000000, observedAt: 1 } satisfies ObservedRequest);
    // Headers are never kept: no cookies, no authorisation, in memory or in storage.
    expect(JSON.stringify(records)).not.toMatch(/TOP-SECRET|TOKEN|cookie|authorization/i);
  });

  it('does not retain unrelated browsing traffic', async () => {
    const { records } = await observe([
      { url: 'https://bank.example.com/account', type: 'main_frame', responseHeaders: [{ name: 'Content-Type', value: 'text/html' }] },
      { url: 'https://api.example.com/v1/me', type: 'xmlhttprequest', responseHeaders: [{ name: 'Content-Type', value: 'application/json' }] },
      { url: 'https://cdn.example.com/app.js', type: 'other', responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }] },
      { url: 'https://cdn.example.com/hls/seg1.ts', type: 'xmlhttprequest', responseHeaders: [{ name: 'Content-Type', value: 'video/mp2t' }] },
      { url: 'https://cdn.example.com/song.mp3', type: 'media', responseHeaders: [{ name: 'Content-Type', value: 'audio/mpeg' }] },
      { url: 'https://cdn.example.com/missing.mp4', statusCode: 404 },
      { url: 'https://cdn.example.com/upload.mp4', method: 'POST' },
      { url: 'https://cdn.example.com/bg.mp4', tabId: -1 },
    ]);
    expect(records).toEqual([]);
  });

  it('merges repeated range requests for the same file', async () => {
    const { records } = await observe([
      { statusCode: 206, responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }, { name: 'Content-Range', value: 'bytes 0-99/9000' }] },
      { url: 'https://cdn.example.com/v/clip.mp4?range=100-199', type: 'xmlhttprequest', statusCode: 200 },
    ]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ totalBytes: 9000, resourceType: 'media' });
  });

  it('forgets a tab on navigation, keeping what the new page loads', async () => {
    const { observer } = await observe([
      { url: 'https://cdn.example.com/old.mp4' },
      { url: 'https://videos.example.com/next', type: 'main_frame', responseHeaders: [{ name: 'Content-Type', value: 'text/html' }] },
      { url: 'https://cdn.example.com/new.mp4' },
    ]);
    expect((await observer.getForTab(4)).map((r) => r.url)).toEqual(['https://cdn.example.com/new.mp4']);
    await observer.clearTab(4);
    expect(await observer.getForTab(4)).toEqual([]);
  });

  it('is bounded per tab', async () => {
    const many = Array.from({ length: MAX_REQUESTS_PER_TAB + 50 }, (_, i) => ({ url: `https://cdn.example.com/v/${i}.mp4` }));
    const { records } = await observe(many);
    expect(records).toHaveLength(MAX_REQUESTS_PER_TAB);
    expect(records.at(-1)!.url).toBe(`https://cdn.example.com/v/${MAX_REQUESTS_PER_TAB + 49}.mp4`);
  });

  it('persists to session storage and restores after a service worker restart', async () => {
    const storage = new MemoryStorage();
    await observe([{ url: 'https://cdn.example.com/kept.mp4' }], storage);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(Object.keys(storage.data[OBSERVED_KEY] as object)).toEqual(['4']);
    const restarted = new RequestObserver({ storage });
    expect((await restarted.getForTab(4)).map((r) => r.url)).toEqual(['https://cdn.example.com/kept.mp4']);
  });

  it('registers one listener with a media-only resource filter', () => {
    const addListener = vi.fn();
    new RequestObserver({ storage: new MemoryStorage() }).start({ onHeadersReceived: { addListener } } as never);
    expect(addListener).toHaveBeenCalledTimes(1);
    const [, filter, extra] = addListener.mock.calls[0]!;
    expect(filter.urls).toEqual(['http://*/*', 'https://*/*']);
    expect(filter.types).not.toContain('image');
    expect(filter.types).not.toContain('script');
    expect(extra).toEqual(['responseHeaders']);
    // Tolerates a browser without the API.
    expect(() => new RequestObserver({ storage: new MemoryStorage() }).start(undefined)).not.toThrow();
  });
});
