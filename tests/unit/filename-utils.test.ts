import { describe, expect, it } from 'vitest';
import { buildFilename, sanitizeExtension, sanitizeFilenamePart } from '../../src/shared/filename-utils';

/** Builds a string from code points, so no invisible character has to live in this file. */
const cp = (...codes: number[]) => String.fromCodePoint(...codes);

describe('filename sanitisation (requirement 14)', () => {
  it('produces the documented shape', () => {
    expect(buildFilename({ title: 'Example Video', extension: 'mp4', height: 1080 })).toBe('Example_Video_1080p.mp4');
  });

  it('removes path separators so a title cannot escape the download folder', () => {
    expect(sanitizeFilenamePart('../../etc/passwd')).toBe('etc_passwd');
    expect(sanitizeFilenamePart('..\\..\\Windows\\System32')).toBe('Windows_System32');
    expect(sanitizeFilenamePart('a/b\\c:d')).toBe('a_b_c_d');
    const name = buildFilename({ title: '/abs/olute/../path', extension: 'mp4' });
    expect(name).not.toMatch(/[\\/]/);
    expect(name).not.toContain('..');
  });

  it('removes characters that are reserved on common filesystems', () => {
    expect(sanitizeFilenamePart('What? A "Great" <Video> | Part*1')).toBe('What_A_Great_Video_Part_1');
  });

  it('strips control characters', () => {
    const dirty = `Title${cp(0x00)}with${cp(0x07)}control${cp(0x1b)}[31mchars${cp(0x7f)}`;
    const clean = sanitizeFilenamePart(dirty);
    expect(clean).toBe('Titlewithcontrol[31mchars');
    for (const char of clean) expect(char.codePointAt(0)!).toBeGreaterThan(0x1f);
  });

  it('treats line breaks and tabs as word separators', () => {
    expect(sanitizeFilenamePart('Line one\nLine two\tTabbed\r\nEnd')).toBe('Line_one_Line_two_Tabbed_End');
  });

  it('strips bidirectional overrides that could disguise the extension', () => {
    // "invoice" + RIGHT-TO-LEFT OVERRIDE + "4pm.exe" renders as "invoiceexe.mp4".
    const spoofed = `invoice${cp(0x202e)}4pm.exe`;
    const clean = sanitizeFilenamePart(spoofed);
    expect(clean).toBe('invoice4pm.exe');
    expect(Array.from(clean).some((c) => c.codePointAt(0) === 0x202e)).toBe(false);
  });

  it('strips zero-width characters and byte order marks', () => {
    const dirty = `${cp(0xfeff)}Hid${cp(0x200b)}den${cp(0x200d)} ${cp(0x2060)}text`;
    expect(sanitizeFilenamePart(dirty)).toBe('Hidden_text');
  });

  it('falls back for empty or unusable titles', () => {
    expect(buildFilename({ title: '', extension: 'mp4' })).toBe('video.mp4');
    expect(buildFilename({ title: '   ', extension: 'mp4' })).toBe('video.mp4');
    expect(buildFilename({ title: '///', extension: 'mp4' })).toBe('video.mp4');
    expect(buildFilename({ title: '...', extension: 'mp4' })).toBe('video.mp4');
    expect(buildFilename({ title: cp(0x200b, 0x200c), extension: 'mp4' })).toBe('video.mp4');
    expect(buildFilename({ title: '', extension: 'mp4', fallback: 'clip 7' })).toBe('clip_7.mp4');
  });

  it('keeps unusual but legitimate Unicode readable', () => {
    expect(buildFilename({ title: '東京の夜 – 公式ビデオ', extension: 'mp4' })).toBe('東京の夜_–_公式ビデオ.mp4');
    expect(buildFilename({ title: 'Été à Zürich: une journée', extension: 'mp4' })).toBe('Été_à_Zürich_une_journée.mp4');
    expect(buildFilename({ title: 'مرحبا بالعالم', extension: 'mp4' })).toBe('مرحبا_بالعالم.mp4');
    expect(buildFilename({ title: 'Launch 🚀 day', extension: 'mp4' })).toBe('Launch_🚀_day.mp4');
  });

  it('normalises compatibility forms so lookalike separators cannot slip through', () => {
    // FULLWIDTH SOLIDUS and FULLWIDTH COLON normalise to "/" and ":" under NFKC.
    const tricky = `a${cp(0xff0f)}b${cp(0xff1a)}c`;
    expect(sanitizeFilenamePart(tricky)).toBe('a_b_c');
  });

  it('avoids hidden files, trailing dots and Windows device names', () => {
    expect(sanitizeFilenamePart('.htaccess')).toBe('htaccess');
    expect(sanitizeFilenamePart('name. . .')).toBe('name');
    expect(sanitizeFilenamePart('~temp')).toBe('temp');
    expect(sanitizeFilenamePart('CON')).toBe('_CON');
    expect(sanitizeFilenamePart('nul')).toBe('_nul');
    expect(sanitizeFilenamePart('COM1')).toBe('_COM1');
    expect(sanitizeFilenamePart('console')).toBe('console');
  });

  it('limits length by characters and by UTF-8 bytes without splitting a character', () => {
    const long = buildFilename({ title: 'x'.repeat(500), extension: 'mp4', height: 720 });
    expect(Array.from(long).length).toBeLessThanOrEqual(100);
    expect(long.endsWith('_720p.mp4')).toBe(true);

    const wide = buildFilename({ title: '漢'.repeat(300), extension: 'mp4' });
    expect(new TextEncoder().encode(wide).length).toBeLessThanOrEqual(190);
    expect(wide).toMatch(/^漢+\.mp4$/);

    const emoji = sanitizeFilenamePart('🎬'.repeat(200));
    expect(emoji).toMatch(/^(🎬)+$/u);
  });

  it('never lets a token or query string reach the name', () => {
    // Callers pass titles, but a page can set its title to a URL.
    const name = buildFilename({ title: 'https://cdn.example.com/v.mp4?token=SECRET&sig=abc', extension: 'mp4' });
    expect(name).not.toMatch(/[?:/]/);
    expect(name.endsWith('.mp4')).toBe(true);
  });

  it('handles extensions safely', () => {
    expect(sanitizeExtension('MP4')).toBe('mp4');
    expect(sanitizeExtension('../sh')).toBe('sh');
    expect(sanitizeExtension('mp4;rm -rf')).toBe('mp4rm');
    expect(buildFilename({ title: 'clip.mp4', extension: 'mp4' })).toBe('clip.mp4');
    expect(buildFilename({ title: 'clip', extension: '' })).toBe('clip');
  });

  it('can leave the resolution out', () => {
    expect(buildFilename({ title: 'clip', extension: 'mp4', height: 1080, includeResolution: false })).toBe('clip.mp4');
    expect(buildFilename({ title: 'clip', extension: 'mp4', height: 0 })).toBe('clip.mp4');
  });
});
