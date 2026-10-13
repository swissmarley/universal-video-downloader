#!/usr/bin/env node
/**
 * Renders public/icons/icon.svg to the PNG sizes Chrome needs, using the Chromium that
 * Playwright already provides for the tests (no image tooling to install).
 *
 * Usage: npm run icons
 */
import { chromium } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeSidecars } from './fs-utils.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
const svg = await readFile(join(dir, 'icon.svg'), 'utf8');
const sizes = [16, 32, 48, 128];

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const size of sizes) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
    );
    const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    await writeFile(join(dir, `icon-${size}.png`), png);
    console.log(`icon-${size}.png  ${png.length} bytes`);
  }
} finally {
  await browser.close();
}
await removeSidecars(dir);
