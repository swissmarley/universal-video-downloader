import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateMp4Buffer } from '../../src/media/isobmff';
import { FIXTURES_DIR } from '../support/fixture-server';
import { hasFfmpeg, probe } from '../support/media-tools';
import { downloadRow, expect, latestDownload, row, rows, scan, test } from './harness';

test.describe('extension basics', () => {
  test('loads as a Manifest V3 extension with a running service worker', async ({ harness }) => {
    const worker = await harness.serviceWorker();
    const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toContain('Universal Video Downloader');
    expect(harness.extensionId).toMatch(/^[a-p]{32}$/);
  });

  test('popup renders its initial state', async ({ harness }) => {
    const page = await harness.openPage('/pages/direct.html');
    const popup = await harness.openPopup(page);
    await expect(popup.locator('.masthead__name')).toHaveText('Universal Video Downloader');
    await expect(popup.locator('#scan')).toHaveText('Scan page');
    await expect(popup.locator('#scan')).toBeEnabled();
    await expect(popup.locator('#empty-title')).toHaveText('Nothing scanned yet');
    await expect(popup.locator('#page-label')).toContainText('/pages/direct.html');
  });

  test('runs under its Content Security Policy without violations or uncaught errors', async ({ harness }) => {
    const page = await harness.openPage('/pages/hls.html', { waitFor: 'body[data-loaded]' });
    const popup = await harness.openPopup(page);
    await scan(popup);
    await downloadRow(rows(popup).first()); // exercises the offscreen document as well
    const options = await harness.context.newPage();
    await options.goto(`chrome-extension://${harness.extensionId}/options/index.html`);
    await expect(options.locator('#access-status')).not.toBeEmpty();

    // The bundled typeface loaded from the extension itself (no remote fonts).
    expect(await popup.evaluate(() => document.fonts.check('16px Archivo'))).toBe(true);
    // No inline scripts or styles, no remote code.
    for (const target of [popup, options]) {
      expect(await target.locator('script:not([src])').count()).toBe(0);
      expect(await target.locator('[style]').evaluateAll((nodes) => nodes.filter((n) => n.getAttribute('style')?.includes('url(')).length)).toBe(0);
      const sources = await target.locator('script[src], link[rel="stylesheet"]').evaluateAll((nodes) => nodes.map((n) => (n as HTMLScriptElement).src || (n as HTMLLinkElement).href));
      expect(sources.every((src) => src.startsWith('chrome-extension://'))).toBe(true);
    }
    expect(harness.extensionErrors).toEqual([]);
  });

  test('scans a page with a standard HTML5 MP4 video and downloads it (requirement 1)', async ({ harness }) => {
    const page = await harness.openPage('/pages/direct.html');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);
    const popup = await harness.openPopup(page);
    await scan(popup);

    await expect(rows(popup)).toHaveCount(1);
    const item = row(popup, { status: 'direct' });
    await expect(item).toHaveCount(1);
    await expect(item.locator('.item__title')).toHaveText('Test card clip');
    await expect(item.locator('.item__status')).toHaveText('Ready to download');
    await expect(item.locator('.item__meta')).toContainText('180p');
    await expect(item.locator('.item__meta')).toContainText('0:04');
    await expect(item.locator('.item__meta')).toContainText('MP4 file');

    await downloadRow(item);
    await expect(item.locator('.task__stage')).toHaveText('Saved');

    const download = await latestDownload(harness);
    expect(download.state).toBe('complete');
    const saved = readFileSync(download.filename);
    const original = readFileSync(join(FIXTURES_DIR, 'media', 'sample.mp4'));
    expect(saved.equals(original)).toBe(true);
    expect((await validateMp4Buffer(new Uint8Array(saved), { video: true, audio: true })).valid).toBe(true);
    if (hasFfmpeg) expect(probe(download.filename).video?.codec_name).toBe('h264');
  });
});
