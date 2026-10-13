import { describe, expect, it, vi } from 'vitest';
import { parseMpd } from '../../src/media/dash-parser';
import { selectableRepresentations } from '../../src/media/dash-processor';
import { chooseDefaultFormat, compatibilityScore, formatsForDash, formatsForFile, formatsForHlsMaster } from '../../src/media/format-selector';
import { parseHlsPlaylist, type HlsMasterPlaylist } from '../../src/media/hls-parser';
import {
  detectedByLabel,
  displayAddress,
  fileLabel,
  formatBytes,
  formatDuration,
  isTaskActive,
  pageLabel,
  sourceLabel,
  taskNumbers,
  taskStage,
  truncateMiddle,
} from '../../src/popup/components/format';
import { countByStatus } from '../../src/popup/components/summary';
import { codeForHttpStatus, toUserError, userError, UvdError } from '../../src/shared/errors';
import { createLogger, sanitizeLogValue, setDebugLogging } from '../../src/shared/logger';
import {
  MAX_CANDIDATES_PER_FRAME,
  parseContentCommand,
  parseContentEvent,
  parseFrameScanResult,
  parseOffscreenCommand,
  parseOffscreenEvent,
  parseRawCandidate,
  parseUiRequest,
} from '../../src/shared/messages';
import { originPattern } from '../../src/shared/permissions';
import { DEFAULT_SETTINGS, loadSettings, sanitizeSettings, saveSettings } from '../../src/shared/settings';
import type { DiscoveredVideo, DownloadTask, FormatOption } from '../../src/shared/types';
import { MemoryStorage } from '../support/fake-chrome';

const FRAME = 'https://videos.example.com/watch';

describe('message validation: UI requests', () => {
  it('accepts well-formed requests', () => {
    expect(parseUiRequest({ type: 'SCAN_ACTIVE_TAB', requestId: 'abc123' })).toEqual({ type: 'SCAN_ACTIVE_TAB', requestId: 'abc123', tabId: undefined });
    expect(parseUiRequest({ type: 'START_DOWNLOAD', requestId: 'r1', tabId: 12, videoId: 'v0123abc', formatId: 'hls:2' })).toEqual({
      type: 'START_DOWNLOAD',
      requestId: 'r1',
      tabId: 12,
      videoId: 'v0123abc',
      formatId: 'hls:2',
    });
    expect(parseUiRequest({ type: 'CANCEL_DOWNLOAD', taskId: 'a1b2-c3' })).toEqual({ type: 'CANCEL_DOWNLOAD', taskId: 'a1b2-c3' });
    expect(parseUiRequest({ type: 'GET_SETTINGS', extra: 'ignored' })).toEqual({ type: 'GET_SETTINGS' });
  });

  it.each([
    [null],
    ['SCAN_ACTIVE_TAB'],
    [{}],
    [{ type: 'UNKNOWN' }],
    [{ type: 'SCAN_ACTIVE_TAB' }],
    [{ type: 'SCAN_ACTIVE_TAB', requestId: 'has spaces' }],
    [{ type: 'SCAN_ACTIVE_TAB', requestId: 'ok', tabId: -1 }],
    [{ type: 'SCAN_ACTIVE_TAB', requestId: 'ok', tabId: 1.5 }],
    [{ type: 'SCAN_ACTIVE_TAB', requestId: 'ok', tabId: '7' }],
    [{ type: 'START_DOWNLOAD', requestId: 'r', tabId: 1, videoId: '../../etc', formatId: 'direct' }],
    [{ type: 'START_DOWNLOAD', requestId: 'r', tabId: 1, videoId: 'v1' }],
    [{ type: 'START_DOWNLOAD', requestId: 'r', tabId: 1, videoId: 'v1', formatId: '<script>' }],
    [{ type: 'CANCEL_DOWNLOAD', taskId: 'x'.repeat(200) }],
    [{ type: 'CANCEL_DOWNLOAD', taskId: 42 }],
    [{ type: 'UPDATE_SETTINGS', patch: 'debugLogging' }],
    [{ type: 'UPDATE_SETTINGS', patch: ['debugLogging'] }],
  ])('rejects %j', (message) => {
    expect(parseUiRequest(message)).toBeNull();
  });
});

describe('message validation: content script payloads are treated as hostile', () => {
  const good = { url: 'https://cdn.example.com/a.mp4', strategy: 'html5', kind: 'file', frameUrl: FRAME, observedAt: 5 };

  it('keeps valid candidates and drops unknown fields', () => {
    expect(parseRawCandidate({ ...good, title: 'Clip', width: 1920, height: 1080, duration: 12.5, playable: true, evil: '<img onerror=alert(1)>', __proto__: { polluted: true } })).toEqual({
      ...good,
      title: 'Clip',
      width: 1920,
      height: 1080,
      duration: 12.5,
      playable: true,
    });
  });

  it.each([
    ['javascript: URL', { ...good, url: 'javascript:alert(1)' }],
    ['data: URL', { ...good, url: 'data:text/html,<script>alert(1)</script>' }],
    ['file: URL', { ...good, url: 'file:///etc/passwd' }],
    ['chrome-extension: URL', { ...good, url: 'chrome-extension://abc/page.html' }],
    ['blob: URL claimed as a file', { ...good, url: 'blob:https://example.com/1' }],
    ['credentials in URL', { ...good, url: 'https://u:p@example.com/a.mp4' }],
    ['unknown strategy', { ...good, strategy: 'telepathy' }],
    ['unknown kind', { ...good, kind: 'executable' }],
    ['bad frame URL', { ...good, frameUrl: 'about:blank' }],
    ['non-object', 'https://cdn.example.com/a.mp4'],
    ['oversized URL', { ...good, url: `https://cdn.example.com/${'a'.repeat(9000)}` }],
  ])('rejects a candidate with %s', (_name, candidate) => {
    expect(parseRawCandidate(candidate)).toBeNull();
  });

  it('accepts a blob: URL only as an MSE identity', () => {
    expect(parseRawCandidate({ ...good, kind: 'mse', url: 'blob:https://videos.example.com/9c7d' })).toMatchObject({ kind: 'mse' });
    expect(parseRawCandidate({ ...good, kind: 'mse', url: 'https://cdn.example.com/a.mp4' })).toBeNull();
  });

  it('clamps and discards out-of-range values instead of trusting them', () => {
    const parsed = parseRawCandidate({
      ...good,
      title: 'x'.repeat(5000),
      mimeType: 'v'.repeat(500),
      width: -5,
      height: 1e9,
      duration: Infinity,
      poster: 'javascript:alert(1)',
      statusCode: 99999,
      totalBytes: -1,
      playable: 'yes',
      isProtected: 1,
    })!;
    expect(parsed.title).toHaveLength(300);
    expect(parsed.mimeType).toHaveLength(120);
    expect(parsed).not.toHaveProperty('width');
    expect(parsed).not.toHaveProperty('height');
    expect(parsed).not.toHaveProperty('duration');
    expect(parsed).not.toHaveProperty('poster');
    expect(parsed).not.toHaveProperty('statusCode');
    expect(parsed).not.toHaveProperty('totalBytes');
    expect(parsed).not.toHaveProperty('playable');
    expect(parsed).not.toHaveProperty('isProtected');
  });

  it('bounds how much a single frame can report', () => {
    const flood = Array.from({ length: 5000 }, (_, i) => ({ ...good, url: `https://cdn.example.com/${i}.mp4` }));
    const frames = Array.from({ length: 500 }, (_, i) => ({ url: `https://f${i}.example.com/embed`, width: 640, height: 360, looksLikePlayer: true }));
    const result = parseFrameScanResult({ frameUrl: FRAME, isTopFrame: true, pageTitle: 't'.repeat(1000), candidates: flood, frames, strategyErrors: [], truncated: false })!;
    expect(result.candidates).toHaveLength(MAX_CANDIDATES_PER_FRAME);
    expect(result.frames).toHaveLength(50);
    expect(result.truncated).toBe(true);
    expect(result.pageTitle).toHaveLength(300);
  });

  it('drops invalid entries but keeps the valid ones around them', () => {
    const result = parseFrameScanResult({
      frameUrl: FRAME,
      candidates: [good, null, 7, { ...good, url: 'javascript:void(0)' }, { ...good, url: 'https://cdn.example.com/b.mp4' }],
      frames: [{ url: 'javascript:alert(1)' }, { url: 'https://player.example.com/embed', width: 'wide', looksLikePlayer: 'true' }],
      strategyErrors: [{ strategy: 'metadata', message: 'm'.repeat(999) }, { strategy: 'bogus', message: 'x' }, 'nope'],
    })!;
    expect(result.candidates.map((c) => c.url)).toEqual(['https://cdn.example.com/a.mp4', 'https://cdn.example.com/b.mp4']);
    expect(result.frames).toEqual([{ url: 'https://player.example.com/embed', width: 0, height: 0, looksLikePlayer: false }]);
    expect(result.strategyErrors).toHaveLength(1);
    expect(result.strategyErrors[0]!.message).toHaveLength(200);
    expect(result.isTopFrame).toBe(false);
  });

  it('rejects scan results without a usable frame URL', () => {
    expect(parseFrameScanResult({ frameUrl: 'about:srcdoc', candidates: [good] })).toBeNull();
    expect(parseFrameScanResult(null)).toBeNull();
    expect(parseFrameScanResult({ error: 'scan failed' })).toBeNull();
  });

  it('only understands the two events a content script may send', () => {
    expect(parseContentEvent({ type: 'PAGE_CHANGED', url: 'https://videos.example.com/watch/2' })).toEqual({ type: 'PAGE_CHANGED', url: 'https://videos.example.com/watch/2', unloading: false });
    expect(parseContentEvent({ type: 'PAGE_CHANGED', url: 'https://videos.example.com/watch/2', unloading: true })).toMatchObject({ unloading: true });
    expect(parseContentEvent({ type: 'VIDEO_DISCOVERED', scanId: 's1', result: { frameUrl: FRAME, candidates: [good] } })).toMatchObject({ type: 'VIDEO_DISCOVERED', scanId: 's1' });
    // A compromised page process cannot start downloads, change settings or fake job results.
    expect(parseContentEvent({ type: 'START_DOWNLOAD', requestId: 'r', tabId: 1, videoId: 'v', formatId: 'direct' })).toBeNull();
    expect(parseContentEvent({ type: 'UPDATE_SETTINGS', patch: { debugLogging: true } })).toBeNull();
    expect(parseContentEvent({ type: 'JOB_READY', jobId: 'j', blobUrl: 'blob:x', sizeBytes: 1 })).toBeNull();
    expect(parseContentEvent({ type: 'PAGE_CHANGED', url: 'javascript:alert(1)' })).toBeNull();
    expect(parseContentEvent({ type: 'VIDEO_DISCOVERED', scanId: 's1' })).toBeNull();
  });

  it('validates commands sent to a content script', () => {
    expect(parseContentCommand({ type: 'SCAN_FRAME', scanId: 's1', watch: true })).toEqual({ type: 'SCAN_FRAME', scanId: 's1', watch: true });
    expect(parseContentCommand({ type: 'SCAN_FRAME', scanId: 's1' })).toMatchObject({ watch: false });
    expect(parseContentCommand({ type: 'STOP_WATCHING' })).toEqual({ type: 'STOP_WATCHING' });
    expect(parseContentCommand({ type: 'SCAN_FRAME' })).toBeNull();
    expect(parseContentCommand({ type: 'EVAL', code: 'alert(1)' })).toBeNull();
  });
});

describe('message validation: offscreen document', () => {
  const job = { kind: 'hls', jobId: 'j1', manifestUrl: 'https://cdn.example.com/master.m3u8', pageUrl: FRAME, variantIndex: 2, credentials: 'include', preferredQuality: '720' };

  it('accepts complete jobs and defaults anything unsafe', () => {
    expect(parseOffscreenCommand({ target: 'offscreen', type: 'OFFSCREEN_START', job })).toEqual({ target: 'offscreen', type: 'OFFSCREEN_START', job });
    const lenient = parseOffscreenCommand({ target: 'offscreen', type: 'OFFSCREEN_START', job: { ...job, credentials: 'same-origin', preferredQuality: '8K' } });
    expect(lenient).toMatchObject({ job: { credentials: 'omit', preferredQuality: 'highest' } });
    expect(parseOffscreenCommand({ target: 'offscreen', type: 'OFFSCREEN_START', job: { kind: 'convert', jobId: 'j2', sourceUrl: 'https://cdn.example.com/a.webm', pageUrl: FRAME } })).toMatchObject({
      job: { kind: 'convert', reencode: false },
    });
    expect(parseOffscreenCommand({ target: 'offscreen', type: 'OFFSCREEN_STATUS' })).toEqual({ target: 'offscreen', type: 'OFFSCREEN_STATUS' });
  });

  it('rejects jobs with unsafe addresses or missing parts', () => {
    const start = (j: object) => parseOffscreenCommand({ target: 'offscreen', type: 'OFFSCREEN_START', job: j });
    expect(start({ ...job, manifestUrl: 'file:///etc/passwd' })).toBeNull();
    expect(start({ ...job, manifestUrl: 'javascript:alert(1)' })).toBeNull();
    expect(start({ ...job, pageUrl: 'chrome://settings' })).toBeNull();
    expect(start({ ...job, variantIndex: -7 })).toBeNull();
    expect(start({ ...job, kind: 'shell' })).toBeNull();
    expect(start({ ...job, jobId: '' })).toBeNull();
    // Not addressed to the offscreen document: ignored, so UI requests never trigger jobs.
    expect(parseOffscreenCommand({ type: 'OFFSCREEN_START', job })).toBeNull();
    expect(parseOffscreenCommand({ target: 'offscreen', type: 'SCAN_ACTIVE_TAB', requestId: 'r' })).toBeNull();
  });

  it('validates results coming back', () => {
    expect(parseOffscreenEvent({ type: 'JOB_PROGRESS', jobId: 'j1', progress: { fraction: 0.5, stage: 'Working', bytesReceived: 10, junk: true } })).toEqual({
      type: 'JOB_PROGRESS',
      jobId: 'j1',
      progress: { fraction: 0.5, stage: 'Working', bytesReceived: 10 },
    });
    expect(parseOffscreenEvent({ type: 'JOB_PROGRESS', jobId: 'j1', progress: { fraction: 7 } })).toEqual({ type: 'JOB_PROGRESS', jobId: 'j1', progress: {} });
    expect(parseOffscreenEvent({ type: 'JOB_READY', jobId: 'j1', blobUrl: 'blob:chrome-extension://abc/1', sizeBytes: 5, outcome: 'ok', warnings: ['w', 3], extension: 'mp4' })).toMatchObject({
      warnings: ['w'],
      extension: 'mp4',
    });
    // Only blob: URLs may be handed to the download manager as results.
    expect(parseOffscreenEvent({ type: 'JOB_READY', jobId: 'j1', blobUrl: 'https://evil.example.com/malware.exe', sizeBytes: 5 })).toBeNull();
    expect(parseOffscreenEvent({ type: 'JOB_READY', jobId: 'j1', blobUrl: 'file:///etc/passwd', sizeBytes: 5 })).toBeNull();
    expect(parseOffscreenEvent({ type: 'JOB_FAILED', jobId: 'j1', error: 'boom' })).toMatchObject({ error: { code: 'INTERNAL' } });
    expect(parseOffscreenEvent({ type: 'JOB_FAILED', error: { code: 'X', message: 'y' } })).toBeNull();
  });
});

describe('logging never exposes secrets', () => {
  const SIGNED = 'https://cdn.example.com/v/seg-12.ts?Policy=eyJTdGF0ZW1lbnQi&Signature=abcDEF123&Key-Pair-Id=K2ABC#frag';

  it('redacts URLs in strings, errors, URL objects and nested data', () => {
    const cleaned = JSON.stringify(
      sanitizeLogValue({
        message: `fetch failed for ${SIGNED}`,
        error: new Error(`HTTP 403 at ${SIGNED}`),
        url: new URL(SIGNED),
        nested: { list: [SIGNED, { deep: SIGNED }] },
        headers: { Cookie: 'session=abc', Authorization: 'Bearer xyz', 'content-type': 'video/mp4' },
        token: 'raw-token-value',
      }),
    );
    for (const secret of ['Signature', 'abcDEF123', 'Policy', 'Key-Pair-Id', 'session=abc', 'Bearer xyz', 'raw-token-value', '#frag']) {
      expect(cleaned, secret).not.toContain(secret);
    }
    expect(cleaned).toContain('https://cdn.example.com/v/seg-12.ts?…');
    expect(cleaned).toContain('video/mp4');
  });

  it('applies redaction to every level, and keeps debug output off unless enabled', () => {
    const calls: Record<string, unknown[][]> = { debug: [], info: [], warn: [], error: [] };
    for (const level of Object.keys(calls)) {
      vi.spyOn(console, level as 'debug').mockImplementation((...args: unknown[]) => void calls[level]!.push(args));
    }
    const log = createLogger('test');

    setDebugLogging(false);
    log.debug('quiet', SIGNED);
    log.info('quiet', SIGNED);
    log.warn('warned', SIGNED);
    log.error('failed', new Error(SIGNED));
    expect(calls.debug).toEqual([]);
    expect(calls.info).toEqual([]);
    expect(calls.warn).toHaveLength(1);
    expect(calls.error).toHaveLength(1);

    setDebugLogging(true);
    log.debug('loud', SIGNED);
    expect(calls.debug).toHaveLength(1);
    setDebugLogging(false);

    const everything = JSON.stringify(calls);
    expect(everything).not.toContain('Signature');
    expect(everything).not.toContain('abcDEF123');
    expect(everything).toContain('[UVD:test]');
  });

  it('tolerates cyclic and deep structures', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    expect(() => sanitizeLogValue(cyclic)).not.toThrow();
  });
});

describe('errors', () => {
  it('redacts URLs in details whatever their origin', () => {
    const error = new UvdError('NETWORK', { detail: 'TypeError: failed https://cdn.example.com/a.ts?token=SECRET' });
    expect(error.detail).toBe('TypeError: failed https://cdn.example.com/a.ts?…');
    expect(toUserError(new Error('boom at https://cdn.example.com/x?sig=SECRET')).detail).not.toContain('SECRET');
    expect(userError('HTTP_STATUS', { detail: 'https://a.example.com/b?c=SECRET' }).detail).not.toContain('SECRET');
  });

  it('gives every code a message, and actionable ones a suggestion', () => {
    for (const code of ['FORBIDDEN', 'EXPIRED', 'CROSS_ORIGIN', 'PROTECTED', 'LIVE', 'MISSING_SEGMENTS', 'UNSUPPORTED_CODEC', 'NO_ACCESS', 'INTERRUPTED'] as const) {
      const error = userError(code);
      expect(error.message.length, code).toBeGreaterThan(10);
      expect(error.suggestion, code).toBeTruthy();
    }
  });

  it('converts anything thrown into a serialisable error', () => {
    expect(toUserError(new UvdError('LIVE'))).toMatchObject({ code: 'LIVE' });
    expect(toUserError({ code: 'CUSTOM', message: 'already a user error' })).toEqual({ code: 'CUSTOM', message: 'already a user error' });
    expect(toUserError(new DOMException('stop', 'AbortError'))).toMatchObject({ code: 'CANCELLED' });
    expect(toUserError(new DOMException('full', 'QuotaExceededError'))).toMatchObject({ code: 'DISK' });
    expect(toUserError('just a string')).toMatchObject({ code: 'INTERNAL', detail: 'just a string' });
    expect(toUserError(undefined, 'CONVERSION_FAILED')).toMatchObject({ code: 'CONVERSION_FAILED' });
    expect(() => structuredClone(toUserError(new UvdError('NETWORK', { cause: new Error('x') })))).not.toThrow();
  });

  it('maps HTTP statuses', () => {
    expect([401, 403, 404, 410, 408, 504, 500, 429].map(codeForHttpStatus)).toEqual(['FORBIDDEN', 'FORBIDDEN', 'NOT_FOUND', 'EXPIRED', 'TIMEOUT', 'TIMEOUT', 'HTTP_STATUS', 'HTTP_STATUS']);
  });
});

describe('settings', () => {
  it('fills in defaults and discards anything invalid', () => {
    expect(sanitizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings('nonsense')).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({ preferredQuality: '4K', askWhereToSave: 'yes', debugLogging: 1, unknown: true, __proto__: { polluted: 1 } })).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({ preferredQuality: '720', askWhereToSave: true })).toEqual({ ...DEFAULT_SETTINGS, preferredQuality: '720', askWhereToSave: true });
  });

  it('saves partial changes on top of what is stored', async () => {
    const storage = new MemoryStorage();
    expect(await loadSettings(storage)).toEqual(DEFAULT_SETTINGS);
    await saveSettings(storage, { preferredQuality: '480' });
    const next = await saveSettings(storage, { preferCompatibleCodecs: true, preferredQuality: 'bogus' });
    expect(next).toEqual({ ...DEFAULT_SETTINGS, preferredQuality: '480', preferCompatibleCodecs: true });
    expect(await loadSettings(storage)).toEqual(next);
  });

  it('falls back to defaults when storage fails', async () => {
    const broken = { get: async () => Promise.reject(new Error('quota')), set: async () => {}, remove: async () => {} };
    expect(await loadSettings(broken)).toEqual(DEFAULT_SETTINGS);
  });

  it('builds origin patterns for permission checks', () => {
    expect(originPattern('https://cdn.example.com:8443/v/a.mp4?x=1')).toBe('https://cdn.example.com/*');
    expect(originPattern('file:///etc/passwd')).toBeNull();
    expect(originPattern('garbage')).toBeNull();
  });
});

describe('format selection', () => {
  const ladder: FormatOption[] = [2160, 1080, 720, 480, 240].map((height) => ({ id: `hls:${height}`, kind: 'stream', label: `${height}p`, extension: 'mp4', height }));

  it('picks the tallest option within the preferred height', () => {
    expect(chooseDefaultFormat(ladder, 'highest')).toBe('hls:2160');
    expect(chooseDefaultFormat(ladder, '1080')).toBe('hls:1080');
    expect(chooseDefaultFormat(ladder, '720')).toBe('hls:720');
    expect(chooseDefaultFormat(ladder, '480')).toBe('hls:480');
    expect(chooseDefaultFormat(ladder, 'lowest')).toBe('hls:240');
  });

  it('falls back sensibly when nothing fits or heights are unknown', () => {
    const tall = ladder.slice(0, 2);
    expect(chooseDefaultFormat(tall, '480')).toBe('hls:1080'); // nothing at or below: smallest available
    const between: FormatOption[] = [900, 540].map((height) => ({ id: `f${height}`, kind: 'stream', label: '', extension: 'mp4', height }));
    expect(chooseDefaultFormat(between, '720')).toBe('f540');
    expect(chooseDefaultFormat([{ id: 'only', kind: 'direct', label: '', extension: 'mp4' }], '720')).toBe('only');
    expect(chooseDefaultFormat([], 'highest')).toBeUndefined();
  });

  it('offers one option per resolution, preferring the most widely playable codecs', () => {
    // Shaped like real-world masters: each resolution in H.264 and HEVC, with AAC and Dolby audio.
    const master = parseHlsPlaylist(
      `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=8200000,RESOLUTION=1920x1080,CODECS="hvc1.2.4.L123.B0,ec-3"
hevc-1080-ec3.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS="avc1.640028,ac-3"
avc-1080-ac3.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
avc-1080-aac-low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=7800000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
avc-1080-aac.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2100000,RESOLUTION=1280x720,CODECS="hvc1.2.4.L93.B0,mp4a.40.2"
hevc-720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360
unknown-360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=640x360
unknown-360-low.m3u8
`,
      'https://cdn.example.com/master.m3u8',
    ) as HlsMasterPlaylist;
    const formats = formatsForHlsMaster(master);
    expect(formats.map((f) => [f.height, master.variants[f.hlsVariantIndex!]!.url.split('/').pop()])).toEqual([
      [1080, 'avc-1080-aac.m3u8'], // H.264 + AAC wins over HEVC and Dolby, then the higher bitrate
      [720, 'hevc-720.m3u8'], // the only choice at this size is still offered
      [360, 'unknown-360.m3u8'],
    ]);
    expect(compatibilityScore('avc1.640028,mp4a.40.2')).toBeGreaterThan(compatibilityScore('hvc1.2.4.L123.B0,mp4a.40.2'));
    expect(compatibilityScore('avc1.640028,mp4a.40.2')).toBeGreaterThan(compatibilityScore('avc1.640028,ec-3'));
  });

  it('does the same for DASH, and pairs video with the most compatible audio', () => {
    const mpd = parseMpd(
      `<MPD type="static" mediaPresentationDuration="PT10S"><Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="hevc-1080" bandwidth="4000000" width="1920" height="1080" codecs="hev1.1.6.L120.90"><BaseURL>a.mp4</BaseURL></Representation>
          <Representation id="avc-1080-low" bandwidth="3000000" width="1920" height="1080" codecs="avc1.640028"><BaseURL>b.mp4</BaseURL></Representation>
          <Representation id="avc-1080" bandwidth="5000000" width="1920" height="1080" codecs="avc1.640028"><BaseURL>c.mp4</BaseURL></Representation>
          <Representation id="avc-360" bandwidth="800000" width="640" height="360" codecs="avc1.4d401e"><BaseURL>d.mp4</BaseURL></Representation>
        </AdaptationSet>
        <AdaptationSet mimeType="audio/mp4">
          <Representation id="eac3" bandwidth="384000" codecs="ec-3"><BaseURL>e.mp4</BaseURL></Representation>
          <Representation id="aac-low" bandwidth="64000" codecs="mp4a.40.2"><BaseURL>f.mp4</BaseURL></Representation>
          <Representation id="aac" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>g.mp4</BaseURL></Representation>
        </AdaptationSet>
      </Period></MPD>`,
      'https://cdn.example.com/manifest.mpd',
    );
    const { video, audio } = selectableRepresentations(mpd);
    const formats = formatsForDash(video, audio);
    expect(formats.map((f) => [f.height, f.dashVideoId, f.dashAudioId])).toEqual([
      [1080, 'avc-1080', 'aac'],
      [360, 'avc-360', 'aac'],
    ]);
  });

  it('offers two ways to MP4 for convertible files, and the original', () => {
    const formats = formatsForFile('webm', { height: 720, verified: true });
    expect(formats.map((f) => [f.id, f.kind, f.extension, f.reencode === true])).toEqual([
      ['convert', 'convert', 'mp4', false],
      ['convert-h264', 'convert', 'mp4', true],
      ['original', 'original', 'webm', false],
    ]);
    // Lossless repackaging is the default…
    expect(chooseDefaultFormat(formats, 'highest')).toBe('convert');
    // …unless the user prefers maximum compatibility.
    const compatibleFirst = formatsForFile('webm', { height: 720, verified: true }, true);
    expect(compatibleFirst.map((f) => f.id)).toEqual(['convert-h264', 'convert', 'original']);
    expect(chooseDefaultFormat(compatibleFirst, 'highest')).toBe('convert-h264');
    // The labels say what each one does.
    expect(formats.map((f) => f.label)).toEqual(['MP4, 720p, original codecs', 'MP4, 720p, H.264 + AAC', 'Original WEBM, 720p']);
  });

  it('never calls an unidentified file MP4', () => {
    const [only] = formatsForFile('unknown', { verified: false });
    expect(only).toMatchObject({ kind: 'original', extension: '', unverified: true });
    expect(formatsForFile('mp4', { verified: false })[0]).toMatchObject({ kind: 'direct', unverified: true });
    expect(formatsForFile('mp4', { verified: true, height: 1080 })[0]).toMatchObject({ label: 'MP4, 1080p', unverified: false });
  });
});

describe('popup text formatting', () => {
  const video = (overrides: Partial<DiscoveredVideo>): DiscoveredVideo => ({
    id: 'v',
    title: 't',
    pageUrl: FRAME,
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
  const task = (overrides: Partial<DownloadTask>): DownloadTask => ({
    id: 't1',
    videoId: 'v',
    title: 't',
    filename: 'a.mp4',
    formatId: 'direct',
    formatLabel: 'MP4',
    kind: 'direct',
    state: 'running',
    progress: {},
    warnings: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });

  it('formats durations and sizes', () => {
    expect([4, 59.6, 61, 3599, 3600, 37230].map(formatDuration)).toEqual(['0:04', '1:00', '1:01', '59:59', '1:00:00', '10:20:30']);
    expect([undefined, 0, -3, NaN, Infinity].map(formatDuration)).toEqual(['', '', '', '', '']);
    expect([512, 2048, 5 * 1024 ** 2, 3.25 * 1024 ** 3].map(formatBytes)).toEqual(['512 B', '2 KB', '5.0 MB', '3.25 GB']);
    expect(formatBytes(undefined)).toBe('');
  });

  it('never shows a query string, and keeps long addresses short', () => {
    const address = displayAddress(`https://cdn.example.com/${'segment/'.repeat(30)}clip.mp4?token=SECRET&sig=abc`);
    expect(address).not.toContain('SECRET');
    expect(address.length).toBeLessThanOrEqual(90);
    expect(address).toContain('…');
    expect(pageLabel('https://videos.example.com/watch?v=abc&list=SECRET')).toBe('videos.example.com/watch');
    expect(pageLabel('https://videos.example.com/')).toBe('videos.example.com');
    expect(pageLabel(undefined)).toBe('');
    expect(fileLabel('https://cdn.example.com/a/master.m3u8?token=SECRET')).toBe('master.m3u8');
    expect(fileLabel('https://cdn.example.com/opaque/9f8e7d')).toBe('');
    expect(truncateMiddle('abcdefghijklmnopqrstuvwxyz', 11)).toBe('abcde…vwxyz');
  });

  it('labels sources and detection strategies in plain words', () => {
    expect(sourceLabel(video({ sourceType: 'hls' }))).toBe('HLS stream');
    expect(sourceLabel(video({ sourceType: 'dash' }))).toBe('DASH stream');
    expect(sourceLabel(video({ sourceType: 'mse' }))).toBe('Streaming player');
    expect(sourceLabel(video({ sourceType: 'frame' }))).toBe('Embedded player');
    expect(sourceLabel(video({ container: 'webm' }))).toBe('WEBM file');
    expect(sourceLabel(video({ container: 'unknown' }))).toBe('Media file');
    expect(detectedByLabel(['html5', 'network'])).toBe('video element, network observation');
  });

  it('describes task progress', () => {
    expect(taskStage(task({ state: 'queued' }))).toBe('Waiting to start');
    expect(taskStage(task({ state: 'running', progress: { stage: 'Fetching and assembling segments' } }))).toBe('Fetching and assembling segments');
    expect(taskStage(task({ state: 'saving' }))).toBe('Saving file');
    expect(taskStage(task({ state: 'interrupted' }))).toBe('Interrupted');
    expect(taskNumbers(task({ progress: { fraction: 0.256, bytesReceived: 1024 ** 2, totalBytes: 4 * 1024 ** 2 } }))).toBe('26%  1.0 MB of 4.0 MB');
    expect(taskNumbers(task({ kind: 'stream', progress: { fraction: 0.5, bytesReceived: 3 * 1024 ** 2 } }))).toBe('50%  3.0 MB');
    expect(taskNumbers(task({ state: 'completed', progress: { fraction: 1 } }))).toBe('');
    expect([task({ state: 'queued' }), task({ state: 'saving' }), task({ state: 'failed' }), undefined].map(isTaskActive)).toEqual([true, true, false, false]);
  });

  it('counts sources by status for the summary bar', () => {
    const counts = countByStatus([video({}), video({}), video({ downloadability: 'unsupported' }), video({ downloadability: 'requires-assembly' })]);
    expect(Object.fromEntries(counts)).toEqual({ direct: 2, unsupported: 1, 'requires-assembly': 1 });
  });
});
