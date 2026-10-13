import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR } from '../support/fixture-server';
import { downloadRow, expect, latestDownload, row, rows, scan, test } from './harness';

const original = (name: string) => readFileSync(join(FIXTURES_DIR, 'media', name));

test.describe('discovery', () => {
  test('identifies a video behind an opaque URL from its MIME type and keeps its token private (requirement 2)', async ({ harness }) => {
    const page = await harness.openPage('/pages/opaque.html');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);
    const popup = await harness.openPopup(page);
    await scan(popup);

    const item = row(popup, { status: 'direct' });
    await expect(item).toHaveCount(1);
    await expect(item.locator('.item__meta')).toContainText('MP4 file');

    // The diagnostics show where the media is, but never the query string.
    await item.locator('details summary').click();
    const details = await item.locator('.facts').innerText();
    expect(details).toContain('/opaque/video');
    expect(details).toContain('video/mp4');
    expect(details).not.toContain('SECRET-TOKEN-123');
    expect(await popup.locator('body').innerText()).not.toContain('SECRET-TOKEN-123');

    await downloadRow(item);
    const download = await latestDownload(harness);
    expect(download.state).toBe('complete');
    expect(readFileSync(download.filename).equals(original('sample.mp4'))).toBe(true);
  });

  test('identifies media with no extension and a useless MIME type by inspecting its first bytes', async ({ harness }) => {
    const page = await harness.openPage('/pages/untyped.html');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);
    const popup = await harness.openPopup(page);
    await scan(popup);
    const item = row(popup, { status: 'direct' });
    await expect(item).toHaveCount(1);
    await expect(item.locator('.item__meta')).toContainText('MP4 file');
    // The inspection read a few kilobytes, not the file.
    const probes = harness.server.requests.filter((r) => r.path === '/opaque/untyped' && r.range === 'bytes=0-4095');
    expect(probes.length).toBeGreaterThanOrEqual(1);
  });

  test('detects a video inserted after the page was scanned (requirement 3)', async ({ harness }) => {
    const page = await harness.openPage('/pages/dynamic.html?delay=3000');
    const popup = await harness.openPopup(page);
    await scan(popup);
    // Nothing there yet.
    expect(await page.evaluate(() => document.body.dataset.inserted)).toBeUndefined();
    await expect(rows(popup)).toHaveCount(0);
    await expect(popup.locator('#empty-title')).toHaveText('No videos found');

    // The player appears; the popup picks it up without another scan.
    await page.waitForSelector('#late', { state: 'attached' });
    await expect(rows(popup)).toHaveCount(1, { timeout: 15_000 });
    const item = row(popup, { status: 'direct' });
    await expect(item).toHaveCount(1, { timeout: 15_000 });
    await expect(item.locator('.item__meta')).toContainText('sample-b.mp4');

    await downloadRow(item);
    expect(readFileSync((await latestDownload(harness)).filename).equals(original('sample-b.mp4'))).toBe(true);
  });

  test('finds a dynamically inserted video when scanning after it appeared', async ({ harness }) => {
    const page = await harness.openPage('/pages/dynamic.html?delay=200', { waitFor: '#late' });
    await page.waitForFunction(() => (document.getElementById('late') as HTMLVideoElement).readyState >= 1);
    const popup = await harness.openPopup(page);
    await scan(popup);
    await expect(row(popup, { status: 'direct' })).toHaveCount(1);
  });

  test('lists every video on a page with several (requirement 4)', async ({ harness }) => {
    const page = await harness.openPage('/pages/multiple.html');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).every((v) => v.readyState >= 1));
    const popup = await harness.openPopup(page);
    await scan(popup);

    await expect(rows(popup)).toHaveCount(3);
    await expect(row(popup, { status: 'direct' })).toHaveCount(2);
    await expect(row(popup, { status: 'requires-conversion' })).toHaveCount(1);
    const titles = await popup.locator('#list .item__title').allInnerTexts();
    expect(titles.sort()).toEqual(['First clip', 'Second clip', 'Third clip (WebM)']);

    // The summary bar mirrors the list.
    await expect(popup.locator('#summary-legend li')).toHaveCount(2);
    await expect(popup.locator('#summary-legend')).toContainText('2 ready');
    await expect(popup.locator('#summary-legend')).toContainText('1 to convert');
    await expect(popup.locator('#status-line')).toHaveText('3 sources found.');

    // Each row downloads its own file.
    await downloadRow(row(popup, { title: 'Second clip' }));
    expect(readFileSync((await latestDownload(harness)).filename).equals(original('sample-b.mp4'))).toBe(true);
  });

  test('shows a resource once even when several strategies find it (requirement 5)', async ({ harness }) => {
    const page = await harness.openPage('/pages/duplicate.html');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);
    const popup = await harness.openPopup(page);
    await scan(popup);

    await expect(rows(popup)).toHaveCount(1);
    const item = rows(popup).first();
    await expect(item).toHaveAttribute('data-status', 'direct');
    await item.locator('details summary').click();
    const foundBy = await item.locator('.facts').innerText();
    expect(foundBy).toContain('video element');
    expect(foundBy).toContain('page metadata');
    expect(foundBy).toContain('network observation');

    // Scanning again does not duplicate it either.
    await scan(popup);
    await expect(rows(popup)).toHaveCount(1);
  });

  test('finds a video inside a cross-origin iframe when access allows (requirement 8)', async ({ harness }) => {
    const embed = harness.otherServer.url('/pages/embed.html');
    expect(new URL(embed).origin).not.toBe(harness.server.origin);
    const page = await harness.openPage(`/pages/iframe.html?embed=${encodeURIComponent(embed)}`);
    const frame = page.frameLocator('iframe');
    await expect(frame.locator('#v')).toBeAttached();
    await page.frames()[1]!.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);

    const popup = await harness.openPopup(page);
    await scan(popup);
    await expect(rows(popup)).toHaveCount(1);
    const item = row(popup, { status: 'direct', title: 'Embedded clip' });
    await expect(item).toHaveCount(1);
    // The source belongs to the frame's origin, and no "could not scan this frame" row is shown.
    await expect(row(popup, { sourceType: 'frame' })).toHaveCount(0);
    await item.locator('details summary').click();
    expect(await item.locator('.facts').innerText()).toContain(`127.0.0.1:${harness.otherServer.port}/media/sample-b.mp4`);

    await downloadRow(item);
    expect(readFileSync((await latestDownload(harness)).filename).equals(original('sample-b.mp4'))).toBe(true);
  });

  test('explains an empty result', async ({ harness }) => {
    const page = await harness.openPage('/pages/empty.html');
    const popup = await harness.openPopup(page);
    await scan(popup);
    await expect(rows(popup)).toHaveCount(0);
    await expect(popup.locator('#empty-title')).toHaveText('No videos found');
    await expect(popup.locator('#empty-body')).toContainText('start playing it and scan again');
    await expect(popup.locator('#summary')).toBeHidden();
  });

  test('does not offer links that only look like videos', async ({ harness }) => {
    const page = await harness.openPage('/pages/fake.html');
    const popup = await harness.openPopup(page);
    await scan(popup);
    await expect(rows(popup)).toHaveCount(2);
    await expect(row(popup, { status: 'unsupported' })).toHaveCount(2);
    const text = await popup.locator('#list').innerText();
    expect(text).toContain('returns a web page, not a video file');
    expect(text).toContain('not found on the server');
    // No operational download control for sources known to be unsupported.
    await expect(popup.locator('#list button.btn--primary:visible')).toHaveCount(0);
  });

  test('discards results when the tab navigates, and scans the new page cleanly (requirement 15)', async ({ harness }) => {
    const page = await harness.openPage('/pages/direct.html');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);
    const popup = await harness.openPopup(page);
    await scan(popup);
    await expect(rows(popup)).toHaveCount(1);

    await page.goto(harness.server.url('/pages/multiple.html'));
    await expect(rows(popup)).toHaveCount(0);
    await expect(popup.locator('#status-line')).toContainText('The page changed');
    await expect(popup.locator('#page-label')).toContainText('/pages/multiple.html');
    await expect(popup.locator('#scan')).toHaveText('Scan page');

    await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).every((v) => v.readyState >= 1));
    await scan(popup);
    await expect(rows(popup)).toHaveCount(3);
    // Nothing from the first page leaked into the second page's results.
    expect(await popup.locator('#list .item__title').allInnerTexts()).not.toContain('Test card clip');
  });

  test('keeps results when the popup is closed and reopened', async ({ harness }) => {
    const page = await harness.openPage('/pages/multiple.html');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).every((v) => v.readyState >= 1));
    const popup = await harness.openPopup(page);
    await scan(popup);
    await expect(rows(popup)).toHaveCount(3);
    await popup.close();

    const reopened = await harness.openPopup(page);
    await expect(rows(reopened)).toHaveCount(3);
    await expect(reopened.locator('#scan')).toHaveText('Scan again');
  });
});
