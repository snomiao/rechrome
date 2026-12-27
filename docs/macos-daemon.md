# Keeping `rech serve` running on macOS

## Why a background daemon can fail on macOS

macOS privacy protection (TCC) guards `~/Library/Application Support/Google/Chrome`.
A process started from Terminal or an agent session inherits that app's privacy
grants. A process started by **launchd** (a LaunchAgent, or a process manager such
as oxmgr that runs outside a terminal) gets `EPERM` on that folder unless its own
binary has **Full Disk Access**.

`rech serve` reads that folder at four points:

- Resolving a profile email to its folder (`Profile 2`). The daemon now resolves
  registered profiles from `~/.rechrome/profiles.yaml` first, so this step no
  longer needs the Chrome folder.
- Before a connection without an extension token (the Allow-click flow), the
  Playwright relay checks that the extension is installed in the profile. Without
  access it reports `Playwright Extension not found`, even when the extension is
  installed. Profiles registered by `rech setup` connect with their token, which
  the extension checks itself, so the relay skips this check for them and they
  connect without the grant.
- Opening a session behind what you are looking at, over the extension's link to
  the daemon: before that, the daemon looks into the profile's folder to see that
  the extension runs there. Without access, the session starts with the
  extension's connect page, which brings Chrome to the front each time.
- Updating the extension by itself: before it reloads, the daemon looks whether
  Developer mode is on in the profile. Without access it leaves the extension as
  it is, and `rech status` says to press Reload yourself.

When the daemon cannot read the folder, it says so in three places, naming the
binary that needs the grant:

- the serve log at startup: `cannot read …/Google/Chrome (EPERM …). macOS privacy settings (TCC) block <bun> …`
- `rech status`: `chrome:   ⚠ daemon cannot read …`
- the failing `rech open`: `[rech] the extension is probably installed; this daemon cannot read …`

## Option A (recommended): grant Full Disk Access, then run serve under launchd

`rech serve` runs in the foreground. `rech serve daemon` installs/starts the
configured local daemon through oxmgr (or pm2); it does not grant macOS privacy
permissions. It uses the configured local management listener and preserves the
client's selected remote share. If no local host is configured, use `rech setup`
first. Starting the managed daemon can replace its existing registration.

1. Find the binary that runs serve. This is the bun executable, not the `rech`
   symlink. The serve log names it. You can also run `bun -e 'console.log(process.execPath)'`;
   it is usually `~/.bun/bin/bun`.
2. Open System Settings → Privacy & Security → Full Disk Access and click **+**.
   Press ⌘⇧G, paste the path, and click **Open**. Make sure the switch is on.
3. Restart the daemon (`oxmgr restart rechrome`), or install the LaunchAgent below.
4. Check `rech status`. The `chrome: ⚠` line should be gone, and `rech open` should
   connect.

Full Disk Access is how macOS lifts this restriction for a command-line binary.
Without it, registered profiles still connect (see above), but resolving profile
names from Chrome's own files does not, and the warnings above stay.
The full launchd → Chrome connection with the grant in place has not been tested
end to end yet. If `rech open` still fails after step 4, use option B.

`~/Library/LaunchAgents/dev.rechrome.serve.plist`. Replace `/Users/YOU` and check
the `PATH` (serve needs `node` for the Playwright CLI). Name the script and not the
command `rech`: that one becomes a native program when it first runs after an
update, and bun can't start it then.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.rechrome.serve</string>
  <key>ProgramArguments</key><array>
    <string>/Users/YOU/.bun/bin/bun</string>
    <string>/Users/YOU/.bun/install/global/node_modules/rechrome/rechrome-cli.mjs</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/Users/YOU/.local/bin:/Users/YOU/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>WorkingDirectory</key><string>/Users/YOU</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/Users/YOU/.rechrome/logs/launchd.err</string>
</dict></plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.rechrome.serve.plist
launchctl kickstart -k gui/$(id -u)/dev.rechrome.serve   # restart it (after an update, it does this by itself)
```

Run only one serve per port. Stop the oxmgr entry or the keep-alive loop before
you switch to the LaunchAgent.

## Option B: keep serve under a terminal session

If you do not want to grant Full Disk Access, run serve from a process tree that
already has the grant, such as a Terminal tab, tmux, or an agent session. A
restart loop keeps it up across daemon self-restarts:

```sh
#!/bin/zsh
# ~/.rechrome/serve-keepalive.sh — run it from Terminal, not from launchd.
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
cd "$HOME"
while true; do rech serve; sleep 3; done
```

The loop stops when that terminal session ends, for example at logout or when
the tmux server is killed.

## `rech setup` without the grant

Setup reads the same folder: the list of profiles, whether the extension is
there, and its token. Your terminal needs Full Disk Access for that, or an answer
to macOS's question about data of other apps. Over SSH it usually has neither.

Without access, setup says `Setup may not read Chrome's folder` and goes on:

- You name the profile. If setup can't even see which folders there are, it takes
  only a registered profile, or the whole **Profile Path** from `chrome://version`:
  for a folder that doesn't exist, Chrome would make a new profile.
- Nothing can tell whether the extension is loaded. So the window ticks no step, and
  has a button for the extension's page. The guide in the browser has one too, and in
  a terminal you can press Enter.
- That page shows a code. When it is the one in the terminal, press **Allow**, and
  setup gets the token. If the page was opened in the wrong profile, the connection
  check fails, nothing is saved, and setup asks again at a new address.
- Over SSH, setup doesn't start Chrome. It prints the address, to open in Chrome at
  the screen of that Mac.

It has been tested with a folder whose mode forbids reading it, not yet on a Mac
that refuses it by its privacy settings.

## Idle self-exit

A serve started directly by an agent shuts itself down after 5 idle minutes once
its parent has died (its ppid becomes 1), so a leaked serve does not live forever.
These cases never self-exit:

- a LaunchAgent serve: it starts with ppid 1 and launchd's job label in
  `XPC_SERVICE_NAME`
- `RECH_SERVE_MANAGED=1`. `rech setup` sets this for the oxmgr or pm2 daemon. Set
  it yourself for any other supervisor.
- `RECH_SERVE_IDLE_TIMEOUT_MS=0`, which disables idle self-exit. Before this
  change, `0` was treated as unset and the 5-minute default still applied.

The keep-alive loop in option B keeps serve as its own child, so serve's ppid is
never 1.
