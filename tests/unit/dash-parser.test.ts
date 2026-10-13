import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assessDash } from '../../src/discovery/dash-detector';
import { expandTemplate, looksLikeMpd, parseMpd, parseXsDuration } from '../../src/media/dash-parser';
import { planDashDownload, representationToTrack, selectableRepresentations } from '../../src/media/dash-processor';
import { decodeXmlEntities, parseXml } from '../../src/media/xml';
import { FIXTURES_DIR } from '../support/fixture-server';

const fixture = (path: string) => readFileSync(join(FIXTURES_DIR, path), 'utf8');
const noRange = async () => new Uint8Array(0);
const settings = { preferredQuality: 'highest' as const };

describe('XML parser', () => {
  it('parses elements, attributes, text, CDATA and entities', () => {
    const root = parseXml(`<?xml version="1.0"?>
<!-- comment with <tags> inside -->
<a x="1" y='two &amp; three'>
  <b:child xmlns:b="urn:b" flag="&lt;ok&gt;">text &#65;&#x42;</b:child>
  <empty/>
  <c><![CDATA[raw <data> & more]]></c>
</a>`);
    expect(root.name).toBe('a');
    expect(root.attributes).toEqual({ x: '1', y: 'two & three' });
    expect(root.children.map((c) => c.local)).toEqual(['child', 'empty', 'c']);
    expect(root.children[0]!.name).toBe('b:child');
    expect(root.children[0]!.attributes.flag).toBe('<ok>');
    expect(root.children[0]!.text).toBe('text AB');
    expect(root.children[2]!.text).toBe('raw <data> & more');
  });

  it('handles ">" inside attribute values', () => {
    const root = parseXml('<a expr="x > y" other="1"><b/></a>');
    expect(root.attributes.expr).toBe('x > y');
    expect(root.children).toHaveLength(1);
  });

  it('skips DOCTYPE declarations without expanding entities', () => {
    const bomb = `<?xml version="1.0"?>
<!DOCTYPE lolz [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
]>
<MPD note="&lol2;">&lol2;</MPD>`;
    const root = parseXml(bomb);
    // Custom entities are left as-is, never expanded.
    expect(root.attributes.note).toBe('&lol2;');
    expect(root.text).toBe('&lol2;');
  });

  it('rejects malformed documents', () => {
    for (const bad of ['', 'plain text', '<a><b></a>', '<a>', '<a></b>', '<a/><b/>', '<a><!-- unterminated </a>']) {
      expect(() => parseXml(bad), bad).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
    }
  });

  it('decodes only predefined and numeric entities', () => {
    expect(decodeXmlEntities('&amp;&lt;&gt;&quot;&apos;&#33;&#x21;&unknown;')).toBe('&<>"\'!!&unknown;');
  });
});

describe('MPD primitives', () => {
  it('parses xs:duration values', () => {
    expect(parseXsDuration('PT6.0S')).toBeCloseTo(6);
    expect(parseXsDuration('PT1H2M3.5S')).toBeCloseTo(3723.5);
    expect(parseXsDuration('P0Y0M0DT0H1M0.000S')).toBeCloseTo(60);
    expect(parseXsDuration('P1DT1S')).toBeCloseTo(86401);
    expect(parseXsDuration('PT0S')).toBe(0);
    expect(parseXsDuration('garbage')).toBeUndefined();
    expect(parseXsDuration(undefined)).toBeUndefined();
  });

  it('expands segment templates', () => {
    const vars = { representationId: 'v1', bandwidth: 1500000, number: 7, time: 90000 };
    expect(expandTemplate('chunk-$RepresentationID$-$Number%05d$.m4s', vars)).toBe('chunk-v1-00007.m4s');
    expect(expandTemplate('$Bandwidth$/$Time$.m4s', vars)).toBe('1500000/90000.m4s');
    expect(expandTemplate('price$$-$Number$', vars)).toBe('price$-7');
    expect(expandTemplate('init-$RepresentationID$.mp4', { representationId: 'a', bandwidth: 1 })).toBe('init-a.mp4');
  });

  it('recognises manifests', () => {
    expect(looksLikeMpd(fixture('media/dash-timeline/manifest.mpd'))).toBe(true);
    expect(looksLikeMpd('<html><body>404</body></html>')).toBe(false);
  });
});

describe('manifest parsing (requirement 7)', () => {
  const url = 'https://cdn.example.com/v/42/manifest.mpd';

  it('identifies video and audio representations and their codecs', () => {
    const mpd = parseMpd(fixture('media/dash-timeline/manifest.mpd'), url);
    expect(mpd.type).toBe('static');
    expect(mpd.duration).toBeCloseTo(6);
    expect(mpd.periods).toHaveLength(1);
    const { video, audio } = selectableRepresentations(mpd);
    expect(video).toHaveLength(1);
    expect(audio).toHaveLength(1);
    expect(video[0]).toMatchObject({ id: '0', contentType: 'video', mimeType: 'video/mp4', codecs: 'avc1.4d400c', width: 320, height: 180, bandwidth: 150000, isProtected: false });
    expect(video[0]!.frameRate).toBe(15);
    expect(audio[0]).toMatchObject({ id: '1', contentType: 'audio', mimeType: 'audio/mp4', codecs: 'mp4a.40.2' });
  });

  it('expands SegmentTemplate with a timeline, including repeats', async () => {
    const mpd = parseMpd(fixture('media/dash-timeline/manifest.mpd'), url);
    const { video, audio } = selectableRepresentations(mpd);
    const videoTrack = await representationToTrack(video[0]!, mpd.periods[0]!, { pageUrl: url, fetchRange: noRange });
    expect(videoTrack.segments.map((s) => s.url)).toEqual([
      'https://cdn.example.com/v/42/chunk-stream0-00001.m4s',
      'https://cdn.example.com/v/42/chunk-stream0-00002.m4s',
      'https://cdn.example.com/v/42/chunk-stream0-00003.m4s',
    ]);
    expect(videoTrack.segments[0]!.init?.url).toBe('https://cdn.example.com/v/42/init-stream0.m4s');
    expect(videoTrack.segments.every((s) => s.duration === 2)).toBe(true);
    const audioTrack = await representationToTrack(audio[0]!, mpd.periods[0]!, { pageUrl: url, fetchRange: noRange });
    expect(audioTrack.segments).toHaveLength(4);
    expect(audioTrack.segments[0]!.duration).toBeCloseTo(82944 / 44100);
  });

  it('expands SegmentTemplate with a fixed duration from the period length', async () => {
    const mpd = parseMpd(fixture('media/dash-number/manifest.mpd'), url);
    const { video } = selectableRepresentations(mpd);
    const track = await representationToTrack(video[0]!, mpd.periods[0]!, { pageUrl: url, fetchRange: noRange, presentationDuration: mpd.duration });
    expect(track.segments).toHaveLength(3);
    expect(track.segments[2]!.url).toBe('https://cdn.example.com/v/42/chunk-stream0-00003.m4s');
  });

  it('expands $Time$ addressing and "repeat to the end" timelines', async () => {
    const mpd = parseMpd(
      `<MPD type="static" mediaPresentationDuration="PT10S"><Period>
        <AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1" width="640" height="360">
          <SegmentTemplate timescale="1000" media="t/$Time$.m4s" initialization="t/init.mp4">
            <SegmentTimeline><S t="500" d="2000" r="-1"/></SegmentTimeline>
          </SegmentTemplate>
        </Representation></AdaptationSet></Period></MPD>`,
      url,
    );
    const rep = selectableRepresentations(mpd).video[0]!;
    const track = await representationToTrack(rep, mpd.periods[0]!, { pageUrl: url, fetchRange: noRange, presentationDuration: mpd.duration });
    expect(track.segments.map((s) => s.url.split('/').pop())).toEqual(['500.m4s', '2500.m4s', '4500.m4s', '6500.m4s', '8500.m4s']);
  });

  it('reads SegmentList with byte ranges in a single file', async () => {
    const mpd = parseMpd(fixture('media/dash-single/manifest.mpd'), url);
    const rep = selectableRepresentations(mpd).video[0]!;
    expect(rep.baseUrl).toBe('https://cdn.example.com/v/42/manifest-stream0.mp4');
    const track = await representationToTrack(rep, mpd.periods[0]!, { pageUrl: url, fetchRange: noRange });
    expect(track.segments).toHaveLength(3);
    expect(track.segments[0]).toMatchObject({ url: rep.baseUrl, byteRange: { offset: 792, length: 31567 } });
    expect(track.segments[0]!.init).toEqual({ url: rep.baseUrl, byteRange: { offset: 0, length: 792 } });
  });

  it('inherits BaseURL and segment information down the hierarchy', () => {
    const mpd = parseMpd(
      `<MPD type="static" mediaPresentationDuration="PT4S">
        <BaseURL>https://media.example.org/root/</BaseURL>
        <Period>
          <BaseURL>period1/</BaseURL>
          <SegmentTemplate timescale="90000" startNumber="5"/>
          <AdaptationSet contentType="video" mimeType="video/mp4" width="1280" height="720">
            <SegmentTemplate duration="180000" media="$RepresentationID$/$Number$.m4s"/>
            <Representation id="hd" bandwidth="3000000"><BaseURL>hd/</BaseURL></Representation>
            <Representation id="sd" bandwidth="1000000" width="640" height="360">
              <SegmentTemplate initialization="sd-init.mp4"/>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`,
      url,
    );
    const [hd, sd] = selectableRepresentations(mpd).video;
    expect(hd!.baseUrl).toBe('https://media.example.org/root/period1/hd/');
    expect(sd!.baseUrl).toBe('https://media.example.org/root/period1/');
    expect(hd).toMatchObject({ width: 1280, height: 720 });
    expect(sd).toMatchObject({ width: 640, height: 360 });
    if (hd!.addressing.type !== 'template' || sd!.addressing.type !== 'template') throw new Error('expected templates');
    expect(hd!.addressing.template).toMatchObject({ timescale: 90000, startNumber: 5, duration: 180000, media: '$RepresentationID$/$Number$.m4s' });
    expect(sd!.addressing.template.initialization).toBe('sd-init.mp4');
    expect(hd!.addressing.template.initialization).toBeUndefined();
  });

  it('rejects documents that are not manifests', () => {
    expect(() => parseMpd('<html><body>nope</body></html>', url)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
    expect(() => parseMpd('<MPD type="static"></MPD>', url)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
    expect(() => parseMpd('not xml at all', url)).toThrowError(expect.objectContaining({ code: 'MALFORMED_MANIFEST' }));
  });

  it('refuses segment addresses that point into a private network', async () => {
    const mpd = parseMpd(
      `<MPD type="static" mediaPresentationDuration="PT4S"><BaseURL>http://192.168.0.10/</BaseURL><Period>
        <AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1">
          <SegmentTemplate timescale="1" duration="2" media="seg-$Number$.m4s"/>
        </Representation></AdaptationSet></Period></MPD>`,
      url,
    );
    await expect(planDashDownload({ manifest: mpd, pageUrl: 'https://public.example.com/watch', preferredQuality: 'highest', fetchRange: noRange })).rejects.toMatchObject({
      code: 'PRIVATE_NETWORK',
    });
  });
});

describe('assessment (requirements 7 and 9)', () => {
  const url = 'http://127.0.0.1/manifests/x.mpd';

  it('evaluates an unencrypted stream as assemblable into MP4', () => {
    const assessment = assessDash(parseMpd(fixture('media/dash-timeline/manifest.mpd'), url), settings);
    expect(assessment.downloadability).toBe('requires-assembly');
    expect(assessment.formats).toHaveLength(1);
    expect(assessment.formats[0]).toMatchObject({ kind: 'stream', extension: 'mp4', height: 180, dashVideoId: '0', dashAudioId: '1' });
    expect(assessment.duration).toBeCloseTo(6);
  });

  it('reports DRM-protected streams as unsupported and names the reason', () => {
    const mpd = parseMpd(fixture('manifests/dash-drm.mpd'), url);
    expect(mpd.isProtected).toBe(true);
    const rep = selectableRepresentations(mpd).video[0]!;
    expect(rep.protectionSchemes).toContain('urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed');
    const assessment = assessDash(mpd, settings);
    expect(assessment.downloadability).toBe('unsupported');
    expect(assessment.formats).toEqual([]);
    expect(assessment.isProtected).toBe(true);
    expect(assessment.reason).toMatch(/DRM/);
  });

  it('reports live and multi-period manifests as unsupported', () => {
    const live = assessDash(parseMpd(fixture('manifests/dash-live.mpd'), url), settings);
    expect(live).toMatchObject({ downloadability: 'unsupported', isLive: true });
    const multi = assessDash(parseMpd(fixture('manifests/dash-multiperiod.mpd'), url), settings);
    expect(multi.downloadability).toBe('unsupported');
    expect(multi.reason).toMatch(/2 periods/);
  });

  it('reports WebM-only streams as unsupported rather than pretending', () => {
    const mpd = parseMpd(
      `<MPD type="static" mediaPresentationDuration="PT4S"><Period>
        <AdaptationSet mimeType="video/webm"><Representation id="v" bandwidth="1" codecs="vp9"><BaseURL>v.webm</BaseURL></Representation></AdaptationSet>
        </Period></MPD>`,
      url,
    );
    const assessment = assessDash(mpd, settings);
    expect(assessment.downloadability).toBe('unsupported');
    expect(assessment.reason).toMatch(/WebM/);
  });

  it('offers only the clear tracks when some are protected', () => {
    const mpd = parseMpd(
      `<MPD type="static" mediaPresentationDuration="PT4S"><Period>
        <AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/>
          <Representation id="locked" bandwidth="5" height="1080" width="1920"><BaseURL>locked.mp4</BaseURL></Representation></AdaptationSet>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="open" bandwidth="2" height="480" width="854"><BaseURL>open.mp4</BaseURL></Representation></AdaptationSet>
        </Period></MPD>`,
      url,
    );
    const assessment = assessDash(mpd, settings);
    expect(assessment.downloadability).toBe('requires-assembly');
    expect(assessment.formats.map((f) => f.dashVideoId)).toEqual(['open']);
    expect(assessment.warnings.join(' ')).toMatch(/DRM-protected/);
    // Single-file tracks are children of the stream and must not be listed on their own.
    expect(assessment.childUrls).toEqual(['http://127.0.0.1/manifests/locked.mp4', 'http://127.0.0.1/manifests/open.mp4']);
  });
});
