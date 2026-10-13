# Troubleshooting

## Reading the logs

Turn on **Developer logging** in the extension's Settings first; without it only warnings
and errors are written. Addresses in logs are always shortened to origin and path, so
they are safe to share.

| Part | How to open its console |
| --- | --- |
| Service worker (scans, downloads) | `chrome://extensions` → Developer mode → this extension → **service worker** |
| Popup | Right-click inside the popup → **Inspect** |
| Offscreen document (stream assembly) | `chrome://extensions` → this extension → **Inspect views** → `offscreen/index.html` (listed only while a job runs) |
| Content script | DevTools on the page → Console → context selector → the extension's name |
| Settings page | DevTools on the settings tab |

Errors on the extension's card in `chrome://extensions` (the **Errors** button) are also
worth a look, particularly after an update.

The **Details** panel on each row of the popup shows what was found, how, and any warnings.

## "No videos found"

- Start the video, then scan again. Many players load nothing until playback begins.
- If the page's player streams its video (most large sites), the video element only has a
  `blob:` address and the actual stream is visible only as network requests. Allow access
  to all sites, **reload the page**, start playback, scan again. The reload matters:
  requests made before access was granted were not observed.
- The video may sit in an iframe from another site. Without access to all sites the
  extension cannot look inside it; it lists an "Embedded player" row saying so.

## "The extension does not have access to this page"

Chrome grants access to a tab when you click the extension's icon on it. If the popup was
opened another way, or the tab navigated to a different site since, click the icon again.
Allowing access to all sites removes the need for this.

## "Chrome does not allow extensions to run on this page"

Browser pages (`chrome://…`), the Chrome Web Store, other extensions' pages and local
files (`file://…`) cannot be scanned. To try a local test page, serve it over HTTP, for
example with `npx http-server tests/fixtures`.

## A source is "Not verified"

The extension saw an address that looks like a video but could not confirm it is a
complete file: nothing was playing it, or it was fetched by a script (often a fragment of
a stream), or the server could not be asked. You can try the download; if the result does
not play, look for an HLS/DASH entry in the list instead, or grant access and rescan.

## "Can't be downloaded"

| Message | What it means |
| --- | --- |
| Protected by DRM | The stream uses Widevine, FairPlay or PlayReady. Not supported, by design |
| This stream is encrypted | The playlist declares an encryption key (for example AES-128). Not decrypted, by design |
| Live stream with no defined end | The playlist has no end marker. Live recording is not implemented |
| Split into several periods | Multi-period DASH is not supported yet |
| Only offers WebM tracks | DASH with WebM segments cannot be assembled by this extension |
| Returns a web page, not a video file | The address is a player or sign-in page |
| One fragment of a segmented stream | A single piece of a stream was seen, not the stream's manifest |

## A download fails

| Message | Likely cause and what to try |
| --- | --- |
| The server refused access to this media | The link is tied to your session, a token expired, or the server requires the page as referrer. Reload the page, start playback, rescan, and download promptly. Some sites cannot be downloaded from at all this way |
| The media address has expired / was not found | Temporary link. Reload, rescan |
| The browser blocked this request because the extension has no access to the media server | The stream's server does not allow requests from other origins. Allow access to all sites and retry |
| Part of the stream could not be fetched | A segment is missing or the connection dropped after retries. Try again, or a lower quality |
| The … track uses …, and this browser has no encoder available / cannot decode it | Re-encoding to H.264 + AAC needs codecs this browser build does not have. Choose "MP4, original codecs" or the original format instead |
| The result did not pass validation as a playable video file | The assembled output was structurally wrong and was not saved. Reload and try again; if it repeats, please note the page type and the Details panel contents |
| The server sent a … document instead of the video | The browser saved a web page (often a sign-in or error page). The file is not a video; delete it. Reload, start playback, rescan |
| The browser stopped the background process before this download finished | Chrome shut the extension's worker or offscreen page down (browser restart, extension reload, low memory). Start the download again |
| The file could not be written to disk | Free space, or the download folder is not writable. Stream assembly needs temporary space roughly equal to the output size in Chrome's profile directory |

## The downloaded MP4 does not play in some player

Open the row's result message. "Repackaged VP9 video + Opus audio into MP4" (or AV1, or
HEVC on some systems) is a valid MP4 that plays in Chrome, Firefox and VLC but not in
every player; QuickTime, for example, does not support VP9. Download it again with the
**MP4, H.264 + AAC** format, which re-encodes it for compatibility. To make that the
preselected choice, turn on "Prefer H.264 + AAC when converting files to MP4" in Settings.
This applies to complete files; streams are never re-encoded.

## Downloads are named oddly or land in the wrong place

File names are built from the video's or page's title, with unsafe characters replaced;
Chrome adds "(1)" rather than overwriting. Enable **Ask where to save each file** in
Settings to choose name and folder each time.

## Developer issues

**`npm run build` says icons are missing.** Run `npm run icons`.

**`npm run test:e2e` cannot find a browser.** Run `npx playwright install chromium`.

**TypeScript tries to compile video segments.** MPEG-TS segments share the `.ts`
extension. `tests/fixtures` is excluded in `tsconfig.json`; keep it that way.

**Files named `._something` everywhere (macOS).** The project is on an exFAT or FAT
volume; macOS stores file attributes there as AppleDouble sidecars. They are ignored by
the build, the tests and the packager, and removed from `dist/`. `npm run clean:sidecars`
deletes them from the working tree. If a tool of your own chokes on them, exclude `**/._*`.

**Chrome shows a warning about unrecognised files when loading `dist/`.** Sidecars may
have reappeared after the build (macOS creates them lazily). Rebuild, or run
`npm run clean:sidecars`, then reload the extension.

**The extension stops working after `npm run build`.** Reload it on `chrome://extensions`
and reload the tabs you want to scan: content scripts from the previous build cannot talk
to the new one.
