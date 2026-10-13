import { describe, expect, it } from 'vitest';
import { classifySource, containerForMime, extensionForContainer, normalizeMime } from '../../src/discovery/source-classifier';

describe('classifySource', () => {
  it('recognises direct media by extension', () => {
    expect(classifySource('https://e.com/a.mp4')).toMatchObject({ kind: 'file', container: 'mp4', byExtensionOnly: true });
    expect(classifySource('https://e.com/a.m4v')).toMatchObject({ kind: 'file', container: 'mp4' });
    expect(classifySource('https://e.com/a.webm')).toMatchObject({ kind: 'file', container: 'webm' });
    expect(classifySource('https://e.com/a.mov')).toMatchObject({ kind: 'file', container: 'mov' });
    expect(classifySource('https://e.com/a.ogv')).toMatchObject({ kind: 'file', container: 'ogg' });
  });

  it('identifies an opaque URL from its MIME type alone (requirement 2)', () => {
    expect(classifySource('https://e.com/stream?id=42&token=abc', 'video/mp4')).toMatchObject({ kind: 'file', container: 'mp4', byExtensionOnly: false });
    expect(classifySource('https://e.com/v/9f8e7d', 'video/webm; codecs="vp9"')).toMatchObject({ kind: 'file', container: 'webm' });
    expect(classifySource('https://e.com/playlist?id=1', 'application/vnd.apple.mpegurl')).toMatchObject({ kind: 'hls' });
    expect(classifySource('https://e.com/manifest?id=1', 'application/dash+xml')).toMatchObject({ kind: 'dash' });
  });

  it('ignores an opaque URL when nothing identifies it', () => {
    expect(classifySource('https://e.com/stream?id=42')).toMatchObject({ kind: 'ignore' });
    expect(classifySource('https://e.com/stream?id=42', 'application/octet-stream')).toMatchObject({ kind: 'ignore' });
  });

  it('lets the MIME type overrule a misleading extension', () => {
    expect(classifySource('https://e.com/video.mp4', 'text/html')).toMatchObject({ kind: 'ignore' });
    expect(classifySource('https://e.com/tracker.mp4', 'image/gif')).toMatchObject({ kind: 'ignore' });
    expect(classifySource('https://e.com/api/data.json', 'video/mp4')).toMatchObject({ kind: 'file', container: 'mp4' });
  });

  it('recognises playlists even when served with a generic text type', () => {
    expect(classifySource('https://e.com/index.m3u8', 'text/plain')).toMatchObject({ kind: 'hls' });
    expect(classifySource('https://e.com/index.m3u8', 'application/octet-stream')).toMatchObject({ kind: 'hls' });
    expect(classifySource('https://e.com/index.m3u8')).toMatchObject({ kind: 'hls' });
    expect(classifySource('https://e.com/stream.mpd', 'text/xml')).toMatchObject({ kind: 'dash' });
    expect(classifySource('https://e.com/stream.mpd', 'application/xml')).toMatchObject({ kind: 'dash' });
  });

  it('treats stream fragments as segments, not as videos', () => {
    expect(classifySource('https://e.com/seg1.ts', 'video/mp2t')).toMatchObject({ kind: 'segment' });
    expect(classifySource('https://e.com/chunk-1.m4s', 'video/iso.segment')).toMatchObject({ kind: 'segment' });
    expect(classifySource('https://e.com/chunk-1.m4s', 'video/mp4')).toMatchObject({ kind: 'segment' });
    expect(classifySource('https://e.com/chunk-1.m4s')).toMatchObject({ kind: 'segment' });
    expect(classifySource('https://e.com/seg1.ts', 'application/octet-stream')).toMatchObject({ kind: 'segment' });
  });

  it('does not mistake TypeScript files for MPEG-TS', () => {
    expect(classifySource('https://e.com/app/main.ts')).toMatchObject({ kind: 'ignore' });
    expect(classifySource('https://e.com/app/main.ts', 'application/typescript')).toMatchObject({ kind: 'ignore' });
    expect(classifySource('https://e.com/app/main.ts', 'text/plain')).toMatchObject({ kind: 'ignore' });
  });

  it('ignores audio, images and documents', () => {
    expect(classifySource('https://e.com/song.mp3', 'audio/mpeg')).toMatchObject({ kind: 'ignore' });
    expect(classifySource('https://e.com/pic.jpg', 'image/jpeg')).toMatchObject({ kind: 'ignore' });
    expect(classifySource('https://e.com/', 'text/html')).toMatchObject({ kind: 'ignore' });
  });

  it('survives garbage input', () => {
    expect(classifySource('not a url')).toMatchObject({ kind: 'ignore' });
    expect(classifySource('', '')).toMatchObject({ kind: 'ignore' });
  });
});

describe('MIME helpers', () => {
  it('normalises MIME types', () => {
    expect(normalizeMime('Video/MP4; codecs="avc1"')).toBe('video/mp4');
    expect(normalizeMime(undefined)).toBe('');
    expect(normalizeMime(null)).toBe('');
  });

  it('maps containers both ways', () => {
    expect(containerForMime('video/quicktime')).toBe('mov');
    expect(containerForMime('video/x-matroska')).toBe('mkv');
    expect(containerForMime('application/pdf')).toBe('unknown');
    expect(extensionForContainer('ogg')).toBe('ogv');
    expect(extensionForContainer('unknown')).toBe('');
  });
});
