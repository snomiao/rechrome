# rechrome

[![npm](https://img.shields.io/npm/v/rechrome)](https://www.npmjs.com/package/rechrome)

<p align="center"><a href="#let-an-online-agent-use-your-chrome"><img src="docs/demo.svg" width="880" alt="How rechrome lets an online AI agent use your Chrome: on your computer, rech share makes a link for one Chrome profile; you paste it to an AI agent that has a real browser; the agent opens the link and connects, end-to-end encrypted over WebRTC; it opens example.com in a new tab group of your signed-in Chrome and reads the title; every action shows in the Audit tab, and rech share revoke ends its access."></a></p>

Share your existing Chrome (its signed-in profiles) with scripts, AI agents, and other machines. Run a background daemon on the machine with Chrome, then drive browser sessions with Playwright commands locally, over peer-to-peer WebRTC, or through a reverse proxy.

rechrome bundles a patched Playwright CLI built from [snomiao/playwright](https://github.com/snomiao/playwright) and [snomiao/playwright-cli](https://github.com/snomiao/playwright-cli), so no separate browser download is needed.

## Features

- **Your signed-in Chrome, anywhere** — drive real logged-in Chrome profiles from scripts, agents, or remote machines
- **Automatic session isolation** — each git worktree gets its own session, and the sessions of one project share a tab group; `--isolate` creates throwaway or named sessions
- **Per-project files** — screenshots, snapshots, downloads, and tab recordings save to `<project>/.rechrome/output/`
- **Zero-config or proxied sharing** — peer-to-peer WebRTC invites (`rech share`) or reverse proxies (Tailscale Serve, Caddy, nginx, `cloudflared`)
- **Online agents, nothing to install** — an invite link opens a control page that an AI agent with a real browser can drive ([how](#let-an-online-agent-use-your-chrome))
- **Audit trail** — the Audit tab of the settings shows what every share link did ([what it records](#audit))
- **Scoped access and secret redaction** — per-listener keys, profile allowlists, scoped remote commands, and password masking ([read Share security first](#share-security))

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
  revoke). `--read-secrets` (covering `rech read-secret` and `rech read-storage`), `--read-cookies`,
  and `--read-headers` let credentials leave, so a signed-in session can keep working after you
  revoke. File uploads (`rech upload`) are on unless the host runs `rech listener set <listener> --no-uploads`.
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
  settings (`rech ui`, or `rech admin link` → rechrome.pages.dev/admin/); see [Audit](#audit).

**Chrome's own prompts.** Tested through the extension bridge on Chromium:

| Prompt | With rechrome |
|---|---|
| Page dialogs (`alert`, `confirm`, `prompt`) | Answered with `rech dialog-accept [text]` or `rech dialog-dismiss`; share links can answer them too |
| Saved passwords | Chrome fills saved logins on page load, including with several accounts; `rech reload` gets Chrome to fill again, though picking from Chrome's own dropdown needs a real click or keypress at the computer (`rech click` opens it, while key presses from rechrome don't reach it, and there is no fingerprint prompt if you turned that off). Snapshots mask password fields, but a link with `--eval` or `--read-secrets` can read filled ones, so sharing with those flags shares saved passwords |
| Passkeys (Touch ID, iCloud Keychain, a phone, a security key) | Need someone at the computer: Chrome's passkey window is outside the page, and rechrome can't approve it. A link can't use your passkeys |
| Site permission requests (location, notifications, camera, microphone) | Chrome's own prompt; rechrome can't answer it. What the profile already allows a site applies to whoever drives it |
| HTTP basic-auth sign-in | Not supported yet: the page fails to load |
| File pickers | `rech upload` |
| Drag-and-drop zones | `rech drop` (hovers first, like a person dragging files in) |

## Tutorial

A 5-minute quick start on the machine running Chrome.

### Install

```bash
bun i -g rechrome          # or run once with: bunx rechrome <command>
```

This installs both `rechrome` and `rech`. The CLI prefers [Bun](https://bun.sh/). With only [Node.js](https://nodejs.org/), install with `npm i -g rechrome` and run `rech --version` or `rech --help`. Browser and daemon commands use Bun. The host running `rech serve` also needs Node.js on `PATH` for the bundled Playwright CLI.

With pnpm 10 or later and no Bun, install with `pnpm add -g rechrome --allow-build=rechrome`, so that the launcher can switch to Node.js. Inside a project, pnpm 11 and later need `pnpm add rechrome --allow-build=rechrome` even with Bun.

A global install keeps itself up to date in the background; [Updates](#updates) says how, and how to turn it off.

### 1. Set up Chrome on this machine

```bash
rech setup                 # or: rech setup you@example.com (same as --profile)
```

Setup starts the background daemon, asks which Chrome profile to use, and opens an install guide **in that profile** for the one manual step Chrome requires: **Load unpacked** the extension at `chrome://extensions`. On Windows and macOS, a small window opens there instead: it brings up the Extensions page in that profile, holds the folder for you to drag onto it, and ticks each step (in English, Chinese or Japanese). On Windows it also opens when you run setup over SSH; on a Mac, run setup in Terminal at its screen. macOS may ask whether your terminal may control Google Chrome: that is for bringing up the Extensions page. If you don't allow it, the window says how to open the page yourself. If the profile already has the current extension, nothing opens. The extension makes its token by itself. Setup reads that from the profile, so you don't have to copy anything. If the system doesn't let it read Chrome's folder, one click on **Allow** in Chrome [does the same](#setup-without-access-to-chromes-folder). It then checks the connection, and saves `RECHROME_URL`. Later versions of the extension [come by themselves](#updates). One from before 0.2.6 needs your help once more: run setup again, and it brings the files in `~/.rechrome/extension` up to date and names the profiles in which to reload the extension.

Check that everything is ready:

```bash
rech status                # connection URL, daemon status, active profile
rech profile               # all Chrome profiles and connection state
```

`rech profile` inspects each profile's default session for the current worktree without opening a browser. `CONNECTION` shows **Connected**, **Registered / idle**, **Registered / unknown** (check failed), or **Not set up**; `ACCESS` lists the listeners serving each profile.

### 2. Drive the browser

```bash
rech open https://example.com
rech screenshot                              # saved to <project>/.rechrome/output/
rech tab-list
rech eval "() => document.title" --wait none               # a script that only reads: no waiting afterwards
rech --profile work@example.com open https://example.com   # another registered profile
rech --isolate open https://accounts.example.com           # throwaway session per command
rech --isolate=login open https://accounts.example.com     # named isolated session (reused)
rech --isolate=login fill-secret e12 --from-env PASSWORD
rech session close login                                   # close it (rech session ls lists open ones)
rechrome wake "https://example.com/app"                    # reuse or open a tab in this session
rechrome wake --focus "https://example.com/app"            # also bring that tab to the front
rech focus                                                 # bring this session's tab to the front
rech close                                                 # end this session; its tabs close with it
rech session prune --idle 2h                               # close sessions unused for 2 hours, with their tabs
rech session leftovers                                     # tabs rech opened that no session uses any more (--close)
```

- Any [playwright-cli](https://github.com/snomiao/playwright-cli) command works after `rech` (`rech pw --help` lists them all).
- When a command or flag clashes with rechrome's own (`status`, `--version`), prefix with `rech pw`, `rech playwright`, or `rech --` to forward verbatim: `rech --version` prints rechrome's version, `rech pw --version` prints playwright-cli's.
- `eval` and `run-code` wait 1 s for what the script set off, and longer for its requests or a navigation, so that the next command finds the page ready. `--wait none` answers at once.
- A command that fails exits with 1, also when your script throws.
- `tabs` and `list` alias `tab-list`. `open`, `goto`, and `tab-new` add `https://` automatically (or `http://` for `localhost`, `127.*`, and `[::1]`).
- What scripts and agents do stays [in the background](#tabs-in-the-background): your tab stays in front. `--fg` or `rech focus` shows you theirs.
- Saved files (`screenshot`, `snapshot`, downloads, recordings) land in `<project>/.rechrome/output/`. Each project's `<project>/.rechrome/` folder git-ignores itself.

## Concepts

- **Profile** — A Chrome user profile (identified by email, Chrome profile name, or folder such as `Profile 2`), registered in `~/.rechrome/profiles.yaml`. Select one with `--profile <p>`, `RECHROME_PROFILE`, or `?profile=` in `RECHROME_URL`.
- **Session** — A set of tabs inside a profile, in the [tab group](#tab-groups) of its project. Commands from the same git worktree share one session automatically; different worktrees get different sessions. Use `-s=<name>` for a named sub-session, `--isolate` for a throwaway session (reaped after 15 minutes idle), or `--isolate=<name>` for a reusable isolated session.
- **Listener** — An endpoint in `~/.rechrome/listeners.json` (an HTTP address/port with a `#key=…` bearer, or a WebRTC signal listener) that controls which profiles and commands a caller can use. The **local management listener** (`local`, default `127.0.0.1:13775`, `profiles: "*"`) serves every profile and allows arbitrary code and host files — keep it on loopback only. **Scoped listeners** limit callers to named profiles and safe browser commands.
- **Share and invite** — A grant in `~/.rechrome/shares.json` over one or more transports (`--webrtc`, `--lan`, `--tailscale`, `--via <listener>`). `rech share` creates an invite link (`<origin>/share/#rech1_invite_…` or `#rech1_reusable_…`). Redeeming it gives that client its own `rech1_device_…` credential and its own isolated browser sessions, with optional approval (`--approve`), device limits, and expiry. Older direct listener links (`#key=…`) still work.
- **Admin access** — Separate whole-computer management for the settings window (`rech ui`) or hosted settings page (`rech admin link`, at `https://rechrome.pages.dev/admin/`). Uses single-use `rech1_admin_…` links in `~/.rechrome/admin.json` on dedicated `/api/*` transports; admin tokens can manage shares and listeners, never open a browser session, and never go into share links.

Every listener and share is labeled by what it really exposes:

| Label | What the other machine can do |
|---|---|
| **Whole profile, while connected** | Open and act in any site the profile is signed in to. Stops when you revoke. |
| **Whole profile, page data readable** | Also run `eval` in pages and copy data out (copies survive a revoke). |
| **Whole profile, credentials can leave** | Also copy saved secrets/storage (`--read-secrets`), cookies (`--read-cookies`), or response headers (`--read-headers`). Signed-in sessions can survive a revoke. |
| **Everything this Chrome profile can do** | [Another computer of yours](#use-this-chrome-from-another-computer-of-yours): all of the above for its profiles. With `--run-code` also **everything on this computer**. |
| **Whole computer** | Local management listener and admin access: any code, any file, every profile. |

Because control of a tab lets a caller navigate it anywhere in that profile, rechrome does not offer a "one tab" permission level once input is allowed.

## Use it from another machine

### Share over WebRTC (no open port or VPN)

On the host (the machine with Chrome), create an invite. `rech share` has no default transport: in an interactive terminal it lets you pick profiles and transports; in a script, pass a flag:

```bash
rech share you@example.com --webrtc --name alice
# Share "alice": you@example.com
# Invite for one device (unused, it expires …; secret: send it privately):
#   https://rechrome.pages.dev/share/#rech1_invite_7fQxC9tZp2mVb8wLrN4hdK3kT9aQ
#   or in a terminal:  rech connect rech1_invite_7fQxC9tZp2mVb8wLrN4hdK3kT9aQ
```

On the other machine, inside the project that should use it:

```bash
rech connect 'https://rechrome.pages.dev/share/#rech1_invite_…'
rech open https://example.com
```

The link (or a bare `rech1_…` token) is a secret, and an argument shows up in `ps` and shell
history. To keep it off the command line:

```bash
printf %s "$LINK" | rech connect -      # from stdin (whitespace trimmed)
rech connect --file ./link.txt          # from a 0600 file
RECH_CONNECT_URL="$LINK" rech connect   # from the environment
rech connect --from-env                 # same, or from RECHROME_URL; fails if neither is set
rech connect                            # in a terminal: asks "Paste the share link" (hidden input)
```

With no link, file or variable, `rech connect` in a terminal asks for the link without echoing
it, checks it, then asks whether to save it for this project or every project. Without a
terminal it never prompts: pipe the link to `rech connect -`.

Only variables set in the shell count: a `RECHROME_URL` saved in `.env.local` is never re-read as
a new link. An exported `RECHROME_URL` works without `--from-env` too, but in a terminal only when it
is an invite: otherwise it is the current connection, and `rech connect` asks.

How WebRTC invites work:

- **Peer-to-peer and end-to-end encrypted**: a signal server introduces the two machines, then traffic flows directly over a DTLS-bound AES-256-GCM DataChannel whose keys the signal server never sees. The first command after connecting spawns a detached loopback bridge (`~/.rechrome/bridges/`, idle exit after 15 minutes).
- **Safe link preview**: opening an invite URL in a browser shows whether the host is online, the share expiry, invite state, allowed profiles, and open sessions without redeeming it. Only its **Connect** button redeems it, turning that browser into a device ([below](#let-an-online-agent-use-your-chrome)). The `#fragment` is never sent to the server or link-preview bots.
- **Tokens and lifetimes**: `rech1_invite_…` is used up as devices redeem it (`--devices N`, default `1`; unused TTL defaults to `24h`). `rech1_reusable_…` (`--reusable`) lets multiple devices redeem until `--ttl` (default `7d`) or up to `--devices` (default `100`), or until rotated. Each redeemed machine stores its own `rech1_device_…` credential in `.rechrome/.env.local` (or `~/.rechrome/.env.local` with `rech connect --global`). WebRTC shares expire after `30d` by default unless renewed; LAN/Tailscale/HTTP shares default to `never`.
- **Command scope**: WebRTC shares allow navigation, tabs, snapshots, screenshots, basic interactions, `fill-secret`, `record`, and file `upload` (no `eval`, `run-code`, `audio`, or host filesystem commands; see [Remote access](#remote-access)). If a share combines `--via <http-listener>,webrtc`, its exposure reflects the highest-exposure listener in `via`.
- **NAT traversal and `node-datachannel`**: `node-datachannel` installs lazily on first use into `~/.rechrome/webrtc`. If a direct P2P path fails behind strict NAT, add TURN to a WebRTC listener (`--turn-env` keeps credentials out of shell history) or set `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` in the daemon's environment (Cloudflare TURN has a 1,000 GB/month free tier), or use `--tailscale`.

```bash
rech listener add home --webrtc=https://signal.example.com/ --turn-env TEAM_TURN
# TEAM_TURN=turns://user:pass@turn.example.com:5349   (user & pass percent-encoded; password never shown in ls)
```

For your own signal relay, see [Run your own signal server](docs/signal-selfhost.md).

**Keep links out of git.** `rech status`, `rech connect`, and `rech share --save` warn when the `.env.local` file holding `RECHROME_URL` is tracked, staged, not git-ignored, or group/world-readable. Secret scanners can match tokens with:

```regex
\brech1_(?:(?:invite|reusable|device|admin)_)?[1-9A-HJ-NP-Za-km-z]{28}\b
```

(Older unlabeled tokens have no `invite_`/`reusable_`/`device_`/`admin_` segment.)

### Use this Chrome from another computer of yours

A share is made for somebody else, so it leaves out a lot unless you allow it. Between your own computers, make this instead, on the computer with the Chrome:

```bash
rech computer invite --name desk --profile you@example.com
# Whoever has this link can do everything in this computer's Chrome profile you@example.com,
# also on the websites where it is signed in. It works for one computer, within 1 hour.
# End the access with: rech share revoke computer-desk
```

On the other computer, run `rech computer add -` and paste the link. It shows whose computer that is and asks first. Then you say where a session opens:

```bash
rech --on desk open https://example.com   # on the other one, in the same account's profile
rech snapshot                             # follows the session there, without --on
rech close                                # and ends it there
rech open https://example.com             # without --on: on this computer, as before
rech computer                             # which there are, and whether they answer
```

- **A session stays where it was opened** until you close it. `--on` counts for that one session. `RECH_ON=desk` (in the shell, or in the project's `.rechrome/.env.local`) opens new sessions there without it, and `--on here` overrides that.
- **The same account email counts as the same profile.** Websites can still be signed in differently on the two. Only accounts that you accepted are used: if the other computer offers another one later, `rech computer set desk --profile <email>` accepts it.
- **`localhost` is the other computer's** in a session that is there. rech refuses it unless you opened the session with `--on`.
- **When the other one doesn't answer**, rech says whether the command was sent. It never sends one again that may have run, and never moves a session. `rech close` works meanwhile: the other computer closes the tabs when it is back.
- **`rech session ls`** also shows the sessions on the other computers. `close-all`, `kill-all` and `rech session leftovers` are about this computer only.
- **`rech computer rm desk`** forgets it here. `rech share revoke computer-desk` over there ends the access. Removing the last one also turns [choosing](#let-rech-choose-the-quicker-computer) off.
- It works in one direction. For the other one, make a link on this computer too.
- **In the settings window** (`rech ui`), the Computers tab does all of this and the next section too: make a link, paste one, see how each computer is, and turn choosing on or off.

#### Let rech choose the quicker computer

Off, until you turn it on. Do that on the computer where commands are typed, once for all projects there:

```bash
rech computer on                          # and: rech computer off
rech computer why https://example.com     # which one a new session would get now, with the numbers
```

From then on, rech chooses a computer for each **new session that a program opens** (an agent, a script), and says so when that isn't the usual one:

```
[rech] this session runs on desk: about 105 ms per command there, 333 ms here (CPU 85 %)
```

- **How it chooses:** by the way there and back, the CPU and the free memory. A project goes back to its last computer unless another takes less than 0.7 of the time. Usually, not always: websites can be signed in differently on the two. To keep a project in one place, put `RECH_ON=here` or `RECH_ON=desk` in its `.rechrome/.env.local`.
- **What always opens here:** what a person opens in a terminal (except with `--bg`), an `open` without an address, `localhost` and addresses of your network, logins that return to `localhost` or to an app, `--config` and other options that name this computer's files or browsers, and everything with a `RECHROME_URL` that is exported in the shell.
- **Which computers it uses:** those that answer, where the account was accepted, and where a session has opened in it since its rechrome was started (with a new extension, that is remembered). `rech computer` says why one is left out. For a new one, start with `rech --on desk open <url>` once.
- **When a computer is away**, a new session goes to the next one. One that is open there never moves.
- **When something isn't allowed there**, such as `run-code`, it fails once, and the project's next sessions open where it works: for 30 days without use, or until you open one there with `--on desk`. An option that only has to be written differently (`--filename /tmp/x.png`) isn't remembered.

| Command | Effect |
|---|---|
| `rech computer set desk --drain` | No new sessions there, except with `--on`; `--no-drain` ends that |
| `rech computer set desk --speed 2` | Counts as twice as fast as measured: its 100 ms are 50, so it gets nearly every new session while it is idle. `set here --speed 2` is for this computer |
| `rech computer policy <name>` | `least_time` (as above), or as in Caddy: `first` (in the order of the file), `least_conn`, `random`, `round_robin` |

The settings are in `~/.rechrome/computers.json`, most with Caddy's names and with times such as `"5s"`: `lb_retries` (2), `lb_try_duration` (5s), `dial_timeout` (3s), `health_interval` (30s), `health_timeout` (5s), `fail_duration` (30s), `max_fails` (1).

#### Without a daemon, and what the access allows

A computer without a rechrome daemon of its own can use the link with `rech connect` instead. Then all its commands go to the other one.

About the access itself:

- **What it allows**: everything that works in a tab of that profile, with all its options: `eval`, `pdf`, mouse and keyboard, cookies, storage, network requests, `read-*`, uploads from the other computer, `rech record`. Not: this computer's files, its other profiles, `run-code`, `audio`, traces, or anything about rechrome itself. A command that a later version adds is refused until it was looked at.
- **Websites only**: as for every share, commands work on `http(s)` pages and `about:blank`. On any other page (the extension's own, for example) only going elsewhere, listing tabs and closing them work.
- **`--run-code`** also allows `rech run-code`. That code runs outside the page and can start any program, so it is the whole computer, and the limits above don't hold for it.
- **One link, one computer**: run the command again for the next one. Each has its own profiles and its own `--run-code`. The access lasts until you end it.
- **`--tailscale`** also gives a link over your tailnet. Paste either: both are the same invite.
- The hosted settings page can revoke such a share, but not show its link, renew it, or change its profiles: that takes the settings window or a terminal on this computer.

### Let an online agent use your Chrome

An AI agent with a real browser (ChatGPT agent mode, ChatGPT Atlas, Claude in Chrome, Comet) can drive one of your Chrome profiles from an invite link alone, with nothing to install on its side. A plain chat can't: it has no browser that reaches your machine.

1. Make a short-lived WebRTC share of the profile it should use (add `--approve` to let it in only after `rech share approve agent <device>`):
   ```bash
   rech share you@example.com --webrtc --name agent --expires 2h
   ```
2. Paste the `https://rechrome.pages.dev/share/#rech1_invite_…` link into the agent's chat with the task. The page explains itself: the agent presses **Connect**, which redeems the invite as a device named like `web: Chrome on Linux`, then opens addresses, reads the page as text (URL, title, the elements with refs like `e12`, a screenshot), clicks, fills, types, presses keys, answers dialogs and switches tabs. It uses the share's own `/run` and offers fewer commands than `rech` has on a share (no scrolling by `mousewheel`, for example): no `eval`, no files from your disk, and the share's flags still apply.
3. Watch it: its tabs open in your Chrome, `rech session ls` lists its session, and the [Audit](#audit) tab of the settings (`rech ui`) shows each command it ran, as that device.
4. Take it back: `rech share revoke agent`, or `rech share devices agent --rm <device>` for that browser only. The page loses its connection at once.

The page keeps the device's credential in that browser tab (sessionStorage) unless **Remember this browser** is ticked; **Forget** removes it. It talks only to the signal server, which sees what it sees for `rech connect`, and to your computer over the end-to-end encrypted channel. If the agent's browser blocks UDP, it needs TURN on your side (`CF_TURN_KEY_ID` + `CF_TURN_API_TOKEN`, or a listener with `--turn-env`); when a connection fails, the page says which step failed (signal server, ICE, DataChannel), so the agent can tell you.

### Share through a reverse proxy or LAN (listener links)

You can also expose a scoped HTTP listener behind a reverse proxy (Tailscale Serve, Caddy, nginx, `cloudflared`) or directly on a LAN or tailnet (see [Remote access](#remote-access) for allowed commands). The commands work the same in bash, PowerShell, and `cmd.exe`.

On the host:

```bash
rech listener add share --listen local --prefix=rechrome --port 13776 --profile you@example.com
tailscale serve --bg --set-path=/rechrome 13776
rech listener set share --public-url https://host.example.ts.net/rechrome/
rech share you@example.com --listener share    # prints the secret #key=… URL
```

`rech listener add` prints follow-up commands with your port filled in; scripts can read the port with `rech listener port share`. On a trusted LAN without a proxy, `rech setup --listen lan --profile you@example.com` binds directly over plain HTTP.

On the other machine (or open the `#key=…` URL in a browser to see copyable commands per shell):

```bash
rech connect 'https://host.example.ts.net/rechrome/?profile=you%40example.com#key=…'
rech open https://example.com
```

Note on `rech share <profile>`: in an interactive terminal with no `--listener`, `--local`, or `--save`, `rech share <profile>` prints existing listener links and opens the invite-share picker. Pass `--listener <name>` (or `--local` / `--save`) to print a listener's `#key=` URL.

**Multi-profile and all-profile listener links:**

- `rech share work@example.com personal` shares those profiles on one listener with its own key (`--listener <name>` adds them to an existing listener).
- `rech share --all` creates one snapshot link on its own `share-all` listener covering all currently registered profiles (rerun after adding new profiles).

On the client, check shared profiles and switch per command:

```bash
rech profile                                   # profiles this link/share allows
rech --profile work@example.com open https://example.com
rech -s=<name> open https://example.com        # separate session on the share
rech session ls                                # sessions driven by this link
rech session close <name>
rech status                                    # transport, share, device, expiry
```

## Share with a teammate

### Manage shares, listeners, and profiles

| Host command | What it does |
|---|---|
| `rech share [<profile..>] [--name n]` | Make an invite link; interactive terminal asks profile and transports |
| `--webrtc` · `--webrtc=<signal-url>` | WebRTC via `webrtc-default` (`rechrome.pages.dev`, best effort) or your own [signal server](docs/signal-selfhost.md) (`--signal` / `RECH_SIGNAL` sets default) |
| `--lan` · `--tailscale` · `--via <listener,…>` | Direct HTTP on LAN · tailnet · existing listeners (`rech listener ls`); combine for multiple links |
| `--devices <n>` · `--reusable` · `--approve` | Limit redeemed devices (default `1`) · reusable invite (`7d`, `100` devices) · hold new devices for `rech share approve` |
| `--expires <dur>` · `--invite-ttl <dur>` (`--ttl`) | Share lifetime (`30d` default on WebRTC, `never` on HTTP) · invite lifetime (`24h`, `7d` with `--reusable`) |
| `rech share ls` · `rech share devices <share> [--rm <id>]` | List shares, devices, legacy links · inspect or drop one device |
| `rech share approve <share> [device..]` | Approve pending devices (all pending if none named) |
| `rech share allow\|deny <share> <profile..>` | Change allowed profiles without changing the invite or devices |
| `rech share rotate <share>` | Mint a fresh invite; the old invite stops working |
| `rech share renew <share> [--expires 30d]` · `revoke` · `rm` | Extend expiry · revoke (closes sessions) · delete share |
| `rech listener allow\|deny <name> <profile..>` | Add or remove profiles on a scoped HTTP listener |
| `rech listener rotate-key <name>` · `remove <name>` | Invalidate old `#key=` URLs · delete listener |
| `rech profile rm <name> [--yes] [--close]` | Unregister a profile from rechrome and listeners (trashes managed test folder; never deletes real Chrome data) |

Changes apply immediately — the daemon reloads `~/.rechrome/listeners.json` and `~/.rechrome/shares.json` without restarting Chrome. Remember that a listener key opens **every** profile on that listener (`?profile=` only sets the default), so give each teammate or isolation boundary its own share or listener.

### The settings window, or the settings page

```bash
rech ui                  # its own window (macOS and Windows)
rech admin link          # single-use link to https://rechrome.pages.dev/admin/
rech admin link --webrtc # manage from anywhere over WebRTC, no open port
```

One panel for profiles, HTTP and WebRTC listeners, shares (invites, pending approvals, revoke), your [other computers](#use-this-chrome-from-another-computer-of-yours), live sessions, quick remote control (local window only), the [audit trail](#audit), and authorized browsers.

- `rech ui`, or "Settings…" in the tray's menu, reads the local management key directly outside any browser.
- The window and the tray icon aren't in the npm package. `rech ui` and `rech tray show` download theirs once from rechrome's GitHub releases (a few MB, macOS and Windows, arm64 and x64), check its checksum and keep it in `~/.rechrome/apps`. `RECH_APP_DOWNLOAD=0` forbids that. On Linux, or for your own build: `bun run ui:app:build`, or `cargo build --release` in `tray/`. A copy of yours on `PATH` comes first, and rechrome doesn't update it. On Windows the window needs Microsoft's [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/), which Windows 11 has.
- `rech admin link` prints a URL like `https://rechrome.pages.dev/admin/#?base=http://127.0.0.1:13777/api/&token=rech1_admin_…`. The page immediately strips the token from the address bar (keeping `#?base=…`), asks for confirmation, and trades the single-use invite (`--ttl`, default `24h`) for its own per-browser key (`--expires`, default `30d`). A second visit reports the link was already used.
- Opening an `http://127.0.0.1` link in Chrome triggers Chrome's Local Network Access prompt once; allow it. For another machine, use `--webrtc`, `--listen tailscale`, or a loopback socket behind HTTPS (`--public-url`). Plain LAN HTTP admin sockets are refused because the key would travel unencrypted. Allowed CORS origins default to `https://rechrome.pages.dev` and loopback pages (add custom origins to `"origins": [...]` in `~/.rechrome/admin.json`).
- Every sharing option of `rech share`, `rech listener`, `rech connect`, `rech computer` and `rech admin link` has a field; those that few need are under **More**.
- **Only on the machine itself** (the window or a terminal), not with an admin key: opening folders to `rech upload --host` or, while there are some, widening what leaves them; a listener's own links, which hold its key; saving another machine's link (`rech connect`); and everything that changes the Computers tab, also turning choosing on or off, so that a lost admin key can't send this computer's sessions to another one. With an admin key, that tab only shows how they are. An admin key can still make shares, and a share over a listener with an open folder reaches that folder.
- **Isolation**: admin keys (`rech1_admin_…` in `~/.rechrome/admin.json`) only talk to `/api/*` on admin sockets/rooms; `/run` and profile routes refuse them, and share transports never serve `/api/*`. New admin links can only be created locally (`rech admin link` or `rech ui`), not from an admin browser session. Inspect and revoke with `rech admin ls`, `rech admin revoke <name>`, and `rech admin rm <name>`.

#### Audit

The Audit tab shows what every client did with this computer's Chrome, newest first, and refreshes while it is open. Filter it by share, device and profile; each row links to its share, and a share's **Activity** button opens its rows. It records:

- each browser command: when, which share and device (or which listener key), the transport (LAN, Tailscale, WebRTC, this machine, or a proxy) and address, the profile and session, the command with its non-secret arguments (refs, keys, URLs with query values masked), the page it acted on, and the result: ok, error, or refused with the reason (a revoked share, a device waiting for approval, a command the listener doesn't allow, an unknown key, an admin key);
- secret-handling commands (`fill-secret`, `read-secret`, `read-cookie`, `read-storage`, `read-headers`, uploads) as events with names only;
- share and admin-link changes: created, new invite, renewed, revoked, expired, deleted; an invite redeemed or refused (a second use means the link leaked); devices approved and removed; admin links made, opened and revoked; and every change an admin key makes, with which key.

Never recorded: tokens, keys, passwords, cookie or storage values, the text typed with `fill`, `type` and the like (only its length), URL query values. The daemon's log uses the same masking. The trail stays on this computer in `~/.rechrome/audit.jsonl` (mode `0600`, append-only; it rotates at 8 MB and keeps three older files; entries older than 90 days are no longer shown). Only the settings window and admin keys can read it (`GET /api/audit?share=&device=&profile=&kind=&since=&before=&limit=`); share listeners and share rooms never serve it.

### Remote access

Scoped HTTP listeners (`rech listener add`) allow navigation (`http://`, `https://`, `about:blank`), tabs, snapshots, screenshots, basic page interactions, scrolling and moving the pointer (`mousewheel 0 -300`, `mousemove 200 150`), `fill-secret`, `record`, `console`, `dialog-accept`/`dialog-dismiss`, and (by default) `upload`. They always reject `run-code`, `audio`, raw CDP, global session commands, and CLI/browser option overrides. Scoped output directories are isolated per profile (and per device on shares).

Shares and scoped listeners only use websites. While a tab shows anything else, such as one of the extension's own pages, only going elsewhere, listing tabs and closing them work.

Opt-in widening flags on `rech listener set <name>`:

- `--eval` / `--no-eval` — allow `rech eval` in browser pages (`page-eval` in `rech listener ls`). Can read page data and act as signed-in accounts, bypassing snapshot masking; does not enable `run-code`, raw CDP, or non-HTTP navigation.
- `--read-secrets` / `--no-read-secrets` — allow `rech read-secret` and `rech read-storage` (`read-secrets` in `rech listener ls`). Caller chooses `--allow-domain`, so any reachable field or storage value (including saved passwords) can be piped out.
- `--read-cookies` / `--no-read-cookies` — allow `rech read-cookie` (can extract `HttpOnly` session cookies).
- `--read-headers` / `--no-read-headers` — allow `rech read-headers`.
- `--uploads` / `--no-uploads` — enable or disable `rech upload` (on by default). Its limits and host folders stay for the next time it is on; they can be changed or taken away while it is off.
- `--upload-types <types>` — narrow uploads to these media types (`image/*,application/pdf`; `default` restores any type). `--upload-max-bytes <size>` — a per-file limit (`25m`; `none` removes it).
- `--host-upload-dir <dir>` / `--no-host-uploads` — allow `rech upload --host <path>` from named host directories (off by default).
- `--keep-downloads` / `--no-keep-downloads` — also retain browser downloads/recordings on the host (off by default).
- `--public-url <url>` / `--clear-public-url` — record or clear the external proxy URL.

**Reverse proxy notes:** see [Use it from another machine](#use-it-from-another-machine) for the setup workflow. A prefixed listener accepts requests with or without its prefix (`--prefix=rechrome` and `--prefix=/rechrome/` normalize to `/rechrome/`), so the proxy may either strip or forward the path. Never expose the unrestricted local management listener through any proxy or tunnel. LAN listeners use plain HTTP unless TLS (`RECH_TLS_CERT` / `RECH_TLS_KEY`) is configured; Tailscale provides private WireGuard encryption without configuring ACLs or public Funnels.

When upgrading an older installation without `listeners.json`, running `rech setup` migrates existing non-loopback `RECH_HOST` access for currently registered profiles onto a new scoped listener key without restarting Chrome.

## Fill a password without exposing it

### Passwords and 2FA codes: `fill-secret`

`rech fill <ref> <password>` puts the password in command arguments, daemon logs, and command output. `fill-secret` keeps it out of all three:

```bash
rech fill-secret e7 --from-env SITE_PASSWORD --allow-domain '*.app.example.com'
rech fill-secret e9 --totp-from-env SITE_TOTP_SEED --env-file ~/secrets/.env --allow-domain '*.app.example.com' --submit
printf '%s\n' "$PW" | rech fill-secret e7 --from-stdin
```

- Sources: `--from-env VAR`, `--from-stdin`, `--totp-from-env VAR`, `--totp-from-stdin`, plus `--env-file PATH` (for dotenv files) and `--submit` (press Enter).
- Base32 TOTP seeds (`SHA1`, 6 digits, 30 s) are computed on the client and never leave it; if fewer than 5 seconds remain in the window, rechrome waits for the next code automatically.
- `--allow-domain` (repeatable or comma-separated) is verified against the target field's **own frame** in the same handle used to fill, preventing cross-origin iframe tricks or navigation races.
- Values of 6+ characters are masked as `***` in outputs, logs, and saved text files (passwords for the daemon's lifetime; TOTP codes for 15 minutes). When the daemon [restarts itself](#updates), your open sessions hand them on to the next one, encrypted and never through a file. If none is open, it waits up to 12 hours for one, and then forgets them. If you restart it yourself, they are forgotten at once.
- **Snapshot password scrubbing**: whenever a command returns a snapshot, the daemon inspects live `input[type=password]` fields across all frames (plus fields marked as passwords by `autocomplete` or name/id, covering "show password" toggles, and password-like textbox labels) and masks their values. If that check fails, the snapshot is withheld. Works on macOS, Linux, and Windows daemons.
- **Output redaction**: all command `stdout`/`stderr` runs through built-in secret rules (including `url-secret-param`, `sk-key`, `otp-code`) unless `RECH_REDACT=0`.
- **Limits**: snapshot masking stops accidental leaks, not someone with `--eval` or `run-code` deliberately reading a field back. Snapshot files are scrubbed immediately after creation (downloads wait for scrubbing). A page script replacing a neutrally labeled password field in the tiny window between snapshot and read can still slip past.

### Copy secrets, storage, cookies, or headers out

| Command | Purpose & host gate |
|---|---|
| `rech read-secret <ref\|selector> --allow-domain <glob> \| <cmd>` | Pipe a field value (or revealed text) into `<cmd>`. Pipe-only stdout, never logged, masked afterwards. Scoped gate: `--read-secrets`. |
| `rech read-storage <local\|session> <key> [json-path] --allow-domain <glob> [--goto <url>] \| <cmd>` | Pipe a `localStorage`/`sessionStorage` value (supports dot/bracket `json-path` like `teams[T0123].token`) from the matching tab/frame into `<cmd>`. Pipe-only stdout, never logged, masked afterwards. Scoped gate: `--read-secrets`. |
| `rech read-cookie <name> <domain> --allow-domain <glob> \| <cmd>` | Pipe a cookie (including `HttpOnly` cookies via `context.cookies()`) into `<cmd>`. Pipe-only stdout, never logged, masked afterwards. Scoped gate: `--read-cookies`. |
| `rech read-headers --allow-domain <glob>... [--seconds N] [--goto <url>]` | Capture response status codes and headers (no bodies) for `1`–`50` seconds (default `5`) into a redacted JSON file in `<project>/.rechrome/output/`. Credential headers (`cookie`, `set-cookie`, `authorization`, `*-token`, `*-secret`, `*-api-key`, etc.) and URL query/fragment/userinfo values are `<redacted>`. Scoped gate: `--read-headers`. |

Example. The value is read first, because a pipe starts the next command even when the read fails, and that one could then store an empty value:

```bash
v=$(rech read-secret e12 --allow-domain api.example.com) && printf %s "$v" | vault-put my-app/signing-secret
v=$(rech read-storage local appConfig teams.T0123.token --allow-domain app.example.com) && printf %s "$v" | auth-cli import
v=$(rech read-cookie session_id chat.example.com --allow-domain chat.example.com) && printf %s "$v" | auth-cli cookie
rech read-headers --allow-domain app.example.com --seconds 10 --goto https://app.example.com/
```

## Upload, download, record, and audio

### Uploading files: `rech upload`

Upload a local file of any type (images, PDF, CSV, ZIP, JSON, video, ...) from the client machine (only bytes cross the network) to a file chooser, `<input type=file>` (even hidden), drag-and-drop zone, or paste editor:

```bash
rech upload ./shot.png                     # open chooser, else the page's only file input
rech upload ./shot.png --chooser           # require an already-open file chooser
rech upload ./shot.png --into e42          # file input or button that opens the chooser
rech upload ./shot.png --into 'input#avatar'
rech upload ./shot.png --drop e17          # drag-and-drop zone
rech upload ./shot.png --paste e9          # paste target (default: focused element)
rech upload ./report.csv --into e42        # any file type: text/csv from the extension
rech upload --name shot.png < ./shot.png   # read bytes from stdin (--content-type overrides MIME)
rech upload ./db.dump --content-type application/vnd.example.dump
rech upload --host /Users/you/shots/a.png  # opt-in host file inside --host-upload-dir
```

- **Types**: the media type comes from the file extension (`application/octet-stream` when unknown) or `--content-type` (a bare `type/subtype`). Files stream in 512 KiB parts over HTTP or WebRTC. Types with a fixed signature must match it: PNG, JPEG, GIF, WebP (magic bytes), SVG (UTF-8 `<svg>` without `<!DOCTYPE`/`<!ENTITY`), PDF, ZIP-based formats (docx, xlsx, epub, ...) and gzip. The host never opens, renders or runs an uploaded file.
- **Defaults & audit**: uploads are on for every listener (`--no-uploads` disables); each attempt writes an `upload:` JSON audit record (listener, profile, filename, size, SHA-256, mode, origin, result — never file bytes or URL paths/queries). Temporary files (`0700` dir, `0600` file) are deleted immediately after upload.
- For a native chooser or file input, the host keeps a private copy while the browser session is live so the form can read it later. Disconnected sessions’ copies are eligible for cleanup after an hour. Paste and drop stream the file into browser-owned storage.
- Listeners can narrow `uploads` with `rech listener set <listener> --upload-types image/*,application/pdf --upload-max-bytes 2m`, or in `~/.rechrome/listeners.json` with `{ "maxBytes": 2097152, "contentTypes": ["image/*", "application/pdf"], "hostDirs": ["/path"] }`. With a narrowed list, the file name's extension must also name an allowed type, since a browser file input types the file by its name.
- Files already on the host (`--host`, inside a `--host-upload-dir`) stay **images only** unless `contentTypes` lists more types (`*/*` for any), so a directory shared for screenshots doesn't start letting every other file in it leave the host.

### Dropping files: `rech drop`

Drag one or more local files onto a drag-and-drop zone the way a person would: rechrome hovers first, reports how the page reacts, and drops only where a browser would.

```bash
rech drop e17 ./report.png                 # hover, then drop (one file)
rech drop '#zone' ./a.png ./b.png          # several files in one drop
rech drop e17 ./a.png --probe              # hover and leave: is it droppable? (exit 1 if not)
rech drop e17 ./a.png --force              # drop on the target itself even if the hover wasn't accepted
```

- **Hover first**: `dragenter`, then `dragover` at the target's centre on whatever element is topmost there. An overlay the page shows on `dragenter` takes the drag, just as it would under a real pointer. The drag carries typed `File`s and allows every effect, with `dropEffect` starting at `copy` as in a desktop file drag.
- **Feedback** (printed): whether `dragover` was canceled, the `dropEffect` the page chose (`none` means it refuses, as dropzones do for a file type they won't take), an element covering the target, an overlay that appeared, and what changed on the page while hovering (added elements, changed classes or attributes).
- **Drop** follows only when the hover was accepted (a browser drops nowhere else), then `drop` is dispatched on the same element. Otherwise rechrome sends `dragleave` and exits 1; `--force` drops on the target itself anyway. `--probe` (alias `--dry-run`) always leaves with `dragleave`, and sends only each file's name, type and size, never its bytes.
- Files travel exactly as with `rech upload` (same types, signature checks, listener on/off and limits, audit per file); up to 32 per drop. `rech upload <file> --drop <ref>` is the same hover-first drop of one file.

### Downloading files

Files a page downloads land on the **client** in `<project>/.rechrome/output/`. The host stages each file privately and deletes it 30 seconds after it was fetched (unfetched downloads expire after **10 minutes**). Downloads are logged on the host with filename, size, and SHA-256. Keep a host copy per listener with `rech listener set <listener> --keep-downloads`. One that finishes after its command has returned comes with the session's next command, whichever that is, also with `rech close`.

**In your own Chrome** (a session that goes through the extension) this needs extension 0.2.7 or newer. Chrome puts the file into its own download folder as always, and that copy stays; the client gets another one. When no file comes, the command says why: somebody canceled it in Chrome, or Chrome is asking on its screen where to save it, or whether to keep one that it takes for dangerous. On macOS, the system asks once whether rechrome's process may read the Downloads folder.

### Recording the tab: `rech record`

Save a video of the active tab (works on background tabs, no click or permission prompt, no audio) to `<project>/.rechrome/output/`:

```bash
rech open https://mdn.github.io/learning-area/javascript/oojs/bouncing-balls/index-finished.html
rech record --seconds 4 --fps 10 --filename balls.mp4
rech record start --max-seconds 600 --quality 70 --format mp4
rech record stop --filename demo.mp4
```

![Recording MDN's bouncing balls example with rechrome](https://raw.githubusercontent.com/snomiao/rechrome/main/docs/record-demo.gif)

- **Options**: `--seconds 1..60` (default `5`), `--max-seconds 1..3600` (default `600`), `--fps 1..30` (default `8`; actual rate depends on screenshot speed), `--quality 1..100` (default `70`), `--format mp4|webm|mjpeg` (default `mp4`), `--filename <name>`.
- Encodes with `ffmpeg` (`FFMPEG_BIN` or PATH) when available; otherwise saves raw MJPEG and says so. Auto-stopped recordings expire after 10 minutes if not picked up.

### Virtual microphone and audio streaming: `rech audio`

`rech audio` supplies a page with an origin-pinned virtual microphone, silent output capture (`s-N.webm` + `manifest.json`), and bounded full-duplex `s16le` PCM pipes (`60 s` default, up to `300 s`):

```bash
rech audio install https://voice.example.com/
rech audio capture start
rech audio feed ./fixture.wav
rech audio drain --dir ./captured-audio
rech audio stop --dir ./captured-audio
```

Available only on a trusted management connection (refused on scoped listeners and share links) for `https:` or loopback `http:` origins. See [Virtual microphone, capture, and PCM streaming](docs/audio-bridge.md) and [PCM duplex v1 contract](docs/audio-duplex.md) for WAV/capture limits, retry receipts, and WebSocket ticket routing.

## Setup reference

```bash
rech setup                                        # interactive setup
rech setup you@example.com                        # positional profile selector (same as --profile)
rech setup --listen lan --profile you@example.com --yes
rech setup --profile you@example.com --listen local --prefix=rechrome --port 13776
```

### Options and lifecycle

- `--profile <selector>` / `[name]` — exact email, Chrome profile name, or folder (e.g. `"Profile 1"`), not menu numbers. Where setup [can't read Chrome's folder](#setup-without-access-to-chromes-folder): a registered name, a folder, or the Profile Path from `chrome://version`.
- `--token <tok>` (or `RECH_TOKEN`) — supply the extension token explicitly for headless setups instead of auto-reading Chrome storage.
- `--listen <local|lan|tailscale|IP>` — choose profile exposure up front (multiple LAN IPs require an explicit IP; LAN binds the selected IP, not `0.0.0.0`). The profile is then reachable only there: it leaves the other scoped listeners. Without this option they stay as they are, and a new profile is local only.
- `--prefix <path>` / `--port <1-65535>` — path-mounted scoped listener for a reverse proxy (`--prefix` defaults `--port` to management port + 1, i.e. `13776`).
- `--yes` / `-y` — approve installing `oxmgr` globally (`bun i -g oxmgr` or `npm i -g oxmgr`; default prompt is No) without asking.

**5-step flow:** `[1/5]` detect networks and verify/start the local management daemon → `[2/5]` select Chrome profile (auto-picked if only one exists; non-TTY without `--profile` reads a profile number from stdin if multiple exist) → `[3/5]` unless the current extension is there, open the live install guide in that exact profile (on Windows and macOS a window with the folder to drag, or the same guide in the browser when it can't open) and auto-read the token that the extension makes by itself (up to 15 min; when none comes within 15 s, as with an extension from before 0.3.1, setup opens the extension's status page, which makes one) → `[4/5]` verify the extension bridge handshake (15 min interactive retry window with **Retry connection**) and bind the requested listener → `[5/5]` save `RECHROME_URL` (`1` `<cwd>/.env.local`, `2` `<cwd>/.rechrome/.env.local`, `3` `~/.env.local`, `4` skip), optionally register extra profiles, and run the interactive share picker when running in a TTY without `--listen`.

### Setup without access to Chrome's folder

macOS may not let your terminal read `~/Library/Application Support/Google/Chrome`, most often over SSH. Setup then can't see the profiles, the extension or its token, and does it with your help:

1. Choose the profile. Setup lists the registered ones and the folders that it can see. For any other, open `chrome://version` in that profile and give setup its **Profile Path**, also as `rech setup --profile "<Profile Path>"`.
2. Load the extension as usual, if the profile isn't registered yet. The window can't tick the steps. Then press Enter in the terminal, or the button in the window or in the guide.
3. A page of the extension opens and asks **Allow rech setup to use this Chrome profile?** Press **Allow** if it shows the same code as your terminal, and only in the window of the profile that you chose: the page can't tell which profile it is in. If it was another one, setup notices that at the connection check, saves nothing, and asks again.

No browser session can use that page or take a picture of it, also not when you open it in a session's tab.

The token goes encrypted from that page to this one setup on `127.0.0.1`, never into an address or a file on the way. Over SSH to a Mac, setup doesn't start Chrome: it prints the address to open at that Mac's screen. If the page has no **Allow** (an extension from before 0.3.2), copy the token from it and paste it into the terminal or the guide. `--token` works as well, and asks nobody. Each run of setup sets up one profile this way.

**Platform & daemon commands:**

- `rech serve` runs the daemon in the foreground; `rech serve daemon` registers/starts it under `oxmgr` (or `pm2` fallback) while keeping any client `RECHROME_URL`.
- `rech tray [show|start|hide|stop|quit]` controls the menu-bar tray icon, and `show` [downloads it](#the-settings-window-or-the-settings-page) when it isn't there yet. After an update of rechrome, the icon that is running stays until `rech tray hide` and `rech tray show`. It is blue while all is well, amber when the daemon answers but rejects the key, red when it is not running, and grey before setup; its tooltip and menu say so in words. On macOS the menu bar shows the icon only. `rech uninstall` stops and removes the daemon from `oxmgr`/`pm2`.
- **macOS Full Disk Access**: launchd/oxmgr daemons need Full Disk Access for their `bun` binary to read `~/Library/Application Support/Google/Chrome` (or keep `rech serve` under a Terminal session). See [Keeping `rech serve` running on macOS](docs/macos-daemon.md) and [oxmgr env leak troubleshooting](docs/oxmgr-env-leak.md).
- **Windows interactive desktop**: Chrome's extension bridge must share Chrome's interactive Windows session, not session 0. See [Windows desktop sessions](docs/windows-sessions.md), also for [setup's window](docs/windows-sessions.md#setups-window).
- **AI coding agent skills**: agents automating setup can use [rechrome setup skill](skills/rechrome-setup/SKILL.md) (macOS) or [Windows desktop UI skill](skills/windows-desktop-ui/SKILL.md). `rech setup` auto-detects Codex and Claude Code hints; override with `RECH_SETUP_AGENT=codex|claude|none`.

> **Managed QA profiles (experimental):** `rech provision-profile <name> --experimental [--headed]` creates an isolated Chrome-for-Testing profile (`npx playwright install chromium` first) with the extension auto-loaded and token pre-seeded — no GUI or TTY needed, and no existing Chrome logins. Afterward, `rech --profile <name> open https://example.com` launches it automatically.

## Updates

rechrome updates itself. Other machines and agents drive your signed-in Chrome through it, so an old copy with a known hole puts every machine you share with at risk, and fixes ship often.

- **A global install** (`bun i -g`, `npm i -g`, `pnpm add -g`) asks the npm registry for a newer version at most once a day, in the background, and installs it with the package manager that installed it. The new version runs from the next start. It only installs where you can write; anywhere else it tells you the command instead.
- **What you see:** once per check, after a command's own output, on stderr and only at a terminal: `rechrome 1.62.0 is available (this is 1.61.0). Update: bun add -g rechrome@latest`, or `rechrome 1.62.0 is installed; it runs from the next start (this is 1.61.0).`
- **The daemon** (`rech serve`) checks the same way and writes each notice once to its log (`~/.rechrome/logs/`). On macOS and Linux, a daemon that `rech setup` or a LaunchAgent runs also restarts into the installed version by itself. It first starts the new version in an empty folder and has it run a command; if that fails, it goes on as it is and says why in its log. Then it waits for a moment without use: no command, recording or audio running, and none sent for 5 seconds from this machine and 2 minutes from others. It also waits while the next daemon would lack something: a page's download was not fetched yet, the tabs of a lost session are about to close, or a secret was typed or read in a session that is still open, and all open sessions are from before 1.65.0, which can't hand it on. If it masks a secret and no session is open at all, it waits up to 12 hours for one. Your sessions and Chrome live on, and a command from this machine that arrives in between waits the few seconds. One from another machine fails then: send it again. If a day passes without such a moment, the log says what is in the way. With pnpm, run `rech setup` again after an update: each version has a folder of its own there, and the daemon doesn't see the new one. On Windows, or with `RECHROME_UPDATES=notify` in `~/.env.local` when it starts, it goes on running its version until you restart it: `oxmgr restart rechrome`.
- **The extension** (0.2.6 or later) follows the daemon: when a new version came with it, the daemon puts the files into `~/.rechrome/extension` and has the extension reload itself, in one Chrome profile after the other. Chrome goes on, and so do your sessions: their tabs stay as they are, and a command that comes in these few seconds waits. The daemon does this once no session in the profile was used for 2 minutes (after a day, for 20 seconds). It leaves the extension alone while a session would lose something: one that an older rechrome opened would end, and one in which a script has set up its page, such as with `page.route()`, would lose that. It then waits until you close that session or, for what a script has set up, until nobody has used it for 12 hours; its next command is not run but says what to set up again. `rech status` says what a profile waits for. All this needs Developer mode, which you switched on to load the extension, and on macOS a daemon that [may read Chrome's folder](docs/macos-daemon.md); without them, press Reload at `chrome://extensions` yourself. If a new version doesn't come back in one profile, the others keep theirs, and `rech status` says so. To go back, copy the files from `~/.rechrome/extension-previous` into `~/.rechrome/extension` and press Reload: they stay until a version comes that is newer than the one you left. To turn all this off, put `RECH_EXTENSION_UPDATE=off` into `~/.env.local` and restart the daemon.
- **A project's own copy** (a dependency in its `package.json`, `npx`, `bunx`, a checkout) is never touched and says nothing: the project's lockfile decides.

- **The directory you run it in** never decides where an update comes from or what installs it. Registry, proxy, certificate and package manager settings count when they are your own (your shell, `~/.npmrc`), not when a `.env`, `.env.local` or a project's `.npmrc` sets them, `~/.env.local` included. A private registry works too: when your `~/.npmrc` takes its token from your shell (`_authToken=${NPM_TOKEN}`), the install gets that variable, with your shell's value. When a `.env` or `.env.local` there sets that token too, the install goes on without it, and a failed update names the variable and the file: the public registry doesn't need it, a private one refuses the install.
- **When rech cannot tell your settings from a project's**, it installs nothing, and `rech upgrade` says why; run it by itself from another directory, such as your home directory. That is so where a `.env` file in that directory sets a variable that you have set too (a registry, a proxy, or what your `~/.npmrc` takes from your shell for more than signing in, such as `registry=${MY_REGISTRY}`), on macOS and Windows also one that only the file sets, and when npm started rech (`npx`, `npm run`) in a project whose `.npmrc` sets something that matters to an install, such as a registry. Harmless settings there (`engine-strict`, `save-exact`) don't get in the way, and neither does an `.npmrc` under `bunx` or `bun run`.
- **The daemon** keeps this from `rech setup`: if its updates have stopped for that reason, set it up again from another directory, with `oxmgr` itself restarted from there too if it was first started in such a directory. The daemon runs in your home directory, so a `.env` or `.env.local` there that sets such a variable (`PATH`, a proxy, a registry) stops its updates as well, without a word in its log; keep those in your shell's settings instead.
- **What else rech installs** (`oxmgr` in `rech setup`, WebRTC support on first use) follows the same rules, also when you run `bunx rechrome setup` or `npx rechrome setup`. After a refusal, the same command works from another directory. The daemon and the background helpers also take `BUN_OPTIONS` and `NODE_OPTIONS` only from your own environment.
- **Certificates** for updates and installs come from `NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`, `SSL_CERT_FILE`, `SSL_CERT_DIR` or `NIX_SSL_CERT_FILE` in your shell, or `cafile` in `~/.npmrc`. `NODE_OPTIONS` and `NODE_TLS_REJECT_UNAUTHORIZED` don't reach them.

```bash
rech upgrade               # install the latest version now, with the package manager that installed rech
rech upgrade --check       # only say whether a newer version is out
rech upgrade --to 1.62.0   # a version or a dist-tag
```

`RECHROME_UPDATES=notify` only tells you, `RECHROME_UPDATES=off` stops checking too; `auto` is the default. Set it in your shell, not in a `.env` file: an `auto` there does not count, and the checks that the native binary starts do not see an `off` or `notify` there. Your own `off`, `notify` or `NO_UPDATE_NOTIFIER` holds, whatever such a file says. `RECHROME_NO_UPDATE_NOTIFIER=1` and `NO_UPDATE_NOTIFIER=1` also turn it off, and it is always off in CI (`CI` set), with `NODE_ENV=test` and under `sudo`. The design: [update levels](https://github.com/snomiao/rustify/blob/main/docs/updates.md).

### Versions between machines

Each rech, daemon and bridge says which rechrome it runs and which protocol it speaks in the first message of every connection: a command's request and the daemon's answer, `/ping`, the WebRTC hello and the encrypted channel's first frame, the settings API. The share and settings pages say their protocol only (the site serves them; they have no release version). A side from before this says nothing and works as before.

- **A command whose daemon runs another version** says so once, on stderr, with what to do, unless the daemon is about to start that version by itself (above). On this machine: `[rech] this machine's rech daemon runs rechrome 1.61.0, older than this rech (1.62.0). Restart it to run the version installed here: oxmgr restart rechrome (Chrome is not touched).` A host on another machine: `Ask its owner to update it`; a daemon newer than this rech: `Update this rech: rech upgrade`. What was said is kept in `~/.rechrome/version-notices.txt`. The daemon's log says it too, once, when a newer rech talks to it.
- **Where peers are listed**, each one's version is shown, marked `(older)` when older than this rech: `rech status` (the daemon), `rech session ls` (the rech that drove each session), `rech share devices <share>` (each device's last), and in the settings window and page (Sessions, a share's devices, and the page's Machines list, against your newest machine).
- **A background helper that speaks another protocol** (one started by another rech version) is not used: a WebRTC bridge is started anew, commands skip the client daemon and go direct, and the old helper exits once idle.
- **A signal server can refuse old rechrome:** `rech signal serve --min-version 1.62.0` (or `RECH_SIGNAL_MIN_VERSION`), or the `MIN_VERSION` variable of the Cloudflare Worker. Unset, it admits everyone as before. Set, it closes a hello from an older rechrome, or one that doesn't say, with code 4426 and how to update. The share and settings pages (served by the site, with no release version of their own) and a checkout's `0.0.0-…` build are let through. A version check guards against copies that are out of date, not against attackers: it never replaces the share's secret. See [docs/signal-selfhost.md](docs/signal-selfhost.md#protocol-rech-signal-1).

## Session namespacing

- Default key (`RECH_IDENTITY=worktree`): realpath of the git worktree root (submodules roll up to the outermost superproject; non-git directories use cwd). `git checkout` keeps the same session; two worktrees get two sessions.
- `RECH_IDENTITY=branch` restores `<remote>/tree/<branch>` keying; `RECH_IDENTITY=cwd` keys on the exact directory.
- `-s=<name>` opens a named sub-session within the project; `--isolate` / `--isolated` opens a throwaway session (`iso-<hex>`, reaped after 15 minutes idle, configurable via `RECH_ISOLATE_TTL_MS`); `--isolate=<name>` / `--isolated=<name>` reuses a named isolated session (`iso_<name>`) until `rech session close <name>`.
- Note that an isolated session still works inside the same Chrome profile (sharing cookies and logins), so scoped listeners still enforce command restrictions there.
- **Ending a session closes its tabs.** `rech close`, `rech session close`, `rech session prune`, the idle reaper and a revoked share each close the tabs that session opened; tabs in other sessions and your own tabs are never touched, not even one you dragged into the session's tab group or opened by clicking a link on its page (telling them apart needs `RECH_TAB_GRACE` above 0). `rech close` exits with 3 when a tab it should have closed is still open; with nothing to close it exits 0. `rech close --keep-tabs` leaves them open (so does `rech detach`), or exits with 3 when the session was lost before and the extension will still close them. On Windows and Linux, where closing Chrome's last window quits it, the session's last tab stays on `about:blank` unless another session holds a Chrome window open (`RECH_CLOSE_TABS`).
- **A reload of the extension** doesn't end a session (with extension 0.2.6 or later, and unless `RECH_TAB_GRACE` is under 20 seconds), nor does Chrome when it stops the extension's worker. Within a few seconds the session goes on with the same tabs, headers and page size, and with what `rech route` has set, and commands wait for that. Take a new snapshot then: refs from before are refused. What a script has set up in its page (`page.route()`, `page.on()`), an open dialog and a file chooser are gone. If there was any of that, the next command is not run but says what is missing.
- **Lost sessions.** A session can also end without a close: its process was killed, or the extension was turned off. Its tabs then wait 2 minutes (`RECH_TAB_GRACE`) in a grey tab group of their own named "closing", and the extension closes them, even with no daemon running. `rech open` in the same session takes them back; without an address it stays on the page it was on. A tab you are looking at, or have DevTools open on, waits until you leave it. To keep one, drag it out of the group, type in it, or go to another page in it. `rech close` during that time says when they close, and exits 0; the next `rech open` then starts without them. The daemon's log says why each session ended.
- **Tabs left behind.** `rech session leftovers` lists the tabs in a profile that rech opened and no session uses, such as those from before lost sessions were cleaned up. `rech session leftovers --close` closes them, except one that is in front of you or open in DevTools, or that you turned to in the meantime. It also leaves alone the tabs of a session that was just lost, which can still take them back (see above). `rech session leftovers 123,456 --close` closes just those. A tab counts only when its history starts with a page of rech's own extension, so one that a session opened with `tab-new` looks like your own and is not listed; nor is one from before rechrome 1.36 or from 1.39.0, which looks like plain Playwright's. Addresses are shown without their parameter values. Only this computer's own link can use it.
- Closing lost tabs and listing those left behind need extension 0.2.4 or later. From 0.2.6 on it [updates itself](#updates). To get there, run `rech setup`, which copies the new extension to `~/.rechrome/extension`, then press Reload at `chrome://extensions` in each profile, even if it already shows the new version there: Chrome keeps running the old one until then, also after a restart. That ends the sessions open in the profile. With an older one, `rech close` works as before.
- Before going back to rechrome 1.63.3 or older, close your sessions: with extension 0.2.4, `rech close --keep-tabs` of those versions looks like a lost session, and its tabs close after 2 minutes. To keep them, drag them out of the "closing" group.
- **Idle sessions**: bare `--isolate` sessions are closed after 15 minutes without a command; other sessions stay until closed unless the daemon sets `RECH_SESSION_TTL` (e.g. `24h`). An idle close leaves a tab you are looking at (the active tab of a window on screen) and tries again later. `rech session prune [--idle <duration>] [--dry-run]` closes this link's sessions unused for that long (default `1h`).
- Share devices get sessions namespaced by share and device; `rech session ls` lists sessions for the current link.

### Tab groups

With extension 0.3.0 or later, the sessions of one project share a tab group in each Chrome window. A project is a git repository with all its worktrees, or a folder when there is no repository or it has no `origin`. With one session in it, the group has that session's name, or the project's if the session has none. With more it is called `project (3)`: three sessions, however many tabs. The names are cut to 24 characters.

- **Each session keeps to its own tabs.** It never sees or closes those of the others in the group. A tab you drag into the group goes to the session there if it is the only one. With several, it stays yours alone. A tab that you drag from one session's group to another's never changes hands.
- **Ungroup** in Chrome's menu of the group takes every session in it away from its tabs, and they are yours then. **Close group** closes them.
- **A share's guests** never join your groups. Each device has its own, named after the session or the share.
- Sessions that were open before the update keep their own groups until you close and open them again. With an older extension, or with `RECH_TAB_GRACE=0` or `RECH_CLOSE_TABS=off`, each session has its own group.

### Reuse a tab by URL

`rechrome wake [--focus] <url>` looks only in the current session's `tab-list`. It selects an exact URL match without reloading the page, so unsaved edits stay in place. The query string and fragment count. If several tabs match, it prefers the current one.

If no tab matches, `wake` opens a new one in that session. If the session isn't running, it starts it. Use the same worktree and profile, or the same `-s=name`, to return to it. Other sessions and personal tabs outside this session stay untouched, even when the group is shared.

For a new page, `wake` takes its snapshot at `DOMContentLoaded`. Images and other resources can still be loading. Run `rech snapshot` again for content the site adds later. When the requested tab is already current, a background `wake` returns the tab list in one request.

By default `wake` works in the background, even at a terminal. Add `--focus` to show the tab. Chrome's usual [startup behavior](#tabs-in-the-background) still applies. When starting a session with an older daemon, you may also see its initial blank tab. The client leaves it alone because it could belong to a recovered session.

### Tabs in the background

A session leaves alone what you are looking at. Its tabs open behind yours, and nothing it does brings one to the front: not `tab-new` or `tab-select`, not a script that calls `page.bringToFront()`. Pages work the same there: clicks, typing, screenshots and recordings need no tab in front.

- **To see a tab**, run `rech focus`, or `rech focus 2` for the tab with that number in `rech tab-list`. `open`, `goto`, `tab-new` and `tab-select` also take `--fg`, which does it right away. If you are watching a page of the session and it opens a new tab, you go along.
- **At a terminal** on the computer Chrome runs on, `open`, `tab-new` and `tab-select` show their tab as before: you typed the command. `--bg` keeps it in the background. Scripts, AI agents and other computers get `--bg` by themselves. `RECH_BACKGROUND=1` makes it the default everywhere, `RECH_BACKGROUND=0` nowhere.
- **Only the first session in a Chrome profile brings Chrome to the front**, with rech's connect page. The extension puts your tab back at once, but if you were in another app, Chrome stays in front of it. That session also gives the extension a link to the daemon on this computer. Later sessions open over the link, without the connect page and without starting Chrome. When the profile isn't open, Chrome loads it without a window, and the session's window opens behind yours. Two things come back only when Chrome itself opens the window: pinned tabs (unless you have Chrome continue where you left off) and, after a crash, the offer to restore your tabs. Then the session starts Chrome in front, like the first one. After a crash, that is a window of your own with the offer in it, and the session opens behind. `rech status` lists the profiles that have a link. It comes back by itself after Chrome, the extension or the daemon was restarted.
- **Chrome also comes to the front** when a page opens a new tab or window by itself, from a link or for a sign-in (you get your tab back; a separate window stays in front). On Linux it also does when it isn't running at all, and on Linux and Windows when a profile that wasn't open brings back your tabs from last time.
- It needs extension 0.2.6 or later: run `rech setup`, then press Reload at `chrome://extensions` in each profile, for the last time: from then on it [updates itself](#updates). With 0.2.5, every new session brings Chrome to the front, and you get your tab back. With an older one, a new session takes the front, and everything after that stays in the background. On macOS, the daemon also has to be allowed to read Chrome's folder ([Full Disk Access](docs/macos-daemon.md)), or every session starts with the connect page.

## Configuration

### Where files live

| Path | Contents |
|---|---|
| `<project>/.rechrome/` | Project `.env.local` (`RECHROME_URL`, mode `0600`) and `output/` (screenshots, snapshots, downloads, recordings). Git-ignores itself. |
| `~/.rechrome/` | `profiles.yaml` (auto-migrates `profiles.json`), `listeners.json` (`0600`), `shares.json` (`0600`), `admin.json` (`0600`), `saved-links.json`, `extension-link.json` (`0600`: the port of the [link to the extension](#tabs-in-the-background)), `.env.local` (written by `rech connect --global`), `extension/`, `profiles/` (managed QA profiles), `bridges/`, `webrtc/`, `logs/`, `audit.jsonl` (the [audit trail](#audit)), `version-notices.txt` ([versions](#versions-between-machines) already named) |

### `RECHROME_URL` lookup and syntax

rechrome resolves `RECHROME_URL` in this order:

1. Explicit shell environment variable
2. Walking up from `cwd` to `/`: `<dir>/.rechrome/.env.local` before `<dir>/.env.local`
3. `~/.rechrome/.env.local` (written by `rech connect --global`; note `rech setup` option `3` writes `~/.env.local`, which applies under `$HOME`)

Connection URLs place the default profile in the query and secrets in the fragment (`#key=…` or `#rech1_…`):

```sh
RECHROME_URL="https://host.example.ts.net/rechrome/?profile=work%40example.com#key=LISTENER_KEY"
```

Quote URLs containing `#` so `.env` loaders don't treat `#` as a comment. Fragment parameters override matching query parameters, and fragment `key=` overrides legacy `KEY@host` userinfo; fragments are stripped before sending HTTP requests (though copied URLs/browser history can still keep them, so treat full URLs as secrets). Retrieve a scoped listener link later with `rech share <profile> --listener <name>` (or `rech profile <profile> --print-uri --listener <name>`); `--listener local` is refused because the management listener is never shared.

### Default ports

| Port | Usage |
|---|---|
| `13775` | Local management listener (`local`); default for `rech listener add` without `--port` |
| `13776` | Default for `rech setup --prefix <path>` (management port + 1) |
| `13777+` | Auto-assigned for new share and admin HTTP listeners (skips active and up to 32 retired ports) |
| `8787` | `rech signal serve` default port |
| one of `20000`–`31999` | The extension's [link to the daemon](#tabs-in-the-background), on `127.0.0.1` only. Picked at the first start and kept |

### Environment variables

| Variable | Description | Default |
|---|---|---|
| `RECHROME_URL` | Connection URL (`http(s)://…#key=…` or `#rech1_…`; accepts `?profile=`, `?extension_id=`, `?token=`, `?user_data_dir=`) | Generated `127.0.0.1:13775` on `serve` |
| `RECHROME_PROFILE` | Default profile selector (`--profile` overrides it; ignored by `status`/`profile`) | — |
| `RECH_ON` | The computer where new sessions open, as with `--on`: a name from `rech computer`, or `here` | `here` |
| `RECH_IDENTITY` | Session bucket mode: `worktree` \| `branch` \| `cwd` | `worktree` |
| `RECH_BACKGROUND` | Whether commands leave the tab you look at in front: `1` always, `0` never (`--fg`, `--bg` override it) | Yes, except at a terminal ([details](#tabs-in-the-background)) |
| `RECH_LINK_PORT` | Port of the extension's link to the daemon. `off`: every session starts through the connect page, in front ([details](#tabs-in-the-background)), ends when the extension is reloaded, and the extension doesn't update itself | A free one, kept |
| `RECH_EXTENSION_UPDATE` | `off`: the extension doesn't [update itself](#updates). Read when the daemon starts | On, unless `RECHROME_UPDATES` is `notify` or `off` |
| `RECH_TOKEN` | Extension auth token for `rech setup` (`--token` overrides) | Auto-read from Chrome |
| `RECH_SETUP_AGENT` | Setup guidance hint: `codex` \| `claude` \| `none` | Auto-detected |
| `RECHROME_UPDATES` | [Updates](#updates): `auto` installs them for a global install \| `notify` only tells \| `off` | `auto` |
| `RECH_REDACT` | Set to `0` to disable automatic gitleaks/secret output redaction | Enabled |
| `RECH_HOST` | Legacy bind address before `listeners.json` exists | `127.0.0.1` |
| `RECH_TLS_CERT`, `RECH_TLS_KEY` | PEM cert/key paths enabling TLS in `rech serve` (auto-renews via `TAILSCALE_BIN` if < 7 days left) | — |
| `RECH_SIGNAL` | Default WebRTC signal URL for bare `--webrtc` (`--signal` overrides) | `https://rechrome.pages.dev/` |
| `RECH_SIGNAL_MIN_VERSION` | `rech signal serve`: refuse older rechrome ([versions](#versions-between-machines); `--min-version` overrides) | — (admit all) |
| `RECH_ICE_SERVERS` | JSON array of STUN/TURN servers replacing the built-in public STUN servers | Built-in public STUN |
| `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN` | Host Cloudflare TURN credentials for short-lived ICE servers | — |
| `RECH_BRIDGE_IDLE_MS` | Detached WebRTC bridge idle exit timeout (ms) | `900000` (15 min) |
| `RECH_ISOLATE_TTL_MS` | Idle TTL for bare `--isolate` sessions (ms, or `90s`/`15m`/`24h`; `0` never) | `900000` (15 min) |
| `RECH_SESSION_TTL` | Idle TTL for every other session (ms, or `90s`/`15m`/`24h`; `0` never) | `0` (kept until closed) |
| `RECH_TAB_GRACE` | How long the tabs of a lost session wait for it to come back before they are closed (ms, or `90s`/`15m`/`24h`; `0` never close them) | `120000` (2 min) |
| `RECH_CLOSE_TABS` | What ending a session does to its tabs: `auto`, `all`, `keep-last` (one stays on `about:blank`), `off` (leave them open; a session that is open when you change this may still have tabs it opens later closed if it gets lost, until it is opened again) | `auto` (all; off macOS the last one stays when no other session holds Chrome open) |
| `RECH_DAEMON_MANAGER`, `RECH_OXMGR` | Force `oxmgr` or `pm2`, or specify `oxmgr` binary path | `oxmgr` (POSIX) / auto |
| `RECH_SERVE_MANAGED`, `RECH_SERVE_IDLE_TIMEOUT_MS` | `RECH_SERVE_MANAGED=1` disables orphan idle exit; timeout ms (`0` disables) | `300000` (5 min) |
| `RECH_SESSION_CLOSE_TIMEOUTS`, `RECH_WATCHDOG_TIMEOUTS` | Consecutive relay timeouts before closing session / exiting daemon | `2` / `3` |
| `RECH_TRAY`, `RECH_TRAY_BIN`, `RECH_UI_BIN` | `RECH_TRAY=0` disables tray; binary overrides for tray and `rech ui` | Auto-detected |
| `RECH_APP_DOWNLOAD` | `0`: never download the tray icon or the settings window | On |
| `PLAYWRIGHT_CLI` | Custom playwright-cli command string | Vendored `lib/` or `vendor/` fork |
| `PLAYWRIGHT_MCP_PROFILE_DIRECTORY` | Fallback Chrome profile (directory, display name, or email; `RECHROME_URL ?profile=` wins) | — |
| `PLAYWRIGHT_MCP_EXTENSION_ID`, `PLAYWRIGHT_MCP_EXTENSION_TOKEN`, `PLAYWRIGHT_MCP_USER_DATA_DIR`, `PLAYWRIGHT_MCP_LOAD_EXTENSION` | Local override / passthrough settings (server registry wins on scoped listeners) | From `profiles.yaml` |
| `PWMCP_TEST_CONNECTION_TIMEOUT` | Extension bridge handshake timeout (ms) | `30000` |
| `PLAYWRIGHT_BROWSERS_PATH` | Playwright browser cache (checked by `provision-profile --experimental`) | OS cache dir |
| `PLAYWRIGHT_MCP_BRIDGE_LOG_DIR` | Directory for `.bridge.jsonl` connection diagnostics | `~/.cache/ms-playwright/bridge` |
| `FFMPEG_BIN`, `TAILSCALE_BIN` | Override `ffmpeg` (used by `rech record`) or `tailscale` binary path | Auto-detected |

## Development

```bash
git clone https://github.com/snomiao/rechrome.git
cd rechrome
bun install       # `prepare` unpacks vendor-src/ into vendor/ so the checkout runs immediately
bun link          # exposes global rechrome / rech from this checkout
bun run test      # rechrome's test suite (plain `bun test` also picks up submodule tests)
```

Run tests from the repository root so Bun loads `bunfig.toml`. Each test process and its children get a private temporary directory through `os.tmpdir()`. A helper removes that directory when the test process exits, even if it was killed. It never searches for old directories by name. A Bun preload lets a Rechrome child with a temporary home exit before cleanup so its logs cannot recreate the directory. Use `tmpdir()` for new fixtures and still close servers and stop child processes in teardown.

Settings UI (`ui/`, Vite + React + Tauri in `ui/src-tauri`, and built into `public/admin/` for `rechrome.pages.dev/admin/`):

```bash
bun run ui:dev                  # Vite dev server at http://127.0.0.1:5173/
bun run ui:app                  # native Tauri app pointing at ui:dev
bun scripts/ui-dev-api.ts       # optional API against ~/.rechrome; pair with RECH_UI_TARGET=http://127.0.0.1:<port>
bun scripts/ui-dev-daemon.ts    # throwaway daemon with example data and fake browser
bun run ui:check && bun run ui:app:build
bun run build-admin-page        # rebuild public/admin/ after editing ui/
```

Additional guides:

- [Playwright forks and bridge diagnostics](docs/playwright-forks.md)
- [Upstream sync workflow](docs/upstream-sync.md)
- [Extension licensing and release](docs/extension-release.md)
- [Run your own signal server](docs/signal-selfhost.md)
- [Keeping `rech serve` running on macOS](docs/macos-daemon.md)
- [Windows desktop sessions](docs/windows-sessions.md)
- [oxmgr daemon env leak](docs/oxmgr-env-leak.md)
- [Virtual microphone, capture, and PCM streaming](docs/audio-bridge.md)
- [PCM duplex v1 contract](docs/audio-duplex.md)

## Related

- [snomiao/playwright](https://github.com/snomiao/playwright) · [snomiao/playwright-cli](https://github.com/snomiao/playwright-cli) — the Playwright forks powering rechrome
- [microsoft/playwright](https://github.com/microsoft/playwright) — upstream

## License

MIT (the bundled Playwright Chrome extension is Apache-2.0; see [docs/extension-release.md](docs/extension-release.md)).

### Type and paste in an editor

`rech type "- Markdown bullet"` types a literal leading dash. Use `--` for text that looks exactly like an option, for example `rech type -- "--release"`.

Focus a field or rich editor, then use `rech paste "text"` or `rech paste --markdown < article.md`. Paste delivers a browser paste event with plain text and, when requested, Markdown. If the editor leaves the event unhandled, Chrome inserts the text at the caret. This works through the page on macOS, Windows, and Linux and leaves the system clipboard alone.
