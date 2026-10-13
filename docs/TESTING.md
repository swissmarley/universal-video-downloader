# Testing

Nothing in the test suite touches the internet. Media, manifests and pages are local
fixtures served by a small HTTP server that the tests start themselves.

## Running

```bash
npm test
```

Unit and integration tests (Vitest). About two seconds.

```bash
npm run test:e2e
```

Builds `dist/` and `dist-e2e/`, then drives the built extension in Chromium (Playwright).
About half a minute. Set `UVD_HEADED=1` to watch the browser.

```bash
npm run test:all
```

Type check, then everything above.

Requirements beyond `npm install`:

- **Chromium for Playwright.** If it is not installed yet: `npx playwright install chromium`.
  Branded Google Chrome cannot be used, because it no longer loads unpacked extensions
  from the command line.
- **FFmpeg (optional but recommended).** With `ffprobe`/`ffmpeg` on the `PATH`, produced
  files are additionally probed and fully decoded. Without them those extra assertions
  are skipped and only the built-in structural MP4 validation runs.

## Layers

| Layer | Location | What it proves |
| --- | --- | --- |
| Unit | `tests/unit` | Parsers, classification, deduplication, URL policy, filenames, message validation, logging redaction; DOM detectors under happy-dom; the download manager, scan coordinator and request observer against in-memory fakes of the Chrome APIs |
| Integration | `tests/integration` | The real media pipeline under Node: manifests and segments over HTTP, real MP4 output, checked with the structural validator, `ffprobe`, and a full `ffmpeg` decode |
| End-to-end | `tests/e2e` | The built extension in a real browser: injection, messaging, popup UI, offscreen document, OPFS, `chrome.downloads`, and the saved files on disk |

The background components take their Chrome dependencies through constructor injection
(`tests/support/fake-chrome.ts`), so no global mocking is involved and a "service worker
restart" is simulated honestly: a new instance over the same storage and browser state.

## Fixtures

`tests/fixtures/media` is generated from FFmpeg's built-in test sources by
`npm run fixtures` (`scripts/make-fixtures.mjs`), so it contains no third-party content:

| Fixture | Used for |
| --- | --- |
| `sample.mp4`, `sample-b.mp4` | Direct MP4 (H.264 + AAC) |
| `sample.webm`, `sample.mov` | Conversion (VP9 + Opus; H.264 + AAC in QuickTime) |
| `hls-ts/` | HLS, MPEG-TS segments, two muxed variants |
| `hls-fmp4/` | HLS, fragmented MP4, separate audio rendition |
| `dash-timeline/`, `dash-number/` | DASH SegmentTemplate with timeline / with fixed duration |
| `dash-single/` | DASH SegmentList with byte ranges in one file per track |
| `dash-sidx/` | DASH SegmentBase with a `sidx` index (manifest generated from real box offsets) |

`tests/fixtures/manifests` holds hand-written manifests for cases that must be refused:
AES-128 HLS, FairPlay HLS, live HLS, Widevine DASH, live DASH, multi-period DASH, and a
playlist whose segments point into a private network. `tests/fixtures/pages` holds one
small HTML page per scenario.

The fixture server (`tests/support/fixture-server.ts`) supports Range requests and has
switches and routes for awkward servers: paths that answer 403 or 404 on demand, a route
that ignores Range, an extensionless route that only a MIME type identifies, one that
serves media as `application/octet-stream`, and a `.mp4` URL that returns a web page.

## Where each required scenario is tested

| # | Scenario | Unit / integration | End-to-end |
| --- | --- | --- | --- |
| 1 | Direct MP4 scanned and downloaded | `dom-detectors`, `download-manager` | `smoke`: saved file is byte-identical to the source |
| 2 | Opaque URL identified by MIME type | `source-classifier`, `network-and-inspection` | `discovery`: opaque and untyped pages; token never shown |
| 3 | Video inserted after load | `dom-detectors` (watcher, coordinator), `tab-coordinator` (late discoveries) | `discovery`: scan before insertion, row appears by itself |
| 4 | Several videos | `dom-detectors`, `discovery-engine` | `discovery`: three sources, each downloads its own file |
| 5 | Duplicates across strategies | `discovery-engine` (deduplication) | `discovery`: one row, found by three strategies |
| 6 | HLS VOD | `hls-parser`, `stream-remux` (TS, fMP4, variants) | `streams`: valid H.264/AAC MP4, every frame decodes |
| 7 | DASH | `dash-parser`, `stream-remux` (five addressing modes) | `streams`: separate tracks combined into a valid MP4 |
| 8 | Cross-origin iframe | `dom-detectors`, `discovery-engine`, `tab-coordinator` | `discovery`: frame on another origin, video found and downloaded |
| 9 | Protected / unsupported | `hls-parser`, `dash-parser`, `stream-remux`, `network-and-inspection` | `streams`: four refused streams, no download control, no key or segment requested |
| 10 | Invalid and unsafe URLs | `url-utils`, `shared` (messages), `network-and-inspection`, `download-manager` | — |
| 11 | Download failure | `download-manager` (interrupt reasons) | `failures`: 403 after scan and a missing segment; UI stays usable |
| 12 | Large media not buffered | `stream-remux` (60-segment stream: lazy fetching, incremental writes), `download-manager` (direct path never fetches) | — |
| 13 | Service worker restart | `download-manager`, `tab-coordinator`, `network-and-inspection` (observer) | — |
| 14 | Filename sanitisation | `filename-utils` | — |
| 15 | Navigation during scanning | `tab-coordinator` | `discovery`: navigate after a scan, results discarded, new page scans cleanly |

Also covered: cancellation, concurrency limits, out-of-order and stale messages, settings
persistence, log redaction with developer logging on, absence of CSP violations and
console errors, and the production build loading with its minimal permissions.

## Checking that the tests can fail

A suite that always passes proves little. During development six safety-critical
behaviours were deliberately broken one at a time (encryption check, private-network
block, navigation check, URL redaction, DASH DRM check, output validation). Each
mutation made tests fail; the sources were then restored.

## What is not covered by automation

Being explicit about the gaps:

- **The `activeTab` path.** Automation cannot click the toolbar icon, which is what grants
  `activeTab`, nor accept the optional-permission prompt. End-to-end tests therefore run
  against `dist-e2e/`, whose manifest grants site access up front; the code is otherwise
  identical. One test loads the real `dist/` build and checks that it starts, requests no
  host access, and explains the lack of access. Scanning with only `activeTab` must be
  checked by hand (see below).
- **Re-encoding depends on the browser build.** The end-to-end test asks the browser
  whether it has H.264 and AAC encoders. If it does (as on the machine this was developed
  on), WebM is re-encoded and the result is verified with ffprobe and a full decode. If it
  does not, the test instead verifies that the task fails with the precise reason. So on
  a build without those encoders the re-encoding itself is not exercised. Under Node,
  which has no WebCodecs, tests cover that tracks already in H.264/AAC are copied and that
  the missing-codec case is reported.
- **Real websites.** No test depends on one. A one-off manual check during development ran
  the pipeline against public test streams (Mux and Apple HLS, Akamai and DASH-IF DASH,
  a Widevine and a live manifest) with the expected results, but that is not part of the suite.
- **Very large files and long streams** in the browser. The streaming behaviour is asserted
  on a 60-segment stream under Node; multi-gigabyte downloads were not run.
- **Cancellation in the browser.** Covered by unit and integration tests; the fixture
  downloads finish too quickly to cancel reliably in an end-to-end test.

## Manual checklist

After `npm run build`, load `dist/` (see the README) and:

1. On a page with a plain `<video>` (for example `tests/fixtures/pages/direct.html` served
   by any static server), click the icon, **Scan page**, **Download**. A valid MP4 is saved.
2. Without having allowed access to all sites, scan a page whose player streams (HLS or
   DASH). Expect a "Streaming player / Not verified" row that explains what to do.
3. Click **Allow access to all sites**, accept Chrome's prompt, reload the page, start
   playback, scan again. Expect the stream with a quality picker; download it.
4. Scan a page with DRM video. Expect "Can't be downloaded" and no download button.
5. Scan `chrome://extensions`. Expect an explanation that the page cannot be scanned.
6. Start a stream download, close the popup, reopen it. Progress is still shown.
