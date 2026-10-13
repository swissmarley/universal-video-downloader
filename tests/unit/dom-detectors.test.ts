// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDomWatcher, isRelevantMutation } from '../../src/content/dom-observer';
import { FrameCoordinator } from '../../src/content/frame-coordinator';
import { hasNewEntries, scanFrame, scanSignature } from '../../src/content/video-scanner';
import { collectVideoElements, detectHtml5Videos } from '../../src/discovery/html5-detector';
import { detectFrames } from '../../src/discovery/iframe-detector';
import { detectPageMetadata, parseIsoDuration, readPageInfo } from '../../src/discovery/metadata-detector';
import { collectResourceTimings } from '../../src/discovery/network-detector';
import type { ContentEvent } from '../../src/shared/messages';
import type { FrameScanResult } from '../../src/shared/types';

const FRAME_URL = 'https://videos.example.com/watch/42';

function ctx() {
  return { document, frameUrl: FRAME_URL, now: 1000 };
}

interface FakeMedia {
  currentSrc?: string;
  readyState?: number;
  duration?: number;
  videoWidth?: number;
  videoHeight?: number;
  mediaKeys?: object | null;
}

/** Creates a <video> and gives it the playback state a real browser would report. */
function video(html: string, state: FakeMedia = {}): HTMLVideoElement {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html;
  const element = wrapper.querySelector('video') as HTMLVideoElement;
  const defaults: Required<FakeMedia> = { currentSrc: '', readyState: 0, duration: NaN, videoWidth: 0, videoHeight: 0, mediaKeys: null };
  for (const [key, value] of Object.entries({ ...defaults, ...state })) {
    Object.defineProperty(element, key, { configurable: true, get: () => value });
  }
  document.body.append(wrapper);
  return element;
}

beforeEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  document.title = 'Watch: Cooking basics';
  // happy-dom resolves relative URLs against the window location.
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(FRAME_URL);
});

describe('HTML5 video detection (requirement 1)', () => {
  it('reads src, currentSrc, dimensions, duration, poster and title', () => {
    video('<video src="/media/clip.mp4" poster="/img/poster.jpg" title="Knife skills"></video>', {
      currentSrc: 'https://videos.example.com/media/clip.mp4',
      readyState: 4,
      duration: 123.4,
      videoWidth: 1920,
      videoHeight: 1080,
    });
    const found = detectHtml5Videos(ctx());
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      url: 'https://videos.example.com/media/clip.mp4',
      strategy: 'html5',
      kind: 'file',
      playable: true,
      duration: 123.4,
      width: 1920,
      height: 1080,
      poster: 'https://videos.example.com/img/poster.jpg',
      title: 'Knife skills',
      frameUrl: FRAME_URL,
    });
  });

  it('reads <source> children, normalises relative URLs and keeps declared types', () => {
    video(
      `<video>
         <source src="../hd/clip.webm" type="video/webm">
         <source src="clip.mp4" type="video/mp4">
         <source src="">
         <source>
       </video>`,
      { currentSrc: 'https://videos.example.com/hd/clip.webm', readyState: 1, videoWidth: 640, videoHeight: 360 },
    );
    const found = detectHtml5Videos(ctx());
    expect(found.map((c) => [c.url, c.mimeType, c.playable])).toEqual([
      ['https://videos.example.com/hd/clip.webm', 'video/webm', true],
      ['https://videos.example.com/watch/clip.mp4', 'video/mp4', false],
    ]);
    // Dimensions describe what is loaded, not the alternative source.
    expect(found[0]!.width).toBe(640);
    expect(found[1]!.width).toBeUndefined();
  });

  it('ignores empty sources and unsafe schemes', () => {
    video('<video src=""></video>');
    video('<video src="javascript:alert(1)"></video>');
    video('<video src="data:video/mp4;base64,AAAA"></video>', { currentSrc: 'data:video/mp4;base64,AAAA' });
    video('<video></video>');
    expect(detectHtml5Videos(ctx())).toEqual([]);
  });

  it('finds several videos and does not assume the first one matters most (requirement 4)', () => {
    video('<video src="https://cdn.example.com/a.mp4"></video>', { currentSrc: 'https://cdn.example.com/a.mp4', readyState: 4 });
    video('<video src="https://cdn.example.com/b.mp4" aria-label="Second"></video>');
    video('<figure><video src="https://cdn.example.com/c.webm"></video><figcaption>  Third   clip </figcaption></figure>');
    const found = detectHtml5Videos(ctx());
    expect(found.map((c) => c.url)).toEqual(['https://cdn.example.com/a.mp4', 'https://cdn.example.com/b.mp4', 'https://cdn.example.com/c.webm']);
    expect(found.map((c) => c.elementKey)).toEqual(['v0', 'v1', 'v2']);
    expect(found.map((c) => c.title)).toEqual([undefined, 'Second', 'Third clip']);
  });

  it('recognises stream manifests given as sources', () => {
    video('<video><source src="https://cdn.example.com/live/master.m3u8" type="application/vnd.apple.mpegurl"></video>');
    video('<video src="https://cdn.example.com/vod/manifest.mpd"></video>');
    expect(detectHtml5Videos(ctx()).map((c) => c.kind)).toEqual(['hls', 'dash']);
  });

  it('reports a Media Source Extensions player as such, without inventing a file URL', () => {
    video('<video></video>', { currentSrc: 'blob:https://videos.example.com/9c7d', readyState: 4, duration: 300, videoWidth: 1280, videoHeight: 720 });
    const found = detectHtml5Videos(ctx());
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'mse', url: 'blob:https://videos.example.com/9c7d', playable: true, width: 1280 });
  });

  it('flags encrypted media and live streams', () => {
    video('<video></video>', { currentSrc: 'blob:https://videos.example.com/drm', readyState: 4, mediaKeys: {} });
    video('<video src="https://radio.example.com/live"></video>', { currentSrc: 'https://radio.example.com/live', readyState: 4, duration: Infinity });
    const [protectedOne, live] = detectHtml5Videos(ctx());
    expect(protectedOne!.isProtected).toBe(true);
    expect(live).toMatchObject({ isLive: true, kind: 'file' });
    expect(live!.duration).toBeUndefined();
  });

  it('treats an extensionless source as a file only when the browser is playing it', () => {
    video('<video src="/stream?id=1"></video>', { currentSrc: 'https://videos.example.com/stream?id=1', readyState: 2 });
    video('<video src="/stream?id=2"></video>');
    expect(detectHtml5Videos(ctx()).map((c) => c.kind)).toEqual(['file', 'unknown']);
  });

  it('looks inside open shadow roots', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<video src="https://cdn.example.com/in-shadow.mp4"></video>';
    video('<video src="https://cdn.example.com/light.mp4"></video>');
    expect(collectVideoElements(document)).toHaveLength(2);
    expect(detectHtml5Videos(ctx()).map((c) => c.url).sort()).toEqual(['https://cdn.example.com/in-shadow.mp4', 'https://cdn.example.com/light.mp4']);
  });
});

describe('page metadata detection', () => {
  it('reads Open Graph video tags that point at real media', () => {
    document.head.innerHTML = `
      <meta property="og:title" content="  Cooking   basics ">
      <meta property="og:image" content="/img/og.jpg">
      <meta property="og:video" content="https://cdn.example.com/og/clip.mp4">
      <meta property="og:video:type" content="video/mp4">
      <meta property="og:video:width" content="1280">
      <meta property="og:video:height" content="720">`;
    const found = detectPageMetadata(ctx());
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ url: 'https://cdn.example.com/og/clip.mp4', strategy: 'metadata', kind: 'file', playable: false, width: 1280, height: 720 });
    expect(readPageInfo(document, FRAME_URL)).toEqual({ title: 'Cooking basics', thumbnail: 'https://videos.example.com/img/og.jpg' });
  });

  it('skips og:video values that are embed pages rather than media', () => {
    document.head.innerHTML = `
      <meta property="og:video" content="https://www.video-host.example/embed/abc123">
      <meta property="og:video:type" content="text/html">`;
    expect(detectPageMetadata(ctx())).toEqual([]);
  });

  it('reads schema.org VideoObject data, including nested graphs', () => {
    const script = document.createElement('script');
    script.type = 'application/ld+json';
    script.textContent = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'WebPage', name: 'ignored' },
        { '@type': ['VideoObject'], name: 'How to chop onions', contentUrl: 'https://cdn.example.com/ld/onions.mp4', thumbnailUrl: ['https://cdn.example.com/t.jpg'], duration: 'PT2M5S' },
      ],
    });
    document.head.append(script);
    const broken = document.createElement('script');
    broken.type = 'application/ld+json';
    broken.textContent = '{ not json';
    document.head.append(broken);

    const found = detectPageMetadata(ctx());
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ url: 'https://cdn.example.com/ld/onions.mp4', title: 'How to chop onions', poster: 'https://cdn.example.com/t.jpg', duration: 125 });
  });

  it('finds links and preload hints to media, and nothing else', () => {
    document.head.innerHTML = '<link rel="preload" as="video" href="/media/intro.mp4">';
    document.body.innerHTML = `
      <a href="/files/talk.webm" download="Conference talk">Download</a>
      <a href="/files/report.pdf">Report</a>
      <a href="#top">Top</a>
      <a href="javascript:void(0)">Nothing</a>
      <a href="/files/playlist.m3u8">Stream</a>`;
    const found = detectPageMetadata(ctx());
    expect(found.map((c) => [c.url, c.kind])).toEqual([
      ['https://videos.example.com/media/intro.mp4', 'file'],
      ['https://videos.example.com/files/talk.webm', 'file'],
      ['https://videos.example.com/files/playlist.m3u8', 'hls'],
    ]);
    expect(found[1]!.title).toBe('Conference talk');
  });

  it('parses ISO 8601 durations', () => {
    expect(parseIsoDuration('PT1H2M3S')).toBe(3723);
    expect(parseIsoDuration('PT45S')).toBe(45);
    expect(parseIsoDuration('P1DT1H')).toBe(90000);
    expect(parseIsoDuration('ten minutes')).toBeUndefined();
    expect(parseIsoDuration(600)).toBeUndefined();
  });
});

describe('frame inventory (requirement 8)', () => {
  it('lists iframes and recognises player-like ones', () => {
    // The elements are never attached, so the test DOM does not try to load them.
    const iframe = (attributes: Record<string, string>) => {
      const element = document.createElement('iframe');
      for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
      return element;
    };
    const elements = [
      iframe({ src: 'https://player.video-host.example/embed/abc', width: '640', height: '360', allowfullscreen: '' }),
      iframe({ src: 'https://ads.example.net/slot', width: '300', height: '250' }),
      iframe({ src: 'https://tiny.example.net/video/pixel', width: '1', height: '1', allowfullscreen: '' }),
      iframe({ src: 'about:blank', width: '640', height: '360' }),
      iframe({ srcdoc: '<p>hi</p>', width: '640', height: '360' }),
      iframe({ src: '/relative/embed/player.html', width: '640', height: '360', allow: 'autoplay; encrypted-media' }),
      iframe({ src: 'https://player.video-host.example/embed/abc', width: '640', height: '360' }), // duplicate
    ];
    const doc = { baseURI: FRAME_URL, querySelectorAll: () => elements } as unknown as Document;
    const frames = detectFrames({ document: doc, frameUrl: FRAME_URL, now: 1 });
    expect(frames.map((f) => [f.url, f.looksLikePlayer])).toEqual([
      ['https://player.video-host.example/embed/abc', true],
      ['https://ads.example.net/slot', false],
      ['https://tiny.example.net/video/pixel', false],
      ['https://videos.example.com/relative/embed/player.html', true],
    ]);
    expect(frames[0]).toMatchObject({ width: 640, height: 360 });
  });
});

describe('resource timing', () => {
  const perf = (entries: object[]) => ({ getEntriesByType: () => entries }) as unknown as Performance;

  it('finds manifests and media-element requests among ordinary page resources', () => {
    const found = collectResourceTimings(
      perf([
        { name: 'https://videos.example.com/app.js', initiatorType: 'script' },
        { name: 'https://videos.example.com/src/player.ts', initiatorType: 'fetch' },
        { name: 'https://cdn.example.com/hls/master.m3u8?token=abc', initiatorType: 'fetch', responseStatus: 200 },
        { name: 'https://cdn.example.com/hls/seg1.ts', initiatorType: 'fetch', contentType: 'video/mp2t' },
        { name: 'https://cdn.example.com/v/clip.mp4', initiatorType: 'video', responseStatus: 206 },
        { name: 'https://cdn.example.com/opaque/9f8e', initiatorType: 'video', contentType: 'video/mp4', responseStatus: 200 },
        { name: 'https://cdn.example.com/gone.mp4', initiatorType: 'video', responseStatus: 404 },
      ]),
      FRAME_URL,
      1,
    );
    expect(found.map((c) => [c.url, c.kind])).toEqual([
      ['https://cdn.example.com/hls/master.m3u8?token=abc', 'hls'],
      ['https://cdn.example.com/v/clip.mp4', 'file'],
      ['https://cdn.example.com/opaque/9f8e', 'file'],
    ]);
  });

  it('copes with a missing or empty performance object', () => {
    expect(collectResourceTimings(undefined, FRAME_URL, 1)).toEqual([]);
    expect(collectResourceTimings(perf([]), FRAME_URL, 1)).toEqual([]);
  });
});

describe('whole-frame scan', () => {
  it('combines the strategies and reports frame identity', () => {
    video('<video src="https://cdn.example.com/a.mp4"></video>', { currentSrc: 'https://cdn.example.com/a.mp4', readyState: 4 });
    document.head.insertAdjacentHTML('beforeend', '<meta property="og:video" content="https://cdn.example.com/a.mp4"><meta property="og:video:type" content="video/mp4">');
    const result = scanFrame(document, window as unknown as Window);
    expect(result.frameUrl).toBe(FRAME_URL);
    expect(result.isTopFrame).toBe(true);
    expect(result.pageTitle).toBe('Watch: Cooking basics');
    // The same file reported by two strategies: both observations are passed on for merging.
    expect(result.candidates.filter((c) => c.url === 'https://cdn.example.com/a.mp4').map((c) => c.strategy).sort()).toEqual(['html5', 'metadata']);
    expect(result.frames).toEqual([]);
    expect(result.strategyErrors).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it('still returns results when a strategy throws', () => {
    video('<video src="https://cdn.example.com/a.mp4"></video>');
    const result = scanFrame(document, window as unknown as Window, [
      { name: 'html5', run: detectHtml5Videos },
      {
        name: 'metadata',
        run: () => {
          throw new Error('unexpected page structure');
        },
      },
    ]);
    expect(result.candidates).toHaveLength(1);
    expect(result.strategyErrors).toEqual([{ strategy: 'metadata', message: 'unexpected page structure' }]);
  });
});

describe('dynamic DOM changes (requirement 3)', () => {
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('notices a video inserted after load and debounces bursts of mutations', async () => {
    const onChange = vi.fn();
    const watcher = createDomWatcher(document, { onChange, debounceMs: 20 });
    // A burst of unrelated mutations does nothing.
    for (let i = 0; i < 30; i++) document.body.append(document.createElement('p'));
    await tick(60);
    expect(onChange).not.toHaveBeenCalled();

    // A player appears, nested in a wrapper, followed by more churn.
    const wrapper = document.createElement('div');
    wrapper.innerHTML = '<section><video src="https://cdn.example.com/late.mp4"></video></section>';
    document.body.append(wrapper);
    for (let i = 0; i < 30; i++) document.body.append(document.createElement('span'));
    await tick(60);
    expect(onChange).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it('notices src changes on an existing video and added <source> elements', async () => {
    const element = video('<video></video>');
    const onChange = vi.fn();
    const watcher = createDomWatcher(document, { onChange, debounceMs: 10 });
    element.setAttribute('src', 'https://cdn.example.com/swapped.mp4');
    await tick(40);
    expect(onChange).toHaveBeenCalledTimes(1);
    const source = document.createElement('source');
    source.setAttribute('src', 'https://cdn.example.com/alt.webm');
    element.append(source);
    await tick(40);
    expect(onChange).toHaveBeenCalledTimes(2);
    watcher.stop();
  });

  it('stops by itself after the notification limit and after its lifetime', async () => {
    const onChange = vi.fn();
    const limited = createDomWatcher(document, { onChange, debounceMs: 5, maxNotifications: 2 });
    for (let i = 0; i < 4; i++) {
      document.body.append(document.createElement('video'));
      await tick(25);
    }
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(limited.active).toBe(false);

    const shortLived = createDomWatcher(document, { onChange, debounceMs: 5, maxDurationMs: 30 });
    await tick(60);
    expect(shortLived.active).toBe(false);
  });

  it('does nothing after stop(), including for changes already pending', async () => {
    const onChange = vi.fn();
    const watcher = createDomWatcher(document, { onChange, debounceMs: 20 });
    document.body.append(document.createElement('video'));
    await tick(0);
    watcher.stop();
    document.body.append(document.createElement('video'));
    await tick(60);
    expect(onChange).not.toHaveBeenCalled();
    expect(watcher.active).toBe(false);
  });

  it('classifies mutation batches cheaply', () => {
    const record = (overrides: object) => ({ type: 'childList', target: document.body, addedNodes: [], ...overrides }) as unknown as MutationRecord;
    expect(isRelevantMutation([record({ addedNodes: [document.createElement('p'), document.createTextNode('x')] })])).toBe(false);
    expect(isRelevantMutation([record({ addedNodes: [document.createElement('iframe')] })])).toBe(true);
    expect(isRelevantMutation([record({ type: 'attributes', target: document.createElement('video') })])).toBe(true);
    expect(isRelevantMutation([record({ type: 'attributes', target: document.createElement('img') })])).toBe(false);
    // More records than it is willing to inspect: assume relevant rather than miss a player.
    expect(isRelevantMutation(Array.from({ length: 500 }, () => record({})))).toBe(true);
  });
});

describe('frame coordinator', () => {
  const result = (urls: string[]): FrameScanResult => ({
    frameUrl: FRAME_URL,
    isTopFrame: true,
    pageTitle: 't',
    candidates: urls.map((url) => ({ url, strategy: 'html5', kind: 'file', frameUrl: FRAME_URL, observedAt: 1 })),
    frames: [],
    strategyErrors: [],
    truncated: false,
  });

  function setup() {
    let found = ['https://cdn.example.com/a.mp4'];
    let url = FRAME_URL;
    let trigger: () => void = () => {};
    const sent: ContentEvent[] = [];
    const watcher = { stop: vi.fn(), active: true };
    const coordinator = new FrameCoordinator({
      scan: () => result(found),
      send: async (event) => {
        sent.push(event);
      },
      currentUrl: () => url,
      createWatcher: (onChange) => {
        trigger = onChange;
        return watcher;
      },
    });
    return { coordinator, sent, watcher, mutate: () => trigger(), setFound: (next: string[]) => (found = next), setUrl: (next: string) => (url = next) };
  }

  it('answers a scan and only reports later when something new appears', () => {
    const t = setup();
    const first = t.coordinator.handle({ type: 'SCAN_FRAME', scanId: 's1', watch: true }) as FrameScanResult;
    expect(first.candidates).toHaveLength(1);
    t.mutate(); // DOM changed, but nothing new
    expect(t.sent).toEqual([]);
    t.setFound(['https://cdn.example.com/a.mp4', 'https://cdn.example.com/late.mp4']);
    t.mutate();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ type: 'VIDEO_DISCOVERED', scanId: 's1' });
    t.mutate(); // same again: no duplicate report
    expect(t.sent).toHaveLength(1);
  });

  it('does not watch unless asked, and a rescan replaces the previous watcher', () => {
    const t = setup();
    t.coordinator.handle({ type: 'SCAN_FRAME', scanId: 's1', watch: false });
    expect(t.watcher.stop).not.toHaveBeenCalled();
    t.coordinator.handle({ type: 'SCAN_FRAME', scanId: 's2', watch: true });
    t.coordinator.handle({ type: 'SCAN_FRAME', scanId: 's3', watch: true });
    expect(t.watcher.stop).toHaveBeenCalledTimes(1);
    t.setFound(['https://cdn.example.com/new.mp4']);
    t.mutate();
    expect(t.sent[0]).toMatchObject({ scanId: 's3' });
  });

  it('reports a single-page-app route change instead of results for the old page', () => {
    const t = setup();
    t.coordinator.handle({ type: 'SCAN_FRAME', scanId: 's1', watch: true });
    t.setUrl('https://videos.example.com/watch/43');
    t.setFound(['https://cdn.example.com/other-page.mp4']);
    t.mutate();
    expect(t.sent).toEqual([{ type: 'PAGE_CHANGED', url: 'https://videos.example.com/watch/43' }]);
    expect(t.watcher.stop).toHaveBeenCalled();
  });

  it('ignores fragment-only URL changes and stops on request', () => {
    const t = setup();
    t.coordinator.handle({ type: 'SCAN_FRAME', scanId: 's1', watch: true });
    t.setUrl(`${FRAME_URL}#comments`);
    t.mutate();
    expect(t.sent).toEqual([]);
    expect(t.coordinator.handle({ type: 'STOP_WATCHING' })).toEqual({ stopped: true });
    expect(t.watcher.stop).toHaveBeenCalled();
  });

  it('compares scan signatures by content', () => {
    const a = scanSignature(result(['https://cdn.example.com/a.mp4']).candidates);
    const same = scanSignature(result(['https://cdn.example.com/a.mp4']).candidates);
    const more = scanSignature(result(['https://cdn.example.com/a.mp4', 'https://cdn.example.com/b.mp4']).candidates);
    expect(hasNewEntries(a, same)).toBe(false);
    expect(hasNewEntries(a, more)).toBe(true);
    expect(hasNewEntries(more, a)).toBe(false);
  });
});
