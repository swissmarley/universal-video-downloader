import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateMp4Buffer } from '../../src/media/isobmff';
import { FIXTURES_DIR } from '../support/fixture-server';
import { decodeErrors, hasFfmpeg, probe } from '../support/media-tools';
import { downloadRow, expect, latestDownload, row, rows, scan, test, type Harness } from './harness';

/**
 * Checks a finished download the way a sceptic would: structure first, then ffprobe for
 * the container and streams, then a full decode of every frame.
 */
async function expectRealMp4(harness: Harness, expected: { width: number; height: number; frames: number; seconds: number; video?: string; audio?: string }) {
  const download = await latestDownload(harness);
  expect(download.state).toBe('complete');
  expect(download.fileSize).toBeGreaterThan(10_000);
  const bytes = new Uint8Array(readFileSync(download.filename));
  const report = await validateMp4Buffer(bytes, { video: true, audio: true });
  expect(report.reason).toBeUndefined();
  expect(report.valid).toBe(true);
  if (!hasFfmpeg) return download;
  const info = probe(download.filename);
  expect(info.formatName).toContain('mp4');
  expect(info.video?.codec_name).toBe(expected.video ?? 'h264');
  expect(info.audio?.codec_name).toBe(expected.audio ?? 'aac');
  expect(info.video?.width).toBe(expected.width);
  expect(info.video?.height).toBe(expected.height);
  expect(Number(info.video?.nb_frames)).toBe(expected.frames);
  expect(Math.abs(info.duration - expected.seconds)).toBeLessThan(0.3);
  expect(decodeErrors(download.filename)).toBe('');
  return download;
}

test.describe('streams', () => {
  test('identifies an HLS stream once and downloads it as a valid MP4 (requirement 6)', async ({ harness }) => {
    const page = await harness.openPage('/pages/hls.html', { waitFor: 'body[data-loaded]' });
    const popup = await harness.openPopup(page);
    await scan(popup);

    // One entry for the stream: not one per playlist, per segment, or for the blob-backed player.
    await expect(rows(popup)).toHaveCount(1);
    const item = row(popup, { status: 'requires-assembly', sourceType: 'hls' });
    await expect(item).toHaveCount(1);
    await expect(item.locator('.item__status')).toHaveText('Stream, assembled into MP4');
    await expect(item.locator('.item__meta')).toContainText('HLS stream');
    await expect(item.locator('.item__meta')).toContainText('0:06');
    const options = await item.locator('select.item__format option').allInnerTexts();
    expect(options).toHaveLength(2);
    expect(options[0]).toContain('180p');
    expect(options[1]).toContain('90p');

    await downloadRow(item);
    await expect(item.locator('.task__message').first()).toContainText('without re-encoding');
    await expectRealMp4(harness, { width: 320, height: 180, frames: 90, seconds: 6 });
  });

  test('downloads the HLS quality the user picks', async ({ harness }) => {
    const page = await harness.openPage('/pages/hls.html', { waitFor: 'body[data-loaded]' });
    const popup = await harness.openPopup(page);
    await scan(popup);
    harness.server.requests.length = 0;
    await downloadRow(rows(popup).first(), { format: '90p' });
    await expectRealMp4(harness, { width: 160, height: 90, frames: 90, seconds: 6 });
    // Only the chosen variant's segments were fetched.
    expect(harness.server.requests.some((r) => r.path.includes('/hls-ts/v0/seg'))).toBe(false);
    expect(harness.server.requests.filter((r) => r.path.includes('/hls-ts/v1/seg')).length).toBeGreaterThanOrEqual(3);
  });

  test('combines HLS fragmented-MP4 video with its separate audio rendition', async ({ harness }) => {
    const page = await harness.openPage('/pages/hls-fmp4.html', { waitFor: 'body[data-loaded]' });
    const popup = await harness.openPopup(page);
    await scan(popup);
    await expect(rows(popup)).toHaveCount(1);
    await downloadRow(rows(popup).first());
    await expectRealMp4(harness, { width: 320, height: 180, frames: 90, seconds: 6 });
  });

  test('identifies a DASH stream and assembles its separate tracks into a valid MP4 (requirement 7)', async ({ harness }) => {
    const page = await harness.openPage('/pages/dash.html', { waitFor: 'body[data-loaded]' });
    const popup = await harness.openPopup(page);
    await scan(popup);

    await expect(rows(popup)).toHaveCount(1);
    const item = row(popup, { status: 'requires-assembly', sourceType: 'dash' });
    await expect(item).toHaveCount(1);
    await expect(item.locator('.item__meta')).toContainText('DASH stream');
    await expect(item.locator('.item__meta')).toContainText('180p');

    await downloadRow(item);
    await expect(item.locator('.task__message').first()).toContainText('Assembled H.264 video + AAC audio into MP4 without re-encoding');
    const download = await expectRealMp4(harness, { width: 320, height: 180, frames: 90, seconds: 6 });
    // The saved file is a real container, not the manifest under another name.
    expect(readFileSync(download.filename).subarray(4, 8).toString('latin1')).toBe('ftyp');
    expect(readFileSync(download.filename).includes(Buffer.from('<MPD'))).toBe(false);
  });

  test('reports encrypted, DRM-protected and live streams without trying to get around them (requirement 9)', async ({ harness }) => {
    const page = await harness.openPage('/pages/protected.html', { waitFor: 'body[data-loaded]' });
    const popup = await harness.openPopup(page);
    await scan(popup);

    await expect(rows(popup)).toHaveCount(4);
    await expect(row(popup, { status: 'unsupported' })).toHaveCount(4);
    const text = await popup.locator('#list').innerText();
    expect(text).toContain('This stream is encrypted (AES-128) and cannot be downloaded.');
    expect(text).toContain('This content is protected by DRM and cannot be downloaded.');
    expect(text).toContain('This is a live stream with no defined end');
    expect(text).toContain('does not bypass content protection');

    // Nothing to click: no download button and no format picker on any of them.
    await expect(popup.locator('#list button.btn--primary:visible')).toHaveCount(0);
    await expect(popup.locator('#list select:visible')).toHaveCount(0);
    await expect(popup.locator('#summary-legend')).toContainText('4 unavailable');

    // And nothing was fetched beyond the manifests themselves: no keys, no segments.
    const paths = harness.server.requests.map((r) => r.path);
    expect(paths.some((p) => p.includes('/keys/'))).toBe(false);
    expect(paths.some((p) => /\.(ts|m4s|mp4)$/.test(p))).toBe(false);
    expect(await harness.downloads()).toEqual([]);
  });

  test('repackages WebM as MP4, and also offers the original unchanged', async ({ harness }) => {
    const page = await harness.openPage('/pages/multiple.html');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).every((v) => v.readyState >= 1));
    const popup = await harness.openPopup(page);
    await scan(popup);
    const item = row(popup, { status: 'requires-conversion' });
    await expect(item).toHaveCount(1);
    const options = await item.locator('select.item__format option').allInnerTexts();
    expect(options).toHaveLength(3);
    expect(options[0]).toContain('MP4');
    expect(options[0]).toContain('original codecs');
    expect(options[1]).toContain('H.264 + AAC');
    expect(options[2]).toContain('Original WEBM');

    // 1. MP4: the container changes, the encoded streams are copied as they are.
    await downloadRow(item, { format: 'original codecs' });
    await expect(item.locator('.task__message').first()).toContainText('Repackaged VP9 video + Opus audio into MP4 without re-encoding');
    // The honest caveat about player support is shown with the result.
    await expect(item.locator('.task__warnings')).toContainText('VP9 inside MP4');
    await expectRealMp4(harness, { width: 320, height: 180, frames: 45, seconds: 3, video: 'vp9', audio: 'opus' });

    // 2. Original: byte-for-byte the source file.
    await item.locator('.task .btn', { hasText: 'Remove' }).click();
    await downloadRow(item, { format: 'Original WEBM' });
    const download = await latestDownload(harness);
    expect(readFileSync(download.filename).equals(readFileSync(join(FIXTURES_DIR, 'media', 'sample.webm')))).toBe(true);
  });

  test('re-encodes WebM to H.264 + AAC when asked, or says precisely why it cannot', async ({ harness }) => {
    const page = await harness.openPage('/pages/multiple.html');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).every((v) => v.readyState >= 1));
    const popup = await harness.openPopup(page);
    await scan(popup);
    const item = row(popup, { status: 'requires-conversion' });

    // Whether this browser build ships H.264 and AAC encoders decides the expected outcome.
    const canEncode = await popup.evaluate(async () => {
      try {
        const video = await VideoEncoder.isConfigSupported({ codec: 'avc1.42001f', width: 320, height: 180 });
        const audio = await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2 });
        return video.supported === true && audio.supported === true;
      } catch {
        return false;
      }
    });
    test.info().annotations.push({ type: 'encoders', description: canEncode ? 'H.264 and AAC encoders available: re-encoding verified' : 'encoders missing: failure message verified' });

    if (!canEncode) {
      await downloadRow(item, { format: 'H.264 + AAC', expectState: 'failed' });
      await expect(item.locator('.task__message--error')).toContainText(/no encoder available|cannot decode/);
      expect(await harness.downloads()).toEqual([]);
      return;
    }

    await downloadRow(item, { format: 'H.264 + AAC', timeout: 90_000 });
    await expect(item.locator('.task__message').first()).toContainText('Re-encoded to MP4 as H.264 video + AAC audio');
    await expect(item.locator('.task__warnings')).toContainText('re-encoded from VP9 to H.264');

    // Re-encoding changes frame-exact details, so this checks codecs, size and length rather than frame counts.
    const download = await latestDownload(harness);
    expect(download.state).toBe('complete');
    const report = await validateMp4Buffer(new Uint8Array(readFileSync(download.filename)), { video: true, audio: true });
    expect(report.reason).toBeUndefined();
    expect(report.valid).toBe(true);
    if (hasFfmpeg) {
      const info = probe(download.filename);
      expect(info.formatName).toContain('mp4');
      expect(info.video?.codec_name).toBe('h264');
      expect(info.audio?.codec_name).toBe('aac');
      expect(info.video?.width).toBe(320);
      expect(info.video?.height).toBe(180);
      expect(Math.abs(info.duration - 3)).toBeLessThan(0.4);
      expect(Math.abs(Number(info.video?.nb_frames) - 45)).toBeLessThanOrEqual(2);
      expect(decodeErrors(download.filename)).toBe('');
    }
  });
});
