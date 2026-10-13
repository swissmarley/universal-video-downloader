import { describe, expect, it } from 'vitest';
import {
  basenameOf,
  checkFetchAllowed,
  extensionOf,
  hashString,
  isPrivateHostname,
  isScannablePageUrl,
  normalizeForDedupe,
  parseHttpUrl,
  redactUrl,
  redactUrlsInText,
  samePage,
} from '../../src/shared/url-utils';

describe('parseHttpUrl — invalid and unsafe URLs are rejected (requirement 10)', () => {
  it.each([
    ['javascript:alert(1)'],
    ['data:video/mp4;base64,AAAA'],
    ['file:///etc/passwd'],
    ['blob:https://example.com/1234'],
    ['chrome://settings'],
    ['chrome-extension://abcdef/popup.html'],
    ['ftp://example.com/video.mp4'],
    ['about:blank'],
    ['//'],
    ['http://'],
    ['not a url'],
    [''],
    ['   '],
  ])('rejects %s', (input) => {
    expect(parseHttpUrl(input)).toBeNull();
  });

  it.each([[null], [undefined], [42], [{}], [['https://example.com']]])('rejects non-string input %j', (input) => {
    expect(parseHttpUrl(input)).toBeNull();
  });

  it('rejects URLs carrying credentials', () => {
    expect(parseHttpUrl('https://user:secret@example.com/video.mp4')).toBeNull();
    expect(parseHttpUrl('https://user@example.com/video.mp4')).toBeNull();
  });

  it('rejects absurdly long URLs', () => {
    expect(parseHttpUrl(`https://example.com/${'a'.repeat(9000)}`)).toBeNull();
  });

  it('accepts http and https and resolves relative references', () => {
    expect(parseHttpUrl('https://example.com/a.mp4')?.href).toBe('https://example.com/a.mp4');
    expect(parseHttpUrl('../media/a.mp4', 'https://example.com/pages/watch.html')?.href).toBe('https://example.com/media/a.mp4');
    expect(parseHttpUrl('  http://example.com/x  ')?.href).toBe('http://example.com/x');
  });

  it('does not let a relative reference smuggle in another scheme', () => {
    expect(parseHttpUrl('javascript:alert(1)', 'https://example.com/')).toBeNull();
    expect(parseHttpUrl('data:text/html,hi', 'https://example.com/')).toBeNull();
  });
});

describe('isPrivateHostname', () => {
  it.each([
    'localhost',
    'LOCALHOST',
    'app.localhost',
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata endpoint
    '100.64.0.1',
    '0.0.0.0',
    '[::1]',
    '::1',
    '[fc00::1]',
    '[fd12:3456::1]',
    '[fe80::1]',
    '[::ffff:7f00:1]', // IPv4-mapped loopback
    'router',
    'nas.local',
    'printer.lan',
    'db.internal',
    'intranet.corp',
  ])('treats %s as private', (host) => {
    expect(isPrivateHostname(host)).toBe(true);
  });

  it.each(['example.com', 'cdn.videos.example.org', '8.8.8.8', '172.32.0.1', '192.169.0.1', '100.128.0.1', '[2606:4700::1111]'])('treats %s as public', (host) => {
    expect(isPrivateHostname(host)).toBe(false);
  });

  it('sees through alternative IPv4 spellings, which the URL parser canonicalises', () => {
    expect(isPrivateHostname(new URL('http://2130706433/').hostname)).toBe(true); // decimal 127.0.0.1
    expect(isPrivateHostname(new URL('http://0x7f.0.0.1/').hostname)).toBe(true); // hex
    expect(isPrivateHostname(new URL('http://0177.0.0.1/').hostname)).toBe(true); // octal
    expect(isPrivateHostname(new URL('http://127.1/').hostname)).toBe(true); // short form
  });
});

describe('checkFetchAllowed — requests are confined to safe, relevant targets (requirement 10)', () => {
  const publicPage = 'https://videos.example.com/watch?v=1';
  const localPage = 'http://localhost:3000/demo.html';

  it('allows public media for a public page', () => {
    expect(checkFetchAllowed('https://cdn.example.net/v/master.m3u8', publicPage)).toMatchObject({ ok: true });
  });

  it.each([
    'http://localhost:8080/admin',
    'http://127.0.0.1/secret',
    'http://192.168.0.1/cgi-bin/config',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:9000/',
    'http://router/status',
  ])('blocks a public page from reaching %s', (target) => {
    expect(checkFetchAllowed(target, publicPage)).toMatchObject({ ok: false, code: 'PRIVATE_NETWORK' });
  });

  it('blocks private targets when the page is unknown', () => {
    expect(checkFetchAllowed('http://127.0.0.1/a.mp4', undefined)).toMatchObject({ ok: false, code: 'PRIVATE_NETWORK' });
  });

  it('lets a local page use local media', () => {
    expect(checkFetchAllowed('http://127.0.0.1:8080/media/a.mp4', localPage)).toMatchObject({ ok: true });
    expect(checkFetchAllowed('http://192.168.1.20/media/a.mp4', localPage)).toMatchObject({ ok: true });
  });

  it('rejects unsafe schemes and malformed input with distinct codes', () => {
    expect(checkFetchAllowed('javascript:alert(1)', publicPage)).toMatchObject({ ok: false, code: 'UNSAFE_URL' });
    expect(checkFetchAllowed('file:///etc/passwd', publicPage)).toMatchObject({ ok: false, code: 'UNSAFE_URL' });
    expect(checkFetchAllowed('blob:https://example.com/abc', publicPage)).toMatchObject({ ok: false, code: 'UNSAFE_URL' });
    expect(checkFetchAllowed('https://user:pw@example.com/a.mp4', publicPage)).toMatchObject({ ok: false, code: 'UNSAFE_URL' });
    expect(checkFetchAllowed('::::', publicPage)).toMatchObject({ ok: false, code: 'INVALID_URL' });
    expect(checkFetchAllowed('/relative/path.mp4', publicPage)).toMatchObject({ ok: false, code: 'INVALID_URL' });
  });
});

describe('redaction', () => {
  it('drops query strings, fragments and credentials', () => {
    expect(redactUrl('https://cdn.example.com/v/clip.mp4?token=SECRET&exp=123#t=5')).toBe('https://cdn.example.com/v/clip.mp4?…');
    expect(redactUrl('https://user:pw@example.com/a.mp4')).toBe('https://example.com/a.mp4');
    expect(redactUrl('https://example.com/a.mp4')).toBe('https://example.com/a.mp4');
  });

  it('never reveals blob or data contents', () => {
    expect(redactUrl('blob:https://example.com/5f3c-uuid')).toBe('blob:…');
    expect(redactUrl('data:text/plain;base64,c2VjcmV0')).toBe('data:…');
    expect(redactUrl('nonsense')).toBe('[invalid url]');
  });

  it('redacts every URL inside free text', () => {
    const text = 'Error fetching https://cdn.example.com/seg1.ts?sig=abc123: 403, retry https://cdn.example.com/seg2.ts?sig=def456';
    const redacted = redactUrlsInText(text);
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('def456');
    expect(redacted).toContain('https://cdn.example.com/seg1.ts?…');
  });
});

describe('normalizeForDedupe', () => {
  it('ignores fragments, cache-busters, byte ranges and parameter order', () => {
    const a = normalizeForDedupe('https://example.com/v.mp4?b=2&a=1#t=10');
    expect(normalizeForDedupe('https://example.com/v.mp4?a=1&b=2')).toBe(a);
    expect(normalizeForDedupe('https://example.com/v.mp4?a=1&b=2&_=1699999')).toBe(a);
    expect(normalizeForDedupe('https://example.com/v.mp4?a=1&b=2&range=0-1000&cb=7')).toBe(a);
    expect(normalizeForDedupe('HTTPS://EXAMPLE.com:443/v.mp4?a=1&b=2')).toBe(a);
  });

  it('keeps meaningful differences apart', () => {
    expect(normalizeForDedupe('https://example.com/watch?id=1')).not.toBe(normalizeForDedupe('https://example.com/watch?id=2'));
    expect(normalizeForDedupe('https://example.com/a/v.mp4')).not.toBe(normalizeForDedupe('https://example.com/b/v.mp4'));
    expect(normalizeForDedupe('https://example.com/v.mp4?quality=720')).not.toBe(normalizeForDedupe('https://example.com/v.mp4?quality=1080'));
  });
});

describe('helpers', () => {
  it('extracts extensions and basenames from the path only', () => {
    expect(extensionOf('https://example.com/a/clip.MP4?x=1.webm')).toBe('mp4');
    expect(extensionOf('https://example.com/a/clip')).toBe('');
    expect(extensionOf('https://example.com/.hidden')).toBe('');
    expect(basenameOf('https://example.com/a/My%20Clip.mp4?token=abc')).toBe('My Clip');
    expect(basenameOf('https://example.com/a/')).toBe('');
  });

  it('compares pages ignoring the fragment', () => {
    expect(samePage('https://example.com/watch?v=1#comments', 'https://example.com/watch?v=1')).toBe(true);
    expect(samePage('https://example.com/watch?v=1', 'https://example.com/watch?v=2')).toBe(false);
    expect(samePage(undefined, 'https://example.com/')).toBe(false);
  });

  it('knows which pages can be scanned', () => {
    expect(isScannablePageUrl('https://example.com/')).toBe(true);
    expect(isScannablePageUrl('chrome://extensions')).toBe(false);
    expect(isScannablePageUrl('chrome-extension://abc/popup.html')).toBe(false);
    expect(isScannablePageUrl('https://chromewebstore.google.com/detail/x')).toBe(false);
    expect(isScannablePageUrl('file:///Users/me/video.html')).toBe(false);
    expect(isScannablePageUrl(undefined)).toBe(false);
  });

  it('hashes deterministically', () => {
    expect(hashString('abc')).toBe(hashString('abc'));
    expect(hashString('abc')).not.toBe(hashString('abd'));
    expect(hashString('')).toMatch(/^[0-9a-f]{16}$/);
  });
});
