/**
 * Filename construction. Titles come from web pages and are untrusted: they may contain
 * path separators, control characters, bidi overrides or nothing at all.
 */

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

// Control characters, zero-width characters and bidirectional overrides, as code point
// ranges. Bidi overrides are stripped because they can disguise a file's real extension
// ("gpj.exe" tricks). Written as numbers so no invisible character ever sits in this file.
const INVISIBLE_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f], // C0 controls
  [0x007f, 0x009f], // DEL and C1 controls
  [0x00ad, 0x00ad], // soft hyphen
  [0x061c, 0x061c], // Arabic letter mark
  [0x200b, 0x200f], // zero-width space/joiners, LRM, RLM
  [0x2028, 0x202e], // line/paragraph separators, bidi embeddings and overrides
  [0x2060, 0x206f], // word joiner, invisible operators, bidi isolates
  [0xfeff, 0xfeff], // byte order mark
  [0xfff9, 0xfffb], // interlinear annotation controls
];

function stripInvisible(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (!INVISIBLE_RANGES.some(([from, to]) => code >= from && code <= to)) out += char;
  }
  return out;
}

/** Characters that are path separators or reserved on Windows, macOS or Linux. */
const RESERVED = /[\\/:*?"<>|]/g;

const DEFAULT_MAX_CHARS = 100;
const MAX_BYTES = 180;

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Turns arbitrary text into a single safe path component (no extension handling).
 * Unicode letters are preserved so non-Latin titles stay readable.
 */
export function sanitizeFilenamePart(input: string, maxChars: number = DEFAULT_MAX_CHARS): string {
  let value = typeof input === 'string' ? input : '';
  value = value.normalize('NFKC');
  // Line breaks and tabs separate words; other control characters are simply dropped.
  value = value.replace(/[\t\n\r\f\v]+/g, ' ');
  value = stripInvisible(value);
  value = value.replace(RESERVED, ' ');
  value = value.replace(/\s+/g, ' ').trim();
  // No leading dots (hidden files, "..") and no trailing dots or spaces (invalid on Windows).
  value = value.replace(/^[.\s~]+/, '').replace(/[.\s]+$/, '');
  value = value.replace(/\.{2,}/g, '.');
  value = value.replace(/ /g, '_').replace(/_+/g, '_');

  let chars = Array.from(value);
  if (chars.length > maxChars) chars = chars.slice(0, maxChars);
  while (chars.length > 0 && utf8Length(chars.join('')) > MAX_BYTES) chars.pop();
  value = chars.join('').replace(/[._\s]+$/, '').replace(/^_+/, '');

  if (WINDOWS_RESERVED.test(value)) value = `_${value}`;
  return value;
}

export function sanitizeExtension(extension: string): string {
  const cleaned = extension.toLowerCase().replace(/[^a-z0-9]/g, '');
  return cleaned.slice(0, 5);
}

export interface FilenameParts {
  title: string;
  /** Output extension without the dot. */
  extension: string;
  height?: number;
  includeResolution?: boolean;
  fallback?: string;
}

/**
 * Builds a download filename such as `example_video_1080p.mp4`.
 * Never includes query strings or tokens: callers pass a title, not a URL.
 */
export function buildFilename(parts: FilenameParts): string {
  const extension = sanitizeExtension(parts.extension);
  const suffix = parts.includeResolution !== false && parts.height && parts.height > 0 ? `_${Math.round(parts.height)}p` : '';
  const reserved = suffix.length + (extension ? extension.length + 1 : 0);
  let base = sanitizeFilenamePart(parts.title, DEFAULT_MAX_CHARS - reserved);
  if (!base) base = sanitizeFilenamePart(parts.fallback ?? '', DEFAULT_MAX_CHARS - reserved);
  if (!base) base = 'video';
  // Avoid "clip.mp4.mp4" when the title already ends with the extension.
  if (extension && base.toLowerCase().endsWith(`.${extension}`)) {
    base = base.slice(0, -(extension.length + 1)) || 'video';
  }
  return extension ? `${base}${suffix}.${extension}` : `${base}${suffix}`;
}
