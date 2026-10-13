/**
 * URL handling: validation, private-network checks, redaction and normalisation.
 * All media URLs come from untrusted pages, so nothing here trusts its input.
 */

export const MAX_URL_LENGTH = 8192;

const SAFE_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Parses an http(s) URL, optionally relative to a base. Returns null for anything else:
 * other schemes (javascript:, data:, file:, blob:, chrome:…), embedded credentials,
 * empty hosts, or absurdly long strings.
 */
export function parseHttpUrl(raw: unknown, base?: string): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = base ? new URL(trimmed, base) : new URL(trimmed);
  } catch {
    return null;
  }
  if (!SAFE_PROTOCOLS.has(url.protocol)) return null;
  if (!url.hostname) return null;
  // Never carry credentials inside a URL: they would end up in logs and filenames.
  if (url.username || url.password) return null;
  return url;
}

export function isHttpUrl(raw: unknown): raw is string {
  return parseHttpUrl(raw) !== null;
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map(Number) as [number, number, number, number];
  return octets.every((o) => o <= 255) ? octets : null;
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127) return true; // "this" network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 169 && b === 254) return true; // link-local (cloud metadata lives here)
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0) return true; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast and reserved
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  // IPv4-mapped (::ffff:a.b.c.d is normalised by URL to ::ffff:xxxx:xxxx)
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16);
    const lo = parseInt(mapped[2]!, 16);
    return isPrivateIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) {
    const v4 = parseIpv4(dotted[1]!);
    return v4 ? isPrivateIpv4(v4) : true;
  }
  const first = parseInt(lower.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home', '.corp', '.home.arpa', '.localdomain'];

/**
 * True for loopback, private, link-local and intranet-style hostnames. The WHATWG URL
 * parser has already canonicalised exotic IPv4 spellings (decimal, hex, octal) by the
 * time we see `url.hostname`, so a dotted-quad check is sufficient.
 */
export function isPrivateHostname(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return true;
  if (host === 'localhost') return true;
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  const v4 = parseIpv4(host);
  if (v4) return isPrivateIpv4(v4);
  if (host.includes(':')) return isPrivateIpv6(host);
  // Single-label names ("router", "nas") only resolve on a local network.
  if (!host.includes('.')) return true;
  return false;
}

export type UrlCheck =
  | { ok: true; url: URL }
  | { ok: false; code: 'INVALID_URL' | 'UNSAFE_URL' | 'PRIVATE_NETWORK'; message: string };

/**
 * Decides whether the extension may fetch `target` on behalf of a page at `pageUrl`.
 *
 * - Only http(s) without embedded credentials.
 * - A page on the public internet must not be able to steer the extension (which is not
 *   bound by CORS once it has host access) towards localhost or the user's private
 *   network. Pages that are themselves local may reference local media.
 */
export function checkFetchAllowed(target: string | URL, pageUrl: string | undefined): UrlCheck {
  const raw = typeof target === 'string' ? target : target.href;
  let anyUrl: URL | null = null;
  try {
    anyUrl = new URL(raw);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: 'Not a valid absolute URL.' };
  }
  if (!SAFE_PROTOCOLS.has(anyUrl.protocol)) {
    return { ok: false, code: 'UNSAFE_URL', message: `The "${anyUrl.protocol}" scheme is not allowed.` };
  }
  const url = parseHttpUrl(raw);
  if (!url) {
    return { ok: false, code: 'UNSAFE_URL', message: 'URLs with embedded credentials or without a host are not allowed.' };
  }
  if (isPrivateHostname(url.hostname)) {
    const page = pageUrl ? parseHttpUrl(pageUrl) : null;
    if (!page || !isPrivateHostname(page.hostname)) {
      return { ok: false, code: 'PRIVATE_NETWORK', message: 'Private and local network addresses are blocked for public pages.' };
    }
  }
  return { ok: true, url };
}

/** Removes everything that could carry a secret: credentials, query string and fragment. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol === 'blob:' || url.protocol === 'data:') return `${url.protocol}…`;
    const query = url.search ? '?…' : '';
    return `${url.protocol}//${url.host}${url.pathname}${query}`;
  } catch {
    return '[invalid url]';
  }
}

const URL_IN_TEXT = /\b(?:https?|blob|wss?):\/\/[^\s"'<>)\]]+/gi;

/** Redacts every URL embedded in free text (error messages, log lines). */
export function redactUrlsInText(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => redactUrl(match));
}

export function hostnameOf(raw: string | undefined): string {
  if (!raw) return '';
  try {
    return new URL(raw).hostname;
  } catch {
    return '';
  }
}

export function originOf(raw: string | undefined): string {
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

/** Lower-case file extension of the URL path, without the dot. */
export function extensionOf(raw: string): string {
  try {
    const path = new URL(raw).pathname;
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return '';
    const ext = name.slice(dot + 1).toLowerCase();
    return /^[a-z0-9]{1,8}$/.test(ext) ? ext : '';
  } catch {
    return '';
  }
}

/** Last path segment without its extension, percent-decoded. Never includes the query. */
export function basenameOf(raw: string): string {
  try {
    const path = new URL(raw).pathname;
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    try {
      return decodeURIComponent(stem);
    } catch {
      return stem;
    }
  } catch {
    return '';
  }
}

/** Query parameters that vary between requests for the same resource. */
const VOLATILE_PARAMS = new Set(['_', 'cb', 'cachebust', 'cache_bust', 'cachebuster', 'nocache', 'rnd', 'rand', 'random', 'range', 'bytes', 'bytestart', 'byteend']);

/**
 * Canonical form used to decide whether two observations describe the same resource:
 * no fragment, no cache-busting or byte-range parameters, remaining parameters sorted.
 * Other parameters are kept because many sites address distinct videos through them.
 */
export function normalizeForDedupe(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return raw;
  const kept: [string, string][] = [];
  for (const [key, value] of url.searchParams) {
    if (!VOLATILE_PARAMS.has(key.toLowerCase())) kept.push([key, value]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const query = kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${url.protocol}//${url.host}${url.pathname}${query ? `?${query}` : ''}`;
}

/** Compares two page URLs, ignoring the fragment. */
export function samePage(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const strip = (value: string) => {
    const hash = value.indexOf('#');
    return hash === -1 ? value : value.slice(0, hash);
  };
  return strip(a) === strip(b);
}

/** Small, stable, non-cryptographic hash used for ids (FNV-1a, two passes). */
export function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) ^ (h2 >>> 13);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/** Random id that also works in non-secure contexts (http pages), unlike crypto.randomUUID. */
export function randomId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Pages Chrome never lets extensions script. */
export function isScannablePageUrl(raw: string | undefined): boolean {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  if (url.hostname === 'chromewebstore.google.com') return false;
  if (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore')) return false;
  return true;
}
