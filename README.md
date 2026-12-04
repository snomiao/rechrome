# rechrome — Remote Chrome

[![npm](https://img.shields.io/npm/v/rechrome)](https://www.npmjs.com/package/rechrome)

<p align="center"><a href="#let-an-online-agent-use-your-chrome"><img src="docs/demo.svg" width="880" alt="How rechrome lets an online AI agent use your Chrome: on your computer, rech share makes a link for one Chrome profile; you paste it to an AI agent that has a real browser; the agent opens the link and connects, end-to-end encrypted over WebRTC; it opens example.com in a new tab group of your signed-in Chrome and reads the title; every action shows in the Audit tab, and rech share revoke ends its access."></a></p>

CLI proxy for running [Playwright](https://playwright.dev/) commands on a shared remote browser. Run a server on a machine with a browser, then send commands from any client.

Built on top of [playwright-multi-tab](https://github.com/snomiao/playwright-multi-tab) — a patched Playwright fork with multi-tab and multi-session browser automation.

## Features

- **Your real Chrome, from anywhere** — drive a logged-in Chrome profile from scripts, agents, or other machines
- **Session isolation** — each git worktree gets its own browser session (tab group) automatically
- **Per-project files** — screenshots, downloads and tab recordings land in `<project>/.rechrome/output/`
- **Share through any proxy** — Tailscale Serve, Caddy, nginx, cloudflared; one command on the client to connect
- **Security** — per-listener keys and profile allowlists, scoped remote commands, path traversal protection ([read this first](#share-security))

## Share security

> [!WARNING]
> **rechrome is a developer tool, not for people without a technical background.** Its job is to share
> a real, signed-in Chrome profile with agents and other machines: whoever holds one of its keys
> controls that profile, and its admin access reaches the whole computer. Don't install it unless
> you have a security model in mind: who gets which key, what that key can reach, and how you take
> it back.
>
> **The risk is per Chrome profile.** Whoever drives a profile through rechrome (you, a script, an AI
> agent, a teammate on a share link) acts as every account signed in to it. So the person who owns
> that profile, whose mail, banking and cloud consoles are signed in there, should read this section
> before the profile is connected or shared, even when someone or something else sets it up.

**What a key reaches**

- **A link to a profile is the whole profile**: every site it is signed in to, in every tab. One tab
  isn't a boundary: once a link can click and type, it can navigate that tab anywhere. Chrome shows
  "started debugging this browser" while a client is connected.
- **Flags widen it.** `--eval` lets the link read page data and copy it out (copies survive a
  revoke). `--read-secrets`, `--read-cookies` and `--read-headers` let credentials leave, so a
  signed-in session can keep working after you revoke. Image uploads (`rech upload`) are on
  unless the host runs `rech listener set <listener> --no-uploads`.
- **Admin access and the local management listener reach the whole computer**: any code, any file,
  every profile. They use their own keys and never go into a share link
  ([details](#the-settings-window-or-the-settings-page)).
- **Links and tokens are secrets**: whoever has one has its access. Send invites privately, prefer
  single-use invites and expiry, and revoke what you no longer use: `rech share revoke <share>`,
  `rech admin revoke <name>`. `rech share ls` and `rech admin ls` show what is out there.
- **An invite link works from any browser.** Its page (rechrome.pages.dev/share/) has a Connect
  button, so anyone holding the link, an AI agent included, can control the profile from any
  browser with nothing to install ([details](#let-an-online-agent-use-your-chrome)).
- **What a link holder does is audited**, from the terminal or that page alike. Every command
  (which share and device, the page it acted on, ok / error / refused), every refused key (a flood
  from one address is one entry and a count) and every change to a share or admin link is recorded
  on this computer only, without typed text or secrets. Review it in the **Audit** tab of the
  settings (`rech ui`, or `rech admin link` → rechrome.pages.dev/admin/); see
  [Audit](#the-settings-window-or-the-settings-page).

**Chrome's own prompts.** Tested through the extension bridge on Chromium:

| Prompt | With rechrome |
|---|---|
| Page dialogs (`alert`, `confirm`, `prompt`) | Answered with `rech dialog-accept [text]` or `rech dialog-dismiss`; share links can answer them too |
| Saved passwords | Chrome fills saved logins into the pages rechrome drives, as it does for you (with no fingerprint step if you turned that off). Snapshots mask every password field, but a link with `--eval` or `--read-secrets` can read a filled one: sharing a profile with those flags shares its saved passwords |
| Passkeys (Touch ID, iCloud Keychain, a phone, a security key) | Need someone at the computer: Chrome's passkey window is outside the page, and rechrome can't approve it. A link can't use your passkeys |
| Site permission requests (location, notifications, camera, microphone) | Chrome's own prompt; rechrome can't answer it. What the profile already allows a site applies to whoever drives it |
| HTTP basic-auth sign-in | Not supported yet: the page fails to load |
| File pickers | `rech upload` |

## Install

```bash
bun i -g rechrome          # or run once with: bunx rechrome <command>
```

This gives you `rechrome` and its short alias `rech` — the same program. Requires [Bun](https://bun.sh/) ≥ 1.0;
the patched multi-tab Playwright CLI is bundled, with no browser download.

## Tutorial

### 1. Set up Chrome on this machine

```bash
rech setup
```

Setup installs the background daemon, asks which Chrome profile to use, and opens an install
guide **in that profile** for the one manual step Chrome requires: *Load unpacked* the extension
at `chrome://extensions`. It then reads the extension's token itself and verifies the connection.
Pick the profile up front with `rech setup you@example.com` (same as `--profile you@example.com`).

Check it:

```bash
rech status            # is it working: the URL in use, the daemon, the current profile
rech profile           # every Chrome profile and whether it is connected
```

The `CONNECTION` column checks each profile's default session for the current worktree without
opening a browser: **Connected**, **Registered / idle**, **Registered / unknown** (the check could
not complete), or **Not set up**. `ACCESS` lists the listeners that serve the profile.

### 2. Drive the browser

```bash
rech open https://example.com
rech screenshot                         # saved to <project>/.rechrome/output/
rech tab-list
rech eval "() => document.title"
rech --profile work@example.com open https://example.com   # another registered profile
rech --isolate open https://accounts.example.com           # throwaway session, e.g. for a login flow
rech --isolate=login open https://accounts.example.com     # named isolated session: reused by later
rech --isolate=login fill-secret e12 --from-env PASSWORD   #   --isolate=login commands (same tabs)
rech session close login                                   #   until you close it (rech session ls lists it)
```

Any [playwright-cli](https://github.com/snomiao/playwright-cli) command works after `rech`. When a
name clashes with one of rech's own (`status`, `--version`…), use `rech pw <args>` to forward it
verbatim: `rech --version` prints rechrome's version, `rech pw --version` playwright-cli's.
Commands from the same git worktree share one browser session, so tabs you open persist
between calls; another worktree gets its own. `-s=<name>` opens a named sub-session.

#### Passwords and 2FA codes: `fill-secret`

`rech fill <ref> <password>` puts the password in the command line, the daemon log and the output.
`fill-secret` keeps it out of all three:

```bash
rech fill-secret e7 --from-env SITE_PASSWORD --allow-domain '*.app.example.com'
rech fill-secret e9 --totp-from-env SITE_TOTP_SEED --env-file ~/secrets/.env --allow-domain '*.app.example.com' --submit
printf '%s\n' "$PW" | rech fill-secret e7 --from-stdin
```

The client reads the value (or computes the TOTP code from a base32 seed: SHA1, 6 digits, 30 s; the
seed never leaves the client) and sends it outside the command's arguments. The daemon hands it to
the browser over the session's local socket. `--allow-domain` is checked against the host of the
field's own frame (an allowed page can't lend its host to a cross-origin iframe), and the fill goes
to that exact element, so it fails rather than types into a page that navigated after the check.
Snapshots echo input values, so the daemon shows `***` for the value in this and every later output,
log line and saved snapshot file: passwords until the daemon restarts, TOTP codes for 15 minutes.
Profile-scoped listeners accept `fill-secret` with its own flags.

Every password field is masked in snapshots, whoever filled it (you, Chrome's autofill, or
`fill-secret`): when an output carries a snapshot, the daemon reads the live values of all
`input[type=password]` fields in every frame (plus fields marked as passwords by `autocomplete` or a
name/id containing "pass", which covers a "show password" toggle) and masks them, and also blanks
any textbox whose name reads like a password field (password, PIN, パスワード…). If that check can't
be completed, the snapshot is withheld (inline and as a file) instead of passed through.

Limits: the masking stops accidental echoes, not someone who can run `eval`/`run-code` on the
session and deliberately reads the field back encoded. A snapshot file is scrubbed right after the
browser writes it, not before (downloads wait for the scrub). The check reads the page right after
the snapshot, so a page script that clears or replaces a neutrally-labelled password field in
between can slip past; closing that needs redaction inside playwright's snapshot code. Not yet supported on a Windows daemon.

#### Copying a secret out of a page: `read-secret`

The reverse of `fill-secret`, for moving a secret that a page shows (an app's signing
secret, an API key) into a vault without it appearing anywhere:

```bash
rech read-secret e12 --allow-domain api.example.com | vault-put my-app/signing-secret
```

- `--allow-domain` is required. The field's own page host must match it.
- The value goes back in its own response field. It is never in a log line, a file or
  another command's output, and is masked in every later output.
- stdout must be a pipe: a terminal or a file redirect is refused before the host is asked.
- A label ref means its input, as with `fill`. A non-field element gives its text.
- On a shared (scoped) listener it is off until the host runs
  `rech listener set <listener> --read-secrets`. Each read is logged without the value.
  Turn it on only for links you trust with every account in their profiles: the caller picks
  `--allow-domain`, so the link can read any field it can reach, saved passwords included.

#### Copying a cookie out of the browser: `read-cookie`

Like `read-secret`, but for a cookie, including an `HttpOnly` one that `document.cookie`
and `eval` cannot see. For moving a session cookie (e.g. Slack's `d` / xoxd) from the
browser into an auth tool:

```bash
rech read-cookie d acme.slack.com --allow-domain acme.slack.com | slack auth cookie
```

- Reads via Playwright's `context.cookies()`, so `HttpOnly` cookies are included. It works over the
  extension bridge too: the relay answers the browser-level cookie query through an attached tab.
- `--allow-domain` is required, and the cookie's own domain must match it.
- Same pipe-only, never-logged, masked-afterwards rules as `read-secret`.
- On a shared (scoped) listener it is off until the host runs
  `rech listener set <listener> --read-cookies` (a gate separate from `--read-secrets`).
  A session cookie is a login: turn it on only for links you trust with every account their
  profiles are signed in to (the caller picks `--allow-domain`).


### 3. Where things are kept

| Where | What |
| --- | --- |
| `<project>/.rechrome/` | this project's `.env.local` (its `RECHROME_URL`) and `output/` (screenshots, downloads). Git-ignores itself. |
| `~/.rechrome/` | machine-wide: registered profiles, listeners and keys, the extension, daemon logs, the audit trail (`audit.jsonl`) |

`<project>` is the git worktree root (submodules count as their parent project), or the current
directory outside git. rechrome reads `RECHROME_URL` from the nearest `.rechrome/.env.local` or
`.env.local` walking up from the current directory; an explicit environment variable wins.
When editing a file by hand, quote the URL (`RECHROME_URL="…#key=…"`): unquoted, a `#` starts a
comment for some .env loaders. rech quotes it when it saves one.

### 4. Share with another machine

On the host (the machine with Chrome), make an invite. `rech share` has no default transport:
in a terminal, `rech share` asks which profile and which listeners to share over; in a script,
name them:

```bash
rech share you@example.com --webrtc --name alice
# Share "alice": you@example.com
# Invite for one device (unused, it expires …; secret: send it privately):
#   https://rechrome.pages.dev/share/#rech1_invite_7fQxC9tZp2mVb8wLrN4hdK3kT9aQ
#   or in a terminal:  rech connect rech1_invite_7fQxC9tZp2mVb8wLrN4hdK3kT9aQ
```

Opening the link in a browser shows what it gives and whether the host is online, without
using it up. The token after `#` says what it is: `rech1_invite_…` is used up as devices
connect (`--devices N`, default one), `rech1_reusable_…` (`--reusable`) lets devices join
until it expires, and `rech1_device_…` is a connected machine's own credential, never meant
to be passed on. The part after `#` never reaches a server or a chat app's link preview.

On the other machine, inside the project that should use it:

```bash
rech connect 'https://rechrome.pages.dev/share/#rech1_invite_…'
rech open https://example.com
```

Over **WebRTC** the two machines need no open port, VPN or domain. A small signal server introduces them, and then traffic flows peer to peer, end-to-end
encrypted with keys the signal server never sees. The first `rech` command after connecting starts
a small local bridge that keeps the connection open between commands.

**Opening the link in a browser shows what it gives**, without redeeming it: whether the host is
online, the share and when it ends, whether the invite is still open, its profiles, and its open
sessions. Anyone holding the link can see that. `rech connect` lists the open sessions too.

**The link is an invite, not a key.** `rech connect` redeems it once: this machine gets its own
device credential (saved to `.rechrome/.env.local`) and the invite stops working, so a link that
leaks after it was used is harmless, and if someone else used it first you'll know. Unused invites
expire after 24 hours, and WebRTC shares after 30 days unless renewed.

| On the host | |
|---|---|
| `rech share [<profile..>] [--name n]` | Invite link; in a terminal, with no transport flag, pick profile and listeners from a list |
| `--webrtc` · `--webrtc=<signal-url>` | WebRTC via the built-in `webrtc-default` listener (rechrome.pages.dev: best effort, for trying it out; no speed or uptime promise) · via your own signal server (its listener is made if needed) |
| `--lan` · `--tailscale` · `--via <listener,…>` | Direct HTTP on this network · your tailnet · existing listeners (`rech listener ls`); combine several for one link each |
| `--devices 3` · `--approve` | Let 3 devices redeem it · make each new device wait for `rech share approve` |
| `--expires 7d` · `--invite-ttl 1h` | Lifetimes |
| `rech listener add <name> --webrtc=<signal-url> [--turn <url>]… [--turn-env VAR]…` | A WebRTC listener on your [own signal server](docs/signal-selfhost.md), with optional STUN/TURN |
| `rech share ls` · `rech share devices <share> [--rm <device>]` | Shares, devices, expiry · drop one device |
| `rech share allow\|deny <share> <profile..>` | Change the profiles; the link and devices stay |
| `rech share rotate <share>` | A fresh invite; the old one stops working |
| `rech share renew <share> --expires 30d` · `revoke` · `rm` | Extend · cut it off (closes its sessions) · delete |

| On the other machine | |
|---|---|
| `rech profile` | The profiles this share gives you |
| `rech --profile <name> open <url>` | Pick one when the share has several |
| `rech -s=<name> open <url>` · `rech session ls` · `rech session close <name>` | Separate browser sessions; list and close them |
| `rech status` | Transport, share, device, expiry |

Each device gets its own browser sessions, apart from every other device and link. A share allows
navigation, tabs, snapshots, screenshots and basic interactions, but not `eval`/`run-code` or
filesystem commands (see [Remote access](#remote-access)).

**WebRTC needs** `node-datachannel`, installed on first use into `~/.rechrome/webrtc`. When a
direct path can't be found (some corporate networks, symmetric NAT), give the host TURN: add it to
a WebRTC listener as one URL, `rech listener add home --webrtc=https://signal.example.com/ --turn-env TEAM_TURN`
with `TEAM_TURN=turns://user:pass@turn.example.com:5349` (user and password percent-encoded;
`rech listener ls` shows the username, never the password). Or set `CF_TURN_KEY_ID` and
`CF_TURN_API_TOKEN` (a [Cloudflare TURN](https://developers.cloudflare.com/realtime/turn/) key; its
free tier is 1,000 GB/month) in the daemon's environment, or share `--tailscale`.

**Keep links out of git.** `rech status`, `rech connect` and `rech share --save` warn when the file
holding `RECHROME_URL` is committed, staged, not git-ignored, or readable by other users. Links
use a `rech1_` prefix and a checksum, so secret scanners can match them:
`\brech1_(?:(?:invite|reusable|device|admin)_)?[1-9A-HJ-NP-Za-km-z]{28}\b` (links made before the
labels have none).

#### Let an online agent use your Chrome

An AI agent with a real browser (ChatGPT agent mode, ChatGPT Atlas, Claude in Chrome, Comet) can
drive one of your Chrome profiles from an invite link alone, with nothing to install on its side.
A plain chat can't: it has no browser that reaches your machine.

1. Make a short-lived WebRTC share of the profile it should use (add `--approve` to let it in only
   after `rech share approve agent <device>`):
   ```bash
   rech share you@example.com --webrtc --name agent --expires 2h
   ```
2. Paste the `https://rechrome.pages.dev/share/#rech1_invite_…` link into the agent's chat with
   the task. The page explains itself: the agent presses **Connect**, which redeems the invite as
   a device named like `web: Chrome on Linux`, then opens addresses, reads the page as text (URL,
   title, the elements with refs like `e12`, a screenshot), clicks, fills, types, presses keys,
   answers dialogs and switches tabs. It can do what any device of the share can, through the
   share's own `/run`: no `eval`, no files from your disk, and the share's flags still apply.
3. Watch it: its tabs open in your Chrome, `rech session ls` lists its session, and the Audit tab
   of the settings (`rech ui`) shows each command it ran, as that device.
4. Take it back: `rech share revoke agent`, or `rech share devices agent --rm <device>` for that
   browser only. The page loses its connection at once.

The page keeps the device's credential in that browser tab (sessionStorage) unless **Remember this
browser** is ticked; **Forget** removes it. It talks only to the signal server, which sees what it
sees for `rech connect`, and to your computer over the end-to-end encrypted channel. If the agent's
browser blocks UDP, it needs TURN on your side (`CF_TURN_KEY_ID` + `CF_TURN_API_TOKEN`, or a
listener with `--turn-env`); when a connection fails, the page says which step failed (signal
server, ICE, DataChannel), so the agent can tell you.

#### Listener links (reverse proxies)

Before invites, a profile was shared as a listener's link carrying its key (`#key=…`); these
keep working. The daemon only listens on this machine until you expose a profile. One way is a
**scoped listener behind a reverse proxy** — shown with Tailscale Serve, but any proxy that
forwards to `127.0.0.1:<port>` works. The commands are identical in bash, PowerShell and
`cmd.exe`.

On the host (the machine with Chrome):

```bash
rech listener add share --listen local --prefix=rechrome --port 13776 --profile you@example.com
tailscale serve --bg --set-path=/rechrome 13776
rech listener set share --public-url https://host.example.ts.net/rechrome/
rech share you@example.com                       # prints the URL to share — it contains a secret key
```

`rech listener add` prints these follow-up lines with your port filled in. For scripts,
`rech listener port share` prints the port (`$(rech listener port share)` in bash or PowerShell).

On the other machine, inside the project that should use it (or just open the link in a
browser: it shows these commands, per shell, with a Copy button):

```bash
rech connect 'https://host.example.ts.net/rechrome/?profile=you%40example.com#key=…'
rech open https://example.com
```

`rech connect` checks that the URL answers and allows the profile, then saves it to the project's
`.rechrome/.env.local`. Remote listeners allow navigation, tabs, snapshots, screenshots and basic
interactions, but not `eval`/`run-code` or filesystem commands (see [Remote access](#remote-access)).

**Share several profiles in one link.** `rech share work@example.com personal team-dev` puts
exactly those profiles on one listener (its own key; running it again reuses it). Add
`--listener <name>` to use a listener that already has a proxy route. Its links then reach
exactly this list, and `rech listener rotate-key <name>` issues a fresh key if old links shouldn't.

**Share every profile at once.** `rech share --all` gives one link for all Chrome profiles
registered on the host. It uses its own listener (`share-all`) and key, so one-profile links you
already handed out never gain access to the others. It is a snapshot: after registering another
profile, run `rech share --all` again. On the other machine, pick a profile per command, and the
host resolves the name (exact, the part of an email before `@`, or a unique 3+ letter prefix):

```bash
rech connect '<url from rech share --all>'
rech profile                                   # the profiles that link shares
rech --profile work@example.com open https://example.com
```

On a trusted LAN without a proxy, `rech setup --listen lan --profile you@example.com` binds the
profile to your LAN address directly (plain HTTP); share the result of `rech share`.

### 5. Manage access

Invite shares are managed with `rech share` (above). Listener links:

```bash
rech share ls                                 # shares, then listener × profile, local and public URLs (keys hidden)
rech share you@example.com                    # print one URL again (add --save to use it in this project)
rech listener allow share teammate@example.com
rech listener deny share teammate@example.com
rech listener rotate-key share                # revoke: every URL for this listener stops working
rech listener remove share
rech profile rm old-test-profile              # unregister a profile everywhere (asks first)
```

`rech profile rm <name>` shows its plan and asks before changing anything (`--yes` skips the
question). It removes every alias of the profile from rech's registry and from every listener,
dropping a listener left with no profiles. A managed test profile's own folder goes to the Trash,
and its running window is closed only with your consent (`--close` when not in a terminal). A real
Chrome profile's data is never touched: it is only unregistered from rech.

Changes apply immediately; the daemon reloads its listeners without restarting Chrome.
A link's key opens **every** profile its listener allows (`?profile=` only picks the default),
so give a profile its own listener when a link should reach only that one. `rech share ls`
points out keys that cover several profiles. The local management listener is never shared.

### The settings window, or the settings page

```bash
rech ui                  # rechrome settings in their own window (Tauri)
rech admin link          # or: a link that opens them at https://rechrome.pages.dev/admin/
rech admin link --webrtc # … reachable from anywhere: no public IP or open port
```

One panel for everything above: profiles, HTTP listeners and WebRTC signal servers, shares
(invites, devices waiting for approval, revoke), live sessions, simple remote control of a profile
(screenshot, element list, click, type), the audit trail, and which browsers have admin access.

`rech ui` is a native window that reads this machine's management key itself and keeps it out of
the page. `rech admin link` prints a link like
`https://rechrome.pages.dev/admin/#?base=http://127.0.0.1:13777/api/&token=rech1_admin_…`: the
`base` says where the page reaches the machine (an HTTP socket's `/api/`, or `webrtc` for a room on
the signal server), and the token is a **single-use invite**. The page removes it from the address
bar at once (keeping only `#?base=…`, so a reload stays on that machine), asks "Add the machine at
…?", and on Add trades it for this browser's own key. A second use of the link says it was already
used (and by which browser). The page remembers several machines in the browser; open a link with
`#?base=…` to jump to one.

Admin access is **whole computer** (it can change every share and listener, and a share it makes
can run code), so it is kept apart from sharing:

- its own keys (`rech1_admin_…`, in `~/.rechrome/admin.json`), never a listener key or a share's;
- its own transports: an admin socket answers the settings API (`/api/`) and nothing else, and an
  admin WebRTC room is a separate room; share listeners and share rooms never answer `/api/`;
- an admin key opens no browser session: `/run` and every profile route refuse it, on every
  listener, and the page has no Remote control with it. It can make shares (profile access), and
  those get their own invite links;
- new admin links are made only on the machine itself (`rech admin link`, or the window's Admin
  access tab), so a lost key can't make itself new ones. `rech admin ls` lists every browser
  with access and when it was last used; `rech admin revoke <name>` ends one within a second.

Opening an `http://127.0.0.1` link from the hosted page makes Chrome ask once whether the page
may reach apps on your device (Local Network Access): allow it. For another machine use
`--webrtc` (end-to-end encrypted), `--listen tailscale`, or a loopback socket behind HTTPS
(`tailscale serve`, then `rech admin link --public-url https://<host>.ts.net/…`). An admin socket on
a plain LAN address is refused: the key would cross that network unencrypted. Pages other than
rechrome.pages.dev and loopback pages are refused; list more in `admin.json` as `"origins": [...]`.

**Audit.** The Audit tab shows what every client did with this computer's Chrome, newest first, and
refreshes while it is open. Filter it by share, device and profile; each row links to its share,
and a share's **Activity** button opens its rows. It records:

- each browser command: when, which share and device (or which listener key), the transport
  (LAN, Tailscale, WebRTC, this machine, or a proxy) and address, the profile and session, the
  command with its non-secret arguments (refs, keys, URLs with query values masked), the page it
  acted on, and the result: ok, error, or refused with the reason (a revoked share, a device
  waiting for approval, a command the listener doesn't allow, an unknown key, an admin key);
- secret-handling commands (`fill-secret`, `read-secret`, `read-cookie`, `read-storage`,
  `read-headers`, uploads) as events with names only;
- share and admin-link changes: created, new invite, renewed, revoked, expired, deleted; an invite
  redeemed or refused (a second use means the link leaked); devices approved and removed; admin
  links made, opened and revoked; and every change an admin key makes, with which key.

Never recorded: tokens, keys, passwords, cookie or storage values, the text typed with `fill`,
`type` and the like (only its length), URL query values. The daemon's log uses the same masking.
The trail stays on this computer in `~/.rechrome/audit.jsonl` (mode 0600, append-only; it rotates at
8 MB and keeps three older files; entries older than 90 days are no longer shown). Only the settings
window and admin keys can read it (`GET /api/audit?share=&device=&profile=&kind=&since=&before=&limit=`);
share listeners and share rooms never serve it.

Each listener and share is labelled by what it really exposes, not by its nominal scope:

| Label | What the other machine can do |
|---|---|
| Whole profile, while connected | Use any site the profile is signed in to; stops when you revoke |
| Whole profile, page data readable | Also read page data with `eval` and copy it out; copies survive revoke |
| Whole profile, credentials can leave | Also take cookies, secrets or headers; sessions keep working after revoke |
| Whole computer | The local management listener, and admin access: any code, any file, every profile |

Control of a browser tab can navigate it to any site the profile is signed in to, so rechrome
doesn't offer a "one tab" level once input is allowed.

## Setup reference

```bash
rech setup                                        # choose a network, then a Chrome profile
rech setup you@example.com                        # non-interactive profile selection (or --profile)
rech setup --listen lan --profile you@example.com # expose the profile on a LAN address
```

If no supported daemon manager is available, setup asks before installing `oxmgr` globally
(default: No). It uses `bun i -g oxmgr` when launched with bunx and `npm i -g oxmgr`
when launched with npx. Pass `--yes` to approve this without prompting,
for example `bunx rechrome setup --profile Default --yes`.

On macOS, a daemon started by launchd or oxmgr cannot read Chrome's profile folder
until its bun binary has Full Disk Access. `rech status` and the serve log report
this and name the binary. See [Keeping rech serve running on macOS](docs/macos-daemon.md)
for the grant, a LaunchAgent, and the terminal keep-alive alternative.

Agents setting up Chrome on macOS can use the [rechrome setup skill](skills/rechrome-setup/SKILL.md),
which covers native extension installation with Computer Use and CLI connection verification.
`rech setup` detects Codex and Claude Code environment hints and prints agent-specific guidance;
set `RECH_SETUP_AGENT=codex`, `claude`, or `none` to override. Detection changes guidance only.

What it does per Chrome profile:

1. **Network** — choose where this profile should be accessible: Local (default),
   LAN, Tailscale (only when detected), or another detected interface. One daemon
   serves multiple addresses; changing this profile's exposure preserves other
   profiles. Listener changes reload without restarting the daemon or Chrome.
2. **Profile** — choose a Chrome profile; automatically select it when only one exists.
3. **Extension** — if the multi-tab extension isn't installed in the chosen profile, it opens an
   install guide **in that exact profile**; load it once via `chrome://extensions → Load unpacked`
   (a one-time manual click — Chrome only allows unpacked extensions through the GUI).
4. **Token and connection** — once the extension is present, the auth token is **read automatically** from the
   profile's `localStorage` (no copy-paste). For headless/agent runs you can also pass it
   explicitly:

   ```bash
   rech setup --profile "Profile 18" --token <PLAYWRIGHT_MCP_EXTENSION_TOKEN>   # or RECH_TOKEN=… rech setup …
   ```

For unattended runs, `--listen local`, `--listen lan`, `--listen tailscale`, or
`--listen <detected-IP>` chooses the network. Multiple LAN addresses require an
explicit IP. Without `--listen`, setup selects local-only access for this profile.
Choosing Local removes this profile from remote listener allowlists. LAN binds to the selected address,
not `0.0.0.0`. Discovery lists IPv4 interfaces; it does not configure port forwarding
or publish through external tunnel providers.

`setup` opens a live guide in the selected profile. On macOS, the Extensions tab
is immediately before the guide: copy the path, switch to the previous tab, choose
Load unpacked, paste the path, and return. Setup monitors installation and reads
the token automatically, then verifies the browser connection. The page updates
without a refresh and offers Retry connection if the handshake fails.

Manual token paste remains available in the guide and interactive terminal;
`--token` / `RECH_TOKEN` also work. Keep the setup process running while using the
guide. Installation/token detection and connection retries each time out after
15 minutes. Non-interactive setup waits for browser installation rather than
prompting for stdin, then uses the default configuration save location.

> **Managed QA profiles (experimental):** `rech provision-profile <name> --experimental` spins up a
> fully isolated profile on **Chrome for Testing** (run `npx playwright install chromium` first) with
> the extension auto-loaded and the token auto-seeded — zero GUI, zero TTY. It is *not* your real
> Chrome (branded Google Chrome 149+ rejects `--load-extension`), so it has no logins/cookies; use it
> for clean QA fixtures, and `rech setup` for your real, logged-in Chrome.
> After provisioning, `rech --profile <name> open https://example.com` automatically launches
> that managed browser with the bridge loaded; no separate browser launch is needed.

## Configuration


Profiles are stored in `~/.rechrome/profiles.yaml`. Existing `profiles.json` registries are also supported and automatically migrated on first read; the original JSON is retained as a private backup. YAML takes precedence when both exist. Registry writes are atomic and use owner-only permissions because entries contain Playwright bridge tokens. Invalid YAML fails explicitly instead of falling back to potentially stale JSON credentials.

Connection parameters also accept URL fragments:

```sh
RECHROME_URL='https://your-host.ts.net/rechrome/?profile=qa#key=DAEMON_KEY' rech status
```

`rech setup` prints and saves this URI format. Retrieve it later with `rech share qa` (alias: `rech profile qa --print-uri`), or omit `qa` to use the configured profile. `profiles` remains an alias. The command prints only the URI to stdout, using the configured `RECHROME_URL` endpoint; `--listener local` selects a local listener instead. For example: `rech profile qa --print-uri --listener local`. The output contains a secret daemon key.

Direct connections use the root path, such as `http://127.0.0.1:13775/?profile=qa#key=DAEMON_KEY`. A prefix is optional and only added when explicitly configured with `--prefix`, for example for a proxy mounted at `/rechrome/`. Tailscale can also serve at the root without a prefix.

Setup generates this format: the profile is in the query and the daemon listener's bearer `key` is in the fragment. The daemon looks up the registered profile's separate Playwright bridge token and browser paths locally. Advanced clients can still supply the bridge credential as `token` (for example `#key=DAEMON_KEY&token=BRIDGE_TOKEN`). Fragment parameters override matching query parameters; fragment `key` overrides legacy `KEY@host`. Both `#?key=…` and `#key=…` work. The CLI reads these locally and sends the daemon key as an Authorization header; fragments are omitted from HTTP request URLs. Opening the URL in a browser does not configure a client or display a dashboard. Fragments can still be stored in browser history and copied links, so treat the complete connection URL as a secret.

To configure by hand instead, copy `.env.example` to `.env.local` and edit:

```bash
cp .env.example .env.local
```

| Variable                            | Description                                                                                                                         | Default          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `RECHROME_URL`                      | Connection URL, saved by `rech setup` / `rech connect` / `rech share --save`. Also accepts `?extension_id=`, `?token=`, `?profile=` query params | —                |
| `PLAYWRIGHT_CLI`                    | Override the playwright-cli command/path (defaults to the bundled `@playwright/cli`; set this only for a custom or forked CLI)       | bundled `@playwright/cli` |
| `RECH_HOST`                         | Legacy bind address, used only before listeners.json is configured                                                                  | `127.0.0.1`      |
| `PLAYWRIGHT_MCP_EXTENSION_ID`       | Chrome extension ID (client overrides server)                                                                                       | —                |
| `PLAYWRIGHT_MCP_EXTENSION_TOKEN`    | Chrome extension token — profile-specific, get it from the extension's status page (client overrides server)                        | —                |
| `PLAYWRIGHT_MCP_USER_DATA_DIR`      | Chrome user data directory — use to pin connections to a specific Chrome install (client overrides server)                          | —                |
| `RECHROME_PROFILE` | Default profile selector for browser commands, equivalent to `--profile`. An explicit flag wins; blank values are ignored. Remote listeners still enforce their allowlist. | — |
| `PLAYWRIGHT_MCP_PROFILE_DIRECTORY`  | Chrome profile — accepts directory name (`Profile 2`), display name (`Snowstar`), or **email** (`you@example.com`) (client overrides server) | —         |

> **Multi-profile tip:** Each project's `.env.local` can specify a different Chrome profile via the `?profile=` query param in `RECHROME_URL`. The server resolves display names and email addresses to the actual Chrome profile directory automatically (reads `~/Library/Application Support/Google/Chrome/Local State`).
>
> ```
> # <project>/.rechrome/.env.local for a work project
> RECHROME_URL="http://127.0.0.1:13775/?profile=you%40company.com#key=KEY"
> ```
>
> Shell-set `PLAYWRIGHT_MCP_*` variables take priority over `.env.local`, so you can always override per-command without editing files.

### Downloading files

A file the page downloads (a link, an export button) goes to **your** machine. Any type
works. It lands in `<project>/.rechrome/output/` with the command's other files. The host
saves it in a private folder, hands it to the client once, and then deletes it. A download
that is never fetched is deleted after 10 minutes. Each download is logged on the host
with its name, size and sha256.

Keeping a copy on the host is opt-in, per listener:

```bash
rech listener set <listener> --keep-downloads    # --no-keep-downloads: back to client-only
```

A download that finishes after its command has returned is reported, and handed over,
by the next command on that tab.

### Recording the tab

`rech record` saves a video of the tab to `<project>/.rechrome/output/`. It needs no click
and no new permission, and it works on a background tab. There is no audio.

```bash
rech open https://mdn.github.io/learning-area/javascript/oojs/bouncing-balls/index-finished.html
rech record --seconds 4 --fps 10 --filename balls.mp4   # one call: record, then hand over the file
rech record start                                     # or open-ended (stops by itself after --max-seconds, default 600)
rech record stop --filename demo.mp4
```

![rech record --seconds 4 of MDN's bouncing balls example](https://raw.githubusercontent.com/snomiao/rechrome/main/docs/record-demo.gif)

The frames are screenshots, so the rate tops out around 10 fps (`--fps`, default 8). The
host encodes them with ffmpeg into mp4 or webm (`--format`). Without ffmpeg it saves raw
MJPEG and says so.

### Full-duplex PCM pipes and audio routing

`rech audio stream` sends and receives continuous raw PCM concurrently after
`rech audio install <url>`. There is no WAV-file feed or manual drain in the streaming
path. Use explicit source and destination IDs, for example:

```sh
ffmpeg -i fixture.wav -f s16le -ar 16000 -ac 1 pipe:1 | \
  rech audio stream --source ffmpeg --destination browser-live --rate 16000 --channels 1 \
  | ffmpeg -f s16le -ar 16000 -ac 1 -i pipe:0 response.wav
```

stdout is PCM only; metadata and errors go to stderr. Input EOF half-closes input
while output stays active. Cancel with Ctrl-C or `rech audio stream stop`. This is
bounded duplex (60 seconds by default, configurable up to 300), not an unlimited
live session. Slow consumers and navigation fail closed. Browser output is routed
to silent capture sinks; use browser-level mute independently for unsupported graphs.

For same-machine web routing, `rech audio stream ticket` writes a private one-use,
30-second, Origin-bound ticket for explicit local file import. It never gives the
frontend the reusable management key. Remote/mobile connections require a separate
trusted WSS gateway; one is not provisioned here. See [the versioned protocol,
backpressure and mix-minus contract](docs/audio-duplex.md) for the full interface.

### Virtual microphone and silent audio capture

`rech audio` supplies a page with a virtual microphone and saves its newly
connected audio output locally. Install it **before** starting the page's call.
It is available only through a trusted management connection; scoped and shared
listeners remain denied, even when page `eval` is enabled. Audio commands never
upgrade a restricted connection to management access.

```bash
rech open about:blank
rech audio install https://aistudio.google.com/live
# Select the service's project/key and start its call in the page when ready.
rech audio capture start
rech audio feed ./fixture.wav
rech audio drain --dir ./captured-audio
rech audio stop --dir ./captured-audio
```

Use the same worktree, profile, session and output directory throughout. A named
`--isolate=audio-test` works; bare `--isolate` creates a different session on
every command and is refused for this workflow. `install` navigates the selected
tab and pins its origin and bridge generation. Navigation or a new installation
cannot silently redirect a later feed. `install --capture` also starts capture.

Input is a regular PCM WAV file: 16-bit integer or 32-bit float, mono/stereo,
8–96 kHz, at most 2 MiB and 30 seconds. Queued input is bounded to 30 seconds.
The virtual stream never falls back to the physical microphone. Newly connected
Web Audio output and explicitly played HTML audio are routed to silent capture
sinks. Already-connected graphs and parser-native autoplay cannot be claimed as
fully covered; `status` reports these limits. Protected/EME media is refused.

Capture is explicit, lasts at most 60 seconds (`--max-seconds` can lower it),
and buffers at most 2 MiB. Drain regularly. `stop` waits for final recorder
events, saves remaining fragments, and leaves the microphone/output guards
closed. To start again, stop and drain first, then install a new generation.
This is a bounded diagnostic bridge, not an indefinite call recorder.

WAV bytes travel in the request body and on the local session socket, not in
command arguments or daemon logs. Capture bytes return in a separate response
field; the CLI prints only status and local paths. Each bridge has a private
output folder containing ordered `s-N.webm` files and a manifest. Fragments of
one stream are concatenated, not presented as independently decodable clips.
Saving is retryable: the daemon retains a drained batch until a durable local
write is acknowledged. Keep the same `--dir` when retrying. Files are created
with mode 0600 on platforms supporting POSIX permissions.

Both the CLI and daemon need this version. Updating the daemon requires its
normal service reload; it does not require restarting Chrome or reloading the
extension. The bridge does not create API keys, change service billing, or
start a paid model call automatically.

The isolated browser check uses only generated tones and muted throwaway Chrome:

```bash
RECH_AUDIO_PLAYWRIGHT=/path/to/playwright-core/index.mjs \
RECH_AUDIO_CHROME=/path/to/chromium \
RECH_AUDIO_SMOKE_HTML=1 bun scripts/audio-bridge-smoke.ts
```

### Uploading files

`rech upload <file>` puts a local image into the page: a file picker, an
`<input type=file>` (hidden ones too), a drag-and-drop zone, or an editor that
takes pasted images. The file is read on **your** machine and only its bytes are
sent, so it works the same against a remote host.

```bash
rech upload ./shot.png                     # the chooser a click opened, else the page's only file input
rech upload ./shot.png --into e42          # a file input, or the button that opens the picker (clicks it)
rech upload ./shot.png --into 'input#avatar'
rech upload ./shot.png --drop e17          # a drag-and-drop zone
rech upload ./shot.png --paste e9          # an editor that takes pasted images (default: the focused element)
rech upload --name shot.png < ./shot.png   # bytes from stdin instead of a path
```

Targets are snapshot refs (`rech snapshot`) or selectors, the same as `rech click`.
The usual flow for a site's "add image" button is `rech snapshot`, then
`rech upload ./shot.png --into <the button's ref>`: rech clicks it and fills the file
chooser that opens. Run the steps in one session (`-s=<name>`) when they span
several commands.

**Types and size:** PNG, JPEG, GIF, WebP and SVG, up to **10 MiB**. Both the client
and the host check the size, and check the bytes against the type (PNG/JPEG/GIF/WebP
signatures; UTF-8 SVG without DTD/entities). These checks identify the format; they
don't sanitize SVG or scan for malware. The host never renders the file.

**On by default:** uploads are on for every listener, shared ones too. The client
reads the file and sends only its bytes, and the host never reads a path for an
upload, so a link holder can only upload files they already have. Each upload is
logged in the daemon log with its name, size, sha256 and the page's origin. The
host can turn them off for a shared listener:

```bash
rech listener set <listener> --no-uploads   # writes "uploads": false; --uploads turns them on again
```

**Files already on the host (opt-in):** off by default. The host can let a shared
listener's links upload files that are already on the host, but only from
directories it names:

```bash
rech listener set <listener> --host-upload-dir ~/shots   # repeatable; --no-host-uploads turns it off
rech upload --host /Users/me/shots/a.png                  # on the client: sends the path, not bytes
```

The host resolves symlinks and refuses anything outside those directories, anything
that isn't a regular file, and anything over the size cap. The log line also records
the host path.

An `uploads` object in the listener's entry in `~/.rechrome/listeners.json` sets limits.
The host can tune it by hand, lowering the byte limit or narrowing the types, but not
going above the 10 MiB cap or adding other types:

```json
"uploads": { "maxBytes": 2097152, "contentTypes": ["image/png", "image/jpeg"] }
```

**On the host:** the bytes are written under their original file name inside a fresh
private temporary directory (0700, file 0600), outside the downloadable output tree,
and the directory is removed afterwards (on success, error or timeout). Neither the
name, the target nor any other payload field can select a host file or inject code:
the drop/paste/input steps run as a server-built script that embeds them as JSON
data. Each upload writes one `upload:` JSON audit record: listener, profile,
original name, size, SHA-256, delivery mode, the page origin just before the
upload, and the result. It never contains file contents, credentials, or the page's
path, query or fragment. An HTTP(S) origin must be known before an upload is
attempted. Scoped `eval`, `run-code`, host paths and CLI option overrides stay
unavailable; enabling uploads doesn't change that.

### Remote access

`rech setup --profile <profile> --listen tailscale` exposes that profile through a
dedicated authenticated listener while retaining local management. The daemon
stores listener addresses, keys, and profile allowlists in `~/.rechrome/listeners.json`
(mode 0600), reloads changes automatically, and rejects invalid changes while keeping
the last working configuration. Each listener has its own bearer key. Use `rech profile ls`
to see configured exposure, and `rech listener ls` to list bindings without credentials.

```bash
rech listener add qa --listen tailscale --profile qa-remote --port 13776
rech listener remove qa
```

Repeat `--profile` to allow several registered profiles. A profile may appear on
multiple listeners; `setup --listen` selects its exposure afresh. Change an existing
listener with `rech listener allow|deny <name> <profile...>`, and replace its key with
`rech listener rotate-key <name>` (URLs carrying the old key stop working). Changes do not terminate
browser sessions; removed listeners reject further requests. An occupied or unavailable
address causes reload to retain the old configuration, so verify reachability after editing.

Remote listeners permit navigation, tabs, snapshots, screenshots, and basic page interactions.
By default they reject `eval`; they always reject `run-code`, raw CDP, filesystem
commands, global session commands, and browser/config overrides. Those commands remain available on the unrestricted **loopback
management listener**. Scoped sessions and output directories are separate from management
sessions; a listener cannot download another profile's output. This is an application access
policy, not an OS sandbox for the browser. Never publish the management listener through a
proxy or tunnel to clients that should have restricted access.

For trusted clients, `rech listener set <name> --eval` enables JavaScript evaluated
inside browser pages (`rech pw eval`). This can read page data and act as signed-in
accounts, bypassing page-level redaction; only grant it to clients you trust with those
accounts. It does not enable host-process `run-code`, raw CDP, output-path options,
profile overrides, or non-HTTP navigation commands. Other permission checks remain
active. `--no-eval` revokes the grant; `rech listener ls` shows it as `page-eval` in
GRANTS. This is not a sandbox for arbitrary browser code or a way to grant full CDP.

LAN traffic is plain HTTP unless TLS is configured. Tailscale provides its private transport;
binding an address does not configure Tailscale ACLs, port forwarding, or public tunnels.

#### Reverse proxies

See [Use it from another machine](#4-use-it-from-another-machine) for the workflow. Details:
a prefixed listener accepts requests with or without its prefix, so the proxy may strip the
mount path (bare port target) or keep it (`http://127.0.0.1:13776/rechrome`).
`--prefix=rechrome` and `--prefix=/rechrome/` both normalize to `/rechrome/`. `rech setup
--listen local --prefix=rechrome` also creates such a listener and, when a matching Tailscale
Serve route exists, prints the remote URL. `rech status` shows the URL in use and which
listener answered. Never proxy the unrestricted management listener. The setup guide is a
temporary local page owned by the setup process; it is not published through a proxy.

Existing installations retain the legacy listener until `rech setup` initializes the new
configuration. The first migration restarts only the daemon to load the new source. Existing
remote access is retained for currently registered profiles with a **new scoped key**; remote
clients need the new listener credentials. Browser processes are left running.

## Session namespacing

Each client gets its own browser session, keyed by the **git worktree root path** (submodules
roll up to their parent), or the current directory outside git. So two worktrees of one repo
get separate sessions, and `git checkout` keeps you in the same one. `RECH_IDENTITY=branch`
restores the older `<remote>/tree/<branch>` keying and `RECH_IDENTITY=cwd` keys on the exact
directory. Pass `-s=<name>` for a named sub-session, `--isolate` for a throwaway one (a new session per
command), or `--isolate=<name>` for a named isolated session (`-s=iso_<name>`) that later
`--isolate=<name>` commands from the same worktree reuse until `rech session close <name>`.
An isolated session is its own tab group in the same Chrome profile: it shares the profile's
cookies, so profile-scoped listeners still refuse `eval`, `run-code` and other arbitrary code in it.
A share device's sessions are additionally keyed by its share and device, so they never meet
another device's or a listener link's; `rech session ls` lists the ones this link drove.

## Development

```bash
git clone https://github.com/snomiao/rechrome.git
cd rechrome
bun install       # `prepare` also builds vendor/ from vendor-src/, so the checkout has a working CLI
bun link          # makes this checkout the global rechrome / rech
bun run test      # rechrome's own tests (plain `bun test` also finds the vendored forks' suites)
```

The settings page is `ui/` (Vite + React): inside `ui/src-tauri` (Tauri; needs Rust) for `rech ui`, and
built into `public/admin/` (committed; Cloudflare Pages serves it) for rechrome.pages.dev/admin. To work on it:

```bash
bun run ui:dev                  # Vite with hot reload at http://127.0.0.1:5173/
bun run ui:app                  # the app window, loading the page from ui:dev
bun scripts/ui-dev-api.ts       # optional: the API on your real ~/.rechrome next to the running daemon,
                                #   then RECH_UI_TARGET=http://127.0.0.1:<port> bun run ui:app
bun scripts/ui-dev-daemon.ts    # or: a throwaway daemon with example data and a fake browser;
                                #   HOME=<printed dir> bun run ui:dev prints a browser link for it
bun run ui:check && bun run ui:app:build   # type check, then a release build with the page embedded
bun run build-admin-page        # rebuild public/admin/ after changing ui/ (a test checks it is fresh)
```

To use a different playwright-cli, set `PLAYWRIGHT_CLI=<cmd>` in `.env.local` (for example a
local checkout of the [playwright-cli fork](https://github.com/snomiao/playwright-cli)).

## Why we fork playwright

rechrome depends on [playwright-multi-tab](https://github.com/snomiao/playwright-multi-tab), which is a fork of [microsoft/playwright](https://github.com/microsoft/playwright). We maintain it because the upstream does not yet support several features required for rechrome's use case:

| Feature | Our change | Status |
|---------|-----------|--------|
| Multi-tab control | `playwright-multi-tab` fork adds `tab-new`, `tab-list`, `tab-select`, `tab-close` commands and a persistent session daemon | Not in upstream |
| `PLAYWRIGHT_MCP_EXTENSION_ID` | Lets you specify a custom extension ID instead of the hardcoded default | Not in upstream |
| `PLAYWRIGHT_MCP_PROFILE_DIRECTORY` | Passes `--profile-directory` to Chrome so the correct system profile is used; auto-detects the Chrome user data dir by OS | Not in upstream |

We also fork [playwright-mcp](https://github.com/snomiao/playwright-mcp) (inside `playwright-multi-tab/lib/playwright-mcp`) to support the custom extension ID and multi-tab session routing.

PRs upstream are welcome. Once these features land in the official packages we will drop the forks.

## Related

- [playwright-multi-tab](https://github.com/snomiao/playwright-multi-tab) — the underlying Playwright fork powering rechrome's multi-tab and multi-session browser control
- [microsoft/playwright](https://github.com/microsoft/playwright) — upstream

## License

MIT

### Bridge connection diagnostics and recovery

Each connection attempt records fixed phase names (launch, retry, WebSocket
accepted, initialized, timeout/close) in its own private `.bridge.jsonl` file under
`~/.cache/ms-playwright/bridge`, or `PLAYWRIGHT_MCP_BRIDGE_LOG_DIR` when configured
for the Playwright process. Records contain an attempt ID, PID and timing only;
no URLs, tokens, page text or raw error messages. CLI startup stderr is retained
separately in a unique `.err` file for each launch and is not the sanitized log.

A failed automated connection page retires itself at its deadline only if it
still shows the original connection URL. The profile's worker can remove an older
page for the same attempt and relay; it excludes other attempts, attached tabs,
and tabs that navigated away. Automatic recovery no longer reloads the extension,
which could disconnect other working lanes. A genuinely unresponsive worker can
still require an explicit operator-approved extension reload.

This source change requires rebuilding the vendored Playwright bundle and
reloading the updated extension before use. It does not modify a running daemon
or extension. The draft PR records isolated-browser validation and negative
controls; passing recovery tests does not establish the original intermittent
timeout's root cause.
