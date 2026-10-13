# Architecture

## Components

```text
                 ┌──────────────────────── extension origin ────────────────────────┐
  popup / options│                                                                  │
   (UI, no state)│  ◄── port: events ──┐                                            │
        │        │                     │                                            │
        │ request/reply        ┌───────┴──────────┐   job messages   ┌────────────┐ │
        └───────────────────►  │  service worker  │ ───────────────► │ offscreen  │ │
                               │                  │ ◄─────────────── │ document   │ │
                               │  ScanCoordinator │   progress/result│            │ │
                               │  DownloadManager │                  │ plan →     │ │
                               │  RequestObserver │                  │ fetch →    │ │
                               └───┬──────────┬───┘                  │ remux →    │ │
                 executeScript +   │          │ chrome.downloads     │ OPFS file  │ │
                 tabs.sendMessage  │          ▼                      └────────────┘ │
                 └─────────────────┼──── Chrome download manager ──────────────────┘
                                   ▼
              content script in each accessible frame of the scanned tab
              (DOM strategies, bounded watcher) — isolated world, no page patching
```

| Component | Responsibility | Holds state? |
| --- | --- | --- |
| Content script (`src/content`) | Run DOM-side detection in one frame; watch for late players for a bounded time | Only while the document lives |
| Service worker (`src/background`) | Coordinate scans across frames, merge and inspect results, own download tasks, observe media requests | Nothing in memory that matters; everything durable is in `chrome.storage.session` |
| Offscreen document (`src/offscreen`) | Run assembly/conversion jobs; write output to the Origin Private File System | Running jobs |
| Popup / options (`src/popup`, `src/options`) | Render state, send requests | None; they resynchronise on open |

Concerns are separated by directory, and the pure logic (`discovery`, `media`, `shared`)
has no dependency on `chrome.*`, which is what makes it testable under Node.

## A scan, step by step

1. The popup sends `SCAN_ACTIVE_TAB` with a fresh request id.
2. `ScanCoordinator` resolves the tab. If its URL is not visible, the extension has no
   access (`NO_ACCESS`); if it is a browser page or the Web Store, `RESTRICTED_PAGE`.
3. The content script is injected into every frame the extension may access
   (`chrome.scripting.executeScript`, `allFrames`). If that is refused, the main frame
   alone is tried. The script is idempotent: re-injection installs nothing twice.
4. Each frame is asked to scan (`SCAN_FRAME`) with a timeout. A frame that does not answer
   is skipped. Each answer is validated field by field (`parseFrameScanResult`).
5. **Staleness check.** The top frame's own URL and the tab's current URL must both still
   equal the URL the scan started on, otherwise the scan fails with `NAVIGATED` and nothing
   is stored for the new page.
6. Candidates from all frames, plus what `RequestObserver` recorded for the tab, go through
   the discovery engine: deduplicate, link MSE players to observed manifests, assess from
   evidence, list unscanned player-like iframes, sort, cap at 60.
7. The preliminary list is returned and pushed to the popup. Inspection then runs in the
   background (4 at a time, 25 s budget): one small range request per file, or the manifest
   (and its default variant) per stream. Verdicts are applied and pushed one by one.
8. Sources that turn out to be parts of a listed stream (variant playlists, track files,
   segments) are removed; the state is stored and `DISCOVERY_COMPLETED` is sent.
9. While watching is on, frames report new or changed sources; only those are inspected.

Results belong to a *page*. They are discarded when the tab's URL changes, when the top
document unloads, when a single-page app changes route, or when the tab closes.
`getTabView` additionally refuses to return a state whose page URL differs from the tab's.

## Discovery engine

Each strategy implements `StrategyModule { name, run(ctx) → RawCandidate[] }` and is run in
isolation; a strategy that throws is reported and skipped (`runStrategies`).

| Strategy | Where | Finds |
| --- | --- | --- |
| `html5` | content | `<video>` (also in open shadow roots): `currentSrc`, `src`, `<source>`, dimensions, duration, poster, EME and live flags, MSE (blob) players |
| `metadata` | content | Open Graph / Twitter tags, JSON-LD `VideoObject`, preload hints, links to media files |
| `resource-timing` | content | The frame's own requests for manifests and media (no permission needed) |
| `network` | service worker | `webRequest` response metadata for the tab (needs host access) |
| `iframe` | content + engine | Inventory of iframes, to report player-like frames that were not scanned |

Classification (`source-classifier.ts`) lets the MIME type overrule the extension, so
opaque URLs work and a `.ts` TypeScript file is not mistaken for MPEG-TS.

`deduplicator.ts` merges observations of the same resource (canonical URL: no fragment,
no cache-busting or range parameters, sorted query). Other query parameters are kept,
because sites address distinct videos through them. The merged entry keeps the best
evidence: a response header beats a `type` attribute; "a media element is playing this"
or "a media element requested this" makes a file *verified*; media fetched by script is
treated as a probable stream fragment and stays "not verified".

**Adding a strategy or a site adapter:** implement `StrategyModule` and append it to
`FRAME_STRATEGIES` in `src/content/video-scanner.ts` (DOM side) or feed candidates into
`ScanCoordinator.buildList` (background side). Adapters stay separate from the generic
strategies and only need to emit `RawCandidate`s.

## Media pipeline

```text
HLS playlist ─ parseHlsPlaylist ─┐
                                 ├─► StreamPlan ─► canonical in-memory playlists ─► Mediabunny
DASH MPD ──── parseMpd ──────────┘   (validated      (only tags we generate,        (HLS reader,
                                      segment list)   absolute URLs)                 MP4 writer)
                                                                                         │
                         position-addressed chunks ─► OPFS file ─► validateMp4 ─► blob URL ─► chrome.downloads
```

- **Parsers** (`hls-parser.ts`, `dash-parser.ts`, `xml.ts`) are hand-written and pure. The
  XML parser exists because service workers have no `DOMParser`; it never expands entities.
- **Planning** (`hls-processor.ts`, `dash-processor.ts`) refuses anything that must not be
  downloaded *before any segment is requested*: live playlists, every form of `EXT-X-KEY`
  (reported as "encrypted" or, for DRM key formats, "protected"), `ContentProtection`,
  multi-period and WebM-only DASH. Every segment URL passes the fetch policy.
- **Why DASH goes through an HLS-shaped plan.** DASH and HLS-with-CMAF describe the same
  thing: an initialisation segment followed by fragments. Expanding a representation's
  addressing into a segment list lets one engine serve both. SegmentBase is handled by
  reading the `sidx` box with a single range request.
- **Sanitised playlists** (`stream-plan.ts`). The plan is serialised into minimal playlists
  held in memory and handed to the remuxer through a custom source. Two consequences:
  the library never sees a tag we did not generate (so it can never be made to decrypt),
  and the set of URLs it may fetch is closed (`allowedUrls`); anything else is refused.
- **Remux engine** (`mp4-converter.ts`). Streams are always copied (`copy: forced`), never
  re-encoded. Files are copied too by default: MP4 can carry every codec the library reads,
  so repackaging is lossless. Because some of those codecs (VP9, AV1, Opus…) do not play
  everywhere, a second option re-encodes to H.264 + AAC through the browser's WebCodecs
  encoders; tracks that already use those codecs are still copied. Which of the two is
  preselected is a setting. Output is written incrementally, moov at the end.
- **No whole-file buffering.** Direct downloads never pass through the extension at all.
  For assembled downloads, segments are fetched on demand and the output goes to the Origin
  Private File System chunk by chunk; the final `File` is a handle to data on disk.
- **Validation** (`isobmff.ts`). Before a result is offered for saving, its box structure
  is walked: `ftyp` first, boxes tile the file exactly, `moov` present, expected tracks
  present with samples (or fragments). A direct download is checked after the fact too: if
  the server delivered a document or an empty body, the task is reported as failed, and a
  non-MP4 video MIME type under a `.mp4` name produces a warning.

## Message protocol

Defined in `src/shared/messages.ts` as discriminated unions, each with a runtime validator.

| Direction | Messages |
| --- | --- |
| UI → service worker (request/reply) | `SCAN_ACTIVE_TAB`, `GET_TAB_STATE`, `START_DOWNLOAD`, `CANCEL_DOWNLOAD`, `DISMISS_TASK`, `SHOW_DOWNLOAD`, `GET_ACTIVE_TASKS`, `GET_SETTINGS`, `UPDATE_SETTINGS`, `ACCESS_CHANGED` |
| Service worker → UI (port) | `VIDEO_DISCOVERED`, `DISCOVERY_PROGRESS`, `DISCOVERY_COMPLETED`, `DISCOVERY_FAILED`, `DOWNLOAD_PROGRESS`, `DOWNLOAD_COMPLETED`, `DOWNLOAD_FAILED`, `TASK_REMOVED`, `TAB_INVALIDATED` |
| Service worker → content | `SCAN_FRAME`, `STOP_WATCHING` |
| Content → service worker | `VIDEO_DISCOVERED` (late findings), `PAGE_CHANGED` |
| Service worker → offscreen | `OFFSCREEN_START`, `OFFSCREEN_CANCEL`, `OFFSCREEN_RELEASE`, `OFFSCREEN_STATUS` |
| Offscreen → service worker | `JOB_PROGRESS`, `JOB_READY`, `JOB_FAILED` |

Robustness rules:

- Every scan has an id. Events and frame reports for another scan id, another tab, or a
  page that has since changed are ignored (out-of-order and stale messages).
- Requests carry ids; starting the same download twice returns the existing task.
- The sender decides what a message may be. Content scripts run in web page processes, so
  their messages can only be parsed as the two content events: they can never start a
  download, change settings or fake a job result. Offscreen events are only accepted from
  the offscreen document's URL. Messages from other extensions are dropped.
- Content payloads are treated as hostile: URL scheme checks, string length caps, numeric
  ranges, array bounds, unknown fields dropped.

## Service worker lifecycle

Manifest V3 stops the worker when idle. Therefore:

- All listeners are registered synchronously at the top level of `service-worker.ts`.
- Scan results, tasks and observed requests live in `chrome.storage.session`; settings in
  `chrome.storage.local`. Writes of progress are throttled; final states are always written.
- On start, `DownloadManager.restore()` reconciles every unfinished task with reality:
  browser-owned transfers are looked up by id (they continue without the worker); jobs are
  matched against the offscreen document's live job list; anything unaccounted for becomes
  `interrupted` with an explanation. A scan cut off mid-way is reported as interrupted.
- The offscreen document outlives the worker and wakes it with its messages. It is created
  on demand and closed when it has no job and no output waiting to be saved.
- The popup reconnects its port and reloads state if the worker restarts.

## Security model

| Threat | Mitigation |
| --- | --- |
| A page steers the extension's (CORS-exempt) fetches to internal hosts | `checkFetchAllowed`: http(s) only, no credentials in URLs, private/loopback/link-local targets blocked unless the page itself is local; re-checked on the final URL after redirects, discarding the response unread |
| A manifest points segments somewhere unexpected | Segment URLs are validated when planning; the remuxer can only request URLs in the plan |
| Being tricked into decrypting or bypassing protection | Any key tag or `ContentProtection` refuses the stream at planning time; sanitised playlists carry no key information |
| Malicious titles and metadata | Text nodes only (no `innerHTML`); filenames sanitised; values length-capped |
| A compromised renderer sending forged messages | Sender-based routing and strict validation, see above |
| Token leakage | Central redaction in the logger and in every error detail; query strings never shown in the UI or used in filenames |
| Oversized or hostile manifests | Size caps on manifest downloads, line/segment/element limits, bounded XML depth, timeouts |
| Remote code | None is loaded. CSP: `script-src 'self'`, no `unsafe-eval`, no WASM, fonts and styles local |

Residual risks, stated plainly: DNS rebinding cannot be detected from an extension; a
redirect to a private address is *sent* before it can be rejected (the response is
discarded); and with access to all sites the extension is technically able to read any
page, so that grant is a matter of trust in this code.

## Chrome API limitations that shaped the design

- `webRequest` exposes headers, never bodies, and only for hosts the extension can access.
  Hence two network strategies, and "access to all sites" as an explicit opt-in.
- `activeTab` covers the invoked tab's own origin. Cross-origin iframes and third-party
  media hosts are outside it.
- Service workers cannot create blob URLs, use `DOMParser` or run long jobs. Hence the
  offscreen document and the hand-written XML parser.
- Offscreen documents only have `chrome.runtime`. Jobs therefore carry everything they
  need (settings, credentials mode) in the message.
- `chrome.downloads` cannot set request headers. Sources that require a `Referer` fail and
  are reported; no workaround is attempted.
- Extension-initiated fetches without host access are subject to CORS; failures in that
  situation are reported as an access problem with the remedy.

## UI

Vanilla TypeScript, no framework. Rows are created once and patched in place, so progress
updates never reset the format picker, focus or an open details panel. The visual identity
is a broadcast test card: one colour-bar hue per status, a tally stripe on each row and a
proportional summary bar. Status is always written out as text as well. Light and dark
themes follow the system; motion respects `prefers-reduced-motion`.
