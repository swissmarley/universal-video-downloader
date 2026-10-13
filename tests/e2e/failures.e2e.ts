import { downloadRow, expect, PRODUCTION_BUILD_DIR, row, rows, scan, test } from './harness';

test.describe('failures and privacy', () => {
  test('reports a refused download and keeps working (requirement 11)', async ({ harness }) => {
    const page = await harness.openPage('/pages/direct.html');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);
    const popup = await harness.openPopup(page);
    await scan(popup);
    const item = rows(popup).first();

    // The link stops working between the scan and the download (expired token, sign-out…).
    harness.server.forbiddenPaths.add('/media/sample.mp4');
    await downloadRow(item, { expectState: 'failed' });
    await expect(item.locator('.task__stage')).toHaveText('Failed');
    await expect(item.locator('.task__message--error')).toHaveText('The server refused access to this media.');
    await expect(item.locator('.task')).toContainText('Reload the page, start playback, and rescan.');

    // The popup is still alive: the download control is back and a retry succeeds.
    harness.server.forbiddenPaths.clear();
    await expect(item.locator('button.btn--primary')).toBeVisible();
    await item.locator('.task .btn', { hasText: 'Remove' }).click();
    await downloadRow(item);
    await expect(item.locator('.task__stage')).toHaveText('Saved');
  });

  test('reports a stream that can no longer be completed instead of saving a broken file', async ({ harness }) => {
    const page = await harness.openPage('/pages/hls.html', { waitFor: 'body[data-loaded]' });
    const popup = await harness.openPopup(page);
    await scan(popup);
    const item = rows(popup).first();

    harness.server.failPaths.add('/media/hls-ts/v0/seg001.ts');
    await downloadRow(item, { expectState: 'failed' });
    await expect(item.locator('.task__message--error')).toContainText('Part of the stream could not be fetched');
    // No partial file reached the downloads folder.
    expect(await harness.downloads()).toEqual([]);

    // The lower quality is intact and still downloadable.
    await item.locator('.task .btn', { hasText: 'Remove' }).click();
    await downloadRow(item, { format: '90p' });
    await expect(item.locator('.task__stage')).toHaveText('Saved');
  });

  test('never writes signed URL parameters to the console, even with developer logging on', async ({ harness }) => {
    const worker = await harness.serviceWorker();
    await worker.evaluate(() => chrome.storage.local.set({ settings: { debugLogging: true } }));

    const page = await harness.openPage('/pages/opaque.html');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);
    const popup = await harness.openPopup(page);
    await scan(popup);
    await downloadRow(row(popup, { status: 'direct' }));

    const logs = harness.extensionLogs.join('\n');
    // Logging really was on, and really did mention the media address…
    expect(logs).toContain('[UVD:scan]');
    expect(logs).toContain('/opaque/video');
    // …but without its query string.
    expect(logs).not.toContain('SECRET-TOKEN-123');
    expect(logs).not.toContain('token=');
  });

  test('saves settings from the options page and applies them', async ({ harness }) => {
    const options = await harness.context.newPage();
    await options.goto(`chrome-extension://${harness.extensionId}/options/index.html`);
    await expect(options.locator('#preferredQuality')).toHaveValue('highest');
    await options.selectOption('#preferredQuality', 'lowest');
    await expect(options.locator('#saved')).toHaveText('Saved');
    await options.reload();
    await expect(options.locator('#preferredQuality')).toHaveValue('lowest');
    await expect(options.locator('#version')).toHaveText(/^Version \d+\.\d+\.\d+$/);

    // The preference decides which quality is preselected for a stream.
    const page = await harness.openPage('/pages/hls.html', { waitFor: 'body[data-loaded]' });
    const popup = await harness.openPopup(page);
    await scan(popup);
    const selected = await rows(popup).first().locator('select.item__format').evaluate((select: HTMLSelectElement) => select.selectedOptions[0]!.textContent);
    expect(selected).toContain('90p');
  });
});

test.describe('production build (minimal permissions)', () => {
  test.use({ extensionDir: PRODUCTION_BUILD_DIR });

  test('loads, requests no site access up front, and explains what it cannot do without it', async ({ harness }) => {
    const worker = await harness.serviceWorker();
    const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe('Universal Video Downloader');
    expect(manifest.host_permissions ?? []).toEqual([]);
    expect(manifest.optional_host_permissions).toEqual(['*://*/*']);
    expect([...(manifest.permissions ?? [])].sort()).toEqual(['activeTab', 'downloads', 'offscreen', 'scripting', 'storage', 'webRequest']);
    expect(await worker.evaluate(() => chrome.permissions.contains({ origins: ['*://*/*'] }))).toBe(false);

    // Options page: describes the limited access and offers to extend it.
    const options = await harness.context.newPage();
    await options.goto(`chrome-extension://${harness.extensionId}/options/index.html`);
    await expect(options.locator('#access-status')).toHaveText('Access is limited to the tab you use the extension on.');
    await expect(options.locator('#grant')).toBeVisible();
    await expect(options.locator('#revoke')).toBeHidden();

    // Popup: without the toolbar click that grants activeTab (automation cannot perform
    // it), the extension has no access to the page. It must say so rather than fail silently.
    const popup = await harness.context.newPage();
    await popup.goto(`chrome-extension://${harness.extensionId}/popup/index.html`);
    await expect(popup.locator('#scan')).toBeVisible();
    await expect(popup.locator('#access')).toBeVisible();
    await expect(popup.locator('#access')).toContainText('allow access to all sites');
    await popup.click('#scan');
    await expect(popup.locator('#notice-message')).toBeVisible();
    await expect(popup.locator('#notice-message')).toContainText(/does not have access to this page|does not allow extensions/);
    await expect(popup.locator('#scan')).toBeEnabled();
  });
});
