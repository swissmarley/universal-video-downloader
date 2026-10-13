/**
 * File helpers shared by the build scripts.
 *
 * macOS stores extended attributes on exFAT/FAT volumes as AppleDouble "._name" sidecar
 * files, one next to nearly every real file. They are binary junk: they must not be
 * copied into the extension, zipped into a release or picked up by globs. Everything here
 * skips them, and {@link removeSidecars} deletes them from a directory tree.
 */
import { cp, mkdir, readdir, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const isJunk = (name) => name.startsWith('._') || name === '.DS_Store' || name === '.AppleDouble';

/** Copies one file, creating the destination directory. */
export async function copyFile(from, to) {
  await mkdir(dirname(to), { recursive: true });
  await cp(from, to);
}

/** Recursively copies a directory, skipping macOS metadata files. */
export async function copyDir(from, to, filter = () => true) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (isJunk(entry.name)) continue;
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) await copyDir(source, target, filter);
    else if (filter(entry.name)) await cp(source, target);
  }
}

/** Deletes AppleDouble sidecars and .DS_Store files below `dir`. Returns how many were removed. */
export async function removeSidecars(dir, { skip = [] } = {}) {
  let removed = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skip.includes(entry.name)) continue;
      if (entry.name === '.AppleDouble') {
        await rm(full, { recursive: true, force: true });
        removed++;
      } else {
        removed += await removeSidecars(full, { skip });
      }
    } else if (isJunk(entry.name)) {
      await unlink(full).catch(() => {});
      removed++;
    }
  }
  return removed;
}

/** Lists every real file below `dir`, relative to it. */
export async function listFiles(dir, prefix = '') {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (isJunk(entry.name)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listFiles(join(dir, entry.name), relative)));
    else files.push(relative);
  }
  return files;
}

export async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
