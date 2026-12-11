# `rech fetch`, `rech pdf`, and why a clicked download lands in the browser's own Downloads

## `rech fetch <url> [--filename name]`

The host fetches the URL **inside the page's own browser context** (`page.context().request.get`),
so the profile's cookies are used on the host and never handed to the caller. The body is saved to the
command output dir and forwarded to the client over the existing download path, then deleted on the host
(unless the listener keeps downloads). No cookie export to the client — a deliberate non-goal (session
handover, IP-locked sessions).

Gates:
- Off by default. `rech listener set <l> --fetch` turns it on for a profile-scoped listener.
- **Same-origin by default**: the URL's origin must be the origin of some open tab in that profile.
  `rech listener set <l> --fetch-any-origin` (implies `--fetch`) lifts this; the host injects the
  `--any-origin` flag server-side — a caller can never pass it (the scoped gate refuses option overrides).
- **Size cap**: 50 MB default; the host may change it with `RECH_FETCH_MAX_BYTES` in the serve env.
- **Logged**: `fetch: {listener,url,size,sha256,kept}` per call.
- http(s) only; the scoped gate also rejects any non-http(s) URL before the command runs.

## `rech pdf [--filename name]`

Prints the current tab to PDF on the host (`page.pdf()` → CDP `Page.printToPDF`) and forwards it like a
download (the `.pdf` is removed from the host afterwards unless the listener keeps downloads). Off by
default; `rech listener set <l> --pdf` turns it on.

> Headful note: `page.pdf()` in this fork is a direct CDP `Page.printToPDF` (crPdf.ts), not the old
> headless-only JS path, so it is expected to work on headed branded Chrome. This must be confirmed on a
> real headed browser (the extension relay forwards `Page.printToPDF` via `chrome.debugger`); see the
> integration test, which is browser-gated for sym003/CI.

## Why a clicked attachment downloads into the browser's own Downloads folder, not forwarded

**Root cause (confirmed by source read, read-only):** on the extension-relay path (driving the user's
real Chrome over `chrome.debugger`), the relay **swallows** `Browser.setDownloadBehavior`:

- `packages/playwright-core/src/tools/mcp/cdpRelay.ts:338` — `case 'Browser.setDownloadBehavior': return {};`
  returns success to Playwright **without forwarding the command to Chrome**.
- `CRBrowserContext.initialize()` (`server/chromium/crBrowser.ts:353`) is what would send
  `{behavior:'allowAndName', downloadPath:<host artifacts dir>, eventsEnabled:true}`. Because the relay
  eats it, Chrome keeps its **own** default download directory (`~/Downloads`) and `eventsEnabled` is never
  applied, so `Browser.downloadWillBegin` / download-progress events never come back for relay downloads.
- The extension side has **no** download handling at all (no `chrome.downloads`, no `Page.setDownloadBehavior`).

So a relay download (the reported enterprise-app attachment, but equally any download) is written by Chrome to
`~/Downloads` and Playwright never emits a `download` event → `serve`'s `reportedDownloads` never sees a
`- Downloaded file … to "…"` line → nothing is forwarded or deleted. This is **general to the relay**, not
specific to that app; a download opened in a new tab/popup fails for the same reason plus target-attach gaps.

**Immediate answer for attachments:** use **`rech fetch <attachment-url>`** (this PR). It retrieves the file
with the profile's cookies through the host and forwards it cleanly, bypassing Chrome's download machinery
entirely — exactly the gap above.

**Full fix (feasible, deliberately out of this draft):** translate `Browser.setDownloadBehavior` in the relay
into per-target `Page.setDownloadBehavior` forwarded to the extension (pointing `downloadPath` at the serve
output dir — the same machine as Chrome in the local-daemon setup), and forward `Page.downloadWillBegin` /
`downloadProgress` back so Playwright's download path fires. This touches the relay + extension and needs
headed negative-control tests on sym003/sym041 (a download in the relayed browser must land in the output dir
and forward, and still work for a download opened in a new tab). Not done here because it cannot be verified on
the build/test-restricted host; `rech fetch` covers the reported case now.
