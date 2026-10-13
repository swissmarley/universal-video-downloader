import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { locateTopLevelBoxes, parseSidx, sniffContainer, validateMp4Buffer } from '../../src/media/isobmff';
import { FIXTURES_DIR } from '../support/fixture-server';

const bytes = (path: string) => new Uint8Array(readFileSync(join(FIXTURES_DIR, path)));
const text = (value: string) => new TextEncoder().encode(value);

describe('sniffContainer — the bytes decide, not the name', () => {
  it.each([
    ['media/sample.mp4', 'mp4'],
    ['media/sample.mov', 'mov'],
    ['media/sample.webm', 'webm'],
    ['media/hls-ts/v0/seg000.ts', 'mpegts'],
    ['media/hls-fmp4/video/seg000.m4s', 'segment'],
    ['media/dash-timeline/chunk-stream0-00001.m4s', 'segment'],
    ['media/hls-ts/master.m3u8', 'hls'],
    ['media/dash-timeline/manifest.mpd', 'dash'],
    ['pages/direct.html', 'html'],
  ])('identifies %s as %s', (path, expected) => {
    expect(sniffContainer(bytes(path).subarray(0, 4096))).toBe(expected);
  });

  it('returns unknown for arbitrary data', () => {
    expect(sniffContainer(text('hello world, this is not media'))).toBe('unknown');
    expect(sniffContainer(new Uint8Array(0))).toBe('unknown');
    expect(sniffContainer(new Uint8Array(64))).toBe('unknown');
  });
});

describe('sidx parsing', () => {
  it('reads segment sizes and durations from the fixture index', () => {
    const file = bytes('media/dash-sidx/video.mp4');
    const boxes = locateTopLevelBoxes(file.subarray(0, 4096));
    expect(boxes.map((b) => b.type).slice(0, 3)).toEqual(['ftyp', 'moov', 'sidx']);
    const sidxBox = boxes.find((b) => b.type === 'sidx')!;
    const sidx = parseSidx(file.subarray(sidxBox.offset, sidxBox.offset + sidxBox.size))!;
    expect(sidx.references).toHaveLength(3);
    expect(sidx.references.every((r) => !r.referencesIndex)).toBe(true);
    expect(sidx.references.map((r) => r.duration)).toEqual([2, 2, 2]);
    // The referenced ranges tile the file exactly from the end of the index to the mfra box.
    const firstByte = sidxBox.offset + sidx.boxSize + sidx.firstOffset;
    const lastByte = firstByte + sidx.references.reduce((sum, r) => sum + r.size, 0);
    const all = locateTopLevelBoxes(file);
    expect(all.find((b) => b.offset === firstByte)?.type).toBe('moof');
    expect(all.find((b) => b.offset === lastByte)?.type).toBe('mfra');
  });

  it('returns null for anything that is not a complete sidx box', () => {
    expect(parseSidx(bytes('media/sample.mp4'))).toBeNull();
    expect(parseSidx(new Uint8Array(4))).toBeNull();
    const file = bytes('media/dash-sidx/video.mp4');
    expect(parseSidx(file.subarray(760, 780))).toBeNull(); // truncated
  });
});

describe('validateMp4 — a .mp4 name is not proof of a valid file', () => {
  it('accepts real MP4 files', async () => {
    const report = await validateMp4Buffer(bytes('media/sample.mp4'), { video: true, audio: true });
    expect(report).toMatchObject({ valid: true, videoTracks: 1, audioTracks: 1, fragmented: false });
    expect(report.durationSeconds).toBeGreaterThan(3.9);
    expect(report.sampleCounts.every((n) => n > 0)).toBe(true);
  });

  it('accepts fragmented MP4 files', async () => {
    const report = await validateMp4Buffer(bytes('media/dash-sidx/video.mp4'), { video: true });
    expect(report).toMatchObject({ valid: true, fragmented: true, videoTracks: 1 });
  });

  it('rejects a truncated file', async () => {
    const full = bytes('media/sample.mp4');
    const report = await validateMp4Buffer(full.subarray(0, full.byteLength - 1000));
    expect(report.valid).toBe(false);
    expect(report.reason).toMatch(/runs past the end|no moov|no media data/);
  });

  it('rejects other containers and renamed files', async () => {
    expect((await validateMp4Buffer(bytes('media/sample.webm'))).valid).toBe(false);
    expect((await validateMp4Buffer(bytes('media/hls-ts/v0/seg000.ts'))).valid).toBe(false);
    expect((await validateMp4Buffer(text('<!doctype html><html><body>Please sign in to continue watching</body></html>'))).valid).toBe(false);
    expect((await validateMp4Buffer(bytes('media/dash-timeline/manifest.mpd'))).valid).toBe(false);
  });

  it('rejects a bare stream fragment and an init segment without media', async () => {
    const segment = await validateMp4Buffer(bytes('media/dash-timeline/chunk-stream0-00001.m4s'));
    expect(segment.valid).toBe(false);
    const init = await validateMp4Buffer(bytes('media/dash-timeline/init-stream0.m4s'));
    expect(init.valid).toBe(false);
    expect(init.reason).toMatch(/no media fragments/);
  });

  it('rejects a file that lacks an expected track', async () => {
    const report = await validateMp4Buffer(bytes('media/dash-sidx/video.mp4'), { video: true, audio: true });
    expect(report.valid).toBe(false);
    expect(report.reason).toMatch(/missing its audio track/);
  });

  it('rejects empty and tiny inputs', async () => {
    expect((await validateMp4Buffer(new Uint8Array(0))).valid).toBe(false);
    expect((await validateMp4Buffer(new Uint8Array(16))).valid).toBe(false);
  });
});
