#!/usr/bin/env node
/**
 * Generates the small synthetic media fixtures used by the test suite.
 *
 * Everything is rendered from FFmpeg's built-in test sources (testsrc2 / smptebars / sine),
 * so the fixtures carry no third-party content and can be committed freely.
 *
 * Usage: npm run fixtures   (requires ffmpeg on PATH)
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tests', 'fixtures', 'media');

const ffmpeg = (args, cwd = out) => {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd, stdio: 'inherit' });
};

const reset = (dir) => {
  rmSync(join(out, dir), { recursive: true, force: true });
  mkdirSync(join(out, dir), { recursive: true });
};

/** Removes AppleDouble sidecars that macOS creates on exFAT/FAT volumes. */
const removeSidecars = (dir) => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (name.startsWith('._') || name === '.DS_Store') {
      unlinkSync(full);
    } else if (statSync(full).isDirectory()) {
      removeSidecars(full);
    }
  }
};

const video = (pattern, seconds) => ['-f', 'lavfi', '-t', String(seconds), '-i', `${pattern}=size=320x180:rate=15`];
const audio = (freq, seconds) => ['-f', 'lavfi', '-t', String(seconds), '-i', `sine=frequency=${freq}:sample_rate=44100`];
const h264 = ['-c:v', 'libx264', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-g', '30', '-keyint_min', '30', '-sc_threshold', '0'];
const aac = ['-c:a', 'aac', '-b:a', '48k', '-ac', '2'];
const clean = ['-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact'];

mkdirSync(out, { recursive: true });

// --- Progressive files -----------------------------------------------------------------------
ffmpeg([...video('testsrc2', 4), ...audio(440, 4), ...h264, '-b:v', '120k', ...aac, ...clean, '-movflags', '+faststart', 'sample.mp4']);
ffmpeg([...video('smptebars', 2), ...audio(880, 2), ...h264, '-b:v', '80k', ...aac, ...clean, '-movflags', '+faststart', 'sample-b.mp4']);
ffmpeg([...video('testsrc2', 3), ...audio(440, 3), '-c:v', 'libvpx-vp9', '-b:v', '100k', '-g', '30', '-c:a', 'libopus', '-b:a', '32k', ...clean, 'sample.webm']);
ffmpeg([...video('testsrc2', 3), ...audio(440, 3), ...h264, '-b:v', '100k', ...aac, ...clean, '-f', 'mov', 'sample.mov']);

// --- HLS, MPEG-TS segments, two muxed variants ------------------------------------------------
reset('hls-ts');
ffmpeg([
  ...video('testsrc2', 6), ...audio(440, 6),
  '-filter_complex', '[0:v]split=2[v0][s];[s]scale=160:90[v1]',
  '-map', '[v0]', '-map', '1:a', '-map', '[v1]', '-map', '1:a',
  ...h264, '-b:v:0', '150k', '-b:v:1', '60k', ...aac, ...clean,
  '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
  '-hls_segment_filename', 'hls-ts/v%v/seg%03d.ts',
  '-master_pl_name', 'master.m3u8',
  '-var_stream_map', 'v:0,a:0 v:1,a:1',
  'hls-ts/v%v/index.m3u8',
]);

// --- HLS, fragmented MP4 (CMAF) segments, separate audio rendition ----------------------------
reset('hls-fmp4');
ffmpeg([
  ...video('testsrc2', 6), ...audio(440, 6),
  '-map', '0:v', '-map', '1:a',
  ...h264, '-b:v', '150k', ...aac, ...clean,
  '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
  '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
  '-hls_segment_filename', 'hls-fmp4/%v/seg%03d.m4s',
  '-master_pl_name', 'master.m3u8',
  '-var_stream_map', 'a:0,agroup:aud,name:audio v:0,agroup:aud,name:video',
  'hls-fmp4/%v/index.m3u8',
]);

// --- MPEG-DASH -------------------------------------------------------------------------------
const dash = (dir, extra) => {
  reset(dir);
  ffmpeg([
    ...video('testsrc2', 6), ...audio(440, 6),
    '-map', '0:v', '-map', '1:a',
    ...h264, '-b:v', '150k', ...aac, ...clean,
    '-f', 'dash', '-seg_duration', '2',
    '-adaptation_sets', 'id=0,streams=v id=1,streams=a',
    ...extra,
    'manifest.mpd',
  ], join(out, dir));
};
// SegmentTemplate + SegmentTimeline ($Number$ addressing)
dash('dash-timeline', ['-use_template', '1', '-use_timeline', '1']);
// SegmentTemplate with @duration only
dash('dash-number', ['-use_template', '1', '-use_timeline', '0']);
// One file per representation, addressed through SegmentBase/sidx
dash('dash-single', ['-single_file', '1']);

// --- MPEG-DASH, one file per track addressed through SegmentBase + sidx ------------------------
// FFmpeg's DASH muxer never emits SegmentBase, so the tracks are written as fragmented MP4
// with a global segment index and the manifest is generated here from the real box offsets.
reset('dash-sidx');
const fragmented = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof+global_sidx+dash', '-frag_duration', '2000000'];
ffmpeg([...video('testsrc2', 6), '-map', '0:v', ...h264, '-b:v', '150k', ...clean, ...fragmented, 'dash-sidx/video.mp4']);
ffmpeg([...audio(440, 6), '-map', '0:a', ...aac, ...clean, ...fragmented, 'dash-sidx/audio.mp4']);

const topLevelBoxes = (file) => {
  const bytes = readFileSync(join(out, file));
  const boxes = [];
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (size < 8) break;
    boxes.push({ type, offset, size });
    offset += size;
  }
  return boxes;
};
const segmentBase = (file) => {
  const sidx = topLevelBoxes(file).find((box) => box.type === 'sidx');
  if (!sidx) throw new Error(`${file} has no sidx box`);
  return `<SegmentBase indexRange="${sidx.offset}-${sidx.offset + sidx.size - 1}"><Initialization range="0-${sidx.offset - 1}" /></SegmentBase>`;
};
writeFileSync(
  join(out, 'dash-sidx', 'manifest.mpd'),
  `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT6.0S" minBufferTime="PT2.0S">
  <Period id="0" start="PT0S">
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4">
      <Representation id="video" codecs="avc1.4d400c" bandwidth="150000" width="320" height="180">
        <BaseURL>video.mp4</BaseURL>
        ${segmentBase('dash-sidx/video.mp4')}
      </Representation>
    </AdaptationSet>
    <AdaptationSet id="1" contentType="audio" mimeType="audio/mp4" lang="en">
      <Representation id="audio" codecs="mp4a.40.2" bandwidth="48000">
        <BaseURL>audio.mp4</BaseURL>
        ${segmentBase('dash-sidx/audio.mp4')}
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
`,
);

removeSidecars(out);
console.log(`Fixtures written to ${out}`);
