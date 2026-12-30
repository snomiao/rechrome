#!/usr/bin/env bun
import { commandFirst, commandWordFirst, editorWire, operandIndex, parseEditor, pasteHelp, sessionArgs as splitSessionArgs, takeForeground, wantsFile } from "./editor-input.ts";
import { uploadParts, dropParts, listsTabs, UPLOAD_USAGE, DROP_USAGE, describeUploadPolicy, parseUploadTypes, parseByteSize, validateUploadPolicy, type UploadPayload } from "./scoped-upload.ts";
import { readListeners, writeListeners as writeListenersFile, listenerAddress, listenerUrl, isLoopback, normalizePrefix, normalizePublicUrl, serviceUrl, allowProfiles, denyProfiles, rotateListenerKey, setPublicUrl, setUploads, uploadPolicy, canonicalProfileKeys, planProfileRemoval, parseIceUrl, iceLabel, rtcListeners, shareRtcListeners, defaultRtcListener, DEFAULT_RTC, DEFAULT_RTC_NOTE, LEGACY_RTC, type IceServer, type Listener, type ListenerConfig, type RtcListener } from "./listeners.ts";
import { recordHoldMs } from "./record.ts";
import { AUDIO_USAGE } from "./audio-bridge.ts";
import { runAudioStreamCommand } from "./audio-stream-client.ts";
import { runAudioCommand } from "./audio-bridge-client.ts";

import { file } from "bun";
import yargs from "yargs";
import { readExtensionTokenFromProfile } from "./extension-token.ts";
import { redact } from "./redact.ts";
import { READ_COOKIE_USAGE, parseReadCookieArgs, readCookieWireArgs, READ_STORAGE_USAGE, parseReadStorageArgs, readStorageWireArgs, READ_SECRET_USAGE, parseReadSecretArgs, readSecretWireArgs, READ_HEADERS_USAGE, parseReadHeadersArgs, readHeadersWireArgs, FILL_SECRET_USAGE, SECRET_MASK, parseFillSecretArgs, fillSecretWireArgs, readSecretSource, totpCode, totpWaitMs } from "./fill-secret.ts";
import { NETWORK_USAGE, parseNetworkArgs, networkWireArgs } from "./network.ts";
import { neverSent, runClientDaemon, sendViaClientDaemon } from "./client-daemon.ts";
import { compareVersions, daemonVersionNotice, isOlder, peerVersionOf, versionFields, versionOrder, type DaemonPlace, type PeerVersion } from "./peer-version.ts";
import { FOCUS_USAGE, parseDurationMs, parseFocusArgs } from "./session-tabs.ts";
import { createHash, randomBytes } from "crypto";
import { writeFileSync, mkdirSync, fstatSync, statSync, appendFileSync, existsSync, realpathSync, accessSync, copyFileSync, unlinkSync, readFileSync, readdirSync, renameSync, readlinkSync, rmdirSync, rmSync, constants as fsConstants } from "fs";
import { hostname, homedir, networkInterfaces } from "os";
import { isIP, isIPv4 } from "net";
import { join, basename, dirname, resolve, isAbsolute, sep } from "path";
import { pathToFileURL } from "url";
import { createRequire } from "node:module";
import { spawn as cpSpawn } from "child_process";
import { readFile, writeFile, rename, chmod, mkdir, stat } from "node:fs/promises";
import { installEnv, isDeprecatedPm2Fallback, launchdArguments, launchdJob, listsProcess, oxmgrInstallCommand, ownOptions, pickDaemonManager, PM2_DEPRECATION, startsAgain, windowsSessionProbeScript, windowsSessionWarning, windowsInteractiveServeCommand, type WindowsDesktopSession, type DaemonManager } from "./daemon-manager.ts";
import { DEFAULT_SIGNAL, INVITE_PATH, WEBRTC, createShare, normalizeSignal, findDevice, findShare, inviteLink, inviteProblem, parseDuration, REUSABLE_DEFAULT_TTL, REUSABLE_MAX_DEVICES, readShares, rotateInvite, computerRemoved, updateShares, type Share } from "./shares.ts";
import { bearerOf, looksLikeToken, parseToken, redactSecrets, roomOf } from "./secret.ts";
import { WebrtcClient, loadRTC, runBridge, spawnBridge } from "./webrtc.ts";
import { POLICIES } from "./computer-load.ts";
import { Ways, accountsToAccept, addComputer, ago, changeChoice, changeComputer, checkPolicy, checkSpeed, describeChange, freeName, howBusy, isBalancing, findComputer, hasComputers, isLoopbackHost, isTailnet, meansHere, readComputers, removeComputer, shortText, wayProblem, type Account, type Computer, type On, type Route } from "./computers.ts";
import type { AuditMeta } from "./audit.ts";
import { startSignalRelay } from "./signal-relay.ts";
import { readAdmin, updateAdmin, createGrant, grantLinks, addAdminTransport, adminHttpProblem, findGrant, grantStatus, adminBaseOf, ADMIN_EXPIRES, ADMIN_INVITE_TTL, type AdminTransport } from "./admin.ts";
import { formatAdminBase } from "./admin-client.ts";
import { afterGuide, askInTerminal, buildOpenPageHtml, canReloadItself, chromePageArguments, EXTENSION_ID, extensionProgress, extensionRecords, guideNeed, hasWindow, isBehind, isEnabled, isRefused, isSameFolder, langOf, needsModeAgain, openAtScreen, openMacView, openWindowsView, pathState, renewWorker, runningVersion, setupLog, showTheWay, STATUS_PAGE, tokenWait, type ExtensionRecord, type OpenPage, type Person } from "./onboard.ts";
import { APP_NAMES, fetchApp, fetchedApp, whyNotFetched, type AppName } from "./desktop-apps.ts";
import { createHandover, type Handover, type HandoverOptions } from "./token-handover.ts";
import { migrateWindowsLaunchers, markEnv, packageRoot, upgrade, versionAt } from "./updates.mjs";

export const ENV_KEY = "RECHROME_URL";
export const DEFAULT_PORT = 13775;
// Home dir: HOME on POSIX, USERPROFILE on Windows (handled by os.homedir()).
export const HOME = homedir();

export async function inspectWindowsSession(pid = process.pid): Promise<WindowsDesktopSession | undefined> {
  if (process.platform !== "win32") return;
  const result = Bun.spawn([join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command", windowsSessionProbeScript(pid)], {
    stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 15000,
  });
  const output = await new Response(result.stdout).text();
  if (await result.exited !== 0) throw new Error("Cannot inspect Windows desktop sessions (CIM/WTS access failed)");
  return JSON.parse(output);
}

export function interactiveServeHint(info: WindowsDesktopSession): string {
  return "Stop only the existing rechrome app first (pm2 stop rechrome, or oxmgr stop rechrome, as applicable; leave the manager and Chrome running). Then run this in PowerShell as the same Windows user. If serve can't start, the task tries again each minute, up to three times: wait a minute and check rech status before you run it again.\n" + windowsInteractiveServeCommand({
    bun: Bun.which("bun") ?? process.execPath, script: import.meta.filename,
    nodeDirectory: dirname(Bun.which("node") ?? process.execPath), home: HOME, userSid: info.userSid,
  });
}

// All rechrome state (registry, listeners, extension, logs, daemon output) lives in
// ~/.rechrome, never next to the code: a bunx/npx install dir is a disposable cache.
export const RECH_DIR = join(HOME, ".rechrome");
export const LOG_DIR = join(RECH_DIR, "logs");
// Before the rename, logs and daemon output lived in <install dir>/.rech.
export const LEGACY_RECH_DIR = join(import.meta.dir, ".rech");
const TOKENS_FILE = join(RECH_DIR, "profiles.yaml");

/**
 * There while the daemon restarts itself (serve.ts restartWhenQuiet): commands then wait for it instead of failing. In
 * it, the daemon tells the next one what it knows.
 */
const RESTART_NOTE = join(RECH_DIR, "restarting");
/** Longer than a start takes on a busy computer. After that, somebody has to look at the daemon. */
const RESTART_MS = 45_000;
export const noteRestart = (known: object): void => writeFileSync(RESTART_NOTE, JSON.stringify(known), { mode: 0o600 });
export function restartNote(): unknown {
  // An old one is of a daemon that never came back, and others may have run since.
  try { if (Date.now() - statSync(RESTART_NOTE).mtimeMs < 10 * 60_000) return JSON.parse(readFileSync(RESTART_NOTE, "utf8")); } catch { /* there is none */ }
}
export function endRestart(): void {
  try { unlinkSync(RESTART_NOTE); } catch { /* there is none */ }
}
/** Before a request to a daemon at `host`: waits while this machine's daemon restarts. Returns whether it did. */
export async function waitForRestart(host: string): Promise<boolean> {
  if (!isLoopback(host.replace(/^\[|\]$/g, "")) && host !== "localhost") return false;
  const isOn = () => { try { return Date.now() - statSync(RESTART_NOTE).mtimeMs < RESTART_MS; } catch { return false; } };
  let waited = 0;
  for (; isOn(); waited++) {
    if (waited === 30) console.error("[rech] waiting for this machine's daemon, which is restarting");
    await Bun.sleep(100);
  }
  return waited > 0;
}

/** Whether nothing has run, as the daemon was in its last moment (it says so) or gone (the helper then answers with a 502:
 *  `notSent`, or from an older helper only the cause). */
export async function wasRefused(answer: Response | (Error & { code?: string })): Promise<boolean> {
  if (!(answer instanceof Response)) return ["ConnectionRefused", "ECONNREFUSED"].includes(answer.code ?? ""); // before and since Bun 1.4
  if (answer.status === 502) {
    const text = await answer.clone().text();
    return text.includes("ECONNREFUSED") || (() => { try { return JSON.parse(text)?.notSent === true; } catch { return false; } })();
  }
  return answer.status === 503 && (await answer.clone().json().catch(() => undefined))?.restarting === true;
}

/** rs/src/client.rs says the same. */
const MAY_HAVE_RUN = "[rech] No answer came. The command may have run, so it was not sent again.";

type TokenEntry = { extensionId: string; token: string; profileDir: string; userDataDir?: string; loadExtension?: string };

function validateTokenRegistry(value: unknown): Record<string, TokenEntry> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid profile registry: expected a mapping");
  for (const entry of Object.values(value)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        !["extensionId", "token", "profileDir"].every(k => typeof entry[k] === "string" && entry[k].length > 0) ||
        !["userDataDir", "loadExtension"].every(k => entry[k] === undefined || typeof entry[k] === "string"))
      throw new Error("Invalid profile registry entry");
  }
  return value as Record<string, TokenEntry>;
}

export async function writeTokenRegistry(registry: Record<string, TokenEntry>, directory = RECH_DIR): Promise<void> {
  validateTokenRegistry(registry);
  await mkdir(directory, { recursive: true });
  const path = join(directory, "profiles.yaml");
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, Bun.YAML.stringify(registry, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
}

export async function readTokenRegistry(directory = RECH_DIR): Promise<Record<string, TokenEntry>> {
  const path = join(directory, "profiles.yaml");
  let raw: string;
  try { raw = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const legacyPath = join(directory, "profiles.json");
    let legacy: string;
    try { legacy = await readFile(legacyPath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    const registry = validateTokenRegistry(JSON.parse(legacy));
    await writeTokenRegistry(registry, directory);
    // Retain the original as a private migration backup; YAML is authoritative.
    await chmod(legacyPath, 0o600);
    return registry;
  }
  return validateTokenRegistry(Bun.YAML.parse(raw));
}

async function saveTokenEntry(profileEmail: string, entry: TokenEntry): Promise<void> {
  mkdirSync(RECH_DIR, { recursive: true });
  const registry = await readTokenRegistry();
  registry[profileEmail] = entry;
  await writeTokenRegistry(registry);
}

/** Whether a profile is registered with this folder. Its account may since be signed in to in another one. */
const isRegisteredAt = (entry: TokenEntry | undefined, profileDir: string, userDataDir: string | null): entry is TokenEntry =>
  entry?.profileDir === profileDir && (!entry.userDataDir || !userDataDir || isSameFolder(entry.userDataDir, userDataDir));

/** The folder that a profile is registered with, and another one, as to be shown: with the whole path where they are of two Chromes. */
function bothFolders(entry: TokenEntry, profileDir: string, userDataDir: string | null): [from: string, to: string] {
  const isElsewhere = !!entry.userDataDir && !!userDataDir && !isSameFolder(entry.userDataDir, userDataDir);
  return isElsewhere ? [join(entry.userDataDir!, entry.profileDir), join(userDataDir!, profileDir)] : [entry.profileDir, profileDir];
}

/** Says that setup takes a registered profile to another folder. `when`: from when on. */
export function movingNote(name: string, entry: TokenEntry, profileDir: string, userDataDir: string | null, when: string): string {
  const [from, to] = bothFolders(entry, profileDir, userDataDir);
  return `${name} is registered with the folder "${from}". It moves to "${to}"${when}.`;
}

const envFile = join(import.meta.dir, ".env.local");
/** Machine-wide RECHROME_URL from `rech connect --global`: read from every folder, after the project's own files. */
export const GLOBAL_ENV_FILE = join(RECH_DIR, ".env.local");
const globalEnvFile = join(HOME || "~", ".env.local");

// Capture inherited values once so explicit environment overrides survive reloads,
// while values loaded from files can still change when those files are edited.
/**
 * A KEY=value line for an env file. A value with "#" (every connection URL's #key=…) or
 * whitespace is double-quoted: Bun's own .env loader treats an unquoted "#" as a comment and
 * would drop the key. rech's loader strips the quotes again.
 */
export function envAssignment(key: string, value: string): string {
  return /[#\s]/.test(value) ? `${key}="${value}"` : `${key}=${value}`;
}

/** Parse KEY=value lines the way Bun's .env loader does (unquoted values end at "#"). */
function parseBunEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const raw = m[2].trim();
    const quoted = raw.match(/^(["'`])(.*)\1/);
    out[m[1]] = quoted ? quoted[2] : raw.replace(/\s*#.*$/, "").trim();
  }
  return out;
}

/**
 * Keys Bun itself loaded from the current folder's .env files before rech started. They look
 * like shell exports, but are file values: counting them as inherited would let a folder's
 * .env.local beat its .rechrome/.env.local, and a keyless (cut at "#") URL beat a good one.
 */
export function bunAutoloadedKeys(env: Record<string, string | undefined>, files: string[]): Set<string> {
  const keys = new Set<string>();
  for (const text of files)
    for (const [key, value] of Object.entries(parseBunEnvFile(text))) if (env[key] === value) keys.add(key);
  return keys;
}

const bunLoaded = bunAutoloadedKeys(process.env,
  [".env", `.env.${process.env.NODE_ENV || "development"}`, ".env.local", `.env.${process.env.NODE_ENV || "development"}.local`]
    .map(name => { try { return readFileSync(join(process.cwd(), name), "utf8"); } catch { return ""; } }));
const inheritedEnvKeys = new Set(Object.keys(process.env).filter(key => !bunLoaded.has(key)));

// What a process manager is started with: this process's environment as Bun.spawn hands it on by
// itself, without the files loaded below (docs/oxmgr-env-leak.md: the manager keeps what it gets,
// and gives it to everything it runs), but with UPDATES_ENV, which Bun.spawn leaves out.
const managerEnv: Record<string, string | undefined> = ownOptions(markEnv());

// What turns updates off. A file never undoes one that is set, not even where the folder's .env gives
// it too, which makes it look like a file's (bunAutoloadedKeys).
const UPDATES_OFF = /^(CI|NODE_ENV|SUDO_USER|(RECHROME_)?NO_UPDATE_NOTIFIER)$/;

/** Where RECHROME_URL came from: "environment", an env file's path, or undefined when unset. */
export let rechromeUrlSource: string | undefined;

// Walk CWD→root loading env files nearest-first; inherited environment wins over files.
// At each level .rechrome/.env.local is checked before .env.local (rechrome-specific overrides general).
// The machine-wide file comes last, so it also applies outside $HOME (e.g. an agent's /tmp scratch dir).
export async function loadNearestEnv(extraFallbacks: string[] = [GLOBAL_ENV_FILE]) {
  const seen = new Set<string>(inheritedEnvKeys);
  rechromeUrlSource = seen.has(ENV_KEY) ? "environment" : undefined;
  const applyFile = async (path: string) => {
    const raw = await file(path).text().catch(() => "");
    for (const line of raw.split("\n")) {
      const m = line.match(/^\s*([^#=\s][^#=]*?)\s*=\s*(.*?)\s*$/);
      if (!m || m[1].startsWith("#")) continue;
      if (seen.has(m[1]) || (UPDATES_OFF.test(m[1]) && process.env[m[1]])) continue;
      seen.add(m[1]);
      if (m[1] === ENV_KEY) rechromeUrlSource = path;
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  };

  let dir = process.cwd();
  const dirs: string[] = [];
  while (true) {
    dirs.push(dir);
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  for (const d of dirs) {
    await applyFile(join(d, ".rechrome", ".env.local"));
    await applyFile(join(d, ".env.local"));
  }
  for (const f of extraFallbacks) await applyFile(f);
  // Says in UPDATES_ENV which update settings are a file's, for the processes started from here.
  markEnv();
}

async function loadEnv() {
  await loadNearestEnv();
}
await loadEnv();

import { watch } from "node:fs";
const envWatcher = existsSync(envFile)
  ? watch(envFile, async () => { log(".env.local changed, reloading"); await loadEnv(); })
  : null;


export const PASSTHROUGH_ENV_KEYS = [
  "PLAYWRIGHT_MCP_EXTENSION_ID",
  "PLAYWRIGHT_MCP_EXTENSION_TOKEN",
  "PLAYWRIGHT_MCP_PROFILE_DIRECTORY",
  "PLAYWRIGHT_MCP_USER_DATA_DIR",
  // Managed (provisioned) profiles aren't persistently installed in Secure Preferences,
  // so the relay must re-load the unpacked extension on every launch via --load-extension.
  "PLAYWRIGHT_MCP_LOAD_EXTENSION",
  "PWMCP_TEST_CONNECTION_TIMEOUT",
] as const;

function isReadable(p?: string): boolean {
  if (!p) return false;
  try { accessSync(p, fsConstants.R_OK); return true; } catch { return false; }
}

// Open a file/URL in the OS default app/browser. `open` is macOS-only — Windows needs
// `cmd /c start`, Linux needs `xdg-open`.
function openInDefaultApp(target: string): void {
  const cmd = process.platform === "darwin" ? ["open", target]
    : process.platform === "win32" ? ["cmd", "/c", "start", "", target]
    : ["xdg-open", target];
  try { Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", windowsHide: true }); } catch {}
}

// Best-effort path to the Chrome executable for the current platform (used to open a
// specific profile at a chrome-extension:// URL). Returns null if not found.
function findChromeBinary(): string | null {
  const candidates = process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    : process.platform === "win32"
      ? [
          join(process.env.PROGRAMFILES || "C:\\Program Files", "Google/Chrome/Application/chrome.exe"),
          join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
          join(process.env.LOCALAPPDATA || join(HOME, "AppData/Local"), "Google/Chrome/Application/chrome.exe"),
        ]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
  for (const p of candidates) {
    if (p.includes("/") || p.includes("\\")) { if (existsSync(p)) return p; }
    else { const w = Bun.which(p); if (w) return w; }
  }
  return null;
}

// Open a target (URL or local file) in a specific Chrome profile. This opens a new tab in
// the user's running Chrome for that profile (or launches Chrome if it's not running) — it
// does NOT restart Chrome or touch the live session. Note: `--profile-directory` only opens
// a tab; flags like `--load-extension` are ignored when Chrome is already running for that
// user-data-dir. Returns true if Chrome was spawned, false if it fell back to the OS default.
function openInChromeProfile(profileDir: string, target: string): boolean {
  const chromeBin = findChromeBinary();
  if (!chromeBin) { openInDefaultApp(target); return false; }
  try {
    Bun.spawn(
      [chromeBin, `--profile-directory=${profileDir}`, target],
      { stdout: "ignore", stderr: "ignore", detached: true, windowsHide: true },
    );
    return true;
  } catch {
    openInDefaultApp(target);
    return false;
  }
}

/**
 * Opens an extension page in a registered profile, where the CLI would open its connect page. Like
 * openInChromeProfile it only adds a tab. There is no fallback: another profile has another list.
 */
export function openExtensionPage(entry: { profileDir: string; userDataDir?: string; loadExtension?: string }, page: string): void {
  const bin = process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH || (entry.loadExtension ? findChromiumForTesting() : findChromeBinary());
  if (!bin) throw new Error("Chrome was not found on this computer");
  Bun.spawn([bin,
    ...(entry.userDataDir ? [`--user-data-dir=${entry.userDataDir}`] : []),
    `--profile-directory=${entry.profileDir}`,
    ...(entry.loadExtension ? [`--load-extension=${entry.loadExtension}`, "--disable-features=DisableLoadExtensionCommandLineSwitch"] : []),
    page,
  ], { stdout: "ignore", stderr: "ignore", detached: true, windowsHide: true });
}

/**
 * Finds the setup guide tab (argv 1) and opens chrome://extensions next to it in the same window,
 * so in the same profile. Other rech sessions open and close tabs all the time, so a scan by
 * position could fail with "Can't get tab 6 of item 2 of every window. Invalid index." and give
 * up. A failed scan now just polls again, and the found window and tab are then addressed by
 * their ids, which stay valid when tabs around them change.
 */
export const OPEN_EXTENSIONS_SCRIPT = `on run argv
  set guide to item 1 of argv
  repeat 30 times
    set winId to missing value
    try
      tell application "Google Chrome"
        repeat with w in windows
          repeat with t in tabs of w
            if URL of t is guide then
              set winId to id of w
              set tabId to id of t
              exit repeat
            end if
          end repeat
          if winId is not missing value then exit repeat
        end repeat
      end tell
    end try
    if winId is not missing value then
      tell application "Google Chrome"
        set w to window id winId
        make new tab at end of tabs of w with properties {URL:"chrome://extensions/"}
        make new tab at end of tabs of w with properties {URL:guide}
        try
          close (tab id tabId of w)
        end try
        set active tab index of w to count of tabs of w
        set index of w to 1
      end tell
      return "opened"
    end if
    delay 0.1
  end repeat
  return "guide not found"
end run`;

export async function openSetupGuide(profileDir: string, setupHtmlPath: string): Promise<boolean> {
  // A unique URL identifies the window opened in the requested profile, even if
  // other profiles have an older copy of the setup guide open.
  const guideUrl = /^https?:\/\//.test(setupHtmlPath) ? new URL(setupHtmlPath) : pathToFileURL(setupHtmlPath);
  guideUrl.hash = `setup-${randomBytes(6).toString("hex")}`;
  if (!openInChromeProfile(profileDir, guideUrl.toString())) return false;
  // Chrome on Windows drops chrome:// addresses from its command line and shows an empty tab. The guide says what to do.
  if (process.platform === "win32") return false;
  if (process.platform !== "darwin") {
    openInChromeProfile(profileDir, "chrome://extensions/");
    return openInChromeProfile(profileDir, guideUrl.toString());
  }
  // Chrome may discard chrome:// URLs passed on its command line. AppleScript
  // can create an internal-page tab in the specific window containing our guide.
  try {
    const proc = Bun.spawn(["osascript", "-e", OPEN_EXTENSIONS_SCRIPT, guideUrl.toString()], { stdout: "pipe", stderr: "pipe" });
    const [output, error, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    const opened = code === 0 && output.trim() === "opened";
    if (!opened) console.error(`[rech] Could not open Chrome Extensions: ${error.trim() || output.trim() || `osascript exited ${code}`}`);
    return opened;
  } catch (error) {
    console.error(`[rech] Could not open Chrome Extensions: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function log(msg: string) {
  mkdirSync(LOG_DIR, { recursive: true });
  const ts = new Date().toISOString();
  const line = `[${ts}] ${msg}\n`;
  console.error(line.trimEnd());
  const logFile = join(LOG_DIR, `${ts.slice(0, 10)}.log`);
  appendFileSync(logFile, line);
}

/**
 * Move logs and daemon output from the legacy <install dir>/.rech into RECH_DIR, entry by
 * entry. An entry already present in RECH_DIR is kept and the legacy copy left in place,
 * so nothing is overwritten. Best effort: a cross-device rename just leaves the old copy.
 */
export function migrateLegacyDataDir(legacy = LEGACY_RECH_DIR, target = RECH_DIR): string[] {
  const moved: string[] = [];
  if (!existsSync(legacy)) return moved;
  mkdirSync(target, { recursive: true });
  if (realpathSync(legacy) === realpathSync(target)) return moved;
  for (const sub of ["logs", "output"]) {
    const from = join(legacy, sub);
    if (!existsSync(from)) continue;
    mkdirSync(join(target, sub), { recursive: true });
    for (const entry of readdirSync(from)) {
      const to = join(target, sub, entry);
      if (existsSync(to)) continue;
      try { renameSync(join(from, entry), to); moved.push(`${sub}/${entry}`); } catch { /* keep the legacy copy */ }
    }
  }
  // Remove only directories left empty (the unused tls/ included); rmdir refuses non-empty ones.
  for (const dir of ["logs", "output", "tls", ""]) { try { rmdirSync(join(legacy, dir)); } catch { /* not empty */ } }
  return moved;
}

export function parseUrl(raw: string) {
  const u = new URL(raw);
  const fragment = new URLSearchParams(u.hash.slice(1).replace(/^\?/, ""));
  const param = (name: string) => fragment.get(name) ?? u.searchParams.get(name) ?? undefined;
  const scheme = u.protocol.replace(":", "");
  const protocol = scheme === "https" ? "https" : "http";
  const defaultPort = scheme === "https" ? 443 : scheme === "http" ? 80 : DEFAULT_PORT;
  // A rech1_ share link authenticates with the bearer derived from its token (secret.ts).
  const shareToken = u.hash.slice(1).split("&")[0];
  const shareBearer = looksLikeToken(shareToken) ? (() => { try { return bearerOf(shareToken); } catch { return undefined; } })() : undefined;
  return {
    key: shareBearer ?? fragment.get("key") ?? u.username,
    prefix: normalizePrefix(u.pathname),
    host: u.hostname,
    port: parseInt(u.port) || defaultPort,
    protocol,
    extensionId: param("extension_id"),
    extensionToken: param("token"),
    profileDirectory: param("profile"),
    userDataDir: param("user_data_dir"),
    loadExtension: param("load_extension"),
  };
}

// URLs for registered profiles need only the endpoint, profile selector and daemon
// key. Bridge credentials and local browser paths stay in the server registry.
export function registeredProfileUrl(raw: string): string {
  const parsed = parseUrl(raw);
  const url = new URL(serviceUrl(raw));
  if (parsed.profileDirectory) url.searchParams.set("profile", parsed.profileDirectory);
  url.hash = new URLSearchParams({ key: parsed.key }).toString();
  return url.toString();
}

// Setup edits parameters while probing before registration. Fold fragments into
// the legacy fields first so an old fragment cannot override the new selection.
function editableConnectionUrl(raw: string): URL {
  const url = new URL(raw);
  const parsed = parseUrl(raw);
  url.username = parsed.key;
  for (const [name, value] of Object.entries({ extension_id: parsed.extensionId, token: parsed.extensionToken, profile: parsed.profileDirectory, user_data_dir: parsed.userDataDir, load_extension: parsed.loadExtension })) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  url.hash = "";
  return url;
}

export type ListenChoice = { kind: "local" | "lan" | "tailscale" | "other"; address: string; label: string };

export function buildListenChoices(interfaces: ReturnType<typeof networkInterfaces>, tailscaleIPs: string[] = []): ListenChoice[] {
  const choices: ListenChoice[] = [{ kind: "local", address: "127.0.0.1", label: "Local — this computer only" }];
  const seen = new Set(["127.0.0.1"]);
  for (const [name, entries] of Object.entries(interfaces).sort(([a], [b]) => a.localeCompare(b))) {
    for (const entry of entries ?? []) {
      const address = entry.address;
      if (entry.internal || !isIPv4(address) || address.startsWith("169.254.") || seen.has(address)) continue;
      seen.add(address);
      const tunnel = /^(utun|tun|tap|wg|zt|tailscale)|wireguard|zerotier|vpn/i.test(name);
      if (tailscaleIPs.includes(address) || /^tailscale/i.test(name)) {
        choices.push({ kind: "tailscale", address, label: `Tailscale — ${name}` });
      } else if (tunnel) {
        const provider = /^wg|wireguard/i.test(name) ? "WireGuard" : /^zt|zerotier/i.test(name) ? "ZeroTier" : "VPN / tunnel";
        choices.push({ kind: "other", address, label: `${provider} — ${name}` });
      } else {
        const local = /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(address);
        const virtual = /^(docker|veth|virbr|br-|bridge|vmnet|vbox)/i.test(name);
        choices.push({ kind: local && !virtual ? "lan" : "other", address, label: `${virtual ? "Virtual network" : local ? "LAN" : "Network interface"} — ${name}` });
      }
    }
  }
  const rank = { local: 0, lan: 1, tailscale: 2, other: 3 };
  return choices.sort((a, b) => rank[a.kind] - rank[b.kind]);
}

// The Mac app's binary only acts as the CLI when it is told to (or has a terminal): from a
// daemon it tries to start the GUI and fails. Harmless for the standalone CLI.
const TAILSCALE_ENV = { ...process.env, TAILSCALE_BE_CLI: "1" };
const tailscaleBinary = () => Bun.which("tailscale") || (existsSync("/Applications/Tailscale.app/Contents/MacOS/Tailscale") ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale" : null);

/** Run the Tailscale CLI read-only: its output, or why it gave none (missing, failed, slow). */
async function runTailscaleDetailed(args: string[]): Promise<{ output: string } | { error: string; missing?: true }> {
  const binary = tailscaleBinary();
  if (!binary) return { error: "not installed", missing: true };
  try {
    const proc = Bun.spawn([binary, ...args], { env: TAILSCALE_ENV, stdout: "pipe", stderr: "pipe", windowsHide: true });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; proc.kill(); }, 2000);
    try {
      const [output, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      if (await proc.exited === 0) return { output };
      const reason = timedOut ? "no answer within 2s" : (stderr.trim() || output.trim()).split("\n")[0] || `exit ${proc.exitCode}`;
      return { error: `\`tailscale ${args.join(" ")}\`: ${reason}` };
    } finally { clearTimeout(timeout); }
  } catch (error) { return { error: String(error) }; }
}

/** Run the Tailscale CLI read-only; null when it is missing, disconnected, or slow. */
async function runTailscale(args: string[]): Promise<string | null> {
  const result = await runTailscaleDetailed(args);
  return "output" in result ? result.output : null;
}

export async function detectListenChoices(): Promise<ListenChoice[]> {
  const output = await runTailscale(["ip", "-4"]);
  const ips = output ? output.trim().split(/\s+/).filter(isIPv4) : [];
  return buildListenChoices(networkInterfaces(), ips);
}

/**
 * `funnel`: Funnel (public internet) is on for the host that serves — or would serve — this
 * node's routes, so a route there is not tailnet-only. `mounts`: every Serve path in use.
 */
export type TailscaleServe = { dnsName: string | null; routeUrl: string | null; funnel: boolean; mounts: string[] };

export function serveMountsAndFunnel(serveStatus: unknown, host: string | null): { mounts: string[]; funnel: boolean } {
  const status = serveStatus as { Web?: Record<string, { Handlers?: Record<string, unknown> }>; AllowFunnel?: Record<string, boolean> } | null;
  const mounts = Object.values(status?.Web ?? {}).flatMap(config => Object.keys(config.Handlers ?? {}).map(path => path.replace(/\/+$/, "") || "/"));
  const funnel = Object.entries(status?.AllowFunnel ?? {}).some(([hostPort, on]) => on && (!host || hostPort.split(/:(?=\d+$)/)[0] === host));
  return { mounts: [...new Set(mounts)], funnel };
}

/**
 * Find the HTTPS Serve route that forwards `prefix` to a loopback listener on `port`,
 * keeping the prefix (a route that strips it would 404 on the prefixed listener).
 * Prefers this node's own DNS name when several hostnames carry the same route.
 */
export function findTailscaleServeRoute(dnsName: string | null, serveStatus: unknown, port: number, prefix: string): string | null {
  const web = (serveStatus as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> } | null)?.Web ?? {};
  const mount = prefix.replace(/\/+$/, "");
  const matches: string[] = [];
  for (const [hostPort, config] of Object.entries(web)) {
    for (const [path, handler] of Object.entries(config.Handlers ?? {})) {
      if (path.replace(/\/+$/, "") !== mount || !handler.Proxy) continue;
      let target: URL;
      try { target = new URL(/^[a-z]+:\/\//i.test(handler.Proxy) ? handler.Proxy : `http://${handler.Proxy}`); } catch { continue; }
      if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || Number(target.port) !== port) continue;
      if (target.pathname.replace(/\/+$/, "") !== mount) continue;
      const [host, httpsPort] = hostPort.split(/:(?=\d+$)/);
      matches.push(`https://${host}${httpsPort && httpsPort !== "443" ? `:${httpsPort}` : ""}${prefix}`);
    }
  }
  return matches.find(url => dnsName && new URL(url).hostname === dnsName) ?? matches[0] ?? null;
}

export async function detectTailscaleServe(port: number, prefix: string): Promise<TailscaleServe> {
  const [status, serve] = await Promise.all([runTailscale(["status", "--json"]), runTailscale(["serve", "status", "--json"])]);
  let dnsName: string | null = null;
  let serveStatus: unknown = null;
  try { dnsName = (JSON.parse(status ?? "null")?.Self?.DNSName as string | undefined)?.replace(/\.$/, "") || null; } catch { /* not connected */ }
  try { serveStatus = JSON.parse(serve ?? "null"); } catch { /* no Serve config */ }
  const routeUrl = findTailscaleServeRoute(dnsName, serveStatus, port, prefix);
  return { dnsName, routeUrl, ...serveMountsAndFunnel(serveStatus, routeUrl ? new URL(routeUrl).hostname : dnsName) };
}

type ServeHandler = { hostPort: string; mount: string; target: URL };

/** Every Serve route that proxies to a loopback HTTP port. */
function loopbackServeHandlers(serveStatus: unknown): ServeHandler[] {
  const web = (serveStatus as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> } | null)?.Web ?? {};
  const handlers: ServeHandler[] = [];
  for (const [hostPort, config] of Object.entries(web)) {
    for (const [path, handler] of Object.entries(config.Handlers ?? {})) {
      if (!handler.Proxy) continue;
      let target: URL;
      try { target = new URL(/^[a-z]+:\/\//i.test(handler.Proxy) ? handler.Proxy : `http://${handler.Proxy}`); } catch { continue; }
      if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || !target.port) continue;
      handlers.push({ hostPort, mount: path.replace(/\/+$/, "") || "/", target });
    }
  }
  return handlers;
}

export type ServeRepair = { hostPort: string; mount: string; from: number; to: number; proxy: string };
export type ServeStale = { hostPort: string; mount: string; port: number };

/**
 * Health check for Tailscale Serve against listeners.json. `repair`: a route on a listener's own
 * mount that proxies to another port (the listener moved), re-pointed at the listener's port.
 * `stale`: a route next to a listener's mount (same first path segment, e.g. /rechrome beside
 * /rechrome/taku) whose port no listener uses — a removed listener's leftover, which answers 502.
 * Root ("/") mounts are never touched: they could be anything.
 */
export function planTailscaleServeRepairs(serveStatus: unknown, listeners: { port: number; prefix?: string }[]): { repair: ServeRepair[]; stale: ServeStale[] } {
  const ports = new Set(listeners.map(l => l.port));
  const mounts = new Map<string, number>();
  for (const l of listeners) {
    const mount = normalizePrefix(l.prefix).replace(/\/+$/, "");
    if (mount) mounts.set(mount, l.port);
  }
  const roots = new Set([...mounts.keys()].map(m => m.split("/")[1]));
  const repair: ServeRepair[] = [], stale: ServeStale[] = [];
  for (const { hostPort, mount, target } of loopbackServeHandlers(serveStatus)) {
    const port = Number(target.port), want = mounts.get(mount);
    if (want !== undefined) {
      if (port !== want) {
        const proxy = new URL(target); proxy.port = String(want);
        repair.push({ hostPort, mount, from: port, to: want, proxy: proxy.href.replace(/\/$/, mount === "/" ? "/" : "") });
      }
    } else if (mount !== "/" && roots.has(mount.split("/")[1]) && !ports.has(port)) {
      stale.push({ hostPort, mount, port });
    }
  }
  return { repair, stale };
}

/** Drop the Serve routes that proxy to a removed listener, so they don't linger answering 502. */
async function removeTailscaleServeRoutes(listener: { port: number; prefix?: string }): Promise<void> {
  const binary = tailscaleBinary(), raw = binary && await runTailscale(["serve", "status", "--json"]);
  if (!binary || !raw) return;
  let serveStatus: unknown;
  try { serveStatus = JSON.parse(raw); } catch { return; }
  const mount = normalizePrefix(listener.prefix).replace(/\/+$/, "") || "/";
  for (const h of loopbackServeHandlers(serveStatus)) {
    if (Number(h.target.port) !== listener.port || h.mount !== mount) continue;
    const args = ["serve", `--https=${h.hostPort.split(/:(?=\d+$)/)[1] ?? "443"}`, `--set-path=${h.mount}`, "off"];
    const ok = await Bun.spawn([binary, ...args], { env: TAILSCALE_ENV, stdout: "ignore", stderr: "inherit", windowsHide: true }).exited === 0;
    console.log(ok ? `Removed its Tailscale Serve route ${h.hostPort}${h.mount}.` : `Remove its Tailscale Serve route yourself: tailscale ${args.join(" ")}`);
  }
}

type HealthListener = Pick<Listener, "name" | "port" | "prefix" | "profiles">;

/**
 * Read-only Tailscale Serve health for the listeners: `absent` (no Tailscale here), `unresponsive`
 * (installed, but its CLI doesn't answer — e.g. not running, or the Mac app's GUI binary), or
 * `ok` with each shared listener's route plus the routes to re-point or remove.
 */
export type TailscaleHealth =
  | { state: "absent" }
  | { state: "unresponsive"; error: string }
  | { state: "ok"; routes: { listener: string; port: number; url: string | null }[]; repair: ServeRepair[]; stale: ServeStale[] };

export async function inspectTailscaleServe(listeners: HealthListener[]): Promise<TailscaleHealth> {
  const [serve, status] = await Promise.all([runTailscaleDetailed(["serve", "status", "--json"]), runTailscale(["status", "--json"])]);
  if (!("output" in serve)) return serve.missing ? { state: "absent" } : { state: "unresponsive", error: serve.error };
  let serveStatus: unknown, dnsName: string | null = null;
  try { serveStatus = JSON.parse(serve.output || "null"); } catch { return { state: "unresponsive", error: "`tailscale serve status --json` printed no JSON" }; }
  try { dnsName = (JSON.parse(status ?? "null")?.Self?.DNSName as string | undefined)?.replace(/\.$/, "") || null; } catch { /* not connected */ }
  const routes = listeners.filter(l => l.profiles !== "*")
    .map(l => ({ listener: l.name, port: l.port, url: findTailscaleServeRoute(dnsName, serveStatus, l.port, normalizePrefix(l.prefix)) }));
  return { state: "ok", routes, ...planTailscaleServeRepairs(serveStatus, listeners) };
}

const httpsPortOf = (hostPort: string) => hostPort.split(/:(?=\d+$)/)[1] ?? "443";

/** Problems in a health report, one line each with the command that fixes it; empty when healthy. */
export function tailscaleHealthProblems(health: TailscaleHealth): string[] {
  if (health.state === "absent") return [];
  if (health.state === "unresponsive") return [`Tailscale is installed but its CLI doesn't answer, so Serve routes go unchecked: ${health.error}`];
  return [
    ...health.repair.map(r => `${r.hostPort}${r.mount} proxies to 127.0.0.1:${r.from}, but the listener is on ${r.to} (clients get HTTP 502). Fix: tailscale serve --bg --https=${httpsPortOf(r.hostPort)} --set-path=${r.mount} ${r.proxy}`),
    ...health.stale.map(st => `${st.hostPort}${st.mount} proxies to 127.0.0.1:${st.port}, where no listener runs (clients get HTTP 502). Remove it: tailscale serve --https=${httpsPortOf(st.hostPort)} --set-path=${st.mount} off`),
  ];
}

/** The `tailscale:` block of `rech status` / `rech share ls`: each shared listener's route, then problems. */
export function formatTailscaleHealth(health: TailscaleHealth): string[] {
  if (health.state === "absent") return [];
  const lines = health.state === "ok"
    ? health.routes.map(r => r.url ? `✓ ${r.listener} → ${r.url} (127.0.0.1:${r.port})` : `- ${r.listener}: no Tailscale Serve route (fine if another proxy exposes it)`)
    : [];
  lines.push(...tailscaleHealthProblems(health).map(p => `⚠ ${p}`));
  return lines.map((line, i) => `${i ? " ".repeat(11) : "tailscale: "}${line}`);
}

/**
 * Daemon health check: keep Tailscale Serve routes pointed at the listeners' current ports.
 * Re-points a moved listener's route on this node; only reports stale routes (removing a
 * route is the user's call) and a Tailscale CLI that doesn't answer. Returns log lines, empty
 * when healthy or Tailscale is absent.
 */
export async function checkTailscaleServe(listeners: HealthListener[]): Promise<string[]> {
  const health = await inspectTailscaleServe(listeners);
  const binary = tailscaleBinary();
  if (health.state !== "ok" || !binary) return tailscaleHealthProblems(health).map(p => `tailscale serve: ${p}`);
  const lines: string[] = [];
  for (const r of health.repair) {
    const args = ["serve", "--bg", `--https=${httpsPortOf(r.hostPort)}`, `--set-path=${r.mount}`, r.proxy];
    const proc = Bun.spawn([binary, ...args], { env: TAILSCALE_ENV, stdout: "ignore", stderr: "pipe", windowsHide: true });
    const ok = await proc.exited === 0;
    lines.push(ok
      ? `tailscale serve: re-pointed ${r.hostPort}${r.mount} from 127.0.0.1:${r.from} to ${r.to}`
      : `tailscale serve: ${r.hostPort}${r.mount} points at 127.0.0.1:${r.from}, listener is on ${r.to}; re-pointing failed (${(await new Response(proc.stderr).text()).trim()}). Run: tailscale ${args.join(" ")}`);
  }
  lines.push(...tailscaleHealthProblems({ ...health, repair: [] }).map(p => `tailscale serve: ${p}`));
  return lines;
}

/** The same connection (key and profile) at another base URL, e.g. where a proxy exposes the listener. */
export function rebaseConnectionUrl(routeUrl: string, localUrl: string): string {
  const local = new URL(localUrl);
  const remote = new URL(routeUrl);
  remote.username = parseUrl(localUrl).key;
  remote.search = local.search;
  return registeredProfileUrl(remote.toString());
}

export function chooseListenAddress(choices: ListenChoice[], selector: string): string {
  const matches = choices.filter(choice => choice.address === selector || choice.kind === selector.toLowerCase());
  if (matches.length === 1) return matches[0].address;
  if (matches.length > 1) throw new Error(`Multiple ${selector} addresses detected. Use --listen with one of: ${matches.map(c => c.address).join(", ")}`);
  throw new Error(`Listen network "${selector}" was not detected. Choose local or a detected interface address.`);
}

export function listenUrl(rawUrl: string, address: string): string {
  const url = new URL(rawUrl);
  const connectAddress = address === "0.0.0.0" ? "127.0.0.1" : address === "::" ? "[::1]" : address;
  url.hostname = connectAddress.includes(":") && !connectAddress.startsWith("[") ? `[${connectAddress}]` : connectAddress;
  return url.toString();
}

export async function getOrCreateUrl(persist = true): Promise<string> {
  // Treat a URL without a bearer key as missing — it cannot authenticate
  try { if (process.env[ENV_KEY] && parseUrl(process.env[ENV_KEY]!).key) return process.env[ENV_KEY]!; } catch {}
  const key = randomBytes(12).toString("base64url"); // 16 chars
  const url = `http://${key}@127.0.0.1:${DEFAULT_PORT}`;
  if (persist) {
    const newLine = envAssignment(ENV_KEY, url);
    // Write to ~/.env.local so it's not shadowed by project .env.local
    const envRaw = await file(globalEnvFile).text().catch(() => "");
    const lines = envRaw.trimEnd().split("\n").filter(l => !l.startsWith(`${ENV_KEY}=`));
    const content = [...lines, newLine, ""].join("\n");
    await writeAtomic(globalEnvFile, content, 0o600); // holds the management key
  }
  process.env[ENV_KEY] = url;
  return url;
}

export function authCheck(req: Request, key: string): Response | null {
  const bearer = req.headers.get("authorization")?.replace("Bearer ", "");
  if (bearer !== key) return new Response("Unauthorized", { status: 401 });
  return null;
}

function realpathSafe(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

async function gitOutput(args: string[], cwd: string): Promise<string | null> {
  try {
    // windowsHide: don't flash a console window on Windows (git.exe is a console app)
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", windowsHide: true });
    const out = (await new Response(proc.stdout).text()).trim();
    await proc.exited;
    return out || null;
  } catch {
    return null;
  }
}

// Normalize a git remote URL to "host/owner/repo" — no scheme, no .git, no credentials.
export function normalizeRemote(remoteUrl: string): string {
  const sshMatch = remoteUrl.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
  const httpsMatch = remoteUrl.match(/^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?$/);
  if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;
  return remoteUrl.replace(/^[^/]*:\/\//, "").replace(/^[^@]*@/, "").replace(/\.git$/, "");
}

// Derive the session bucket KEY (what the server hashes) and a human LABEL (logs / tab group)
// from already-gathered git facts. KEY and LABEL are deliberately decoupled: the key is keyed
// on the *worktree root path* for predictability (a human can tell which browser they drive),
// while the label renders a pretty <remote>#<basename>@<branch> for display only.
//   - mode "worktree" (default): key = realpath(worktree root). Stable across `cd` within the
//     project, distinct per worktree (no same-branch collisions), survives `git checkout`
//     (no mutable-branch surprise), and has no branch so detached HEAD doesn't degrade it.
//   - mode "branch": legacy opt-in — key = <remote>/tree/<branch> (the old behavior).
//   - mode "cwd": key = realpath(cwd).
// Pass realpath'd `cwd` and `root`.
export function deriveIdentity(opts: {
  mode: string;
  cwd: string;
  host: string;
  root?: string | null;   // worktree root (already realpath'd), null when not in git
  remote?: string | null; // normalized host/owner/repo
  branch?: string | null; // branch name, or short SHA when detached
}): { key: string; label: string } {
  const { mode, cwd, host } = opts;
  const root = opts.root || null;
  const remote = opts.remote || null;
  const branch = opts.branch || null;

  let key: string;
  if (mode === "branch") {
    key = remote ? `https://${remote}${branch ? `/tree/${branch}` : ""}` : `${host}:${cwd}`;
  } else if (mode === "cwd") {
    key = `cwd:${cwd}`;
  } else {
    key = `worktree:${root || cwd}`;
  }

  let label: string;
  if (root) {
    label = `${remote ? `${remote}#` : ""}${basename(root)}${branch ? `@${branch}` : ""}`;
  } else if (remote) {
    label = `${remote}${branch ? `/tree/${branch}` : ""}`;
  } else {
    label = `${host}:${cwd}`;
  }
  return { key, label };
}

/**
 * A project's own rechrome folder: <root>/.rechrome, where root is the same one the session
 * key uses (the worktree root, submodules rolled up), or cwd in `cwd` mode / outside git.
 */
export function projectDataDir(opts: { mode: string; cwd: string; root?: string | null }): string {
  return join(opts.mode === "cwd" ? opts.cwd : opts.root || opts.cwd, ".rechrome");
}

async function getClientIdentity(): Promise<{ key: string; label: string; dataDir: string; profile?: string }> {
  const cwd = realpathSafe(process.cwd());
  const mode = (process.env.RECH_IDENTITY || "worktree").toLowerCase();
  let root: string | null = null;
  let remote: string | null = null;
  let branch: string | null = null;

  const top = await gitOutput(["rev-parse", "--show-toplevel"], cwd);
  if (top) {
    // Roll a submodule cwd up to the outermost superproject working tree, so submodule work
    // shares the parent worktree's browser session (monorepo-friendly). Bounded loop guards
    // against pathological nesting.
    let superCwd = top;
    for (let i = 0; i < 16; i++) {
      const sup = await gitOutput(["rev-parse", "--show-superproject-working-tree"], superCwd);
      if (!sup) break;
      superCwd = sup;
    }
    root = realpathSafe(superCwd);
    const [headBranch, remoteUrl] = await Promise.all([
      gitOutput(["rev-parse", "--abbrev-ref", "HEAD"], root),
      gitOutput(["remote", "get-url", "origin"], root),
    ]);
    branch = (!headBranch || headBranch === "HEAD")
      ? await gitOutput(["rev-parse", "--short", "HEAD"], root) // detached HEAD
      : headBranch;
    if (remoteUrl) remote = normalizeRemote(remoteUrl);
  }

  return { ...deriveIdentity({ mode, cwd, host: hostname(), root, remote, branch }), dataDir: projectDataDir({ mode, cwd, root }) };
}

// Profile precedence: an explicit `?profile=` in RECHROME_URL is authoritative; the
// PLAYWRIGHT_MCP_PROFILE_DIRECTORY shell env is the fallback. When both are set and differ,
// warn once — a silent mismatch here is how an OAuth/login flow can target the WRONG account.
let _profileMismatchWarned = false;
function resolveEffectiveProfile(urlProfile?: string): string | undefined {
  const envProfile = process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY;
  if (urlProfile && envProfile && urlProfile !== envProfile && !_profileMismatchWarned) {
    _profileMismatchWarned = true;
    console.error(
      `[rech] warning: profile mismatch — RECHROME_URL profile="${urlProfile}" wins over ` +
      `PLAYWRIGHT_MCP_PROFILE_DIRECTORY="${envProfile}". Unset the env var to silence this.`,
    );
  }
  return urlProfile || envProfile;
}

async function getClientEnv(urlExtras?: { extensionId?: string; extensionToken?: string; profileDirectory?: string; userDataDir?: string; loadExtension?: string }): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const key of PASSTHROUGH_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (urlExtras?.extensionId)
    env["PLAYWRIGHT_MCP_EXTENSION_ID"] = urlExtras.extensionId;
  if (urlExtras?.profileDirectory)
    env["PLAYWRIGHT_MCP_PROFILE_DIRECTORY"] = urlExtras.profileDirectory;
  if (urlExtras?.userDataDir)
    env["PLAYWRIGHT_MCP_USER_DATA_DIR"] = urlExtras.userDataDir;
  if (urlExtras?.loadExtension)
    env["PLAYWRIGHT_MCP_LOAD_EXTENSION"] = urlExtras.loadExtension;
  // Token: shell env wins (explicit override), registry is fallback, URL param is last resort
  const profileKey = urlExtras?.profileDirectory || process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY;
  if (profileKey) {
    const registry = await readTokenRegistry();
    const entry = registry[profileKey];
    if (entry) {
      if (!env["PLAYWRIGHT_MCP_EXTENSION_ID"]) env["PLAYWRIGHT_MCP_EXTENSION_ID"] = entry.extensionId;
      if (!env["PLAYWRIGHT_MCP_USER_DATA_DIR"] && entry.userDataDir) env["PLAYWRIGHT_MCP_USER_DATA_DIR"] = entry.userDataDir;
      if (!env["PLAYWRIGHT_MCP_LOAD_EXTENSION"] && entry.loadExtension) env["PLAYWRIGHT_MCP_LOAD_EXTENSION"] = entry.loadExtension;
      // The extension mints a fresh `auth-token` whenever its localStorage is cleared
      // (reinstall, "Load unpacked" from a new path, site-data wipe). A registry token
      // that predates that is silently rejected by connect.html ("Invalid token"), which
      // surfaces only as an extension connection timeout. Re-read the live value from the
      // profile and heal the registry instead of failing. Managed (provisioned) profiles are
      // seeded over CDP, but their localStorage can be re-minted the same way, and they use the
      // same <userDataDir>/<profileDir>/Local Storage layout — so they heal here too.
      if (entry.userDataDir) {
        const profileDir = entry.profileDir; // the folder name ("Profile 2"), not the email key
        const live = profileDir ? readExtensionTokenFromProfile(entry.userDataDir, profileDir, entry.extensionId) : null;
        if (live && live !== entry.token) {
          console.error(`[rech] extension token for "${profileKey}" changed — refreshing registry`);
          entry.token = live;
          await saveTokenEntry(profileKey, entry);
        }
      }
      if (!env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"]) {
        env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"] = entry.token;
      } else if (env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"] !== entry.token) {
        console.error(`[rech] warning: shell PLAYWRIGHT_MCP_EXTENSION_TOKEN differs from registry token for "${profileKey}" — using shell value. Run \`unset PLAYWRIGHT_MCP_EXTENSION_TOKEN\` to use the registry.`);
      }
    }
  }
  if (!env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"] && urlExtras?.extensionToken)
    env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"] = urlExtras.extensionToken;
  return env;
}

const CHROME_LOCAL_STATE_PATHS = () => {
  const home = HOME || "~";
  return [
    join(home, "Library/Application Support/Google/Chrome/Local State"),
    join(home, ".config/google-chrome/Local State"),
    join(home, "AppData/Local/Google/Chrome/User Data/Local State"),
  ];
};

type ChromeProfileInfo = { user_name?: string; name?: string };

/**
 * macOS privacy (TCC) blocks a process launched by launchd/oxmgr from Chrome's data folder unless
 * its binary has Full Disk Access; a Terminal or agent session inherits the grant. Turn that EPERM
 * into the fix. Undefined for any other error (or platform).
 */
export function chromeDataAccessHint(error: unknown, execPath = process.execPath, platform = process.platform): string | undefined {
  const code = (error as { code?: string } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (platform !== "darwin" || !(code === "EPERM" || code === "EACCES" || /EPERM|operation not permitted/i.test(message))) return undefined;
  return `macOS privacy settings (TCC) block ${execPath} from reading Chrome's profile folder. ` +
    `Grant it Full Disk Access: System Settings → Privacy & Security → Full Disk Access → +, press ⌘⇧G, paste ${execPath}, ` +
    `then restart only the rechrome daemon (oxmgr restart rechrome). ` +
    `Alternatively run rech serve from Terminal after stopping the managed daemon; do not restart Chrome (see docs/macos-daemon.md).`;
}

/**
 * Whether setup can read Chrome's folder. "blocked": it is there, and the system doesn't let us read it, as macOS without Full Disk
 * Access. By the error's code and never by exists(), which says false when the system refuses to look.
 */
export function chromeAccess(statePaths = CHROME_LOCAL_STATE_PATHS()): { state: "readable" | "missing" } | { state: "blocked"; userDataDir: string } {
  let blocked: string | undefined;
  for (const path of statePaths) {
    try { readFileSync(path); return { state: "readable" }; } catch (error) { if (isRefused(error)) blocked ??= dirname(path); }
  }
  return blocked ? { state: "blocked", userDataDir: blocked } : { state: "missing" };
}

/** A profile that setup knows without Chrome's list. `key`: its name in the registry, the one to show and to save. `others`: more names that it has there. */
export type KnownProfile = { dir: string; key?: string; others?: string[] };
/** The names that Chrome gives its folders. With any other, it would make a new profile. */
const CHROME_FOLDER = /^(Default|Profile \d+)$/;
const FIND_PATH = "Open chrome://version in that profile, and give setup the whole Profile Path that it shows";

/** The registered profiles of this Chrome first, then the folders that can be seen. That may be none. */
export function knownProfiles(userDataDir: string, registry: Record<string, TokenEntry>): KnownProfile[] {
  const profiles: KnownProfile[] = [], add = (profile: KnownProfile) => { if (!profiles.some(({ dir }) => dir === profile.dir)) profiles.push(profile); };
  const its = Object.fromEntries(Object.entries(registry).filter(([, { userDataDir: of, loadExtension }]) => !loadExtension && (!of || isSameFolder(of, userDataDir))));
  for (const key of canonicalProfileKeys(its)) {
    const dir = its[key]!.profileDir, others = Object.keys(its).filter(other => other !== key && other !== dir && its[other]!.profileDir === dir);
    if (pathState(join(userDataDir, dir)) !== "missing") add({ dir, key, ...(others.length ? { others } : {}) });
  }
  for (const dir of ["Default", ...Array.from({ length: 50 }, (_, i) => `Profile ${i + 1}`)]) if (pathState(join(userDataDir, dir)) === "there") add({ dir });
  return profiles;
}

/**
 * The profile that somebody names: a registered one, a folder, or the Profile Path from chrome://version. Where setup can't even see
 * whether a folder is there, only the whole path will do: nobody has that for a profile that doesn't exist.
 */
export function chooseKnownProfile(selector: string, userDataDir: string, profiles: KnownProfile[]): KnownProfile {
  const value = selector.trim().replace(/^(["'])(.*)\1$/, "$2").replace(/[\\/]+$/, ""), same = (name?: string) => name?.toLowerCase() === value.toLowerCase();
  const registered = profiles.find(({ key, others = [] }) => [key, ...others].some(same)) ?? profiles.find(({ dir }) => same(dir));
  if (registered) return registered;
  const at = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")), isPath = at > 0, dir = value.slice(at + 1);
  if (isPath && !isSameFolder(value.slice(0, at), userDataDir)) throw new Error(`That profile isn't in ${userDataDir}, the folder of the Chrome that setup uses.`);
  const known = isPath && profiles.find(profile => profile.dir === dir);
  if (known) return known;
  if (!CHROME_FOLDER.test(dir)) throw new Error(`"${value}" isn't registered here, and setup may not read Chrome's list of profiles. ${FIND_PATH}.`);
  const folder = pathState(join(userDataDir, dir));
  if (folder === "missing") throw new Error(`Chrome has no folder for this profile: ${dir}`);
  if (folder === "blocked" && !isPath) throw new Error(`Setup may not look whether Chrome has the folder "${dir}". ${FIND_PATH}.`);
  return { dir };
}

/** Why the last readChromeProfileCache() returned null (undefined when it succeeded). */
let profileCacheProblem: string | undefined;

export async function readChromeProfileCache(): Promise<Record<string, ChromeProfileInfo> | null> {
  profileCacheProblem = undefined;
  const problems: string[] = [];
  for (const statePath of CHROME_LOCAL_STATE_PATHS()) {
    const f = file(statePath);
    if (!(await f.exists())) continue;
    try {
      const data = JSON.parse(await f.text());
      if (data?.profile?.info_cache) return data.profile.info_cache;
      problems.push(`${statePath} has no profile list`);
    } catch (error) {
      const hint = chromeDataAccessHint(error);
      problems.push(`${statePath} is unreadable (${error instanceof Error ? error.message : String(error)})${hint ? `. ${hint}` : ""}`);
    }
  }
  profileCacheProblem = problems.join("; ") || "Chrome's Local State file was not found";
  return null;
}

/**
 * Say so (once per process) when profile emails/names are unavailable, so a bare folder name
 * like "Profile 1" is never mistaken for the whole story.
 */
let warnedProfileCache = false;
export function warnIfProfileNamesUnavailable(cache: Record<string, ChromeProfileInfo> | null): void {
  if (cache || warnedProfileCache) return;
  warnedProfileCache = true;
  console.error(`[rech] Chrome profile emails and names are unavailable (${profileCacheProblem ?? "Local State not read"}); profiles are shown by folder name only.`);
}

export function resolveChromeProfileSelector(
  profiles: Array<[string, ChromeProfileInfo]>,
  selector: string,
): [string, ChromeProfileInfo] | null {
  const value = selector.trim();
  validateChromeProfileSelector(value);

  const needle = value.toLowerCase();
  const selectors: Array<{ label: string; value: (dir: string, info: ChromeProfileInfo) => string }> = [
    { label: "email", value: (_dir, info) => info.user_name ?? "" },
    { label: "Chrome profile name", value: (_dir, info) => info.name ?? "" },
    { label: "profile folder name", value: (dir) => dir },
  ];
  for (const kind of selectors) {
    const matches = profiles.filter(([dir, info]) => kind.value(dir, info).trim().toLowerCase() === needle);
    if (matches.length > 1) {
      throw new Error(
        `--profile "${value}" matches multiple profiles by ${kind.label}. ` +
        `Use a unique email or profile folder name from \`rech profile\`.`,
      );
    }
    if (matches.length === 1) return matches[0];
  }
  return null;
}

export function validateChromeProfileSelector(selector: string): void {
  const value = selector.trim();
  if (!/^\d+$/.test(value)) return;
  throw new Error(
    `--profile no longer accepts menu numbers (received "${value}"). ` +
    `Use the profile email, Chrome profile name, or profile folder name from \`rech profile\`.`,
  );
}

export type ProfileCandidate = { id: string; label: string; fields: string[]; localPart?: string };

/** Several profiles match; an interactive caller can offer them as a choice. */
export class AmbiguousProfileError extends Error {
  constructor(message: string, readonly candidates: ProfileCandidate[]) { super(message); }
}

/** share can't pick a listener on its own; an interactive caller can ask. */
export class ShareListenerError extends Error {
  constructor(message: string, readonly kind: "several" | "none", readonly listeners: Listener[]) { super(message); }
}

/**
 * Looser profile matching, tried after the exact rules: the email's part before "@", then the
 * start (3+ characters) of an email/name/folder. No substring matching: "h" must not pick a
 * profile because its email happens to contain an h. Each stage counts only when it picks out
 * exactly one profile; if a stage matches several, stop and name them rather than guess.
 */
export function matchProfileLoosely(value: string, candidates: ProfileCandidate[]): ProfileCandidate | null {
  const needle = value.trim().toLowerCase();
  if (!needle) return null;
  const stages: Array<[string, (c: ProfileCandidate) => boolean]> = [
    ["email name", c => c.localPart?.toLowerCase() === needle],
    ["prefix", c => needle.length >= 3 && c.fields.some(f => f.toLowerCase().startsWith(needle))],
  ];
  for (const [, test] of stages) {
    const hits = candidates.filter(test);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1)
      throw new AmbiguousProfileError(`Profile "${value}" matches several profiles: ${hits.map(c => c.label).join(", ")}. Use one of those, or see \`rech profile\`.`, hits);
  }
  return null;
}

export async function resolveGlobalProfile(
  registry: Record<string, TokenEntry>,
  chromeProfiles: Record<string, ChromeProfileInfo> | null,
  selector: string,
  /** For who drives the profile: Chrome's folder (null when unknown). A selector of another folder than the registered one is then refused. */
  drives?: { userDataDir: string | null },
): Promise<{ email: string; entry: TokenEntry }> {
  const value = selector.trim();
  if (!value) throw new Error("--profile requires a non-empty value");

  const registryKey = Object.keys(registry).find(k => k.toLowerCase() === value.toLowerCase());
  if (registryKey) return { email: registryKey, entry: registry[registryKey] };

  if (!chromeProfiles) {
    throw new Error(
      `--profile "${value}" does not match any registered email, and Chrome profiles are not accessible. ` +
      `Run \`rech setup --profile "${value}"\` to register this profile.`,
    );
  }

  const profiles = Object.entries(chromeProfiles);
  let match = resolveChromeProfileSelector(profiles, value), isLoose = false;

  if (!match) {
    // No exact match: accept a looser one only when it is unique, and say which profile it chose.
    const chromeIds = new Set(profiles.flatMap(([dir, info]) => [dir, info.user_name ?? ""]));
    for (const [key, entry] of Object.entries(registry)) if (profiles.some(([dir]) => dir === entry.profileDir)) chromeIds.add(key);
    const candidates: ProfileCandidate[] = [
      ...profiles.map(([dir, info]) => ({
        id: `chrome:${dir}`,
        label: info.user_name ? `${info.user_name} (${info.name ?? dir})` : `${info.name ?? dir} [${dir}]`,
        fields: [info.user_name ?? "", info.name ?? "", dir].filter(Boolean),
        localPart: info.user_name?.split("@")[0],
      })),
      // Registered profiles Chrome doesn't list (managed test profiles).
      ...Object.keys(registry).filter(k => !chromeIds.has(k)).map(k => ({ id: `registry:${k}`, label: k, fields: [k], localPart: k.includes("@") ? k.split("@")[0] : undefined })),
    ];
    const loose = matchProfileLoosely(value, candidates);
    if (!loose) {
      throw new Error(`Profile "${value}" does not match any Chrome profile. See available profiles with \`rech profile\`.`);
    }
    console.error(`[rech] profile "${value}" → ${loose.label}`);
    if (loose.id.startsWith("registry:")) {
      const key = loose.id.slice("registry:".length);
      return { email: key, entry: registry[key] };
    }
    match = profiles.find(([dir]) => `chrome:${dir}` === loose.id)!;
    isLoose = true;
  }

  const [dir, info] = match;
  const email = info.user_name || (registry[dir]?.profileDir === dir && !registry[dir].loadExtension ? dir : undefined);
  if (!email) {
    throw new Error(
      `Chrome profile "${value}" (folder: ${dir}) has no email associated. ` +
      `Run \`rech setup --profile "${value}"\` to register it.`,
    );
  }

  const entry = registry[email];
  if (!entry) {
    throw new Error(
      `Profile "${email}" (${dir}) is not registered. ` +
      `Run \`rech setup --profile "${value}"\` to register it.`,
    );
  }

  // The start of the account's name means the account, wherever it is registered.
  if (drives && entry.profileDir && !isRegisteredAt(entry, dir, drives.userDataDir) && !(isLoose && email.toLowerCase().startsWith(value.toLowerCase()))) {
    const [from, to] = bothFolders(entry, dir, drives.userDataDir);
    throw new Error(`--profile "${value}" is the folder "${to}", but its account ${email} is registered with the folder "${from}": run \`rech setup --profile "${dir}"\` to move it.`);
  }
  return { email, entry };
}

export async function findChromeUserDataDir(): Promise<string | null> {
  for (const statePath of CHROME_LOCAL_STATE_PATHS()) {
    if (!(await file(statePath).exists())) continue;
    return dirname(statePath);
  }
  return null;
}

// Bundled extension dist (shipped via package.json `files`). `import.meta.dir` resolves to the install
// location at runtime — under local dev that's the repo root, under bunx/npm it's the package dir.
export const BUNDLED_EXTENSION_DIST_DIR = join(import.meta.dir, "extension");
// The legacy submodule path (pre-1.12). Kept for backwards-compat with users who installed from there.
const LEGACY_EXTENSION_DIST_DIR = join(import.meta.dir, "lib/playwright-multi-tab/lib/playwright-mcp/packages/extension/dist");

// Stable per-user location: we copy the bundled dist here so Chrome's recorded install path survives
// the ephemeral bunx temp dir being cleaned up between invocations.
export const EXTENSION_DIST_DIR = join(HOME, ".rechrome", "extension");

export { EXTENSION_ID };

/** Brings ~/.rechrome/extension up to this rech's files. */
function ensureExtensionDistInstalled(): void {
  const source = existsSync(BUNDLED_EXTENSION_DIST_DIR)
    ? BUNDLED_EXTENSION_DIST_DIR
    : existsSync(LEGACY_EXTENSION_DIST_DIR)
      ? LEGACY_EXTENSION_DIST_DIR
      : null;
  if (!source) return;
  const before = extensionManifest(EXTENSION_DIST_DIR);
  if (!syncExtensionDist(source, EXTENSION_DIST_DIR) || !before) return; // nothing changed, or nothing was installed yet
  const version = extensionManifest(EXTENSION_DIST_DIR)?.version;
  console.log(`      Extension files updated (${before.version === version ? `still ${version}, but with changed files` : `${before.version ?? "?"} → ${version}`})`);
}

function extensionManifest(dir: string): { name?: string; version?: string } | undefined {
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) return;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return {}; } // damaged, so there was one
}

/**
 * Copies the files that differ, and says whether there were any. Leaves unchanged and other files alone. The manifest
 * comes last: an extension that is to reload itself takes it as the sign that all files are there.
 */
export function syncExtensionDist(source: string, dest: string): boolean {
  // Not by the manifest: workers and pages can change without it.
  let changed = false;
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(source).sort((a, b) => Number(a === "manifest.json") - Number(b === "manifest.json"))) {
    const from = join(source, name), to = join(dest, name);
    if (statSync(from).isDirectory()) {
      changed = syncExtensionDist(from, to) || changed;
    } else if (!existsSync(to) || !readFileSync(from).equals(readFileSync(to))) {
      // In its place, which also works for one that is read-only, like the package it came from. Bun 1.3's cpSync() left a
      // file that was there as it was, and said nothing.
      const next = `${to}.${process.pid}.new`;
      try { copyFileSync(from, next); renameSync(next, to); } finally { rmSync(next, { force: true }); }
      changed = true;
    }
  }
  return changed;
}

/** When the extension's files last changed. */
function extensionChangedAt(dist: string): number {
  // Not mtime: a copy can keep the original's. Not the folders and dotfiles either: Finder leaves .DS_Store files behind.
  const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && !entry.name.startsWith("."));
  return Math.max(...files.map(entry => statSync(join(entry.parentPath, entry.name)).ctimeMs));
}

/**
 * Chrome runs the extension it last loaded, also after a restart, but reads its pages from disk each time one opens.
 * So once files change, new pages meet the old worker until somebody presses Reload. This is what to tell the user
 * about the profiles where that is still to be done, going by Chrome's own record of them.
 */
export async function extensionReloadNote(dist = EXTENSION_DIST_DIR): Promise<string | undefined> {
  const [userDataDir, cache, manifest] = [await findChromeUserDataDir(), await readChromeProfileCache(), extensionManifest(dist)];
  if (!userDataDir || !cache || !manifest) return;
  const changedAt = extensionChangedAt(dist);
  const reload: string[] = [], elsewhere: string[] = [];
  let reloadsItself = false;
  for (const [dir, { user_name, name }] of Object.entries(cache)) {
    const progress = extensionProgress(userDataDir, dir, dist), { path, worker } = progress;
    if (!path || !progress.enabled) continue;
    const who = `${user_name || name || dir} [${dir}]`;
    if (!progress.isOurs) elsewhere.push(`${who}: ${path}`);
    else if (isBehind(progress, manifest.version, changedAt)) {
      reload.push(who);
      reloadsItself ||= worker !== manifest.version && canReloadItself(worker);
    }
  }
  const notes: string[] = [];
  if (reload.length) notes.push(`Reload "${manifest.name}" at chrome://extensions in ${reload.join(", ")}. Until then Chrome runs the old version there, also after a restart. `
    + "Sessions opened with an older rechrome end with a reload, newer ones go on."
    + (reloadsItself ? " In a global install that updates itself, the extension (from 0.2.6 on) also reloads itself once its sessions are idle: `rech status` says what it waits for." : ""));
  // Not "remove it first": that would delete the token that this profile is registered with.
  if (elsewhere.length) notes.push(`These profiles run the extension from another place, so updates don't reach them. Load unpacked ${dist} there, on top of the one it has:\n`
    + elsewhere.map(line => `  ${line}`).join("\n"));
  return notes.join("\n") || undefined;
}

async function findInstalledExtension(
  profileDir?: string,
): Promise<{ id: string; profile: string } | null> {
  const userDataDir = await findChromeUserDataDir();
  if (!userDataDir) return null;
  const cache = await readChromeProfileCache();
  const profiles = profileDir ? [profileDir] : (cache ? Object.keys(cache) : []);
  // Resolve our known-good install paths up front for path-based fallback matching.
  // LEGACY_EXTENSION_DIST_DIR is intentionally excluded: it points at the pre-V2 multi-tab
  // bridge, which is incompatible with the current cdpRelayV2 relay — matching it would hand
  // setup a stale, broken extension.
  const knownPaths = new Set<string>();
  for (const p of [EXTENSION_DIST_DIR, BUNDLED_EXTENSION_DIST_DIR]) {
    try { knownPaths.add(realpathSync(p)); } catch {}
  }
  // Read each profile's settings once so we can prioritize stable-ID matches over path fallbacks.
  const perProfile: Array<{ prof: string; settings: Record<string, ExtensionRecord> }> = [];
  for (const prof of profiles) {
    perProfile.push({ prof, settings: extensionRecords(join(userDataDir, prof)) });
  }
  // Pass 1: stable ID match (manifest `key` set, path-independent). This must win over any path
  // fallback so a stale legacy install sitting on a known path can't shadow the current extension.
  for (const { prof, settings } of perProfile) {
    for (const [extId, info] of Object.entries(settings)) {
      if (!info?.path || !isEnabled(info)) continue;
      if (extId === EXTENSION_ID) return { id: extId, profile: prof };
    }
  }
  // Pass 2: path equality fallback for legacy keyless installs without a stable ID.
  for (const { prof, settings } of perProfile) {
    for (const [extId, info] of Object.entries(settings)) {
      if (!info?.path || !isEnabled(info)) continue;
      let storedPath = info.path as string;
      try { storedPath = realpathSync(storedPath); } catch {}
      if (knownPaths.has(storedPath)) return { id: extId, profile: prof };
    }
  }
  return null;
}

function printInstallInstructions(profileDisplay: string): void {
  console.error("");
  console.error("Multi-tab extension is not installed in this Chrome profile.");
  console.error("");
  console.error("To install:");
  console.error("  1. Open chrome://extensions/ in the selected profile");
  console.error(`     (profile: ${profileDisplay})`);
  console.error("  2. Enable \"Developer mode\" (top-right toggle)");
  console.error("  3. Click \"Load unpacked\"");
  console.error("  4. Select this directory:");
  console.error(`       ${EXTENSION_DIST_DIR}`);
  console.error("  5. Re-run `rech setup`");
  console.error("");
}

async function resolveProfileEmail(dir: string): Promise<string> {
  const cache = await readChromeProfileCache();
  if (cache?.[dir]?.user_name) return cache[dir].user_name;
  return dir;
}

export function buildProfileRows(cache: Record<string, ChromeProfileInfo> | null, registry: Record<string, TokenEntry>, chromeRoot: string | null) {
  const entries = Object.entries(registry);
  const used = new Set<string>();
  const rows = Object.entries(cache ?? {}).map(([dir, info]) => {
    const registrations = entries.filter(([, e]) => e.profileDir === dir && !e.loadExtension && (!e.userDataDir || e.userDataDir === chromeRoot));
    registrations.forEach(([key]) => used.add(key));
    return { selector: registrations[0]?.[0] || info.user_name || dir, name: info.name || "", email: info.user_name || "", dir,
      kind: "Chrome", registered: registrations.length > 0 };
  });
  for (const [key, entry] of entries) {
    if (used.has(key)) continue;
    rows.push({ selector: key, name: key, email: "", dir: entry.profileDir,
      kind: entry.loadExtension ? "Managed test" : "Registered", registered: true });
  }
  return rows;
}

/**
 * Split a Windows command line into arguments the way the C runtime does (CommandLineToArgvW
 * rules): whitespace separates outside quotes; quotes toggle and may sit mid-argument
 * (`--x="C:\a"b` is `--x=C:\ab`); 2n backslashes before a quote are n backslashes and the quote
 * toggles, 2n+1 are n and a literal quote; `""` inside quotes is a literal quote.
 */
export function splitWindowsCommandLine(commandLine: string): string[] {
  const args: string[] = [];
  let current = "", quoted = false, started = false;
  for (let i = 0; i < commandLine.length; i++) {
    const c = commandLine[i];
    if (c === "\\") {
      let n = 0;
      while (commandLine[i] === "\\") { n++; i++; }
      if (commandLine[i] === '"') {
        current += "\\".repeat(n >> 1);
        if (n % 2) current += '"'; else quoted = !quoted;
      } else { current += "\\".repeat(n); i--; }
      started = true;
    } else if (c === '"') {
      if (quoted && commandLine[i + 1] === '"') { current += '"'; i++; } else quoted = !quoted;
      started = true;
    } else if (!quoted && (c === " " || c === "\t")) {
      if (started) { args.push(current); current = ""; started = false; }
    } else { current += c; started = true; }
  }
  if (started) args.push(current);
  return args;
}

/** The `--user-data-dir` value among exact arguments, or null. */
export function userDataDirArg(args: string[]): string | null {
  const arg = args.find(a => a.startsWith("--user-data-dir="));
  return arg === undefined ? null : arg.slice("--user-data-dir=".length);
}

/** Same folder: exact path, ignoring trailing separators (and case on Windows). */
export function sameDataDir(a: string, b: string, windows = process.platform === "win32"): boolean {
  const norm = (p: string) => { const t = p.replace(/[\\/]+$/, ""); return windows ? t.replaceAll("/", "\\").toLowerCase() : t; };
  return norm(a) === norm(b);
}

/**
 * Match a flattened POSIX `ps` command line (no quotes, argument boundaries lost) against a
 * user-data dir: "exact" only when the path is the last thing on the line; "ambiguous" when
 * more text follows (another flag, or a sibling folder like `qa -backup`); else "none".
 */
export function flatUserDataDirMatch(command: string, userDataDir: string): "exact" | "ambiguous" | "none" {
  const flag = `--user-data-dir=${userDataDir.replace(/\/+$/, "")}`;
  const at = command.indexOf(flag);
  if (at < 0 || (at > 0 && !/\s/.test(command[at - 1]))) return "none";
  const rest = command.slice(at + flag.length);
  if (/^\/*\s*$/.test(rest)) return "exact";
  return /^\/*\s/.test(rest) ? "ambiguous" : "none";   // `qa2` / `qa-x` are other folders
}

/**
 * Browser processes (not helpers) on this Chrome user-data dir. `exact`: certainly this folder
 * (Windows command lines are split with the C runtime's rules; Linux reads argv from /proc).
 * `ambiguous`: flattened `ps` output that may name a sibling folder — never killed.
 */
function browsersUsing(userDataDir: string): { exact: number[]; ambiguous: number[] } {
  const exact: number[] = [], ambiguous: number[] = [];
  const isHelper = (args: string[]) => args.some(a => a.startsWith("--type="));
  if (process.platform === "win32") {
    const out = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"], { windowsHide: true }).stdout.toString();
    for (const line of out.split(/\r?\n/)) {
      const tab = line.indexOf("\t"), pid = Number(line.slice(0, tab));
      if (!pid || pid === process.pid) continue;
      const args = splitWindowsCommandLine(line.slice(tab + 1));
      const dir = userDataDirArg(args);
      if (dir !== null && !isHelper(args) && sameDataDir(dir, userDataDir)) exact.push(pid);
    }
    return { exact, ambiguous };
  }
  const ps = Bun.spawnSync(["ps", "ax", "-o", "pid=,command="]).stdout.toString();
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === process.pid || !m[2].includes("--user-data-dir=")) continue;
    const pid = Number(m[1]);
    let argv: string[] | null = null;
    try { argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean); } catch { /* not Linux, or gone */ }
    if (argv) {
      const dir = userDataDirArg(argv);
      if (dir !== null && !isHelper(argv) && sameDataDir(dir, userDataDir, false)) exact.push(pid);
      continue;
    }
    if (/(?:^|\s)--type=/.test(m[2])) continue;
    const match = flatUserDataDirMatch(m[2], userDataDir);
    if (match === "exact") exact.push(pid);
    else if (match === "ambiguous") ambiguous.push(pid);
  }
  return { exact, ambiguous };
}

/** Move a folder to the user's Trash (recoverable). Returns where it went, or null if unsupported here. */
function moveToTrash(dir: string): string | null {
  // An explicit trash folder (tests use it to keep the real Trash / Recycle Bin clean).
  const override = process.env.RECH_TRASH_DIR;
  if (override) {
    mkdirSync(override, { recursive: true });
    let dest = join(override, basename(dir));
    if (existsSync(dest)) dest = `${dest} ${new Date().toISOString().replace(/[:.]/g, "-")}`;
    renameSync(dir, dest);
    return dest;
  }
  if (process.platform === "win32") {
    // SHFileOperation with ALLOWUNDO sends it to the Recycle Bin, with no prompts or progress UI.
    // WANTNUKEWARNING makes Windows ask rather than silently delete for good when the item
    // cannot be recycled. (.NET's FileSystem.DeleteDirectory(..., SendToRecycleBin) deleted
    // permanently here.) The path goes through the environment so quoting can't break it.
    const source = [
      "using System; using System.Runtime.InteropServices;",
      "public static class RechRecycle {",
      "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
      "  struct Op { public IntPtr hwnd; public uint wFunc; public string pFrom; public string pTo; public ushort fFlags; public bool aborted; public IntPtr mappings; public string title; }",
      "  [DllImport(\"shell32.dll\", CharSet = CharSet.Unicode)] static extern int SHFileOperation(ref Op op);",
      "  public static int Recycle(string path) {",
      "    var op = new Op { wFunc = 3, pFrom = path + \"\\0\\0\", fFlags = 0x0040 | 0x0010 | 0x0004 | 0x0400 | 0x4000 };",
      "    int r = SHFileOperation(ref op); return op.aborted ? -1 : r;",
      "  }",
      "}",
    ].join("\n");
    const r = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command",
      "Add-Type -TypeDefinition $env:RECH_RECYCLE_SOURCE; exit [RechRecycle]::Recycle($env:RECH_RECYCLE_PATH)"],
      { env: { ...process.env, RECH_RECYCLE_SOURCE: source, RECH_RECYCLE_PATH: dir.replaceAll("/", "\\").replace(/\\+$/, "") }, windowsHide: true }); // SHFileOperation rejects `/` and a trailing `\`
    return r.exitCode === 0 && !existsSync(dir) ? "the Recycle Bin" : null;
  }
  const trash = process.platform === "darwin" ? join(HOME, ".Trash") : process.platform === "linux" ? join(HOME, ".local", "share", "Trash", "files") : null;
  if (!trash) return null;
  mkdirSync(trash, { recursive: true });
  let dest = join(trash, basename(dir));
  if (existsSync(dest)) dest = `${dest} ${new Date().toISOString().replace(/[:.]/g, "-")}`;
  renameSync(dir, dest);
  return dest;
}

/**
 * `rech profile rm <name>`: unregister a profile everywhere (all its aliases, every listener
 * allowlist, dropping listeners left empty) and move a managed test profile's own folder to the
 * Trash. Real Chrome profile data is never touched. Shows the plan and asks first (--yes skips);
 * a browser still running on a managed folder is closed only with consent (--close).
 */
async function removeProfile(selector: string, opts: { yes?: boolean; close?: boolean } = {}): Promise<void> {
  const registry = await readTokenRegistry(), cache = await readChromeProfileCache();
  const key = (await resolveGlobalProfile(registry, cache, selector)).email;
  const config = await readListeners();
  const plan = planProfileRemoval(key, registry, config?.listeners ?? [], join(RECH_DIR, "profiles"));
  const using = plan.dataDir ? browsersUsing(plan.dataDir) : { exact: [], ambiguous: [] };
  const running = using.exact;
  console.log(`Remove profile "${key}"${plan.keys.length > 1 ? ` (registered as ${plan.keys.join(", ")})` : ""}:`);
  for (const edit of plan.listeners) console.log(edit.drop ? `  - remove listener "${edit.name}" (it serves only this profile)` : `  - stop sharing it on listener "${edit.name}"`);
  console.log(`  - unregister it from rech (~/.rechrome/profiles.yaml)`);
  if (plan.dataDir) console.log(`  - move its data folder to the Trash: ${plan.dataDir}`);
  else console.log(`  - its Chrome data is left alone (this only unregisters it from rech)`);
  if (running.length) console.log(`  - close its browser window, which is running now (pid ${running.join(", ")})`);
  // A process that may be on this folder or on a sibling one: never killed, and nothing changes.
  if (using.ambiguous.length)
    throw new Error(`A process that may be using ${plan.dataDir} is running (pid ${using.ambiguous.join(", ")}), and rech can't tell it from one on a similarly named folder. Close it yourself, then run this again. Nothing changed.`);
  const interactive = isInteractive();
  if (!opts.yes) {
    if (!interactive) throw new Error("Not removed. Re-run with --yes to confirm" + (running.length ? " and --close to close its running window." : "."));
    const ok = await promptChoice("Go ahead?", [{ label: "No, keep it", value: false }, { label: "Yes, remove it", value: true }], 0);
    if (!ok) throw new Error("Cancelled; nothing changed.");
  }
  if (running.length) {
    // In a terminal, confirming the plan above (which lists closing it) is the consent; otherwise --close.
    if (!interactive && !opts.close) throw new Error("Its window is running; re-run with --close to close it, or close it yourself first.");
    for (const pid of running) process.kill(pid, "SIGTERM");
    for (let i = 0; i < 40 && browsersUsing(plan.dataDir!).exact.length; i++) await Bun.sleep(250);
    if (browsersUsing(plan.dataDir!).exact.length) throw new Error("Its window did not close; close it and run this again. Nothing else changed.");
  }
  if (config && plan.listeners.length) {
    for (const edit of plan.listeners) {
      if (edit.drop) config.listeners = config.listeners.filter(l => l.name !== edit.name);
      else { const l = config.listeners.find(x => x.name === edit.name)!; l.profiles = (l.profiles as string[]).filter(p => !plan.keys.includes(p)); }
    }
    await writeListeners(config);
  }
  for (const k of plan.keys) delete registry[k];
  await writeTokenRegistry(registry);
  // The migrated profiles.json backup still holds tokens: drop the same keys there.
  const legacy = join(RECH_DIR, "profiles.json");
  if (existsSync(legacy)) {
    try {
      const old = JSON.parse(readFileSync(legacy, "utf8"));
      if (plan.keys.some(k => k in old)) { for (const k of plan.keys) delete old[k]; await writeFile(legacy, JSON.stringify(old, null, 2) + "\n", { mode: 0o600 }); await chmod(legacy, 0o600); }
    } catch { /* unreadable backup: leave it */ }
  }
  let moved: string | null = null;
  if (plan.dataDir && existsSync(plan.dataDir)) moved = moveToTrash(plan.dataDir);
  console.log(`Removed "${key}".${moved ? ` Its data folder was moved to ${moved}.` : plan.dataDir ? ` Its data folder was left at ${plan.dataDir}; delete it yourself if you like.` : ""}`);
}

/** On a client of a remote host, `rech profile` lists what that host's link shares. */
async function listRemoteProfiles(url: string): Promise<void> {
  // Newer hosts list names too (/profiles); older ones only /ping.
  const detailed = await fetch(serviceUrl(url, "profiles"), { headers: { Authorization: `Bearer ${parseUrl(url).key}` }, signal: AbortSignal.timeout(10_000) })
    .then(r => r.ok ? r.json() : null).catch(() => null) as { share?: string; profiles?: { key: string; name: string }[] } | null;
  if (detailed?.profiles) {
    const current = resolveEffectiveProfile(parseUrl(url).profileDirectory);
    console.log(`Profiles ${detailed.share ? `share "${detailed.share}" gives you` : `shared by ${serviceUrl(url)}`}:`);
    for (const p of detailed.profiles) console.log(`  ${p.key}${p.name ? `  (${p.name})` : ""}${p.key === current ? "   ← current" : ""}`);
    console.log(`\nUse one: rech --profile <name> open https://example.com`);
    return;
  }
  const response = await fetch(serviceUrl(url, "ping"), { headers: { Authorization: `Bearer ${parseUrl(url).key}` }, signal: AbortSignal.timeout(5000) })
    .catch(error => { throw new Error(`Could not reach ${serviceUrl(url)}: ${error instanceof Error ? error.message : error}`); });
  if (response.status === 401) throw new Error("The host rejected this link's key; ask for a fresh one (rech share on the host), then rech connect '<url>'.");
  const body = await response.json().catch(() => ({})) as { listener?: string; profiles?: string[] | "*" };
  const current = resolveEffectiveProfile(parseUrl(url).profileDirectory);
  console.log(`Profiles shared by ${serviceUrl(url)}${body.listener ? ` (listener ${body.listener})` : ""}:`);
  if (body.profiles === "*") console.log("  every profile registered on that host");
  else for (const p of body.profiles ?? []) console.log(`  ${p}${p === current ? "   ← current" : ""}`);
  console.log(`\nUse one: rech --profile <name> open https://example.com`);
}

async function listProfiles(): Promise<void> {
  const [cache, registry, root] = await Promise.all([readChromeProfileCache(), readTokenRegistry(), findChromeUserDataDir()]);
  warnIfProfileNamesUnavailable(cache);
  const profiles = buildProfileRows(cache, registry, root);
  const listeners = await readListeners();
  const url = process.env[ENV_KEY];
  const current = url ? resolveEffectiveProfile(parseUrl(url).profileDirectory) : process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY;
  const identity = await getClientIdentity();
  const states = await Promise.all(profiles.map(async p => {
    if (!p.registered) return "Not set up";
    if (!url) return "Registered / unknown";
    try {
      const { key, protocol, host, port } = parseUrl(url);
      // tab-list only inspects this worktree's existing session; never opens Chrome.
      const response = await fetch(serviceUrl(url, "run"), {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ args: ["tab-list"], identity: { ...identity, profile: p.selector }, env: {} }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return "Registered / unknown";
      const result = await response.json() as { status: number; stdout: string; stderr: string };
      if (result.status === 0 && !/### Error|not open|not connected/i.test(result.stdout + result.stderr)) return "Connected";
      if (/not open|not connected/i.test(result.stdout + result.stderr)) return "Registered / idle";
      return "Registered / unknown";
    } catch { return "Registered / unknown"; }
  }));
  const rows = [["TYPE", "EMAIL / SELECTOR", "PROFILE NAME", "FOLDER", "CONNECTION", "ACCESS", ""], ...profiles.map((p, i) => [
    p.kind, p.selector, p.name, p.dir, states[i],
    listeners ? listeners.listeners.filter(l => l.profiles === "*" || l.profiles.includes(p.selector)).map(l => (listenerAddress(l) + normalizePrefix(l.prefix))).join(", ") || "none" : "legacy daemon",
    current && [p.selector, p.dir, p.name, p.email].some(v => v.toLowerCase() === current.toLowerCase()) ? "← current" : "",
  ])];
  const widths = rows.reduce((w, r) => r.map((c, i) => Math.max(w[i] ?? 0, c.length)), [] as number[]);
  for (const row of rows) console.log(row.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd());
  console.log("\nConnection checks this worktree's default session; other sessions may also be open.");
}

export function profileConnectionUri(profile: string, configuredUrl: string | undefined, listeners: Listener[], listenerName?: string): string {
  let url = configuredUrl;
  if (listenerName || !url) {
    if (listenerName) {
      const named = listeners.find(l => l.name === listenerName);
      if (!named) throw new Error(`Unknown listener "${listenerName}". See rech listener ls.`);
      if (named.profiles !== "*" && !named.profiles.includes(profile))
        throw new Error(`Listener "${listenerName}" does not allow "${profile}". Allow it with: rech listener allow ${listenerName} ${JSON.stringify(profile)}`);
    }
    const candidates = listeners.filter(l => (l.profiles === "*" || l.profiles.includes(profile)) && (!listenerName || l.name === listenerName));
    if (candidates.length !== 1) throw new Error("Choose a listener with --listener <name>, or set RECHROME_URL to the desired endpoint.");
    const listener = candidates[0];
    url = `http://${listener.key}@${listenerAddress(listener)}${normalizePrefix(listener.prefix)}`;
  }
  const parsed = parseUrl(url);
  if (!parsed.key) throw new Error("The connection URL has no daemon key. Run rech setup or select --listener <name>.");
  const listener = listeners.find(l => l.key === parsed.key);
  if (listener && listener.profiles !== "*" && !listener.profiles.includes(profile)) throw new Error(`This listener does not allow profile "${profile}". Choose a different --listener.`);
  const result = new URL(serviceUrl(url));
  result.searchParams.set("profile", profile);
  result.hash = new URLSearchParams({ key: parsed.key }).toString();
  return result.toString();
}

/** Prompts only when a person is at the terminal; scripts and agents get errors, never a hang. */
export const isInteractive = () => !!process.stdin.isTTY && !!process.stderr.isTTY;

// Set by AI agents for the commands they run, also when those get a terminal of their own.
export const AGENT_KEYS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX", "GEMINI_CLI", "CURSOR_AGENT", "OPENCODE", "AGENT", "AI_AGENT", "CI"];

/**
 * Whether a command puts its tab in front when it says neither `--fg` nor `--bg`: only for a person at
 * the terminal of the computer Chrome runs on. A program, or somebody on another computer, would take
 * the screen from whoever is working there. RECH_BACKGROUND=1 or 0 decides it for every command.
 */
export function comesToFront(args: readonly string[], o: { local: boolean; interactive?: boolean; env?: Record<string, string | undefined> }): boolean {
  if (!["open", "tab-new", "tab-select"].includes(commandWordFirst(splitSessionArgs(args).args)[0]!)) return false;
  const env = o.env ?? process.env;
  const on = (value: string | undefined) => !!value && !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
  if (env.RECH_BACKGROUND?.trim()) return !on(env.RECH_BACKGROUND);
  return o.local && (o.interactive ?? isInteractive()) && !AGENT_KEYS.some(key => on(env[key]));
}

/**
 * Numbered choice on `output` (stderr, so stdout stays clean for piping). Enter takes the
 * default; q or end of input cancels (null). Invalid answers ask again.
 */
export async function promptChoice<T>(
  question: string, options: { label: string; value: T }[], defaultIndex = 0,
  io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } = { input: process.stdin, output: process.stderr },
): Promise<T | null> {
  const { createInterface } = await import("readline");
  const rl = createInterface({ input: io.input, output: io.output, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  try {
    io.output.write(`${question}\n`);
    options.forEach((o, i) => io.output.write(`  ${String(i + 1).padStart(2)}. ${o.label}${i === defaultIndex ? "  (default)" : ""}\n`));
    while (true) {
      io.output.write(`Choice [${defaultIndex + 1}, q to cancel]: `);
      const next = await lines.next();
      if (next.done) return null;
      const answer = String(next.value).trim().toLowerCase();
      if (answer === "q") return null;
      if (answer === "") return options[defaultIndex]?.value ?? null;
      const index = Number(answer) - 1;
      if (Number.isInteger(index) && options[index]) return options[index].value;
      io.output.write(`Enter a number from 1 to ${options.length}.\n`);
    }
  } finally { rl.close(); }
}

/**
 * One picker entry per Chrome profile: its Chrome name and signed-in email (from Local State,
 * for profiles in the default user data dir), then the folder, e.g. `Work · you@example.com  [Profile 2]`.
 */
export function registeredProfileChoices(registry: Record<string, TokenEntry>, cache: Record<string, ChromeProfileInfo> | null = null): { label: string; value: string }[] {
  const defaultDirs = CHROME_LOCAL_STATE_PATHS().map(path => dirname(path));
  return canonicalProfileKeys(registry).map(key => {
    const { profileDir: dir, userDataDir } = registry[key];
    const info = !userDataDir || defaultDirs.includes(userDataDir) ? cache?.[dir] : undefined;
    const names = [info?.name, info?.user_name, key].filter((n): n is string => !!n && n !== dir);
    const shown = [...new Set(names)];
    return { label: shown.length ? `${shown.join(" · ")}  [${dir}]` : `${dir}  (no email or name known)`, value: key };
  });
}

/** Chrome profiles (default user data dir) that rech has not registered yet: `[folder, info]`. */
export function unregisteredChromeProfiles(registry: Record<string, TokenEntry>, cache: Record<string, ChromeProfileInfo> | null): [string, ChromeProfileInfo][] {
  const defaultDirs = CHROME_LOCAL_STATE_PATHS().map(path => dirname(path));
  const registered = new Set(Object.values(registry).filter(e => !e.userDataDir || defaultDirs.includes(e.userDataDir)).map(e => e.profileDir));
  return Object.entries(cache ?? {}).filter(([dir]) => !registered.has(dir));
}

/**
 * Which listener `rech share <profile>` uses when none is named: a scoped one that allows the
 * profile, preferring one with a public URL. Never the management listener, whose key gives
 * full access to every profile.
 */
export function chooseShareListener(profile: string, listeners: Listener[]): string {
  const scoped = listeners.filter(l => l.profiles !== "*");
  const allowing = scoped.filter(l => (l.profiles as string[]).includes(profile));
  const pick = allowing.length === 1 ? allowing : allowing.filter(l => l.publicUrl);
  if (pick.length === 1) return pick[0].name;
  if (allowing.length > 1)
    throw new ShareListenerError(`"${profile}" is shared on several listeners (${allowing.map(l => l.name).join(", ")}). Pick one with --listener <name>.`, "several", allowing);
  throw new ShareListenerError([
    `"${profile}" isn't shared on any listener yet.`,
    scoped.length ? `  Allow it on one:  rech listener allow ${scoped[0].name} ${JSON.stringify(profile)}   (listeners: ${scoped.map(l => l.name).join(", ")})` : "",
    `  ${scoped.length ? "Or share" : "Share"} it:  rech share ${JSON.stringify(profile)} --lan|--tailscale|--webrtc   (in a terminal, rech share asks)`,
  ].filter(Boolean).join("\n"), "none", scoped);
}

/**
 * Why a saved link to one of this machine's listeners stopped working, with the command that
 * replaces it; null when it still matches its listener or points at another machine.
 * A removed listener's port goes to the next one created (`freeListenerPort`), so a stale
 * link can reach a different listener: its path is not served there and its key is unknown.
 */
export function staleLinkHint(url: string, listeners: Listener[], source?: string): string | null {
  let parsed: ReturnType<typeof parseUrl>;
  try { parsed = parseUrl(url); } catch { return null; }
  const loopback = (host: string) => isLoopback(host) || host === "localhost";
  const urlHost = parsed.host.replace(/^\[|\]$/g, "");
  // Direct: the link names a listener's own address. Proxied: it names a recorded public URL.
  const at = listeners.find(l => l.port === parsed.port && (l.host === urlHost || loopback(l.host) && loopback(urlHost)));
  const direct = !!at || loopback(urlHost);
  const viaProxy = (l: Listener) => {
    if (!l.publicUrl) return false;
    const pub = parseUrl(l.publicUrl);
    return pub.host === parsed.host && pub.port === parsed.port && pub.prefix === parsed.prefix;
  };
  const proxied = listeners.find(viaProxy);
  const owner = listeners.find(l => l.key === parsed.key);
  if (!direct && !proxied && !owner) return null; // another machine's daemon: only its owner knows
  const profile = parsed.profileDirectory;
  const allows = (l: Listener) => l.profiles === "*" || !profile || l.profiles.includes(profile);
  // Through a proxy rech knows nothing about, only the key and the allowlist can be checked.
  const reachesOwner = owner && (direct ? owner === at && normalizePrefix(owner.prefix) === parsed.prefix : !proxied || owner === proxied);
  if (owner && reachesOwner && allows(owner)) return null;
  let fix = profile ? `rech share ${JSON.stringify(profile)} --save` : "rech share --save";
  if (profile) {
    try {
      const name = owner && owner.profiles !== "*" && allows(owner) ? owner.name : chooseShareListener(profile, listeners);
      fix = `rech share ${JSON.stringify(profile)} --listener ${name}${direct ? " --local" : ""} --save`;
    } catch { /* no single listener shares it: the default creates a fresh link */ }
  }
  const lines = [!owner
    ? `this link's key matches no listener on this machine: its listener was removed or its key rotated.${at ? ` ${listenerAddress(at)} belongs to listener "${at.name}" (${normalizePrefix(at.prefix)}), which this link is not for.` : ""}`
    : !reachesOwner
      ? `this link's listener "${owner.name}" moved: it now serves ${owner.publicUrl && !direct ? owner.publicUrl : `${listenerAddress(owner)}${normalizePrefix(owner.prefix)}`}, not ${parsed.host}:${parsed.port}${parsed.prefix}.`
      : `this link's listener "${owner.name}" no longer allows "${profile}" (it serves: ${(owner.profiles as string[]).join(", ")}).`];
  if (source && source !== "environment") lines.push(`The stale RECHROME_URL is saved in ${source}.`);
  lines.push(`Replace it with a current link:  ${fix}`);
  return lines.join("\n  ");
}

/** staleLinkHint against this machine's listeners.json; null when it can't be read. */
async function localStaleLinkHint(url: string): Promise<string | null> {
  const config = await readListeners().catch(() => null);
  return config ? staleLinkHint(url, config.listeners, url === process.env[ENV_KEY] ? rechromeUrlSource : undefined) : null;
}

const loopbackPortIsFree = (port: number) => {
  try { Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true); return true; } catch { return false; }
};

/**
 * A loopback port no listener uses and nothing else is bound to, from the management port + 2.
 * A removed listener's port is skipped: reusing it would route that listener's saved links to
 * this one, a confusing wrong answer instead of a plain "connection refused".
 */
export function freeListenerPort(config: Pick<ListenerConfig, "listeners" | "retiredPorts">, isFree = loopbackPortIsFree): number {
  const used = new Set(config.listeners.map(l => l.port)), retired = new Set(config.retiredPorts ?? []);
  for (let port = DEFAULT_PORT + 2; port < 65536; port++) if (!used.has(port) && !retired.has(port) && isFree(port)) return port;
  for (const port of config.retiredPorts ?? []) if (!used.has(port) && isFree(port)) return port; // oldest first, as a last resort
  throw new Error("No free port for the share-all listener; pass one with rech listener add");
}

/**
 * `rech share --all`: one link for every Chrome profile registered now (a snapshot; run it
 * again after registering more). It uses its own listener and key, so single-profile links
 * already handed out never gain access to the other profiles.
 */
async function shareAll(opts: { listener?: string; local?: boolean; save?: boolean }): Promise<void> {
  const snapshot = canonicalProfileKeys(await readTokenRegistry());
  if (!snapshot.length) throw new Error("No registered profiles to share. Set one up first: rech setup");
  return shareSet(snapshot, { ...opts, defaultName: "share-all", prefix: "/rechrome-all/", again: "rech share --all" });
}

/** The registry key rech uses for a profile: one per Chrome profile, whatever alias it was named by. */
function canonicalKeyFor(registry: Record<string, TokenEntry>, key: string): string {
  const entry = registry[key];
  return canonicalProfileKeys(registry).find(k => registry[k].profileDir === entry?.profileDir && (registry[k].userDataDir ?? "") === (entry?.userDataDir ?? "")) ?? key;
}

/**
 * `rech share a b c`: one link for these profiles, on one listener. With --listener it adds
 * them to that listener (e.g. one that already has a proxy route) and never removes any:
 * that is rech listener deny. Otherwise it reuses a listener with exactly this set, or
 * creates one with its own key.
 */
async function shareProfiles(selectors: string[], opts: { listener?: string; local?: boolean; save?: boolean }): Promise<void> {
  const registry = await readTokenRegistry(), cache = await readChromeProfileCache();
  const keys: string[] = [];
  for (const selector of selectors) {
    const key = canonicalKeyFor(registry, (await resolveGlobalProfile(registry, cache, selector)).email);
    if (!keys.includes(key)) keys.push(key);
  }
  if (keys.length === 1) return printProfileUri(keys[0], opts.listener, opts);
  const config = await requireListeners();
  const same = config.listeners.find(l => l.profiles !== "*" && l.profiles.length === keys.length && keys.every(k => (l.profiles as string[]).includes(k)));
  const id = createHash("sha256").update([...keys].sort().join("\0")).digest("hex").slice(0, 6);
  return shareSet(keys, { ...opts, merge: !!opts.listener, listener: opts.listener ?? same?.name, defaultName: `share-${id}`, prefix: `/rechrome-${id}/`, again: `rech share ${selectors.map(s => JSON.stringify(s)).join(" ")}` });
}

/** Put exactly `snapshot` on one scoped listener (created if missing) and print its link. */
async function shareSet(snapshot: string[], opts: { listener?: string; local?: boolean; save?: boolean; defaultName: string; prefix: string; again: string; host?: string; tailscaleServe?: boolean; merge?: boolean }): Promise<void> {
  const config = await requireListeners();
  const name = opts.listener ?? opts.defaultName;
  let listener = config.listeners.find(l => l.name === name);
  if (listener?.profiles === "*")
    throw new Error(`"${name}" is the local management listener; it is never shared. Omit --listener, or name a scoped one.`);
  let changes = "";
  if (!listener) {
    if (opts.listener) throw new Error(`Unknown listener "${name}". See rech listener ls.`);
    listener = { name, host: opts.host ?? "127.0.0.1", port: freeListenerPort(config), prefix: opts.prefix, key: randomBytes(24).toString("base64url"), profiles: snapshot };
    config.listeners.push(listener);
    changes = `created listener "${name}" on ${listenerAddress(listener)}${listener.prefix}`;
  } else {
    const before = listener.profiles as string[];
    // Merging (a listener named with --listener) only adds: profiles shared there for someone
    // else stay. Removing one is explicit: rech listener deny.
    if (opts.merge) snapshot = [...before, ...snapshot.filter(p => !before.includes(p))];
    const added = snapshot.filter(p => !before.includes(p)), removed = before.filter(p => !snapshot.includes(p));
    listener.profiles = snapshot;
    changes = added.length || removed.length ? [added.length && `added ${added.join(", ")}`, removed.length && `removed ${removed.join(", ")}`].filter(Boolean).join("; ") : "no changes";
  }
  await writeListeners(config);
  if (changes.startsWith("created") && snapshot.length === 1) console.error(`New link "${name}" for ${snapshot[0]}.`);
  else console.error(`[rech] sharing ${snapshot.length} profiles through "${name}" (${changes}): ${snapshot.join(", ")}`);
  if (opts.defaultName === "share-all") console.error(`[rech] this is a snapshot: after registering another profile, run ${opts.again} again.`);
  else if (changes !== "no changes" && !changes.startsWith("created")) console.error(`[rech] links already given out for "${name}" now reach exactly these profiles too (same key). For a fresh key: rech listener rotate-key ${name}`);
  // The daemon reloads listeners.json about every second: confirm this listener answers before handing out its URL.
  // A one-profile link names its profile, so the other machine needs no --profile.
  const only = snapshot.length === 1 ? `?profile=${encodeURIComponent(snapshot[0])}` : "";
  const local = `http://${listener.key}@${listenerAddress(listener)}${normalizePrefix(listener.prefix)}${only}`;
  const ready = await waitForListener(listener);
  if (!ready) console.error(`[rech] warning: listener "${name}" is not answering yet; check the daemon with rech status.`);
  if (opts.tailscaleServe && !listener.publicUrl) {
    const publicUrl = await exposeWithTailscaleServe(listener);
    if (publicUrl) {
      listener.publicUrl = publicUrl;
      await writeListeners(config);
    }
  }
  const uri = listener.publicUrl && !opts.local ? rebaseConnectionUrl(listener.publicUrl, local) : registeredProfileUrl(local);
  if (!listener.publicUrl && isLoopback(listener.host)) for (const line of listenerNextSteps(listener, undefined, opts.again)) console.error(line);
  console.log(uri);
  console.error(snapshot.length === 1 ? `On the other machine: rech connect '<this link>'` : `On the other machine: rech connect '<this link>', then rech --profile <name> open <url>`);
  if (opts.save) { const saved = await saveProjectUrl(uri); console.error(`Saved RECHROME_URL to ${saved}`); await warnSecretFile(saved); }
}

/** A readable, URL-safe name for a profile's link: the email's local part or the profile name. */
export function profileSlug(profile: string): string {
  const slug = profile.split("@")[0].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return slug || "profile";
}

/**
 * `base`, or `base-2`, `base-3`… — the first name whose listener and path are free. Never a
 * reserved name (`share --all` and `share a b` reuse theirs and rewrite their allowlists, so a
 * one-profile link under such a name would later grant its key more profiles), and never a
 * mount a proxy already serves (Tailscale Serve would replace that route).
 */
export function uniqueShareName(base: string, listeners: Listener[], servedMounts: string[] = []): string {
  const reserved = (name: string) => name === "local" || name === "share-all" || /^share-[0-9a-f]{6}$/.test(name);
  const taken = (name: string) => reserved(name) || servedMounts.includes(`/rechrome/${name}`)
    || listeners.some(l => l.name === name || normalizePrefix(l.prefix) === `/rechrome/${name}/`);
  for (let i = 1; ; i++) { const name = i === 1 ? base : `${base}-${i}`; if (!taken(name)) return name; }
}

/** Route a loopback listener through Tailscale Serve (HTTPS, tailnet only); returns its public URL. */
async function exposeWithTailscaleServe(listener: Listener): Promise<string | null> {
  const prefix = normalizePrefix(listener.prefix);
  const existing = await detectTailscaleServe(listener.port, prefix);
  if (existing.funnel) {
    console.error("Tailscale Funnel is on for this machine, so a Serve route here would be public, not tailnet-only. Not exposing it.\n  Turn Funnel off (tailscale funnel reset), then rech share again.");
    return null;
  }
  if (existing.routeUrl) return existing.routeUrl;
  const binary = tailscaleBinary();
  if (!binary) return null;
  const mount = prefix === "/" ? "/" : prefix.slice(0, -1);
  const args = ["serve", "--bg", `--set-path=${mount}`, `http://127.0.0.1:${listener.port}${mount === "/" ? "" : mount}`];
  console.error(`Running: tailscale ${args.join(" ")}`);
  const proc = Bun.spawn([binary, ...args], { env: TAILSCALE_ENV, stdout: "ignore", stderr: "inherit", windowsHide: true });
  if (await proc.exited !== 0) {
    console.error(`tailscale serve failed. Run it yourself, then rech share again:\n  tailscale ${args.join(" ")}`);
    return null;
  }
  return (await detectTailscaleServe(listener.port, prefix)).routeUrl;
}

/** The daemon reloads listeners.json about every second: wait (up to ~5s) until this listener answers. */
async function waitForListener(listener: Listener): Promise<boolean> {
  const url = `http://${listener.key}@${listenerAddress(listener)}${normalizePrefix(listener.prefix)}`;
  for (let i = 0; i < 20; i++) {
    if (await fetch(serviceUrl(url, "ping"), { headers: { Authorization: `Bearer ${listener.key}` }, signal: AbortSignal.timeout(1000) }).then(r => r.ok).catch(() => false)) return true;
    await Bun.sleep(250);
  }
  return false;
}

/**
 * Ask how other machines will reach a link: "tailscale-serve", a detected network address
 * (plain HTTP), "127.0.0.1" for the user's own proxy, or `extra` choices; null when cancelled.
 */
async function askReachability(question: string, extra: { label: string; value: string }[] = []): Promise<string | null> {
  const serve = !!tailscaleBinary();
  // With Tailscale Serve on offer, a plain-HTTP Tailscale IP would only be a worse duplicate.
  const networks = (await detectListenChoices()).filter(c => c.kind !== "local" && !(serve && c.kind === "tailscale"));
  return promptChoice(question, [
    ...(serve ? [{ label: "Tailscale: HTTPS, only your tailnet", value: "tailscale-serve" }] : []),
    ...networks.map(c => ({ label: `${c.label.split(" — ")[0]} network: http://${c.address}, plain HTTP`, value: c.address })),
    { label: "My own reverse proxy", value: "127.0.0.1" },
    ...extra,
  ], 0);
}

/**
 * Give one profile its own link. In a terminal, ask how the other machines will reach it
 * (Tailscale Serve, a detected network, or the user's own proxy); without one, create a
 * loopback link, like `rech share a b`.
 */
async function shareNewLink(profile: string, opts: { local?: boolean; save?: boolean }): Promise<void> {
  const served = tailscaleBinary() ? (await detectTailscaleServe(0, "/")).mounts : [];
  const name = uniqueShareName(profileSlug(profile), (await requireListeners()).listeners, served);
  let host = "127.0.0.1", tailscaleServe = false;
  if (isInteractive()) {
    const how = await askReachability(`How will your other machines reach it?`);
    if (!how) throw new Error("Cancelled; nothing shared.");
    tailscaleServe = how === "tailscale-serve";
    host = tailscaleServe ? "127.0.0.1" : how;
  }
  return shareSet([profile], { ...opts, host, tailscaleServe, defaultName: name, prefix: `/rechrome/${name}/`, again: `rech share ${JSON.stringify(profile)}` });
}

/** A scoped listener's full link (contains its key): its public URL when recorded, else its own address. */
export function listenerLink(listener: Listener, local = false): string {
  const profiles = listener.profiles as string[];
  const only = profiles.length === 1 ? `?profile=${encodeURIComponent(profiles[0])}` : "";
  const direct = `http://${listener.key}@${listenerAddress(listener)}${normalizePrefix(listener.prefix)}${only}`;
  return listener.publicUrl && !local ? rebaseConnectionUrl(listener.publicUrl, direct) : registeredProfileUrl(direct);
}

/** The links already handed out (stderr: stdout stays the one URL this command prints). */
function printExistingLinks(listeners: Listener[], local = false): void {
  const scoped = listeners.filter(l => l.profiles !== "*" && l.profiles.length);
  if (!scoped.length) return;
  console.error("Already shared (secret links):");
  for (const l of scoped) {
    console.error(`  ${l.name}: ${(l.profiles as string[]).join(", ")}${!l.publicUrl && isLoopback(l.host) ? "   (this machine only: no proxy recorded)" : ""}`);
    console.error(`    ${listenerLink(l, local)}`);
  }
  console.error("");
}

async function printProfileUri(selector?: string, listener?: string, opts: { local?: boolean; save?: boolean; all?: boolean } = {}): Promise<void> {
  if (opts.all) {
    if (selector) throw new Error("Pass a profile or --all, not both.");
    return shareAll({ listener, local: opts.local, save: opts.save });
  }
  const url = process.env[ENV_KEY];
  const interactive = isInteractive();
  const registry = await readTokenRegistry();
  const cache = await readChromeProfileCache();
  warnIfProfileNamesUnavailable(cache);
  const cancelled = () => new Error("Cancelled; nothing shared.");
  let config = await readListeners();
  const current = resolveEffectiveProfile(url ? parseUrl(url).profileDirectory : undefined);
  const sharedOn = (key: string) => ((config?.listeners ?? []).filter(l => l.profiles !== "*" && (l.profiles as string[]).includes(key))).map(l => l.name);
  // Chrome profiles rech doesn't manage yet are listed too; picking one runs setup for it first.
  const SETUP = "\0setup:";
  const pickProfile = async (question: string, choices = [
    ...registeredProfileChoices(registry, cache).map(c => {
      const on = sharedOn(c.value);
      return on.length ? { ...c, label: `${c.label}  (shared: ${on.join(", ")})` } : c;
    }),
    ...unregisteredChromeProfiles(registry, cache).map(([dir, info]) => ({
      label: `${[...new Set([info.name, info.user_name].filter(Boolean))].join(" · ") || dir}  [${dir}]  (not set up: runs rech setup)`,
      value: `${SETUP}${dir}`,
    })),
  ]) => {
    const def = Math.max(0, choices.findIndex(c => c.value === current || registry[c.value]?.profileDir === current));
    const picked = (await promptChoice(question, choices, def)) ?? (() => { throw cancelled(); })();
    if (!picked.startsWith(SETUP)) return picked;
    const dir = picked.slice(SETUP.length);
    console.error(`[rech] ${dir} isn't set up yet; running rech setup --profile ${JSON.stringify(dir)} first.`);
    await setup({ profile: dir, skipShare: true });
    const after = await readTokenRegistry();
    const key = unregisteredChromeProfiles(after, { [dir]: {} }).length ? undefined : canonicalProfileKeys(after).find(k => after[k].profileDir === dir);
    if (process.exitCode || !key) throw new Error(`Setup didn't register ${dir}; nothing shared. Retry with: rech setup --profile ${JSON.stringify(dir)}`);
    Object.assign(registry, after);
    config = await readListeners(); // setup may have added a listener: never write back a stale copy
    return key;
  };
  let shownLinks = false;
  if (!selector) {
    // No profile given: show what is already shared, then ask, defaulting to the current one
    // (?profile= in the URL, else PLAYWRIGHT_MCP_PROFILE_DIRECTORY).
    if (interactive && Object.keys(registry).length) {
      printExistingLinks(config?.listeners ?? [], opts.local);
      shownLinks = true;
      selector = await pickProfile("Share which profile?");
    }
    else {
      selector = current;
      if (!selector) throw new Error("No current profile to share. Name one: rech share <profile>   (see rech profile; rech share ls lists what is shared)");
      console.error(`[rech] sharing the current profile: ${selector}`);
    }
  }
  // A configured remote profile may not exist in this machine's local registry.
  let profile: string;
  if (url && parseUrl(url).profileDirectory === selector && !listener) profile = selector;
  else {
    try { profile = (await resolveGlobalProfile(registry, cache, selector)).email; }
    catch (error) {
      if (!interactive || !(error instanceof Error)) throw error;
      if (error instanceof AmbiguousProfileError) {
        const choice = await pickProfile(`"${selector}" matches several profiles. Which one?`,
          error.candidates.map(c => ({ label: c.label, value: c.id.replace(/^(chrome|registry):/, "") })));
        profile = (await resolveGlobalProfile(registry, cache, choice)).email;
      } else if (/does not match/.test(error.message)) {
        profile = (await resolveGlobalProfile(registry, cache, await pickProfile(`No profile matches "${selector}". Share which one?`))).email;
      } else throw error;
    }
  }
  // On a host, in a terminal, with no listener named: tick the transports for a new share (the
  // links already handed out are listed first). --save/--local keep the listener-link flow.
  if (interactive && config && !listener && !opts.save && !opts.local) {
    if (!shownLinks) printExistingLinks(config.listeners, opts.local);
    return shareNew([profile], {});
  }
  const listeners = config?.listeners ?? [];
  // On a host, share through a scoped listener by default, never the management key.
  if (!listener && config) {
    try { listener = chooseShareListener(profile, listeners); }
    catch (error) {
      if (!(error instanceof ShareListenerError)) throw error;
      // Not shared yet: give it its own link rather than stopping with instructions.
      // No default transport: without a terminal, say how to pick one.
      if (!interactive) { if (error.kind === "none") throw noTransportError(profile); throw error; }
      const describe = (l: Listener) => `${l.name}  ${l.publicUrl ?? `${listenerAddress(l)}${normalizePrefix(l.prefix)}`}`;
      if (error.kind === "several") {
        listener = (await promptChoice(`"${profile}" is on several listeners. Share through which?`, error.listeners.map(l => ({ label: describe(l), value: l.name })))) ?? undefined;
        if (!listener) throw cancelled();
      } else {
        // Keep going until there is a URL (or the user cancels): a new link of its own is the
        // default, since allowing it on an existing listener hands it to that listener's key holders.
        const NEW_LINK = "\0new";
        const target = error.listeners.length ? await promptChoice(`${profile} isn't shared yet.`, [
          { label: "Create a new link for it", value: NEW_LINK as string | null },
          ...error.listeners.map(l => ({ label: `Add it to link "${l.name}" (its existing key)`, value: l.name as string | null })),
          { label: "Cancel", value: null },
        ], 0) : NEW_LINK;
        if (!target) throw cancelled();
        if (target === NEW_LINK) return shareNewLink(profile, opts);
        allowProfiles(config, target, [profile]);
        await writeListeners(config);
        console.error(`[rech] allowed "${profile}" on ${target}`);
        listener = target;
      }
    }
  }
  const chosen = listeners.find(l => l.name === listener);
  if (chosen?.profiles === "*")
    throw new Error(`"${listener}" is the local management listener: its key controls every profile and allows eval and file access, so it is never shared. Share through a scoped listener: rech share <profile>, or rech share --all.`);
  if (chosen && chosen.profiles.length > 1)
    console.error(`[rech] note: this link's key works for every profile on listener "${chosen.name}" (${chosen.profiles.join(", ")}); ?profile= only picks the default. For a one-profile link, give that profile its own listener.`);
  let uri = profileConnectionUri(profile, url, listeners, listener);
  // Prefer where a proxy exposes the listener, when it has been recorded.
  // A link whose proxy was set up by hand since (e.g. after `tailscale serve` failed here):
  // record the tailnet-only route so this and later shares print it.
  const pending = listeners.find(l => l.key === parseUrl(uri).key);
  if (config && pending && pending.profiles !== "*" && !pending.publicUrl && isLoopback(pending.host) && tailscaleBinary()) {
    const serve = await detectTailscaleServe(pending.port, normalizePrefix(pending.prefix));
    if (serve.routeUrl && !serve.funnel) { pending.publicUrl = serve.routeUrl; await writeListeners(config); }
  }
  // Still only reachable from this machine (no proxy recorded or detected): a link like that is
  // useless to hand out, so ask how other machines reach it, or say how to expose it.
  if (config && pending && pending.profiles !== "*" && !pending.publicUrl && isLoopback(pending.host) && !opts.local) {
    const steps = () => { for (const line of listenerNextSteps(pending, profile)) console.error(line); };
    if (!interactive) {
      console.error(`[rech] this link only works on this machine: listener "${pending.name}" is on ${listenerAddress(pending)} and no proxy is recorded.`);
      steps();
    } else {
      const KEEP = "\0keep";
      const how = await askReachability(`Link "${pending.name}" only works on this machine (${listenerAddress(pending)}). How will your other machines reach it?`,
        [{ label: "Nothing: keep it on this machine", value: KEEP }]);
      if (!how) throw cancelled();
      if (how === "tailscale-serve") {
        const routeUrl = await exposeWithTailscaleServe(pending);
        if (routeUrl) { pending.publicUrl = routeUrl; await writeListeners(config); }
      } else if (how === "127.0.0.1") steps();
      else if (how !== KEEP) {
        // Same key and prefix, now bound on that network; links already handed out change host.
        pending.host = how;
        await writeListeners(config);
        if (!(await waitForListener(pending))) console.error(`[rech] warning: listener "${pending.name}" is not answering on ${listenerAddress(pending)} yet; check the daemon with rech status.`);
        uri = profileConnectionUri(profile, undefined, config.listeners, pending.name);
      }
    }
  }
  const publicUrl = pending?.publicUrl;
  if (publicUrl && !opts.local) uri = rebaseConnectionUrl(publicUrl, uri);
  console.log(uri);
  if (opts.save) { const saved = await saveProjectUrl(uri); console.error(`Saved RECHROME_URL to ${saved}`); await warnSecretFile(saved); }
}

export function sandboxConnectionWarning(env: Record<string, string | undefined> = process.env): string | null {
  if (env.CODEX_SANDBOX_NETWORK_DISABLED !== "1" && !env.CODEX_SANDBOX) return null;
  return "[rech] warning: running inside a sandbox; network restrictions may block access to the rechrome daemon, even on localhost. " +
    "Retry this command outside the sandbox (with approval in your coding agent). " +
    "If it still fails, check that the daemon is running and the host/port are correct.";
}

/**
 * Is RECHROME_URL this machine's own daemon? True when its key is one of our listeners (or,
 * before listeners.json existed, when it points at loopback and profiles are registered here). A remote daemon resolves
 * profiles itself, and must never receive this machine's own extension tokens.
 */
export async function isLocalDaemon(url: string): Promise<boolean> {
  // A WebRTC bridge is on loopback but always leads to another machine.
  if (bridgedUrls.has(url)) return false;
  const { key, host } = parseUrl(url);
  const config = await readListeners().catch(() => null);
  // Before listeners.json existed, a local install pointed at loopback and had its own registry;
  // a fresh client (no registry) talking to a tunnelled loopback port is still remote.
  if (!config) return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host) && Object.keys(await readTokenRegistry().catch(() => ({}))).length > 0;
  return !!key && config.listeners.some(l => l.key === key);
}

/** For a remote daemon: only what the URL itself carries, plus the profile selector (not secret). */
export function remoteClientEnv(url: string, profile?: string): Record<string, string> {
  const { extensionId, extensionToken, userDataDir, loadExtension } = parseUrl(url);
  return Object.fromEntries(Object.entries({
    PLAYWRIGHT_MCP_EXTENSION_ID: extensionId, PLAYWRIGHT_MCP_EXTENSION_TOKEN: extensionToken,
    PLAYWRIGHT_MCP_PROFILE_DIRECTORY: profile, PLAYWRIGHT_MCP_USER_DATA_DIR: userDataDir, PLAYWRIGHT_MCP_LOAD_EXTENSION: loadExtension,
  }).filter(([, v]) => typeof v === "string" && v)) as Record<string, string>;
}

/** Which computer was asked for (computers.ts), for this computer's own daemon. */
let chosen: On | undefined;
/** Nothing said where: a file with this computer's address only means that setup has run. The daemon may choose then, for a program. */
let isUnsaid = false;

/**
 * `--on <name>`, then RECH_ON. An exported RECHROME_URL means this computer: the daemon only wants to know that when there
 * are others.
 */
function chosenComputer(option: string | undefined): On | undefined {
  const setting = process.env.RECH_ON?.trim();
  if (option) return { computer: option, from: "option" };
  if (setting) return { computer: setting, from: "setting" };
  return hasComputers() ? { computer: "here", from: "address" } : undefined;
}

async function callServe(
  url: string,
  args: string[],
  overrideEnv?: Record<string, string>,
  precomputedIdentity?: { key: string; label: string; profile?: string },
  throwOnFailure = false,
  upload?: UploadPayload,
  secret?: string,
  foreground = false,
  wake?: { url: string; focus: boolean; profile: string | undefined; localEnv?: Record<string, string> },
): Promise<{ status: number; stdout: string; stderr: string; files?: string[]; existingSession?: boolean; startedAtUrl?: boolean; secretOut?: string; audioOut?: unknown; audioStream?: unknown; notReplayed?: boolean; computer?: string; advice?: string }> {
  const { key, host, port, protocol, extensionId, extensionToken, profileDirectory, userDataDir, loadExtension } = parseUrl(url);
  // Reuse the caller's identity when provided — computing it shells out to `git` several times,
  // and run() has already done so for its log line. Recomputing here would double those git
  // spawns (and, on Windows, the console-window flashes) on every `rech open`.
  const identity = precomputedIdentity ?? await getClientIdentity();
  // A global `--profile` override must win for the session key too: the daemon hashes
  // identity.profile into the session id, so without this, `rech --profile other open` would
  // reuse the default profile's session (and its browser) instead of opening its own.
  // A settings reload between wake's requests must not change the session
  // under its cached profile, even if no profile was selected at the start.
  const effectiveProfile = wake ? wake.profile : overrideEnv?.["PLAYWRIGHT_MCP_PROFILE_DIRECTORY"] || resolveEffectiveProfile(profileDirectory);
  if (wake || effectiveProfile) identity.profile = effectiveProfile;
  const isLocal = await isLocalDaemon(url);
  // Whether it is a person, who has to see the page, only this side knows (`comesToFront`).
  // wake --focus brings the tab forward after confirmation, but the same
  // foreground placement rule applies when choosing where the session starts.
  const command = commandWordFirst(splitSessionArgs(args).args)[0];
  const initialUrl = command === "open" ? wake?.url : undefined;
  const balance = isUnsaid && isLocal && !foreground && !wake?.focus && command === "open";
  // One wake can take several round trips. Reuse its profile lookup only
  // after confirming the destination is still our own daemon.
  const env = isLocal
    ? wake?.localEnv ?? { ...(await getClientEnv({ extensionId, extensionToken, profileDirectory: effectiveProfile, userDataDir, loadExtension })), ...overrideEnv }
    : { ...remoteClientEnv(url, effectiveProfile), ...overrideEnv };
  const runTimeoutMs = 70_000 + recordHoldMs(args);
  const runBody = JSON.stringify({ args, identity: { key: identity.key, label: identity.label, profile: identity.profile }, env, ...(upload ? { upload } : {}), ...(secret ? { secret } : {}), ...(foreground ? { foreground } : {}), ...(initialUrl ? { initialUrl } : {}), ...(wake && command === "tab-new" ? { wake: true } : {}), ...(chosen ? { on: chosen } : {}), ...(balance ? { balance } : {}), ...versionFields(rechromeVersion()) });
  const runHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
  const webrtcTarget = webrtcTargets.get(url);
  if (!webrtcTarget) await waitForRestart(host); // that one is a daemon elsewhere, behind this machine's bridge
  const doFetch = async (): Promise<Response> => {
    if (process.env.RECH_NO_CLIENT_DAEMON !== "1") {
      const answer = await sendViaClientDaemon(selfCommand(), {
        url: serviceUrl(url, "run"),
        method: "POST",
        headers: runHeaders,
        body: runBody,
        args,
        ...(webrtcTarget ? { webrtc: { ...webrtcTarget, path: "/run" } } : {}),
        timeoutMs: runTimeoutMs,
      });
      if (answer) return answer;
      // The helper never got the command, so it goes directly.
    }
    return fetch(serviceUrl(url, "run"), {
      method: "POST",
      headers: runHeaders,
      // dataDir is a client-local path; the daemon (possibly remote) only needs the session identity.
      // `secret` (fill-secret only) rides in its own field so it is never part of the logged args.
      body: runBody,
      // A timed `record --seconds N` holds the request for N seconds before it answers.
      signal: AbortSignal.timeout(runTimeoutMs),
    });
  };
  const first = await doFetch().catch(error => error as Error & { code?: string });
  const sent = !webrtcTarget && await wasRefused(first) && await waitForRestart(host) ? doFetch() : first instanceof Response ? Promise.resolve(first) : Promise.reject(first);
  const res = await sent.catch(async (e) => {
    const sent = !neverSent(e);
    if (throwOnFailure) throw new Error(sent ? "The rechrome daemon did not answer. The command may have run." : "Cannot reach the rechrome daemon. Check that it is running.");
    console.error(`[rech] ${e.message}`);
    if (sent) console.error(MAY_HAVE_RUN);
    const sandboxWarning = sandboxConnectionWarning();
    if (sandboxWarning) console.error(sandboxWarning);
    const dnsResult = await import("dns/promises").then(m => m.lookup(host)).catch(() => null);
    if (!dnsResult) {
      console.error(`[rech] rech-client\n  -x: DNS failed -> ${host}[unknown] -> rech-server[unknown]`);
    } else {
      const tcpOk = await new Promise<boolean>(resolve => {
        import("net").then(({ createConnection }) => {
          const s = createConnection({ host, port: Number(port), timeout: 3000 });
          s.on("connect", () => { s.destroy(); resolve(true); });
          s.on("error", () => resolve(false));
          s.on("timeout", () => { s.destroy(); resolve(false); });
        });
      });
      if (tcpOk) {
        console.error(`[rech] rech-client -> ${host}:${port}\n  -x: connection refused -> rech-server[unknown]`);
      } else {
        console.error(`[rech] rech-client -> ${host}(${dnsResult.address})\n  -x: port ${port} unreachable -> rech-server[unknown]`);
      }
    }
    process.exit(1);
  });
  if (res.status === 401) {
    const stale = await localStaleLinkHint(url);
    if (throwOnFailure) throw new Error(stale ? `The daemon rejected this link's key: ${stale}` : "The daemon rejected its connection key. Run setup again to refresh it.");
    console.error(`[rech] rech-client -> rech-server[ok]\n  -x: bearer key rejected (used: ${key.slice(0, 4)}...) -> playwright[unknown]${stale ? `\n  ${stale}` : ""}`);
    process.exit(1);
  }
  const text = await res.text().catch(error => { throw new Error(`${error.message}\n${MAY_HAVE_RUN}`); });
  let answer: any;
  try {
    answer = JSON.parse(text);
  } catch {
    // Not the daemon answering, e.g. a reverse proxy's 404 because the URL's path prefix is wrong.
    let detail = `HTTP ${res.status} from ${serviceUrl(url, "run")} is not a rechrome daemon response: ${text.slice(0, 200).trim()}`;
    if (res.status === 502 || res.status === 503 || res.status === 504)
      detail += `\n  The proxy is up but nothing answers behind it: this link's listener was likely removed or moved. Ask its owner for a fresh link (\`rech share\`), then \`rechrome connect <link>\`.`;
    const stale = await localStaleLinkHint(url);
    if (stale) detail += `\n  ${stale}`;
    if (throwOnFailure) throw new Error(detail);
    console.error(`[rech] rech-client -> ${serviceUrl(url, "run")}\n  -x: ${detail}`);
    process.exit(1);
  }
  await noteDaemonVersion(url, answer);
  return answer;
}

// ---- the daemon's version (peer-version.ts) ------------------------------------------------------

/** What this CLI has said about daemons of another version: one line per daemon and pair of
 *  versions, so each is said once. rs/src/peer.rs reads and writes the same file. */
export const VERSION_NOTICES = join(RECH_DIR, "version-notices.txt");
const noticesSaid = new Set<string>();

/** Print `notice` unless the same was said before (`key`: the daemon and both versions). */
export function sayOnce(key: string, notice: string | null, file = VERSION_NOTICES): void {
  if (!notice || noticesSaid.has(key)) return;
  noticesSaid.add(key);
  let lines: string[] = [];
  try { if (statSync(file).isFile()) lines = readFileSync(file, "utf8").split("\n").filter(Boolean); } catch { /* none yet */ }
  if (lines.includes(key)) return;
  console.error(notice);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, [...lines, key].slice(-32).join("\n") + "\n", { mode: 0o600 });
  } catch { /* said this time; maybe again next time */ }
}

/** How to restart this machine's daemon, for the notices. */
function restartCommand(): string {
  let manager = "oxmgr";
  try { manager = daemonManager().id; } catch { /* neither on PATH: the usual one */ }
  return `${manager} restart ${PM_PROCESS_NAME}`;
}

/** Where the daemon behind `url` runs, for a notice, and the key it is remembered by. */
async function daemonPlace(url: string): Promise<{ key: string; place: DaemonPlace }> {
  const { host, port } = parseUrl(url);
  const target = webrtcTargets.get(url);
  if (target) return { key: `webrtc:${roomOf(target.token)}`, place: { local: false, where: `of this share (WebRTC via ${new URL(target.signal).host})` } };
  if (await isLocalDaemon(url)) return { key: `${host}:${port}`, place: { local: true, restart: restartCommand() } };
  return { key: `${host}:${port}`, place: { local: false, where: `at ${host}:${port}` } };
}

/** The version a daemon says it starts at the next quiet moment. */
const restartsInto = (answer: unknown): string | undefined => peerVersionOf({ version: (answer as { restarts?: unknown } | null)?.restarts }).version;

/** After a daemon's answer: if it runs another rechrome, say so once, and how to bring them in line. */
async function noteDaemonVersion(url: string, answer: unknown): Promise<void> {
  const daemon = peerVersionOf(answer), ours = rechromeVersion();
  if (!daemon.version || !versionOrder(daemon, ours)) return;
  // It starts the version installed on its machine by itself (serve.ts restartWhenQuiet).
  if (versionOrder(daemon, ours) < 0 && (compareVersions(restartsInto(answer) ?? "", ours) ?? -1) >= 0) return;
  const { key, place } = await daemonPlace(url);
  sayOnce(`${key} ${daemon.version} ${ours}`, daemonVersionNotice(daemon, ours, place));
}

/** A version for a listing: as given, marked when it is older than this rech. */
export function versionCell(version: string | undefined | null, ours = rechromeVersion()): string {
  if (!version) return "-";
  return isOlder({ version }, ours) ? `${version} (older)` : version;
}

/** Only an attended guide can request another bridge probe. */
export function setupBridgeCanRetry(interactive: boolean, hasGuide: boolean, yes: boolean): boolean {
  return interactive && hasGuide && !yes;
}

/** Whether the extension may have refused the token. Its page says "Invalid token", but the daemon only hears no answer. */
export const mayBeWrongToken = (bridgeError: string): boolean => /Extension connection timeout|Invalid token/i.test(bridgeError);

/** Probe only the temporary setup session; always release it, including on transport errors. */
export async function probeSetupBridge(
  url: string,
  session: string,
  env: Record<string, string>,
  identity: { key: string; label: string; profile?: string },
  run: typeof callServe = callServe,
  /** Looks at something that is only there while a session is open. It can't make the probe fail. */
  whileOpen?: () => Promise<unknown>,
): Promise<Awaited<ReturnType<typeof callServe>>> {
  try {
    // The bundled CLI has no --wait option. about:blank needs no page-load override.
    const probe = await run(url, [`-s=${session}`, "open", "about:blank"], env, identity, true);
    if (probe.status === 0) await whileOpen?.().catch(() => {});
    return probe;
  } finally {
    // Never claim or close an existing worktree session, or mask the probe error with cleanup errors.
    await run(url, [`-s=${session}`, "close"], env, identity, true).catch(() => {});
  }
}

export function normalizeCommandArgs(args: string[]): string[] {
  const all = commandFirst(args);
  let lead = 0;
  while (all[lead]?.startsWith("-s=")) lead++;
  // `-s=a list` stays the CLI's own list.
  const normalized = lead ? all.slice(lead) : all;
  if (!lead && (normalized[0] === "tabs" || normalized[0] === "list")) normalized[0] = "tab-list";
  // `rech open hello.com`: profile-scoped listeners accept only HTTP(S)/about:blank targets, so
  // give a bare host an https:// scheme the way a browser address bar would.
  if (["open", "goto", "tab-new"].includes(normalized[0])) {
    // The target is the first positional. A token after a `--flag` without `=` is that flag's
    // value (`open --profile my-profile url`), unless the flag is a known boolean.
    const i = operandIndex(normalized);
    if (i > 0) normalized[i] = withDefaultScheme(normalized[i]!);
  }
  return lead ? [...all.slice(0, lead), ...normalized] : normalized;
}

/** `hello.com` -> `https://hello.com`, `localhost:3000` -> `http://localhost:3000`; URLs with a scheme and paths are unchanged. */
export function withDefaultScheme(target: string): string {
  if (/^[./\\~]/.test(target) || /^[a-z]:[\\/]/i.test(target)) return target; // a file path, not a host
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[^/:]+:\d+(\/|$|[?#])/.test(target)) return target;
  // Loopback by exact hostname: `localhost.example.com` / `127.example.com` are public hosts.
  const host = (target.match(/^(\[[^\]]*\]|[^/:?#]*)/)?.[1] ?? "").toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
  return loopback ? `http://${target}` : `https://${target}`;
}

const WAKE_USAGE = `Usage: rech wake [--focus] <url>
  Select this session's tab at the exact URL without reloading it, or open a new tab.
  Starts the session if needed. Only --focus brings the tab to the front.`;

export function parseWakeArgs(args: readonly string[]): { url: string; focus: boolean } {
  let focus = false, literal = false, target: string | undefined;
  for (const arg of args.slice(1)) {
    if (!literal && arg === "--") { literal = true; continue; }
    if (!literal && arg === "--focus" && !focus) { focus = true; continue; }
    if ((!literal && arg.startsWith("-")) || target !== undefined) throw new Error("wake takes one URL and an optional --focus");
    target = arg;
  }
  if (!target?.trim()) throw new Error("wake needs a URL");
  const url = URL.parse(withDefaultScheme(target.trim()));
  if (!url || (!["http:", "https:", "file:"].includes(url.protocol) && url.href !== "about:blank"))
    throw new Error("wake needs an HTTP(S) or file URL, or about:blank");
  return { url: url.href, focus };
}

/** The CLI doesn't escape ]( in a title or a URL. Never guess which one it meant. */
export function wakeTab(list: string, url: string, currentOnly = false): number | undefined {
  let first: number | undefined;
  for (const line of list.split(/\r?\n/)) {
    const row = /^- (\d+): (\(current\) )?\[/.exec(line);
    const at = line.indexOf("](");
    if (!row || at < 0 || at !== line.lastIndexOf("](")) continue;
    if (line.slice(at + 2).replace(/ \[isolatedContext: .*\]$/, "") !== url + ")") continue;
    const index = Number(row[1]);
    if (row[2]) return index;
    first ??= index;
  }
  return currentOnly ? undefined : first;
}

const missingSession = /^(?:the )?browser '[^'\r\n]*' is not open\b/im;
type ServeReply = Awaited<ReturnType<typeof callServe>>;

/** All operations stay on one session, including when the daemon predates wake. */
async function wakeInSession(
  { url, focus }: ReturnType<typeof parseWakeArgs>,
  send: (...command: string[]) => Promise<ServeReply>,
  keep: (reply: ServeReply, full?: boolean) => Promise<void>,
): Promise<ServeReply> {
  let list = await send("tab-list");
  if (list.status !== 0 && !list.notReplayed && !listsTabs(list.stdout ?? "") && (missingSession.test(list.stdout) || missingSession.test(list.stderr))) {
    // initialUrl is used only at startup. An older daemon sees a bare open,
    // so any lost tabs come back where they were, even with that daemon.
    await keep({ ...list, stdout: "", stderr: "" });
    const open = await send("open");
    if (open.status !== 0) return open;
    if (open.startedAtUrl) {
      if (!focus) return open;
      await keep(open, true);
      return send("focus", "0");
    }
    await keep(open);
    list = await send("tab-list");
  }
  if (list.status !== 0) return list;
  const tabs = list.stdout ?? "";
  if (!listsTabs(tabs) && !/^No open tabs\./m.test(tabs))
    return { ...list, status: 1, stderr: "[rech] wake could not read this session's tab list. Run rech tab-list to check it.\n" };
  // The listing already confirms the selection. Return it intact, including
  // events and downloads. A foreground request still rechecks before focus.
  if (!focus && wakeTab(tabs, url, true) !== undefined) return list;
  await keep(list);
  const index = wakeTab(tabs, url);
  const selected = index === undefined ? await send("tab-new", url) : await send("tab-select", String(index));
  if (selected.status !== 0) return selected;
  // An index can shift before tab-select. Check its reply, and name the tab
  // explicitly when focusing, since another command can change the current tab.
  const target = index === undefined ? /^- (\d+): \(current\) \[/m.exec(selected.stdout)?.[1] : wakeTab(selected.stdout ?? "", url, true);
  if ((focus || index !== undefined) && target === undefined)
    return { ...selected, status: 1, stderr: (selected.stderr ?? "") + "[rech] wake could not confirm the selected URL. Check rech tab-list.\n" };
  if (!focus) return selected;
  // Explicit focus reports an error if it fails, including over another computer.
  await keep(selected, true);
  return send("focus", String(target));
}

// Pull a global `--profile <val>` / `--profile=<val>` out of the leading flags of an argv.
// Only flags before the first positional (the playwright subcommand) are rech globals — a
// --profile at/after the subcommand belongs to the forwarded CLI (e.g. playwright-cli's own
// `open --profile <dir>`, a user-data-dir path) and must pass through untouched. Throws on a
// missing value; accepts multiple occurrences (last one wins).
/**
 * `rech [--profile X] [--on Y] [--isolate[=<name>]] pw <args>` forwards <args> to playwright-cli verbatim, so
 * `rech pw --version` or `rech pw status` reach playwright instead of rech. `--` works the
 * same after a rech flag (`rech --profile X -- status`); a bare leading `--` cannot, because
 * Bun consumes the `--` right after the script path. The separator counts only when
 * everything before it is a rech global flag; otherwise it belongs to the playwright command
 * (`rech open -- x`). Returns its index, or -1.
 */
export function rechSeparatorIndex(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--" || a === "pw" || a === "playwright") return i;
    if (a === "--profile" || a === "--on") { i++; continue; }
    if (a.startsWith("--profile=") || a.startsWith("--on=") || a === "--isolate" || a === "--isolated" || /^--isolated?=/.test(a)) continue;
    return -1;
  }
  return -1;
}

/** Prefix of a named isolated session (`--isolate=<name>` -> `-s=iso_<name>`); `_` keeps it out of the iso-<hex> reaper. */
export const NAMED_ISO_PREFIX = "iso_";

/**
 * Turn rech's `--isolate` / `--isolate=<name>` into a session flag. Bare `--isolate` is a
 * throwaway `-s=iso-<random>` (reaped when idle); `--isolate=<name>` is the persistent
 * `-s=iso_<name>`, reused by later commands with the same name until `rech session close <name>`.
 */
export function applyIsolateArg(args: string[]): string[] {
  const end = args.indexOf("--");
  if (end >= 0 && ["type","fill","paste"].includes(args.slice(0,end).find(a => !a.startsWith("-")) ?? "")) return [...applyIsolateArg(args.slice(0,end)), ...args.slice(end)];
  const idx = args.findIndex(a => a === "--isolate" || a === "--isolated" || /^--isolated?=/.test(a));
  if (idx === -1) return args;
  const flag = args[idx];
  const rest = args.filter((_, i) => i !== idx);
  if (!flag.includes("=")) return [...rest, `-s=iso-${randomBytes(8).toString("hex")}`];
  const name = flag.slice(flag.indexOf("=") + 1);
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(name)) throw new Error(`--isolate=<name> takes 1-60 letters, digits, '-' or '_' (got "${name}")`);
  if (rest.some(a => a.startsWith("-s="))) throw new Error("Pass --isolate=<name> or -s=<session>, not both.");
  return [...rest, `-s=${NAMED_ISO_PREFIX}${name}`];
}

/** rechrome's own version, from the package.json shipped next to this file. */
export function rechromeVersion(): string {
  try { return JSON.parse(readFileSync(join(import.meta.dir, "package.json"), "utf8")).version ?? "unknown"; }
  catch { return "unknown"; }
}

export function extractGlobalProfileArg(args: string[]): { args: string[]; selector?: string } {
  const { args: rest, value } = takeLeadingOption(args, "--profile", "you@gmail.com");
  return { args: rest, selector: value };
}

/** `--on <computer>`, by the same rule: only in front of the command. */
export function extractOnArg(args: string[]): { args: string[]; on?: string } {
  const { args: rest, value } = takeLeadingOption(args, "--on", "desk");
  if (value !== undefined && !/^[a-z0-9][a-z0-9_-]{0,30}$/i.test(value)) throw new Error(`--on takes a computer's name, as \`rech computer\` shows it, or here (got "${value}")`);
  return { args: rest, on: value };
}

function takeLeadingOption(args: string[], option: string, example: string): { args: string[]; value?: string } {
  const rest = [...args], missing = `${option} requires a value (e.g. ${option} ${example})`;
  let found: string | undefined;
  for (let i = 0; i < rest.length && rest[i].startsWith("-"); i++) {
    const a = rest[i];
    if (a === option) {
      const value = rest[i + 1];
      if (!value || value.startsWith("--")) throw new Error(missing);
      found = value;
      rest.splice(i, 2);
      i--;
    } else if (a.startsWith(`${option}=`)) {
      found = a.slice(option.length + 1);
      if (!found) throw new Error(missing);
      rest.splice(i, 1);
      i--;
    } else if (["--profile", "--on"].includes(a)) i++; // the other one's value is no command
  }
  return { args: rest, value: found };
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

/** What to do when no RECHROME_URL is configured: set up here, or connect to another machine. */
export function notConnectedMessage(): string {
  return [
    `rech: not connected to a rechrome daemon (${ENV_KEY} is not set).`,
    `  On the machine with Chrome:   rech setup`,
    `  On another machine:           rech connect '<URL printed by \`rech share\` on that machine>'`,
  ].join("\n");
}

/**
 * When playwright-cli rejects a command, replace its own usage dump with a rech-branded hint.
 * Candidates are rech's commands plus the browser commands listed in that usage text, so the
 * suggestion stays current without a hardcoded list. Returns null for any other output.
 */
export function unknownCommandHint(output: string, rechCommands: Iterable<string> = RECH_COMMANDS): string | null {
  const unknown = output.match(/^Unknown command: (\S+)/m)?.[1];
  if (!unknown) return null;
  const browser = [...output.matchAll(/^ {2}([a-z][a-z0-9-]+) /gm)].map(m => m[1]);
  const candidates = [...new Set([...rechCommands, "audio", "focus", "wake", ...browser])];
  const scored = candidates.map(c => ({ c, d: editDistance(unknown.toLowerCase(), c) })).sort((x, y) => x.d - y.d);
  const best = scored[0] && scored[0].d <= Math.max(1, Math.floor(unknown.length / 3)) ? scored[0].c : null;
  return [
    `rech: unknown command "${unknown}".${best ? ` Did you mean "${best}"?` : ""}`,
    `  rech --help       rechrome commands (setup, status, profile, share, connect, listener…)`,
    `  rech pw --help    browser commands (open, click, screenshot…)`,
  ].join("\n");
}

/**
 * An `open` whose extension bridge never connected. Typical right after Chrome restarts: the
 * relay's connect page reaches no live worker, yet a fresh bridge moments later connects at once
 * (seen 2026-10-17: a timeout, then `rech setup`'s probe connected in 0.1s). Worth one retry.
 */
export function isBridgeTimeout(args: string[], result: { status: number; stderr?: string }): boolean {
  return args.find(a => !a.startsWith("-")) === "open" && result.status !== 0 && /Extension connection timeout/i.test(result.stderr ?? "");
}

async function run(url: string, args: string[], overrideEnv?: Record<string, string>, opts: { verbatim?: boolean; bridgeRetried?: boolean; foreground?: boolean } = {}) {
  // Match the underlying CLI's command names while accepting the short forms humans
  // naturally try. Keep this client-side so old and new serve daemons behave alike.
  args = normalizeCommandArgs(args);
  // Taken out here, so that a daemon which doesn't know the flags doesn't refuse them.
  const asked = takeForeground(args);
  args = asked.args;
  const edit = splitSessionArgs(args);
  if (edit.args[0] === "paste" && !process.stdin.isTTY && (edit.args.length === 1 || (edit.args.length === 2 && edit.args[1] === "--markdown"))) {
    edit.args.push("--", await Bun.stdin.text());
  }
  const editor = parseEditor(edit.args);
  if (editor) args = [...edit.options, ...editorWire(editor)];
  const { host, port, protocol, extensionId, extensionToken, profileDirectory, userDataDir, loadExtension } = parseUrl(url);
  const effectiveProfile = overrideEnv?.["PLAYWRIGHT_MCP_PROFILE_DIRECTORY"] || resolveEffectiveProfile(profileDirectory);
  const local = await isLocalDaemon(url);
  opts.foreground ??= asked.foreground ?? comesToFront(args, { local });
  const displayProfile = local && effectiveProfile ? await resolveProfileEmail(effectiveProfile) : effectiveProfile;
  const identity = await getClientIdentity();
  const profileSuffix = displayProfile ? ` profile:${displayProfile}` : "";
  console.error(
    // A WebRTC share is reached through a loopback bridge: name the host it leads to.
    `[rech] connecting to ${bridgedUrls.has(url) ? `a share over WebRTC via ${bridgedUrls.get(url)} (local bridge ${host}:${port})` : `${host}:${port}`} (identity: ${identity.label}${profileSuffix})`,
  );

  const resolvedEnv = local
    ? await getClientEnv({ extensionId, extensionToken, profileDirectory: effectiveProfile, userDataDir, loadExtension })
    : remoteClientEnv(url, effectiveProfile);
  const effectiveEnv = { ...resolvedEnv, ...overrideEnv };
  let secret: string | undefined;
  // The daemon already masks the value; this is a second line of defence for an older daemon.
  // Then any secret-shaped string (API keys, tokens) in page text, unless RECH_REDACT=0.
  const scrub = (s: string) => {
    if (!s) return s;
    if (secret) s = s.replaceAll(secret, SECRET_MASK);
    if (process.env.RECH_REDACT === "0") return s;
    try { return redact(s).text; } catch { return s; } // missing rules must not swallow output
  };
  let result: ServeReply | undefined;
  const cmdIdx = args.findIndex(a => !a.startsWith("-s="));
  if (!opts.verbatim && edit.args[0] === "wake") {
    let wake: ReturnType<typeof parseWakeArgs>;
    try { wake = parseWakeArgs(edit.args); }
    catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${WAKE_USAGE}`);
      process.exit(2);
    }
    const request = { ...wake, profile: effectiveEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY, localEnv: local ? effectiveEnv : undefined };
    const send = (...command: string[]) => callServe(url, [...edit.options, ...command], overrideEnv, identity,
      false, undefined, undefined, false, request);
    result = await wakeInSession(wake, send, async (reply, full) => {
      // Even tab-list can hand over a pending download. Collect it now, before
      // another command can time out or lose the connection.
      const text = reply.stdout ?? "";
      const visible = full ? text : text.split(/(?=^### )/m).filter(part => /^### (Events|Browser |Error|Modal state|Paused)/.test(part)).join("");
      if (reply.stderr) process.stderr.write(scrub(reply.stderr));
      await writeOutput(url, identity.dataDir, scrub(visible), reply.files);
    });
  }
  if (args[cmdIdx] === "audio") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(AUDIO_USAGE); return; }
    try {
      await ensureProjectDir(identity.dataDir);
      if(args.filter(a=>!a.startsWith('-s='))[1]==='stream') {
        await runAudioStreamCommand(args,(wire)=>callServe(url,wire,overrideEnv,identity,true));
        return;
      }
      const result = await runAudioCommand(args,
        (wire, data) => callServe(url, wire, overrideEnv, identity, true, data),
        join(identity.dataDir, "audio"));
      console.log(JSON.stringify(result));
    } catch {
      console.error("[rech] audio command failed. Check `rech audio --help`, the selected page, output directory and updated management daemon. No page output or audio bytes were printed.");
      process.exitCode = 1;
    }
    return;
  }
  if (args[cmdIdx] === "read-cookie") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(READ_COOKIE_USAGE); process.exit(0); }
    let cwire: string[];
    try {
      const out = fstatSync(1);
      if (!out.isFIFO() && !out.isSocket()) throw new Error("read-cookie writes the cookie to stdout, which must be a pipe into the program that stores it (not a terminal or a file)");
      cwire = readCookieWireArgs(parseReadCookieArgs(args.slice(cmdIdx)));
    } catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${READ_COOKIE_USAGE}`);
      process.exit(2);
    }
    const res = await callServe(url, [...args.filter(a => a.startsWith("-s=")), ...cwire], overrideEnv, identity);
    if (res.status !== 0 || typeof res.secretOut !== "string") {
      process.stderr.write(res.stderr || (res.status === 0 ? "[rech] read-cookie: this daemon is older than the client (no value returned)\n" : ""));
      process.exit(res.status || 1);
    }
    await new Promise<void>((done, fail) => process.stdout.write(res.secretOut!, e => e ? fail(e) : done()));
    console.error(`[rech] read-cookie: wrote ${res.secretOut.length} characters to stdout`);
    process.exit(0);
  }
  if (args[cmdIdx] === "read-storage") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(READ_STORAGE_USAGE); process.exit(0); }
    let swire: string[];
    try {
      const out = fstatSync(1);
      if (!out.isFIFO() && !out.isSocket()) throw new Error("read-storage writes the value to stdout, which must be a pipe into the program that stores it (not a terminal or a file)");
      swire = readStorageWireArgs(parseReadStorageArgs(args.slice(cmdIdx)));
    } catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${READ_STORAGE_USAGE}`);
      process.exit(2);
    }
    const res = await callServe(url, [...args.filter(a => a.startsWith("-s=")), ...swire], overrideEnv, identity);
    if (res.status !== 0 || typeof res.secretOut !== "string") {
      process.stderr.write(res.stderr || (res.status === 0 ? "[rech] read-storage: this daemon is older than the client (no value returned)\n" : ""));
      process.exit(res.status || 1);
    }
    await new Promise<void>((done, fail) => process.stdout.write(res.secretOut!, e => e ? fail(e) : done()));
    console.error(`[rech] read-storage: wrote ${res.secretOut.length} characters to stdout`);
    process.exit(0);
  }
  if (args[cmdIdx] === "read-secret") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(READ_SECRET_USAGE); process.exit(0); }
    let wire: string[];
    try {
      // Only a pipe: a terminal would show the secret, and a file would keep it. Checked before
      // asking the host for it.
      const out = fstatSync(1);
      if (!out.isFIFO() && !out.isSocket()) throw new Error("read-secret writes the secret to stdout, which must be a pipe into the program that stores it (not a terminal or a file)");
      wire = readSecretWireArgs(parseReadSecretArgs(args.slice(cmdIdx)));
    } catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${READ_SECRET_USAGE}`);
      process.exit(2);
    }
    const res = await callServe(url, [...args.filter(a => a.startsWith("-s=")), ...wire], overrideEnv, identity);
    if (res.status !== 0 || typeof res.secretOut !== "string") {
      process.stderr.write(res.stderr || (res.status === 0 ? "[rech] read-secret: this daemon is older than the client (no value returned)\n" : ""));
      process.exit(res.status || 1);
    }
    // Wait until the pipe has taken all of it before exiting.
    await new Promise<void>((done, fail) => process.stdout.write(res.secretOut!, e => e ? fail(e) : done()));
    console.error(`[rech] read-secret: wrote ${res.secretOut.length} characters to stdout`);
    process.exit(0);
  }
  if (args[cmdIdx] === "read-headers") {
    // read-headers writes a JSON evidence file (no bodies, credential header values redacted), so it
    // goes through the normal file-download path below, not the secretOut pipe. Validate and
    // normalize the args here for an early error and help text, then fall through.
    if (args.some(a => a === "--help" || a === "-h")) { console.log(READ_HEADERS_USAGE); process.exit(0); }
    try {
      const hwire = readHeadersWireArgs(parseReadHeadersArgs(args.slice(cmdIdx)));
      args = [...args.filter(a => a.startsWith("-s=")), ...hwire];
    } catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${READ_HEADERS_USAGE}`);
      process.exit(2);
    }
  }
  if (args[cmdIdx] === "focus") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(FOCUS_USAGE); process.exit(0); }
    try { parseFocusArgs(edit.args); }
    catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${FOCUS_USAGE}`);
      process.exit(2);
    }
  }
  if (args[cmdIdx] === "network") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(NETWORK_USAGE); process.exit(0); }
    try {
      const nwire = networkWireArgs(parseNetworkArgs(args.slice(cmdIdx)));
      args = [...args.filter(a => a.startsWith("-s=")), ...nwire];
    } catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${NETWORK_USAGE}`);
      process.exit(2);
    }
  }
  if (args[cmdIdx] === "fill-secret") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(FILL_SECRET_USAGE); process.exit(0); }
    try {
      ({ args, secret } = await prepareFillSecret(args));
    } catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${FILL_SECRET_USAGE}`);
      process.exit(2);
    }
  } else if (args.find(a => !/^-s=[a-zA-Z0-9_-]{1,64}$/.test(a)) === "upload") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(UPLOAD_USAGE); process.exit(0); }
    try {
      // A path argument is read here; without one the bytes come from stdin (never a terminal).
      for await (const packet of uploadParts(args, process.stdin.isTTY ? null : process.stdin)) {
        result = await callServe(url, packet.args, overrideEnv, identity, false, packet.upload);
        if (result.status !== 0) break;
      }
    } catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${UPLOAD_USAGE}`);
      process.exit(2);
    }
  } else if (args.find(a => !/^-s=[a-zA-Z0-9_-]{1,64}$/.test(a)) === "drop") {
    if (args.some(a => a === "--help" || a === "-h")) { console.log(DROP_USAGE); process.exit(0); }
    try {
      // The files are read here and go over the upload path (mode drop); several share one batch.
      for await (const packet of dropParts(args)) {
        result = await callServe(url, packet.args, overrideEnv, identity, false, packet.upload);
        if (result.status !== 0) break;
      }
    } catch (err) {
      console.error(`[rech] ${err instanceof Error ? err.message : String(err)}\n${DROP_USAGE}`);
      process.exit(2);
    }
  }
  const served = result ?? await callServe(url, args, overrideEnv, identity, false, undefined, secret, opts.foreground);
  const { files, existingSession } = served;
  const status = served.status;
  let stdout = scrub(served.stdout ?? ""), stderr = scrub(served.stderr ?? "");
  if (!served.notReplayed && !opts.bridgeRetried && isBridgeTimeout(args, { status, stderr })) {
    // Close the failed session so the retry gets a fresh cliDaemon and relay. callServe re-reads
    // the extension's live token from the profile, so a re-minted token heals here too.
    console.error(`[rech] the Chrome extension bridge did not answer (common right after Chrome restarts); retrying once with a fresh connection…`);
    await callServe(url, [...args.filter(a => /^-s=/.test(a)), "close"], overrideEnv, identity).catch(() => {});
    return run(url, args, overrideEnv, { ...opts, bridgeRetried: true });
  }

  const isOpenWithUrl = args[0] === "open" && operandIndex(args) > 0;
  if (existingSession && isOpenWithUrl) {
    return run(url, ["goto", ...args.slice(1)], overrideEnv, opts);
  }

  if (existingSession)
    console.error(`[rech] session already has open tabs — listing existing tabs instead of opening a new window`);
  // A typo'd command: rech's hint instead of playwright-cli's full usage (kept for `rech pw`).
  const hint = !opts.verbatim && status !== 0 ? unknownCommandHint(`${stderr ?? ""}\n${stdout ?? ""}`) : null;
  if (hint) {
    console.error(hint);
    process.exit(status || 1);
  }
  if (!opts.verbatim && status !== 0 && (missingSession.test(stdout) || missingSession.test(stderr))) {
    // The daemon prefixes the session name it gives playwright-cli. Reuse the client's selectors.
    const hintArg = (value: string, placeholder: string) => {
      if (/^[\w.@+-]+$/.test(value)) return value;
      if (/^[\w .@+-]+$/.test(value)) return `"${value}"`;
      return placeholder;
    };
    const profile = overrideEnv?.PLAYWRIGHT_MCP_PROFILE_DIRECTORY;
    const session = args.findLast(a => a.startsWith("-s="))?.slice(3);
    const command = ["rech"];
    if (profile) command.push("--profile", hintArg(profile, "<profile>"));
    if (session) command.push(`-s=${hintArg(session, "<session>")}`);
    const there = served.computer ?? (chosen?.from === "option" ? chosen.computer : undefined);
    if (there) command.splice(1, 0, `--on ${there}`);
    command.push("open", "<url>");
    const vendorSuggestion = /^[ \t]*playwright-cli(?:[ \t]+-s=[^\r\n]+)?[ \t]+open \[params\][ \t]*(?:\r?\n|$)/gm;
    stdout = stdout.replace(vendorSuggestion, "");
    stderr = stderr.replace(vendorSuggestion, "");
    console.error(`[rech] From this worktree, run \`${command.join(" ")}\` to open the session.${served.computer ? "" : " If the extension times out, reload Playwright MCP Bridge at chrome://extensions and retry."}`);
  }
  if (stderr) {
    if (stderr.includes('Extension connection timeout') && served.advice) {
      // From another computer (computers.ts): what follows is about this one.
      console.error(`[rech] ${served.advice}`);
    } else if (stderr.includes('Extension connection timeout')) {
      // The daemon resolves registered profiles' bridge tokens itself and then asks for a reload;
      // only blame a missing install when neither side had credentials.
      const hasToken = !!effectiveEnv["PLAYWRIGHT_MCP_EXTENSION_TOKEN"] || /reload the .*extension/i.test(stderr);
      const profileArg = displayProfile ? ` --profile ${JSON.stringify(displayProfile)}` : "";
      const last = hasToken
        ? `  -x: extension did not connect${opts.bridgeRetried ? " (also after an automatic retry)" : ""} -> extension[degraded]\n` +
          `[rech] reload "Playwright MCP Bridge" at chrome://extensions${displayProfile ? ` in ${displayProfile}'s window` : ""}, then retry; ` +
          `or run \`rech setup${profileArg}\`, which re-detects the extension and token and verifies the connection.`
        : `  -> extension[not installed]  (run: rech setup${profileArg})`;
      console.error(`[rech] rech-client -> rech-server[ok] -> playwright[ok]\n${last}`);
    }
    process.stderr.write(stderr);
  }
  const lost = await writeOutput(url, identity.dataDir, stdout, files);
  process.exit(lost && !status && wantsFile(args) ? 1 : status);
}

/** Write the reply and return whether any of its downloads failed. */
async function writeOutput(url: string, dataDir: string, stdout: string, files?: string[]): Promise<boolean> {
  // Wait for the write: process.exit() below would otherwise cut a pipe off at its buffer
  // (128 KiB), e.g. a large run-code result read through `| jq`. A reader that stops early
  // (`| head`) closes the pipe: that is EPIPE, not an error. Any other failure ends the
  // command here, before any download. bun also emits a failed write as an 'error' event,
  // and reports it on stderr when nothing listens (while the downloads below run): the
  // callback alone decides.
  if (stdout) await new Promise<void>(done => {
    process.stdout.on("error", () => {});
    process.stdout.write(stdout, e => {
      if (!e || (e as NodeJS.ErrnoException).code === "EPIPE") return done();
      console.error(`[rech] cannot write to stdout: ${(e as NodeJS.ErrnoException).code ?? e.message}`);
      process.exit(1);
    });
  });

  if (files?.length) {
    // Saved files belong to the project: <project>/.rechrome/output. The folder also holds
    // .env.local (secrets), so it is git-ignored as a whole when first created.
    // What the command did in the browser is done: say which files are missing, and go on.
    let lost = false;
    const miss = (line: string) => { console.error(`[rech] ${line}`); lost = true; };
    // This machine cannot save it: a file in the way, a directory where a file goes, a full disk.
    const cannotSave = (what: string, e: unknown) => miss(`cannot save ${what}: ${(e as NodeJS.ErrnoException)?.code ?? String(e)}`);
    const dlDir = join(dataDir, "output");
    let hasFolder = false;
    try {
      await ensureProjectDir(dataDir);
      mkdirSync(dlDir, { recursive: true });
      hasFolder = true;
    } catch (e) { cannotSave(`the downloads into ${dlDir}`, e); }
    for (const name of new Set(hasFolder ? files : [])) { // an older daemon names some twice, and has them once
      const service = serviceUrl(url, `files/${name}`);
      const get = async () => {
        const res = await fetch(service, { headers: { Authorization: `Bearer ${parseUrl(url).key}` } });
        return { status: res.status, body: res.ok ? await res.arrayBuffer() : undefined };
      };
      const first = await get().catch(() => undefined);
      const got = first && first.status < 500 ? first : await Bun.sleep(300).then(get).catch(() => undefined);
      if (!got) { miss(`could not download ${name}: the connection to the daemon broke off`); continue; }
      if (!got.body) { miss(`could not download ${name}: the daemon answered HTTP ${got.status}`); continue; }
      const dest = join(dlDir, basename(name));
      try { await Bun.write(dest, got.body); } catch (e) { cannotSave(dest, e); continue; }
      console.error(`[rech] downloaded: ${dest}`);
    }
    return lost;
  }
  return false;
}

/** Swap the client-side fill-secret args for the wire form and read the value (or TOTP code). */
async function prepareFillSecret(args: string[]): Promise<{ args: string[]; secret: string }> {
  const sessionArgs = args.filter(a => a.startsWith("-s="));
  const req = parseFillSecretArgs(args.filter(a => !a.startsWith("-s=")).slice(1));
  const raw = await readSecretSource(req.source);
  let secret = raw;
  if (req.totp) {
    const wait = totpWaitMs();
    if (wait) { console.error(`[rech] TOTP code expires in under 5s; waiting ${Math.ceil(wait / 1000)}s for the next one`); await Bun.sleep(wait); }
    secret = totpCode(raw); // only the code leaves this machine, never the seed
  }
  if (!req.allowDomains.length) console.error("[rech] fill-secret: no --allow-domain given; the value will be typed into whatever page is active");
  const wire = fillSecretWireArgs(req);
  return { args: [...wire, ...sessionArgs], secret };
}

/** The daemon's Playwright CLI predates `open --wait` (rechrome <= 1.35.1 bundled one). */
export function cliRejectsWaitOption(output: string): boolean {
  return /Unknown options?:?[^\n]*?['"`]?--wait\b/i.test(output);
}

/**
 * setup's bridge probe: open about:blank without waiting for a load. The daemon owns the CLI and
 * may be older than this client, so feature-check by behavior: if the CLI rejects `--wait`, probe
 * again without it rather than reporting a broken bridge.
 */
export async function probeBridgeOpen<T extends { status: number; stdout: string; stderr: string }>(
  call: (args: string[]) => Promise<T>,
  note: (message: string) => void = () => {},
): Promise<T> {
  const probe = await call(["open", "about:blank", "--wait", "none"]);
  if (probe.status === 0 || !cliRejectsWaitOption(`${probe.stderr}\n${probe.stdout}`)) return probe;
  note("The daemon's Playwright CLI does not support `open --wait`; probing without it (update rechrome on the daemon host).");
  return call(["open", "about:blank"]);
}

export type SetupPhase = "extension" | "token" | "bridge" | "error" | "save" | "ready";

/** `asks`: setup may not read Chrome's folder, so the guide says when the extension is loaded, and how to allow the token. See buildSetupHtml. */
export function createSetupGuide(extDistDir: string, profileDisplay: string, asks?: "button" | "address") {
  const route = `/setup/${randomBytes(24).toString("hex")}`;
  let state: { phase: SetupPhase; message: string; statusUrl?: string } = { phase: "extension", message: "Waiting for the extension in this profile…" };
  let manualToken: string | undefined;
  let retry = false;
  let wantsPage = false;
  let readyDelivered = false;
  let isUsed = false;
  let handover: Handover | undefined;
  const openId = randomBytes(8).toString("hex");
  let checks = { extension: false, token: false, bridge: false, registration: false };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 4096,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
      if (url.host !== `127.0.0.1:${server.port}`) return new Response("Invalid host", { status: 403 });
      // The extension's page, which checks setup and is checked by the hand-over itself.
      if (url.pathname.startsWith("/handover/") && handover) return handover.handle(request);
      // For the window (onboard.ts), which finds Chrome's by the number in this page's title.
      if (url.pathname === `${route}/open/${openId}` && request.method === "GET")
        return new Response(buildOpenPageHtml(openId, langOf(request.headers.get("Accept-Language"))), { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      if (url.pathname.startsWith(route)) isUsed = true;
      if (url.pathname === route && request.method === "GET")
        return new Response(buildSetupHtml(extDistDir, profileDisplay, `${route}/status`, process.platform, asks), { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      if (url.pathname !== `${route}/status`) return new Response("Not found", { status: 404 });
      if (request.method === "POST") {
        if (request.headers.get("Origin") !== url.origin) return new Response("Invalid origin", { status: 403 });
        if (Number(request.headers.get("Content-Length")) > 4096) return new Response("Too large", { status: 413 });
        try {
          const body = await request.json() as { token?: string; retry?: boolean; openPage?: boolean };
          if (body.token !== undefined) {
            const value = body.token.replace(/^PLAYWRIGHT_MCP_EXTENSION_TOKEN=/, "").trim();
            if (!/^[A-Za-z0-9_-]{20,256}$/.test(value)) return new Response("Invalid token", { status: 400 });
            manualToken = value;
          }
          if (body.openPage) wantsPage = true;
          if (body.retry || body.token) retry = true;
        } catch { return new Response("Invalid request", { status: 400 }); }
      } else if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      if (state.phase === "ready") readyDelivered = true;
      return Response.json({ ...state, checks, askUrl: handover?.address }, { headers });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}${route}`,
    /** The page that the window sends on to the Extensions page. */
    openPage: { id: openId, url: `http://127.0.0.1:${server.port}${route}/open/${openId}` },
    update(phase: SetupPhase, message: string) {
      state = { ...state, phase, message };
      if (phase !== "error") {
        const rank = ["extension", "token", "bridge", "save", "ready"].indexOf(phase);
        checks = { extension: rank >= 1, token: rank >= 2, bridge: rank >= 3, registration: rank >= 4 };
      }
    },
    setExtensionId(id: string) {
      if (!/^[a-p]{32}$/.test(id)) throw new Error("Invalid extension ID");
      state.statusUrl = `chrome-extension://${id}/status.html`;
    },
    /** Waits for a page of the extension that sends the token. The one before is over. */
    startHandover(o: Omit<HandoverOptions, "port">): Handover {
      handover?.close();
      return handover = createHandover({ ...o, port: server.port! });
    },
    takeToken() { const value = manualToken; manualToken = undefined; return value; },
    markRegistered() { checks.registration = true; },
    /** Somebody has opened it. */
    get isUsed() { return isUsed; },
    /** Somebody has loaded the extension, and pressed the button for its page. */
    takePageRequest() { const value = wantsPage; wantsPage = false; return value; },
    takeRetry() { const value = retry; retry = false; return value; },
    async deliverSuccess() {
      if (!isUsed) return; // nobody has it open
      const deadline = Date.now() + 10_000;
      while (!readyDelivered && Date.now() < deadline) await Bun.sleep(100);
      await Bun.sleep(250);
    },
    close() { manualToken = undefined; handover?.close(); server.stop(); },
  };
}

/** What the guide's live status says until the extension is there, and Chrome doesn't hold it back (onboard.ts). */
export const waitingForExtension = (platform: NodeJS.Platform = process.platform, progress?: Parameters<typeof needsModeAgain>[0]) => progress && needsModeAgain(progress)
  ? "The extension is there, but Chrome holds it back. Turn Developer mode off and on again, at the top right of chrome://extensions/; this page updates automatically."
  : `Waiting for the extension. Load it ${platform === "win32" ? "at chrome://extensions/, as described below" : "in the previous tab"}; this page updates automatically.`;

/** What the guide calls its closed part with the field for a token. */
const TOKEN_HELP = "Token not detected or refused?";
export const connectionFailed = (error: string) =>
  `Connection failed: ${error}. Check the daemon and reload the extension if needed, then click Retry connection. A replacement token can also be pasted under "${TOKEN_HELP}".`;

/** The button in the guide for the page with Allow. */
const OPEN_ASKING_PAGE = "The extension is loaded: open its page";

/**
 * `asks`: setup may not read Chrome's folder, so nothing is detected: the person says when the extension is loaded, and allows setup to
 * have the token. With "address", setup can't open that page itself.
 */
export function buildSetupHtml(extDistDir: string, profileDisplay: string, checkUrl?: string, platform: NodeJS.Platform = process.platform, asks?: "button" | "address"): string {
  const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]!);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>rechrome — Extension Setup</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; color: #222; line-height: 1.6; }
  h1, a { color: #1a73e8; }
  .step { background: #f8f9fa; border-left: 4px solid #1a73e8; padding: 16px; margin: 16px 0; border-radius: 0 8px 8px 0; }
  .step h2 { margin: 0 0 8px; font-size: 1.2rem; }
  code { background: #e8eaed; padding: 2px 6px; border-radius: 4px; font-size: 0.95em; word-break: break-all; }
  .path { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
  button, .button { display: inline-block; background: #1a73e8; color: white; border: none; padding: 10px 16px; border-radius: 6px; cursor: pointer; font: inherit; text-decoration: none; }
  button:active, .button:active { background: #1558b0; }
  .note { color: #666; font-size: 0.9em; }
  details.step > summary { cursor: pointer; font-size: 1.2rem; font-weight: 600; }
  details.step[data-complete="true"] > summary { color: #28743e; }
  details.step[data-complete="true"] > summary::after { content: " ✓"; }
</style>
</head>
<body>
<h1>rechrome — Extension Setup</h1>
<p>Chrome profile: <strong>${escapeHtml(profileDisplay)}</strong></p>
<p>${platform === "win32" ? "" : "The previous tab is <strong>Chrome Extensions</strong>. "}Keep this guide open while you install.</p>
${checkUrl ? '<div class="step"><h2>Connection status</h2><p id="liveStatus" role="status" aria-live="polite">Connecting to setup…</p><ul id="verifiedChecks"><li>○ Extension detected — pending</li><li>○ Token detected — pending</li><li>○ Browser connection verified — pending</li><li>○ Profile registered — pending</li></ul></div>' : ''}

<main id="start">
  <details class="step" data-check="extension" open>
    <summary>Step 1 — Install the extension</summary>
    <p>Copy the extension path:</p>
    <div class="path">
      <code id="extPath">${escapeHtml(extDistDir)}</code>
      <button type="button" id="copyPath">Copy path</button>
    </div>
    <p id="copyStatus" class="note" role="status" aria-live="polite"></p>
    <ol>
      ${platform === "win32" ? "<li>Open a new tab, type <code>chrome://extensions/</code> into its address bar, and press <strong>Enter</strong>.</li>"
        : "<li>Switch to the <strong>Extensions</strong> tab immediately to the left, or press <strong>Ctrl+Shift+Tab</strong>.</li>"}
      <li>Enable <strong>Developer mode</strong>, then click <strong>Load unpacked</strong>.</li>
      <li>Paste the path into the folder picker and select the folder. On macOS, press <strong>⌘⇧G</strong>, paste, press <strong>Enter</strong>, then click <strong>Select</strong>. On Windows or Linux, use the location field.</li>
      <li>Return to this guide${asks ? ", and go on with step 2" : ". Installation is detected automatically"}.</li>
    </ol>
    ${platform === "win32" ? "" : '<p class="note">If the Extensions tab did not open, type <code>chrome://extensions/</code> into a new tab’s address bar and press Enter.</p>'}
  </details>

  <details class="step" data-check="bridge" open>
    <summary>Step 2 — ${asks ? "Allow setup to use the profile" : "Verify the connection"}</summary>
    ${asks ? `<p>Setup may not read Chrome's folder, so it can't see that the extension is loaded. Once it is, ${asks === "button" ? "open the extension's page:" : "paste this address into a new tab of this profile:"}</p>
    ${asks === "button" ? `<p><button type="button" id="openAsking">${OPEN_ASKING_PAGE}</button></p>
    <p class="note">If none comes, paste this address into a new tab of this profile:</p>` : ""}
    <div class="path"><code id="askUrl"></code><button type="button" id="copyAskUrl">Copy address</button></div>
    <p>Press <strong>Allow</strong> there if it shows the same code as the terminal where setup runs. Setup then tests the connection.</p>
    <p class="note">If Chrome says that the page is blocked, the extension isn't loaded in this profile yet: do step 1, then reload that tab.</p>`
      : "<p>Switch back here. Setup finds the extension and its token by itself, then tests the connection. You don’t have to copy anything.</p>"}
    ${checkUrl ? `<button type="button" id="revalidate" data-url="${escapeHtml(checkUrl)}">Revalidate installation</button>` : '<p>Run your setup command again in the terminal to revalidate the installation.</p>'}
    <p id="validationStatus" role="status" aria-live="polite"></p>
    ${asks ? "" : '<p class="note">After installation is detected, setup continues in the terminal to read the token and verify the browser connection.</p>'}
    <details><summary>${TOKEN_HELP}</summary>
      <p>${asks ? "An older extension has no Allow. Open this page, and copy the token from it:" : "An older extension only makes it when a page of its own opens. Open that page, then come back here:"}</p>
      <p><a id="extensionStatusLink" href="chrome-extension://${EXTENSION_ID}/status.html" target="_blank" rel="noopener">Open extension status ↗</a></p>
      <p class="note">If Chrome blocks the link, copy this URL into the address bar of a new tab:</p>
      <div class="path"><code id="extensionStatusUrl">chrome-extension://${EXTENSION_ID}/status.html</code><button type="button" id="copyStatusUrl">Copy status URL</button></div>
      ${checkUrl ? `<p>${asks ? "Paste it here:" : "If setup still doesn't find the token, it can't read Chrome's files. Only then, or when the connection was refused, copy the token from that page, and paste it here:"}</p><input id="manualToken" type="password" autocomplete="off" aria-label="Extension auth token"><button type="button" id="submitToken">Use token</button>` : ''}
    </details>
  </details>

  <details class="step" data-check="registration" open>
    <summary>Step 3 — Finish setup</summary>
    <p>Once the browser connection is verified, return to the terminal and choose where to save your connection URL. You can also skip saving the URL and just register the profile.</p>
    <p>This guide confirms when the profile is registered. You can then close the setup tabs.</p>
  </details>
</main>
<script>
  const checkButton = document.getElementById('revalidate');
  let finished = false;
  async function checkSetup(payload) {
    const status = document.getElementById('validationStatus');
    try {
      const response = await fetch(checkButton.dataset.url, payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {});
      if (response.status === 400) {
        status.textContent = 'That token looks incomplete. Copy the full token from the extension and try again.';
        return;
      }
      if (!response.ok) throw new Error('Check failed');
      const result = await response.json();
      document.getElementById('liveStatus').textContent = result.message;
      const checks = document.getElementById('verifiedChecks');
      checks.replaceChildren(...Object.entries({ extension: 'Extension detected', token: 'Token detected', bridge: 'Browser connection verified', registration: 'Profile registered' }).map(([key, label]) => {
        const item = document.createElement('li');
        item.textContent = (result.checks?.[key] ? '✓ ' : '○ ') + label + (result.checks?.[key] ? ' — verified' : ' — pending');
        return item;
      }));
      for (const step of document.querySelectorAll('details.step[data-check]')) {
        const complete = !!result.checks?.[step.dataset.check];
        // Collapse only on completion, preserving manual expansion on later polls.
        if (complete && step.dataset.complete !== 'true') step.open = false;
        if (!complete && step.dataset.complete === 'true') step.open = true;
        step.dataset.complete = String(complete);
      }
      if (result.statusUrl) {
        document.getElementById('extensionStatusLink').href = result.statusUrl;
        document.getElementById('extensionStatusUrl').textContent = result.statusUrl;
      }
      const askUrl = document.getElementById('askUrl');
      if (askUrl && askUrl.textContent !== (result.askUrl ?? '')) askUrl.textContent = result.askUrl ?? '';
      checkButton.textContent = result.phase === 'error' ? 'Retry connection' : 'Revalidate installation';
      finished = result.phase === 'ready';
      checkButton.disabled = finished;
      status.textContent = finished ? 'Setup complete. You can close these setup tabs.' : '';
    } catch {
      status.textContent = 'Cannot reach the setup process. This page works while rech setup is running, including with piped input. If setup was stopped or finished, run it again and use the new guide tab. Retrying…';
    }
  }
  checkButton?.addEventListener('click', () => checkSetup({ retry: true }));
  document.getElementById('openAsking')?.addEventListener('click', () => checkSetup({ openPage: true }));
  document.getElementById('submitToken')?.addEventListener('click', async () => {
    const input = document.getElementById('manualToken');
    const token = input.value;
    input.value = '';
    await checkSetup({ token });
  });
  if (checkButton) {
    const poll = async () => { await checkSetup(); if (!finished) setTimeout(poll, 1000); };
    poll();
  }
  for (const [button, address] of [['copyStatusUrl', 'extensionStatusUrl'], ['copyAskUrl', 'askUrl']]) document.getElementById(button)?.addEventListener('click', async function () {
    const url = document.getElementById(address);
    try {
      await navigator.clipboard.writeText(url.textContent);
      this.textContent = 'Copied!';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(url);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      this.textContent = 'Press ⌘C / Ctrl+C';
    }
  });
  document.getElementById('copyPath').addEventListener('click', async function () {
    const path = document.getElementById('extPath');
    const status = document.getElementById('copyStatus');
    try {
      await navigator.clipboard.writeText(path.textContent);
      this.textContent = 'Copied!';
      status.textContent = 'Path copied. Switch to the Extensions tab.';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(path);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = 'Press ⌘C on Mac or Ctrl+C on Windows/Linux to copy the selected path, then switch to the Extensions tab.';
    }
  });
</script>
</body>
</html>`;
}

const PM_PROCESS_NAME = "rechrome";
// Pre-rename names to evict on (re)install/uninstall so a single `rech setup`
// migrates an existing checkout cleanly.
const LEGACY_PROCESS_NAMES = ["rechrome-serve"];
const IS_WINDOWS = process.platform === "win32";

// Read the installed oxmgr's version (e.g. "0.4.0+winfix"), or null if oxmgr
// isn't on PATH / doesn't answer. Cached — daemonManager() sits on the hot path
// of several subcommands (status, setup, install). Synchronous by design so the
// selection has no await threading through call sites.
let _oxmgrVersion: string | null | undefined;
function oxmgrVersion(bin: string): string | null {
  if (_oxmgrVersion !== undefined) return _oxmgrVersion;
  try {
    const p = Bun.spawnSync([bin, "--version"], { env: managerEnv, stdout: "pipe", stderr: "ignore", windowsHide: true });
    const m = /(\d+\.\d+\.\d+[^\s]*)/.exec(p.stdout?.toString() ?? "");
    _oxmgrVersion = m ? m[1]! : null;
  } catch {
    _oxmgrVersion = null;
  }
  return _oxmgrVersion;
}

// Resolve (and cache) the process manager that daemonizes `rech serve`. The
// selection policy — oxmgr default, pm2 fallback, winfix-guarded on Windows,
// RECH_DAEMON_MANAGER override — lives in ./daemon-manager.ts (pure + tested);
// here we just supply the runtime inputs (what's on PATH, the oxmgr version).
let _daemonMgr: DaemonManager | undefined;
/**
 * The first oxmgr that actually runs. PATH order alone isn't enough: a stale global shim
 * (e.g. bun's, printing "oxmgr binary is missing") can shadow a working build, and npm's
 * `oxmgr.cmd` re-parses argv through cmd.exe, so real executables come first. RECH_OXMGR
 * names one explicitly (a path, or a command looked up on PATH). The successful probe's
 * output seeds the version cache, so `--version` runs once.
 */
function findWorkingOxmgr(): string | null {
  const ext = IS_WINDOWS ? ".exe" : "";
  // Windows PATH entries may be quoted ("C:\Program Files\x"); quotes break the joined path.
  const dirs = (process.env.PATH ?? "").split(IS_WINDOWS ? ";" : ":").map(d => d.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  const override = process.env.RECH_OXMGR;
  const candidates = [
    override && (/[\\/]/.test(override) ? resolve(override) : Bun.which(override)),
    ...dirs.map(d => join(d, `oxmgr${ext}`)),
    // The vendored binary inside a global npm / bun install of the `oxmgr` package
    // (npm: <dir>/node_modules on Windows, <prefix>/lib/node_modules beside <prefix>/bin elsewhere).
    ...dirs.map(d => join(d, "node_modules", "oxmgr", "vendor", `oxmgr${ext}`)),
    ...(IS_WINDOWS ? [] : dirs.map(d => join(d, "..", "lib", "node_modules", "oxmgr", "vendor", "oxmgr"))),
    join(HOME, ".bun", "install", "global", "node_modules", "oxmgr", "vendor", `oxmgr${ext}`),
  ].filter((p): p is string => !!p && existsSync(p));
  const works = (p: string) => {
    try {
      const r = Bun.spawnSync([p, "--version"], { env: managerEnv, stdout: "pipe", stderr: "ignore", windowsHide: true });
      if (r.exitCode !== 0) return false;
      const m = /(\d+\.\d+\.\d+[^\s]*)/.exec(r.stdout?.toString() ?? "");
      _oxmgrVersion = m ? m[1]! : null;
      return true;
    } catch { return false; }
  };
  const exe = [...new Set(candidates)].find(works);
  if (exe) return exe;
  // Last resort (Windows): a working shim such as npm's oxmgr.cmd, but never over a working
  // pm2 — cmd.exe re-parses a shim's argv (see runPm).
  if (!IS_WINDOWS || Bun.which("pm2")) return null;
  const shim = Bun.which("oxmgr");
  return shim && works(shim) ? shim : null;
}

function daemonManager(): DaemonManager {
  if (_daemonMgr) return _daemonMgr;
  const oxmgrBin = findWorkingOxmgr();
  const pm2Bin = Bun.which("pm2");
  _daemonMgr = pickDaemonManager({
    oxmgrBin,
    pm2Bin,
    oxmgrVersion: oxmgrBin ? oxmgrVersion(oxmgrBin) : null,
    isWindows: IS_WINDOWS,
    override: process.env.RECH_DAEMON_MANAGER,
  });
  if (isDeprecatedPm2Fallback(_daemonMgr, { isWindows: IS_WINDOWS, override: process.env.RECH_DAEMON_MANAGER }))
    console.error(`[rech] warning: using pm2 because oxmgr is not on PATH. ${PM2_DEPRECATION}`);
  return _daemonMgr;
}

// Spawn the resolved process manager by its absolute path (Bun.which). `env` is
// merged over process.env for the child: pm2 captures the CLI's environment for
// the managed process (it has no per-var flag like oxmgr's --env), so install
// passes daemon env this way. Either way UPDATES_ENV goes along (updates.mjs), so
// that the managed serve takes no update setting from a project's file.
async function runPm(mgr: DaemonManager, args: string[], env?: Record<string, string>): Promise<number> {
  // A .cmd/.bat shim runs through cmd.exe, which treats & | < > ^ in an argument as syntax
  // (e.g. the &s in a RECHROME_URL passed with --env): fail clearly instead of mangling it.
  if (/\.(cmd|bat)$/i.test(mgr.bin) && args.some(a => /[&|<>^]/.test(a)))
    throw new Error(`${mgr.bin} is a cmd.exe shim, which would mangle an argument containing & | < > ^. Install the ${mgr.id} executable${mgr.id === "oxmgr" ? " (or set RECH_OXMGR to it)" : ""} and try again.`);
  const proc = Bun.spawn([mgr.bin, ...args], {
    stdout: "inherit",
    stderr: "inherit",
    windowsHide: true, // no console-window flash for the manager child on Windows
    env: env ? { ...ownOptions(markEnv()), ...env } : managerEnv,
  });
  await proc.exited;
  return proc.exitCode ?? 1;
}

// oxmgr boot/login autostart. `service install` wires the platform init
// integration (Windows Task Scheduler, macOS launchd, or a systemd --user unit)
// so the daemon — and the managed serve with it — returns at login/boot, the way
// the pm2 path relied on `pm2 resurrect`. Skipped when already installed:
// re-running `service install` re-bootstraps the oxmgr daemon, which restarts
// every managed process (including the live serve). Best-effort — a failure
// leaves serve crash-managed but not login-persistent.
async function oxmgrEnsureAutostart(mgr: DaemonManager): Promise<void> {
  let alreadyInstalled = false;
  try {
    alreadyInstalled =
      Bun.spawnSync([mgr.bin, "service", "status"], { env: managerEnv, stdout: "ignore", stderr: "ignore", windowsHide: true }).exitCode === 0;
  } catch { /* treat a probe failure as not-installed and attempt install */ }
  if (alreadyInstalled) return;
  await runPm(mgr, ["service", "install"]);
}

const PM2_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const PM2_RUN_NAME = "RechromePm2";

/** Match a direct resurrect command, not an unrelated command mentioning pm2. */
export function isPm2Resurrect(command: string, bin: string): boolean {
  const match = command.trim().match(/^(?:"([^"]+)"|(\S+))\s+resurrect\s*$/i);
  if (!match) return false;
  const exe = (match[1] ?? match[2]!).replaceAll("/", "\\").toLowerCase();
  return exe === bin.replaceAll("/", "\\").toLowerCase() || /^pm2(?:\.exe|\.cmd|\.bat)?$/.test(exe);
}

/**
 * What a service definition that sets HOME and PATH from `env` must say with them: UPDATES_ENV,
 * where an env file may have set one. `?` stops that daemon's updates until it is set up again
 * from elsewhere. Only these: no other variable of the definition steers an update.
 */
export function serviceMark(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const names = [...(env.UPDATES_ENV ?? "").matchAll(/(?<!\S)[-?](HOME|USERPROFILE|PATH)(?!\S)/gi)].map(m => m[1]!);
  return names.length ? { UPDATES_ENV: names.map(name => `?${name}`).join(" ") } : {};
}

export function pm2LogonScript(bin: string, env = process.env): string {
  // Preserve the pm2 home/PATH used by install, including npm and Bun shims.
  const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
  const mark = serviceMark(env).UPDATES_ENV;
  return `${mark ? `$env:UPDATES_ENV=${quote(mark)}; ` : ""}$env:PM2_HOME=${quote(env.PM2_HOME || join(HOME, ".pm2"))}; $env:PATH=${quote(env.PATH || "")}; & ${quote(bin)} resurrect; exit $LASTEXITCODE`;
}

const PM2_LOGON_SCRIPT = join(RECH_DIR, "pm2-logon.ps1");
export function pm2LogonCommand(): string {
  // Run values have a 260-character limit: keep environment data in a script.
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const conhost = join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe");
  return `"${conhost}" --headless "${powershell}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PM2_LOGON_SCRIPT}"`;
}
const logonScriptIO = {
  exists: () => existsSync(PM2_LOGON_SCRIPT),
  write: (script: string) => { mkdirSync(RECH_DIR, { recursive: true }); writeFileSync(PM2_LOGON_SCRIPT, "\ufeff" + script, "utf8"); },
};

type RegistryRunner = (args: string[]) => { exitCode: number; stdout: string };
const runRegistry: RegistryRunner = args => {
  const result = Bun.spawnSync([join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe"), ...args], {
    stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 5000,
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString() };
};

/** Read failures are distinct from missing wiring; never silently claim persistence. */
export function pm2WindowsAutostart(bin: string, install = false, run: RegistryRunner = runRegistry, scriptIO = logonScriptIO): boolean {
  const desired = pm2LogonCommand();
  let query = run(["query", PM2_RUN_KEY]);
  if (query.exitCode !== 0 && install) {
    // A fresh Windows account may not have a Run key yet.
    if (run(["add", PM2_RUN_KEY, "/f"]).exitCode === 0) query = run(["query", PM2_RUN_KEY]);
  }
  if (query.exitCode !== 0) throw new Error("Cannot inspect Windows logon autostart (HKCU Run).");
  const commands = [...query.stdout.matchAll(/REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/g)].map(m => m[1]!.trim());
  // A direct command inherits the standard pm2 home. Custom homes need our explicit wrapper.
  if (commands.some(command => !process.env.PM2_HOME && isPm2Resurrect(command, bin))) return true;
  const registered = commands.includes(desired);
  if (!install) return registered && scriptIO.exists();
  if (desired.length > 260) throw new Error("Windows logon command exceeds the Run key's 260-character limit.");
  scriptIO.write(pm2LogonScript(bin));
  if (registered) return true;
  if (run(["add", PM2_RUN_KEY, "/v", PM2_RUN_NAME, "/t", "REG_SZ", "/d", desired, "/f"]).exitCode !== 0)
    throw new Error("Cannot register pm2 resurrect at Windows logon (HKCU Run).");
  return pm2WindowsAutostart(bin, false, run, scriptIO);
}

/**
 * How this daemon has whatever started it start it again, or why that can't be. It is not enough to exit: oxmgr counts
 * how often a process did, and after the tenth time leaves it stopped. `run` comes back only to say that it failed.
 * `startPpid` is the parent it was started by (it becomes 1 when that one is gone), `root` the folder of this package.
 */
export async function supervisorRestart(startPpid: number, root: string): Promise<{ command: string; run: () => Promise<string> } | string> {
  // On Windows, oxmgr from 0.6 on ends every process the daemon started along with it: the sessions, and a Chrome that
  // they opened (#162).
  if (IS_WINDOWS) return "on Windows that could end the sessions and their Chrome, so restart it yourself";
  const by = (argv: string[]) => ({
    command: argv.join(" "),
    run: async () => {
      const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env: managerEnv });
      child.unref();
      const code = await child.exited;
      return code ? `failed (exit code ${code})` : new Promise<never>(() => {});
    },
  });
  const job = launchdJob(startPpid, process.env);
  if (job) {
    const target = `gui/${process.getuid!()}/${job}`, asked = Bun.spawn(["/bin/launchctl", "print", target], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const starts = launchdArguments(await new Response(asked.stdout).text());
    if (await asked.exited) return `launchctl knows no ${target}, so restart it yourself`;
    if (!startsAgain(starts, root)) return `its LaunchAgent starts \`${starts.join(" ")}\`, and the command \`rech\` can be another program after an update. Put ${join(root, "rechrome-cli.mjs")} there instead (docs/macos-daemon.md), then load it again`;
    return by(["/bin/launchctl", "kickstart", "-k", target]);
  }
  if (process.ppid === startPpid) for (const [id, bin] of [["oxmgr", findWorkingOxmgr()], ["pm2", Bun.which("pm2")]] as const)
    if (bin && listsProcess(id, await pmList({ id, bin }).catch(() => ""), PM_PROCESS_NAME, process.pid)) return by([bin, "restart", PM_PROCESS_NAME]);
  return "it doesn't know what started it, so restart it yourself";
}

// Capture the process-manager's process list as text (oxmgr `list` / pm2 `jlist`).
// Match a name in it with listsProcess, not a substring test.
async function pmList(mgr: DaemonManager = daemonManager()): Promise<string> {
  const proc = Bun.spawn([mgr.bin, mgr.id === "pm2" ? "jlist" : "list"], { env: managerEnv, stdout: "pipe", stderr: "ignore", windowsHide: true });
  return await new Response(proc.stdout).text();
}

// A candidate playwright-cli entry is usable only if the playwright-core it requires actually
// resolves FROM that entry — the wrapper does `require('playwright-core/lib/tools/cli-client/program')`,
// a deep subpath reachable only through the fork's patched `exports` map. existsSync on the .js is
// not the same check: an uninitialised/half-built lib/playwright-cli submodule leaves the wrapper on
// disk with no resolvable core, and the failure surfaces later as MODULE_NOT_FOUND inside the daemon.
export function playwrightCliIsUsable(jsEntry: string): boolean {
  try {
    createRequire(jsEntry).resolve("playwright-core/lib/tools/cli-client/program");
    return true;
  } catch {
    return false;
  }
}

// Resolve which playwright-cli the daemon runs to drive Chrome. Priority:
//   1. PLAYWRIGHT_CLI env override — explicit, already a full command string.
//   2. Vendored fork in a git checkout (lib/playwright-cli/playwright-cli.js) — the patched
//      multi-tab CLI + patched playwright-core (PLAYWRIGHT_MCP_PROFILE_DIRECTORY etc.).
//   3. The fork bundled into the npm tarball (vendor/playwright-cli/playwright-cli.js, produced by
//      scripts/vendor-cli.sh at prepublish, and by `prepare` on `bun install` in a checkout). This
//      is the batteries-included default for `bun i -g rechrome`: self-contained, no
//      @playwright/cli dep, no browser-binary download.
//   4. Bare `playwright-cli-multi-tab` on PATH — legacy fallback for a pre-existing global link.
// Candidates 2–3 must also pass playwrightCliIsUsable(), so a present-but-broken one falls through.
// lib/ stays ahead of vendor/ on purpose: a dev who built the fork wants their patched core, not
// the (possibly older) vendor-src snapshot that `prepare` unpacks into vendor/.
export function resolvePlaywrightCli(root: string = import.meta.dir): string {
  if (process.env.PLAYWRIGHT_CLI) return process.env.PLAYWRIGHT_CLI;
  const jsEntry = [
    join(root, "lib/playwright-cli/playwright-cli.js"),
    join(root, "vendor/playwright-cli/playwright-cli.js"),
  ].filter(existsSync).find(playwrightCliIsUsable);
  if (jsEntry) return jsEntry;
  return "playwright-cli-multi-tab";
}

// Tokenize a command string into argv, honoring double-quoted segments so an interpreter
// path containing spaces (e.g. a quoted Windows "C:\Program Files\…\node.exe") survives.
// PLAYWRIGHT_CLI is space-joined by the installer; a plain split(" ") would shatter such paths.
export function splitCommand(cmd: string): string[] {
  return (cmd.match(/"[^"]*"|\S+/g) ?? []).map(t =>
    t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t);
}

// Old managed daemons saved the bare wrapper path on POSIX and "node <path>" on
// Windows. Keep the whole path as one argument, even under a directory with spaces.
export function playwrightCliArgv(command: string = resolvePlaywrightCli()): string[] {
  const raw = command.startsWith("node ") ? command.slice(5) : command;
  const entry = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (isAbsolute(entry) && ["lib", "vendor"].some(dir =>
    entry.endsWith(sep + join(dir, "playwright-cli", "playwright-cli.js"))) && existsSync(entry)) {
    return ["node", entry];
  }
  return splitCommand(command);
}

/**
 * Make sure a daemon process manager is available, offering to install oxmgr
 * (default No; --yes approves). An explicit RECH_DAEMON_MANAGER=pm2 is respected,
 * since installing oxmgr would not satisfy it. When only the deprecated pm2 fallback
 * is available (POSIX without oxmgr), the offer is made too, but declining keeps pm2.
 */
export async function ensureDaemonManager(ask: (q: string, def?: string) => Promise<string>, yes = false): Promise<void> {
  let fallback: DaemonManager | undefined;
  try {
    fallback = daemonManager();
    if (!isDeprecatedPm2Fallback(fallback, { isWindows: IS_WINDOWS, override: process.env.RECH_DAEMON_MANAGER })) return;
  } catch (error) {
    if (process.env.RECH_DAEMON_MANAGER?.toLowerCase() === "pm2") throw error;
  }
  const command = oxmgrInstallCommand(process.env);
  const reason = fallback ? "Only the deprecated pm2 is available" : "oxmgr is missing";
  const answer = yes ? "yes" : (await ask(`      ${reason}. Install oxmgr globally with \`${command.join(" ")}\`? [y/N]: `)).trim();
  if (!/^(y|yes)$/i.test(answer)) {
    if (fallback) return; // keep the working pm2 setup
    throw new Error(`Setup cancelled. To install oxmgr, run \`${command.join(" ")}\`, then rerun setup.`);
  }
  console.log(`      Installing oxmgr: ${command.join(" ")}`);
  // With the user's own settings, and not in the current directory: its files may name another registry.
  const env = installEnv();
  const installer = Bun.which(command[0], { PATH: env.PATH }) ?? (command[0] === "bun" ? process.execPath : null);
  if (!installer) throw new Error(`${command[0]} is not on PATH. Install it or run \`${command.join(" ")}\` in your terminal, then rerun setup.`);
  const proc = Bun.spawn([installer, ...command.slice(1)], {
    cwd: HOME, env,
    stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide: true,
  });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`\`${command.join(" ")}\` failed (exit code ${code}). Resolve the installation error, then rerun setup.`);
  if (!findWorkingOxmgr()) {
    throw new Error("oxmgr was installed but is not on PATH. Add the package manager's global bin directory to PATH, then rerun setup.");
  }
  _daemonMgr = undefined;
  _oxmgrVersion = undefined;
  daemonManager();
}

/**
 * Rewriting RECHROME_URL for a new daemon key must not drop the saved `?profile=`: without it
 * every client loses its Chrome profile (and a setup aborted before its final save step used
 * to leave it that way).
 */
export function keepProfileParam(next: string, previous?: string): string {
  try {
    const url = new URL(next);
    // A .env.local value may be quoted: RECHROME_URL="http://…/?profile=work".
    const raw = previous?.trim().replace(/^(['"])(.*)\1$/, "$2");
    const profile = raw ? new URL(raw).searchParams.get("profile") : null;
    if (profile && !url.searchParams.has("profile")) url.searchParams.set("profile", profile);
    return url.toString();
  } catch { return next; }
}

export async function daemonInstall(serveUrl: string, { saveClientUrl = true }: { saveClientUrl?: boolean } = {}): Promise<void> {
  // Resolve the manager first so a missing dependency fails before config is mutated.
  const mgr = daemonManager();
  // Persist the URL for future clients without an explicit environment override.
  // The daemon's explicit environment takes precedence over this saved default.
  if (saveClientUrl) {
    const envRaw = await file(globalEnvFile).text().catch(() => "");
    const lines = envRaw.trimEnd().split("\n");
    const filtered = lines.filter(l => !l.startsWith(`${ENV_KEY}=`));
    await writeAtomic(globalEnvFile, [...filtered, envAssignment(ENV_KEY, keepProfileParam(serveUrl, lines.find(l => l.startsWith(`${ENV_KEY}=`))?.slice(ENV_KEY.length + 1))), ""].join("\n"), 0o600);
  }

  const home = HOME;
  const bunBin = Bun.which("bun") ?? process.execPath;
  const rechScript = import.meta.filename;

  // Resolve PLAYWRIGHT_CLI (see resolvePlaywrightCli). The resolved .js entry MUST run under node,
  // not bun: the cliDaemon inherits its parent's runtime (spawned via process.execPath), and the
  // extension-bridge relay's WebSocket handshake hangs under Bun (the extension WS connects but
  // `extension.initialized` never completes) — under node it completes, matching the POSIX shebang.
  // The daemon resolves this saved path to a Node invocation on every platform.
  const resolvedPlaywrightCli = resolvePlaywrightCli();

  // Environment the managed `serve` process must run with.
  const daemonEnv: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    [ENV_KEY]: serveUrl,
    PWMCP_TEST_CONNECTION_TIMEOUT: process.env.PWMCP_TEST_CONNECTION_TIMEOUT || "30000",
    PLAYWRIGHT_CLI: resolvedPlaywrightCli,
    RECH_SERVE_MANAGED: "1", // the manager restarts it; never idle-self-exit (see serve.ts)
    ...serviceMark(markEnv()),
  };
  if (process.env.RECH_HOST) daemonEnv.RECH_HOST = process.env.RECH_HOST;
  if (isReadable(process.env.RECH_TLS_CERT)) daemonEnv.RECH_TLS_CERT = process.env.RECH_TLS_CERT!;
  if (isReadable(process.env.RECH_TLS_KEY)) daemonEnv.RECH_TLS_KEY = process.env.RECH_TLS_KEY!;

  // Drop any prior registration (current + legacy names) before re-adding.
  for (const name of [PM_PROCESS_NAME, ...LEGACY_PROCESS_NAMES]) await runPm(mgr, ["delete", name]);
  // Migrating from pm2 to oxmgr: a serve still registered in pm2 would hold the port and be
  // resurrected at login, fighting the oxmgr-managed one. Remove it from pm2 too.
  const pm2Bin = mgr.id === "oxmgr" ? Bun.which("pm2") : null;
  if (pm2Bin) {
    const pm2: DaemonManager = { id: "pm2", bin: pm2Bin };
    const listed = await pmList(pm2).catch(() => "");
    const stale = [PM_PROCESS_NAME, ...LEGACY_PROCESS_NAMES].filter(name => listsProcess("pm2", listed, name));
    if (stale.length) {
      console.log(`      Migrating from pm2: removing ${stale.join(", ")}`);
      for (const name of stale) await runPm(pm2, ["delete", name]);
      // --force: pm2 won't save an empty list otherwise, keeping the old dump that `pm2 resurrect`
      // would bring back at login to fight the oxmgr-managed serve over the port.
      if (await runPm(pm2, ["save", "--force"]) !== 0)
        console.warn("      pm2 save failed; run `pm2 save --force` so pm2 doesn't resurrect the old serve at login.");
    }
  }

  let startCode: number;
  if (mgr.id === "pm2") {
    // pm2 captures the CLI env (passed via runPm's env) for the managed process,
    // autorestarts by default, and runs the bun binary directly with
    // `--interpreter none` (so it isn't fed to node).
    startCode = await runPm(mgr, [
      "start", bunBin,
      "--name", PM_PROCESS_NAME,
      "--interpreter", "none",
      "--cwd", home,
      "--", rechScript, "serve",
    ], daemonEnv);
    if (startCode === 0) {
      if (await runPm(mgr, ["save"]) !== 0) throw new Error("pm2 save failed; the daemon cannot be restored at logon.");
      if (IS_WINDOWS && !pm2WindowsAutostart(mgr.bin, true)) throw new Error("Windows pm2 autostart verification failed.");
    }
  } else {
    const envArgs = Object.entries(daemonEnv).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
    // oxmgr shell-splits the command string (backslashes are escapes, so `C:\Users\…` became
    // `C:Users…`); pass quoted forward-slash paths — Windows accepts `/`, quotes keep spaces.
    const q = (path: string) => `"${path.replaceAll("\\", "/")}"`;
    startCode = await runPm(mgr, [
      "start",
      "--name", PM_PROCESS_NAME,
      "--restart", "always",
      // By default it leaves the daemon stopped after ten restarts, however long ago the first one was.
      "--max-restarts", "1000000",
      "--cwd", home,
      ...envArgs,
      `${q(bunBin)} ${q(rechScript)} serve`,
    ]);
    // Boot/login persistence: on Windows the winfix oxmgr wires Task Scheduler,
    // on POSIX a systemd --user unit / launchd agent — the equivalent of the pm2
    // path's `pm2 resurrect` at login. Guarded so a re-install doesn't bounce the
    // live daemon.
    await oxmgrEnsureAutostart(mgr);
  }
  // Surface a failed start instead of reporting a daemon that was never registered.
  if (startCode !== 0)
    throw new Error(`${mgr.id} failed to start "${PM_PROCESS_NAME}" (exit ${startCode}). Check that ${mgr.id} is installed and on PATH.`);
}

async function daemonUninstall(): Promise<void> {
  const mgr = daemonManager();
  for (const name of [PM_PROCESS_NAME, ...LEGACY_PROCESS_NAMES]) await runPm(mgr, ["delete", name]);
  if (mgr.id === "pm2") await runPm(mgr, ["save", "--force"]); // an emptied list must still overwrite the dump
  // oxmgr's boot/login service is left installed: every other oxmgr-managed process depends on it.
  console.log(`Removed ${mgr.id} process: ${PM_PROCESS_NAME}`);
}

// ── Native tray (menu-bar / system-tray) icon ───────────────────────────────
// The tray is a small native binary (tray/, Rust). `rech` just supervises it:
// locate the binary and launch it detached (singleton via a pidfile).
// `rech tray hide` / the menu "Hide" item both kill the process;
// `rech tray show` starts a fresh one.
const TRAY_PID_FILE = join(RECH_DIR, "tray.pid");

// A desktop GUI must be present. Linux needs an X11/Wayland display; a headless
// box (SSH, CI, container) has neither, so the tray is skipped. macOS/Windows
// desktop sessions effectively always have one (the binary bypasses if not).
function trayGuiAvailable(): boolean {
  if (process.platform === "linux")
    return !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  return true;
}

const APPS_DIR = join(RECH_DIR, "apps");
/** Where an app (desktop-apps.ts) is looked for: the variable that names it, its folder and its Rust build in a checkout. */
const APP_PLACES = {
  "rechrome-tray": { variable: "RECH_TRAY_BIN", folder: "tray", target: ["tray", "target"], build: "(cd tray && cargo build --release)" },
  "rechrome-settings": { variable: "RECH_UI_BIN", folder: "ui", target: ["ui", "src-tauri", "target"], build: "bun run ui:app:build" },
} as const;

/** An app that is on this computer: the one that a variable names, a build in this checkout, one on PATH, or the fetched one. */
function findApp(app: AppName): { path: string; onPath?: boolean } | undefined {
  const file = app + (IS_WINDOWS ? ".exe" : "");
  const { variable, folder, target } = APP_PLACES[app];
  const own = [
    process.env[variable],
    join(import.meta.dir, folder, file),
    join(import.meta.dir, ...target, "release", file),
    join(import.meta.dir, ...target, "debug", file),
  ].find(path => path && existsSync(path));
  if (own) return { path: resolve(own) };
  const onPath = Bun.which(file);
  if (onPath) return { path: resolve(onPath), onPath: true };
  const fetched = fetchedApp(app, APPS_DIR);
  return fetched ? { path: fetched } : undefined;
}

/** The app, fetched when it isn't here. */
async function getApp(app: AppName): Promise<{ path: string; onPath?: boolean }> {
  const found = findApp(app);
  if (found) return found;
  const { variable, build } = APP_PLACES[app];
  const problem = whyNotFetched(app);
  if (problem) throw new Error(`${problem === "none" ? `rechrome's ${APP_NAMES[app]} isn't built in this install.` : problem} In the repo: ${build} (needs Rust), or point ${variable} at the program.`);
  return { path: await fetchApp(app, APPS_DIR) };
}

/** A copy on PATH comes before the fetched one, as somebody put it there. It gets old without anybody noticing, so say it. */
function ownCopyNote(app: AppName, found: { path: string; onPath?: boolean }): string {
  return found.onPath && !whyNotFetched(app) ? `\nIt is your own copy, ${found.path}, which rechrome doesn't update. Without it, rechrome gets the one that belongs to this version.` : "";
}

/**
 * Starts a program that outlives this command, and watches it for a moment. `problem`: it couldn't start, or ended at once.
 * `onStart` gets its pid before that moment. A variable that is undefined in `env` isn't handed on.
 */
async function startApp(path: string, { env = {}, onStart, watchMs = 2000 }: { env?: Record<string, string | undefined>; onStart?: (pid: number) => void; watchMs?: number } = {}): Promise<{ pid?: number; problem?: string }> {
  try {
    // In the home folder: Windows can't delete a folder that a program was started in.
    const child = cpSpawn(path, [], { cwd: HOME, detached: true, stdio: "ignore", env: { ...process.env, ...env } });
    child.unref();
    const ended = new Promise<string | undefined>(done => {
      child.once("error", error => done(error.message));
      child.once("exit", (code, signal) => done(code === 0 ? undefined : `it ended at once (${signal ?? `exit code ${code}`})`));
    });
    if (child.pid) onStart?.(child.pid);
    return { problem: await Promise.race([ended, Bun.sleep(watchMs).then(() => undefined)]), pid: child.pid };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

// Verify a PID is actually a rechrome-tray process, not an unrelated process that
// happened to reuse the pid after the real tray died. POSIX only (`ps` isn't on stock
// Windows); there we fall back to trusting the liveness probe alone (best-effort).
function isPidRechromeTray(pid: number): boolean {
  if (IS_WINDOWS) return true;
  try {
    const p = Bun.spawnSync(["ps", "-o", "comm=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", windowsHide: true });
    return (p.stdout?.toString() ?? "").trim().includes("rechrome-tray");
  } catch {
    return false;
  }
}

// PIDs of live rechrome-tray processes (POSIX). Catches untracked trays — ones launched
// outside `rech tray show` that never touch the pidfile — so a singleton guard can't
// spawn a second icon on top of them. Empty on Windows (no `ps`), where we rely on the
// pidfile liveness check alone.
function listTrayPids(): number[] {
  if (IS_WINDOWS) return [];
  try {
    const p = Bun.spawnSync(["ps", "-axo", "pid=,comm="], { stdout: "pipe", stderr: "ignore", windowsHide: true });
    const out = p.stdout?.toString() ?? "";
    const pids: number[] = [];
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      // macOS reports the full launch path in `comm`, so match the basename via a
      // trailing "/rechrome-tray" or an exact bare name (Linux truncates to the name).
      if (m && Number(m[1]) !== process.pid && m[2].includes("rechrome-tray")) pids.push(Number(m[1]));
    }
    return pids;
  } catch {
    return [];
  }
}

function isTrayRunning(): boolean {
  // Any live tray (tracked by the pidfile or not) means "already running" — the pidfile
  // is a single slot that only ever records the most-recent spawn, so it cannot see
  // earlier/untracked instances on its own.
  if (listTrayPids().length > 0) return true;
  try {
    const pid = parseInt(readFileSync(TRAY_PID_FILE, "utf8"), 10);
    if (!Number.isFinite(pid)) return false;
    process.kill(pid, 0); // signal 0 = liveness probe, doesn't actually signal
    return isPidRechromeTray(pid);
  } catch {
    return false;
  }
}

// Start (and "show") the tray. quiet=true is used by `rech setup` auto-start so
// a missing binary / headless box stays silent rather than noisy, and nothing is downloaded.
async function startTray({ quiet = false }: { quiet?: boolean } = {}): Promise<void> {
  if (process.env.RECH_TRAY === "0") return;
  if (!trayGuiAvailable()) {
    if (!quiet) console.log("tray: no desktop GUI session detected — skipped.");
    return;
  }
  const alreadyRunning = () => {
    if (!isTrayRunning()) return false;
    if (!quiet) console.log("tray: already running.");
    return true;
  };
  if (alreadyRunning()) return;
  const tray = quiet ? findApp("rechrome-tray") : await getApp("rechrome-tray");
  if (!tray) return;
  // For "Settings…" in its menu: the window, and for when it isn't here (any more), the command that gets it.
  const settings = findApp("rechrome-settings")?.path;
  const [runtime, script] = selfCommand();
  const canFetch = !whyNotFetched("rechrome-settings");
  mkdirSync(RECH_DIR, { recursive: true });
  // Getting it may have taken minutes, and another command may have started one meanwhile.
  if (alreadyRunning()) return;
  const { pid, problem } = await startApp(tray.path, {
    env: {
      ...(settings ? { RECH_UI_BIN: settings } : {}),
      // Also when there is nothing to tell: otherwise the tray would run what a project's .env.local says.
      RECH_TRAY_RUNTIME: canFetch ? runtime : undefined,
      RECH_TRAY_SCRIPT: canFetch ? script : undefined,
    },
    // At once: on Windows, this file is all that the next command knows of the tray.
    onStart: pid => writeFileSync(TRAY_PID_FILE, String(pid)),
  });
  if (problem) {
    if (pid) try { if (readFileSync(TRAY_PID_FILE, "utf8") === String(pid)) unlinkSync(TRAY_PID_FILE); } catch {}
    if (!quiet) throw new Error(`tray: ${tray.path} didn't start: ${problem}`);
    return;
  }
  if (!quiet) console.log(`tray: started (pid ${pid}).${ownCopyNote("rechrome-tray", tray)}`);
}

/** The last line of `rech setup`: what else there is. */
function sayApps(): void {
  const has = (app: AppName) => !!findApp(app) || !whyNotFetched(app);
  const lines = [
    ...(has("rechrome-settings") ? ["`rech ui` opens the settings window"] : []),
    ...(has("rechrome-tray") && process.env.RECH_TRAY !== "0" && trayGuiAvailable() && !isTrayRunning() ? ["`rech tray show` shows rechrome's icon in the menu bar or taskbar"] : []),
  ];
  if (lines.length) console.log(`\n${lines.join("; ")}.`);
}

function stopTray(): void {
  // Kill every live tray (tracked or untracked), then drop the pidfile. A singleton
  // tray should never have more than one instance, but a crashed/overwritten pidfile
  // can leave orphans the single-slot pidfile no longer points at — reap them too.
  const pids = listTrayPids();
  if (pids.length === 0 && !isTrayRunning()) { console.log("tray: not running."); return; }
  for (const pid of pids) { try { process.kill(pid); } catch {} }
  try { process.kill(parseInt(readFileSync(TRAY_PID_FILE, "utf8"), 10)); } catch {}
  try { unlinkSync(TRAY_PID_FILE); } catch {}
  console.log("tray: stopped. Run `rech tray show` to restore.");
}

async function trayCommand(sub?: string): Promise<void> {
  switch (sub) {
    case "hide": case "stop": case "quit": stopTray(); break;
    case undefined: case "": case "show": case "start": await startTray(); break;
    default:
      console.error(`Unknown tray command: "${sub}". Usage: rech tray [show|hide|stop]`);
      process.exit(1);
  }
}

// The Chromium revision pinned by the playwright-core that the relay (playwright-cli) runs, read
// from its browsers.json. Provisioning must seed with that same build: the relay later reopens the
// profile with it, and a profile written by a newer Chromium (e.g. 156, whose localStorage moved to
// SQLite) loses the seeded token, so the extension mints a new one and the bridge never connects.
export function relayChromiumRevision(cli: string = resolvePlaywrightCli()): string | null {
  try {
    const entry = playwrightCliArgv(cli).at(-1)!;
    let dir = dirname(createRequire(entry).resolve("playwright-core/lib/tools/cli-client/program"));
    for (let i = 0; i < 8 && dir !== dirname(dir); i++, dir = dirname(dir)) {
      const browsers = join(dir, "browsers.json");
      if (!existsSync(browsers)) continue;
      const chromium = JSON.parse(readFileSync(browsers, "utf8")).browsers?.find((b: { name?: string }) => b.name === "chromium");
      return chromium?.revision ? String(chromium.revision) : null;
    }
  } catch {}
  return null;
}

// Resolve a Chromium / Chrome-for-Testing executable from the Playwright browsers cache.
// Managed (provisioned) profiles must run on Chromium because branded Google Chrome 149+ rejects
// --load-extension. Returns null if no Chromium is installed (`npx playwright install chromium`).
function findChromiumForTesting(preferredRevision: string | null = relayChromiumRevision()): string | null {
  // Honor PLAYWRIGHT_BROWSERS_PATH (the user's convention) first, then the platform default —
  // `playwright install` doesn't always write to the env path, so check both.
  const bases = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.platform === "win32" ? join(HOME, "AppData/Local/ms-playwright")
      : process.platform === "darwin" ? join(HOME, "Library/Caches/ms-playwright")
      : join(HOME, ".cache/ms-playwright"),
  ].filter((b): b is string => !!b);
  for (const base of bases) {
    let revs: string[];
    try { revs = readdirSync(base).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => parseInt(b.slice(9)) - parseInt(a.slice(9))); }
    catch { continue; }
    // The relay's own build first; the newest installed one only if it is missing.
    if (preferredRevision) revs = revs.filter(r => r === `chromium-${preferredRevision}`).concat(revs.filter(r => r !== `chromium-${preferredRevision}`));
    for (const rev of revs) {
      const root = join(base, rev);
      const candidates = process.platform === "darwin"
        ? readdirSync(root).filter(d => d.startsWith("chrome-mac")).flatMap(d => {
            const appsDir = join(root, d);
            let apps: string[] = [];
            try { apps = readdirSync(appsDir).filter(a => a.endsWith(".app")); } catch {}
            return apps.map(a => join(appsDir, a, "Contents/MacOS", a.replace(/\.app$/, "")));
          })
        // "chrome-linux64", "chrome-win64": Chrome for Testing, which Playwright installs on x64.
        : process.platform === "win32"
          ? readdirSync(root).filter(d => d.startsWith("chrome-win")).map(d => join(root, d, "chrome.exe"))
          : readdirSync(root).filter(d => d.startsWith("chrome-linux")).map(d => join(root, d, "chrome"));
      for (const c of candidates) if (existsSync(c)) return c;
    }
  }
  return null;
}

// Minimal Chrome DevTools Protocol client over a WebSocket — just enough to create a
// target, attach to it, and evaluate JS. Used to seed the auth token into a managed
// profile's extension localStorage without pulling in the full Playwright dependency.
export class CDPClient {
  private ws: WebSocket;
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private opened: Promise<void>;
  constructor(url: string, private timeoutMs = 30_000) {
    this.ws = new WebSocket(url);
    this.opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error("CDP WebSocket connection timed out")); this.close(); }, timeoutMs);
      this.ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      const fail = () => {
        clearTimeout(timer);
        const error = new Error("CDP WebSocket closed or failed");
        reject(error);
        for (const p of this.pending.values()) p.reject(error);
        this.pending.clear();
      };
      this.ws.addEventListener("error", fail);
      this.ws.addEventListener("close", fail);
    });
    this.ws.addEventListener("message", (ev: MessageEvent) => {
      let msg: any;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : ""); } catch { return; }
      const p = msg.id != null ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    });
  }
  async open(): Promise<void> { await this.opened; }
  send(method: string, params: Record<string, any> = {}, sessionId?: string): Promise<any> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP WebSocket is not open"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const finish = (callback: (value: any) => void, value: any) => {
        clearTimeout(timer);
        this.pending.delete(id);
        callback(value);
      };
      const timer = setTimeout(() => finish(reject, new Error(`CDP ${method} timed out`)), this.timeoutMs);
      this.pending.set(id, { resolve: v => finish(resolve, v), reject: e => finish(reject, e) });
      try { this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch (error) { finish(reject, error); }
    });
  }
  close(): void {
    for (const p of this.pending.values()) p.reject(new Error("CDP client closed"));
    this.pending.clear();
    try { this.ws.close(); } catch {}
  }
}

async function waitForExit(exited: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([exited.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
  } finally { clearTimeout(timer!); }
}

export async function seedExtensionToken(cdp: Pick<CDPClient, "send">, token: string): Promise<void> {
  const { targetId } = await cdp.send("Target.createTarget", { url: `chrome-extension://${EXTENSION_ID}/status.html` });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  // The extension page may still be loading; retry the write until localStorage reflects it.
  let ok = false;
  const expr = `(()=>{try{if(location.origin!==${JSON.stringify(`chrome-extension://${EXTENSION_ID}`)})return 'ERR:Extension page not loaded';localStorage.setItem('auth-token',${JSON.stringify(token)});return localStorage.getItem('auth-token');}catch(e){return 'ERR:'+e.message}})()`;
  let lastError = "Extension page is not ready";
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const r = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId);
    lastError = r?.exceptionDetails?.text || String(r?.result?.value ?? "No evaluation result");
    if (r?.result?.value === token) { ok = true; break; }
    // A target opened before the extension finishes loading can remain on Chrome's
    // error document forever. Evaluating it again cannot finish the navigation.
    const navigation = await cdp.send("Page.navigate", { url: `chrome-extension://${EXTENSION_ID}/status.html` }, sessionId);
    if (navigation.errorText) lastError = navigation.errorText;
    await Bun.sleep(1_000);
  }
  if (!ok) throw new Error(`Could not seed auth token into chrome-extension://${EXTENSION_ID}/: ${lastError}`);
}

// Launch a throwaway Chrome against a dedicated user-data-dir with the unpacked extension
// loaded, then seed `token` into the extension's localStorage (the value `connect.html` checks
// for token-bypass). Headless by default; never touches the user's real Chrome/profiles.
export async function provisionExtensionToken(opts: {
  userDataDir: string; profileDir: string; dist: string; token: string; headed?: boolean; chromeBin?: string;
}): Promise<void> {
  // Branded Google Chrome 149+ rejects --load-extension ("not allowed in Google Chrome"), so a
  // managed profile must be seeded on Chromium / Chrome for Testing, which still honors the flag.
  const chromeBin = opts.chromeBin ?? findChromiumForTesting();
  if (!chromeBin) throw new Error("Chromium / Chrome for Testing not found — run `npx playwright install chromium`");
  const { userDataDir, profileDir, dist, token } = opts;
  mkdirSync(userDataDir, { recursive: true });
  const portFile = join(userDataDir, "DevToolsActivePort");
  try { unlinkSync(portFile); } catch {}
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--profile-directory=${profileDir}`,
    `--load-extension=${dist}`,
    `--disable-extensions-except=${dist}`,
    // Chromium 137+ ignores --load-extension unless this feature is off (Chrome for Testing
    // too): the extension silently never loads and status.html is an error page.
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-search-engine-choice-screen",
    // Match Playwright's unattended macOS launch: no interactive keychain prompt.
    "--password-store=basic",
    "--use-mock-keychain",
  ];
  if (!opts.headed) args.push("--headless=new");
  if (process.platform === "linux") args.push("--no-sandbox");
  args.push("about:blank");
  // Own a separate process group so escalation cannot touch the user's Chrome.
  const proc = cpSpawn(chromeBin, args, { detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  proc.stderr?.on("data", data => { stderr = (stderr + data.toString()).slice(-8_192); });
  let launchError: Error | undefined;
  const exited = new Promise<void>(resolve => {
    proc.once("exit", () => resolve());
    proc.once("error", error => { launchError = error; resolve(); });
  });
  const signal = (value: NodeJS.Signals) => {
    if (!proc.pid) return;
    try {
      if (process.platform === "win32") proc.kill(value);
      else process.kill(-proc.pid, value);
    } catch {}
  };
  const interrupted = (value: NodeJS.Signals) => {
    signal("SIGKILL");
    console.error(`Profile provisioning interrupted (${value})`);
    process.exit(value === "SIGINT" ? 130 : 143);
  };
  const onInt = () => interrupted("SIGINT");
  const onTerm = () => interrupted("SIGTERM");
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onTerm);
  let cdp: CDPClient | null = null;
  let phase = "Chrome startup";
  try {
    // Chrome writes the chosen port to DevToolsActivePort once the debug server is up.
    let port: number | null = null;
    for (let i = 0; i < 600; i++) {
      await Bun.sleep(100);
      const line = (await file(portFile).text().catch(() => "")).split("\n")[0]?.trim();
      if (line && /^\d+$/.test(line)) { port = parseInt(line); break; }
      if (launchError) throw launchError;
      if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(`Chrome exited before opening the DevTools port (${proc.exitCode ?? proc.signalCode})`);
    }
    if (!port) throw new Error("Chrome DevTools port not found (extension may have failed to load)");
    phase = "Chrome DevTools discovery";
    const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(30_000) })).json();
    phase = "Chrome DevTools connection";
    cdp = new CDPClient(ver.webSocketDebuggerUrl as string);
    await cdp.open();
    phase = "Extension token seeding";
    await seedExtensionToken(cdp, token);
    // Graceful close flushes localStorage to the profile's leveldb before we kill Chrome.
    phase = "Chrome shutdown";
    await cdp.send("Browser.close").catch(() => {});
    if (!await waitForExit(exited, 30_000)) throw new Error("Chrome did not exit after flushing the auth token");
    if (readExtensionTokenFromProfile(userDataDir, profileDir, EXTENSION_ID) !== token)
      throw new Error("Chrome exited without persisting the extension auth token");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${phase}: ${message}${stderr.trim() ? `\nChrome stderr:\n${stderr.trim()}` : ""}`.replaceAll(token, "[redacted]"));
  } finally {
    cdp?.close();
    signal("SIGTERM");
    if (!await waitForExit(exited, 2_000)) signal("SIGKILL");
    // Also reap helpers that survived the browser parent exiting.
    signal("SIGKILL");
    await waitForExit(exited, 2_000);
    process.removeListener("SIGINT", onInt);
    process.removeListener("SIGTERM", onTerm);
  }
}

async function provisionProfile(name: string, opts: { headed?: boolean } = {}): Promise<void> {
  // The name doubles as the on-disk profile directory and the registry/URL key, so keep it a
  // simple token and disallow the reserved real-Chrome names to avoid any cross-talk.
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || /^(Default|Profile \d+)$/i.test(name)) {
    console.error(`Invalid profile name: "${name ?? ""}". Use letters/digits/._- (not "Default"/"Profile N").`);
    process.exit(1);
  }
  const dist = EXTENSION_DIST_DIR;
  const userDataDir = join(RECH_DIR, "profiles", name);
  const token = randomBytes(32).toString("base64url");

  console.log(`\n[1/3] Provisioning managed profile "${name}"`);
  ensureExtensionDistInstalled();
  const reloadNote = await extensionReloadNote();
  if (reloadNote) console.log(`      ${reloadNote}`);
  console.log(`      user-data-dir: ${userDataDir}`);
  console.log(`      extension:     ${dist}`);
  console.log(`      Launching ${opts.headed ? "headed" : "headless"} Chrome to seed the auth token...`);
  await provisionExtensionToken({ userDataDir, profileDir: name, dist, token, headed: opts.headed });
  console.log("      Token seeded");

  // [2/3] Daemon URL — reuse the running daemon's key; warn (don't fail) if it isn't up yet.
  console.log(`\n[2/3] Building RECHROME_URL`);
  const url = await getOrCreateUrl();
  const { host, port, protocol, key } = parseUrl(url);
  const healthy = await fetch(serviceUrl(url, "ping"), {
    headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(2000),
  }).then(r => r.ok).catch(() => false);
  if (!healthy) console.log(`      Note: daemon not reachable at ${host}:${port} — run \`rech setup\` once to start it.`);

  const rechUrl = new URL(serviceUrl(url));
  rechUrl.username = key || randomBytes(12).toString("base64url");
  rechUrl.searchParams.set("extension_id", EXTENSION_ID);
  rechUrl.searchParams.set("token", token);
  rechUrl.searchParams.set("profile", name);
  rechUrl.searchParams.set("user_data_dir", userDataDir);
  rechUrl.searchParams.set("load_extension", dist);


  const profileUrl = registeredProfileUrl(rechUrl.toString());
  const newLine = envAssignment(ENV_KEY, profileUrl);

  // [3/3] Register in the token registry so `rech status` lists it and the daemon can resolve it.
  await saveTokenEntry(name, { extensionId: EXTENSION_ID, token, profileDir: name, userDataDir, loadExtension: dist });
  console.log(`\n[3/3] Registered "${name}" in ${TOKENS_FILE}`);

  console.log(`\nDone! RECHROME_URL for "${name}":\n\n  ${newLine}\n`);
  console.log(`Use it per-call:\n  ${ENV_KEY}='${profileUrl}' rech open https://example.com\n`);
  console.log(`Or save it to a project .env.local to make it the default.`);
}

async function exposeProfile(profile: string, host: string, port: number, prefix = "/"): Promise<Listener> {
  const config = await readListeners();
  if (!config) throw new Error("Run rech setup once to initialize listeners");
  // Setup selects this profile's exposure, not the daemon's global bind. Remove
  // only this profile from other scoped listeners; retain all other profiles.
  config.listeners = config.listeners.filter(l => {
    if (l.profiles === "*" || (l.host === host && l.port === port)) return true;
    l.profiles = l.profiles.filter(p => p !== profile);
    return l.profiles.length > 0;
  });
  let listener = config.listeners.find(l => l.host === host && l.port === port);
  if (listener && normalizePrefix(listener.prefix) !== prefix) throw new Error("This port already uses a different prefix; choose --port with a separate port");
  if (prefix !== "/" && listener?.profiles === "*") throw new Error("A prefixed proxy requires a separate scoped listener port");
  if (listener) {
    if (listener.profiles !== "*" && !listener.profiles.includes(profile)) listener.profiles.push(profile);
  } else {
    listener = { name: `listen-${randomBytes(4).toString("hex")}`, host, port, prefix, key: randomBytes(24).toString("base64url"), profiles: [profile] };
    config.listeners.push(listener);
  }
  await writeListeners(config);
  return listener;
}

async function requireListeners() {
  const config = await readListeners();
  if (!config) throw new Error("No listener configuration yet. Run rech setup to migrate the daemon.");
  return config;
}

/** Print rows as left-aligned columns; the first row is the header. */
function printTable(rows: string[][]): void {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => (r[i] ?? "").length)));
  for (const r of rows) console.log(r.map((c, i) => (c ?? "").padEnd(widths[i])).join("  ").trimEnd());
}

/** What differs from the default: uploads off, or host folders open to them. Folders that wait for `--uploads` count too. */
function uploadGrant(l: Listener): string | false {
  const dirs = uploadPolicy(l).hostDirs?.join(", ");
  return l.uploads === false ? `no-uploads${dirs ? ` (--uploads opens ${dirs})` : ""}` : !!dirs && `host-uploads (${dirs})`;
}

async function listListeners(): Promise<void> {
  const config = await requireListeners();
  const rows = [["NAME", "ADDRESS", "PROFILES", "GRANTS", "PUBLIC URL"]];
  for (const l of config.listeners) {
    const grants = l.profiles === "*" ? "full (local)" : [l.eval && "page-eval", l.readSecrets && "read-secrets", l.readCookies && "read-cookies", l.readHeaders && "read-headers", uploadGrant(l), l.keepDownloads && "keep-downloads"].filter(Boolean).join(", ") || "-";
    rows.push([l.name, `${listenerAddress(l)}${normalizePrefix(l.prefix)}`, l.profiles === "*" ? "(all — local management)" : l.profiles.join(", "), grants, l.publicUrl ?? "-"]);
  }
  printTable(rows);
  console.log("");
  printTable(rtcListenerRows(config));
}

/** `rech listener ls`'s WebRTC table. STUN/TURN servers show their username, never the password. */
export function rtcListenerRows(config: ListenerConfig | null): string[][] {
  const rows = [["WEBRTC", "SIGNAL SERVER", "STUN/TURN"]];
  for (const l of rtcListeners(config))
    rows.push([l.name, l.signal, l.builtin ? `public STUN (built in; ${DEFAULT_RTC_NOTE.split(".")[0]})` : l.ice?.length ? l.ice.map(iceLabel).join(", ") : "public STUN"]);
  return rows;
}

/** STUN/TURN servers for a WebRTC listener: --turn URLs, then the URLs held in --turn-env variables. */
export function iceFromOptions(turn: string[] = [], turnEnv: string[] = [], env: Record<string, string | undefined> = process.env): IceServer[] {
  const urls = [...turn];
  for (const name of turnEnv) {
    const value = env[name];
    if (!value) throw new Error(`--turn-env ${name}: that environment variable is empty or unset`);
    urls.push(value);
  }
  return urls.map(parseIceUrl);
}

/** A new WebRTC listener named `name` (or one derived from the signal host), saved to listeners.json. */
export function addRtcListenerTo(config: ListenerConfig, opts: { name?: string; signal: string; ice?: IceServer[] }): RtcListener {
  const signal = normalizeSignal(opts.signal);
  const taken = new Set([...config.listeners.map(l => l.name), ...rtcListeners(config).map(l => l.name), LEGACY_RTC]);
  let name = opts.name;
  if (name !== undefined) {
    if (taken.has(name)) throw new Error(`Listener "${name}" already exists (see rech listener ls)`);
  } else {
    const host = new URL(signal).hostname;
    const base = `webrtc-${(isIP(host.replace(/^\[|\]$/g, "")) ? host : host.split(".")[0]!).replace(/[^a-zA-Z0-9_]+/g, "-").replace(/^-|-$/g, "")}`.slice(0, 36);
    name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
  }
  const listener: RtcListener = { name, kind: "webrtc", signal, ...(opts.ice?.length ? { ice: opts.ice } : {}) };
  (config.rtcListeners ??= []).push(listener);
  return listener;
}

/** The WebRTC listener for a signal URL: the default one, an existing one on that server, or a new one. */
async function ensureRtcListener(signalUrl: string, ice: IceServer[] = []): Promise<string> {
  const signal = normalizeSignal(signalUrl);
  const config = await requireListeners();
  if (!ice.length) {
    const found = rtcListeners(config).find(l => l.signal === signal);
    if (found) return found.name;
  }
  const listener = addRtcListenerTo(config, { signal, ice });
  await writeListeners(config);
  console.log(`Added WebRTC listener "${listener.name}" (${signal}${ice.length ? `; ${ice.map(iceLabel).join(", ")}` : ""}).`);
  return listener.name;
}

async function addWebrtcListener(name: string, opts: { webrtc: string; turn?: string[]; turnEnv?: string[] }): Promise<void> {
  const config = await requireListeners();
  const listener = addRtcListenerTo(config, { name, signal: opts.webrtc, ice: iceFromOptions(opts.turn, opts.turnEnv) });
  await writeListeners(config);
  console.log(`WebRTC listener "${listener.name}" saved (${listener.signal}${listener.ice?.length ? `; ${listener.ice.map(iceLabel).join(", ")}` : ""}).`);
  console.log(`Share over it: rech share <profile> --via ${listener.name}`);
}

async function removeListener(name: string): Promise<void> {
  const config = await requireListeners();
  if (name === DEFAULT_RTC || name === LEGACY_RTC) throw new Error(`"${name}" is built in; it can't be removed. Shares stop using it when they are revoked (rech share revoke <share>).`);
  const rtc = config.rtcListeners?.find(l => l.name === name);
  if (rtc) {
    const using = (await readShares()).shares.filter(s => !s.revokedAt && s.via.includes(name)).map(s => s.label);
    if (using.length) throw new Error(`Shares still use WebRTC listener "${name}": ${using.join(", ")}. Revoke them first (rech share revoke <share>).`);
    config.rtcListeners = config.rtcListeners!.filter(l => l !== rtc);
    await writeListeners(config);
    console.log("WebRTC listener removed; daemon reloads automatically.");
    return;
  }
  const listener = config.listeners.find(l => l.name === name);
  if (!listener) throw new Error("Unknown listener");
  if (listener.profiles === "*") throw new Error("Keep the local management listener for setup and recovery");
  config.listeners = config.listeners.filter(l => l !== listener);
  await writeListeners(config);
  console.log("Listener removed from configuration; daemon reloads automatically.");
  await removeTailscaleServeRoutes(listener);
}

async function resolveProfileKeys(selectors: string[]): Promise<string[]> {
  const registry = await readTokenRegistry(), cache = await readChromeProfileCache();
  const profiles: string[] = [];
  for (const selector of selectors) profiles.push((await resolveGlobalProfile(registry, cache, selector)).email);
  return [...new Set(profiles)];
}

/** Next steps after exposing a listener: proxy it, record where, share. Plain text, so any shell works. */
export function listenerNextSteps(listener: Listener, profile?: string, shareCommand?: string): string[] {
  const prefix = normalizePrefix(listener.prefix);
  const mount = prefix === "/" ? "" : prefix.slice(0, -1);
  return [
    `Expose it through any reverse proxy on port ${listener.port}${mount ? ` (mount ${mount}; stripping it is fine)` : ""}, e.g.:`,
    `  tailscale serve --bg${mount ? ` --set-path=${mount}` : ""} ${listener.port}`,
    `Then record where it is reachable and print the URL to share:`,
    `  rech listener set ${listener.name} --public-url https://<your-host>${prefix}`,
    `  ${shareCommand ?? `rech share ${profile ? JSON.stringify(profile) : "<profile>"}`}`,
  ];
}

async function addListener(name: string, opts: { listen: string; profile: string[]; port?: number; prefix?: string }): Promise<void> {
  const config = await requireListeners();
  const profiles = await resolveProfileKeys(opts.profile);
  const host = chooseListenAddress(await detectListenChoices(), opts.listen);
  const port = opts.port ?? DEFAULT_PORT;
  if (config.listeners.some(l => l.name === name)) throw new Error(`Listener "${name}" already exists; change its profiles with rech listener allow|deny ${name} <profile>`);
  const listener: Listener = { name, host, port, prefix: normalizePrefix(opts.prefix), key: randomBytes(24).toString("base64url"), profiles };
  config.listeners.push(listener);
  await writeListeners(config);
  console.log(`Listener saved for ${host}:${port}; daemon reloads automatically. Credentials are in ~/.rechrome/listeners.json (keep private).`);
  if (isLoopback(host)) for (const line of listenerNextSteps(listener, profiles[0])) console.log(line);
}

function findListener(config: { listeners: Listener[] }, name?: string): Listener {
  if (name) {
    const listener = config.listeners.find(l => l.name === name);
    if (!listener) throw new Error(`Unknown listener "${name}". See rech listener ls.`);
    return listener;
  }
  const scoped = config.listeners.filter(l => l.profiles !== "*");
  if (scoped.length !== 1) throw new Error(`Name a listener: ${config.listeners.map(l => l.name).join(", ")}`);
  return scoped[0];
}

async function listenerPort(name?: string): Promise<void> {
  console.log(findListener(await requireListeners(), name).port);
}

async function allowListener(name: string, selectors: string[]): Promise<void> {
  const config = await requireListeners();
  const added = allowProfiles(config, name, await resolveProfileKeys(selectors));
  await writeListeners(config);
  console.log(added.length ? `Allowed on ${name}: ${added.join(", ")}` : `Already allowed on ${name}; nothing changed.`);
}

async function denyListener(name: string, selectors: string[]): Promise<void> {
  const config = await requireListeners();
  // Accept raw registry keys too, so a profile that no longer resolves can still be removed.
  const keys = [...selectors, ...await resolveProfileKeys(selectors).catch(() => [] as string[])];
  const removed = denyProfiles(config, name, keys);
  await writeListeners(config);
  console.log(removed.length ? `Removed from ${name}: ${removed.join(", ")}` : `Not on ${name}; nothing changed.`);
}

async function rotateKey(name: string): Promise<void> {
  const config = await requireListeners();
  rotateListenerKey(config, name);
  await writeListeners(config);
  console.log(`New key for ${name}; URLs carrying the old key stop working now. Print new ones with: rech share <profile> --listener ${name}`);
}

async function setListener(name: string, opts: { publicUrl?: string; clearPublicUrl?: boolean; uploads?: boolean; uploadTypes?: string[] | null; uploadMaxBytes?: number | null; hostUploadDirs?: string[]; noHostUploads?: boolean; readSecrets?: boolean; readCookies?: boolean; readHeaders?: boolean; keepDownloads?: boolean; evalCode?: boolean }): Promise<void> {
  const config = await requireListeners();
  let listener = config.listeners.find(l => l.name === name);
  if (!listener) throw new Error(`Unknown listener "${name}". See rech listener ls.`);
  if (opts.publicUrl !== undefined || opts.clearPublicUrl) listener = setPublicUrl(config, name, opts.clearPublicUrl ? null : opts.publicUrl ?? null);
  if (opts.uploads !== undefined) {
    if (listener.profiles === "*") throw new Error(`"${name}" is the local management listener: uploads are always on there.`);
    // {} = the defaults (any file type the link holder sends, no size cap); limits that were set stay.
    setUploads(listener, opts.uploads);
  }
  const hostUploads = !!opts.hostUploadDirs?.length || !!opts.noHostUploads, uploadLimits = opts.uploadTypes !== undefined || opts.uploadMaxBytes !== undefined;
  if (hostUploads && listener.profiles === "*") throw new Error(`"${name}" is the local management listener; host-path uploads are set on shared listeners.`);
  if (uploadLimits && listener.profiles === "*") throw new Error(`"${name}" is the local management listener: its uploads take any file type at any size.`);
  if (hostUploads || uploadLimits) {
    // Also while uploads are off: the limits then wait until they are on.
    const policy = { ...uploadPolicy(listener) };
    if (opts.noHostUploads) delete policy.hostDirs;
    else if (hostUploads) policy.hostDirs = [...new Set([...(policy.hostDirs ?? []), ...opts.hostUploadDirs!.map(d => realpathSync(resolve(d)))])];
    if (opts.uploadTypes === null) delete policy.contentTypes; else if (opts.uploadTypes) policy.contentTypes = opts.uploadTypes;
    if (opts.uploadMaxBytes === null) delete policy.maxBytes; else if (opts.uploadMaxBytes !== undefined) policy.maxBytes = opts.uploadMaxBytes;
    validateUploadPolicy(policy);
    setUploads(listener, listener.uploads !== false, policy);
  }
  if (opts.readSecrets !== undefined) {
    if (listener.profiles === "*") throw new Error(`"${name}" is the local management listener: read-secret is always available there.`);
    if (opts.readSecrets) listener.readSecrets = true; else delete listener.readSecrets;
  }
  if (opts.readCookies !== undefined) {
    if (listener.profiles === "*") throw new Error(`"${name}" is the local management listener: read-cookie is always available there.`);
    if (opts.readCookies) listener.readCookies = true; else delete listener.readCookies;
  }
  if (opts.readHeaders !== undefined) {
    if (listener.profiles === "*") throw new Error(`"${name}" is the local management listener: read-headers is always available there.`);
    if (opts.readHeaders) listener.readHeaders = true; else delete listener.readHeaders;
  }
  if (opts.evalCode !== undefined) {
    if (listener.profiles === "*") throw new Error(`"${name}" is the local management listener: eval is always available there.`);
    if (opts.evalCode) listener.eval = true; else delete listener.eval;
  }
  if (opts.keepDownloads !== undefined) { if (opts.keepDownloads) listener.keepDownloads = true; else delete listener.keepDownloads; }
  await writeListeners(config);
  if (opts.evalCode !== undefined) console.log(opts.evalCode ? `${name}: page eval on. Links can execute JavaScript in pages in these profiles, read page data and act as signed-in accounts. Use only with trusted clients. Host-process run-code, raw CDP and CLI overrides remain unavailable` : `${name}: page eval off`);
  if (opts.keepDownloads !== undefined) console.log(opts.keepDownloads ? `${name}: browser downloads are also kept on this host (each is logged)` : `${name}: browser downloads go to the client only, then are deleted here`);
  if (opts.readCookies !== undefined) console.log(opts.readCookies ? `${name}: read-cookie on. Anyone with this link can copy any cookie (HttpOnly session cookies included) of any site its profiles are signed in to, which is enough to take over those sessions; --allow-domain only checks the domain the caller names. Each read is logged without the value` : `${name}: read-cookie off`);
  if (opts.readSecrets !== undefined) console.log(opts.readSecrets ? `${name}: read-secret on. Anyone with this link can copy the value of any field (saved passwords included) on any site its profiles have open; --allow-domain only checks the site the caller names. Each read is logged without the value` : `${name}: read-secret off`);
  if (opts.readHeaders !== undefined) console.log(opts.readHeaders ? `${name}: read-headers on. Anyone with this link can capture response status + headers for any site its profiles reach; credential header values (cookie, authorization, tokens) and URL query values are redacted. Each capture is logged without those values` : `${name}: read-headers off`);
  if (opts.publicUrl !== undefined || opts.clearPublicUrl) console.log(listener.publicUrl ? `${name} is reachable at ${listener.publicUrl}` : `${name}: public URL cleared`);
  const uploadsOff = listener.uploads === false, policy = uploadPolicy(listener), dirs = policy.hostDirs;
  // Switching uploads on brings the folders back that were allowed before: say so, also when they are switched off.
  if (hostUploads || (opts.uploads !== undefined && dirs)) {
    if (!dirs) console.log(`${name}: host-path uploads off`);
    else if (uploadsOff) console.log(`${name}: uploads are off; --uploads allows host-path uploads from ${dirs.join(", ")}${opts.uploads === false ? " again" : ""} (--no-host-uploads takes them away)`);
    else console.log(`${name}: host-path uploads allowed from ${dirs.join(", ")} (rech upload --host <path>; each is logged)`);
  }
  if (opts.uploads !== undefined) console.log(opts.uploads ? `${name}: uploads on (rech upload <file>; ${describeUploadPolicy(policy)})` : `${name}: uploads off`);
  else if (uploadLimits) console.log(uploadsOff ? `${name}: uploads are off; when they are on, they take ${describeUploadPolicy(policy)}` : `${name}: uploads take ${describeUploadPolicy(policy)}`);
}

const hideKey = (url: string) => url.replace(/([#&?]key=)[^&]*/, "$1…");

async function urlList(): Promise<void> {
  const config = await requireListeners();
  const rows = [["LISTENER", "PROFILE", "LOCAL", "PUBLIC"]];
  for (const l of config.listeners) {
    const local = `http://${listenerAddress(l)}${normalizePrefix(l.prefix)}`;
    for (const profile of l.profiles === "*" ? ["(all profiles)"] : l.profiles) rows.push([l.name, profile, local, l.publicUrl ?? "-"]);
  }
  printTable(rows);
  const wide = config.listeners.filter(l => l.profiles !== "*" && l.profiles.length > 1);
  if (wide.length) console.log(`\nOne key covers several profiles on: ${wide.map(l => `${l.name} (${(l.profiles as string[]).length})`).join(", ")}. Anyone with such a link can use each of them.`);
  const tailscale = formatTailscaleHealth(await inspectTailscaleServe(config.listeners));
  if (tailscale.length) console.log(`\n${tailscale.join("\n")}`);
  console.log(`\nPrint a full URL (contains the secret key): rech share <profile>, or rech share --all`);
}

/**
 * Ways an env file holding a connection secret could leak: tracked or committed in git, not
 * git-ignored (one `git add .` away), or readable by other users. Warnings only — rech keeps
 * working; the caller prints them. Empty when the file looks safe or doesn't exist.
 */
export async function secretFileWarnings(path: string, platform = process.platform): Promise<string[]> {
  const warnings: string[] = [];
  const st = await stat(path).catch(() => null);
  if (!st?.isFile()) return warnings;
  const dir = dirname(path), name = basename(path);
  if (await gitOutput(["rev-parse", "--is-inside-work-tree"], dir) === "true") {
    const untrack = `git rm --cached ${JSON.stringify(name)} (in ${dir}) and add it to .gitignore`;
    // Only a currently tracked file counts: an old commit of a since-untracked file held an older key.
    if (await gitOutput(["ls-files", "--", name], dir)) {
      if (await gitOutput(["log", "-1", "--format=%h", "--", name], dir))
        warnings.push(`${path} is committed to git, so its key is in the repo history. Ask the host for a fresh link (they rotate the key), then ${untrack}.`);
      else warnings.push(`${path} is staged in git; committing it would publish its key. Run ${untrack}.`);
    }
    else if (!(await gitOutput(["check-ignore", "--", name], dir)))
      warnings.push(`${path} is not git-ignored; a \`git add .\` would commit its key. Add it to .gitignore.`);
  }
  if (platform !== "win32" && (st.mode & 0o077))
    warnings.push(`${path} is readable by other users (mode ${(st.mode & 0o777).toString(8)}). Run: chmod 600 ${JSON.stringify(path)}`);
  return warnings;
}

/** Print secretFileWarnings for a file that holds RECHROME_URL. Never throws. */
async function warnSecretFile(path: string | undefined): Promise<void> {
  if (!path || path === "environment") return;
  for (const w of await secretFileWarnings(path).catch(() => [])) console.error(`[rech] ⚠ ${w}`);
}

/** Write RECHROME_URL to this project's .rechrome/.env.local (the folder git-ignores itself). */
async function saveProjectUrl(url: string): Promise<string> {
  const { dataDir } = await getClientIdentity();
  await ensureProjectDir(dataDir);
  return writeEnvUrl(join(dataDir, ".env.local"), url);
}

/** Write RECHROME_URL to ~/.rechrome/.env.local: the default for every project without its own. */
async function saveGlobalUrl(url: string): Promise<string> {
  mkdirSync(dirname(GLOBAL_ENV_FILE), { recursive: true });
  return writeEnvUrl(GLOBAL_ENV_FILE, url);
}

/** Write a file whole or not at all: a temp file beside it, then rename (atomic on one filesystem). */
export async function writeAtomic(path: string, data: string, mode?: number): Promise<void> {
  // A symlinked .env.local stays a link: write the file it points to.
  // Follow links by hand: realpath fails on a dangling one, whose target we still create.
  for (let hops = 0; hops < 8; hops++) {
    let target: string;
    try { target = readlinkSync(path); } catch { break; } // not a link, or not there yet
    path = resolve(dirname(path), target);
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, data, mode === undefined ? {} : { mode });
    if (mode !== undefined) await chmod(tmp, mode);
    renameSync(tmp, path);
  } catch (error) { try { unlinkSync(tmp); } catch { /* never written */ } throw error; }
}

export const PROJECT_DIR_README = `# .rechrome/

rech's state for this project (like .git/). It ignores itself: see .gitignore.

- .env.local  RECHROME_URL for this project. Holds a key: keep it private.
- output/     files rech commands saved (screenshots, snapshots, downloads).

Safe to delete; rech recreates it. More: https://github.com/snomiao/rechrome
`;

/** Create <project>/.rechrome with its .gitignore ("*") and README, so a key in it is never committed. */
export async function ensureProjectDir(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const gitignore = join(dir, ".gitignore");
  if (!existsSync(gitignore)) await writeAtomic(gitignore, "*\n");
  const readme = join(dir, "README.md");
  if (!existsSync(readme)) await writeAtomic(readme, PROJECT_DIR_README);
}

/** Replace RECHROME_URL in an env file, keeping its other lines; owner-only, since the URL holds a key. */
async function writeEnvUrl(envPath: string, url: string): Promise<string> {
  const lines = (await file(envPath).text().catch(() => "")).split("\n").filter(l => l.trim() && !l.startsWith(`${ENV_KEY}=`));
  await writeAtomic(envPath, [...lines, envAssignment(ENV_KEY, url), ""].join("\n"), 0o600);
  await recordSavedLink(envPath).catch(() => {}); // only bookkeeping for later warnings
  return envPath;
}

/** Env files rech saved a RECHROME_URL into: paths only, never the URLs (they hold keys). */
export const SAVED_LINKS_FILE = join(RECH_DIR, "saved-links.json");

async function readSavedLinks(): Promise<string[]> {
  const value = await file(SAVED_LINKS_FILE).json().catch(() => []);
  return Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : [];
}

async function recordSavedLink(envPath: string): Promise<void> {
  const path = resolve(envPath), known = await readSavedLinks();
  if (known.includes(path)) return;
  mkdirSync(dirname(SAVED_LINKS_FILE), { recursive: true });
  await writeFile(SAVED_LINKS_FILE, JSON.stringify([...known, path], null, 2) + "\n", { mode: 0o600 });
}

/** The RECHROME_URL an env file sets, or null. */
function savedUrlIn(envPath: string): string | null {
  try { return parseBunEnvFile(readFileSync(envPath, "utf8"))[ENV_KEY] || null; } catch { return null; }
}

/**
 * One warning per saved link that worked with `before`'s listeners and is stale with `after`'s:
 * a listener change (rm, rotate-key, deny, setup moving a profile) that breaks a link rech
 * saved says so, with the fix, instead of the link failing later in some other project.
 * Links that were already stale stay quiet: this change didn't break them.
 */
export function savedLinksBrokenBy(before: Listener[], after: Listener[], saved: { path: string; url: string }[]): string[] {
  return saved.flatMap(({ path, url }) => {
    if (staleLinkHint(url, before)) return [];
    const hint = staleLinkHint(url, after, path);
    return hint ? [`[rech] warning: a saved link stops working: ${hint}`] : [];
  });
}

/** writeListeners, then warn about saved links the write broke (see savedLinksBrokenBy). */
async function writeListeners(config: ListenerConfig): Promise<void> {
  const before = await readListeners().catch(() => null);
  await writeListenersFile(config);
  if (!before) return;
  const saved = (await readSavedLinks()).flatMap(path => { const url = savedUrlIn(path); return url ? [{ path, url }] : []; });
  for (const line of savedLinksBrokenBy(before.listeners, config.listeners, saved)) console.error(line);
}

/**
 * What would shadow the machine-wide RECHROME_URL from `cwd`: the shell's own RECHROME_URL, or the
 * nearest project env file that sets one (searched the way loadNearestEnv walks). Null when none does.
 */
export function warnShadowedConnection(source: string) {
  console.warn(`[rech] The new link was saved, but commands in this directory still use the link from ${source}.
` +
    (source === "your shell's RECHROME_URL" ? "Unset RECHROME_URL in this shell to use your saved connection." :
      "To switch this project, run rech connect --project here. To use the global link, remove only the RECHROME_URL override from the file shown above."));
}

export function nearerUrlSource(cwd: string, inherited: boolean, globalFile = GLOBAL_ENV_FILE): string | null {
  if (inherited) return "your shell's RECHROME_URL";
  const globalReal = (() => { try { return realpathSync(globalFile); } catch { return globalFile; } })();
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const path of [join(dir, ".rechrome", ".env.local"), join(dir, ".env.local")]) {
      if (path === globalFile || path === globalReal) return null;
      const text = (() => { try { return readFileSync(path, "utf8"); } catch { return ""; } })();
      if (text.split("\n").some(line => line.trimStart().startsWith(`${ENV_KEY}=`))) return path;
    }
    if (dirname(dir) === dir) return null;
  }
}

type ConnectedShare = { share?: string; device?: { id: string; name: string; approved: boolean }; profiles: string[]; webrtc: boolean; sessions?: { name: string; device: string }[] };

/** The first non-empty, trimmed line of a blob — a share link never contains spaces or newlines, so
 *  this tolerates a trailing newline (echo/pbpaste) or a file that also holds a comment line. */
export function firstLink(raw: string): string {
  return raw.split(/\r?\n/).map(s => s.trim()).find(line => line && !line.startsWith("#")) ?? "";
}

/** Env vars `rech connect` reads the link from, in order, when no argument/--file is given. */
export const CONNECT_ENV_KEYS = ["RECH_CONNECT_URL", ENV_KEY] as const;

/** The connect link from the shell environment only: a RECHROME_URL loaded from a saved .env.local is
 *  the current connection, not a new link to connect, so only keys the process inherited count.
 *  `canAsk`: a person can paste the link, so an exported RECHROME_URL only counts when it is an invite. */
export function connectEnvLink(env: Record<string, string | undefined> = process.env, inherited: Set<string> = inheritedEnvKeys, canAsk = false): string | undefined {
  for (const key of CONNECT_ENV_KEYS) {
    const v = inherited.has(key) ? env[key]?.trim() : undefined;
    if (v && !(canAsk && key === ENV_KEY && !/\brech1_(invite|reusable)_/.test(v))) return v;
  }
  return undefined;
}

/** Resolve the connect link from argv, stdin (`-`), a file, or the environment (RECH_CONNECT_URL,
 *  then RECHROME_URL). A share link carries a `rech1_` secret, so passing it as an argv positional
 *  exposes it in `ps` and shell history; `-`/`--file`/env keep it off the command line. Exactly one
 *  source may be given; with none, the environment is used if set. */
/** Does this look like something `rech connect` accepts: a bare rech1_ token or an http(s) link? */
export function connectLinkProblem(link: string): string | null {
  if (!link) return "Nothing pasted.";
  if (looksLikeToken(link)) return null;
  try {
    const u = new URL(link);
    if (u.protocol === "http:" || u.protocol === "https:") return null;
  } catch {}
  return "That is not a share link (https://…#rech1_…) or a rech1_ token.";
}

/** Ask for the link in the terminal with nothing echoed; re-asks on an invalid paste (3 tries). */
export async function promptConnectLink(ask: (q: string) => Promise<string | null> = q => askLine(q, true), warn: (m: string) => void = m => process.stderr.write(m + "\n")): Promise<string> {
  for (let i = 0; i < 3; i++) {
    const raw = await ask("Paste the share link (hidden): ");
    if (raw === null) throw new Error("No link entered.");
    const link = firstLink(raw);
    const problem = connectLinkProblem(link);
    if (!problem) return link;
    warn(`  ${problem}`);
  }
  throw new Error("No valid link entered.");
}

export async function resolveConnectLink(url: string | undefined, file: string | undefined, readStdin: () => Promise<string> = () => Bun.stdin.text(), opts: { fromEnv?: boolean; envLink?: (canAsk: boolean) => string | undefined; isTTY?: boolean; prompt?: () => Promise<string> } = {}): Promise<string> {
  const envLink = opts.envLink ?? (canAsk => connectEnvLink(undefined, undefined, canAsk));
  if (opts.fromEnv) {
    if (url !== undefined || file !== undefined) throw new Error("Pass the link as an argument, as - (stdin), via --file or --from-env, not more than one.");
    const link = envLink(false);
    if (!link) throw new Error(`--from-env: set ${CONNECT_ENV_KEYS.join(" or ")} in the environment.`);
    return link;
  }
  if (file !== undefined) {
    if (url !== undefined) throw new Error("Pass the link as an argument, as - (stdin) or via --file, not more than one.");
    let raw: string;
    try { raw = readFileSync(file, "utf8"); }
    catch { throw new Error(`Could not read the link file ${file}.`); }
    const link = firstLink(raw);
    if (!link) throw new Error(`No link found in ${file}.`);
    return link;
  }
  // yargs renders a bare `-` positional as "" (empty string); treat both as "read from stdin".
  if (url === "-" || url === "") {
    const link = firstLink(await readStdin());
    if (!link) throw new Error("No link on stdin. Pipe the link in, e.g. pbpaste | rech connect -");
    return link;
  }
  if (url === undefined) {
    const canAsk = opts.isTTY ?? !!process.stdin.isTTY, link = envLink(canAsk);
    if (link) return link;
    // A person at a terminal: ask for it with hidden input, so it never lands in argv or history.
    if (canAsk) return (opts.prompt ?? (() => promptConnectLink()))();
    throw new Error("Which link? rech connect '<link>'  —  or keep it off the command line: rech connect --file <path>, printf %s \"$LINK\" | rech connect -, or RECH_CONNECT_URL=… rech connect");
  }
  return url;
}

async function connect(url: string, opts: { global?: boolean; project?: boolean } = {}, shared?: ConnectedShare): Promise<void> {
  if (opts.global && opts.project) throw new Error("Pass --global or --project, not both.");
  // An admin link (admin.ts) only ever opens the settings page; it is never a browser connection.
  if (/\brech1_admin_/.test(url)) throw new Error("That is an admin link: it opens a machine's rechrome settings in a browser, never a browser session. Open it in a browser. To drive a profile, ask for a share link instead (rech share <profile> on that machine).");
  // A bare rech1_ token means the default signal server.
  if (looksLikeToken(url)) url = `${DEFAULT_SIGNAL}#${url.trim()}`;
  const share = shareLinkParts(url);
  if (share && !shared) {
    // node-datachannel's native threads can keep the process alive after every connection is
    // closed, so the command leaves explicitly: done, it must not hang on.
    try { await connectShare(url, share, opts); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
    process.exit(0);
  }
  if (share && shared) return saveConnection(url, opts, shared);
  const parsed = parseUrl(url);
  if (!parsed.key) throw new Error("That URL has no key (#key=…). Ask the host for the full URL from: rech share <profile>");
  const response = await fetch(serviceUrl(url, "ping"), { headers: { Authorization: `Bearer ${parsed.key}` }, signal: AbortSignal.timeout(5000) })
    .catch(error => { throw new Error(`Could not reach ${serviceUrl(url)}: ${error instanceof Error ? error.message : error}`); });
  if (response.status === 401) throw new Error("The daemon rejected this key; ask the host for a fresh URL (keys change on rech listener rotate-key).");
  if (!response.ok) throw new Error(`${serviceUrl(url, "ping")} answered ${response.status}; is the proxy pointing at the listener?`);
  const body = await response.json().catch(() => ({})) as { listener?: string; profiles?: string[] | "*" };
  if (parsed.profileDirectory && Array.isArray(body.profiles) && !body.profiles.includes(parsed.profileDirectory))
    throw new Error(`Connected, but listener "${body.listener}" does not allow profile "${parsed.profileDirectory}".`);
  // Where to save: the flag, else ask in a terminal (this project by default), else this project.
  let global = !!opts.global;
  if (!opts.global && !opts.project && isInteractive()) {
    const { dataDir } = await getClientIdentity();
    const choice = await promptChoice("Use this link for:", [
      { label: `This project only  (${join(dataDir, ".env.local")})`, value: "project" },
      { label: `Every project on this machine without its own link  (${GLOBAL_ENV_FILE})`, value: "global" },
    ], 0);
    if (!choice) throw new Error("Cancelled; nothing saved.");
    global = choice === "global";
  }
  // A machine running its own daemon would stop reaching its own Chrome from every project without a link.
  if (global && !(await isLocalDaemon(url)) && (await readListeners().catch(() => null))?.listeners.length)
    console.error(`[rech] warning: this machine runs its own rech daemon. Projects without their own RECHROME_URL will now use ${serviceUrl(url)}, not this machine's Chrome. Undo: remove ${ENV_KEY} from ${GLOBAL_ENV_FILE}`);
  const saved = global ? await saveGlobalUrl(url) : await saveProjectUrl(url);
  console.log(`Connected to ${serviceUrl(url)}${body.listener ? ` (listener ${body.listener})` : ""}. Saved RECHROME_URL ${global ? "for every project on this machine" : "for this project"}: ${saved}`);
  await warnSecretFile(saved);
  const shadow = global ? nearerUrlSource(process.cwd(), inheritedEnvKeys.has(ENV_KEY)) : null;
  if (shadow) warnShadowedConnection(shadow);
  if (Array.isArray(body.profiles) && body.profiles.length > 1) {
    console.log(`This link shares ${body.profiles.length} profiles:`);
    for (const p of body.profiles) console.log(`  ${p}${p === parsed.profileDirectory ? "  (default)" : ""}`);
    console.log(`${parsed.profileDirectory ? "Use another" : "Pick one"} per command: rech --profile <name> open https://example.com   (see them again with rech profile)`);
  }
}

/** Save a share device's link (after connectShare redeemed or checked it) and say what it gives. */
async function saveConnection(url: string, opts: { global?: boolean; project?: boolean }, shared: ConnectedShare): Promise<void> {
  let global = !!opts.global;
  if (!opts.global && !opts.project && isInteractive()) {
    const { dataDir } = await getClientIdentity();
    const choice = await promptChoice("Use this link for:", [
      { label: `This project only  (${join(dataDir, ".env.local")})`, value: "project" },
      { label: `Every project on this machine without its own link  (${GLOBAL_ENV_FILE})`, value: "global" },
    ], 0);
    if (!choice) throw new Error("Cancelled; nothing saved.");
    global = choice === "global";
  }
  const saved = global ? await saveGlobalUrl(url) : await saveProjectUrl(url);
  await warnSecretFile(saved);
  const via = shared.webrtc ? `WebRTC via ${new URL(url).host}` : serviceUrl(url);
  console.log(`Connected to share "${shared.share ?? "?"}" (${via}) as device ${shared.device?.name ?? "?"} (${shared.device?.id ?? "?"}).`);
  console.log(`Saved this device's own link ${global ? "for every project on this machine" : "for this project"}: ${saved}`);
  const shadow = inheritedEnvKeys.has(ENV_KEY) ? "your shell's RECHROME_URL"
    : global ? nearerUrlSource(process.cwd(), false) : null;
  if (shadow) warnShadowedConnection(shadow);
  if (shared.webrtc) console.log("Commands reach this host through a local loopback bridge; a 127.0.0.1 address in the connection log is expected.");
  console.log(`The invite you used no longer works for anyone else.`);
  if (shared.device && !shared.device.approved) console.log(`\nThe host must approve this device before it can drive the browser: rech share approve ${shared.share} ${shared.device.id}`);
  if (shared.profiles.length > 1) {
    console.log(`\nThis share has ${shared.profiles.length} profiles:`);
    for (const p of shared.profiles) console.log(`  ${p}`);
    console.log(`Pick one per command: rech --profile <name> open https://example.com   (see them again with rech profile)`);
  } else if (shared.profiles.length === 1) console.log(`Profile: ${shared.profiles[0]}. Try: rech open https://example.com`);
  if (shared.sessions?.length) {
    console.log(`\nOpen sessions on this share:`);
    for (const x of shared.sessions) console.log(`  ${x.name}  (device ${x.device})`);
  }
}

export function detectSetupAgent(env: Record<string, string | undefined> = process.env): "Codex" | "Claude Code" | null {
  // These are hints, not proof of identity or permission to automate the desktop.
  if (env.RECH_SETUP_AGENT === "none") return null;
  if (env.RECH_SETUP_AGENT === "codex") return "Codex";
  if (env.RECH_SETUP_AGENT === "claude") return "Claude Code";
  const enabled = (value: string | undefined) => !!value && !["0", "false"].includes(value.toLowerCase());
  if (enabled(env.CODEX_THREAD_ID) || enabled(env.CODEX_CI) || enabled(env.CODEX_SANDBOX)) return "Codex";
  if (enabled(env.CLAUDECODE) || enabled(env.CLAUDE_CODE_ENTRYPOINT)) return "Claude Code";
  return null;
}

export function setupAgentGuidance(agent: "Codex" | "Claude Code", platform = process.platform): string {
  const skillPath = join(import.meta.dir, "skills", "rechrome-setup", "SKILL.md");
  return [
    `[rech] ${agent} environment detected — setup guidance:`,
    `  Read the setup skill: ${skillPath}`,
    "  Keep this setup process alive while installing; retain and poll its terminal session.",
    "  Piped stdin is supported: supply prompt answers and close stdin so setup can start.",
    "  Use the available Computer Use skill for the selected profile's Load unpacked flow; follow its approval rules.",
    ...(platform === "darwin" ? ["  macOS: in the folder picker, use Command+Shift+G and the extension path shown in the guide."] : []),
    "  If desktop control is unavailable, leave setup running and give the user the exact remaining step.",
    "  Never restart the user's Chrome. Let setup detect the token; do not print credentials.",
    "  Wait for bridge verification and registration before reporting success; preserve the default profile unless asked to change it.",
    "  Agent detection does not grant permissions. Set RECH_SETUP_AGENT=none to hide these hints.",
  ].join("\n");
}

/**
 * What setup may take from the saved RECHROME_URL for this machine's own daemon. Only a loopback
 * daemon URL describes it. A share link or another machine's URL (an https WebRTC link, say) does
 * not: setup used to take its scheme and ping https://127.0.0.1 against the plain-HTTP daemon,
 * reinstall the daemon and give up. On a first setup its port and bearer key would also have
 * become the local listener's. serve speaks TLS only when RECH_TLS_CERT and RECH_TLS_KEY are readable.
 */
export function localDaemonBase(saved: string, tls: boolean): { protocol: "http" | "https"; port: number; key?: string } {
  try {
    if (!shareLinkParts(saved)) {
      const { host, port, protocol, key } = parseUrl(saved);
      if (isLoopback(host.replace(/^\[(.*)\]$/, "$1")) || host === "localhost") return { protocol, port, key: key || undefined };
    }
  } catch {}
  return { protocol: tls ? "https" : "http", port: DEFAULT_PORT };
}

async function setup(opts: SetupOptions = {}): Promise<void> {
  const prefix = normalizePrefix(opts.prefix);
  if (opts.port !== undefined && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)) throw new Error("--port must be between 1 and 65535");
  migrateWindowsLaunchers();
  const agent = detectSetupAgent();
  if (agent) console.error(setupAgentGuidance(agent));
  if (opts.profile !== undefined) {
    try {
      validateChromeProfileSelector(opts.profile);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      envWatcher?.close();
      process.exit(1);
    }
  }
  const { createInterface } = await import("readline");
  const isTTY = process.stdin.isTTY ?? false;
  let rl: ReturnType<typeof createInterface> | null = null;
  let stdinQueue: string[] | null = null;
  if (isTTY) {
    rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on("SIGINT", () => { rl?.close(); envWatcher?.close(); process.exit(130); });
  } else {
    // Pre-read all piped stdin lines so readline close doesn't block later prompts
    stdinQueue = await new Promise<string[]>(resolve => {
      const lines: string[] = [];
      const r = createInterface({ input: process.stdin });
      r.on("line", l => lines.push(l));
      r.on("close", () => resolve(lines));
    });
  }
  const ask = (q: string, def = "") => {
    if (stdinQueue !== null) { const ans = stdinQueue.shift() ?? def; process.stdout.write(q + ans + "\n"); return Promise.resolve(ans); }
    return askInTerminal(rl!, q).then(ans => ans || def);
  };

  // [1/5] Daemon
  console.log("\n○ [1/5] Detecting networks and configuring the daemon...");
  const listenChoices = await detectListenChoices();

  // Defer persistence until daemon prerequisites have passed; daemonInstall saves the URL.
  const tls = isReadable(process.env.RECH_TLS_CERT) && isReadable(process.env.RECH_TLS_KEY);
  const previous = localDaemonBase(await getOrCreateUrl(false), tls);
  let config = await readListeners();
  if (!config) {
    const previousHost = process.env.RECH_HOST || "127.0.0.1";
    const local: Listener = { name: "local", host: "127.0.0.1", port: previous.port, key: previous.key ?? randomBytes(12).toString("base64url"), profiles: "*" };
    config = { version: 1, listeners: [local] };
    const registered = Object.keys(await readTokenRegistry());
    if (!isLoopback(previousHost) && registered.length && previousHost !== "0.0.0.0" && previousHost !== "::") {
      config.listeners.push({ name: "existing-remote", host: previousHost, port: previous.port, key: randomBytes(24).toString("base64url"), profiles: registered });
      console.log("      Existing remote exposure retained for registered profiles with a new scoped listener key.");
    }
    await writeListeners(config);
  }
  const management = config.listeners.find(l => l.profiles === "*" && isLoopback(l.host));
  if (!management) throw new Error("Setup requires a loopback management listener in ~/.rechrome/listeners.json");
  const managementUrl = (scheme: string) => `${scheme}://${management.key}@${listenerAddress(management)}${normalizePrefix(management.prefix)}`;
  // Connect the profile locally first; who else may reach it is asked at the end (setupShareStep),
  // once the bridge works. --listen still picks the exposure up front, for scripts.
  let desiredBind = management.host;
  if (opts.listen) desiredBind = chooseListenAddress(listenChoices, opts.listen);
  let url = "";
  const pingManagement = () => fetch(serviceUrl(url, "ping"), {
    headers: { Authorization: `Bearer ${management.key}` }, signal: AbortSignal.timeout(2000),
  }).then(async r => r.ok && (await r.json()).multiListener === true).catch(() => false);
  await waitForRestart(management.host);
  // The running daemon decides the scheme; the saved URL's is only the first guess.
  let running = false;
  for (const scheme of new Set([previous.protocol, tls ? "https" : "http"])) {
    url = managementUrl(scheme);
    if ((running = await pingManagement())) break;
  }
  if (!running) {
    // A reinstalled daemon speaks TLS only with the certificate in this environment.
    url = managementUrl(tls ? "https" : "http");
    // A one-time source upgrade restarts only the daemon, never Chrome. Subsequent
    // listener changes are reloaded in place by the running daemon.
    try {
      await ensureDaemonManager(ask, opts.yes);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      rl?.close();
      envWatcher?.close();
      process.exit(1);
    }
    process.env.RECH_HOST = management.host;
    await daemonInstall(url);
    let ready = false;
    for (let i = 0; i < 15; i++) {
      await Bun.sleep(1000);
      if (await pingManagement()) { ready = true; break; }
    }
    if (!ready) throw new Error("Local management listener did not start; inspect rech status and daemon logs");
  } else if (IS_WINDOWS) {
    // Repair older installs even when setup can reuse the already-running daemon.
    const mgr = daemonManager();
    if (mgr.id === "pm2" && !pm2WindowsAutostart(mgr.bin, true))
      throw new Error("Windows pm2 autostart verification failed.");
  }
  const { port, protocol, key: serveKey } = parseUrl(url);
  console.log(`✓ [1/5] Local management daemon verified; requested profile access: ${desiredBind}`);

  const cache = await readChromeProfileCache(), access = cache ? undefined : chromeAccess();
  // Without access, the person names the profile, and a page of the extension sends the token once they allow it.
  const isBlocked = access?.state === "blocked";
  if (!cache && !isBlocked) {
    console.error(`      Chrome profiles not found: ${profileCacheProblem ?? "Local State not read"}`);
    if (process.platform === "darwin" && (process.env.SSH_CONNECTION || process.env.SSH_TTY)) console.error("      Over SSH, macOS usually doesn't let setup read Chrome's folder. Run `rech setup` in Terminal at the screen of this Mac.");
    rl?.close(); process.exit(1);
  }
  const userDataDir = access?.state === "blocked" ? access.userDataDir : await findChromeUserDataDir();
  const computer = hostname().replace(/\.local$/, "");
  // Started from SSH, Chrome has the rights of SSH, and may not find the one that is open.
  const remote = isBlocked && process.platform === "darwin" && (process.env.SSH_CONNECTION || process.env.SSH_TTY) ? computer : undefined;
  if (isBlocked) {
    console.log(`      Setup may not read Chrome's folder (${userDataDir}), so you choose the profile, and allow setup to use it in Chrome.`);
    if (process.platform === "darwin") console.log("      With Full Disk Access for your terminal, setup finds both by itself: docs/macos-daemon.md.");
  }

  async function pickKnownProfile(): Promise<[string, ChromeProfileInfo] | null> {
    const profiles = knownProfiles(userDataDir!, await readTokenRegistry());
    const picked = ({ dir, key }: KnownProfile): [string, ChromeProfileInfo] => [dir, key ? { user_name: key } : {}];
    const choose = (selector: string) => {
      try { return picked(chooseKnownProfile(selector, userDataDir!, profiles)); }
      catch (error) { console.error(`      ${error instanceof Error ? error.message : String(error)}`); return null; }
    };
    if (opts.profile !== undefined) return choose(opts.profile);
    profiles.forEach(({ dir, key }, i) => console.log(`        ${String(i + 1).padStart(2)}.  ${(key ?? "").padEnd(32)}  [${dir}]`));
    // Where no folder can be seen, there may be more than the registered ones.
    if (profiles.length === 1 && pathState(join(userDataDir!, "Default")) !== "blocked") return picked(profiles[0]!);
    for (;;) {
      const answer = (await ask(profiles.length ? "\n      Profile number, or the Profile Path that chrome://version shows in that profile: "
        : "\n      Open chrome://version in the profile that you want, and paste its Profile Path here: ")).trim();
      if (!answer) return null;
      const choice = /^\d+$/.test(answer) ? profiles[Number(answer) - 1] : undefined, profile = choice ? picked(choice) : choose(answer);
      if (profile || !isTTY) return profile;
    }
  }

  async function pickProfile(exclude: Set<string>): Promise<[string, ChromeProfileInfo] | null> {
    if (isBlocked) return pickKnownProfile();
    const available = Object.entries(cache!).filter(([dir]) => !exclude.has(dir));
    if (!available.length) return null;
    available.forEach(([dir, info], i) =>
      console.log(`        ${String(i + 1).padStart(2)}.  ${(info.user_name || "(no email)").padEnd(32)}  ${(info.name || "").padEnd(20)}  [${dir}]`)
    );
    if (opts.profile !== undefined) {
      let match: [string, ChromeProfileInfo] | null;
      try {
        match = resolveChromeProfileSelector(available, opts.profile);
      } catch (error) {
        console.error(`      ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
      if (match) console.log(`      selected: ${match[1].user_name || "(no email)"} [${match[0]}]`);
      return match;
    }
    if (available.length === 1) {
      console.log(`      Only one profile available — selecting: ${available[0][1].user_name || available[0][0]}`);
      return available[0];
    }
    if (!isTTY) console.log("      [agent] Provide profile number on next stdin line, or rerun with --profile <email|name|folder>");
    const answer = await ask("\n      Profile number: ");
    const idx = parseInt(answer.trim()) - 1;
    if (isNaN(idx) || idx < 0 || idx >= available.length) return null;
    return available[idx];
  }

  let guide: ReturnType<typeof createSetupGuide> | undefined;
  let person: Person = { isThere: isTTY && !opts.yes, hasLoadedAgain: false, hasDeclined: false };
  // Asked once: it takes PowerShell a second or two.
  let desktop: Promise<WindowsDesktopSession | undefined> | undefined;
  const desktopSession = async () => IS_WINDOWS ? desktop ??= inspectWindowsSession().catch(() => undefined) : undefined;
  /**
   * Has somebody load the extension's folder in this profile, or load it `again`. `optional`: setup can go on without.
   * `hasToken` is left out when setup is over: then the guide in the browser says that all is done, and closes.
   */
  async function showSetupWay(profileDir: string, profileDisplay: string, o: { again: boolean; optional: boolean; hasToken?: () => boolean; allow?: { address: () => string | undefined; onOpen: () => void }; signal: AbortSignal }) {
    // The window on Windows has no button for the page on which the person allows setup to have the token.
    const hasOwn = hasWindow() && !(isBlocked && IS_WINDOWS);
    const { url, openPage } = guide!, chrome = hasOwn ? findChromeBinary() : null, { hasToken, again, optional, allow, signal } = o;
    const start = (address: string) => chrome ? { chrome, args: chromePageArguments(userDataDir!, profileDir, address, isBlocked) } : undefined;
    const page: OpenPage | undefined = chrome ? { id: openPage.id, ...start(openPage.url)! } : undefined, statusPage = start(STATUS_PAGE), log = setupLog(LOG_DIR);
    const how = await showTheWay({
      facts: () => extensionProgress(userDataDir!, profileDir, EXTENSION_DIST_DIR),
      profile: profileDisplay, folder: EXTENSION_DIST_DIR, again, optional, signal, page, statusPage, hasToken: statusPage && hasToken, guideUrl: hasToken && url,
      allow: allow && { page: () => { const address = allow.address(); return address ? start(address) : undefined; }, onOpen: allow.onOpen },
      openWindow: !hasOwn ? undefined : IS_WINDOWS ? async () => openWindowsView(RECH_DIR, await desktopSession()) : hasWindow() ? () => openMacView(RECH_DIR, log) : undefined,
      openWebGuide: async () => { if (hasToken) await openWebGuide(profileDir, profileDisplay); },
      say: text => console.log(`      ${text}`), log,
    });
    person = afterGuide(person, how, { again, optional });
    return how;
  }
  const atScreen = async (profile: string, address: string, open: () => unknown) =>
    openAtScreen({ sessionId: (await desktopSession())?.sessionId, remote, profile, address, open, say: text => console.log(`      ${text}`) });
  const openWebGuide = (profileDir: string, profileDisplay: string) => atScreen(profileDisplay, guide!.url, async () => {
    console.log(`      Live setup guide: ${guide!.url}`);
    if (!await openSetupGuide(profileDir, guide!.url))
      console.log(`      ${IS_WINDOWS ? "Open chrome://extensions/ in the selected profile, as the guide says." : "Open chrome://extensions/ in the selected profile if the tab did not open."}`);
  });
  const tokenIn = (text: string | undefined) => /^(?:PLAYWRIGHT_MCP_EXTENSION_TOKEN=)?([\w-]{20,256})$/.exec(text?.trim() ?? "")?.[1];
  /**
   * Where setup may not read Chrome's folder: waits until the person allows it in a page of the extension, or pastes the token.
   * `showsWay`: the extension may not be loaded yet. `current`: what "Retry connection" in the guide tries again.
   */
  async function getTokenFromPage(profileDir: string, profileDisplay: string, { showsWay, current }: { showsWay: boolean; current?: string }): Promise<string | undefined> {
    const say = (text: string) => console.log(`      ${text}`), stop = new AbortController(), deadline = Date.now() + 15 * 60_000;
    let token: string | undefined, typed: string | undefined, code: string | undefined, openedAt: number | undefined, isAsking = false, hasHelped = false, hasExplained = false, hasOpenedHere = false;
    const explainBlocked = () => {
      if (!hasExplained) say(`If Chrome says that the page is blocked, the extension isn't loaded in this profile yet. Load ${EXTENSION_DIST_DIR} at chrome://extensions, then reload that tab.`);
      hasExplained = true;
    };
    const open = async (address: string) => {
      hasOpenedHere = true;
      openedAt ??= Date.now();
      try {
        await atScreen(profileDisplay, address, () => {
          const chrome = findChromeBinary();
          say(`${chrome ? "Opening a page of the extension. If none comes, open" : "Open"} this in Chrome, in the profile ${profileDisplay}: ${address}`);
          if (chrome) Bun.spawn([chrome, ...chromePageArguments(userDataDir!, profileDir, address, isBlocked)], { stdout: "ignore", stderr: "ignore", detached: true, windowsHide: true });
        });
      } catch (error) { say(`The page could not be opened: ${error instanceof Error ? error.message : String(error)}`); }
      explainBlocked();
    };
    const opensInWindow = () => {
      openedAt ??= Date.now();
      if (!hasExplained && handover.address) say(`The window opens this in Chrome, in the profile ${profileDisplay}: ${handover.address}`);
      explainBlocked();
    };
    /** Every question takes the token too. Enter alone opens the page, unless one has asked already: another one would end that. */
    const askHere = (question: string) => {
      if (!rl || isAsking) return;
      isAsking = true;
      rl.question(`      ${question}`, { signal: stop.signal }, answer => {
        isAsking = false;
        typed = tokenIn(answer);
        if (typed) return;
        if (answer.trim()) say("That is no token of the extension.");
        else if (!code && handover.address) void open(handover.address);
      });
    };
    const handover = guide!.startHandover({
      computer, profile: profileDisplay,
      onCode: shown => { code = shown; say(`A page in Chrome asks to hand over the token. Press Allow there if it shows ${shown}.`); },
      onNewAddress: address => {
        say(`Another page has asked, so ${code} is no longer valid.${address ? " This is the new one:" : " There were too many, so setup takes no more pages."}`);
        code = undefined;
        if (address) void open(address);
      },
    });
    let showing: Promise<unknown> | undefined;
    if (showsWay)
      showing = showSetupWay(profileDir, profileDisplay, { again: false, optional: false, hasToken: () => !!token, allow: { address: () => handover.address, onOpen: opensInWindow }, signal: stop.signal })
        // Without a terminal, only the guide in the browser can say when the folder is loaded.
        .then(how => how === "closed" && !rl && !code && !stop.signal.aborted ? openWebGuide(profileDir, profileDisplay) : undefined)
        .catch(error => console.error(`      The guide could not be shown: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => { showing = undefined; });
    guide!.update("extension", `Setup may not read Chrome's folder, so it can't see whether the extension is there. ${showsWay ? "Load it, then open its page, as described below" : "Open its page, as described below in step 2"}, and press Allow there.`);
    try {
      for (; Date.now() < deadline; await Bun.sleep(250)) {
        token = handover.take() ?? tokenIn(guide!.takeToken()) ?? typed;
        if (token) return token;
        if (guide!.takeRetry() && current) return current;
        const { address } = handover, isWanted = guide!.takePageRequest();
        if (address && isWanted) await open(address);
        // Nobody but the person can tell when the folder is loaded. Before that, Chrome shows the page as blocked.
        else if (address && !code && !hasOpenedHere && !showing) {
          if (!showsWay || remote) await open(address);
          else if (rl) askHere("Once the extension is loaded, press Enter here. A page of it opens then: ");
          else if (!hasExplained) {
            say(`Once the extension is loaded, press "${OPEN_ASKING_PAGE}" in the guide, or open this in Chrome, in the profile ${profileDisplay}: ${address}`);
            explainBlocked();
          }
        }
        if (address && (code || openedAt === undefined || Date.now() - openedAt < 20_000)) continue;
        if (!hasHelped) say(`${address ? "No Allow in that page? " : ""}Copy the token from ${STATUS_PAGE}, and paste it ${rl ? "here or " : ""}in the guide, under "${TOKEN_HELP}": ${guide!.url}`);
        hasHelped = true;
        askHere(address && !code ? "Token, or Enter to open the page again: " : "Token: ");
      }
      return undefined;
    } finally {
      handover.close();
      stop.abort();
      await showing;
    }
  }
  async function getExtAndToken(profileDir: string, profileDisplay: string, _profileKey: string, providedToken?: string): Promise<{ extId: string; token: string } | null> {
    // Chrome would make a new profile. Where setup may not look, pickKnownProfile has made sure.
    const folder = userDataDir ? pathState(join(userDataDir, profileDir)) : "missing";
    if (!userDataDir || folder === "missing" || (folder === "blocked" && !isBlocked)) {
      console.error(`      Chrome has no folder for this profile: ${profileDir}`);
      return null;
    }
    ensureExtensionDistInstalled();
    const reloadNote = await extensionReloadNote();
    if (reloadNote) console.log(`      ${reloadNote}`);
    guide?.close();
    guide = createSetupGuide(EXTENSION_DIST_DIR, profileDisplay, isBlocked ? remote ? "address" : "button" : undefined);
    if (isBlocked) {
      // It had the extension when it was registered.
      const isRegistered = knownProfiles(userDataDir, await readTokenRegistry()).some(({ dir, key }) => dir === profileDir && !!key);
      const token = tokenIn(providedToken) ?? await getTokenFromPage(profileDir, profileDisplay, { showsWay: !isRegistered });
      if (token) return { extId: EXTENSION_ID, token };
      guide.update("error", "Setup timed out after 15 minutes. Run setup again to resume.");
      console.error("      No token came in 15 minutes; run setup again to resume.");
      return null;
    }
    const before = extensionProgress(userDataDir, profileDir, EXTENSION_DIST_DIR), wanted = extensionManifest(EXTENSION_DIST_DIR)?.version;
    const isOld = before.isOurs && before.enabled && isBehind(before, wanted, extensionChangedAt(EXTENSION_DIST_DIR));
    // Setup went on with whatever extension it found, and still does when nobody loads another one.
    const optional = !!await findInstalledExtension(profileDir);
    const stop = new AbortController();
    let showing: Promise<unknown> | undefined;
    let ready: { extId: string; token: string } | undefined;
    if (guideNeed({ progress: before, isOld, wanted, hasSomebody: person.isThere }) !== "no")
      showing = showSetupWay(profileDir, profileDisplay, { again: isOld, optional, hasToken: () => ready?.extId === EXTENSION_ID, signal: stop.signal })
        .catch(error => console.error(`      The guide could not be shown: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => { showing = undefined; });
    const deadline = Date.now() + 15 * 60_000;
    let statusOpenedFor: string | undefined;
    const isTokenLate = tokenWait();
    let terminalToken: string | undefined;
    let guideToken: string | undefined; // the guide gives it only once, and the window may still be open
    let manualPromptStarted = false;
    const promptAbort = new AbortController();
    try {
      while (Date.now() < deadline) {
        const found = await findInstalledExtension(profileDir);
        if (!found) {
          isTokenLate(undefined);
          guide.update("extension", waitingForExtension(process.platform, extensionProgress(userDataDir, profileDir, EXTENSION_DIST_DIR)));
          await Bun.sleep(1000);
          continue;
        }
        const extId = found.id;
        guide.setExtensionId(extId);
        guideToken = guide.takeToken() || guideToken;
        const manual = guideToken || terminalToken || providedToken;
        const candidate = manual?.replace(/^PLAYWRIGHT_MCP_EXTENSION_TOKEN=/, "").trim();
        const automatic = userDataDir ? readExtensionTokenFromProfile(userDataDir, profileDir, extId) : null;
        const token = candidate && /^[A-Za-z0-9_-]{20,256}$/.test(candidate) ? candidate : automatic;
        ready = token ? { extId, token } : undefined;
        const isLate = isTokenLate(ready ? undefined : extId);
        // The one it has now may be the wrong or the old one: the person is just loading the right one.
        if (ready && showing && person.isThere && (optional || !extensionProgress(userDataDir, profileDir, EXTENSION_DIST_DIR).isOurs)) {
          await Bun.sleep(1000);
          continue;
        }
        if (ready) {
          guide.update("bridge", "Extension and token detected. Testing the browser connection…");
          console.log(`      Extension ${extId} and auth token detected${candidate ? " (provided token)" : " automatically: nothing has to be copied"}`);
          return ready;
        }
        if (!isLate) {
          guide.update("token", "Extension installed. It makes its token by itself, which takes a few seconds. You don't have to copy anything.");
          await Bun.sleep(1000);
          continue;
        }
        guide.update("token", `Extension installed, but setup can't find its token yet. Open the extension status page using the link under "${TOKEN_HELP}". If that doesn't help, paste the token there.`);
        if (statusOpenedFor !== extId && !showing) { // else the window opens it
          statusOpenedFor = extId;
          const statusPage = `chrome-extension://${extId}/status.html`;
          await atScreen(profileDisplay, statusPage, () => openInChromeProfile(profileDir, statusPage));
          console.log(`      Watching for the token automatically. You can also paste it in the live guide: ${guide.url}`);
        }
        if (rl && !manualPromptStarted) {
          manualPromptStarted = true;
          rl.question("      Optional fallback — paste token here (automatic detection continues): ", { signal: promptAbort.signal }, answer => { terminalToken = answer.trim(); });
        }
        await Bun.sleep(1000);
      }
      if (ready) return ready; // somebody was still busy with the window
      guide.update("error", "Setup timed out after 15 minutes. Run setup again to resume.");
      console.error("      Extension/token detection timed out; run setup again to resume.");
      return null;
    } finally {
      promptAbort.abort();
      stop.abort();
      await showing;
    }
  }

  // [2/5] Primary profile
  console.log("\n○ [2/5] Select Chrome profile:");
  const picked = await pickProfile(new Set());
  if (!picked) { console.error("      Invalid selection"); rl?.close(); process.exit(1); }
  const [profileDir, profileInfoSel] = picked;
  const profileDisplay = profileInfoSel.user_name || profileInfoSel.name || profileDir;
  console.log(`✓ [2/5] Profile resolved: ${profileDisplay} [${profileDir}]`);

  // [3/5] Extension + token for primary profile
  console.log("\n○ [3/5] Checking extension...");
  const profileEmail = profileInfoSel.user_name || profileDir;
  const primary = await getExtAndToken(profileDir, profileDisplay, profileEmail, opts.token);
  if (!primary) { await Bun.sleep(1500); guide?.close(); rl?.close(); process.exit(1); }
  const { extId } = primary;
  let token = primary.token;
  console.log("✓ [3/5] Extension and token detected");

  // Build RECHROME_URL, verify the selected profile can complete a real extension
  // handshake, then show it before asking where to save.
  const rechUrl = editableConnectionUrl(url);
  if (!rechUrl.username) rechUrl.username = randomBytes(12).toString("base64url");
  rechUrl.searchParams.set("extension_id", extId);
  rechUrl.searchParams.set("token", token);
  rechUrl.searchParams.set("profile", profileEmail);
  if (userDataDir) rechUrl.searchParams.set("user_data_dir", userDataDir);

  console.log(`\n○ [4/5] Verifying extension bridge for ${profileDisplay}...`);
  const probeSession = `s${randomBytes(3).toString("hex")}`;
  // Until it is saved, the daemon finds the account's former folder under its name, or none. So the check names the folder.
  const former = (await readTokenRegistry())[profileEmail];
  let isRegistered = isRegisteredAt(former, profileDir, userDataDir);
  if (former && !isRegistered) console.log(`      ${movingNote(profileEmail, former, profileDir, userDataDir, " once the connection works")}`);
  const probeProfile = isRegistered ? profileEmail : profileDir;
  const probeIdentity = await getClientIdentity();
  probeIdentity.profile = probeProfile;
  const probeEnv: Record<string, string> = {
    PLAYWRIGHT_MCP_EXTENSION_ID: extId,
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: token,
    PLAYWRIGHT_MCP_PROFILE_DIRECTORY: probeProfile,
    ...(userDataDir ? { PLAYWRIGHT_MCP_USER_DATA_DIR: userDataDir } : {}),
  };
  /** What the daemon says about the extension's link in each registered profile. */
  const extensionLinks = () => fetch(serviceUrl(url, "ping"), { headers: { Authorization: `Bearer ${management.key}` }, signal: AbortSignal.timeout(5000) })
    .then(async r => (await r.json()).extensionLinks as Record<string, string | null> | undefined).catch(() => undefined);
  let seenLink: string | null | undefined;
  /** To call while a session is open: the extension gets its link a moment later. */
  const lookAtLink = async (ms: number) => {
    seenLink = undefined;
    if (!isRegistered) return; // it would be the link in the former folder
    for (const end = Date.now() + ms; ; await Bun.sleep(250)) {
      const links = await extensionLinks();
      if (links) seenLink = links[profileEmail] ?? null;
      if (!links || runningVersion(seenLink) || Date.now() > end) return;
    }
  };
  let bridgeVerified = false;
  let bridgeError = "";
  let bridgeDeadline = Date.now() + 15 * 60_000;
  do {
    guide?.takeRetry();
    guide?.update("bridge", "Extension and token detected. Testing the browser connection…");
    try {
      const probe = await probeSetupBridge(rechUrl.toString(), probeSession, probeEnv, probeIdentity, callServe, hasWindow() ? () => lookAtLink(5000) : undefined);
      bridgeVerified = probe.status === 0;
      if (bridgeVerified) {
        console.log("✓ [4/5] Extension bridge connected successfully");
      } else {
        const diagnostic = probe.stderr.trim() || probe.stdout.trim() || `bridge probe exited ${probe.status}`;
        bridgeError = diagnostic;
        console.error(`      Extension bridge verification failed: ${diagnostic}`);
      }
    } catch (error) {
      bridgeError = error instanceof Error ? error.message : String(error);
      console.error(`      Extension bridge verification failed: ${bridgeError}`);
    }

    if (bridgeVerified) break;
    // It may be the token of another profile, allowed in the wrong window. Nothing is saved yet.
    if (isBlocked && mayBeWrongToken(bridgeError) && (!opts.token || setupBridgeCanRetry(isTTY, !!guide, !!opts.yes))) {
      console.log(`      The extension in this profile didn't take the token. It may be the one of another profile: allow it again, in the window of ${profileDisplay}.`);
      const next = await getTokenFromPage(profileDir, profileDisplay, { showsWay: false, current: token });
      if (!next) {
        console.error("      No token came in 15 minutes, and nothing was saved; run setup again.");
        break;
      }
      token = next;
      bridgeDeadline = Date.now() + 15 * 60_000; // it has to be tried, however late it came
      rechUrl.searchParams.set("token", token);
      probeEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token;
      continue;
    }
    // Unattended setup cannot click the guide's Retry button. Previously it waited
    // silently for fifteen minutes after a failed handshake (or even with no guide).
    if (!setupBridgeCanRetry(isTTY, !!guide, !!opts.yes)) break;
    const safeError = bridgeError.replaceAll(token, "[redacted]").replaceAll(serveKey, "[redacted]").slice(0, 700);
    guide?.update("error", connectionFailed(safeError));
    if (guide && !guide.isUsed) await openWebGuide(profileDir, profileDisplay); // it has the button, and a field for the token
    while (Date.now() < bridgeDeadline && !guide?.takeRetry()) await Bun.sleep(500);
    const replacement = guide?.takeToken() || (userDataDir ? readExtensionTokenFromProfile(userDataDir, profileDir, extId) : null);
    if (replacement) {
      token = replacement;
      rechUrl.searchParams.set("token", token);
      probeEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token;
    }
  } while (Date.now() < bridgeDeadline);
  if (!bridgeVerified) {
    guide?.update("error", "Connection check timed out. Run setup again after reloading the extension.");
    await Bun.sleep(1500);
    guide?.close();
    rl?.close();
    envWatcher?.close();
    process.exitCode = 1;
    return;
  }
  guide?.update("save", "Browser connection verified! Finish the configuration prompts in the terminal.");
  await saveTokenEntry(profileEmail, { extensionId: extId, token, profileDir, userDataDir: userDataDir ?? undefined });
  isRegistered = true;
  const existingPrefix = prefix !== "/" ? (await readListeners())?.listeners.find(l => l.host === desiredBind && l.profiles !== "*" && normalizePrefix(l.prefix) === prefix) : undefined;
  const exposurePort = opts.port ?? existingPrefix?.port ?? (prefix !== "/" ? port + 1 : port);
  // Setup runs again after updates, so it leaves the profile's other listeners alone unless it is told where to listen.
  const exposure = opts.listen || opts.port || prefix !== "/" ? await exposeProfile(profileEmail, desiredBind, exposurePort, prefix) : management;
  const tailscaleChoice = listenChoices.find(c => c.kind === "tailscale")?.address;
  rechUrl.hostname = exposure.host;
  rechUrl.port = String(exposure.port);
  rechUrl.username = exposure.key;
  rechUrl.pathname = normalizePrefix(exposure.prefix);
  // Ensure the newly bound listener is live before offering its connection URL.
  let exposed = false;
  for (let i = 0; i < 20; i++) {
    const response = await fetch(serviceUrl(rechUrl.toString(), "ping"), { headers: { Authorization: `Bearer ${exposure.key}` }, signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (response?.ok) { exposed = true; break; }
    await Bun.sleep(250);
  }
  if (!exposed) throw new Error("Profile registered, but its listener did not become reachable. Check for an occupied port or an unavailable interface.");
  if (prefix !== "/" && exposure.host === "127.0.0.1") {
    // Detect only; never change the Serve config without the user running the command themselves.
    const serve = await detectTailscaleServe(exposure.port, prefix);
    if (serve.routeUrl) {
      console.log(`      Tailscale Serve route found: ${serve.routeUrl} → ${protocol}://${listenerAddress(exposure)}${prefix.slice(0, -1)}`);
      console.log(`      Remote RECHROME_URL (secret; for other tailnet machines):\n        ${rebaseConnectionUrl(serve.routeUrl, rechUrl.toString())}`);
    } else {
      console.log(`      Tailscale Serve command (run separately): tailscale serve --bg --https=443 --set-path=${prefix.slice(0, -1)} ${protocol}://${listenerAddress(exposure)}${prefix.slice(0, -1)}`);
      if (serve.dnsName) console.log(`      Then remote clients can use:\n        ${rebaseConnectionUrl(`https://${serve.dnsName}${prefix}`, rechUrl.toString())}`);
      else console.log(`      For remote clients, use https://<your-machine-tailnet-name>${prefix} with this listener's bearer key and profile query.`);
    }
    console.log(`      The URL saved below is the local loopback one.`);
  } else if (tailscaleChoice && exposure.host === tailscaleChoice) {
    console.log(`      This binds the raw Tailscale IP over plain HTTP. For an HTTPS tailnet URL instead, run:`);
    console.log(`        rech setup --profile ${JSON.stringify(profileEmail)} --listen local --prefix=rechrome`);
    console.log(`      then expose it with tailscale serve (setup prints the command and the remote URL).`);
  }
  const newLine = envAssignment(ENV_KEY, registeredProfileUrl(rechUrl.toString()));

  console.log("\n○ [5/5] Connection verified. Save connection configuration:");
  console.log(`\n${newLine}\n`);
  if (!isTTY) console.log(`  [agent] Provide save destination on next stdin line: 1=cwd, 2=cwd rechrome-only, 3=home, 4=skip\n`);

  const pwdEnvPath = join(process.cwd(), ".env.local");
  const pwdRechPath = join(process.cwd(), ".rechrome", ".env.local");
  const homeEnvPath = join(HOME, ".env.local");
  // Show whether each target already exists so it's clear we'll update (merge) vs create.
  const tag = async (p: string) => (await file(p).exists()) ? "exists → will update" : "new file";
  const [pwdTag, pwdRechTag, homeTag] = await Promise.all([tag(pwdEnvPath), tag(pwdRechPath), tag(homeEnvPath)]);
  const saveChoice = (await ask(
    `Save to:\n  1. ${pwdEnvPath} (current dir) [${pwdTag}] [default]\n  2. ${pwdRechPath} (current dir, rechrome-only) [${pwdRechTag}]\n  3. ${homeEnvPath} (user home) [${homeTag}]\n  4. Skip saving URL (register profile only)\n\n  Choice [1]: `
  )).trim();
  if (saveChoice !== "4") {
    const globalEnvPath = saveChoice === "3" ? homeEnvPath : saveChoice === "2" ? pwdRechPath : pwdEnvPath;
    if (saveChoice === "2") await ensureProjectDir(join(process.cwd(), ".rechrome"));
    const existedBefore = await file(globalEnvPath).exists();
    const existing = await file(globalEnvPath).text().catch(() => "");
    const keysToRemove = ["PLAYWRIGHT_MCP_USER_DATA_DIR", "PLAYWRIGHT_MCP_EXTENSION_ID", "PLAYWRIGHT_MCP_EXTENSION_TOKEN", "PLAYWRIGHT_MCP_PROFILE_DIRECTORY"];
    let lines = existing.trimEnd().split("\n").filter(l => !keysToRemove.some(k => l.startsWith(`${k}=`)));
    const rechIdx = lines.findIndex(l => l.startsWith("RECHROME_URL="));
    if (rechIdx >= 0) lines[rechIdx] = newLine;
    else lines.push(newLine);
    await writeAtomic(globalEnvPath, lines.join("\n").trim() + "\n", 0o600);
    console.log(`\n${existedBefore ? "Updated" : "Created"} ${globalEnvPath}`);
  }

  // Save primary to token registry
  await saveTokenEntry(profileEmail, { extensionId: extId, token, profileDir, userDataDir: userDataDir ?? undefined });

  console.log("✓ [5/5] Profile registration saved");
  guide?.update("ready", "Success — extension installed, token detected, browser connected, and profile registered.");
  await guide?.deliverSuccess();

  // Only now does the daemon say which version runs in this profile.
  const wanted = extensionManifest(EXTENSION_DIST_DIR)?.version;
  if (hasWindow() && wanted) {
    await renewWorker({
      links: extensionLinks, seen: seenLink,
      profile: profileEmail, wanted, hasAsked: person.hasLoadedAgain, canAsk: person.isThere && !person.hasDeclined && !isBlocked, // nothing would tell that it was loaded again
      ask: async () => await showSetupWay(profileDir, profileDisplay, { again: true, optional: true, signal: AbortSignal.timeout(10 * 60_000) }) === "done",
      linkInSession: async () => {
        seenLink = undefined;
        await probeSetupBridge(rechUrl.toString(), probeSession, probeEnv, probeIdentity, callServe, () => lookAtLink(10_000)).catch(() => {});
        return seenLink;
      },
      say: text => console.log(`      ${text}`),
    });
  }
  guide?.close();

  // Additional profiles
  const configured = new Set([profileDir]);
  // Those are saved without a check, and a token could be the one of another profile.
  if (isBlocked) console.log("\nFor another profile, run `rech setup` again.");
  while (!isBlocked) {
    const more = (await ask("\nAdd another profile? [y/N]: ")).trim().toLowerCase();
    if (more !== "y" && more !== "yes") break;
    const remaining = Object.entries(cache!).filter(([dir]) => !configured.has(dir));
    if (!remaining.length) { console.log("      No more profiles available."); break; }
    console.log("\n      Select additional profile:");
    const extra = await pickProfile(configured);
    if (!extra) { console.log("      Skipped."); continue; }
    const [extraDir, extraInfo] = extra;
    const extraDisplay = extraInfo.user_name || extraInfo.name || extraDir;
    const extraEmail = extraInfo.user_name || extraDir;
    console.log(`\n      Setting up: ${extraDisplay}`);
    const result = await getExtAndToken(extraDir, extraDisplay, extraEmail);
    if (!result) { guide?.close(); console.log("      Skipped."); continue; }
    const extraFormer = (await readTokenRegistry())[extraEmail];
    if (extraFormer && !isRegisteredAt(extraFormer, extraDir, userDataDir)) console.log(`      ${movingNote(extraEmail, extraFormer, extraDir, userDataDir, "")}`);
    await saveTokenEntry(extraEmail, { extensionId: result.extId, token: result.token, profileDir: extraDir, userDataDir: userDataDir ?? undefined });
    configured.add(extraDir);
    guide?.update("bridge", "Token registered. Run setup for this profile to verify its browser connection.");
    guide?.markRegistered();
    await Bun.sleep(1500);
    guide?.close();
    console.log(`      Saved token for ${extraDisplay}`);
  }
  // The share step asks with its own prompts (a hidden one for TURN passwords): free stdin first.
  rl?.close();
  if (bridgeVerified && isTTY && !opts.listen && !opts.skipShare) await setupShareStep(profileEmail);
  envWatcher?.close();
  if (bridgeVerified)
    console.log(`\nDone! Test with:\n  rech open github.com/snomiao`);
  else
    console.error(`\nSetup was saved, but the selected profile did not pass the bridge check. Reload the extension at chrome://extensions and run \`rech setup --profile ${profileEmail}\` again.`);
  const reloadNote = await extensionReloadNote(); // what step 3 said scrolled away, and may be done by now
  if (reloadNote) console.log(`\n${reloadNote}`);
}

const SIGNAL_SELFHOST_DOC = "https://github.com/snomiao/rechrome/blob/main/docs/signal-selfhost.md";

/** One entry of the share picker: an existing listener (`via`) or a new one to create (`kind`). */
export type TransportItem = { key: string; label: string; via?: string; kind?: "lan" | "tailscale" | "webrtc" };

/**
 * The share picker's transports: existing scoped listeners, the WebRTC listeners (the built-in
 * default included), then new ones for the networks detected here. "local" is always on, so it is
 * shown above the list, not offered in it. `tailscaleHost`: the machine's MagicDNS name.
 */
export function transportMenu(listeners: Listener[], rtc: RtcListener[], choices: ListenChoice[], tailscaleHost?: string): TransportItem[] {
  const menu: TransportItem[] = [];
  const add = (item: Omit<TransportItem, "key">) => menu.push({ key: String(menu.length + 1), ...item });
  for (const l of listeners.filter(l => l.profiles !== "*"))
    add({ label: `${l.name}  (${l.publicUrl ?? `${listenerAddress(l)}${normalizePrefix(l.prefix)}`})`, via: l.name });
  for (const l of rtc)
    add({ label: `${l.name}  (WebRTC via ${new URL(l.signal).host}${l.builtin ? `; ${DEFAULT_RTC_NOTE.split(".")[0]}` : ""})`, via: l.name });
  const lan = choices.find(c => c.kind === "lan");
  if (lan) add({ label: `+ new LAN listener  (http://${lan.address}, machines on this network)`, kind: "lan" });
  const ts = choices.find(c => c.kind === "tailscale");
  if (ts) add({ label: `+ new tailscale listener  (${tailscaleHost ?? ts.address}, your tailnet)`, kind: "tailscale" });
  add({ label: "+ new WebRTC listener…  (your own signal server, optional TURN)", kind: "webrtc" });
  return menu;
}

/** The picker's answer: numbers separated by commas or spaces; empty picks nothing. */
export function parseTransportPicks(answer: string, menu: TransportItem[]): TransportItem[] {
  const keys = answer.trim().split(/[\s,]+/).filter(Boolean);
  const picked: TransportItem[] = [];
  for (const key of keys) {
    const item = menu.find(m => m.key === key);
    if (!item) throw new Error(`Enter numbers from 1 to ${menu.length}, separated by commas or spaces (empty: share nothing).`);
    if (!picked.includes(item)) picked.push(item);
  }
  return picked;
}

/** Ask one line in the terminal; with `hidden`, nothing typed is echoed (passwords). null on EOF. */
async function askLine(question: string, hidden = false): Promise<string | null> {
  const { createInterface } = await import("readline");
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: !!process.stdin.isTTY });
  if (hidden) (rl as any)._writeToOutput = (text: string) => { if (text.startsWith(question)) process.stderr.write(question); };
  return new Promise(resolve => {
    let answered = false;
    rl.question(question, answer => { answered = true; if (hidden) process.stderr.write("\n"); rl.close(); resolve(answer); });
    rl.once("close", () => { if (!answered) resolve(null); });
  });
}

const NO_TRANSPORT_LINES = (profile: string) => [
  `Pick how other machines reach ${profile} (rech share has no default):`,
  `  rech share ${profile} --lan             machines on this network`,
  `  rech share ${profile} --tailscale       your tailnet`,
  `  rech share ${profile} --webrtc          any network, via the public signal server (${DEFAULT_RTC_NOTE.split(".")[0]})`,
  `  rech share ${profile} --webrtc=<url>    any network, via your own signal server`,
  `  rech share ${profile} --via <listener>  an existing listener (rech listener ls)`,
  `Or run it in a terminal to pick from a list.`,
];
export const noTransportError = (profile: string) => new Error(NO_TRANSPORT_LINES(JSON.stringify(profile)).join("\n"));

/**
 * The share picker (rech share in a terminal, and setup's last step): tick the listeners to
 * share over, creating new ones as asked. Returns the share's `via`; empty means share nothing.
 */
async function pickShareTransports(profiles: string[], label: string): Promise<string[]> {
  const config = await requireListeners();
  const choices = await detectListenChoices();
  const tailscaleHost = choices.some(c => c.kind === "tailscale")
    ? (JSON.parse(await runTailscale(["status", "--json"]) ?? "null")?.Self?.DNSName as string | undefined)?.replace(/\.$/, "") : undefined;
  const menu = transportMenu(config.listeners, rtcListeners(config), choices, tailscaleHost);
  console.error(`\nShare ${profiles.join(", ")} over (numbers, comma or space separated; empty: nothing):`);
  console.error(`  [x] local  this machine, always on`);
  for (const m of menu) console.error(`  [ ] ${m.key.padStart(2)}. ${m.label}`);
  let picks: TransportItem[] | undefined;
  while (!picks) {
    const answer = await askLine("Share over: ");
    if (answer === null) return [];
    try { picks = parseTransportPicks(answer, menu); } catch (error) { console.error(error instanceof Error ? error.message : error); }
  }
  const via: string[] = [];
  for (const pick of picks) {
    if (pick.via) via.push(pick.via);
    else if (pick.kind === "lan") via.push(await shareTransportListener("lan", profiles, label));
    else if (pick.kind === "tailscale") {
      if (!tailscaleHost?.endsWith(".ts.net")) console.error(`! Tailscale's hostname is ${tailscaleHost ? `"${tailscaleHost}", not under ts.net` : "unknown (is tailscale up?)"}; the link uses the tailnet IP.`);
      via.push(await shareTransportListener("tailscale", profiles, label));
    } else {
      const rtc = await askNewRtcListener();
      if (rtc) via.push(rtc);
    }
  }
  return [...new Set(via)];
}

/** "+ new WebRTC listener…": a signal URL (the public one by default) and an optional TURN URL. */
async function askNewRtcListener(): Promise<string | null> {
  console.error(`  A signal server introduces the two machines; the browser traffic itself is end-to-end encrypted.`);
  console.error(`  Default: ${DEFAULT_SIGNAL} (${DEFAULT_RTC_NOTE}). Self-hosting: ${SIGNAL_SELFHOST_DOC}`);
  let signal: string | undefined;
  while (!signal) {
    const raw = await askLine(`  Signal server URL [${DEFAULT_SIGNAL}]: `);
    if (raw === null) return null;
    try { signal = normalizeSignal(raw.trim() || DEFAULT_SIGNAL); } catch (error) { console.error(`  ${error instanceof Error ? error.message : error}`); continue; }
    const ok = await fetch(signal, { signal: AbortSignal.timeout(5000) }).then(() => true).catch(() => false);
    if (!ok) console.error(`  ! ${signal} did not answer; the listener is saved anyway, check the server before sending the link.`);
  }
  const ice: IceServer[] = [];
  while (true) {
    const raw = await askLine(`  TURN server, e.g. turns://user:pass@turn.example.com:5349 (hidden; empty: none, STUN only): `, true);
    if (!raw?.trim()) break;
    try { ice.push(parseIceUrl(raw)); break; } catch (error) { console.error(`  ${error instanceof Error ? error.message : error}`); }
  }
  return ensureRtcListener(signal, ice);
}

/** setup's last step: once the profile works here, offer to share it with other machines. */
async function setupShareStep(profile: string): Promise<void> {
  console.log(`\n○ Share ${profile} with other machines? (local access is always on; existing shares stay: rech share ls)`);
  try { await shareNew([profile], {}); }
  catch (error) {
    console.error(`      Sharing failed: ${error instanceof Error ? error.message : error}. Setup itself is saved; retry with rech share ${JSON.stringify(profile)}.`);
  }
}

// ---- shares: invite links, devices, transports (see shares.ts) ----------------------------

const fmtDate = (ms?: number) => ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "-";
const fmtDay = (ms?: number) => ms ? new Date(ms).toISOString().slice(0, 10) : "never";

/** A listener to carry a share over lan/tailscale/<IP>/<listener name>; created when missing. */
async function shareTransportListener(selector: string, profiles: string[], label: string): Promise<string> {
  const config = await requireListeners();
  const named = config.listeners.find(l => l.name === selector);
  if (named) {
    if (named.profiles === "*") throw new Error(`"${selector}" is the local management listener; share over --lan, --tailscale or --webrtc instead.`);
    return named.name;
  }
  const address = chooseListenAddress(await detectListenChoices(), selector);
  const existing = config.listeners.find(l => l.host === address && l.profiles !== "*" && normalizePrefix(l.prefix) === "/");
  if (existing) return existing.name;
  const listener: Listener = { name: `share-${label}`.slice(0, 40), host: address, port: freeListenerPort(config), key: randomBytes(24).toString("base64url"), profiles };
  config.listeners.push(listener);
  await writeListeners(config);
  if (!(await waitForListener(listener))) console.error(`[rech] warning: the daemon has not opened ${listenerAddress(listener)} yet; is it running? (rech status)`);
  return listener.name;
}

/** Where a share's invite can be used, as full links (each holds the secret). */
async function shareLinks(share: Share): Promise<{ via: string; link: string; signal?: string }[]> {
  const config = await readListeners().catch(() => null);
  return share.via.map(via => {
    const rtc = shareRtcListeners({ via: [via], signal: share.signal }, config)[0];
    if (rtc) return { via: rtc.name, link: inviteLink(share, rtc.signal), signal: rtc.signal };
    const l = config?.listeners.find(x => x.name === via);
    if (!l) return { via, link: "(listener removed)" };
    return { via: l.name, link: inviteLink(share, l.publicUrl ?? `http://${listenerAddress(l)}${normalizePrefix(l.prefix)}`) };
  });
}

function printInvite(share: Share, links: { via: string; link: string; signal?: string }[]): void {
  const expiry = share.inviteExpiresAt ? `unused, it expires ${fmtDate(share.inviteExpiresAt)}` : "it never expires unused";
  console.log(`Share "${share.label}": ${share.profiles.join(", ")}`);
  if (share.reusable) {
    const until = share.inviteExpiresAt ? `until ${fmtDate(share.inviteExpiresAt)}` : "with no expiry";
    console.log(`Reusable invite: up to ${share.maxDevices} devices may redeem it ${until}, each getting its own credential (secret: anyone with it can join; kill it with rech share rotate ${share.label}):\n`);
  } else console.log(`Invite for ${share.maxDevices === 1 ? "one device" : `${share.maxDevices} devices`} (${expiry}; secret: send it privately):\n`);
  const width = Math.max(...links.map(l => l.via.length));
  for (const { via, link } of links) console.log(`  ${links.length > 1 ? `${via.padEnd(width)}  ` : ""}${link}`);
  if (links.some(l => l.signal === DEFAULT_SIGNAL)) {
    console.log(`\n  ${new URL(DEFAULT_SIGNAL).host} is ${DEFAULT_RTC_NOTE}`);
  }
  console.log(`\nThe other machine runs${links.length > 1 ? " (any one link)" : ""}: copy a link above, then  pbpaste | rech connect -  (keeps the secret off ps and shell history), or save it to a 0600 file and  rech connect --file <path>. Inline  rech connect '<link>'  also works but is visible to ps.`);
  if (share.approve) console.log(`Each new device waits for you: rech share approve ${share.label}`);
  console.log(`Share expires: ${fmtDay(share.expiresAt)}${share.expiresAt ? ` (renew: rech share renew ${share.label})` : ""}`);
}

export type ShareNewOptions = { name?: string; via?: string[]; webrtc?: string[]; lan?: boolean; tailscale?: boolean; signal?: string; expires?: string; inviteTtl?: string; devices?: number; approve?: boolean; reusable?: boolean };

/**
 * The transports named on the command line, in order: --via entries (comma-separated), then
 * --lan, --tailscale and each --webrtc. A bare --webrtc is "webrtc" (resolved to the built-in
 * listener, or to --signal / RECH_SIGNAL); --webrtc=<url> is that signal server's listener.
 */
export function transportTokens(opts: Pick<ShareNewOptions, "via" | "webrtc" | "lan" | "tailscale" | "signal">): string[] {
  const tokens = (opts.via ?? []).flatMap(v => v.split(",")).map(v => v.trim()).filter(Boolean);
  if (opts.lan) tokens.push("lan");
  if (opts.tailscale) tokens.push("tailscale");
  for (const w of opts.webrtc ?? []) tokens.push(w.trim() ? `webrtc=${w.trim()}` : WEBRTC);
  // --signal on its own names a WebRTC transport too (on that server).
  if (opts.signal && !tokens.length) tokens.push(WEBRTC);
  return [...new Set(tokens)];
}

/** One transport token to a share `via` entry, creating the listener it needs. */
async function resolveTransport(token: string, profiles: string[], label: string, signal?: string): Promise<string> {
  if (token === WEBRTC) return signal ? ensureRtcListener(signal) : DEFAULT_RTC;
  if (token.startsWith("webrtc=")) return ensureRtcListener(token.slice("webrtc=".length));
  if (/^https?:\/\//i.test(token)) return ensureRtcListener(token);
  const config = await readListeners().catch(() => null);
  if (rtcListeners(config).some(l => l.name === token)) return token;
  return shareTransportListener(token, profiles, label);
}

async function shareNew(selectors: string[], opts: ShareNewOptions): Promise<void> {
  if (!selectors.length) throw new Error("Which profiles? rech share new <profile..>   (see rech profile)");
  const profiles = await resolveProfileKeys(selectors);
  // An explicit --name must be free; a derived one gets -2, -3… so a second share just works.
  const taken = new Set((await readShares()).shares.map(s => s.label));
  const base = profileSlug(profiles[0]).slice(0, 36);
  let label = (opts.name ?? base).toLowerCase();
  for (let i = 2; !opts.name && taken.has(label); i++) label = `${base}-${i}`;
  // Fail on the name before binding any listener for it.
  if (taken.has(label)) throw new Error(`A share named "${label}" already exists. Pick another --name, or: rech share rotate ${label}`);
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(label)) throw new Error(`Share names use a-z, 0-9, "-" and "_" (up to 40), e.g. alice or ci-bot; got "${label}"`);
  // No default transport: name one, or pick in a terminal.
  const tokens = transportTokens(opts);
  let via: string[];
  if (tokens.length) {
    via = [];
    for (const t of tokens) via.push(await resolveTransport(t, profiles, label, opts.signal ?? process.env.RECH_SIGNAL));
    via = [...new Set(via)];
  } else {
    if (!isInteractive()) throw noTransportError(profiles.length === 1 ? profiles[0]! : "<profile>");
    via = await pickShareTransports(profiles, label);
    if (!via.length) { console.error(`Nothing shared. Later: rech share ${JSON.stringify(profiles[0])}`); return; }
  }
  const rtc = shareRtcListeners({ via }, await readListeners().catch(() => null));
  const expires = opts.expires ?? (rtc.length ? "30d" : "never");
  const expiresMs = parseDuration(expires);
  const share = await updateShares(config => createShare(config, {
    label, profiles, via,
    expiresAt: expiresMs ? Date.now() + expiresMs : undefined,
    inviteTtlMs: parseDuration(opts.inviteTtl ?? (opts.reusable ? REUSABLE_DEFAULT_TTL : "24h")),
    maxDevices: opts.devices ?? (opts.reusable ? REUSABLE_MAX_DEVICES : 1), approve: opts.approve, reusable: opts.reusable,
  }));
  // The daemon answers WebRTC peers with node-datachannel: install it now, not on the first peer.
  if (rtc.length) await loadRTC().catch(error => console.error(`[rech] warning: ${error instanceof Error ? error.message : error}`));
  printInvite(share, await shareLinks(share));
}

export type ComputerOptions = { name?: string; profiles?: string[]; tailscale?: boolean; runCode?: boolean };

/** How long a computer's invite waits. Whoever has it gets a whole browser profile, so not for a day. */
const COMPUTER_INVITE_TTL = "1h";

/** `rech computer invite`: a share of its own for one other computer of the same person (computer-share.ts). */
async function computerInvite(opts: ComputerOptions): Promise<void> {
  const registry = await readTokenRegistry(), keys = canonicalProfileKeys(registry);
  let selectors = opts.profiles ?? [];
  if (!selectors.length) {
    // The only profile, or the one that this folder's own link uses. That link may be another machine's.
    const url = process.env[ENV_KEY], current = resolveEffectiveProfile(url ? parseUrl(url).profileDirectory : undefined);
    const known = keys.length === 1 ? keys[0] : current && (await resolveProfileKeys([current]).catch(() => []))[0];
    if (!known || !registry[known]) throw new Error(keys.length ? `Which Chrome profile? Add --profile <name>. Registered here: ${keys.join(", ")}` : "No Chrome profile is registered here yet: rech setup");
    selectors = [known];
  }
  const share = await makeComputerInvite(await resolveProfileKeys(selectors), opts);
  printComputerInvite(share, await shareLinks(share));
}

/** Also for the settings window. `profiles`: names of the registry. */
export async function makeComputerInvite(profiles: string[], opts: Omit<ComputerOptions, "profiles">, by?: AuditMeta): Promise<Share> {
  const taken = new Set((await readShares()).shares.map(s => s.label));
  const base = opts.name ? `computer-${opts.name.toLowerCase()}` : "computer";
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(base)) throw new Error(`Computer names use a-z, 0-9, "-" and "_" (up to 31), e.g. desk; got "${opts.name}"`);
  if (opts.name && taken.has(base)) throw new Error(`There is a "${base}" already. Pick another --name, or remove it first: rech share revoke ${base}, then rech share rm ${base}`);
  let label = base;
  for (let i = 2; taken.has(label); i++) label = `${base}-${i}`;
  const via: string[] = [];
  for (const t of [...opts.tailscale ? ["tailscale"] : [], WEBRTC]) via.push(await resolveTransport(t, profiles, label, process.env.RECH_SIGNAL));
  const share = await updateShares(config => createShare(config, { label, profiles, via, inviteTtlMs: parseDuration(COMPUTER_INVITE_TTL), computer: true, runCode: opts.runCode }), undefined, by);
  await loadRTC().catch(error => console.error(`[rech] warning: ${error instanceof Error ? error.message : error}`));
  return share;
}

function printComputerInvite(share: Share, links: { via: string; link: string }[]): void {
  const what = `this computer's Chrome profile${share.profiles.length > 1 ? "s" : ""} ${share.profiles.join(", ")}`;
  console.log(`Whoever has ${links.length > 1 ? "one of these links" : "this link"} can do everything in ${what},`);
  console.log("also on the websites where it is signed in. It works for one computer, within 1 hour.");
  if (share.runCode) console.log("With --run-code, that computer can also run any program on this one, and so read every file.");
  console.log(`End the access with: rech share revoke ${share.label}\n`);
  if (links.length > 1) {
    const width = Math.max(...links.map(l => l.via.length));
    for (const { via, link } of links) console.log(`  ${via.padEnd(width)}  ${link}`);
  } else console.log(`  ${links[0]!.link}`);
  const paste = `then paste ${links.length > 1 ? "one of the links" : "the link"}`, these = share.profiles.length > 1 ? "these profiles" : "this Chrome profile";
  console.log(`\nOn the other computer: rech computer add -     ${paste}`);
  console.log(`rech --on <name> open <url> there then opens in ${these}. After rech computer on there, programs' new sessions can too.`);
  console.log("Everything else opens in that computer's own Chrome.");
  console.log(`If that computer has no rechrome daemon of its own: rech connect     ${paste}`);
  console.log(`All rech commands there then work in ${these}.`);
}

// ---- this computer's other computers (computers.ts) ----------------------------------------------

export type OtherComputerOptions = { name?: string; profiles?: string[]; yes?: boolean; close?: boolean; json?: boolean; speed?: string; drain?: boolean };
type ComputerAction = "ls" | "add" | "rm" | "set" | "on" | "off" | "policy" | "why";

/** Which options belong to which `rech computer` action: one that is ignored would leave something as it was without a word. */
export function computerOptionProblem(action: string, given: Record<string, unknown>): string | undefined {
  const own: Record<string, string[]> = { ls: ["json"], invite: ["name", "profile", "tailscale", "run-code"], add: ["name", "yes"], set: ["name", "profile", "speed", "drain"], rm: ["close", "yes"], on: [], off: [], policy: [], why: ["profile"] };
  const wrong = [...new Set(Object.values(own).flat())].filter(o => given[o] !== undefined && !own[action]!.includes(o));
  if (wrong.length) return `rech computer ${action} has no ${wrong.map(o => `--${o}`).join(", ")}.${own[action]!.length ? ` It has: ${own[action]!.map(o => `--${o}`).join(", ")}` : ""}`;
  const which = given.which;
  if (["ls", "invite", "on", "off"].includes(action) && which !== undefined) return `rech computer ${action} takes no name in that place${action === "invite" ? `: --name ${which}` : ""}`;
  if (action === "policy" && !which) return `Which policy? ${POLICIES.join(", ")}`;
  if (["set", "rm"].includes(action) && !which) return `Which computer? rech computer ${action} <name>   (see rech computer)`;
}

type OtherComputer = {
  name: string; state: "up" | "down" | "refused"; lastSeen?: number; mayHaveEnded?: true; version?: string; accounts: string[]; routes: string[]; ms?: number;
  /** This computer's sessions there. Without an answer, only how many there may be. */
  open?: { session: string; client: string; profile: string }[]; bound?: number; owed: number; profiles?: string[];
  speed?: number; drain?: true;
  /** Only while rech chooses. `ready`: the accounts in which a session can probably open. */
  cores?: number; cpu?: number; memory?: number; pressure?: boolean; ready?: string[]; isOld?: true;
};
type Figures = { cores?: number; cpu?: number; memory?: number; pressure?: boolean };
type Choosing = { enabled: boolean; policy?: string; here?: Figures & { speed: number } };

/** Asks this computer's own daemon, whatever RECHROME_URL says. */
async function askOwnDaemon(path: string, body?: object): Promise<any> {
  const own = (await readListeners().catch(() => null))?.listeners.find(l => l.profiles === "*" && isLoopback(l.host));
  if (own) await waitForRestart(own.host);
  const res = own && await fetch(`${serviceUrl(listenerUrl(own))}${path}`, {
    method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${own.key}` }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(body ? 90_000 : 20_000),
  }).catch(() => undefined);
  if (!res) throw new Error("This computer's rechrome daemon doesn't answer, and only through it can sessions be on another computer. Start it: rech setup");
  if (!res.ok) throw new Error(`This computer's rechrome daemon is older than this rech. Restart it: ${restartCommand()} (Chrome is not touched)`);
  return res.json();
}
/** `choosing`: missing in an older daemon, which never chooses. */
const askAllComputers = async (): Promise<{ computers: OtherComputer[]; choosing?: Choosing }> => askOwnDaemon("computers");
const askComputers = async (): Promise<OtherComputer[]> => (await askAllComputers()).computers;

async function computerCommand(action: ComputerAction, which: string | undefined, opts: OtherComputerOptions): Promise<void> {
  if (action === "ls") return computerList(!!opts.json);
  if (action === "rm") return computerRemove(which!, opts);
  if (action === "set") return meansHere(which!.toLowerCase()) ? computerSetHere(which!, opts) : computerSet(which!, opts);
  if (action === "on" || action === "off") return computerChoice(action === "on");
  if (action === "policy") return computerPolicy(which!);
  if (action === "why") return computerWhy(which, opts.profiles);
  // yargs gives a bare `-` as "".
  if (which) {
    if (which !== "-") throw new Error("The link is a key, so rech computer add doesn't take it as an argument: other programs and the shell's history would show it. Use: rech computer add -     then paste the link");
  }
  // As in connect: node-datachannel's threads can keep the process alive.
  try { process.exit(await computerAdd(which !== undefined, opts)); }
  catch (error) {
    // Some of it can be the other side's words.
    console.error((error instanceof Error ? error.message : String(error)).split("\n").map(line => shortText(line, 1000)).join("\n"));
    process.exit(1);
  }
}

/** This computer's profiles that belong to an account. */
const ownAccounts = async () => canonicalProfileKeys(await readTokenRegistry().catch(() => ({}))).filter(k => k.includes("@"));
const sameAccount = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();

async function computerList(json: boolean): Promise<void> {
  // Whether it is on, only the file says: the daemon may be down.
  const config = await readComputers(), known = config?.computers ?? [], isOn = config?.enabled === true;
  if (!known.length) {
    console.log(json ? JSON.stringify({ enabled: isOn, computers: [] }) : `No other computers yet. On the other one: rech computer invite     Then here: rech computer add -${isOn ? "\nrech computer is on: rech will also choose those that you add. To turn that off: rech computer off" : ""}`);
    return;
  }
  let others: OtherComputer[] | undefined, choosing: Choosing | undefined, problem = "";
  try { ({ computers: others, choosing } = await askAllComputers()); } catch (error) { problem = (error as Error).message; }
  const policy = config!.lb_policy ?? "least_time", here = { speed: config!.here?.speed ?? 1, ...choosing?.here };
  const percent = (f?: Figures) => f?.cpu === undefined ? "-" : `${Math.round(f.cpu * 100)} % of ${f.cores}`, free = (f?: Figures) => f?.memory === undefined ? "-" : `${f.memory.toFixed(1)} GB free${f.pressure ? ", short" : ""}`;
  const mine = await ownAccounts();
  const rows = known.map(c => {
    const o = others?.find(x => x.name === c.name);
    const accounts = c.accounts.map(a => a.email), notAccepted = (o?.profiles ?? []).filter(p => mine.some(sameAccount(p)) && !accounts.some(sameAccount(p)));
    return { name: c.name, state: o?.state ?? "unknown", ms: o?.ms, lastSeen: o?.lastSeen, mayHaveEnded: o?.mayHaveEnded, version: o?.version, sessions: o?.open?.length ?? o?.bound, ...(o?.cpu === undefined ? {} : { cores: o.cores, cpu: o.cpu, memory: o.memory, pressure: o.pressure }), ...(c.speed === undefined ? {} : { speed: c.speed }), ...(c.drain ? { drain: true } : {}), ...(o?.ready ? { ready: o.ready } : {}), ...(o?.isOld ? { isOld: true } : {}), accounts, notAccepted, routes: c.routes.map(r => "http" in r ? "http" : "webrtc") };
  });
  if (problem) process.exitCode = 1;
  if (json) { console.log(JSON.stringify({ enabled: isOn, ...(isOn ? { policy, here } : {}), computers: rows, ...(problem ? { problem } : {}) }, null, 2)); return; }
  const table = [["COMPUTER", "STATE", "DELAY", ...isOn ? ["CPU", "MEMORY"] : [], "SESSIONS", "RECHROME", "ACCOUNTS"]];
  if (isOn) table.push(["here", "up", "-", percent(here), free(here), "-", versionCell(rechromeVersion()), "-"]);
  for (const r of rows) table.push([
    r.name, r.state === "down" ? `no answer${r.lastSeen ? ` (last seen ${ago(Date.now() - r.lastSeen)})` : ""}` : r.state === "refused" ? "refuses this computer" : r.state,
    r.ms === undefined ? "-" : `${r.ms} ms`, ...isOn ? [percent(r), free(r)] : [], r.sessions === undefined ? "-" : String(r.sessions), versionCell(r.version), r.accounts.join(", ") || "-",
  ]);
  printTable(table);
  console.log("");
  for (const r of rows) {
    const anew = `New link: rech computer invite there, then here: rech computer rm ${r.name} --yes, and rech computer add -`;
    if (r.state === "refused") console.log(`${r.name} has ended this computer's access. ${anew}`);
    else if (r.mayHaveEnded) console.log(`${r.name} is off, or it has ended this computer's access. If it is on: ${anew}`);
    if (r.notAccepted.length) console.log(`${r.name} also has ${r.notAccepted.join(", ")}, not accepted here: rech computer set ${r.name} --profile ${r.notAccepted[0]}`);
    if (r.drain) console.log(`${r.name} gets no new sessions, except with --on: rech computer set ${r.name} --no-drain ends that`);
    if (isOn && r.isOld) console.log(`${r.name}'s rechrome is too old to say how busy it is, so rech doesn't choose it: update it there`);
    else if (isOn && r.state === "up") for (const email of r.accounts) if (!r.ready?.includes(email))
      console.log(`${r.name} isn't chosen for ${email} yet: no session has opened there since its rechrome was started, or Chrome's extension didn't answer. Try it once: rech --on ${r.name} open <url>`);
  }
  const speeds = [...here.speed !== 1 ? [`here ${here.speed}`] : [], ...rows.flatMap(r => r.speed === undefined || r.speed === 1 ? [] : [`${r.name} ${r.speed}`])];
  if (speeds.length) console.log(`Speed: ${speeds.join(", ")} (2 counts as twice as fast)`);
  if (isOn) console.log(`rech chooses the computer for new sessions of programs (policy ${policy}). What it would choose: rech computer why. To turn that off: rech computer off`);
  else console.log(`Use one: rech --on ${rows[0]!.name} open <url>. Without --on, a session opens on this computer.\nTo let rech choose the quicker one for new sessions of programs: rech computer on`);
  if (problem) console.error(`[rech] ${problem}`);
}

async function computerRemove(which: string, opts: OtherComputerOptions): Promise<void> {
  const c = findComputer(await readComputers(), which), rm = `rech computer rm ${c.name}`;
  let problem = "";
  const left = await removeComputer(c, { close: opts.close, anyway: opts.yes }, {
    ask: async () => { try { return (await askComputers()).find(o => o.name === c.name); } catch (error) { problem = `${(error as Error).message}\n`; } },
    closeAll: async () => {
      const { left, error } = await askOwnDaemon("computers/close", { id: c.id, name: c.name });
      if (error) throw new Error(error);
      return left;
    },
  });
  if (left) {
    if (left.open) { printTable([["SESSION", "PROFILE", "CLIENT"], ...left.open.map(s => [s.session, s.profile, s.client])]); problem = "\n"; }
    throw new Error(`${problem}${left.why} ${{ open: `To close them first: ${rm} --close`, unclosed: "See: rech session ls", owed: `Try again, or: ${rm} --yes`, unknown: `To remove it anyway: ${rm} --yes` }[left.kind]}`);
  }
  console.log(`Removed ${c.name}. Its access ends only there: rech share ls, then rech share revoke <share>`);
}

const speedOf = (text: string | undefined) => text === undefined ? undefined : checkSpeed(Number(text.trim() || NaN), text);
/** The daemon looks at the file every second. This way, it has done so when the command ends. */
const tellDaemon = async (): Promise<Choosing | undefined> => (await askOwnDaemon("computers?quick")).choosing;

async function computerSetHere(which: string, opts: OtherComputerOptions): Promise<void> {
  const speed = speedOf(opts.speed);
  if (speed === undefined || opts.name !== undefined || opts.profiles || opts.drain !== undefined) throw new Error(`rech computer set ${which} takes only --speed <n>`);
  await changeChoice({ speed });
  console.log(`This computer counts with speed ${speed} now.`);
}

/** `rech computer on` and `off`. */
async function computerChoice(on: boolean): Promise<void> {
  // Also without any: the next one that is added must find it off.
  await changeChoice({ enabled: on });
  if (!(await readComputers())?.computers.length) { console.log("Off: there are no other computers."); return; }
  console.log(on ? "On: rech chooses the computer for new sessions of programs, in every project here. What you open in a terminal stays on this computer.\nA project goes back to its last computer unless another is clearly quicker. What it would choose: rech computer why <url>. To turn it off: rech computer off"
    : "Off: every new session opens on this computer, unless --on or RECH_ON says otherwise. Sessions on other computers go on there.");
  if (!on) { await tellDaemon().catch(() => {}); return; }
  const url = process.env[ENV_KEY], setting = process.env.RECH_ON?.trim();
  if (url && !(await isLocalDaemon(url).catch(() => false))) console.log(`Note: RECHROME_URL (${sourceOfUrl()}) leads to another computer, where every command goes.`);
  else if (url && rechromeUrlSource === "environment") console.log("Note: RECHROME_URL is exported in this shell, so what is started from it stays on this computer.");
  if (setting) console.log(`Note: RECH_ON=${setting} is set here, and decides for this folder.`);
  if (!await tellDaemon()) throw new Error(`This computer's rechrome daemon is older than this rech and can't choose yet. Restart it: ${restartCommand()} (Chrome is not touched)`);
}
const sourceOfUrl = () => rechromeUrlSource === "environment" ? "exported in this shell" : rechromeUrlSource;

async function computerPolicy(name: string): Promise<void> {
  const policy = checkPolicy(name.toLowerCase().replaceAll("-", "_"));
  await changeChoice({ policy });
  console.log(`The policy is ${policy} now.${isBalancing(await readComputers()) ? "" : " rech doesn't choose yet: rech computer on"}`);
  await tellDaemon().catch(() => {});
}

/** `rech computer why`: where a new session of a program in this folder would open. */
async function computerWhy(address = "https://example.com/", profiles?: string[]): Promise<void> {
  const url = process.env[ENV_KEY];
  if (url && !(await isLocalDaemon(url).catch(() => false))) { console.log(`RECHROME_URL (${sourceOfUrl()}) leads to another computer: every command goes there.`); return; }
  if (profiles && profiles.length > 1) throw new Error("rech computer why takes one --profile");
  if (!hasComputers()) { console.log("Every new session opens on this computer: there are no others."); return; }
  const extras = url ? parseUrl(url) : undefined, selector = profiles?.[0] ?? (process.env.RECHROME_PROFILE?.trim() || undefined);
  const profile = selector ? (await resolveGlobalProfile(await readTokenRegistry(), await readChromeProfileCache(), selector, { userDataDir: await findChromeUserDataDir() })).email : resolveEffectiveProfile(extras?.profileDirectory);
  const { key, label } = await getClientIdentity(), { extensionId, extensionToken, userDataDir, loadExtension } = extras ?? {};
  const env = await getClientEnv({ extensionId, extensionToken, profileDirectory: profile, userDataDir, loadExtension });
  const on = process.env.RECH_ON?.trim() || url && rechromeUrlSource === "environment" ? chosenComputer(undefined) : undefined;
  const { lines } = await askOwnDaemon("computers/why", { args: normalizeCommandArgs(["open", address]), identity: { key, label, profile }, env, ...(on ? { on } : { balance: true }) });
  console.log((lines as string[]).map(line => shortText(line, 2000)).join("\n"));
}

async function computerSet(which: string, opts: OtherComputerOptions): Promise<void> {
  const speed = speedOf(opts.speed), { drain } = opts;
  if (opts.name === undefined && !opts.profiles && speed === undefined && drain === undefined) throw new Error(`What? rech computer set ${which} --name <new name>, --profile <account>, --speed <n>, --drain or --no-drain`);
  const c = findComputer(await readComputers(), which);
  const added = opts.profiles ? accountsToAccept(c, await resolveProfileKeys(opts.profiles), (await askComputers()).find(o => o.name === c.name)?.profiles) : [];
  const change = { name: opts.name, speed, drain }, now = await changeComputer(c, { ...change, accept: added }), said = describeChange(change);
  if (said) console.log(`${now}: ${said}${drain ? ", except with --on. Those that are open go on" : ""}`);
  if (opts.name !== undefined) console.log(`${c.name} is called ${now} now: rech --on ${now} open <url>`);
  if (added.length) console.log(`Accepted for ${now}: ${added.map(a => a.email).join(", ")}`);
  await tellDaemon().catch(() => {});
}

/** An account or a name. The other side may be anybody's, and what it says stands next to the question whether to trust it. */
const isProfileName = (p: unknown): p is string => typeof p === "string" && p.length <= 100 && /^[\p{L}\p{N}\p{M} ._@+'()-]+$/u.test(p);
const ownTailnetAddress = async () => (await detectListenChoices()).find(c => c.kind === "tailscale")?.address;

/** What a link from `rech computer invite` leads to. `name`: what it would be called here. */
export type ComputerLook = { host: string; name: string; profiles: string[]; accounts: Account[]; runCode: boolean; there: any; parts: { token: string; origin: string }; webrtc: boolean; own?: string };

/** Looks who is at the other end, and refuses what isn't another computer of the same person. Nothing is redeemed or saved. */
export async function lookAtComputer(link: string, wanted?: string): Promise<ComputerLook> {
  const before = (await readComputers())?.computers ?? [], chosen = wanted === undefined ? undefined : freeName(wanted, before);
  const parts = shareLinkParts(looksLikeToken(link) ? `${DEFAULT_SIGNAL}#${link}` : link);
  if (!parts) throw new Error("That is not a link from rech computer invite.");
  const newLink = "Make one on the other computer: rech computer invite";
  let own: string | undefined;
  const { ping, webrtc } = await askShare(parts, async () => {
    const { protocol, hostname: host } = new URL(parts.origin);
    if (protocol !== "http:" || isLoopbackHost(host)) return;
    if (!isTailnet(host)) throw new Error("This link is plain http in a network, where others could read the key. Use the WebRTC link: it finds the direct way by itself.");
    // Without Tailscale, the address leads to whoever runs the network, who would get the key.
    if (!(own = await ownTailnetAddress())) throw new Error("This link's address is in a tailnet, and Tailscale doesn't run here. Nothing was sent. Start it, or paste the WebRTC link.");
  });
  const host = shortText(ping?.host) || "the other computer", there = ping?.computer;
  if (!there || typeof there.share !== "string") throw new Error(`This link leads to "${host}", but it isn't one for another computer of yours: it was made with rech share, which leaves out a lot, or rechrome there${shortText(ping?.version) && ` (${shortText(ping.version)})`} is too old. ${newLink}`);
  const ownShares = await readShares();
  if (ownShares.shares.some(s => s.id === there.share) || (there.machine && ownShares.machine === there.machine)) throw new Error("This link leads to this computer itself. Paste it on the other one.");
  const twin = there.machine && before.find(c => c.machine === there.machine);
  if (twin) throw new Error(`That computer is here already, as "${twin.name}". To add it anew: rech computer rm ${twin.name}, then rech computer add -`);
  if (ping.kind !== "invite") throw new Error(`This link belongs to a computer already. ${newLink}`);
  if (ping.invite?.state !== "open") throw new Error(`This link ${ping.invite?.state === "used" ? "was used already" : "has expired"}. ${newLink}`);
  const mine = await ownAccounts(), theirs: string[] = Array.isArray(ping.profiles) ? ping.profiles.filter(isProfileName) : [];
  const accounts = mine.flatMap(email => { const remote = theirs.find(sameAccount(email)); return remote ? [{ email, remote }] : []; });
  if (!accounts.length) throw new Error(`"${host}" lets this computer use ${theirs.join(", ") || "no profile"}, and no profile here has the same account (here: ${mine.join(", ") || "none"}). Sessions only go to another computer with the same account. To use that profile anyway, as the only one: rech connect`);
  const base = (host.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "").slice(0, 28).replace(/-+$/, "") || "computer").replace(/^(here|this)$/, "$1-1");
  let name = chosen ?? base;
  for (let i = 2; !chosen && before.some(c => c.name === name); i++) name = `${base}-${i}`;
  return { host, name, profiles: theirs, accounts, runCode: !!there.runCode, there, parts, webrtc, own };
}

/** Redeems the link and saves the computer. Choosing stays as it was. */
export async function takeComputer({ host, name, accounts, there, parts, webrtc, own }: ComputerLook, by?: Pick<AuditMeta, "by">): Promise<Computer> {
  const res = await shareRequest(parts.origin, parts.token, webrtc, "POST", "redeem", { name: hostname().replace(/\.local$/, "") });
  const redeemed = await res.json().catch(() => ({})) as any;
  if (!res.ok || !redeemed.token || !redeemed.device?.id) throw new Error(redeemed.error ?? `"${host}" refused this link (HTTP ${res.status}).`);
  const computer: Computer = { id: randomBytes(6).toString("hex"), name, key: redeemed.token, share: there.share, device: redeemed.device.id, ...(there.machine ? { machine: String(there.machine) } : {}), accounts, routes: await usableRoutes(parts.origin, webrtc, there.routes, own) };
  await addComputer(computer, by);
  return computer;
}

/** `rech computer add -`. The exit code: 2 when it wasn't said that it shall be added. */
async function computerAdd(fromStdin: boolean, opts: OtherComputerOptions): Promise<number> {
  const wanted = opts.name === undefined ? undefined : freeName(opts.name, (await readComputers())?.computers ?? []);
  if (!process.stdin.isTTY && !fromStdin) throw new Error("Which link? In a terminal, rech computer add - asks for it. Or pipe it in: pbpaste | rech computer add - --yes");
  const link = process.stdin.isTTY ? await promptConnectLink() : firstLink(await Bun.stdin.text());
  const looked = await lookAtComputer(link, wanted), { host, name, profiles: theirs, accounts } = looked;
  const emails = accounts.map(a => a.email).join(", ");
  console.log(`This link leads to "${host}", with the Chrome profile${theirs.length > 1 ? "s" : ""} ${theirs.join(", ")}. You have ${accounts.length === 1 && theirs.length === 1 ? "the same account" : emails} here${accounts.length < theirs.length ? " too" : ""}.`);
  console.log("Add only a computer of your own: what your sessions open, type and upload goes through it.");
  console.log(`Website sign-ins can differ between the two, even with the same account.`);
  console.log(`Not possible there: ${looked.runCode ? "" : "run-code, "}state-save, state-load, audio, upload --host`);
  for (const w of await uselessHere(name)) console.log(`Note: ${w}`);
  if (!opts.yes) {
    if (!isInteractive()) { console.error("Nothing was added. To add it: the same command with --yes"); return 2; }
    if (!/^y(es)?$/i.test((await askLine(`Add it${name === host.toLowerCase() ? "" : ` as "${name}"`}? [y/N] `))?.trim() ?? "")) { console.log("Nothing was added."); return 2; }
  }

  const computer = await takeComputer(looked);
  const way = await measure(computer);
  console.log(`Added "${name}"${way ? ` (${way})` : ", but it doesn't answer right now"}, for ${emails}.`);
  console.log(`Use it with: rech --on ${name} open <url>`);
  // Turned on here before, for all computers.
  if (isBalancing(await readComputers())) console.log("rech computer is on, so rech may also choose it for new sessions of programs, once one has opened there. To turn that off: rech computer off");
  else console.log("Without --on, everything opens on this computer, as before.\nTo let rech choose the quicker computer for new sessions of programs: rech computer on");
  return 0;
}

/** Why `--on` would have no effect here, or another one than expected. */
async function uselessHere(name: string): Promise<string[]> {
  const out: string[] = [], url = process.env[ENV_KEY], setting = process.env.RECH_ON?.trim();
  if (url && !(await isLocalDaemon(url).catch(() => false))) out.push(`RECHROME_URL (${rechromeUrlSource === "environment" ? "exported in this shell" : rechromeUrlSource}) leads to another computer, where every command goes. --on works only with this computer's own daemon.`);
  if (setting && setting.toLowerCase() !== name) out.push(`RECH_ON=${setting} is set here: without --on, new sessions open ${/^(here|this)$/i.test(setting) ? "on this computer" : `on ${setting}`}.`);
  await askOwnDaemon("computers?quick").catch(error => out.push((error as Error).message));
  return out;
}

/** The link's own way, and what else the other computer offers, the tailnet first. */
async function usableRoutes(origin: string, webrtc: boolean, offered: unknown, own?: string): Promise<Route[]> {
  const isAddress = (v: unknown) => typeof v === "string" && URL.canParse(v);
  const more = (Array.isArray(offered) ? offered : []).flatMap((r): Route[] => isAddress(r?.http) ? [{ http: r.http }] : isAddress(r?.webrtc) ? [{ webrtc: r.webrtc }] : []);
  const all: Route[] = [webrtc ? { webrtc: origin } : { http: origin }, ...more];
  if (all.some(r => "http" in r && isTailnet(new URL(r.http).hostname))) own ??= await ownTailnetAddress();
  const usable = all.flatMap((r): Route[] => {
    if (!("http" in r)) return [r];
    const isOffered = r !== all[0], { hostname: host } = new URL(r.http);
    if (isTailnet(host)) return own ? [{ http: r.http, from: own }] : [];
    return wayProblem(r.http) || isOffered && isLoopbackHost(host) ? [] : [{ http: r.http }];
  });
  const seen = new Set<string>();
  return usable.filter(r => { const key = JSON.stringify(r); return !seen.has(key) && seen.add(key); }).sort((a, b) => Number("webrtc" in a) - Number("webrtc" in b));
}

/** "4 ms, over WebRTC" */
async function measure(c: Computer): Promise<string | undefined> {
  const ways = new Ways(() => {}, versionFields(rechromeVersion()));
  try {
    const ask = () => ways.request(c, { method: "GET", path: "/load", sendBy: Date.now() + 10_000, until: Date.now() + 10_000 });
    if ((await ask()).status !== 200) return;
    const start = performance.now(); // the first one had to connect
    await ask();
    return `${Math.max(1, Math.round(performance.now() - start))} ms, over ${ways.last === "webrtc" ? "WebRTC" : "http"}`;
  } catch { return; } finally { ways.close(); }
}

async function shareList(): Promise<void> {
  const { shares } = await readShares();
  if (shares.length) {
    const now = Date.now();
    const rows = [["SHARE", "PROFILES", "VIA", "DEVICES", "EXPIRES", "INVITE", "STATUS"]];
    for (const s of shares) {
      const pending = s.devices.filter(d => !d.approved).length;
      const status = s.revokedAt ? "revoked" : s.expiresAt && now >= s.expiresAt ? "expired"
        : computerRemoved(s) ? "computer removed" : inviteProblem(s, now) ? (pending ? `${pending} waiting for approval` : "active") : `invite open${pending ? `, ${pending} waiting` : ""}`;
      const invite = s.reusable
        ? `reusable, ${s.redeemed ?? 0} redeemed, ${s.inviteExpiresAt && now >= s.inviteExpiresAt ? "expired" : `until ${s.inviteExpiresAt ? fmtDate(s.inviteExpiresAt) : "never"}`}`
        : s.computer ? `for a computer${s.runCode ? ", with run-code" : ""}` : "single-use";
      rows.push([s.label, s.profiles.join(", "), s.via.join(", "), `${s.devices.length}/${s.maxDevices}`, fmtDay(s.expiresAt), invite, status]);
    }
    printTable(rows);
    console.log(`\nDevices: rech share devices <share> · invite link again: rech share rotate <share> · stop: rech share revoke <share>\n`);
  }
  const listeners = await readListeners().catch(() => null);
  if (listeners) {
    if (shares.length) console.log("Listener links (legacy #key=…):");
    await urlList();
  } else if (!shares.length) console.log("Nothing shared yet. Share a profile: rech share new <profile>");
}

async function shareDevices(name: string, remove?: string): Promise<void> {
  if (remove) {
    const device = await updateShares(config => {
      const share = findShare(config, name);
      const d = findDevice(share, remove);
      share.devices = share.devices.filter(x => x !== d);
      return d;
    });
    console.log(`Removed ${device.name} (${device.id}) from "${name}"; its sessions close and its link stops working.`);
    return;
  }
  const share = findShare(await readShares(), name);
  if (computerRemoved(share)) { console.log(`The computer of "${share.label}" was removed, and its link lets nobody in again. Tidy up: rech share rm ${share.label}`); return; }
  if (!share.devices.length) { console.log(`No device has used "${share.label}" yet.${inviteProblem(share) ? "" : " Its invite is still open."}`); return; }
  const rows = [["DEVICE", "NAME", "APPROVED", "RECHROME", "ADDED", "LAST USED"]];
  for (const d of share.devices) rows.push([d.id, d.name, d.approved ? "yes" : "waiting", versionCell(d.version), fmtDate(d.addedAt), fmtDate(d.lastSeen)]);
  printTable(rows);
}

async function shareEdit(action: string, name: string, args: string[], opts: { expires?: string } = {}): Promise<void> {
  if (action === "allow" || action === "deny") {
    if (!args.length) throw new Error(`Which profiles? rech share ${action} ${name} <profile..>`);
    const keys = await resolveProfileKeys(args);
    const share = await updateShares(config => {
      const s = findShare(config, name);
      const next = action === "allow" ? [...new Set([...s.profiles, ...keys])] : s.profiles.filter(p => !keys.includes(p));
      if (!next.length) throw new Error(`That would leave "${s.label}" with no profiles; revoke it instead: rech share revoke ${s.label}`);
      s.profiles = next;
      return s;
    });
    console.log(`"${share.label}" now shares: ${share.profiles.join(", ")} (connected devices see it on their next command; the link is unchanged).`);
  } else if (action === "rotate") {
    const share = await updateShares(config => {
      const s = findShare(config, name);
      rotateInvite(s);
      return s;
    });
    console.log("New invite; the previous invite link no longer works (devices already connected keep working).\n");
    if (share.computer) printComputerInvite(share, await shareLinks(share));
    else printInvite(share, await shareLinks(share));
  } else if (action === "revoke") {
    await updateShares(config => { findShare(config, name).revokedAt = Date.now(); });
    console.log(`Revoked "${name}": its links and devices stop working, and its sessions close. Remove it entirely: rech share rm ${name}`);
  } else if (action === "rm") {
    await updateShares(config => { const s = findShare(config, name); config.shares = config.shares.filter(x => x !== s); });
    console.log(`Removed "${name}".`);
  } else if (action === "renew") {
    const share = await updateShares(config => {
      const s = findShare(config, name);
      const ms = parseDuration(opts.expires ?? args[0] ?? (s.computer ? "never" : "30d"));
      if (s.revokedAt) throw new Error(`"${s.label}" was revoked; ${s.computer ? "make a new invite instead: rech computer invite" : `create a new share instead: rech share new ${s.profiles.join(" ")}`}`);
      s.expiresAt = ms ? Date.now() + ms : undefined;
      return s;
    });
    console.log(`"${share.label}" now expires: ${fmtDay(share.expiresAt)}`);
  } else if (action === "approve") {
    const approved = await updateShares(config => {
      const s = findShare(config, name);
      const targets = args.length ? args.map(a => findDevice(s, a)) : s.devices.filter(d => !d.approved);
      for (const d of targets) d.approved = true;
      return targets;
    });
    console.log(approved.length ? `Approved: ${approved.map(d => `${d.name} (${d.id})`).join(", ")}` : `No device of "${name}" is waiting for approval.`);
  }
}

// ---- client side of a rech1_ link -----------------------------------------------------------

/** A rech1_ link's parts: the token, the origin it points at, and the transport once known. */
export function shareLinkParts(url: string): { token: string; origin: string; webrtc: boolean; profile?: string } | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const [token, ...rest] = u.hash.slice(1).split("&");
  if (!looksLikeToken(token)) return null;
  const params = new URLSearchParams(rest.join("&"));
  // An invite link opens the invite page at <origin>/share/; the transport is the origin. Only
  // labeled invites are linked that way, so a listener whose own prefix ends in /share/ is never
  // mistaken for it (unlabeled tokens and saved device links have no page segment).
  const kind = parseToken(token);
  const invitePage = kind.ok && (kind.kind === "invite" || kind.kind === "reusable") && u.pathname.endsWith(`/${INVITE_PATH}`);
  const path = invitePage ? u.pathname.slice(0, -INVITE_PATH.length) : u.pathname;
  return { token, origin: `${u.protocol}//${u.host}${normalizePrefix(path)}`, webrtc: params.get("via") === WEBRTC, profile: u.searchParams.get("profile") ?? undefined };
}

/** Call a share's HTTP API over whichever transport its link uses (one-shot, for connect). */
async function shareRequest(origin: string, token: string, webrtc: boolean, method: string, path: string, body?: unknown): Promise<Response> {
  if (!webrtc) return fetch(serviceUrl(origin, path), {
    method, headers: { Authorization: `Bearer ${bearerOf(token)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
  });
  const client = new WebrtcClient(token, origin, m => console.error(m), versionFields(rechromeVersion()));
  await client.connect();
  try {
    const res = await client.request(method, `/${path}`, body ? JSON.stringify(body) : undefined, body ? "application/json" : undefined);
    return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
  } finally { client.close(); }
}

/** Who is at the other end of a rech1_ link, and over which transport. `checkWay`: called before the key goes out over HTTP. */
async function askShare(parts: { token: string; origin: string }, checkWay?: () => Promise<void>): Promise<{ ping: any; webrtc: boolean }> {
  const parsed = parseToken(parts.token);
  if (!parsed.ok) throw new Error(parsed.reason === "checksum"
    ? "This rech1_ link is damaged (checksum mismatch): it was copied incompletely or mistyped. Ask for it again."
    : "That is not a complete rech1_ link.");
  // One unauthenticated probe tells a signal server (WebRTC) from a rech daemon (direct HTTP).
  // The bearer is a working HTTP credential, so it never goes to a signal server.
  const get = (auth: boolean) => fetch(serviceUrl(parts.origin, "ping"), { headers: auth ? { Authorization: `Bearer ${bearerOf(parts.token)}` } : {}, signal: AbortSignal.timeout(8000) })
    .catch(error => { throw new Error(`Could not reach ${parts.origin}: ${error instanceof Error ? error.message : error}`); });
  const read = async (r: Response) => { const text = await r.text().catch(() => ""); try { return { text, body: JSON.parse(text) }; } catch { return { text, body: null as any }; } };
  let probe = await get(false);
  let { text: probeText, body: probeBody } = await read(probe);
  if (probe.status === 503 && !probeBody && probeText.trim()) throw new Error(probeText.trim());
  const webrtc = !!probeBody?.["rech-signal"];
  if (!webrtc) await checkWay?.();
  if (!webrtc && probe.status === 401) ({ text: probeText, body: probeBody } = await read(probe = await get(true)));
  if (!webrtc && probe.status === 401) throw new Error("The host rejected this link. Ask for a fresh one (rech share rotate <share> on the host).");
  if (!webrtc && !probe.ok) throw new Error(probeBody?.error ?? `${serviceUrl(parts.origin, "ping")} answered ${probe.status}; is this a rech link?`);
  if (webrtc) console.error(`[rech] connecting to the host over WebRTC via ${new URL(parts.origin).host}…`);
  const ping = webrtc ? await (await shareRequest(parts.origin, parts.token, true, "GET", "ping")).json() as any : probeBody;
  if (ping?.error) throw new Error(ping.error);
  return { ping, webrtc };
}

/** `rech connect` for a rech1_ link: find the transport, redeem the invite, save this device's link. */
async function connectShare(url: string, parts: { token: string; origin: string }, opts: { global?: boolean; project?: boolean }): Promise<void> {
  const { ping, webrtc } = await askShare(parts);
  let token = parts.token, device = ping?.device, profiles: string[] = Array.isArray(ping?.profiles) ? ping.profiles : [];
  const share = ping?.share;
  if (ping?.kind === "invite") {
    const res = await shareRequest(parts.origin, parts.token, webrtc, "POST", "redeem", { name: hostname().replace(/\.local$/, "") });
    const body = await res.json().catch(() => ({})) as any;
    if (!res.ok || !body.token) throw new Error(body.error ?? `The host refused this invite (HTTP ${res.status}).`);
    token = body.token; device = body.device; profiles = body.profiles ?? profiles;
  }
  const saved = new URL(parts.origin);
  if (profiles.length === 1) saved.searchParams.set("profile", profiles[0]);
  saved.hash = `${token}${webrtc ? `&via=${WEBRTC}` : ""}`;
  // The host's rechrome, if it says another than this one: once, as later commands would.
  const hostVersion = peerVersionOf(ping);
  if (hostVersion.version && versionOrder(hostVersion, rechromeVersion())) {
    const { host, port } = parseUrl(saved.toString());
    const key = webrtc ? `webrtc:${roomOf(token)}` : `${host}:${port}`;
    const where = webrtc ? `of this share (WebRTC via ${new URL(parts.origin).host})` : `at ${host}:${port}`;
    sayOnce(`${key} ${hostVersion.version} ${rechromeVersion()}`, daemonVersionNotice(hostVersion, rechromeVersion(), { local: false, where }));
  }
  const sessions = Array.isArray(ping?.sessions) ? ping.sessions as { name: string; device: string }[] : [];
  await connect(saved.toString(), opts, { share, device, profiles, webrtc, sessions });
}

// ---- WebRTC client bridge -------------------------------------------------------------------

/** The command that runs this rech (for spawning `rech bridge`). */
const selfCommand = () => [process.execPath, Bun.main];

/**
 * For a WebRTC link, the loopback URL of a running bridge to it (started when missing); any other
 * URL comes back unchanged. Everything downstream then speaks plain HTTP.
 */
const bridgedUrls = new Map<string, string>(); // bridged URL → the share's signal host
const webrtcTargets = new Map<string, { token: string; signal: string }>(); // bridged/direct URL → raw WebRTC target

/**
 * RECHROME_URL may address one of this machine's own scoped listeners directly (e.g. its tailnet
 * IP), which refuses management-only commands. Same user, same daemon: go through the loopback
 * management listener instead. The session is unchanged, since it is keyed by identity, not by
 * listener. HTTPS is left alone: the daemon's certificate doesn't name 127.0.0.1.
 */
export function preferManagementListener(url: string, config: { listeners: Listener[] } | null): string {
  const { key, host, port, protocol } = parseUrl(url);
  const own = config?.listeners.find(l => l.key === key);
  const management = config?.listeners.find(l => l.profiles === "*" && isLoopback(l.host));
  if (!key || !own || own.profiles === "*" || !management || protocol !== "http") return url;
  if (own.host !== host.replace(/^\[|\]$/g, "") || own.port !== port) return url;
  const source = new URL(url);
  const next = new URL(`http://${listenerAddress(management)}${normalizePrefix(management.prefix)}`);
  next.search = source.search;
  const fragment = new URLSearchParams(source.hash.slice(1).replace(/^\?/, ""));
  fragment.set("key", management.key);
  next.hash = fragment.toString();
  return next.toString();
}

function afterBrowserOptions(args: string[]): string[] {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--profile" || arg === "--on") { i++; continue; }
    if (arg.startsWith("--profile=") || arg.startsWith("--on=") || /^--isolated?(=|$)/.test(arg) || arg === "--isolate" || arg.startsWith("--isolate=") || arg.startsWith("-s=")) continue;
    return args.slice(i);
  }
  return [];
}

/** Audio must never turn a restricted link into management access. */
export function isAudioInvocation(args: string[]): boolean {
  const separator = rechSeparatorIndex(args);
  return (separator === -1 ? afterBrowserOptions(args)[0] : args[separator + 1]) === "audio";
}

export async function transportUrl(url: string, options: { preserveListener?: boolean } = {}): Promise<string> {
  const parts = shareLinkParts(url);
  if (!parts?.webrtc) await waitForRestart(parseUrl(url).host);
  if (!parts?.webrtc) return options.preserveListener ? url : preferManagementListener(url, await readListeners().catch(() => null));
  const info = await spawnBridge(parts.token, parts.origin, selfCommand());
  const bridged = new URL(`http://127.0.0.1:${info.port}/`);
  new URL(url).searchParams.forEach((v, k) => bridged.searchParams.set(k, v));
  bridged.hash = `key=${info.key}`;
  bridgedUrls.set(bridged.toString(), new URL(parts.origin).host);
  webrtcTargets.set(bridged.toString(), { token: parts.token, signal: parts.origin });
  return bridged.toString();
}

async function bridgeCommand(): Promise<void> {
  const token = process.env.RECH_BRIDGE_TOKEN, signal = process.env.RECH_BRIDGE_SIGNAL;
  if (!token || !signal) throw new Error("rech bridge is started by rech itself for WebRTC links.");
  delete process.env.RECH_BRIDGE_TOKEN;
  await runBridge(token, signal, { log: m => console.error(m), onStop: () => process.exit(0), me: versionFields(rechromeVersion()) });
}

async function clientDaemonCommand(): Promise<void> {
  await runClientDaemon({ log: m => console.error(m), onStop: () => process.exit(0), me: versionFields(rechromeVersion()) });
}

// ---- sessions (client view) -----------------------------------------------------------------

type SessionRow = { session: string; profile?: string; client?: string; owner?: string; lastUsed: number; live: boolean; version?: string; computer?: string };

/** `quick`: the names are enough, so other computers aren't asked. */
async function fetchSessions(url: string, quick = false): Promise<{ res: Response; body: { sessions?: SessionRow[]; unanswered?: string[]; stderr?: string } | null }> {
  const res = await fetch(`${serviceUrl(url, "sessions")}${quick ? "?quick" : ""}`, { headers: { Authorization: `Bearer ${parseUrl(url).key}` }, signal: AbortSignal.timeout(10_000) });
  return { res, body: await res.json().catch(() => null) as { sessions?: SessionRow[]; unanswered?: string[]; stderr?: string } | null };
}

/** `name` as given, unless only the named isolated session `iso_<name>` exists. */
export function pickSessionName(name: string, known: string[]): string {
  if (name.startsWith(NAMED_ISO_PREFIX) || known.includes(name)) return name;
  return known.includes(NAMED_ISO_PREFIX + name) ? NAMED_ISO_PREFIX + name : name;
}

async function resolveSessionName(url: string, name: string): Promise<string> {
  const known = await fetchSessions(url, true).then(({ body }) => (body?.sessions ?? []).map(s => s.session)).catch(() => [] as string[]);
  return pickSessionName(name, known);
}

async function sessionCommand(action: string, name?: string, opts: { idle?: string; dryRun?: boolean; close?: boolean; profile?: string; json?: boolean } = {}): Promise<void> {
  const raw = process.env[ENV_KEY];
  if (!raw) throw new Error(notConnectedMessage());
  if (action === "prune" && name) throw new Error("rech session prune closes every idle session; to close one: rech session close <name>");
  const idleMs = action === "prune" ? parseDurationMs(opts.idle ?? "1h") : 0;
  const url = await transportUrl(raw);
  if (action === "prune") return pruneSessions(url, idleMs, opts.idle ?? "1h", !!opts.dryRun);
  if (action === "leftovers") return leftoversCommand(url, name, opts);
  if (action === "close") {
    if (!name) throw new Error("Which session? rech session close <name>   (see rech session ls)");
    // A named isolated session closes by its --isolate name too (`login` for iso_login).
    return run(url, ["close", `-s=${await resolveSessionName(url, name)}`]);
  }
  const { res, body } = await fetchSessions(url);
  if (!res.ok || !body?.sessions) throw new Error(body?.stderr?.trim() || `The host does not list sessions (HTTP ${res.status}); it may run an older rech.`);
  sayUnanswered(body.unanswered);
  if (!body.sessions.length) { console.log("No sessions yet (since the host's daemon started)."); return; }
  const rows = [["SESSION", "PROFILE", "CLIENT", "RECHROME", "LAST USED", "STATE", ...body.unanswered ? ["COMPUTER"] : []]];
  for (const s of body.sessions) rows.push([s.session, s.profile ?? "-", s.client ?? "-", versionCell(s.version), fmtDate(s.lastUsed), s.live ? "open" : "closed", ...body.unanswered ? [s.computer ?? "here"] : []]);
  printTable(rows);
  console.log(`\nUse one: rech -s=<session> open https://example.com (an ${NAMED_ISO_PREFIX}<name> session: rech --isolate=<name> …) · close it: rech session close <session>`);
}

const sayUnanswered = (names: string[] | undefined) => { if (names?.length) console.error(`[rech] no answer from ${names.join(", ")}: sessions there are not in this list`); };

/** Which options belong to which `rech session` action: one that is ignored could close more than was meant. */
export function sessionOptionProblem(action: string, given: Record<string, unknown>): string | undefined {
  const own: Record<string, string[]> = { prune: ["idle", "dry-run"], leftovers: ["close", "profile", "json"] };
  const wrong = ["idle", "dry-run", "close", "profile", "json"].filter(o => given[o] !== undefined && !own[action]?.includes(o));
  if (!wrong.length) return;
  const where = (o: string) => Object.keys(own).find(a => own[a]!.includes(o))!;
  return `rech session ${action} has no ${wrong.map(o => `--${o}`).join(", ")} (${wrong.map(o => `--${o}: rech session ${where(o)}`).join("; ")}). Nothing was done.`;
}

/** `rech session prune`: the host closes this link's sessions idle at least `idleMs`, with their tabs. */
async function pruneSessions(url: string, idleMs: number, idleText: string, dryRun: boolean): Promise<void> {
  const res = await fetch(serviceUrl(url, "sessions/prune"), {
    method: "POST",
    headers: { Authorization: `Bearer ${parseUrl(url).key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ idleMs, dryRun }),
    signal: AbortSignal.timeout(300_000), // each session's tabs close one at a time
  });
  const body = await res.json().catch(() => null) as { pruned?: (SessionRow & { tabsLeft?: number })[]; unanswered?: string[]; stderr?: string } | null;
  if (!res.ok || !Array.isArray(body?.pruned)) throw new Error(body?.stderr?.trim() || `The host can't prune sessions (HTTP ${res.status}); it may run an older rech.`);
  sayUnanswered(body.unanswered);
  if (!body.pruned.length) { console.log(`No open sessions unused for ${idleText} or more.`); return; }
  const rows = [["SESSION", "PROFILE", "CLIENT", "LAST USED", ...body.unanswered ? ["COMPUTER"] : []]];
  for (const s of body.pruned) rows.push([s.session, s.profile ?? "-", s.client ?? "-", fmtDate(s.lastUsed), ...body.unanswered ? [s.computer ?? "here"] : []]);
  printTable(rows);
  const n = `${body.pruned.length} session${body.pruned.length === 1 ? "" : "s"}`;
  const left = body.pruned.filter(s => s.tabsLeft).map(s => s.session);
  console.log(dryRun ? `\nWould close ${n} and their tabs. Run it without --dry-run to close them.`
    : `\nClosed ${n} and their tabs${left.length ? `, but some tabs of ${left.join(", ")} did not close` : ""}.`);
  if (left.length) process.exitCode = 3; // as `rech close` with a tab left open
}

/** `rech session leftovers`: tabs rech provably opened that belong to no session any more. */
async function leftoversCommand(url: string, ids: string | undefined, opts: { close?: boolean; profile?: string; json?: boolean }): Promise<void> {
  const picked = ids?.split(",").map(id => id.trim()).filter(Boolean);
  if (picked?.some(id => !/^\d+$/.test(id))) throw new Error("Which tabs? Give the numbers `rech session leftovers` lists: rech session leftovers 123,456 --close");
  if (picked && !opts.close) throw new Error(`To close them: rech session leftovers ${ids} --close`);
  const res = await fetch(serviceUrl(url, "sessions/leftovers"), {
    method: "POST",
    headers: { Authorization: `Bearer ${parseUrl(url).key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ profile: opts.profile ?? (process.env.RECHROME_PROFILE?.trim() || undefined) ?? resolveEffectiveProfile(parseUrl(url).profileDirectory), ...(opts.close ? { close: picked?.map(Number) ?? "all" } : {}) }),
    signal: AbortSignal.timeout(300_000),
  });
  const body = await res.json().catch(() => null) as { profile?: string; tabs?: { id: number; url: string; title: string; openedAt?: number; lastUsedAt?: number; inUse?: boolean; closesAt?: number; closed?: boolean }[]; report?: { visible: number; blanked: boolean }; onlyHere?: boolean; stderr?: string } | null;
  if (!res.ok || !Array.isArray(body?.tabs)) throw new Error(body?.stderr?.trim() || `The host can't look for tabs left behind (HTTP ${res.status}); it may run an older rech.`);
  const { tabs, report } = body;
  if (body.onlyHere) console.error("[rech] this is about this computer. For another one, run it there");
  const left = tabs.filter(t => !t.closed);
  if (opts.json) console.log(JSON.stringify({ profile: body.profile, tabs, closed: tabs.length - left.length, left: left.length }, null, 2));
  else if (!tabs.length) console.log(`No tabs left behind by rech in ${body.profile}${picked ? " with these numbers" : opts.close ? ", or only some that still wait for their session" : ""}.`);
  else {
    const short = (s: string, n: number) => [...s].length > n ? [...s].slice(0, n - 1).join("") + "…" : s;
    const day = (t?: number) => t ? fmtDate(t) : "-";
    printTable([["TAB", "OPENED", "LAST IN FRONT", ...(report ? ["CLOSED"] : []), "TITLE", "ADDRESS"],
      ...tabs.map(t => [String(t.id), day(t.openedAt), day(t.lastUsedAt), ...(report ? [t.closed ? "yes" : "no"] : []), short(t.title || "-", 40), short(t.url, 80)])]);
    // Their session was just lost: it may take them back, or the extension closes them.
    const waiting = report ? [] : tabs.filter(t => t.closesAt);
    if (waiting.length) console.log(`\nStill waiting for their session, and closed without it by ${new Date(Math.max(...waiting.map(t => t.closesAt!))).toLocaleTimeString("en-GB")}: ${waiting.map(t => t.id).join(", ")}. --close leaves these alone unless you give their numbers.`);
    // Whoever closes a tab by its number should know that they, or somebody else, may be using it.
    const inUse = report ? [] : tabs.filter(t => t.inUse);
    if (inUse.length) console.log(`\nPerhaps in use (in front, open in DevTools, or its page doesn't answer): ${inUse.map(t => t.id).join(", ")}. --close leaves ${inUse.length === 1 ? "it" : "them"} open, unless you give the number.`);
    if (!report && waiting.length < tabs.length) console.log(`\nrech opened these and no session uses them. Close them all: rech session leftovers --close · only some: rech session leftovers ${tabs.find(t => !t.closesAt)!.id} --close`);
    if (report) console.log(`\nClosed ${tabs.length - left.length} of ${tabs.length}.${report.blanked ? " The last one is Chrome's only tab: closing it would quit Chrome, so it shows about:blank."
      : report.visible ? ` Somebody may be using the rest. To close them too: rech session leftovers ${left.map(t => t.id).join(",")} --close` : ""}`);
  }
  if (report && left.length) process.exitCode = 3; // as `rech close` with a tab left open
}

async function signalServe(opts: { host?: string; port?: number; minVersion?: string }): Promise<void> {
  const minVersion = (opts.minVersion ?? process.env.RECH_SIGNAL_MIN_VERSION)?.trim() || undefined;
  if (minVersion && compareVersions(minVersion, minVersion) === null) throw new Error(`--min-version takes a release version such as 1.60.0 (got "${minVersion}")`);
  const server = startSignalRelay({ host: opts.host ?? "127.0.0.1", port: opts.port ?? 8787, log, minVersion });
  console.log(`rech signal server (rech-signal-1) on http://${server.hostname}:${server.port}/`);
  if (minVersion) console.log(`Refusing rechrome older than ${minVersion}, and rechrome that doesn't say its version.`);
  console.log(`Put HTTPS in front of it, then share through it: rech share <profile> --webrtc=https://<your-host>/`);
}

async function status(): Promise<void> {
  const rawUrl = process.env[ENV_KEY];
  if (!rawUrl) {
    console.log(`serve:    not configured`);
    console.log(notConnectedMessage().split("\n").slice(1).join("\n"));
    return;
  }
  // A WebRTC share link is checked through its local bridge, like every command.
  const link = shareLinkParts(rawUrl);
  let url = rawUrl;
  if (link?.webrtc) {
    try {
      url = await transportUrl(rawUrl);
      console.log(`via:      WebRTC through ${new URL(link.origin).host} (local bridge ${serviceUrl(url)})`);
    } catch (error) {
      console.log(`via:      ✗ WebRTC through ${new URL(link.origin).host}: ${error instanceof Error ? error.message : error}`);
      if (rechromeUrlSource && rechromeUrlSource !== "environment") console.log(`config:   ${rechromeUrlSource}`);
      return;
    }
  }
  const parsed = parseUrl(url);
  await waitForRestart(parsed.host);
  const ping = await fetch(serviceUrl(url), { signal: AbortSignal.timeout(2000) }).catch(() => null);
  // The authenticated /ping reports which listener answered, its bind, and the profiles it allows.
  const authProbeTimeout = AbortSignal.timeout(2000);
  const pingResponse = ping
    ? await fetch(serviceUrl(url, "ping"), { headers: { Authorization: `Bearer ${parsed.key}` }, signal: authProbeTimeout }).catch(() => null)
    : null;
  const pingBody = pingResponse?.ok || pingResponse?.status === 403
    ? await pingResponse.json().catch(() => null) as { windowsSession?: WindowsDesktopSession; windowsSessionHint?: string; windowsSessionError?: string; bind?: string; listener?: string; profiles?: string[] | "*"; degraded?: boolean; consecutiveTimeouts?: number; chromeAccessProblem?: string; share?: string; kind?: string; device?: { id: string; name: string; approved: boolean }; expiresAt?: number; error?: string; version?: string; protocol?: number } | null
    : null;
  // Show the URL this client connects to; through a proxy, the daemon's bind is on another port.
  const details = [pingBody?.listener && `listener ${pingBody.listener}`, pingBody?.bind && `bind ${pingBody.bind}`].filter(Boolean).join(", ");
  // Any HTTP answer is not the daemon: a proxy's 404/502 means the link's listener is gone or moved.
  // A 200 that isn't the /ping JSON is another listener's catch-all: its port was reused.
  const answered = (pingResponse?.ok && !!pingBody) || pingResponse?.status === 401 || (pingResponse?.status === 403 && !!pingBody?.error);
  if (!ping) {
    console.log(`serve:    not reachable at ${serviceUrl(url)}`);
  } else if (answered) {
    console.log(`serve:    running  ${serviceUrl(url)}${details ? `  (${details})` : ""}`);
  } else if (!pingResponse || authProbeTimeout.aborted) {
    const reason = authProbeTimeout.aborted ? "timed out" : "did not get a response";
    console.log(`serve:    reachable  ${serviceUrl(url)}  (HTTP ${ping.status}). The auth probe ${reason}. Rerun \`rech status\`.`);
  } else {
    console.log(`serve:    ✗ ${serviceUrl(url)} answers HTTP ${pingResponse.status}, not a rechrome daemon — this link's listener was likely removed or moved; ask its host for a fresh link (\`rech share <profile>\`), then \`rech connect '<url>'\``);
  }
  if (pingResponse?.ok && pingBody) console.log(`version:  ${await statusVersionLine(url, peerVersionOf(pingBody), restartsInto(pingBody))}`);
  if (rechromeUrlSource) console.log(`config:   ${rechromeUrlSource === "environment" ? "RECHROME_URL from the environment" : rechromeUrlSource}${rechromeUrlSource === GLOBAL_ENV_FILE ? "  (machine-wide)" : ""}`);
  if (rechromeUrlSource && rechromeUrlSource !== "environment")
    for (const w of await secretFileWarnings(rechromeUrlSource).catch(() => [])) console.log(`secret:   ⚠ ${w}`);
  if (pingBody?.share)
    console.log(`share:    ${pingBody.share}${pingBody.device ? `, device ${pingBody.device.name} (${pingBody.device.id})${pingBody.device.approved ? "" : " — ⚠ waiting for the host's approval"}` : pingBody.kind === "invite" ? " — an unused invite: run rech connect '<link>' to register this device" : ""}${pingBody.expiresAt ? `, expires ${fmtDay(pingBody.expiresAt)}` : ""}`);
  if (pingResponse?.status === 403 && pingBody?.error) console.log(`auth:     ✗ ${pingBody.error}`);
  if (pingResponse?.status === 401)
    console.log(`auth:     ✗ key rejected — ask the host for a fresh URL (\`rech share <profile>\`), then \`rech connect '<url>'\``);
  const stale = pingResponse && !authProbeTimeout.aborted && !pingBody ? await localStaleLinkHint(url) : null;
  if (stale) console.log(`stale:    ✗ ${stale}`);
  // daemonManager().id — there is no PM_BIN constant. Referencing one threw a
  // ReferenceError that took down the whole of `rech status`, so the one command
  // that reports "the relay is wedged" died exactly when the relay was wedged,
  // printing a stack trace instead of the restart hint.
  // The daemon line is about this machine; a client of a remote host has no local daemon to report.
  const isHost = !!(await readListeners().catch(() => null));
  // No oxmgr/pm2 on PATH must not take down `rech status`: report it instead of throwing.
  let mgr: DaemonManager | undefined;
  if (isHost) try { mgr = daemonManager(); } catch { /* reported below */ }
  if (pingBody?.windowsSession) {
    const info = pingBody.windowsSession;
    console.log(`session:  serve PID ${info.pid}, Windows session ${info.sessionId}; active desktop: ${info.desktopSessionIds.join(", ") || "none"}`);
    const warning = windowsSessionWarning(info);
    if (warning) {
      console.log(warning);
      if (pingBody.windowsSessionHint) console.log(pingBody.windowsSessionHint);
    }
  }
  if (pingBody?.windowsSessionError) console.log(`session:  ⚠ ${pingBody.windowsSessionError}`);
  if (pingBody?.chromeAccessProblem)
    console.log(`chrome:   ⚠ daemon ${pingBody.chromeAccessProblem}`);
  if (pingBody?.extensionLinks) {
    const linked = Object.entries(pingBody.extensionLinks as Record<string, string | null>);
    const names = (of: string | null) => linked.filter(([, version]) => version === of).map(([name]) => name).join(", ");
    console.log(`link:     ${[
      linked.filter(([, version]) => version).map(([name, version]) => `${name} (extension ${version})`).join(", ") || "none",
      names("") && `not now: ${names("")} (not open in Chrome?)`,
      names(null) && `not yet: ${names(null)} (the next session there brings Chrome to the front once; it needs extension 0.2.6 or later)`,
    ].filter(Boolean).join("; ")}`);
  }
  if (pingBody?.degraded)
    console.log(`relay:    ⚠ degraded (${pingBody.consecutiveTimeouts} consecutive command timeouts) — if it persists, the daemon self-restarts; ${isHost ? `force it now with \`${mgr?.id ?? "oxmgr"} restart ${PM_PROCESS_NAME}\`` : "the daemon host can restart it"}`);
  if (isHost) {
    const daemonRegistered = mgr ? listsProcess(mgr.id, await pmList(mgr).catch(() => ""), PM_PROCESS_NAME) : false;
    let interactiveTask: string | undefined;
    if (IS_WINDOWS && pingBody?.windowsSession) {
      const taskName = `Rechrome Interactive Serve-${pingBody.windowsSession.userSid}`;
      const task = Bun.spawnSync(["schtasks.exe", "/Query", "/TN", taskName], { stdout: "ignore", stderr: "ignore", windowsHide: true, timeout: 10000 });
      if (task.exitCode === 0) interactiveTask = taskName;
    }
    console.log(`daemon:   ${interactiveTask ? `interactive scheduled task wired (${interactiveTask})` : daemonRegistered ? `${mgr!.id} (${PM_PROCESS_NAME})` : mgr ? "not installed" : "not installed (no oxmgr or pm2 on PATH)"}`);
    if (IS_WINDOWS && mgr?.id === "pm2" && !interactiveTask) {
      try { console.log(`autostart: ${pm2WindowsAutostart(mgr.bin) ? "wired (Windows logon)" : "not wired — run rech setup"}`); }
      catch { console.log("autostart: unknown (cannot inspect HKCU Run)"); }
    }
  }
  // Same resolution as a command: ?profile= in the URL, else PLAYWRIGHT_MCP_PROFILE_DIRECTORY.
  const effective = resolveEffectiveProfile(parsed.profileDirectory);
  const current = effective ? await resolveProfileEmail(effective).catch(() => effective) : undefined;
  const allowed = pingBody?.profiles === "*" ? "all registered profiles" : pingBody?.profiles?.join(", ");
  console.log(`profile:  ${current ?? "(none selected; add ?profile= to the URL or pass --profile)"}${allowed ? `  — this listener serves: ${allowed}` : ""}`);
  if (isHost && answered && hasComputers()) {
    const all = await askAllComputers().catch(() => null), others = all?.computers;
    console.log(others ? `computers: ${others.length}, ${others.filter(c => c.state === "up").length} up${all.choosing?.enabled ? `; rech chooses (${all.choosing.policy})` : ""}` : "computers: unknown (the daemon doesn't say)");
  }
  if (isHost) {
    const listeners = (await readListeners().catch(() => null))?.listeners ?? [];
    for (const line of formatTailscaleHealth(await inspectTailscaleServe(listeners))) console.log(line);
    console.log(`\nMore: rech profile (profiles) · rech share ls (who can connect, and where)`);
  }
}


/** `rech status`'s version line: which rechrome the daemon and this rech run, and what to do when
 *  they differ. A daemon that doesn't say predates saying it. */
async function statusVersionLine(url: string, daemon: PeerVersion, restarts?: string): Promise<string> {
  const ours = rechromeVersion();
  if (restarts) return `the daemon runs rechrome ${daemon.version} and starts ${restarts}, which is installed, as soon as nobody uses it; this rech is ${ours}`;
  if (!daemon.version) return `this rech ${ours}; the daemon doesn't say its version, so it is older than this rech`;
  const notice = versionOrder(daemon, ours) ? daemonVersionNotice(daemon, ours, (await daemonPlace(url)).place) : null;
  if (notice) return `⚠ ${notice.replace(/^\[rech\] /, "")}`;
  return daemon.version === ours ? `rechrome ${ours} (the daemon and this rech)` : `the daemon runs rechrome ${daemon.version}, this rech ${ours}`;
}

/**
 * `rech ui`: rechrome's settings open in their own native window (Tauri), never in a browser. The
 * window reads the management key itself, so no browser tab, extension or shared Chrome profile
 * can reach it.
 */
async function openUi(): Promise<void> {
  const management = (await readListeners().catch(() => null))?.listeners.find(l => l.profiles === "*" && isLoopback(l.host));
  if (!management) throw new Error("No local rech daemon is configured on this machine. Set one up first: rech setup");
  const app = await getApp("rechrome-settings");
  const { problem } = await startApp(app.path);
  if (problem) throw new Error(`The settings window (${app.path}) didn't start: ${problem}.${IS_WINDOWS ? " It needs Microsoft's WebView2 Runtime, which some computers with Windows 10 don't have: https://developer.microsoft.com/microsoft-edge/webview2/" : ""}`);
  console.log(`Opened rechrome settings.${ownCopyNote("rechrome-settings", app)}`);
}

// ---- rech admin: links for the hosted settings page (admin.ts) ---------------------------------

export type AdminLinkOptions = { webrtc?: string[]; local?: boolean; listen?: string; port?: number; publicUrl?: string; name?: string; expires?: string; ttl?: string };

const adminReach = (t: AdminTransport) => t.kind === "webrtc" ? "from anywhere, no open port"
  : t.publicUrl ? `through ${new URL(t.publicUrl).host}` : isLoopback(t.host) || t.host === "localhost" ? "from a browser on this machine" : `from ${t.host}'s network`;

/** `rech admin link`: a single-use link that opens this machine's settings in the hosted page. */
async function adminLinkCommand(opts: AdminLinkOptions): Promise<void> {
  const listenerConfig = await readListeners().catch(() => null);
  const management = listenerConfig?.listeners.find(l => l.profiles === "*" && isLoopback(l.host));
  if (!management) throw new Error("No local rech daemon is configured on this machine. Set one up first: rech setup");
  const expires = parseDuration(opts.expires ?? ADMIN_EXPIRES);
  const ttl = parseDuration(opts.ttl ?? ADMIN_INVITE_TTL);
  const wantsHttp = !!opts.local || opts.listen !== undefined || opts.port !== undefined || opts.publicUrl !== undefined;
  const host = !opts.listen || ["local", "localhost", "loopback"].includes(opts.listen) ? "127.0.0.1" : chooseListenAddress(await detectListenChoices(), opts.listen);
  const unsafe = adminHttpProblem(host);
  if (unsafe) throw new Error(unsafe);
  if (opts.port !== undefined && listenerConfig?.listeners.some(l => l.port === opts.port))
    throw new Error(`Port ${opts.port} belongs to a listener; admin access never shares a listener. Pick another --port, or leave it out.`);
  const { grant, links, transports } = await updateAdmin(c => {
    for (const signal of opts.webrtc ?? []) addAdminTransport(c, { kind: "webrtc", signal: signal || process.env.RECH_SIGNAL || DEFAULT_SIGNAL });
    if (wantsHttp || !c.transports.length) {
      const taken = c.transports.flatMap(t => t.kind === "http" ? [{ port: t.port }] : []) as Listener[];
      addAdminTransport(c, { kind: "http", host, port: opts.port, ...(opts.publicUrl !== undefined ? { publicUrl: opts.publicUrl ? normalizePublicUrl(opts.publicUrl) : "" } : {}) },
        () => freeListenerPort({ listeners: [...(listenerConfig?.listeners ?? []), ...taken], retiredPorts: listenerConfig?.retiredPorts }));
    }
    const now = Date.now();
    const grant = createGrant(c, { label: opts.name, expiresAt: expires ? now + expires : undefined, inviteTtlMs: ttl, now });
    return { grant, links: grantLinks(grant, c), transports: c.transports };
  });
  console.log(`Admin link "${grant.label}": opens this machine's rechrome settings in a browser.`);
  console.log("Whole computer: whoever holds it can change every share and listener here, and a share it makes can run code.\n");
  for (const l of links) {
    const t = transports.find(x => x.name === l.via)!;
    console.log(`  ${l.via} (${adminReach(t)}):`);
    console.log(`    ${l.link}\n`);
  }
  console.log(`Open one of these once, in the browser you'll manage this machine from: the page keeps its own key and the link stops working${ttl ? ` (unopened, it expires ${fmtDate(grant.inviteExpiresAt)})` : ""}.`);
  console.log(`Access lasts ${grant.expiresAt ? `until ${fmtDay(grant.expiresAt)}` : "until revoked"}. See it: rech admin ls · stop it: rech admin revoke ${grant.label}`);
  // Is the daemon new enough to serve it, and is the socket up?
  await waitForRestart(management.host);
  const ping = await fetch(serviceUrl(listenerUrl(management), "ping"), { headers: { Authorization: `Bearer ${management.key}` }, signal: AbortSignal.timeout(3000) })
    .then(r => r.ok ? r.json() : null, () => null) as { adminApi?: number } | null;
  if (!ping) console.log("\nThe rech daemon isn't running, so the link won't answer yet. Start it: rech serve daemon");
  else if (!ping.adminApi) console.log("\nThe running rech daemon is older than this command and won't answer the link. Restart it: oxmgr restart rechrome (Chrome is not touched).");
  else for (const t of transports) {
    if (t.kind !== "http" || t.publicUrl) continue;
    const base = (adminBaseOf(t) as { url: string }).url;
    let up = false;
    for (let i = 0; i < 30 && !up; i++) {
      up = await fetch(`${base}state`, { signal: AbortSignal.timeout(1000) }).then(r => r.status === 401, () => false);
      if (!up) await Bun.sleep(100);
    }
    if (!up) console.log(`\n${t.name}: nothing answers at ${base} yet; see the daemon log (rech status).`);
  }
}

async function adminList(): Promise<void> {
  const config = await readAdmin();
  if (!config.transports.length && !config.grants.length) {
    console.log("No admin access yet. To open this machine's settings in a browser: rech admin link (add --webrtc to reach it from anywhere)");
    return;
  }
  if (config.transports.length) {
    const rows = [["TRANSPORT", "BASE", "REACH"]];
    for (const t of config.transports) rows.push([t.name, formatAdminBase(adminBaseOf(t)), adminReach(t)]);
    printTable(rows);
    console.log("");
  }
  if (config.grants.length) {
    const rows = [["LINK", "STATUS", "BROWSER", "LAST USED", "EXPIRES"]];
    for (const g of config.grants) rows.push([g.label, grantStatus(g), g.browser?.name ?? "", fmtDate(g.browser?.lastSeen), fmtDay(g.expiresAt)]);
    printTable(rows);
  }
  console.log("\nNew link: rech admin link · stop one: rech admin revoke <link> · remove a transport or a link: rech admin rm <name>");
}

async function adminEdit(action: "revoke" | "rm", name: string): Promise<void> {
  const what = await updateAdmin(c => {
    if (action === "rm") {
      const t = c.transports.find(x => x.name === name);
      if (t) { c.transports = c.transports.filter(x => x !== t); return `Removed admin transport "${name}"${t.kind === "http" ? `; ${t.host}:${t.port} stops answering` : ""}.`; }
      const g = findGrant(c, name);
      c.grants = c.grants.filter(x => x !== g);
      return `Removed admin link "${g.label}"; its browser's key stops working.`;
    }
    const g = findGrant(c, name);
    g.revokedAt ??= Date.now();
    return `Revoked admin link "${g.label}"${g.browser ? ` (${g.browser.name})` : ""}; it stops working within a second.`;
  });
  console.log(what);
}

export type SetupOptions = { profile?: string; token?: string; listen?: string; prefix?: string; port?: number; yes?: boolean; /** Called from `rech share`, which shares the profile itself. */ skipShare?: boolean };
export type RechHandlers = {
  serve(action?: "daemon"): Promise<void> | void;
  ui(): Promise<void>;
  admin(action: string, name: string | undefined, opts: AdminLinkOptions): Promise<void>;
  status(): Promise<void>;
  listListeners(): Promise<void>;
  addListener(name: string, opts: { listen: string; profile: string[]; port?: number; prefix?: string }): Promise<void>;
  addWebrtcListener(name: string, opts: { webrtc: string; turn?: string[]; turnEnv?: string[] }): Promise<void>;
  removeListener(name: string): Promise<void>;
  listProfiles(): Promise<void>;
  removeProfile(selector: string, opts: { yes?: boolean; close?: boolean }): Promise<void>;
  printProfileUri(selector?: string, listener?: string, opts?: { local?: boolean; save?: boolean; all?: boolean }): Promise<void>;
  urlList(): Promise<void>;
  shareProfiles(selectors: string[], opts: { listener?: string; local?: boolean; save?: boolean }): Promise<void>;
  connect(url: string, opts?: { global?: boolean; project?: boolean }): Promise<void>;
  listenerPort(name?: string): Promise<void>;
  allowListener(name: string, profiles: string[]): Promise<void>;
  denyListener(name: string, profiles: string[]): Promise<void>;
  rotateKey(name: string): Promise<void>;
  setListener(name: string, opts: { publicUrl?: string; clearPublicUrl?: boolean; uploads?: boolean; uploadTypes?: string[] | null; uploadMaxBytes?: number | null; hostUploadDirs?: string[]; noHostUploads?: boolean; readSecrets?: boolean; readCookies?: boolean; readHeaders?: boolean; keepDownloads?: boolean; evalCode?: boolean }): Promise<void>;
  setup(opts: SetupOptions): Promise<void>;
  tray(action?: string): Promise<void>;
  provisionProfile(name: string, opts: { headed: boolean; experimental: boolean }): Promise<void>;
  uninstall(): Promise<void>;
  shareNew(profiles: string[], opts: ShareNewOptions): Promise<void>;
  shareList(): Promise<void>;
  shareDevices(name: string, remove?: string): Promise<void>;
  shareEdit(action: string, name: string, args: string[], opts?: { expires?: string }): Promise<void>;
  computerInvite(opts: ComputerOptions): Promise<void>;
  computer(action: ComputerAction, name: string | undefined, opts: OtherComputerOptions): Promise<void>;
  session(action: string, name?: string, opts?: { idle?: string; dryRun?: boolean; close?: boolean; profile?: string; json?: boolean }): Promise<void>;
  signalServe(opts: { host?: string; port?: number; minVersion?: string }): Promise<void>;
  bridge(): Promise<void>;
  clientDaemon(): Promise<void>;
  upgrade(opts: { check: boolean; to?: string }): Promise<void>;
};

const SHARE_ACTIONS = new Set(["new", "allow", "deny", "rotate", "revoke", "rm", "renew", "approve", "devices"]);

/** Commands rech handles itself; anything else is forwarded verbatim to playwright-cli. */
export const RECH_COMMANDS = new Set(["serve", "status", "listener", "listeners", "profile", "profiles", "share", "connect", "session", "sessions", "signal", "bridge", "client-daemon", "setup", "tray", "provision-profile", "uninstall", "ui", "admin", "upgrade", "computer", "computers"]);

const portOption = { type: "number", requiresArg: true, describe: "Listener port (1-65535)" } as const;

// yargs trims indentation in .usage(), so the indented browser-command block lives in the epilogue.
const HELP_USAGE = `rechrome (rech) — drive your real, logged-in Chrome from scripts, agents and other machines

Usage: rech <command> [options]   ·   rech <browser-command> [args]`;

const HELP_EPILOGUE = `Browser commands (sent to this project's Chrome session):
  rech [--profile <p>] [--on <name>] [--isolate[=<name>]] <browser-command> [args]
      open, goto, click, fill, screenshot, eval, tab-list…  (\`rech pw --help\` lists all)
      --profile <p>  as another registered profile (email, name or folder); put it first
      --isolate      in a throwaway session (a new one per command; closed after 15 idle minutes)
      --isolate=<n>  in the named isolated session <n>: made on first use, reused by later
                     commands (same tabs, same page) until \`rech session close <n>\`
      --on <name>    open a session on another computer of yours (\`rech computer\`), or here; put it first.
                     The session's later commands follow it there without --on
  rech open|goto|tab-new|tab-select … [--fg | --bg]
                     put the tab in front (--fg) or leave what you look at alone (--bg). At a terminal,
                     open and the tab commands default to --fg; scripts, agents and other machines to --bg
  rech wake [--focus] <url>  reuse a matching tab in this session or open one, in the background unless --focus
  rech focus [index]     bring this session's tab to the front, whoever opened it
  rech close [--keep-tabs]   end this session; its tabs close with it unless --keep-tabs
  rech fill-secret <ref> --from-env VAR | --totp-from-env VAR [--env-file f] [--allow-domain '*.example.com']
                     type a password / TOTP code without it reaching argv, logs or output
  rech read-secret <ref> --allow-domain <host> | <vault command>
                     copy a field's value (e.g. an API secret) into a pipe, never shown or logged
  rech read-cookie <name> <domain> --allow-domain <domain> | <command>
                     copy a cookie (incl. HttpOnly) into a pipe, never shown or logged
  rech read-storage <local|session> <key> [json-path] --allow-domain <host> [--goto <url>] | <command>
                     copy a localStorage/sessionStorage value into a pipe, never shown or logged
  rech read-headers --allow-domain <host> [--seconds N] [--goto <url>]
                     capture response status + headers (no bodies) to a JSON evidence file;
                     credential header values and URL query values are redacted
  rech network <start|stop|dump> [--json]
                     capture CDP Network.requestWillBeSent events (with OOPIF auto-attach) and
                     full >=64KB request bodies via Network.getRequestPostData
  rech record start [--fps <n>] [--quality <1-100>] [--format mp4|webm|mjpeg] [--max-seconds <n>]
  rech record stop [--filename <name>]
                     record the active tab, streamed into ffmpeg on the host, until stop (or
                     --max-seconds, default 600); stop hands you the video. No click, no new
                     permission; mjpeg if the host has no ffmpeg
  rech record [--seconds <n>] [...]
                     the same in one call: record n seconds (max 60) and return the file
  rech audio install <url>       Install an origin-pinned virtual microphone and silent output bridge
  rech audio --help              Feed a local PCM WAV, capture output, and save ordered WebM files
  rech pw <args>     forward verbatim to playwright-cli, e.g. \`rech pw --version\`
  rech --version     rechrome's version

Environment:
  ${ENV_KEY}      connection URL; read from the nearest .rechrome/.env.local or .env.local
  RECHROME_PROFILE  default browser profile selector; --profile overrides it
  RECH_ON           the computer where new sessions open, as with --on (a name, or here)
  RECH_IDENTITY     session key: worktree (default) | branch | cwd
  RECH_TOKEN        extension token for \`rech setup\` (same as --token)
  RECH_SETUP_AGENT  setup hints: codex | claude | none (auto-detected)
  RECHROME_UPDATES  auto (default): a global install updates itself | notify | off

Examples:
  rech setup --profile you@example.com         set up Chrome on this machine
  rech open https://example.com                open a page in this project's session
  rech screenshot                              saved to <project>/.rechrome/output/
  rech share                                   pick a profile and how to share it (in a terminal)
  rech share you@example.com --webrtc          invite link for another machine (WebRTC, no open port)
  rech connect '<link>'                        use that link in this project
  rech computer invite                         let another computer of yours use this Chrome
  rech --on desk open https://example.com      open a session on another computer (rech computer add -)
  rech computer on                             let rech choose the quicker computer for new sessions of programs
  rech share ls                                shares, devices, expiry

Run \`rech <command> --help\` for a command's options. Tutorial: https://github.com/snomiao/rechrome#tutorial`;

export function rechCli(argv: string[], handlers: RechHandlers) {
  return yargs(argv)
    .scriptName("rech")
    .usage(HELP_USAGE)
    .epilogue(HELP_EPILOGUE)
    .wrap(Math.min(110, process.stdout.columns || 110))
    .parserConfiguration({ "parse-numbers": false, "parse-positional-numbers": false })
    // Set up and inspect this machine
    .command("setup [name]", "Set up this machine: daemon, Chrome extension, connection", y => y
      .positional("name", { type: "string", describe: "Chrome profile to set up, same as --profile" })
      .option("profile", { type: "string", requiresArg: true, describe: "Chrome profile: exact email, Chrome profile name, or folder (e.g. \"Profile 1\"); not menu numbers" })
      .check(a => a.name === undefined || a.profile === undefined || a.name === a.profile
        || `Two profiles given (${JSON.stringify(a.name)} and --profile ${JSON.stringify(a.profile)}); give one.`)
      .option("token", { type: "string", requiresArg: true, describe: "Extension token, for headless runs (default: read from the profile, or RECH_TOKEN)" })
      .option("listen", { type: "string", requiresArg: true, describe: "Who can reach this profile: local (default) | lan | tailscale | <detected IP>" })
      .option("prefix", { type: "string", requiresArg: true, describe: "URL path for a proxied listener, e.g. rechrome (port defaults to the management port + 1)" })
      .option("port", portOption)
      .option("yes", { alias: "y", type: "boolean", default: false, describe: "Approve installing a missing oxmgr without prompting" }),
      a => handlers.setup({ profile: a.name ?? a.profile, token: a.token ?? process.env.RECH_TOKEN, listen: a.listen, prefix: a.prefix, port: a.port, yes: a.yes }))
    .command("status", "Is it working? The URL in use, the daemon, and the current profile", {}, () => handlers.status())
    .command("ui", "Open rechrome settings in its own window: shares, transports, profiles, sessions, remote control", {}, () => handlers.ui())
    .command("admin [action] [target]", "Open these settings in a browser instead (rechrome.pages.dev/admin): `admin link` makes a single-use link; ls | revoke | rm <name>", y => y
      .positional("action", { type: "string", choices: ["ls", "list", "link", "revoke", "rm"], default: "ls" })
      .positional("target", { type: "string", describe: "With revoke/rm: the admin link (or, with rm, the transport)" })
      .option("webrtc", { type: "string", describe: `With link: reach it over WebRTC from anywhere, no open port (bare = ${DEFAULT_SIGNAL}, or =<signal-url>); repeatable` })
      .option("local", { type: "boolean", describe: "With link: also over a loopback HTTP socket (the default when nothing else is set up)" })
      .option("listen", { type: "string", requiresArg: true, describe: "With link: the HTTP socket's address: local (default) | tailscale (plain LAN is refused: the key would cross it unencrypted; use --webrtc)" })
      .option("port", { ...portOption, describe: "With link: the HTTP socket's port (default: a free one, kept)" })
      .option("public-url", { type: "string", requiresArg: true, describe: "With link: where an HTTPS proxy (e.g. tailscale serve) exposes that socket" })
      .option("name", { type: "string", requiresArg: true, describe: "With link: a name for it (default admin, admin-2, …)" })
      .option("expires", { type: "string", requiresArg: true, describe: `With link: how long the access lasts: 30d, 2w, never (default ${ADMIN_EXPIRES})` })
      .option("ttl", { type: "string", requiresArg: true, describe: `With link: how long the link can be opened (default ${ADMIN_INVITE_TTL})` })
      .example("rech admin link", "open it in your browser on this machine")
      .example("rech admin link --webrtc", "manage this machine from anywhere, with no public IP"),
      a => {
        if (a.target && a.action === "link") throw new Error(`Unexpected "${a.target}". To name the link: rech admin link --name ${a.target}`);
        return handlers.admin(a.action === "list" ? "ls" : a.action!, a.target, {
          webrtc: a.webrtc === undefined ? undefined : ([a.webrtc].flat() as unknown[]).map(v => String(v ?? "")),
          local: a.local, listen: a.listen, port: a.port, publicUrl: a.publicUrl, name: a.name, expires: a.expires, ttl: a.ttl,
        });
      })
    .command(["profile [name] [target]", "profiles [name] [target]"], "List Chrome profiles; `profile rm <name>` removes one from rech", y => y
      .positional("name", { type: "string", describe: "ls/list lists all (the default); rm/remove <name> removes a profile" })
      .positional("target", { type: "string", describe: "The profile to remove (with rm)" })
      .option("yes", { alias: "y", type: "boolean", describe: "With rm: don't ask for confirmation" })
      .option("close", { type: "boolean", describe: "With rm: close the profile's running window (managed profiles)" })
      .option("print-uri", { type: "boolean", describe: "Same as `rech share <name>`" })
      .option("listener", { type: "string", requiresArg: true, implies: "print-uri", describe: "Listener to build the URL for" }),
      a => {
        if (a.name === "rm" || a.name === "remove") {
          if (!a.target) throw new Error("Which profile? rech profile rm <name>   (see rech profile)");
          return handlers.removeProfile(a.target, { yes: a.yes, close: a.close });
        }
        if (a.target) throw new Error(`Unexpected "${a.target}". To remove a profile: rech profile rm <name>`);
        if (a.printUri) return handlers.printProfileUri(a.name, a.listener); // alias of `rech share`
        if (a.name === undefined || ["ls", "list"].includes(a.name)) return handlers.listProfiles();
        throw new Error(`To share "${a.name}" with another machine: rech share ${JSON.stringify(a.name)}. To list profiles: rech profile`);
      })
    // Share with and connect from other machines
    .command("share [profiles..]", "Share profiles: `share <profile> --lan|--tailscale|--webrtc[=url]|--via <listener>` makes an invite link (no default: a terminal asks); `share ls` lists all", y => y
      .positional("profiles", { type: "string", array: true, describe: "new <profile..> | ls | devices|approve|allow|deny|rotate|renew|revoke|rm <share> […]; or a profile for its legacy listener link" })
      .option("name", { type: "string", requiresArg: true, describe: "With new: the share's name (default: from the first profile)" })
      .option("via", { type: "string", array: true, requiresArg: true, describe: "Share over these: lan | tailscale | webrtc | <IP> | <listener> (rech listener ls); repeat or comma-separate for several" })
      .option("lan", { type: "boolean", describe: "Share over this network (a LAN listener, made if needed)" })
      .option("tailscale", { type: "boolean", describe: "Share over your tailnet (a tailscale listener, made if needed)" })
      .option("webrtc", { type: "string", describe: `Share over WebRTC: bare = ${DEFAULT_RTC} (${DEFAULT_SIGNAL}, best effort); --webrtc=<signal-url> = that server's listener (made if needed); repeatable` })
      .option("signal", { type: "string", requiresArg: true, describe: `Signal server for a bare --webrtc / --via webrtc (else RECH_SIGNAL, else ${DEFAULT_SIGNAL})` })
      .option("expires", { type: "string", requiresArg: true, describe: "With new/renew: 30d, 2w, 24h, never (new default: 30d over webrtc, else never)" })
      .option("invite-ttl", { type: "string", requiresArg: true, alias: "ttl", describe: "With new: the invite stops working after this (default 24h; 7d with --reusable)" })
      .option("reusable", { type: "boolean", describe: "With new: many devices may redeem the same invite link (each gets its own credential) until --ttl or rech share rotate" })
      .option("devices", { type: "number", requiresArg: true, describe: "With new: how many devices may redeem the invite (default 1)" })
      .option("approve", { type: "boolean", describe: "With new: each new device waits for `rech share approve`" })
      .option("rm", { type: "string", requiresArg: true, describe: "With devices: remove this device" })
      .option("listener", { type: "string", requiresArg: true, describe: "Listener to share through (default: the one that allows the profile)" })
      .option("local", { type: "boolean", describe: "Print the direct listener address even when a public URL is set" })
      .option("save", { type: "boolean", describe: "Also save it as RECHROME_URL in this project's .rechrome/.env.local" })
      .option("all", { type: "boolean", describe: "One link for every registered profile (a snapshot, on its own listener); the other machine picks with --profile" }),
      a => {
        const profiles = (a.profiles ?? []) as string[];
        const [action, target, ...rest] = profiles;
        const webrtc = a.webrtc === undefined ? undefined : ([a.webrtc].flat() as string[]).map(String);
        const transport = { via: a.via as string[] | undefined, webrtc, lan: a.lan, tailscale: a.tailscale, signal: a.signal };
        const newOpts = { name: a.name, ...transport, expires: a.expires, inviteTtl: a.inviteTtl, devices: a.devices, approve: a.approve, reusable: a.reusable };
        if (action === "new") return handlers.shareNew(profiles.slice(1), newOpts);
        // Transport flags make a share (an invite link) for the named profiles.
        if (transportTokens(transport).length && !(action && SHARE_ACTIONS.has(action)) && !(profiles.length === 1 && ["ls", "list"].includes(profiles[0]))) {
          if (a.all || a.listener) throw new Error("--lan/--tailscale/--webrtc/--via make a new share; --all and --listener print an existing listener's link. Use one or the other.");
          if (!profiles.length) throw new Error("Which profiles? rech share <profile..> --lan|--tailscale|--webrtc|--via <listener>   (see rech profile)");
          return handlers.shareNew(profiles, newOpts);
        }
        if (action && SHARE_ACTIONS.has(action)) {
          if (!target) throw new Error(`Which share? rech share ${action} <share>   (see rech share ls)`);
          if (action === "devices") return handlers.shareDevices(target, a.rm);
          return handlers.shareEdit(action, target, rest, { expires: a.expires });
        }
        if (profiles.length === 1 && ["ls", "list"].includes(profiles[0]) && !a.listener && !a.save && !a.all) return handlers.shareList();
        if (profiles.length > 1) {
          if (a.all) throw new Error("Pass profiles or --all, not both.");
          return handlers.shareProfiles(profiles, { listener: a.listener, local: a.local, save: a.save });
        }
        return handlers.printProfileUri(profiles[0], a.listener, a.all ? { local: a.local, save: a.save, all: true } : { local: a.local, save: a.save });
      })
    .command("connect [url]", "Use a URL from another machine (checks it first; asks: this project or every project)", y => y
      .positional("url", { type: "string", describe: "The link from `rech share` on the machine with Chrome (or a bare rech1_ token). It holds a secret, so prefer --file or - (stdin) to keep it out of ps/shell history. Pass - to read it from stdin; quote a literal link, it contains #" })
      .option("file", { type: "string", requiresArg: true, describe: "Read the link from this file instead of the command line (keeps the secret out of ps and shell history); use this or - by default" })
      .option("project", { type: "boolean", describe: "Save it for this project only (.rechrome/.env.local); the default without a terminal" })
      .option("global", { type: "boolean", describe: "Save it for every project on this machine without its own link (~/.rechrome/.env.local)" })
      .conflicts("project", "global")
      .option("from-env", { type: "boolean", describe: "Read the link (or rech1_ token) from RECH_CONNECT_URL, else RECHROME_URL, in the shell environment; also the default with no url/--file, except that a terminal asks when RECHROME_URL holds no invite" })
      .epilogue("With no link, --file or env var: a terminal is asked for the link (hidden input); without a terminal, pipe it to `rech connect -`.")
      .conflicts("url", "file")
      .conflicts("from-env", "file")
      .example("printf %s \"$LINK\" | rech connect -", "Preferred: the link stays off argv (never in ps / shell history)")
      .example("rech connect --file ./link.txt", "Preferred: read the link from a 0600 file")
      .example("rech connect", "In a terminal: asks \"Paste the share link\" (input hidden), then this project or every project")
      .example("RECH_CONNECT_URL=\"$LINK\" rech connect", "Preferred: read the link from the environment (also RECHROME_URL; --from-env to require it)")
      .example("rech connect 'https://rechrome.pages.dev/share/#rech1_invite_…'", "An invite inline (visible in ps): registers this device, then saves its own link")
      .example("rech connect --global -", "An agent machine: one link for every folder, /tmp included"),
      a => (async () => {
        const link = await resolveConnectLink(a.url, a.file, undefined, { fromEnv: a.fromEnv as boolean | undefined });
        return a.global || a.project ? handlers.connect(link, { global: a.global, project: a.project }) : handlers.connect(link);
      })())
    .command(["computer [action] [which]", "computers [action] [which]"], "Your other computers: ls (default) | invite (a link that lets one of them use a Chrome profile here) | add - (use another one from here, with its link) | set <name> | rm <name> | on, off (whether rech chooses the quicker one for new sessions of programs; off at first) | policy <name> | why [<url>]", y => y
      .positional("action", { type: "string", choices: ["ls", "list", "invite", "add", "rm", "set", "on", "off", "policy", "why"], default: "ls" })
      .positional("which", { type: "string", describe: `With set and rm: the computer (set here: this one). With add: - (the link comes from a hidden prompt, or from stdin). With policy: ${POLICIES.join(", ")}. With why: an address` })
      .option("name", { type: "string", requiresArg: true, describe: "invite, add, set: a name for the other computer" })
      .option("profile", { type: "string", array: true, requiresArg: true, describe: "invite: the Chrome profile it may use (default: the only one, or this folder's); repeat for several. set: accept this account there too. why: in this profile" })
      .option("speed", { type: "string", requiresArg: true, describe: "set: how fast it counts, 1 as measured. With 2, its 100 ms count as 50, so an idle one gets nearly every new session" })
      .option("drain", { type: "boolean", describe: "set: no new sessions there, except with --on; the open ones go on. --no-drain ends that" })
      .option("tailscale", { type: "boolean", describe: "invite: also give a link over your tailnet (the other one is over WebRTC, from anywhere)" })
      .option("run-code", { type: "boolean", describe: "invite: it may also use run-code, which can run any program on this computer" })
      .option("yes", { type: "boolean", describe: "add: don't ask. rm: also when it doesn't answer" })
      .option("close", { type: "boolean", describe: "rm: close this computer's sessions there first" })
      .option("json", { type: "boolean", describe: "ls: print JSON" })
      .epilogue("A session goes to another computer when you say so: rech --on <name> open <url>. After rech computer on, rech also chooses one for each new session that a program opens with an address: by delay, CPU and memory, and the project's last computer unless another is clearly quicker. All later commands follow a session, until rech close.\nWhat you open in a terminal, localhost and addresses of your network, and an open without an address stay here. Websites can be signed in differently on two computers, even in the same account.")
      .example("rech computer invite --name desk --profile you@example.com", "there: a link for one computer, valid for 1 hour; end it with rech share revoke computer-desk")
      .example("rech computer add -", "here: paste that link, look whose computer it is, and add it")
      .example("rech --on desk open https://example.com", "open a session on it")
      .example("rech computer on", "let rech choose the computer for new sessions of programs, in all projects here")
      .example("rech computer why https://example.com", "which one it would choose now, with the numbers"),
      a => {
        const action = a.action === "list" ? "ls" : a.action!;
        const problem = computerOptionProblem(action, a);
        if (problem) throw new Error(problem);
        const profiles = a.profile as string[] | undefined;
        if (action === "invite") return handlers.computerInvite({ name: a.name, profiles, tailscale: a.tailscale, runCode: a.runCode });
        return handlers.computer(action as ComputerAction, a.which, { name: a.name, profiles, yes: a.yes, close: a.close, json: a.json, speed: a.speed, drain: a.drain });
      })
    .command(["listener", "listeners"], "Control who can connect: listeners, allowed profiles, keys, public URLs", y => y
      .command(["ls", "list", "$0"], "List listeners (keys hidden)", {}, () => handlers.listListeners())
      .command("add <name>", "Expose registered profiles on an address (local for a proxy, lan, tailscale, IP), or add a WebRTC signal server (--webrtc)", y => y
        .positional("name", { type: "string", demandOption: true })
        .option("listen", { type: "string", requiresArg: true, describe: "local | lan | tailscale | <detected IP>" })
        .option("profile", { type: "string", array: true, requiresArg: true, describe: "Allowed profile; repeat for several" })
        .option("port", portOption)
        .option("prefix", { type: "string", requiresArg: true, describe: "URL path prefix, e.g. rechrome" })
        .option("webrtc", { type: "string", requiresArg: true, describe: "A WebRTC listener on this signal server, e.g. https://signal.example.com/ (shares name it with --via)" })
        .option("turn", { type: "string", array: true, requiresArg: true, describe: "With --webrtc: a STUN/TURN server, e.g. turns://user:pass@turn.example.com:5349; repeatable" })
        .option("turn-env", { type: "string", array: true, requiresArg: true, describe: "With --webrtc: read a TURN URL from this environment variable (keeps the password out of shell history); repeatable" })
        .check(a => a.webrtc !== undefined
          ? (a.listen || a.profile || a.port || a.prefix ? "--webrtc takes no --listen/--profile/--port/--prefix" : true)
          : a.turn || a.turnEnv ? "--turn/--turn-env go with --webrtc <signal-url>"
          : a.listen && a.profile?.length ? true : "Pass --listen <where> --profile <profile>, or --webrtc <signal-url>")
        .example("rech listener add home --webrtc=https://signal.example.com/ --turn-env MY_TURN_URL", ""),
        a => a.webrtc !== undefined
          ? handlers.addWebrtcListener(a.name, { webrtc: a.webrtc, turn: a.turn as string[] | undefined, turnEnv: a.turnEnv as string[] | undefined })
          : handlers.addListener(a.name, { listen: a.listen!, profile: a.profile as string[], port: a.port, prefix: a.prefix }))
      .command("allow <name> <profiles..>", "Allow more profiles on a listener", y => y
        .positional("name", { type: "string", demandOption: true }).positional("profiles", { type: "string", array: true, demandOption: true }),
        a => handlers.allowListener(a.name, a.profiles))
      .command("deny <name> <profiles..>", "Remove profiles from a listener", y => y
        .positional("name", { type: "string", demandOption: true }).positional("profiles", { type: "string", array: true, demandOption: true }),
        a => handlers.denyListener(a.name, a.profiles))
      .command("set <name>", "Record where a reverse proxy exposes a listener, or turn uploads on/off", y => y
        .positional("name", { type: "string", demandOption: true })
        .option("public-url", { type: "string", requiresArg: true, describe: "e.g. https://host.example.ts.net/rechrome/" })
        .option("clear-public-url", { type: "boolean", conflicts: "public-url" })
        .option("uploads", { type: "boolean", describe: "Uploads of files the link holder sends (rech upload) are on by default; --no-uploads turns them off" })
        .option("upload-types", { type: "string", array: true, requiresArg: true, describe: "Narrow uploads to these media types, comma-separated or repeated (image/*,application/pdf; */* also lets --host-upload-dir files of any type out). 'default' restores the default: any type the link holder sends, images only from --host-upload-dir" })
        .option("upload-max-bytes", { type: "string", requiresArg: true, describe: "Per-file upload limit in bytes, or with a k/m/g (KiB/MiB/GiB) suffix such as 25m; 'none' removes it" })
        .option("host-upload-dir", { type: "string", array: true, requiresArg: true, describe: "Off by default. Also let links upload files already on this host, from inside this directory (rech upload --host <path>); repeatable" })
        .option("read-secrets", { type: "boolean", describe: "Off by default. Let this listener's links copy any field's value (saved passwords too) or localStorage/sessionStorage value (app tokens) into a pipe (rech read-secret, read-storage): only for links you trust with those accounts. --no-read-secrets turns it off" })
        .option("read-cookies", { type: "boolean", describe: "Off by default. Let this listener's links copy any cookie, HttpOnly session cookies too (rech read-cookie): enough to take over the profiles' signed-in sessions, so only for links you trust with those accounts. --no-read-cookies turns it off" })
        .option("read-headers", { type: "boolean", describe: "Off by default. Let this listener's links capture response status + headers (no bodies) for an allowed host (rech read-headers); credential header values and URL query values are redacted. --no-read-headers turns it off" })
        .option("eval", { type: "boolean", describe: "Off by default. Allow JavaScript in browser pages: clients can read page data and act as signed-in accounts. Does not grant host-process run-code, raw CDP or CLI overrides. --no-eval turns it off" })
        .option("keep-downloads", { type: "boolean", describe: "Off by default: browser downloads go to the client, then are deleted here. --keep-downloads also keeps them on this host" })
        .option("host-uploads", { type: "boolean", describe: "--no-host-uploads turns host-path uploads off again" })
        .check(a => a.publicUrl !== undefined || a.clearPublicUrl || a.uploads !== undefined || a.uploadTypes?.length || a.uploadMaxBytes !== undefined || a.hostUploadDir?.length || a.hostUploads === false || a.readSecrets !== undefined || a.readCookies !== undefined || a.readHeaders !== undefined || a.keepDownloads !== undefined || a.eval !== undefined ? true : "Pass --public-url <url>, --clear-public-url, --uploads/--no-uploads, --upload-types, --upload-max-bytes, --host-upload-dir/--no-host-uploads, --read-secrets/--read-cookies/--read-headers, --eval/--no-eval, or --keep-downloads"),
        a => handlers.setListener(a.name, { publicUrl: a.publicUrl, clearPublicUrl: a.clearPublicUrl, ...(a.uploads !== undefined ? { uploads: a.uploads } : {}), ...(a.uploadTypes?.length ? { uploadTypes: parseUploadTypes(a.uploadTypes as string[]) } : {}), ...(a.uploadMaxBytes !== undefined ? { uploadMaxBytes: parseByteSize(a.uploadMaxBytes) } : {}), ...(a.hostUploadDir?.length ? { hostUploadDirs: a.hostUploadDir as string[] } : {}), ...(a.hostUploads === false ? { noHostUploads: true } : {}), ...(a.readSecrets !== undefined ? { readSecrets: a.readSecrets } : {}), ...(a.readCookies !== undefined ? { readCookies: a.readCookies } : {}), ...(a.readHeaders !== undefined ? { readHeaders: a.readHeaders } : {}), ...(a.keepDownloads !== undefined ? { keepDownloads: a.keepDownloads } : {}), ...(a.eval !== undefined ? { evalCode: a.eval } : {}) }))
      .command("port [name]", "Print a listener's port (for a proxy command)", y => y.positional("name", { type: "string" }),
        a => handlers.listenerPort(a.name))
      .command("rotate-key <name>", "Give a listener a new key (old URLs stop working)", y => y.positional("name", { type: "string", demandOption: true }),
        a => handlers.rotateKey(a.name))
      .command("remove <name>", "Remove a listener", y => y.positional("name", { type: "string", demandOption: true }),
        a => handlers.removeListener(a.name))
      .demandCommand(1).strict())
    .command(["session [action] [name]", "sessions [action] [name]"], "This link's browser sessions on the host: ls (default) | close <name> (also an --isolate=<name> session) | prune (close idle ones, with their tabs) | leftovers (tabs of sessions that are gone)", y => y
      .positional("action", { type: "string", choices: ["ls", "list", "close", "prune", "leftovers"], default: "ls" })
      .positional("name", { type: "string", describe: "With close: the session (as `rech session ls` shows it). With leftovers --close: only these tabs (123,456)" })
      .option("idle", { type: "string", requiresArg: true, describe: "With prune: close sessions unused for this long (default 1h; 90s, 15m, 2d, 0 = every session)" })
      .option("dry-run", { type: "boolean", describe: "With prune: only list the sessions it would close" })
      .option("close", { type: "boolean", describe: "With leftovers: close the tabs it lists" })
      .option("profile", { type: "string", requiresArg: true, describe: "With leftovers: the Chrome profile to look in (default: this link's)" })
      .option("json", { type: "boolean", describe: "With leftovers: print JSON" }),
      a => {
        const problem = sessionOptionProblem(a.action!, a);
        if (problem) throw new Error(problem);
        return a.action === "prune" ? handlers.session("prune", a.name, { idle: a.idle, dryRun: a.dryRun })
        : a.action === "leftovers" ? handlers.session("leftovers", a.name === undefined ? undefined : String(a.name), { close: a.close, profile: a.profile, json: a.json }) : handlers.session(a.action === "list" ? "ls" : a.action!, a.name);
      })
    .command("signal [action]", "Run a WebRTC signal server for your own shares (see docs/signal-selfhost.md)", y => y
      .positional("action", { type: "string", choices: ["serve"], default: "serve" })
      .option("host", { type: "string", requiresArg: true, describe: "Address to bind (default 127.0.0.1; put HTTPS in front)" })
      .option("port", { ...portOption, describe: "Port (default 8787)" })
      .option("min-version", { type: "string", requiresArg: true, describe: "Refuse rechrome older than this, and rechrome that doesn't say (default RECH_SIGNAL_MIN_VERSION; unset: everyone, as before)" }),
      a => handlers.signalServe({ host: a.host, port: a.port, minVersion: a.minVersion }))
    .command("bridge", false, {}, () => handlers.bridge())
    .command("client-daemon", false, {}, () => handlers.clientDaemon())
    // Daemon and extras
    .command("tray [action]", "Menu-bar icon for the daemon (starts after setup)", y => y
      .positional("action", { type: "string", choices: ["show", "start", "hide", "stop", "quit"] }),
      a => handlers.tray(a.action))
    .command("provision-profile <name>", "(experimental) Clean Chrome-for-Testing profile, fully automated; not your real Chrome", y => y
      .positional("name", { type: "string", demandOption: true })
      .option("experimental", { type: "boolean", default: false })
      .option("headed", { type: "boolean", default: false }),
      a => handlers.provisionProfile(a.name, { headed: a.headed, experimental: a.experimental }))
    .command("uninstall", "Stop and remove the daemon", {}, () => handlers.uninstall())
    .command("serve [action]", "Run in the foreground, or install/start with the process manager", y => y
      .positional("action", { type: "string", choices: ["daemon"] }),
      a => a.action ? handlers.serve(a.action as "daemon") : handlers.serve())
    .command("upgrade", "Update rechrome with the package manager that installed it", y => y
      .option("check", { type: "boolean", default: false, describe: "Only say whether a newer version is out" })
      .option("to", { type: "string", requiresArg: true, describe: "Version or dist-tag to install (default: latest)" }),
      a => handlers.upgrade({ check: a.check, to: a.to }))
    .demandCommand(1)
    .strict()
    .help()
    .alias("help", "h")
    .version(false)
    // A parse error (missing argument, unknown option…) shows that command's help above the
    // error, so the fix is visible. Errors thrown by a command's own handler pass through.
    .fail((message, error, y) => {
      if (error) throw error;
      // Straight to stderr: Bun's console.error would paint the whole help red.
      y.showHelp((help: string) => process.stderr.write(`${help}\n\n`));
      throw new Error(`rech: ${/^Not enough non-option arguments/.test(message) ? "missing a required argument; see the usage line above" : message}`);
    });
}

export async function runRechromeCli(args = process.argv.slice(2)) {
  const cmd = args[0]?.toLowerCase();

  const browserArgs = afterBrowserOptions(args);
  const usage = browserArgs[0] === "wake" && browserArgs.some(a => a === "--help" || a === "-h") ? WAKE_USAGE : pasteHelp(args);
  if (usage) {
    console.log(usage);
    envWatcher?.close();
    return;
  }

  const handlers: RechHandlers = {
    serve: async (action) => {
      if (action === "daemon") {
        const management = (await readListeners())?.listeners.find(l => l.profiles === "*");
        const url = management ? listenerUrl(management) : process.env[ENV_KEY];
        if (!url || shareLinkParts(url) || !(await isLocalDaemon(url)))
          throw new Error("rech serve daemon requires a local daemon URL. Run rech setup to configure this machine; a connected remote share cannot be used to start a local daemon.");
        await daemonInstall(url, { saveClientUrl: false });
        if (process.platform === "darwin") await startTray({ quiet: true }).catch(() => {});
        console.log("Local daemon installed/started. Check rech status; on macOS, grant the Bun executable Full Disk Access if Chrome access is blocked.");
        return;
      }
      // The updater that installed this version may predate launcher migration.
      if (IS_WINDOWS && process.env.RECH_SERVE_MANAGED === "1") migrateWindowsLaunchers({ wait: false });
      const { serve } = await import("./serve.ts"); await serve();
    }, // foreground serve intentionally keeps its watcher alive
    status,
    ui: openUi,
    admin: async (action, name, opts) => {
      if (action === "link") return adminLinkCommand(opts);
      if (action === "ls") return adminList();
      if (!name) throw new Error(`Which one? rech admin ${action} <name>   (see rech admin ls)`);
      return adminEdit(action as "revoke" | "rm", name);
    },
    listListeners, addListener, addWebrtcListener, removeListener, printProfileUri,
    listProfiles: async () => {
      const raw = process.env[ENV_KEY];
      const url = raw ? await transportUrl(raw) : raw;
      return url && !(await isLocalDaemon(url)) ? listRemoteProfiles(url) : listProfiles();
    },
    urlList, shareProfiles, removeProfile, connect, listenerPort, allowListener, denyListener, rotateKey, setListener,
    setup: async (opts) => {
      await setup(opts); // setup closes envWatcher itself before printing Done
      // Auto-start the tray (best-effort, silent on headless / missing binary).
      await startTray({ quiet: true }).catch(() => {});
      if (!process.exitCode) sayApps();
    },
    tray: trayCommand,
    provisionProfile: async (name, { headed, experimental }) => {
      // Experimental: a managed profile runs on Chrome for Testing, not the user's real Google Chrome
      // (branded Chrome 149+ rejects --load-extension). It's a clean browser with no logins/cookies,
      // so it's gated behind --experimental rather than offered as the default setup path.
      if (!experimental) throw new Error([
        `provision-profile is experimental and creates a Chrome-for-Testing profile (not your`,
        `real Chrome): branded Google Chrome 149+ rejects --load-extension, so a managed profile`,
        `can't reuse your logged-in Chrome. For your real Chrome use:  rech setup --profile <email|name|folder>`,
        `To proceed anyway, re-run with --experimental.`,
      ].join("\n"));
      await provisionProfile(name, { headed });
    },
    uninstall: daemonUninstall,
    shareNew, shareList, shareDevices, shareEdit, computerInvite, computer: computerCommand,
    session: sessionCommand,
    signalServe: async opts => { await signalServe(opts); await new Promise(() => {}); },
    bridge: async () => { await bridgeCommand(); await new Promise(() => {}); },
    clientDaemon: async () => { await clientDaemonCommand(); await new Promise(() => {}); },
    upgrade: async ({ check, to }) => {
      const root = packageRoot(import.meta.url, "rechrome");
      const args = [...(check ? ["--check"] : []), ...(to === undefined ? [] : ["--to", to])];
      process.exitCode = await upgrade({ pkg: "rechrome", tool: "rechrome", current: (root && versionAt(root)) ?? rechromeVersion(), root, args });
    },
  };

  if (cmd && RECH_COMMANDS.has(cmd)) {
    try {
      await rechCli([cmd, ...args.slice(1)], handlers).parseAsync();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      // Failed startup may already have timers/native transports. Do not leave
      // a half-started daemon alive after reporting a bind/configuration error.
      if (cmd === "serve") process.exit(1);
      process.exitCode = 1;
    } finally {
      if (!["serve", "signal", "bridge"].includes(cmd) || (cmd === "serve" && args[1] === "daemon")) envWatcher?.close();
    }
  } else if (cmd === "--version") {
    console.log(rechromeVersion()); // playwright-cli's own: rech pw --version
    envWatcher?.close();
  } else if (cmd === "help" || cmd === "--help" || cmd === "-h" || args.length === 0) {
    try { await rechCli(["--help"], handlers).parseAsync(); }
    finally { envWatcher?.close(); }
  } else {
    const rawUrl = process.env[ENV_KEY];
    if (!rawUrl) {
      console.error(notConnectedMessage());
      process.exit(1);
    }
    // A WebRTC share link goes through a local bridge; from here on it is plain HTTP.
    const url = await transportUrl(rawUrl, { preserveListener: isAudioInvocation(args) }).catch(error => {
      console.error(`[rech] ${error instanceof Error ? error.message : error}`);
      process.exit(1);
    });
    // --profile: target a registered Chrome profile globally (see extractGlobalProfileArg for
    // the leading-flags-only rule that protects the forwarded CLI's own --profile).
    let profileSelector: string | undefined, on: string | undefined;
    let overrideEnv: Record<string, string> | undefined;
    // Everything after rech's `pw` (or `--`) goes to playwright-cli untouched; only the flags before it are rech's.
    const separator = rechSeparatorIndex(args);
    const forwarded = separator === -1 ? [] : args.slice(separator + 1);
    if (separator !== -1) args = args.slice(0, separator);
    try {
      const extracted = extractGlobalProfileArg(args), placed = extractOnArg(extracted.args);
      profileSelector = extracted.selector ?? (process.env.RECHROME_PROFILE?.trim() || undefined);
      ({ args, on } = placed);
      const word = args.find(a => !a.startsWith("-")) ?? "";
      if (on && separator === -1 && RECH_COMMANDS.has(word)) throw new Error(`--on belongs only in front of browser commands (open, click…), and "${word}" is one of rech's own. Without it: rech ${word}`);
      const isLocal = (on || process.env.RECH_ON?.trim()) && await isLocalDaemon(url);
      if (on && !isLocal && !meansHere(on.toLowerCase())) throw new Error("--on works only with this computer's own daemon, and RECHROME_URL leads to another computer: every command goes there.");
      if (isLocal || rechromeUrlSource === "environment" && hasComputers() && await isLocalDaemon(url)) chosen = chosenComputer(on);
      isUnsaid = !chosen && rechromeUrlSource !== "environment" && hasComputers();
      // An older daemon would open it here without a word.
      if (chosen && chosen.from !== "address" && !meansHere(chosen.computer.toLowerCase())) await askOwnDaemon("computers?quick");
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      envWatcher?.close();
      process.exit(1);
    }
    if (profileSelector !== undefined && !(await isLocalDaemon(url))) {
      // A remote host resolves the name among the profiles its link shares; this machine's
      // registry is irrelevant (and usually empty on a client).
      overrideEnv = { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: profileSelector.trim() };
    } else if (profileSelector !== undefined) {
      try {
        const registry = await readTokenRegistry();
        const cache = await readChromeProfileCache();
        const resolved = await resolveGlobalProfile(registry, cache, profileSelector, { userDataDir: await findChromeUserDataDir() });
        // Use the registry key (email, or the managed profile name) as the profile identity:
        // the daemon already resolves email/name → profile dir for the default URL-param path,
        // so this keeps `--profile <email>` on the SAME session as the default path and only
        // opens a separate session when the profile really differs.
        overrideEnv = {
          PLAYWRIGHT_MCP_PROFILE_DIRECTORY: resolved.email,
          PLAYWRIGHT_MCP_EXTENSION_ID: resolved.entry.extensionId,
        };
        if (resolved.entry.userDataDir) overrideEnv.PLAYWRIGHT_MCP_USER_DATA_DIR = resolved.entry.userDataDir;
        if (resolved.entry.loadExtension) overrideEnv.PLAYWRIGHT_MCP_LOAD_EXTENSION = resolved.entry.loadExtension;
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        envWatcher?.close();
        process.exit(1);
      }
    }
    // --isolate: ephemeral session isolation, sugar for -s=iso-<random>. For fragile single-shot
    // flows (OAuth/login) that must not share tabs with the worktree's default session. The `iso-`
    // marker lets the daemon reap these throwaway sessions on an idle TTL (see serve.ts), so an
    // OAuth drive can't leak an orphaned browser context.
    // --isolate=<name>: a named isolated session (-s=iso_<name>), kept across commands until
    // `rech session close <name>`, for multi-step flows (email, password, TOTP).
    try { args = applyIsolateArg(args); }
    catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      envWatcher?.close();
      process.exit(1);
    }
    args = [...forwarded, ...args];
    await run(url, args, overrideEnv, { verbatim: separator !== -1 });
    envWatcher?.close();
  }
}

if (import.meta.main) await runRechromeCli();
