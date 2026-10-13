# Universal Video Downloader

A Chrome extension (Manifest V3) that finds the videos on a web page and downloads
accessible ones as valid MP4 files when that is technically possible.

**What it will not do.** Not every video shown in a browser can be saved. This extension
does not bypass DRM, does not decrypt encrypted streams, does not get around sign-ins,
paywalls or CAPTCHAs, and does not record live streams. When a video cannot be
downloaded, it says so and says why. You are responsible for complying with copyright
law and the terms of the sites you use.

## Quick start

Requirements: Node.js 20 or newer, and Chrome 116 or newer.

```bash
npm install
```

```bash
npm run build
```

Then load it into Chrome:

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked**.
4. Select the generated `dist/` directory in this project.
5. Pin the extension from the puzzle-piece menu so its icon is visible.

After changing the code, run `npm run build` again and click the reload arrow on the
extension's card in `chrome://extensions`. Reload any open tab you want to scan, too.

## Using it

1. Open a page with a video. If it has a play button, press it: many players only load
   the video once playback starts.
2. Click the extension icon, then **Scan page**.
3. Each source found is listed with what can be done with it. Pick a format if several
   are offered and click **Download**.
4. Progress is shown in the row. **Show in folder** reveals the finished file.

The popup can be closed while a download runs; reopen it to see the state.

### What the statuses mean

| Status | Meaning | What happens on download |
| --- | --- | --- |
| Ready to download | A complete MP4 file | The browser downloads it unchanged |
| Stream, assembled into MP4 | An HLS or DASH stream | Segments are fetched and remuxed into one MP4, without re-encoding |
| Other format, can be converted | A complete WebM, MOV, MKV… file | Your choice: repackaged as MP4 with its original codecs (fast, lossless); re-encoded to H.264 + AAC so it plays everywhere (slower, slightly lossy); or downloaded in its original format |
| Not verified | Looks like a video but could not be confirmed | You may try downloading it as-is |
| Can't be downloaded | DRM, encryption, live stream, unreachable or not actually a video | No download is offered; the reason is shown |

## What is supported

| Source | Detection | Download |
| --- | --- | --- |
| `<video src>` and `<source>` elements, including several per page, in open shadow roots, and ones inserted later | Yes | Direct, via the browser |
| Media behind URLs without a file extension | Yes, by MIME type or by inspecting the first bytes | Direct |
| Open Graph / JSON-LD / preload hints / links to media files | Yes, shown as "not verified" until confirmed | Direct, after confirmation |
| HLS, finite (VOD), MPEG-TS or fragmented MP4 segments, separate audio | Yes | Remuxed to MP4 |
| MPEG-DASH, static, single period: SegmentTemplate (number, time, timeline), SegmentList, SegmentBase/sidx | Yes | Remuxed to MP4 |
| WebM, MOV, MKV, Ogg, MPEG-TS files | Yes | Repackaged to MP4, re-encoded to H.264 + AAC on request, or original |
| Videos inside cross-origin iframes | Yes, with access to all sites | As above |
| Players using Media Source Extensions | The stream behind them is found by observing network requests (needs access to all sites) | As HLS/DASH above |

Not supported, by design or for now:

- DRM (Widevine, FairPlay, PlayReady) and encrypted streams, including HLS AES-128. Detected and refused.
- Live streams. Detected and refused; live recording is not implemented.
- DASH with several periods, and DASH that only offers WebM tracks.
- Subtitles and alternative audio tracks (only the default audio is included).
- Sites that assemble video with proprietary protocols not visible as HLS, DASH or a file.
- Media that needs request headers the browser will not send for a plain download (some
  servers insist on a `Referer`); the download fails with an explanation.

No list of "supported websites" is claimed. Detection of a video does not mean it can be
downloaded; the status in the list is what counts.

## Permissions

Requested at install (none of these grants access to site content by itself, so Chrome
shows no "read and change your data" warning):

| Permission | Why it is needed |
| --- | --- |
| `activeTab` | Scan the tab you click the extension on, and only then |
| `scripting` | Inject the scanner into that tab |
| `downloads` | Hand files to Chrome's download manager, show progress, reveal the file |
| `storage` | Settings, and short-lived scan/task state that survives service worker restarts |
| `webRequest` | Observe the address and MIME type of media responses. Inert without site access |
| `offscreen` | A hidden page that assembles streams and holds the result until it is saved |

Optional, asked for only when you click **Allow access to all sites**:

| Permission | What it adds | Trade-off |
| --- | --- | --- |
| Host access `*://*/*` | Detection of streaming players by observing media requests in every tab; scanning of cross-origin iframes; fetching stream segments from servers that do not send permissive CORS headers | The extension becomes able to read pages on every site. It only looks at media request metadata and at the page you scan, keeps nothing after the browser closes, and sends nothing anywhere, but Chrome cannot enforce that distinction: you are trusting this code. You can remove the access again in Settings. |

## Privacy and security

- Everything happens locally. No media, URLs or statistics are sent to any server; there
  is no telemetry and no remote code.
- Network observation keeps only requests whose URL or MIME type marks them as a video or
  a stream manifest: address, MIME type, status and size. Headers and cookies are never
  stored. Records live in session storage, per tab, bounded, cleared on navigation.
- Only `http` and `https` are ever fetched. A page on the public internet cannot make the
  extension request `localhost` or private network addresses (checked again after redirects).
- Streams are reduced to a validated plan before anything is fetched; the remuxer can only
  request URLs in that plan and never sees an encryption key tag.
- Logs never contain query strings or fragments, in any mode: signed URLs carry tokens there.
- File names are built from titles, never from URLs, and are sanitised (path separators,
  control and bidirectional characters, reserved names, length).
- Page-supplied text is only ever inserted as text. Extension pages run under a strict
  Content Security Policy (no inline or remote scripts, styles or fonts).
- Every assembled file is checked to be a structurally valid MP4 before it is offered for saving.

Details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Commands

| Command | What it does |
| --- | --- |
| `npm run build` | Production build into `dist/` |
| `node scripts/build.mjs --dev` | Unminified build with source maps |
| `npm run typecheck` | TypeScript, no emit |
| `npm test` | Unit and integration tests (Vitest) |
| `npm run test:e2e` | Builds, then runs browser tests (Playwright + Chromium) |
| `npm run test:all` | Type check, unit, integration and browser tests |
| `npm run package` | Builds and zips to `release/universal-video-downloader-<version>.zip` |
| `npm run fixtures` | Regenerates the synthetic test media (needs FFmpeg) |
| `npm run icons` | Regenerates the icon PNGs from `public/icons/icon.svg` |
| `npm run clean:sidecars` | Removes macOS `._*` files (see below) |

FFmpeg is only needed to regenerate fixtures and for the deepest checks in the tests
(ffprobe/ffmpeg validation of produced files). The extension itself has no native
dependency and no helper program: media is processed in the browser by the bundled
[Mediabunny](https://github.com/Vanilagy/mediabunny) library, and re-encoding uses the
browser's own WebCodecs encoders. Where a browser build lacks an H.264 or AAC encoder,
the re-encoding option fails with a message saying so; the other options still work.

## Project layout

```text
src/
  background/   service worker: message routing, scan coordinator, download manager,
                request observer, offscreen document client
  content/      scanner injected into the scanned tab's frames, bounded DOM watcher
  discovery/    detection strategies, deduplication, assessment, result building (pure)
  media/        HLS and DASH parsers, stream planning, remux/convert engine, MP4
                validation, policy-enforcing fetch, media inspector
  offscreen/    hidden document that runs assembly jobs and writes to disk-backed storage
  popup/        popup UI
  options/      settings page
  shared/       types, message protocol and validation, errors, URL and filename utilities
  styles/       design tokens shared by popup and options
tests/
  unit/         pure logic and components against fake Chrome APIs
  integration/  the media pipeline against a local HTTP server, validated with ffprobe
  e2e/          the built extension in Chromium against local pages
  fixtures/     synthetic media, manifests and pages
  support/      fixture server, fake Chrome APIs, media tools
docs/           ARCHITECTURE.md, TESTING.md, TROUBLESHOOTING.md
scripts/        build, packaging, fixture and icon generation
```

## Working on an exFAT or FAT volume (macOS)

On volumes without extended-attribute support, macOS writes an AppleDouble `._name`
sidecar next to nearly every file. The build, the test runners, the fixture server and
the packaging script all ignore them, and the build deletes them from `dist/`. They are
also in `.gitignore`. To tidy the working tree, run `npm run clean:sidecars`.

## Licence

MIT. See [LICENSE](LICENSE).

## Third-party software

- [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0) for demuxing and muxing.
- [Archivo](https://github.com/Omnibus-Type/Archivo) typeface (SIL OFL 1.1), bundled locally.

Their licences are copied into the build as `THIRD_PARTY_LICENSES.txt`.

## More

- [Architecture](docs/ARCHITECTURE.md)
- [Testing](docs/TESTING.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)
