import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assessHlsMaster, assessHlsMedia } from '../../src/discovery/hls-detector';
import { defaultAudioRendition, isDrmKey, looksLikeHls, parseAttributeList, parseHlsPlaylist, videoVariants, type HlsMasterPlaylist, type HlsMediaPlaylist } from '../../src/media/hls-parser';
import { assertDownloadableMedia, mediaPlaylistToTrack, selectVariant } from '../../src/media/hls-processor';
import { serializeTrackPlaylist } from '../../src/media/stream-plan';
import { FIXTURES_DIR } from '../support/fixture-server';

const fixture = (path: string) => readFileSync(join(FIXTURES_DIR, path), 'utf8');
const BASE = 'https://cdn.example.com/video/42/master.m3u8';

const master = (text: string, base = BASE) => {
  const parsed = parseHlsPlaylist(text, base);
  if (parsed.kind !== 'master') throw new Error('expected a master playlist');
  return parsed;
};
const media = (text: string, base = BASE) => {
  const parsed = parseHlsPlaylist(text, base);
  if (parsed.kind !== 'media') throw new Error('expected a media playlist');
  return parsed;
};

const MULTI_AUDIO_MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/en/index.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Italiano",LANGUAGE="it",DEFAULT=NO,AUTOSELECT=YES,URI="audio/it/index.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
360p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=29.970,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"
https://other-cdn.example.net/720p/index.m3u8?token=abc
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2",AUDIO="aud"
audio/en/index.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=200000,RESOLUTION=640x360,URI="iframes/index.m3u8"
`;

describe('attribute lists', () => {
  it('handles quoted values containing commas', () => {
    const attrs = parseAttributeList('BANDWIDTH=1280000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720,NAME="a, b"');
    expect(attrs.get('BANDWIDTH')).toBe('1280000');
    expect(attrs.get('CODECS')).toBe('avc1.4d401f,mp4a.40.2');
    expect(attrs.get('RESOLUTION')).toBe('1280x720');
    expect(attrs.get('NAME')).toBe('a, b');
  });

  it('tolerates empty and odd input', () => {
    expect(parseAttributeList('').size).toBe(0);
    expect(parseAttributeList('KEY=').get('KEY')).toBe('');
  });
});

describe('master playlists', () => {
  it('distinguishes variants, audio renditions, subtitles and I-frame streams', () => {
    const parsed = master(MULTI_AUDIO_MASTER);
    expect(parsed.variants).toHaveLength(4);
    expect(parsed.iframeVariantCount).toBe(1);
    expect(parsed.renditions.filter((r) => r.type === 'AUDIO')).toHaveLength(2);
    expect(parsed.renditions.filter((r) => r.type === 'SUBTITLES')).toHaveLength(1);

    const hd = parsed.variants[1]!;
    expect(hd).toMatchObject({ bandwidth: 5000000, averageBandwidth: 4500000, width: 1920, height: 1080, audioGroup: 'aud', subtitlesGroup: 'subs' });
    expect(hd.frameRate).toBeCloseTo(29.97);
    expect(hd.url).toBe('https://cdn.example.com/video/42/1080p/index.m3u8');
    expect(parsed.variants[2]!.url).toBe('https://other-cdn.example.net/720p/index.m3u8?token=abc');
  });

  it('orders video variants best first and leaves audio-only variants out', () => {
    const ordered = videoVariants(master(MULTI_AUDIO_MASTER));
    expect(ordered.map((v) => v.variant.height)).toEqual([1080, 720, 360]);
    expect(ordered.map((v) => v.index)).toEqual([1, 2, 0]);
  });

  it('picks the default audio rendition of the variant group', () => {
    const parsed = master(MULTI_AUDIO_MASTER);
    const audio = defaultAudioRendition(parsed, parsed.variants[1]!);
    expect(audio?.name).toBe('English');
    expect(audio?.url).toBe('https://cdn.example.com/video/42/audio/en/index.m3u8');
  });

  it('treats a rendition without a URI as muxed audio', () => {
    const parsed = master(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Main",DEFAULT=YES
#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"
v.m3u8`);
    expect(defaultAudioRendition(parsed, parsed.variants[0]!)).toBeUndefined();
  });

  it('selects a variant by index or by quality preference', () => {
    const parsed = master(MULTI_AUDIO_MASTER);
    expect(selectVariant(parsed, 0, 'highest').variant.height).toBe(360);
    expect(selectVariant(parsed, -1, 'highest').variant.height).toBe(1080);
    expect(selectVariant(parsed, -1, '720').variant.height).toBe(720);
    expect(selectVariant(parsed, -1, '480').variant.height).toBe(360);
    expect(selectVariant(parsed, -1, 'lowest').variant.height).toBe(360);
    expect(selectVariant(parsed, 99, 'highest').variant.height).toBe(1080); // invalid index falls back
  });

  it('parses the generated fixture master', () => {
    const parsed = master(fixture('media/hls-fmp4/master.m3u8'), 'http://127.0.0.1/media/hls-fmp4/master.m3u8');
    expect(parsed.renditions[0]).toMatchObject({ type: 'AUDIO', isDefault: true, url: 'http://127.0.0.1/media/hls-fmp4/audio/index.m3u8' });
    expect(videoVariants(parsed)).toHaveLength(1);
  });
});

describe('media playlists', () => {
  it('reads a finite MPEG-TS playlist', () => {
    const parsed = media(fixture('media/hls-ts/v0/index.m3u8'), 'http://127.0.0.1/media/hls-ts/v0/index.m3u8');
    expect(parsed.endList).toBe(true);
    expect(parsed.playlistType).toBe('VOD');
    expect(parsed.segments).toHaveLength(3);
    expect(parsed.totalDuration).toBeCloseTo(6);
    expect(parsed.segmentFormat).toBe('ts');
    expect(parsed.keys).toEqual([]);
    expect(parsed.segments[0]!.url).toBe('http://127.0.0.1/media/hls-ts/v0/seg000.ts');
  });

  it('reads fragmented MP4 playlists with an initialisation segment', () => {
    const parsed = media(fixture('media/hls-fmp4/video/index.m3u8'), 'http://127.0.0.1/media/hls-fmp4/video/index.m3u8');
    expect(parsed.segmentFormat).toBe('fmp4');
    expect(parsed.segments.every((s) => s.map?.url === 'http://127.0.0.1/media/hls-fmp4/video/init_1.mp4')).toBe(true);
  });

  it('tracks byte ranges, including implicit offsets', () => {
    const parsed = media(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="all.mp4",BYTERANGE="800@0"
#EXTINF:4,
#EXT-X-BYTERANGE:1000@800
all.mp4
#EXTINF:4,
#EXT-X-BYTERANGE:500
all.mp4
#EXTINF:4,
#EXT-X-BYTERANGE:250
all.mp4
#EXT-X-ENDLIST`);
    expect(parsed.segments[0]!.map).toEqual({ url: 'https://cdn.example.com/video/42/all.mp4', byteRange: { offset: 0, length: 800 } });
    expect(parsed.segments.map((s) => s.byteRange)).toEqual([
      { offset: 800, length: 1000 },
      { offset: 1800, length: 500 },
      { offset: 2300, length: 250 },
    ]);
  });

  it('marks discontinuities and applies keys only to the segments they cover', () => {
    const parsed = media(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXTINF:4,
clear.ts
#EXT-X-KEY:METHOD=AES-128,URI="k1"
#EXTINF:4,
locked.ts
#EXT-X-DISCONTINUITY
#EXT-X-KEY:METHOD=NONE
#EXTINF:4,
clear-again.ts
#EXT-X-ENDLIST`);
    expect(parsed.segments.map((s) => s.key?.method)).toEqual([undefined, 'AES-128', undefined]);
    expect(parsed.segments.map((s) => s.discontinuity)).toEqual([false, false, true]);
    expect(parsed.hasDiscontinuity).toBe(true);
    expect(parsed.keys).toEqual([{ method: 'AES-128', uri: 'k1' }]);
  });

  it('substitutes EXT-X-DEFINE variables', () => {
    const parsed = media(`#EXTM3U
#EXT-X-DEFINE:NAME="host",VALUE="media.example.org"
#EXT-X-TARGETDURATION:4
#EXTINF:4,
https://{$host}/a/seg1.ts
#EXT-X-ENDLIST`);
    expect(parsed.segments[0]!.url).toBe('https://media.example.org/a/seg1.ts');
  });

  it('handles a byte order mark and Windows line endings', () => {
    const text = `${String.fromCharCode(0xfeff)}#EXTM3U\r\n#EXT-X-TARGETDURATION:2\r\n#EXTINF:2,\r\na.ts\r\n#EXT-X-ENDLIST\r\n`;
    expect(looksLikeHls(text)).toBe(true);
    expect(media(text).segments).toHaveLength(1);
  });
});

describe('malformed playlists', () => {
  it('rejects text that is not a playlist', () => {
    expect(() => parseHlsPlaylist('<html>Not found</html>', BASE)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
    expect(() => parseHlsPlaylist('', BASE)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
    expect(() => parseHlsPlaylist('#EXTM3U\n', BASE)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
  });

  it('rejects segments with unsafe addresses', () => {
    const bad = (uri: string) => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${uri}\n#EXT-X-ENDLIST`;
    expect(() => parseHlsPlaylist(bad('javascript:alert(1)'), BASE)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
    expect(() => parseHlsPlaylist(bad('file:///etc/passwd'), BASE)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
    expect(() => parseHlsPlaylist(bad('data:video/mp2t;base64,AAAA'), BASE)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
  });

  it('rejects a playlist mixing variants and segments', () => {
    const mixed = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n#EXTINF:2,\na.ts\n';
    expect(() => parseHlsPlaylist(mixed, BASE)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
  });

  it('skips variants with invalid addresses but keeps the rest', () => {
    const parsed = master('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\njavascript:void(0)\n#EXT-X-STREAM-INF:BANDWIDTH=2\ngood.m3u8\n');
    expect(parsed.variants).toHaveLength(1);
    expect(parsed.warnings).toHaveLength(1);
  });
});

describe('protected, encrypted and live streams (requirement 9)', () => {
  const aes = media(fixture('manifests/hls-aes128.m3u8'), 'http://127.0.0.1/manifests/hls-aes128.m3u8');
  const fairplay = media(fixture('manifests/hls-fairplay.m3u8'), 'http://127.0.0.1/manifests/hls-fairplay.m3u8');
  const live = media(fixture('manifests/hls-live.m3u8'), 'http://127.0.0.1/manifests/hls-live.m3u8');

  it('tells transport encryption apart from DRM', () => {
    expect(aes.keys).toHaveLength(1);
    expect(isDrmKey(aes.keys[0]!)).toBe(false);
    expect(isDrmKey(fairplay.keys[0]!)).toBe(true);
    expect(isDrmKey({ method: 'SAMPLE-AES-CTR', keyFormat: 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed' })).toBe(true);
    expect(isDrmKey({ method: 'AES-128', keyFormat: 'com.microsoft.playready' })).toBe(true);
    expect(isDrmKey({ method: 'AES-128', keyFormat: 'identity' })).toBe(false);
  });

  it('refuses each of them with a specific reason', () => {
    expect(() => assertDownloadableMedia(aes)).toThrowError(expect.objectContaining({ code: 'ENCRYPTED' }));
    expect(() => assertDownloadableMedia(fairplay)).toThrowError(expect.objectContaining({ code: 'PROTECTED' }));
    expect(() => assertDownloadableMedia(live)).toThrowError(expect.objectContaining({ code: 'LIVE' }));
    expect(() => mediaPlaylistToTrack(aes, 'http://127.0.0.1/page.html')).toThrowError(expect.objectContaining({ code: 'ENCRYPTED' }));
  });

  it('reports them as unsupported, with no formats to download', () => {
    for (const [playlist, pattern] of [
      [aes, /encrypted \(AES-128\)/],
      [fairplay, /DRM/],
      [live, /live stream/],
    ] as const) {
      const assessment = assessHlsMedia(playlist);
      expect(assessment.downloadability).toBe('unsupported');
      expect(assessment.formats).toEqual([]);
      expect(assessment.reason).toMatch(pattern);
    }
    expect(assessHlsMedia(live).isLive).toBe(true);
    expect(assessHlsMedia(fairplay).isProtected).toBe(true);
  });

  it('refuses a master playlist that declares session keys', () => {
    const parsed = master(`#EXTM3U
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery"
#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360
v.m3u8`);
    const assessment = assessHlsMaster(parsed, live, { preferredQuality: 'highest' });
    expect(assessment.downloadability).toBe('unsupported');
    expect(assessment.isProtected).toBe(true);
  });

  it('refuses trick-play playlists, gaps and empty playlists', () => {
    const iframes = media('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-I-FRAMES-ONLY\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST');
    expect(() => assertDownloadableMedia(iframes)).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_FORMAT' }));
    const gap = media('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.ts\n#EXT-X-GAP\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST');
    expect(() => assertDownloadableMedia(gap)).toThrowError(expect.objectContaining({ code: 'MISSING_SEGMENTS' }));
    const empty = media('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-ENDLIST');
    expect(() => assertDownloadableMedia(empty)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
  });
});

describe('assessment of downloadable streams (requirement 6)', () => {
  it('offers one MP4 format per video variant and hides child playlists', () => {
    const parsed: HlsMasterPlaylist = master(MULTI_AUDIO_MASTER);
    const variantMedia: HlsMediaPlaylist = media(fixture('media/hls-ts/v0/index.m3u8'), 'https://cdn.example.com/video/42/1080p/index.m3u8');
    const assessment = assessHlsMaster(parsed, variantMedia, { preferredQuality: '720' });
    expect(assessment.downloadability).toBe('requires-assembly');
    expect(assessment.formats.map((f) => f.height)).toEqual([1080, 720, 360]);
    expect(assessment.formats.every((f) => f.kind === 'stream' && f.extension === 'mp4')).toBe(true);
    expect(assessment.formats.find((f) => f.id === assessment.defaultFormatId)?.height).toBe(720);
    expect(assessment.duration).toBeCloseTo(6);
    expect(assessment.childUrls).toContain('https://cdn.example.com/video/42/1080p/index.m3u8');
    expect(assessment.childUrls).toContain('https://cdn.example.com/video/42/audio/it/index.m3u8');
    expect(assessment.warnings.join(' ')).toMatch(/Subtitles/);
  });

  it('stays "investigate" when the variant playlist could not be read', () => {
    const assessment = assessHlsMaster(master(MULTI_AUDIO_MASTER), new Error('network down'), { preferredQuality: 'highest' });
    expect(assessment.downloadability).toBe('investigate');
    expect(assessment.formats).toEqual([]);
  });
});

describe('plan serialisation', () => {
  it('round-trips through the canonical playlist form', () => {
    const parsed = media(fixture('media/hls-fmp4/video/index.m3u8'), 'http://127.0.0.1/media/hls-fmp4/video/index.m3u8');
    const track = mediaPlaylistToTrack(parsed, 'http://127.0.0.1/page.html');
    const text = serializeTrackPlaylist(track);
    const again = media(text, 'uvd-plan://job/video.m3u8'.replace('uvd-plan', 'https'));
    expect(again.endList).toBe(true);
    expect(again.keys).toEqual([]);
    expect(again.segments.map((s) => s.url)).toEqual(parsed.segments.map((s) => s.url));
    expect(again.segments[0]!.map?.url).toBe(parsed.segments[0]!.map?.url);
    // The serialised form contains only the tags we generate ourselves.
    for (const line of text.split('\n').filter((l) => l.startsWith('#'))) {
      expect(line).toMatch(/^#(EXTM3U|EXT-X-VERSION|EXT-X-TARGETDURATION|EXT-X-MEDIA-SEQUENCE|EXT-X-PLAYLIST-TYPE|EXT-X-MAP|EXTINF|EXT-X-BYTERANGE|EXT-X-DISCONTINUITY|EXT-X-ENDLIST)/);
    }
  });
});
