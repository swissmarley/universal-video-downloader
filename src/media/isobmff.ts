/**
 * Minimal ISO base media file format (MP4/MOV) reading: container sniffing, `sidx`
 * parsing for single-file DASH, and structural validation of produced files.
 *
 * Validation matters because a `.mp4` name proves nothing. Before a remuxed file is
 * handed to the download manager it must actually contain the boxes and samples that
 * make it a playable MP4.
 */
import type { Container } from '../shared/types';

export interface BoxHeader {
  type: string;
  /** Total box size including the header; 0 only when the box runs to the end of the data. */
  size: number;
  headerSize: number;
}

const decoder = new TextDecoder('latin1');

function fourCC(bytes: Uint8Array, offset: number): string {
  return decoder.decode(bytes.subarray(offset, offset + 4));
}

function isPrintableFourCC(type: string): boolean {
  return /^[\x20-\x7e\xa9]{4}$/.test(type);
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Reads a box header at `offset`, or null when there are not enough bytes or it is implausible. */
export function readBoxHeader(bytes: Uint8Array, offset: number): BoxHeader | null {
  if (offset + 8 > bytes.byteLength) return null;
  const dv = view(bytes);
  let size = dv.getUint32(offset);
  const type = fourCC(bytes, offset + 4);
  if (!isPrintableFourCC(type)) return null;
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > bytes.byteLength) return null;
    const high = dv.getUint32(offset + 8);
    const low = dv.getUint32(offset + 12);
    size = high * 2 ** 32 + low;
    headerSize = 16;
    if (!Number.isSafeInteger(size)) return null;
  }
  if (size !== 0 && size < headerSize) return null;
  return { type, size, headerSize };
}

/** Iterates the boxes directly inside `bytes[start, end)`. */
export function* iterateBoxes(bytes: Uint8Array, start = 0, end = bytes.byteLength): Generator<BoxHeader & { offset: number; contentStart: number; end: number }> {
  let offset = start;
  while (offset + 8 <= end) {
    const header = readBoxHeader(bytes, offset);
    if (!header) return;
    const boxEnd = header.size === 0 ? end : offset + header.size;
    if (boxEnd > end) return;
    yield { ...header, offset, contentStart: offset + header.headerSize, end: boxEnd };
    offset = boxEnd;
  }
}

function findChild(bytes: Uint8Array, start: number, end: number, type: string) {
  for (const box of iterateBoxes(bytes, start, end)) {
    if (box.type === type) return box;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Sniffing
// ---------------------------------------------------------------------------------------------

export type SniffKind = Container | 'hls' | 'dash' | 'html' | 'segment';

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.byteLength < offset + signature.length) return false;
  return signature.every((value, i) => bytes[offset + i] === value);
}

/** Identifies a resource from its first bytes. Extensions and MIME types can both lie. */
export function sniffContainer(bytes: Uint8Array): SniffKind {
  if (bytes.byteLength < 4) return 'unknown';

  if (bytes.byteLength >= 12) {
    const type = fourCC(bytes, 4);
    if (type === 'ftyp') {
      const brand = fourCC(bytes, 8);
      if (brand === 'qt  ') return 'mov';
      if (brand.startsWith('3g')) return '3gp';
      return 'mp4';
    }
    if (type === 'styp' || type === 'moof' || type === 'sidx' || type === 'emsg' || type === 'prft') return 'segment';
    if (type === 'moov' || type === 'mdat' || type === 'wide' || type === 'pnot') return 'mov';
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    const head = decoder.decode(bytes.subarray(0, Math.min(bytes.byteLength, 128)));
    return head.includes('webm') ? 'webm' : 'mkv';
  }
  if (startsWith(bytes, [0x4f, 0x67, 0x67, 0x53])) return 'ogg';
  if (startsWith(bytes, [0x46, 0x4c, 0x56, 0x01])) return 'flv';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x41, 0x56, 0x49, 0x20], 8)) return 'avi';
  if (bytes[0] === 0x47 && (bytes.byteLength <= 188 || bytes[188] === 0x47)) {
    if (bytes.byteLength > 188) return 'mpegts';
  }

  const text = decoder.decode(bytes.subarray(0, Math.min(bytes.byteLength, 2048))).replace(/^\xef\xbb\xbf/, '').trimStart();
  if (text.startsWith('#EXTM3U')) return 'hls';
  if (/<MPD[\s>]/.test(text)) return 'dash';
  if (/^<!doctype html|^<html[\s>]/i.test(text)) return 'html';
  return 'unknown';
}

// ---------------------------------------------------------------------------------------------
// sidx (segment index) parsing, for DASH SegmentBase addressing
// ---------------------------------------------------------------------------------------------

export interface SidxReference {
  /** True when this entry points at another sidx box rather than at media. */
  referencesIndex: boolean;
  size: number;
  /** Duration in seconds. */
  duration: number;
}

export interface SidxBox {
  timescale: number;
  /** Bytes between the end of the sidx box and the first referenced byte. */
  firstOffset: number;
  references: SidxReference[];
  /** Size of the sidx box itself. */
  boxSize: number;
}

/** Parses a `sidx` box located at `offset` in `bytes`. Returns null if there is none. */
export function parseSidx(bytes: Uint8Array, offset = 0): SidxBox | null {
  const header = readBoxHeader(bytes, offset);
  if (!header || header.type !== 'sidx' || header.size === 0 || offset + header.size > bytes.byteLength) return null;
  const dv = view(bytes);
  let p = offset + header.headerSize;
  const version = dv.getUint8(p);
  p += 4; // version + flags
  p += 4; // reference_ID
  const timescale = dv.getUint32(p);
  p += 4;
  let firstOffset: number;
  if (version === 0) {
    p += 4; // earliest_presentation_time
    firstOffset = dv.getUint32(p);
    p += 4;
  } else {
    p += 8;
    firstOffset = dv.getUint32(p) * 2 ** 32 + dv.getUint32(p + 4);
    p += 8;
  }
  p += 2; // reserved
  const count = dv.getUint16(p);
  p += 2;
  if (timescale === 0 || p + count * 12 > offset + header.size) return null;
  const references: SidxReference[] = [];
  for (let i = 0; i < count; i++) {
    const first = dv.getUint32(p);
    const duration = dv.getUint32(p + 4);
    references.push({ referencesIndex: first >>> 31 === 1, size: first & 0x7fffffff, duration: duration / timescale });
    p += 12;
  }
  return { timescale, firstOffset, references, boxSize: header.size };
}

/** Locates top-level boxes within a prefix of a file. Offsets are relative to the prefix. */
export function locateTopLevelBoxes(prefix: Uint8Array): { type: string; offset: number; size: number }[] {
  const boxes: { type: string; offset: number; size: number }[] = [];
  let offset = 0;
  while (offset + 8 <= prefix.byteLength) {
    const header = readBoxHeader(prefix, offset);
    if (!header || header.size === 0) break;
    boxes.push({ type: header.type, offset, size: header.size });
    offset += header.size;
  }
  return boxes;
}

// ---------------------------------------------------------------------------------------------
// Output validation
// ---------------------------------------------------------------------------------------------

export type RandomAccessRead = (offset: number, length: number) => Promise<Uint8Array>;

export interface Mp4Report {
  valid: boolean;
  /** Why the file was rejected. */
  reason?: string;
  size: number;
  topLevelBoxes: string[];
  fragmented: boolean;
  videoTracks: number;
  audioTracks: number;
  /** Samples per track as declared by the sample tables (non-fragmented files). */
  sampleCounts: number[];
  durationSeconds?: number;
}

const MAX_MOOV_BYTES = 256 * 1024 * 1024;
const MAX_TOP_LEVEL_BOXES = 1_000_000;

interface TrackInfo {
  handler: string;
  sampleCount: number;
}

function parseTrack(moov: Uint8Array, start: number, end: number): TrackInfo | null {
  const mdia = findChild(moov, start, end, 'mdia');
  if (!mdia) return null;
  const hdlr = findChild(moov, mdia.contentStart, mdia.end, 'hdlr');
  if (!hdlr || hdlr.contentStart + 12 > hdlr.end) return null;
  const handler = fourCC(moov, hdlr.contentStart + 8);
  let sampleCount = 0;
  const minf = findChild(moov, mdia.contentStart, mdia.end, 'minf');
  const stbl = minf ? findChild(moov, minf.contentStart, minf.end, 'stbl') : undefined;
  if (stbl) {
    const stsz = findChild(moov, stbl.contentStart, stbl.end, 'stsz') ?? findChild(moov, stbl.contentStart, stbl.end, 'stz2');
    if (stsz && stsz.contentStart + 12 <= stsz.end) {
      sampleCount = view(moov).getUint32(stsz.contentStart + 8);
    }
  }
  return { handler, sampleCount };
}

/**
 * Checks that a file is a structurally complete MP4: well-formed box chain covering the
 * whole file, `ftyp` and `moov` present, at least one audio or video track, and media
 * data to go with it. This does not decode anything; the test suite additionally runs
 * produced files through ffprobe/ffmpeg.
 */
export async function validateMp4(read: RandomAccessRead, size: number, expect: { video?: boolean; audio?: boolean } = {}): Promise<Mp4Report> {
  const report: Mp4Report = { valid: false, size, topLevelBoxes: [], fragmented: false, videoTracks: 0, audioTracks: 0, sampleCounts: [] };
  const fail = (reason: string): Mp4Report => ({ ...report, valid: false, reason });
  if (size < 32) return fail('The file is too small to be an MP4.');

  let offset = 0;
  let moov: { offset: number; size: number } | null = null;
  let hasMdat = false;
  let moofCount = 0;
  let mdatBytes = 0;

  while (offset < size) {
    if (report.topLevelBoxes.length >= MAX_TOP_LEVEL_BOXES) return fail('The file has an implausible number of boxes.');
    const headerBytes = await read(offset, Math.min(16, size - offset));
    const header = readBoxHeader(headerBytes, 0);
    if (!header) return fail(`Unreadable box header at byte ${offset}.`);
    const boxSize = header.size === 0 ? size - offset : header.size;
    if (offset + boxSize > size) return fail(`Box "${header.type}" at byte ${offset} runs past the end of the file (truncated output).`);
    if (report.topLevelBoxes.length < 64) report.topLevelBoxes.push(header.type);
    if (header.type === 'moov') moov = { offset, size: boxSize };
    else if (header.type === 'mdat') {
      hasMdat = true;
      mdatBytes += boxSize - header.headerSize;
    } else if (header.type === 'moof') moofCount++;
    offset += boxSize;
  }

  if (report.topLevelBoxes[0] !== 'ftyp') return fail('The file does not start with an ftyp box.');
  if (!moov) return fail('The file has no moov box (missing metadata).');
  if (moov.size > MAX_MOOV_BYTES) return fail('The moov box is implausibly large.');

  const moovBytes = await read(moov.offset, moov.size);
  const moovHeader = readBoxHeader(moovBytes, 0);
  if (!moovHeader) return fail('The moov box is unreadable.');
  const contentStart = moovHeader.headerSize;
  const contentEnd = moovBytes.byteLength;

  const mvhd = findChild(moovBytes, contentStart, contentEnd, 'mvhd');
  if (mvhd) {
    const dv = view(moovBytes);
    const version = dv.getUint8(mvhd.contentStart);
    if (version === 1 && mvhd.contentStart + 32 <= mvhd.end) {
      const timescale = dv.getUint32(mvhd.contentStart + 20);
      const duration = dv.getUint32(mvhd.contentStart + 24) * 2 ** 32 + dv.getUint32(mvhd.contentStart + 28);
      if (timescale > 0) report.durationSeconds = duration / timescale;
    } else if (version === 0 && mvhd.contentStart + 20 <= mvhd.end) {
      const timescale = dv.getUint32(mvhd.contentStart + 12);
      const duration = dv.getUint32(mvhd.contentStart + 16);
      if (timescale > 0) report.durationSeconds = duration / timescale;
    }
  }
  report.fragmented = findChild(moovBytes, contentStart, contentEnd, 'mvex') !== undefined;

  for (const box of iterateBoxes(moovBytes, contentStart, contentEnd)) {
    if (box.type !== 'trak') continue;
    const track = parseTrack(moovBytes, box.contentStart, box.end);
    if (!track) continue;
    if (track.handler === 'vide') report.videoTracks++;
    else if (track.handler === 'soun') report.audioTracks++;
    else continue;
    report.sampleCounts.push(track.sampleCount);
  }

  if (report.videoTracks + report.audioTracks === 0) return fail('The file contains no audio or video track.');
  if (expect.video && report.videoTracks === 0) return fail('The file is missing its video track.');
  if (expect.audio && report.audioTracks === 0) return fail('The file is missing its audio track.');

  if (report.fragmented) {
    if (moofCount === 0) return fail('The file is fragmented but contains no media fragments.');
  } else {
    if (!hasMdat || mdatBytes === 0) return fail('The file has no media data.');
    if (report.sampleCounts.some((count) => count === 0)) return fail('A track in the file has no samples.');
  }
  return { ...report, valid: true };
}

/** Convenience for validating an in-memory buffer (tests, small files). */
export function validateMp4Buffer(bytes: Uint8Array, expect: { video?: boolean; audio?: boolean } = {}): Promise<Mp4Report> {
  return validateMp4(async (offset, length) => bytes.subarray(offset, offset + length), bytes.byteLength, expect);
}
