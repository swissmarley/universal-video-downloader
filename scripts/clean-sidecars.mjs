#!/usr/bin/env node
/**
 * Deletes macOS AppleDouble sidecars ("._name") and .DS_Store files from the project.
 *
 * These appear when the project lives on an exFAT or FAT volume (for example an external
 * SSD): macOS has nowhere else to store extended attributes there. They are harmless but
 * noisy. The build, test and packaging scripts already ignore them; this just tidies up.
 *
 *   npm run clean:sidecars            project files (skips node_modules)
 *   npm run clean:sidecars -- --all   node_modules as well
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeSidecars } from './fs-utils.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const all = process.argv.includes('--all');
const removed = await removeSidecars(root, { skip: all ? ['.git'] : ['node_modules', '.git'] });
console.log(`Removed ${removed} macOS metadata file(s)${all ? '' : ' (node_modules skipped; pass --all to include it)'}.`);
