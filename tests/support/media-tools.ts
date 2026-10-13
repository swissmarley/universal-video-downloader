/**
 * Test helpers for inspecting produced media with FFmpeg's tools, and a file-backed
 * output sink equivalent to the OPFS sink the extension uses in the browser.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OutputChunk } from '../../src/media/mp4-converter';

export const hasFfmpeg = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

export interface ProbeStream {
  codec_type: 'video' | 'audio' | string;
  codec_name: string;
  width?: number;
  height?: number;
  nb_frames?: string;
  duration?: string;
}

export interface ProbeResult {
  formatName: string;
  duration: number;
  streams: ProbeStream[];
  video?: ProbeStream;
  audio?: ProbeStream;
}

/** Reads container and stream information with ffprobe. Throws if the file is not media. */
export function probe(file: string): ProbeResult {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,width,height,nb_frames,duration', '-of', 'json', file],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  ).toString();
  const json = JSON.parse(out) as { format: { format_name: string; duration: string }; streams: ProbeStream[] };
  return {
    formatName: json.format.format_name,
    duration: Number(json.format.duration),
    streams: json.streams,
    video: json.streams.find((s) => s.codec_type === 'video'),
    audio: json.streams.find((s) => s.codec_type === 'audio'),
  };
}

/** Decodes the whole file. Returns FFmpeg's error output, which is empty for a clean decode. */
export function decodeErrors(file: string): string {
  const result = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
  return (result.stderr?.toString() ?? '') + (result.status === 0 ? '' : `exit ${result.status}`);
}

export interface FileSink {
  path: string;
  writable: WritableStream<OutputChunk>;
  stats: { writes: number; bytes: number; maxChunk: number; closed: boolean; firstWriteAt?: number };
  /** Called once, when the first chunk arrives. */
  onFirstWrite?: () => void;
  size(): number;
  read(): Uint8Array;
}

export function createTempDir(prefix = 'uvd-test-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A position-addressed sink writing straight to disk, like the extension's OPFS sink. */
export function createFileSink(path: string): FileSink {
  const fd = openSync(path, 'w');
  const sink: FileSink = {
    path,
    stats: { writes: 0, bytes: 0, maxChunk: 0, closed: false },
    writable: new WritableStream<OutputChunk>({
      write(chunk) {
        if (sink.stats.writes === 0) {
          sink.stats.firstWriteAt = Date.now();
          sink.onFirstWrite?.();
        }
        sink.stats.writes++;
        sink.stats.bytes += chunk.data.byteLength;
        sink.stats.maxChunk = Math.max(sink.stats.maxChunk, chunk.data.byteLength);
        writeSync(fd, chunk.data, 0, chunk.data.byteLength, chunk.position);
      },
      close() {
        sink.stats.closed = true;
        closeSync(fd);
      },
      abort() {
        sink.stats.closed = true;
        closeSync(fd);
      },
    }),
    size: () => statSync(path).size,
    read: () => new Uint8Array(readFileSync(path)),
  };
  return sink;
}
