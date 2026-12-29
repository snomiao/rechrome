# rechrome — repo-scoped Claude rules

## NEVER restart / quit the user's Chrome without explicit approval

Do **not** run `osascript -e 'quit app "Google Chrome"'`, `pkill`/`kill` on Chrome, or anything that
closes/relaunches the user's Chrome — it destroys their live browsing session. This includes "just to
reload the extension." If a patched unpacked extension needs to be reloaded, **ask the user to reload it**
(chrome://extensions → reload, or the extension's own reload), or find a non-destructive path. Only quit/
restart Chrome when the user has explicitly approved it in the current request.

## Session identity — bucket by WORKTREE ROOT, decouple key from label

Which browser session a client reuses is decided by a **session key**. The key is the realpath of the
**git worktree root** (`getClientIdentity`/`deriveIdentity` in `rechrome.ts`), NOT the git branch. This is the
predictability contract: a human can tell which browser they're driving from where they `cd`'d.

- **Why not branch** (the old `<remote>/tree/<branch>` key): (1) two worktrees on the same branch
  collided into one session; (2) `git checkout` silently swapped the session under you; (3) detached
  HEAD (the submodule default) degraded the key. Path keying fixes all three.
- **Why not raw cwd**: `cd repo/sub` would fragment the session. We normalize cwd → worktree root.
- **Submodules roll up** to the outermost superproject (`git rev-parse --show-superproject-working-tree`,
  looped) so submodule work shares the parent worktree's browser. This is deliberate (monorepo workflow).
- **KEY is decoupled from LABEL.** The server hashes the *key* (path-based); the pretty
  `<remote>#<basename>@<branch>` *label* is render-only (logs, `identity:` line, tab-group name via
  `groupLabel`, which prefers the session's own name). Never key on the label. Profile is mixed into the hash via a NUL separator, kept
  out of the label.
- **The sessions of a project share a tab group** (extension 0.3.0). The daemon says which project (`projectOf` in `serve.ts`,
  `project: { key, name }` in `extensionSessionParam`): the repository's remote, which all its worktrees have, else the
  session's key. Never a label without a remote: `main@main` is the name of many. The key has in it whose sessions they are
  (`scope`). A guest's client can say any label, so without that it would get into the owner's group. Only a session whose
  tabs are recorded has a project. Without one (`RECH_TAB_GRACE=0`, plain Playwright) it has a group of its own, as before.
- **`RECH_IDENTITY`** selects the mode: `worktree` (default) | `branch` (legacy opt-in, restores the old
  key) | `cwd`. Don't hard-flip the default — changing the key orphans live sessions.
- **`rech --isolate <args>`** is sugar for `-s=<random>` — a throwaway session for fragile single-shot
  flows (OAuth/login) that must not share tabs with the worktree's default session.
- **Ending a session closes its tabs** (#183, `session-tabs.ts`). Every path that ends a session (client
  `close`, `session close`/`prune`, the idle reaper, a revoked share, the wedge heal) goes through serve's
  `endSession`/close path, which first asks the extension to close the session's tabs (`endTabs` on the
  session's socket) and falls back to closing them over the page for an older CLI or extension. Never
  reach for tabs outside the session. Bare `--isolate` sessions are reaped after 15 idle min; every other
  session only with `RECH_SESSION_TTL` (they are documented as kept until closed). Test with
  `session-tabs.integration.test.ts`, and for real with `RECH_TEST_TAB_LEAK=1 bun test
  ./session-tabs.browser.test.ts` (headless, disposable profile and extension copy; never the user's Chrome).
- **A lost session's tabs are closed by the extension alone** (#184, `ownedTabs.ts` in the fork's
  `packages/extension`): when the session's process, the daemon or the connection is gone, nothing else is
  left that knows them. It keeps the list in `storage.local` (a reload empties `storage.session`), waits
  `RECH_TAB_GRACE` in a grey "closing" group of the session's own, and gives the tabs back to a connection with the same session
  id (`extensionSessionParam`, in the connect page's address). Rules that are easy to break:
  - The Chrome group doesn't say whose a tab is: other sessions of the project have theirs in it too. Ask the list.
  - Known limit: a popup with a window of its own has no group yet, and Chrome names the tab in front as its opener. When that
    belongs to a session without a project (opened before 0.3.0, or plain Playwright), that session attaches to the popup, and the one
    that opened it still closes it. Two sessions without a project always did so. It ends when the older one is opened again.
  - A tab is the session's only if the session created it or one of its pages opened it while the session
    was acting. Anything else in the group is the user's and is never closed. Chrome puts a popup straight
    into its opener's group, and `openerTabId` names the tab in front, not the page that opened it, so only
    `webNavigation.onCreatedNavigationTarget` tells.
  - Chrome also names the tab in front as the opener of the connect page that the relay starts from the command line. The
    extension must never give one of its own pages to the session in front (`_tabIdForEventArgs`): the client that opened
    it can't attach any more, makes another tab, and the page stays. `/json/new` names no opener, so a
    headless test has to add it (`namesTheTabInFront` in `session-tabs.browser.test.ts`).
  - Chrome leaves the debugger on a tab when it stops the worker: the next one detaches it first (`detachFormerWorker`).
  - Playwright's `Target.setAutoAttach` pauses new workers of a page. The connect page's worker is the extension itself, and
    paused it hangs for every client until someone reloads it: the extension leaves service workers out (`NO_SERVICE_WORKERS`).
  - An unpacked extension runs its old worker until it is reloaded, but reads its pages from disk at once:
    keep new logic in the worker, never make `connect.tsx` need a new one.
  - `chrome.tabs.remove` leaves a page with unsaved input open and brings it to the front: discard first. Two
    traps: Chrome may give the discarded tab a new id (`currentId`), and in older versions (seen in 148) the
    whole browser crashes if a debugger had changed the page's size, as DevTools' device toolbar does, so never
    discard a tab with a debugger on it (`isDebugged`). Chrome for Testing hides both with its field trials:
    test with `--disable-field-trial-config`.
  - A connection's end is about the tabs that connection put on the list (`_recorded`), not about the session: the relay
    refuses a retry's second connect page while the first one works. And everything the worker waits for can outlive its
    client: after an `await`, look at `connection.closed` and at who has the tab now.
  - A page that doesn't answer is not a page nobody typed in: it may only be slow. `_wasTypedIn` returns
    `undefined` for that, and only a page that stays silent through `PATIENCE_MS` counts as hung.
  - A check is only good right before the tab goes: closing the others takes seconds, and meanwhile a session
    comes back or the user turns to the tab. `_closeOne` asks again when a tab's turn comes, then checks and
    marks it (`_going`) in one tick, and `takeBack` takes its tabs in one tick too. No `await` in between.
  - Chrome unloads a profile with its last window, and the worker with it. So a command that closes tabs answers before the
    profile's last tab goes (`answerInTime`), or `rech close` takes the session for lost. Headless Chrome doesn't unload it.
  - What `leftovers` returns about a tab goes through `shownTab`, errors through `shownText` (`session-tabs.ts`):
    the connect page's address holds the extension's token, and Chrome shows an address as the title of a page without one.
- **Nothing a session does may take the user's screen** (#186). The daemon starts every extension session with
  `PLAYWRIGHT_MCP_BACKGROUND=1`: the relay (`cdpRelay.ts`) then creates tabs with `active: false` and answers
  `Page.bringToFront` itself. Only the session method `focus` (`focusSession` in `session-tabs.ts`) shows a tab, and the
  daemon calls it for `rech focus` or `--fg`. `background` in `extensionSessionParam` tells the extension not to
  bring up the connect page's tab. Who gets `--fg` by default is decided in the client (`comesToFront`): a person at a
  terminal of this computer, never a program. What Chrome itself puts in front (the connect page, a tab a page opens)
  the extension gives back (`frontTabs.ts`), and it learns the user's tab only from `tabs.onActivated`: `lastAccessed`
  of a tab that was never shown is its creation time. It gives back the tab, not the window: Chrome has raised that by
  then, and on macOS an extension can't pass the focus to another app (`Deactivate()` does nothing there in Chromium).
  Test with `tests/extension/background.spec.ts` in the fork. Headless Chrome keeps every window "focused", so windows
  coming to the front need a real window manager to test, such as Xvfb with openbox in a container.
- **A session opens over the extension's link to the daemon, not through Chrome's command line** (#186,
  `extension-link.ts`, `daemonLink.ts` in the fork). Starting Chrome with an address always brings it to the front. The
  first session in a profile goes through the connect page, which checks the token, and its relay hands the extension
  the link (`rechrome.link`). From then on a relay asks the daemon first (`PLAYWRIGHT_MCP_EXTENSION_LINK`, `POST /open`).
  - Anything but a clear "opened" must end in the connect page: that is how a session opens with an older extension, in
    a profile of which only a copy is open, and when Chrome has to be started on Linux or Windows.
  - The link's key doesn't say where the extension runs: a copied profile has the same one, and a session may come with
    the token of another profile. So the daemon has the extension write a number to its storage (`prove`) and looks for
    it in the folder of the session's profile (on macOS it needs Full Disk Access for that, or every session comes through
    the connect page). It also signs each request, and the extension takes each only once: on
    macOS, another program can listen at the same port on another address, and pass on what both say.
  - A profile that isn't open has no link. When it had one before, the daemon answers "closed", and the relay has Chrome
    load the profile with `--no-startup-window`, then asks again. Without a window Chrome only stays when it is running
    already, or on macOS.
  - Not every first window may be the extension's. Pinned tabs and, after a crash, the offer to restore the tabs come only
    with Chrome's own start, and when a window closes that came without the pinned tabs, Chrome forgets them. So the
    extension answers "windowless", and opens a window only when the relay says that it may (`firstWindow`). The relay
    looks into Chrome's files (`chromeProfile.ts` in the fork), which are up to 10 s behind. When in doubt: the connect
    page.
  - After a crash, a profile may be loaded and have no window: with several, Chrome first only asks who is using it. If
    the extension opened the first one, Chrome would take that as the user's answer, and the tabs from before the crash
    would be gone. In the connect page's window, the offer would close with the session. So the relay starts Chrome as
    from its icon, and the session's tab opens behind the user's. Each such start opens another window, and sessions
    come back all at once: so the relay asks for it (`usersWindow`), and the daemon lets one of them do it (`start`).
    `exit_type` says "Crashed" for every profile that is loaded: only the notes in `sessions.event_log` tell whether the
    offer is still to come. Chrome puts a new `Preferences` in the old one's place at any time, so its content and its
    time have to come from one open file.
  - The first window that opens in a profile brings back the user's tabs from last time, if they chose that in Chrome's
    settings. It has to: otherwise they'd be gone. Chrome adds them to rech's window and leaves rech's tab in front, so
    the extension puts theirs in front (`giveWay` in `frontTabs.ts`). Except on macOS, Chrome also raises that window.
  - A relay takes one connection from the extension in its life. So in `_openForDaemon` whatever can fail comes before
    `openRelayConnection`, or the connect page is refused afterwards.
  - Such a session's tab starts at the extension's `session.html` and goes on only when Chrome has got there: `leftovers`
    knows rech's tabs by the first entry in their history. It has to be a page of the extension, because Chrome refuses
    the debugger on `about:blank#something`, and then the session opens a second tab.
  - After the worker was away, all sessions want their tabs back at once. On a busy computer that took over 40 s, and sessions that gave
    up lost their tabs. The daemon answers `busy` while the extension is there and not done, and the relay then waits up to 100 s.
  - A process with only a worker in it has Chrome's lowest priority (4 in place of 20 on macOS). On a busy computer it then didn't
    answer Chrome, which stopped it every few minutes, with every session in the profile. The empty offscreen page (`priority.ts`)
    is there against that: `ps -o pri` of the `--extension-process` shows it.
  - The extension knows one address. The daemon keeps its port (`~/.rechrome/extension-link.json`).
  - Messages every 20 s keep the worker awake. If it was stopped anyway, an alarm brings it back within 8 s, and a session
    waits 10 s for that. Nothing else wakes it: a start without a window doesn't in a profile that is open.
  - Over the link, the extension also reloads itself for a newer version (`extension-update.ts`, `ExtensionLinks.reload`).
    Copy the manifest last: the worker takes it as the sign that all files are there. Which version runs, only
    `workerVersion()` knows, which is built into the worker: after a restart of Chrome, the old worker runs with the new
    manifest. Never for a profile with `loadExtension`, whose extension doesn't come back from a reload. A reload breaks every
    connection in the profile, so the worker refuses while one is up that isn't among the sessions the daemon names
    (`extensionSessionId`): a second daemon, or plain Playwright.
  - The daemon asks all sessions of the profile first (`holdForReload`). Each has its commands wait for 20 s at most, and the
    extension leaves the reload alone after 12 s (`until`), so that none runs into it. A version that goes wrong in one
    profile isn't tried in the others, and not put into the folder again (`~/.rechrome/extension-failed.json`).
  Test with `extension-link.test.ts`, and for real with `RECH_TEST_TAB_LEAK=1 bun test ./session-tabs.browser.test.ts -t link`.
  A test that starts Chrome again: newer versions (seen in 159) forget at the next start an extension that came over the
  debugging port (`INSTALLED_VIA_CDP` in its `creation_flags`). One that was loaded by hand stays.
- **A session outlives a reload of the extension**, by the daemon or the user, and a stop of its worker (`extensionAway.ts` and
  `_comeBack` in `cdpRelay.ts` in the fork). Chrome keeps the tabs, but the debugger leaves them: for Playwright every page
  closes, and the same tabs come back as new pages. The session keeps its own `Tab` objects and exchanges the pages in them
  (`goOnWith`), and commands wait for that. Easy to break:
  - Nothing that a client still knows may mean something else afterwards. The tabs keep their numbers, and refs count on
    (`refsAfter`): an old one is refused, and never names another element.
  - What Playwright's server knows about a page (init scripts, headers, media, size, console messages, the place of the mouse)
    goes over in `Page.goOnFrom`. When upstream adds something of that kind, it has to go in there.
  - What a script has set on a page object (`page.route()`, a listener) is gone. `leftOnPage` finds it by comparing with what a
    page has by itself (`traitsOf`), so nothing in the fork may add fields or listeners to a page later on. That includes
    Playwright's own waits outside a command: `waitForLoadState()` keeps listeners on the page until it is over (see
    `_listenForWebMCPTools` in the fork's `tab.ts`). A session with any
    of it says no to a planned reload. After another one, its next commands are refused until somebody can have read why: a
    script sends the next one right away.
  - Chrome closes every tab at a page of the extension with it. So a tab that is still where it started (`session.html`) goes on
    to a blank page before a planned reload (`leaveStartPage`). When nothing else would stay open, the extension opens a blank
    tab for that time (`_getReadyToReload`): with its last window, the profile would be gone.
  - It never starts Chrome, and opens no connect page: the user has just reloaded the extension, or turned it off. Its ticket
    for the daemon is old by then, so it seals what it asks with the link's key.
  - A command that has waited doesn't run once its client is gone, or the client's second try would do it twice.
  Test with `comeback.test.ts` and `extension-away.test.ts` in the fork, and with `RECH_TEST_TAB_LEAK=1 bun test
  ./session-tabs.browser.test.ts -t reload`.
- **The relay handles one message per task** (`ExtensionConnection` in the fork's `cdpRelay.ts`). `ws` emits
  messages that arrive together in one go, and there events overtook answers: Playwright then dropped the
  script contexts of a page that was already loaded (a popup, a tab taken back), and every script in it hung
  until "Command timed out after 60s". Keep `makeWaitForNextTask` there.
- **A session gets to `about:blank` over an error page** (`blankPage.ts` in the fork's relay). A page of that address belongs
  to whoever sends the tab there, and it has to belong to nobody, as without an extension. So the extension must not be the one,
  neither with `Page.navigate` nor `chrome.tabs.update` (`chrome.tabs.create` is fine): the tab first goes to an address that
  Chrome refuses by itself, and the error page goes on to the blank one. Playwright hears only of that. Easy to break:
  - Chrome crashes (seen in 148 and 159) when an error page goes on to a blank one in a tab that has an opener at another site,
    or in a frame. So a popup lets go of its opener, and `canAccessOpener` has to confirm it: `opener = null` does nothing once
    the opener has gone to another site. A frame stays where it is, with an error that says what to do.
  - Only the `origin` of the page's own script context (`isDefault`) tells whose a blank page is. Any extension can have a script
    in it, ours too (`ownedTabs.ts`), and that one has the origin of its extension: taken for the page's, it sent sites' popups
    away and kept `rech open` from ending. In 148, the frame's `securityOrigin` is just made from the address.
  - The error page goes on by `uniqueContextId`. By a frame's id, or a context's plain one, it may be the next page's turn. A
    `goto` that starts within some 80 ms of one to a blank page can still lose, with `net::ERR_ABORTED`.
  - The blank page takes its base address from the error page, so that one gets a `<base>` first. Without it, links within the page
    and `history.pushState` failed.
  - Chrome crashes when an extension sends a tab to `about:version` (seen in 148 and 159). It keeps the extension out of a tab
    for good at `view-source:…` (159) and `about:blank#x` (148). The relay refuses `view-source:` and every address with `about:`
    but the plain one.
  - A session that ends may have to leave a tab open, at a blank page. Since extension 0.2.8, a new tab takes its place
    (`_replaceWithBlank` in `ownedTabs.ts`), as `chrome.tabs.create` opens a page that belongs to nobody. An older extension
    sends the tab itself there, which takes the session: `endTabs` in `cdpRelay.ts` waits until it has arrived.
  Test with `blank-page.test.ts` in the fork, and for real with `RECH_TEST_TAB_LEAK=1 bun test ./session-tabs.browser.test.ts
  -t blank`, also with the newest Chrome. It takes two sites (`a.localhost`, `b.localhost`): on 127.0.0.1 alone, nothing
  ever crashed.
- **Going back brings the page that Chrome has kept** (its back/forward cache; `_onRestored` in `crPage.ts` in the fork). The
  browsers that Playwright starts itself run without that cache, so upstream doesn't know it. Easy to break:
  - By the time Chrome says `BackForwardCacheRestore`, it has told of the frames of other sites, then of all scripts, then of
    what the page's own `pageshow` handler changes. It never tells of the other frames, nor that the page has loaded. So what
    comes for a frame that isn't known yet waits (`_earlyContexts`, `_earlyTargets`), and the frames are read again. Those
    that the page has just added stay: whatever Chrome told since `executionContextsCleared` belongs to the page that comes.
  - Such a page gets a new injected script, which counts its refs from the start again. So the refs are not on the elements
    (`ariaRefsOf` in `ariaSnapshot.ts`).
  - A session's tab comes from a page of the extension. That is nothing to go back to (`withoutStartPage` in `browserModel.ts`),
    and its address has the token in it, which serve masks in every answer (`SecretMasker.hide`).
  - The test server lets Chrome keep only pages in `/cached/`, and the Chromium without windows has no such cache.
  Test with `going-back.spec.ts` in the fork's `tests/library/chromium`, and for real with `RECH_TEST_TAB_LEAK=1 bun test
  ./session-tabs.browser.test.ts -t "going back"`.
- **A tab that is busy must not hold up the others.** Every answer has the titles of all tabs, and a busy page can't say its own:
  after a while, the last one known is shown (`headerSnapshot` in the fork's `tab.ts`).
- **The command word may come after options** (`rech --raw close`). Look at `args[0]` only after
  `commandFirst` (`editor-input.ts`, and its Rust copy in `rs/src/args.rs`); without it, `--raw close` ended
  the session, left its tab open and exited 0.
  - The word moves only when that command has every option in front of it. `-s a close`, `--help close` and
    `--submit type close` stay as written: guessing closed the wrong tabs. Options are read by the rules of the
    CLI's own parser (`minimist.ts`), and a test compares the lists with its `help.json`.
  - The log and the audit trail show a command word only when it is in `KNOWN_COMMANDS` (`audit.ts`): behind an
    unknown option, typed text or an address stands in its place.
- **`close` on a lost session is remembered** (`endedSessions` in `serve.ts`): the next `open` sends `fresh`, and
  the extension keeps the old tabs waiting to be closed instead of giving them back.
- **Profile precedence**: an explicit `?profile=` in `RECHROME_URL` wins over the
  `PLAYWRIGHT_MCP_PROFILE_DIRECTORY` env var; a mismatch warns once (`resolveEffectiveProfile`). A silent
  mismatch is how an OAuth flow can target the WRONG account.

The `rech serve` daemon is **local** — sessions never cross machines, so a machine-independent/branch key
buys nothing functional; the path key is strictly better. A `serve` change needs `oxmgr restart
rechrome` to take effect (see the build/verify section below).

## Shares, invites & the WebRTC transport

Layers: a **listener** is a transport (an address); a **share** (`~/.rechrome/shares.json`,
`shares.ts`) is a grant: profiles + transports (`via`: listener names and/or `webrtc`) + an
invite + devices. Sessions stay playwright-cli `-s=` sessions, namespaced per share device.

- **Every secret is a `rech1_` token** (`token.ts`: a label `invite_`/`reusable_`/`device_`/`admin_`, then a
  128-bit base58 secret + CRC32 over label and secret; scanner regex
  `\brech1_(?:(?:invite|reusable|device|admin)_)?[1-9A-HJ-NP-Za-km-z]{28}\b`, unlabeled = older tokens). The
  label is informational and never in the HKDF input: the host's records decide what a token can do.
  Invite links open the invite page at `<origin>/share/#…` (`INVITE_PATH`); only labeled invites
  get that segment, so `shareLinkParts` strips it without guessing. Everything else is HKDF-derived from it: room id, room
  auth (what the signal server sees), HTTP bearer `rb_…`, AES keys. Never put the raw token in a
  header, a log line, argv or a URL query; `rech bridge` gets it via env, not argv.
- **Invites are single-use** (`--devices N`): redeeming mints a per-device `rech1_` token, and
  only devices may `/run`. A used invite's room stays open so a second taker hears "already
  used" (a leak signal), not "host offline". Legacy listener `#key=` links are untouched.
- **Admin access is a separate permission** (`admin.ts`, `~/.rechrome/admin.json`; the hosted page
  `https://rechrome.pages.dev/admin/` is `ui/` built into the committed `public/admin/` by
  `bun run build-admin-page`, kept fresh by `admin-page.test.ts`). Management = whole computer, so:
  its own `rech1_admin_` tokens (a single-use link invite → a per-browser key), its own transports
  (an admin HTTP socket that serves only `/api/*`, and admin WebRTC rooms on their own `WebrtcHost`),
  handled by serve's `adminHandle`, never `handle()`. `handle()` refuses an admin bearer on every
  route (/run, /ping, …) and share credentials never reach `/api`. An admin caller may mint shares
  but not drive a browser (`/api/control` is local-only) nor mint admin links. Admin HTTP sockets
  are loopback or Tailscale only (`adminHttpProblem`; the bearer is replayable in cleartext). CORS
  allows `https://rechrome.pages.dev`, loopback pages and `admin.json` `origins`. The page redeems
  a link only after a click, and replaces a stored key only for the same `admin.json` `machine`
  id. Never route an admin token through a listener or a share room. What opens this
  computer's files or hands out a key stays local (`localOnly` in `manage-api.ts`; a share made with an admin key still reaches folders that are open already), and `can` in the state tells the page. The page is
  often newer than the daemon: hide what `can` doesn't name. A new sharing option of the CLI needs a field: `manage-options.test.ts`. Build the page with
  `NODE_ENV=production` (bun test sets `test`, which changes the bundle).
- **Other computers are changed only on the machine itself** (`computersApi` in `manage-api.ts`): an admin key may look, check and close
  a session, but not add, remove, accept, set or turn choosing on or off. It would send this computer's sessions elsewhere. The settings
  window and `rech computer` change `computers.json` by the same functions (`computers.ts`), and only `enabled: true` turns choosing on.
  Removing the last computer turns it off, or the next one that is added would be chosen without a click.
- **WebRTC = the same HTTP API over an e2e-sealed DataChannel** (`webrtc.ts`, `e2e.ts`, ported
  from agent-yes). serve's `handle()` serves both sockets and WebRTC; never add a route that
  only checks transport, always go through `credentialForBearer` + `authorizeCredential`.
  The client side is a detached loopback bridge per credential (`~/.rechrome/bridges/`), so
  `transportUrl()` rewrites `RECHROME_URL` and the rest of the client stays plain HTTP.
- **node-datachannel is native**: trusted dev dependency here; a global install gets it lazily in
  `~/.rechrome/webrtc` (`loadRTC`). Keep it out of bundles (`--external node-datachannel`).
- **A command is sent once.** Whoever loses an answer says what is known: `notSent` when no connection stood (over TLS:
  before the certificate was accepted), else `notReplayed`, "it may have run". Only `notSent`, a refused connection or the
  daemon's `restarting` lets a client send it again; read-only commands (`isIdempotentCommand`) aside. A timeout or a helper
  (`client-daemon.ts`) that dies once it has the command counts as sent. Test with `client-sent.integration.test.ts`.
- **Another computer by name** (`computers.ts`, `rech --on desk open …`): the daemon here (A) sends the commands of a session to
  the daemon there (B), with a computer share's key. Without `~/.rechrome/computers.json` nothing of it runs. Easy to break:
  - A session's place (`computer-sessions.json`) is on disk before the first byte leaves, and never changes by itself. It goes only
    when no other command of the session is under way and no `open` was sent since: one too many does no harm, one too few leaves
    a session there that nobody can reach. An `open` without an answer keeps it for 70 s, whatever B says, also through a
    `close`, an owed one, and a crash of A: the file says for each session whether an `open` is unanswered, and how many were
    sent. After every `await`, look at the binding again: another command may have ended it meanwhile.
  - A command goes again only when it certainly wasn't sent (`NoAnswer.sent`). B's 401, 502 and 503 never reach the client: it
    would blame this computer's key, or wait for this daemon. A text about a failed connection must not have `ECONNREFUSED` or
    "Extension connection timeout" in it: both clients react to these.
  - The request for B is built field by field. `env` has this computer's extension token, and the identity key is a folder: B gets
    A's session id for it. `sessionIdOf` is the same on both, so another formula orphans open sessions.
  - Everything that comes back, files too, goes through A's masker: a page there can show what was typed here.
  - A tailnet address is used only while this computer has the very address of its own that was saved with it (`from`), looked up
    before each request. Without Tailscale, it leads to whoever runs the network.
  - A close that couldn't be sent is owed, and goes out before anything else does: the next session of the same name has the same
    id there.
  - B may be in other hands: `shortText` for every name of its that is printed, a limit for whatever is held in memory, and its
    `secretOut` counts only for a command that reads a secret. No error of the JSON parser goes out: it quotes the key.
  - B refuses paths and unknown commands anyway, so `unfit` refuses them before anything is sent: a path names a person and a folder.
  - A computer whose access was revoked keeps its WebRTC room for 30 days, which only says so. Without a room, it looks like a
    computer that is switched off.
  - `/load` is a GET, so asking doesn't count as use and holds back no restart.
  - rech chooses by itself only when the file says `enabled: true`, which only `rech computer on` writes (`isOn`). No variable, project
    file, invite or answer of B may turn it on. While it is off nothing is asked with `/load?figures=1`, measured for oneself, or remembered.
  - Whether a program asks, and where `RECHROME_URL` is from, only the client knows: it sends `balance`. Without that (an older
    client, a person, an exported address) a session opens here. The Rust client hands over as soon as the file exists.
  - The choice (`weigh`) waits for nothing between reading the figures and `startedOn`: ten opens at once must see each other, or
    all go to the same computer. One that stays here counts at once too (`coming`). And it runs in `inTurn`, so that 20 opens of one session make one choice.
    After the wait for figures it looks at `isOn` and at each computer anew: `off`, `--drain` or `rm` may have come meanwhile.
  - Another computer is tried only after `NotRun`, only for a session that rech placed (`on: "policy"`), and only while nothing ran
    there (`hasRun`). A profile where Chrome's extension didn't answer isn't `ready` until its link comes up anew or an `open`
    works: time alone doesn't cure it.
  - An `open` waits 0.3 s for figures, so asking for them may take one way there and back, not two: `Ways` sends no look before a
    `/load`, and the listeners keep connections open for 120 s (`idleTimeout`). Until the way was measured on an open connection,
    a computer isn't chosen (`isFresh`): it would count as next door.
  - What another computer refused keeps a project away for 30 days (`needs`). So only whole commands count (`COMPUTER_REFUSED`,
    run-code) and addresses of this computer, never an option that can be written differently. `--on` ends it, also while rech is off.
  - What has to be here is in `staysHere` and `leadsHere`: also an address inside the address, as a login that returns to localhost or to an app (`com.example.app:/cb`).
    The log has the numbers of each choice, never the page's address.
  - For tests, `RECH_TEST_LOAD=<file>` gives the daemon its figures.
  Test with `computers.test.ts` (the rules, with a clock of its own), `computer-load.test.ts` (figures and cost) and `computers.integration.test.ts` (real daemons).
- **Signal servers are untrusted** (`signal-relay.ts`, `signal/cloudflare/`, protocol in
  `docs/signal-selfhost.md`). Deploying the default one (rechrome.pages.dev) touches the user's
  Cloudflare account: ask first.
- Test with `share-webrtc.integration.test.ts` (real daemon + CLI in temp HOMEs, loopback ICE via
  `RECH_ICE_SERVERS=[]`). New modules must also go in the integration tests' copy lists and in
  package.json `files` + `prepublishOnly`.

## Never modify node_modules

This repo has **vendored forks** in `./lib/`:

- `lib/playwright/` — fork of `microsoft/playwright`
- `lib/playwright-cli/` — fork of `microsoft/playwright-cli`
- `lib/playwright-multi-tab/` — fork of `microsoft/playwright-multi-tab` (contains its own nested `lib/playwright/` and `lib/playwright-cli/`)

**Rule:** when a fix is needed in playwright / playwright-core / playwright-cli source, edit it in `./lib/<fork>/` (the patched source). **Never** edit anything under `node_modules/` — those copies are regenerated on install and patches there are lost.

If a `node_modules/.../playwright-core/lib/...` file appears to be the one actually being executed, the fix is to:
1. Edit the corresponding source in `./lib/<fork>/` (e.g. `lib/playwright/packages/playwright-core/src/...`)
2. Ensure the build/link wires the fork into whatever consumes it (rebuild, `npm link`, vendored copy refresh, etc.)
3. Verify the live runtime picks up the patched code

If the consumer is the globally-installed `playwright-cli-multi-tab` binary, that binary points outside this repo — switch the daemon to invoke a CLI from this repo's `./lib/` instead.

## `rech setup` & profile provisioning (token + extension)

How a profile gets its auth token and extension, and the platform constraints behind the design:

- **Token lives in the extension's `localStorage['auth-token']`** (per-profile; random 32-byte base64url). The
  extension makes it by itself right after it was installed, updated or started (0.3.1: `priority.ts` opens the offscreen page for it).
  Older ones make it on the first load of `status.html`/`connect.html`. `ui/token.ts` is the only place that makes tokens: never put an
  `await` between its look and its write, or two pages make two. The daemon's token-bypass
  connect compares `?token=` against this value (`extension/src/ui/connect.tsx`).
- **`rech setup` auto-reads the token** straight from the profile's `Local Storage/leveldb`
  (`readExtensionTokenFromProfile` in `extension-token.ts`) — read-only, never takes LevelDB's lock,
  safe while the user's Chrome runs. Decode SST prefix-compressed keys, Snappy blocks, and WAL write
  batches; match the exact extension origin and select the greatest internal sequence number,
  including deletions. Never restore the old raw `auth-token` byte scan: it picked an obsolete token
  from `000005.ldb` while missing the current compressed value, causing repeated Invalid token /
  connection timeouts. Both default and explicit `--profile` clients refresh the registry before
  connecting. Setup needs **no manual paste**; `--token`/`RECH_TOKEN` still override for headless cases.
- **Extension install still needs a one-time GUI "Load unpacked"** in the target profile. There is no
  non-GUI install path for the user's real Chrome: Secure Preferences is HMAC-signed (can't forge an
  install entry), and **branded Google Chrome 149+ rejects `--load-extension`** outright (stderr:
  `--load-extension is not allowed in Google Chrome, ignoring`). setup opens the install guide in the
  *correct* profile (`openInChromeProfile` via `--profile-directory`) — a new tab, never a restart.
- **On Windows and macOS, setup shows a window of its own** (`onboard.ts`, `onboard/guide.ps1`, `onboard/guide.js`); Linux, and a window that
  can't open, have the guide in the browser (`createSetupGuide`). All decisions are in `onboard.ts` (`nextStep`, `runOnboarding`): the
  script only draws `state.json`, opens the page, holds the folder, and writes `events.jsonl`. Easy to break:
  - "Can't be read" is not "off": `hasDeveloperMode` answers undefined, and the account's value comes first, whichever of Chrome's
    two files has it. Chrome writes both up to 10 s late, so never wait for a tick before the folder can be dragged.
  - Chrome itself turns unpacked extensions off without Developer mode (`isHeldBack`, reason 1 << 24), and after a reset of its protected
    settings that stays although the mode is on. The extension's own switch does nothing then: the mode has to go off and on again.
  - Never tell anybody to remove the extension: that deletes the profile's token. Another folder is replaced by dragging ours on top.
  - chrome:// addresses on the command line give an empty tab on Windows. The window opens `<route>/open/<number>` and sends that same
    tab on; it knows Chrome's window by the number in the title. That page must have no text field: it could pass for the address bar.
  - A folder dropped while Developer mode is off leaves Chrome's page counting (`DragWrapper`): it takes no other one until F5 (`reload`).
  - The drag offers Copy and Link, never Move: let go over a folder of the Explorer, that would take `~/.rechrome/extension` away.
  - `guide.ps1` is ASCII with a BOM, for Windows PowerShell 5.1. Texts belong in `ONBOARD_TEXT`, in all three languages, and what differs on
    a Mac (Cmd+R, the folder picker, Automation) in `MAC_TEXT`.
  - Everything it says, each step and the end go to `~/.rechrome/logs/setup.log` (`setupLog`). `started` with its process id comes before
    anything that can crash: only by that does setup notice a dead window. An error in a `catch` there goes to `Problem`.
    Only `closed` means that a person closed it: after an error (`failed`) the browser's guide opens, and nobody has declined.
  - On Windows it always starts by a one-time task (`windowsGuideTaskCommand`), from SSH and administrators' terminals as well.
  - The extension makes its token by itself, and Chrome has it on the disk 6 to 10 s later. Setup waits `TOKEN_MS` for it (step
    `token`), and only then has the window open `status.html`: for an older extension, or a disk that can't be read. In session 0 setup must not start Chrome (`openAtScreen`), so the window
    opens `status.html` (`statusPage`) and says "Done" only once setup has the token.
  - A window that setup can do without (`optional`) must end by itself: nobody may be at the screen. Who closed it isn't asked again.
  - Which version runs, only the daemon knows (`extensionLinks` in `/ping`), and only for registered profiles. No link doesn't mean an
    old version: Chrome may just be closed. Only without one while a session is open is it from before 0.2.6 (`renewWorker`). From
    0.2.6 on the daemon reloads it, which takes longer than its 30 s between two looks.
  - On a Mac it is a script for `osascript` (JXA), which setup starts itself (`openMacView`): so it closes within a second when setup is
    gone. Over SSH there is no screen (`--at-screen`): setup says so and goes on as before.
  - JXA dies without a word when JavaScript's `null` goes in for an object (write `$()`), and at `convertPoint:fromView:`. `NSDraggingSource`
    can't be named among a class's protocols. The drag offers no `Generic` either: for the Finder that can mean Move.
  - chrome:// on the command line is dropped on macOS too. The page is sent on by Apple events, from a program of its own (`--open-page`):
    macOS holds that up while it asks for permission (Automation), and the window goes on. It asks each Chrome by its process id, because
    `tell application "Google Chrome"` may reach one with other data. After a no (-1743) nothing asks again: window and page say what to do.
  - The Mac's window never takes the focus, stands beside Chrome's, and moves only until the person has moved it (`spot`, `place`).
  Test with `onboard.test.ts`: on a Mac it also builds and runs the script without showing it (`--self-test`, `--hidden`).
  The other script is only read and tried on Windows, and there `scripts/guide-e2e.ps1` goes through
  the whole setup with a real drag (`.github/workflows/onboard.yml`; pictures in its artifact). Only for disposable computers.
  - On a Mac setup passes its own process id to `guide.js`: the window ends when its parent is another one. A failure to open the page
    that comes late (`isPast`) only goes to the log: the person has gone on by hand by then.
  - Objective-C's `BOOL` is `bool` on Apple's processors and `char` on Intel's: a class of `guide.js` that names the wrong one isn't
    made, and the window doesn't open. It asks macOS (`isBool`), and the tests run on both.
  - `scripts/guide-e2e-mac.ts` goes through a whole setup with a real mouse on GitHub's Macs, macOS's question about Automation included
    (it uses the default profile: never here). Command has to be let go with a key event of its own there: with Command held, a drag
    means "move", which the window refuses, and the drop has no effect.
- **Setup without access to Chrome's folder** (`chromeAccess`, `getTokenFromPage`, `token-handover.ts`): a page of the extension sends the
  token after a click on Allow (`setupRequest.ts`, `setupCard.tsx` in the fork). Where setup can read the folder, nothing of this runs. Easy to break:
  - "Refused" is not "missing": go by the error's code (`pathState`), never by `existsSync`, which says false for both. Chrome makes a new profile
    for a folder that it doesn't have, so a folder that can't be seen has to be registered, or come with its whole path from `chrome://version`.
  - The address is in `ps` and the history: only a port and a hash go in there. The hash covers setup's key and both names, or a program could vary
    them until its page shows the terminal's code. The page refuses names that aren't clean, and never cuts them.
  - One key pair for one page. Whoever knows setup's key finds a second page key with a wanted code in seconds. So another page, also a
    reload, ends the pair, and setup goes on at a new address, at most 5 times.
  - The page can't tell which profile it is in, so say what it was asked for, not what it is. A token of another profile only shows as
    "Extension connection timeout" (`mayBeWrongToken`): then a new hand-over. Save nothing before the connection check.
  - Nothing can be ticked, so `runOnboarding` with `allow` tells nobody that a drop did nothing, and is done with the token alone. The page
    comes only with the button: the folder may not be loaded yet. `guide.ps1` has no such button, so on Windows the browser's guide does it.
    The browser's guide has the button too (`asks` in `buildSetupHtml`), and without a terminal nothing else opens the page.
    Where only `Local State` can't be read, the load can be seen, and the window then opens the page by itself (step "allow").
  - The person may open the address in a session's tab. So the extension's worker refuses every client on its status page: input, pictures,
    reading and scripts (`isForPersons` in the fork's `protocolHandlers.ts`), and the daemon keeps scoped listeners and shares off
    every page that isn't a website, also those where a session's tab starts (`guardPage` in `computer-share.ts`). The worker
    must not let an answer wait for that check, or events overtake it. It refuses a script with an error of the script: after
    any other error, Playwright tries again until its time is up.
  - A session carries out commands side by side, each on the tab that is current by then. So for shares and scoped listeners, a change
    of tab waits for the commands before it, and later ones for the change (`takeTurn` in `computer-share.ts`). A new command that
    changes the tab belongs in `CHANGES_TAB`. One that takes long can go without a turn only if it asks its own page.
  - `token-handover.ts` here and the page in the fork have to change together: the test "Allow in the extension's page" in
    `session-tabs.browser.test.ts` has both. The rest is in `setup-access.test.ts`: a whole setup, in which no program is started.
- **An account can move to another folder** (somebody signed in to it in another Chrome user). Until setup has saved that, everything that
  goes by the account's name finds the former folder: the daemon's folder, its link, its version. So the check names the folder
  (`probeProfile` in `setup`), and nothing is saved before it worked.
- **`rech provision-profile <name> --experimental`** is the only fully-automated path: it runs on
  **Chromium / Chrome for Testing** (which still honors `--load-extension`), launches headless with
  `--load-extension`, seeds the token into `localStorage` over CDP (`provisionExtensionToken`), and
  registers it. Managed profiles carry `load_extension=<dist>` in `RECHROME_URL`; the daemon forwards
  it as `PLAYWRIGHT_MCP_LOAD_EXTENSION`, and the patched `cdpRelay.ts` re-adds `--load-extension` and
  **forces the Chromium executable** on every launch (branded Chrome would ignore the flag). This is
  a clean browser (no logins) — gated behind `--experimental`, not the default.
- **The relay-side `cdpRelay.ts` patch is pinned on `main`.** The `lib/playwright` submodule tracks
  the fork's `main` (`snomiao/playwright`), which carries it (commit `ace5051d1` re-adds
  `--load-extension` + forces Chromium for `PLAYWRIGHT_MCP_LOAD_EXTENSION`). The old `sno-dev`
  branch is superseded. **`--experimental` still needs a rebuild** in `lib/playwright/`
  (`node utils/build/build.js`) so the patched `coreBundle.js` is what runs; without it, a managed
  profile is seeded fine but `rech open` launches without re-loading the extension and the
  token-bypass connect fails. Always push the fork before bumping the pin, so fresh clones / CI
  can fetch it.

## Building & verifying the vendored playwright / extension

Hard-won notes — a source edit not taking effect at runtime is almost always one of these:

- **The one-shot build does NOT transpile `playwright-core` `src/` → `lib/`.** Its tsconfig is
  `noEmit: true`; `lib/` is produced by **esbuild bundles** (`lib/coreBundle.js`, `lib/entry/*.js`,
  `lib/tools/cli-client/*.js`), not tsc. Standalone `lib/.../*.js` files can be stale leftovers and are
  not what runs. After editing core source, rebuild and confirm the change landed in the **bundle** that
  actually runs (`grep` the built `coreBundle.js` / entry bundle), not a same-named standalone file.
- **The extension has two separate vite builds.** `vite.config.mts` builds the UI pages (e.g.
  `connect.*`, `status.*` → `dist/lib/ui/*.js`); `vite.sw.config.mts` builds the **service worker**
  (`background.ts` → `dist/lib/background.mjs`). A background/service-worker change needs the SW build;
  a UI change needs the UI build. Rebuilding the wrong one silently leaves the old code — this also
  produces **false-passing negative controls** (revert + rebuild the *wrong* bundle = the test still
  runs the change).
- **After any extension rebuild**, re-sync the shipped copies (repo-root `extension/` *and*
  `~/.rechrome/extension`) from `lib/playwright/packages/extension/dist`, then the unpacked extension
  must be **reloaded in Chrome** to drop cached code (ask the user; never restart Chrome).
- **Verify extension changes in the isolated test harness, never the user's Chrome.**
  `npm run test-extension` (in `lib/playwright`) launches its own throwaway Chrome via
  `PWTEST_EXTENSION_USER_DATA_DIR` + `--load-extension`. Always run a real negative control (revert the
  fix, rebuild the **correct** bundle, confirm the test fails) before trusting a green run.
- **The connect flow has two paths: token-bypass and Allow-click.** The daemon uses **token-bypass**
  (auto-connect, no UI click). A test that only drives the Allow-click path (`clickAllowAndSelect`)
  misses bypass-only bugs — cover token-bypass explicitly.
- **The npm tarball's CLI (`vendor/`) is unpacked from the committed `vendor-src/`**, which must be
  built from the pinned submodules: `vendor-src/SOURCE` records the commits, and release CI fails
  (`scripts/check-vendor-src.sh`) on a mismatch. The weekly `refresh-vendor.yml` bumps the pins to
  the forks' main + rebuilds + opens a PR when a fork moved. Bumping a pin by hand? Also run
  `scripts/build-playwright.sh && scripts/refresh-vendor-src.sh` (or trigger the workflow).
- **macOS TCC: a launchd/oxmgr-started serve cannot read `~/Library/Application Support/Google/Chrome`**
  (EPERM on Local State and the profile's leveldb) unless its bun binary has Full Disk Access; a
  Terminal/agent-started one inherits the grant. The relay's install check then reports a misleading
  `Playwright Extension not found`. serve detects this at startup and says so in its log, `/ping`
  (`rech status` → `chrome: ⚠`) and the failing open. Resolve profiles from `~/.rechrome/profiles.yaml`
  (never TCC-guarded), not Local State. Reproduce with a throwaway LaunchAgent on another port and a fake
  `HOME` (symlink its `Library/Application Support/Google/Chrome` to the real one); never bind 13775.
  See `docs/macos-daemon.md`.
- **Chrome gets its environment from serve** (`playwrightCliEnv`), when rech is the one that starts it. Without `ProgramFiles`, Chrome on
  Windows takes itself for one that isn't installed for the whole computer, can't use the key of its cookies and deletes them: the user was
  signed out of every site. So never shorten `DESKTOP_ENV`, and never add `USERNAME` (the sockets' names come from it). Test for real
  with `scripts/cookies-e2e.ts`, only on GitHub (`.github/workflows/cookies.yml`; its `--old` run has to lose them).
- **serve sends most commands to the session's process itself** (`runOnSession` in `serve.ts`), parsed by the vendored CLI's
  own `sessionRequest()`. The CLI is started only for its own commands (`open`, `close`, …), a session that isn't open, and
  mistakes, which it explains. Both ways must behave the same: `run-on-session.test.ts` compares them for every command.
  - A session's process outlives the daemon, so it may be older. What it doesn't know goes beside `args`, where it is ignored
    (`wait`): an unknown option fails the command.
  - A ref can be older than the page: a command that shows no snapshot doesn't read it, and a page changes by itself. So the
    page compares an element's role and name when a command first uses its ref, in the step that hands it out
    (`aria-ref=17:e5`: `ariaRefs.ts` and `hasAriaRef` in the fork). After that the command may change it: a script presses
    "Play" and reads "Pause". Never read the page again for that: a reading gives the refs to what is there now, and
    `click e7` hit another row's button, or one on the next page. The refusal names what the element is now and gives that
    a ref of its own. An element keeps the refs of what it has been: "Save" has its old one again after "Saving…".
  - What an earlier script left behind (a promise, a route handler) can fail during any command. The answer says so under
    Events, and the command still succeeds. Older sessions report it as the command's error: judge `tab-list` by its list
    (`listsTabs`), or `open` starts the browser anew.
- **A snapshot file is on disk before anybody looked for passwords in it.** So `/files/` serves a text file at once only when
  the command that wrote it has scanned it (`checkedFiles` in `serve.ts`) and the session says that the file is its own
  (`wrote`, `ownFiles` in the fork's `response.ts`). Anything else waits for the commands in flight, never for later ones: that
  starved downloads until the client saw ECONNRESET. A failed download fails the command only when the file is its purpose
  (`wantsFile` in `editor-input.ts`, and its Rust copy). A command that runs for long and writes no unchecked text (`record`,
  `read-headers`) leaves `runsInFlight` at its start, or the clicks that it films wait for its end.
- **A file that arrives late waits in the session's process** until an answer hands it over (`handsOver`, and `takeDownloaded` for `close`), however
  long that takes: never judge it by its age. What rech asks a session for itself goes with `aside: true`. Without it, such a question
  eats what the user's next command should say: files, failed downloads, console messages, a changed title.
- **A page's download in the user's own Chrome** (#200): Playwright has the browser put files into a folder of its own, and an extension can't.
  The debugger says that a tab starts a download, Chrome's list of downloads says where the file is, and only the order links them: the
  entry comes right after the event, with the same final address (`downloads.ts` in the fork's `packages/extension`). For a link with
  target=_blank there is no such event, and the entry has the new tab's first address. The relay (`downloads.ts` in the fork's
  `tools/mcp`) copies the file to where Playwright looks for it. The user's own copy stays.
- **A fetched download stays for 30 s**, for a client whose connection broke off (`fetchedDownloads` in `serve.ts`). Meanwhile
  no answer lists it again, its name is free, and its timer deletes only that very file: a page exports the next one under the
  same name.
- **A daemon (`serve`) change needs the daemon restarted** (`oxmgr restart rechrome`) to take
  effect; the daemon runs the `serve` source directly (no build step). Restarting it does not touch
  Chrome or live browser sessions (macOS and Linux; for Windows see #162).
- **An installed daemon restarts itself into an update** (`restartWhenQuiet` in `serve.ts`): a trial
  start in an empty HOME first, then when nobody uses it (`inTheWay`), through its supervisor's own
  command (`supervisorRestart`). Never by exiting: oxmgr counts exits and leaves a process stopped after
  its `--max-restarts` (10 by default). A checkout's daemon never does this. Easy to break:
  - `~/.rechrome/restarting` is there meanwhile. Commands on the same machine wait for it
    (`waitForRestart`), and the next daemon reads in it whose the open sessions are. Whatever else only
    lives in the daemon's memory has to go in there too, or has to hold the restart back in `inTheWay`.
  - A secret never goes to disk. What the daemon masks (typed, read, or seen in a password field) is handed on
    sealed, in the memory of the sessions' own processes (`SecretMasker.seal`, `keptInSession`), and only the
    key is in the note. Every open session keeps all of it: a page can show what was typed in another session that is
    closed by now. A session with a secret holds the restart back only while no open one can keep it. When none is open at
    all, the restart waits for one, up to 12 hours (`KEEPER_WAIT_MS`).
  - The trial must not reach the user's state: anything a starting daemon binds or writes outside HOME
    needs an off switch there (`trialStart`). It runs in `/`, never in the temp folder: a daemon obeys the
    `.env.local` of every folder above it, and in `/tmp` anybody can put one.
  - Only what a valid key asked for counts as use, or a stranger who keeps asking holds every update back.
  - From the supervisor's command on, the daemon takes no more commands (503 with `restarting`, which the
    client sends again) and closes its WebRTC connections. If the command fails, all of that is taken back.
  - A LaunchAgent has to name `rechrome-cli.mjs`, not `rech`: that one is a native program after its first run.
  - Test: `self-restart.integration.test.ts` (`RECH_RESTART_POLL_MS`).
- **The tray icon and the settings window aren't in the npm package** (`desktop-apps.ts`). When `tray/` or `ui/` change on main,
  `.github/workflows/desktop.yml` builds them into a prerelease of their own (`desktop-…`) and opens a pull request with
  `desktop-apps.json`, their names and checksums. Users get them with the release after that one is merged. Easy to break:
  - Nothing is saved before its checksum is right, and the address is no setting: a project's `.env.local` could change it.
  - Never replace the files of a `desktop-…` release: published versions of rechrome know their checksums.
  - `rech setup` starts a tray that is there, and never downloads one. A running tray stays until `rech tray hide`.
  - What they are built from is listed in `SOURCES` (`scripts/desktop-apps.ts`) and twice in the workflow; a test compares them.
  - Tests never show an icon or a window: stand-in programs, and a `ps` of their own (`desktop-apps.test.ts`).
- **Every pull request runs `bun run test` and the tab tests in a real browser** on GitHub
  (`.github/workflows/test.yml`). The suite has time limits that a busy Mac misses: believe that run. The tab tests run with
  the pinned Chromium and with the newest Chrome for Testing (here: `RECH_TEST_CHROME=<path>`), on Mondays too. A new Chrome
  can break what the pinned one hides: 159 calls the address of a new tab `""`, which was `":"` before, and downloads there
  got lost.

## Driving rech as a client (screenshotting a page)

For an agent that just wants to *use* rech to open/verify a URL in the user's Chrome:

- **Package is `rechrome`, CLI alias `rech` — `bunx rech` 404s.** Not on PATH; run `bun rechrome.ts <cmd>`
  from this repo (or `bunx rechrome <cmd>`).
- **Env:** `PLAYWRIGHT_CLI="bunx playwright-cli" PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"`
  (npm `playwright-cli` works when the vendored fork isn't checked out). It auto-loads `RECHROME_URL`
  from the nearest `.env.local` (walks cwd→root). Explicit environment variables win over files,
  so `RECHROME_URL='http://KEY@host:13775' bun rechrome.ts status` overrides the saved URL.
- **`bun rechrome.ts status` first.** "bearer key rejected" = the `<KEY>@host` in the URL is an old one (it
  survives restarts, but `rech listener rotate-key` and a new setup change it) → ask the user for a fresh `RECHROME_URL`.
- **Commands:** `open <url>` · `screenshot [--full-page] [--filename x.png]` · `resize <w> <h>` ·
  `eval "() => …"` (add `--wait none` when it only reads) · `upload <file> [--into <ref> | --drop <ref> | --paste [<ref>]]` (an image into a
  picker/file input/drop zone/editor; `--into <button ref>` clicks the "add image" button and fills
  its chooser. On a shared listener the host must first run `rech listener set <name> --uploads`). Screenshots download to `<project root>/.rechrome/output/` (the worktree root; the folder git-ignores itself).
- **Each call is a SEPARATE session.** An `eval` that scrolls does NOT persist into the next
  `screenshot` (it re-opens at top) — but **`resize` DOES** persist (it's a window property). To shoot
  below the fold on a page that scrolls an inner container (where `--full-page` only captures the
  viewport): `resize` the window tall so everything lays out without inner-scroll, `eval` the target's
  `getBoundingClientRect()` for its y, `screenshot`, then crop (e.g. PIL). Mobile view = `resize` to a
  phone width.
- **It's the user's real Chrome:** `resize` back to a normal size when done, and never quit/restart it
  (see the top rule). Browser HTTP cache is real — add a `?cb=<ts>` cache-buster after a deploy.
