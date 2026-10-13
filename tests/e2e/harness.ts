/**
 * Playwright harness: launches Chromium with the extension loaded, starts two fixture
 * servers (two origins, for cross-origin iframe tests) and offers helpers for driving the
 * popup and inspecting what was actually downloaded.
 *
 * The popup cannot be opened from the toolbar by automation, so the popup page is opened
 * in a tab with `?tabId=<target>`; it is the same page and code as the real popup.
 */
import { test as base, chromium, expect, type BrowserContext, type Locator, type Page, type Worker } from '@playwright/test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer, type FixtureServer } from '../support/fixture-server';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Test build: identical code, but site access is granted in the manifest. */
export const TEST_BUILD_DIR = join(ROOT, 'dist-e2e');
/** The real production build, with its minimal default permissions. */
export const PRODUCTION_BUILD_DIR = join(ROOT, 'dist');

export interface DownloadRecord {
  id: number;
  state: string;
  filename: string;
  mime: string;
  fileSize: number;
  error?: string;
  exists: boolean;
}

export interface Harness {
  context: BrowserContext;
  extensionId: string;
  server: FixtureServer;
  /** A second origin (same files, different port). */
  otherServer: FixtureServer;
  serviceWorker(): Promise<Worker>;
  /** Opens a fixture page and waits for it to load. */
  openPage(path: string, options?: { waitFor?: string }): Promise<Page>;
  /** Opens the popup UI targeting `page`'s tab. */
  openPopup(page: Page): Promise<Page>;
  /** Everything chrome.downloads knows about. */
  downloads(): Promise<DownloadRecord[]>;
  /** Console output of the extension's service worker and pages, for leak checks. */
  extensionLogs: string[];
  /** Console errors, uncaught exceptions and CSP violations raised in extension contexts. */
  extensionErrors: string[];
}

export const test = base.extend<{ harness: Harness; extensionDir: string }>({
  extensionDir: [TEST_BUILD_DIR, { option: true }],
  harness: async ({ extensionDir }, use) => {
    const EXTENSION_DIR = extensionDir;
    if (!existsSync(join(EXTENSION_DIR, 'manifest.json'))) {
      throw new Error(`${EXTENSION_DIR} is missing. Run "npm run test:e2e", which builds both dist/ and dist-e2e/ first.`);
    }
    const profile = mkdtempSync(join(tmpdir(), 'uvd-e2e-profile-'));
    const downloadsPath = mkdtempSync(join(tmpdir(), 'uvd-e2e-downloads-'));
    const [server, otherServer] = await Promise.all([startFixtureServer(), startFixtureServer()]);

    const context = await chromium.launchPersistentContext(profile, {
      // The bundled Chromium (not branded Chrome) can load unpacked extensions, also headless.
      channel: 'chromium',
      headless: !process.env.UVD_HEADED,
      acceptDownloads: true,
      downloadsPath,
      args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`, '--autoplay-policy=no-user-gesture-required'],
    });

    const extensionLogs: string[] = [];
    const extensionErrors: string[] = [];
    const track = (worker: Worker) =>
      worker.on('console', (message) => {
        extensionLogs.push(message.text());
        if (message.type() === 'error') extensionErrors.push(`service worker: ${message.text()}`);
      });
    context.serviceWorkers().forEach(track);
    context.on('serviceworker', track);
    context.on('page', (page) => {
      const isExtensionPage = () => page.url().startsWith('chrome-extension://');
      page.on('console', (message) => {
        if (!isExtensionPage()) return;
        extensionLogs.push(message.text());
        if (message.type() === 'error') extensionErrors.push(`${new URL(page.url()).pathname}: ${message.text()}`);
      });
      page.on('pageerror', (error) => {
        if (isExtensionPage()) extensionErrors.push(`${new URL(page.url()).pathname}: uncaught ${error.message}`);
      });
    });

    const serviceWorker = async (): Promise<Worker> => {
      const existing = context.serviceWorkers().find((worker) => worker.url().includes('service-worker.js'));
      return existing ?? (await context.waitForEvent('serviceworker', { timeout: 15_000 }));
    };
    const extensionId = new URL((await serviceWorker()).url()).host;

    const harness: Harness = {
      context,
      extensionId,
      server,
      otherServer,
      serviceWorker,
      extensionLogs,
      extensionErrors,
      async openPage(path, options = {}) {
        const page = await context.newPage();
        await page.goto(path.startsWith('http') ? path : server.url(path));
        if (options.waitFor) await page.waitForSelector(options.waitFor, { state: 'attached' });
        return page;
      },
      async openPopup(page) {
        const worker = await serviceWorker();
        const tabId = await worker.evaluate(async (url) => {
          const tabs = await chrome.tabs.query({});
          return tabs.find((tab) => tab.url === url)?.id ?? null;
        }, page.url());
        if (tabId === null) throw new Error(`No tab found for ${page.url()}`);
        const popup = await context.newPage();
        await popup.goto(`chrome-extension://${extensionId}/popup/index.html?tabId=${tabId}`);
        await popup.waitForSelector('#scan');
        return popup;
      },
      async downloads() {
        const worker = await serviceWorker();
        return worker.evaluate(async () => {
          const items = await chrome.downloads.search({});
          return items.map((item) => ({
            id: item.id,
            state: item.state,
            filename: item.filename,
            mime: item.mime,
            fileSize: item.fileSize,
            error: item.error,
            exists: item.exists,
          }));
        });
      },
    };

    await use(harness);

    await context.close();
    await Promise.all([server.close(), otherServer.close()]);
    rmSync(profile, { recursive: true, force: true });
    rmSync(downloadsPath, { recursive: true, force: true });
  },
});

export { expect };

/** Clicks Scan and waits until the scan has finished (button enabled again). */
export async function scan(popup: Page): Promise<void> {
  await popup.click('#scan');
  await expect(popup.locator('#scan')).toHaveText('Scan again', { timeout: 30_000 });
}

export function rows(popup: Page): Locator {
  return popup.locator('#list > .item');
}

/** The row whose source type and status match. */
export function row(popup: Page, filter: { status?: string; sourceType?: string; title?: string | RegExp }): Locator {
  let selector = '#list > .item';
  if (filter.status) selector += `[data-status="${filter.status}"]`;
  if (filter.sourceType) selector += `[data-source-type="${filter.sourceType}"]`;
  const locator = popup.locator(selector);
  return filter.title ? locator.filter({ has: popup.locator('.item__title', { hasText: filter.title }) }) : locator;
}

/** Starts the download on a row and waits for its task to reach a final state. */
export async function downloadRow(item: Locator, options: { format?: string | RegExp; expectState?: string; timeout?: number } = {}): Promise<void> {
  if (options.format) {
    const select = item.locator('select.item__format');
    const values = await select.locator('option').evaluateAll((nodes) => nodes.map((node) => ({ value: (node as HTMLOptionElement).value, label: node.textContent ?? '' })));
    const match = values.find((option) => (typeof options.format === 'string' ? option.label.includes(options.format) : options.format!.test(option.label)));
    if (!match) throw new Error(`No format matching ${String(options.format)} among: ${values.map((v) => v.label).join(' | ')}`);
    await select.selectOption(match.value);
  }
  await item.locator('button.btn--primary').click();
  await expect(item.locator('.task')).toHaveAttribute('data-state', options.expectState ?? 'completed', { timeout: options.timeout ?? 45_000 });
}

/** The most recent download known to the browser, once it has finished. */
export async function latestDownload(harness: Harness): Promise<DownloadRecord> {
  let record: DownloadRecord | undefined;
  await expect
    .poll(
      async () => {
        const all = await harness.downloads();
        record = all.sort((a, b) => b.id - a.id)[0];
        return record?.state;
      },
      { timeout: 20_000 },
    )
    .toMatch(/complete|interrupted/);
  return record!;
}
