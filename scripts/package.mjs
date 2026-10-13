#!/usr/bin/env node
/**
 * Packages dist/ into release/universal-video-downloader-<version>.zip, ready for
 * "Load unpacked" after extraction or for upload to the Chrome Web Store.
 *
 * Run through `npm run package`, which builds first.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exists, listFiles, removeSidecars } from './fs-utils.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
if (!(await exists(join(dist, 'manifest.json')))) {
  console.error('dist/ is missing. Run "npm run build" first.');
  process.exit(1);
}

const { version } = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
const release = join(root, 'release');
const archive = join(release, `universal-video-downloader-${version}.zip`);
await mkdir(release, { recursive: true });
await rm(archive, { force: true });

// Sidecars can reappear after the build (macOS creates them lazily on exFAT/FAT), so
// clean again and pass only real files to the archiver.
await removeSidecars(dist);
const files = await listFiles(dist);

if (process.platform === 'win32') {
  execFileSync('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${dist}\\*' -DestinationPath '${archive}'`], { stdio: 'inherit' });
} else {
  // -X: store no extra file attributes. COPYFILE_DISABLE: no AppleDouble entries on macOS.
  execFileSync('zip', ['-q', '-X', '-9', archive, ...files], { cwd: dist, stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } });
}

await removeSidecars(release);
const size = (await stat(archive)).size;
console.log(`Packaged ${files.length} files into release/universal-video-downloader-${version}.zip (${(size / 1024).toFixed(0)} KB)`);
