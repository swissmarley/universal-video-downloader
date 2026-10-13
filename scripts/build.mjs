#!/usr/bin/env node
/**
 * Builds the extension into dist/ (or dist-e2e/ with --e2e).
 *
 *   node scripts/build.mjs          production build, minified
 *   node scripts/build.mjs --dev    unminified with source maps
 *   node scripts/build.mjs --e2e    build for the automated browser tests (see below)
 *
 * The --e2e build is byte-for-byte the same code. Only its manifest differs: site access
 * is granted at install time instead of being requested at runtime, because automated
 * browsers can neither click the toolbar icon (which is what grants activeTab) nor accept
 * a permission prompt.
 */
import { build } from 'esbuild';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyDir, copyFile, exists, listFiles, removeSidecars } from './fs-utils.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const e2e = process.argv.includes('--e2e');
const dev = process.argv.includes('--dev');
const outdir = join(root, e2e ? 'dist-e2e' : 'dist');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

await rm(outdir, { recursive: true, force: true });

const common = {
  bundle: true,
  target: 'chrome116',
  platform: 'browser',
  outdir,
  minify: !dev,
  sourcemap: dev ? 'linked' : false,
  legalComments: 'none',
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production') },
};

// Extension pages and the service worker are ES modules.
await build({
  ...common,
  format: 'esm',
  entryPoints: {
    'background/service-worker': join(root, 'src/background/service-worker.ts'),
    'popup/main': join(root, 'src/popup/main.ts'),
    'options/options': join(root, 'src/options/options.ts'),
    'offscreen/offscreen': join(root, 'src/offscreen/offscreen.ts'),
  },
});

// Content scripts are injected as classic scripts, so this one is a self-contained IIFE.
await build({
  ...common,
  format: 'iife',
  entryPoints: { 'content/content-script': join(root, 'src/content/content-script.ts') },
});

// --- Static files ---------------------------------------------------------------------------
const statics = [
  ['src/popup/index.html', 'popup/index.html'],
  ['src/popup/styles/popup.css', 'popup/styles/popup.css'],
  ['src/options/index.html', 'options/index.html'],
  ['src/options/options.css', 'options/options.css'],
  ['src/offscreen/index.html', 'offscreen/index.html'],
  ['src/styles/tokens.css', 'styles/tokens.css'],
  ['node_modules/@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2', 'fonts/archivo-latin-wdth-normal.woff2'],
  ['node_modules/@fontsource-variable/archivo/files/archivo-latin-ext-wdth-normal.woff2', 'fonts/archivo-latin-ext-wdth-normal.woff2'],
];
for (const [from, to] of statics) await copyFile(join(root, from), join(outdir, to));
await copyDir(join(root, 'public/icons'), join(outdir, 'icons'), (name) => name.endsWith('.png'));

// --- Third-party notices --------------------------------------------------------------------
const notices = [
  'This extension bundles the following third-party works.\n',
  `=== Mediabunny (${JSON.parse(await readFile(join(root, 'node_modules/mediabunny/package.json'), 'utf8')).version}) — media demuxing and muxing ===`,
  'Source code: https://github.com/Vanilagy/mediabunny\n',
  await readFile(join(root, 'node_modules/mediabunny/LICENSE'), 'utf8'),
  '\n=== Archivo — interface typeface ===\n',
  await readFile(join(root, 'node_modules/@fontsource-variable/archivo/LICENSE'), 'utf8'),
];
await writeFile(join(outdir, 'THIRD_PARTY_LICENSES.txt'), notices.join('\n'));

// --- Manifest -------------------------------------------------------------------------------
const manifest = JSON.parse(await readFile(join(root, 'src/manifest.json'), 'utf8'));
manifest.version = pkg.version;
if (e2e) {
  manifest.name += ' (test build)';
  manifest.host_permissions = manifest.optional_host_permissions;
  delete manifest.optional_host_permissions;
}
await writeFile(join(outdir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// --- Sanity checks --------------------------------------------------------------------------
const referenced = [
  manifest.background.service_worker,
  manifest.action.default_popup,
  manifest.options_ui.page,
  'content/content-script.js',
  'offscreen/index.html',
  'offscreen/offscreen.js',
  'popup/main.js',
  'options/options.js',
  ...Object.values(manifest.icons),
];
const missing = [];
for (const file of referenced) {
  if (!(await exists(join(outdir, file)))) missing.push(file);
}
if (missing.length > 0) {
  console.error(`Build is incomplete; missing: ${missing.join(', ')}`);
  if (missing.some((file) => file.startsWith('icons/'))) console.error('Run "npm run icons" to generate the icon PNGs.');
  process.exit(1);
}

// macOS writes "._*" sidecars next to new files on exFAT/FAT volumes; keep them out of the build.
const removed = await removeSidecars(outdir);

const files = await listFiles(outdir);
let total = 0;
for (const file of files) total += (await stat(join(outdir, file))).size;
const label = e2e ? 'test build' : dev ? 'development build' : 'production build';
console.log(`Built ${label}: ${files.length} files, ${(total / 1024).toFixed(0)} KB in ${e2e ? 'dist-e2e' : 'dist'}/${removed ? ` (removed ${removed} macOS sidecar files)` : ''}`);
