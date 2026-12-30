import { commandFirst, commandWordFirst, editorWire, isPlainClose, isPlainDetach, onlyPrints, operandIndex, parseEditor, pasteIntoPage, pointerWire, sessionArgs as splitSessionArgs, takeForeground, unreadableSession, withoutOpenOptions } from "./editor-input.ts";
import { listsTabs, receiveUpload, readRequestJson, reapInputFiles, uploadsUnderWay } from "./scoped-upload.ts";
import { createAudioHandler } from "./audio-bridge-server.ts";
import { readListeners, listenerAddress, listenerUrl, authorizeProfileCommand, canReadProfileFile, canonicalProfileKeys, profileOutputPrefix, normalizePrefix, resolveAllowedProfile, shareRtcListeners, rtcListeners, isLoopback, type Listener } from "./listeners.ts";
import { readAdmin, updateAdmin, emptyAdmin, adminHttpProblem, adminCredentialForBearer, authorizeAdmin, redeemGrant, adminRtcCredentials, grantProblem, originAllowed, corsHeaders, normalizeAdminPrefix, type AdminConfig, type AdminCredential, type AdminHttp } from "./admin.ts";
import { EVAL_GUARD, errorOf, guardEval, guardPage, onlyOnWebsite, takeTurn, type PageGuard } from "./computer-share.ts";
import { WEBRTC, authorizeCredential, credentialForBearer, inviteState, readShares, redeemInvite, shareProblem, shareSessions, updateShares, webrtcCredentials, type Credential, type ShareConfig } from "./shares.ts";
import { bearerOf, safeEqual } from "./secret.ts";
import { WebrtcHost } from "./webrtc.ts";
import { LoadMeter, tellLoad, type Load } from "./computer-load.ts";
import { Computers, RETRY_CLOSE_MS, Ways, deviceKey, hasComputers, isTailnet, namedSession, readOn, sessionIdOf, type Here, type Route, type SessionState } from "./computers.ts";
import { appendAudit, auditArgs, maskAddresses, pageUrlOf, transportOf, lastAuditTime, whyOf, SECRET_COMMANDS, type NewAuditEntry } from "./audit.ts";
import { file } from "bun";
import { createConnection } from "node:net";
import { isRechromeApp, launchdJob, windowsSessionWarning } from "./daemon-manager.ts";
import { createHash, randomBytes, X509Certificate } from "crypto";
import { mkdirSync, mkdtempSync, lstatSync, statSync, chmodSync, unlinkSync, rmSync, accessSync, readdirSync, realpathSync, existsSync, readFileSync, renameSync, constants as fsConstants } from "fs";
import { dirname, basename, join, resolve, relative, isAbsolute, sep } from "path";
import { createRequire } from "node:module";
import { tmpdir, hostname } from "os";
import {
  log,
  parseUrl,
  getOrCreateUrl,
  authCheck,
  RECH_DIR,
  LEGACY_RECH_DIR,
  migrateLegacyDataDir,
  HOME,
  PASSTHROUGH_ENV_KEYS,
  playwrightCliArgv,
  readTokenRegistry,
  readChromeProfileCache,
  checkTailscaleServe,
  chromeDataAccessHint,
  inspectWindowsSession,
  interactiveServeHint,
  writeTokenRegistry,
  detectListenChoices,
  chooseListenAddress,
  freeListenerPort,
  addRtcListenerTo,
  listenerLink,
  rechromeVersion,
  openExtensionPage,
  findChromeUserDataDir,
  BUNDLED_EXTENSION_DIST_DIR,
  EXTENSION_DIST_DIR,
  syncExtensionDist,
  noteRestart,
  restartNote,
  endRestart,
  supervisorRestart,
  normalizeCommandArgs,
  lookAtComputer,
  takeComputer,
  makeComputerInvite,
} from "./rechrome.ts";
import { handleManageApi, canManage, type ManageCtx } from "./manage-api.ts";
import { sessionSocketCandidates, daemonSessionSockets, daemonSessionNames, ownFilesOf, takeDownloaded, keptInSession, type DownloadedFile, socketRequest, UnansweredError, SecretMasker, runCodeOnSession, parseReadCookieWire, readCookieOnSession, parseReadStorageWire, readStorageOnSession, parseReadSecretWire, readSecretOnSession, parseReadHeadersWire, readHeadersOnSession, readHeadersEvidence, parseFillSecretWire, fillSecretOnSession, passwordValuesOnSession, hasSnapshot, maskPasswordLines, showsPage, withholdSnapshots } from "./fill-secret.ts";
import { parseNetworkWire, networkOnSession } from "./network.ts";
import { parseRecordArgs, buildCaptureChunkCode, resolveFfmpeg, resolveFormat, recordSink, Recording, freeName, withFormatExt, RECORD_CHUNK_MS, RECORD_MAX_SECONDS, type CaptureChunk, type RecordingSummary } from "./record.ts";
import { installedCopy, level as updateLevel, packageRoot, versionAt, watch as watchUpdates } from "./updates.mjs";
import { PROTOCOL, compareVersions, peerVersionOf, versionFields, versionOrder } from "./peer-version.ts";
import { ExtensionLinks, linkPort } from "./extension-link.ts";
import { ExtensionUpdate, type ExtensionProfile, type OpenSession } from "./extension-update.ts";
import { onlyBlankTabs, closeSessionTabs, describeCloseTabs, envDurationMs, extensionSessionParam, focusSession, holdSession, idleSessions, isRechSession, keepLastTab, keepSessionTabs, leftoverTabs, parseFocusArgs, releaseSession, sessionDisplayName, sessionOfSocket, tabPolicy, tabsLeft, watchSession, ISO_SESSION_TTL_DEFAULT_MS, SESSION_TTL_DEFAULT_MS, TABS_LEFT_EXIT, TAB_GRACE_DEFAULT_MS, type CloseTabsReport, type SessionEnd, type SessionWatch } from "./session-tabs.ts";

const TAILSCALE_BIN = process.env.TAILSCALE_BIN || "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const CERT_RENEW_THRESHOLD_DAYS = 7;

/** `rech connect` as a command of its own: it ends its process when it is done. The link goes over stdin, never argv. */
async function connectByCommand(link: string, folder?: string): Promise<{ ok: boolean; text: string }> {
  // The daemon's own address would count as one exported in a shell, which wins over what is saved.
  const { RECHROME_URL: _own, RECH_CONNECT_URL: _link, ...env } = process.env;
  const proc = Bun.spawn([process.execPath, Bun.main, "connect", folder ? "--project" : "--global", "-"], {
    cwd: folder ?? HOME, env, stdin: new Blob([link]), stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 90_000,
  });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { ok: code === 0, text: `${out}${err}`.trim() || (code === 0 ? "Connected." : "rech connect didn't finish.") };
}

// The name of a session's tab group in Chrome while no other session of its project is open. That is the name somebody gave the
// session (`--isolate=login`, `-s=login`), else the project it works for:
//   "host/owner/repo#main@main"     -> "repo"            (a checkout in tree/main says nothing)
//   "host/owner/repo#dir@feature"   -> "repo:feature"
//   "host/owner/repo/tree/branch"   -> "repo:branch"     (older clients)
//   "host:/path/to/dir"             -> "dir"             (no git)
export const MAX_GROUP_LABEL_LEN = 24; // the extension cuts at the same length (connectedTabGroup.ts in the fork)
const PLAIN_BRANCHES = new Set(["main", "master"]);
// <remote>#<folder>@<branch>, as deriveIdentity() makes it. Only a remote has a "/", and the others may have a "#".
const GIT_LABEL = /^(?:([^@#]*\/[^@#]*)#)?([^@:/]*)(?:@(.+))?$/;
const lastOf = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? "";
export function groupLabel(client: string, session = ""): string {
  const cut = (label: string) => label.length > MAX_GROUP_LABEL_LEN ? `${label.slice(0, MAX_GROUP_LABEL_LEN - 1)}…` : label;
  const name = session.replace(/^iso_/, "");
  if (name && !isIsoSession(session)) return cut(name);
  const of = (project: string, branch?: string) => cut(branch && !PLAIN_BRANCHES.has(branch) ? `${project}:${branch}` : project);
  const url = client.match(/^https?:\/\/[^/]+\/[^/]+\/([^/]+?)(?:\/tree\/(.+))?$/);
  if (url) return of(url[1]!, url[2]);
  const git = client.match(GIT_LABEL);
  if (git && (git[1] || git[3])) return of(lastOf(git[1] ?? "") || git[2]!, git[3]);
  return cut(lastOf(client.replace(/^[^:/]+:(?=.)/, "")) || client);
}

/**
 * The project whose sessions share a tab group: the repository, so that its worktrees are together, or the folder without
 * one. `scope`: whose sessions they are, if not this computer's own. The key keeps them apart from everybody else's, whatever
 * the client says its project is. A share's guest has one project, named after the share.
 */
export function projectOf(o: { label: string; key: string; scope?: string; share?: string; socketRoot: string }): { key: string; name: string } {
  const remote = (o.label.match(/^https?:\/\/(.+?)(?:\/tree\/.+)?$/) ?? o.label.match(GIT_LABEL))?.[1];
  // A remote like "../origin" is another repository in each folder. So is the folder's name alone: never use that as the key.
  const base = o.share !== undefined ? "" : remote && !remote.startsWith(".") ? remote : o.key;
  const name = o.share ?? (lastOf(base) || o.label);
  return { key: createHash("sha256").update([o.socketRoot, "project", o.scope ?? "", base].join("\0")).digest("hex").slice(0, 20), name: name.slice(0, 64) };
}

// Idle sessions are reaped on a TTL (#183): a client that stops sending commands (it finished or
// crashed) never closes its session, and every session holds tabs in the user's Chrome. Bare
// --isolate sessions (`rech --isolate ...` -> `-s=iso-<rand>`) are throwaway and go after 15 idle
// minutes. Every other session is kept until closed unless the daemon opts in (RECH_SESSION_TTL).
// A TTL (not close-on-exit-per-command) is required because flows are multi-step (open -> click
// -> consent). Reaping closes the session's own tabs (session-tabs.ts), then runs the CLI's
// `close` for that session only — it never touches the user's other tabs or sessions, or quits Chrome.
const ISO_SESSION_TTL_MS = envDurationMs(process.env.RECH_ISOLATE_TTL_MS, ISO_SESSION_TTL_DEFAULT_MS);
const SESSION_TTL_MS = envDurationMs(process.env.RECH_SESSION_TTL ?? process.env.RECH_SESSION_TTL_MS, SESSION_TTL_DEFAULT_MS);
const REAP_INTERVAL_MS = envDurationMs(process.env.RECH_REAP_INTERVAL_MS, 60_000) || 60_000;
// Last command per live session (namespaced), for the reaper. Not capped like sessionOwners:
// an entry goes when its session ends.
const sessionActivity = new Map<string, number>();
const BLANK_TAB_MS = Number(process.env.RECH_BLANK_TAB_MS) || 60_000; // how long one waits for its first page, when nobody uses it
// /run commands in flight per session: never reaped mid-command.
const sessionBusy = new Map<string, number>();
// The Chrome each session drives (its user-data dir, "" for the default Chrome), so closing one
// session's last tab can tell whether another session holds a window of that same Chrome open.
const sessionBrowser = new Map<string, string>();
const TAB_POLICY = tabPolicy();
// How long the extension leaves the tabs of a lost session open for it to come back (0: for good).
const TAB_GRACE_MS = envDurationMs(process.env.RECH_TAB_GRACE, TAB_GRACE_DEFAULT_MS);

export function isIsoSession(namespacedSession: string): boolean {
  return /(?:^|-)iso-[0-9a-f]+$/.test(namespacedSession);
}

/** The idle TTL of a session (0: never reaped). */
export function sessionTtlMs(namespacedSession: string, ttl = { iso: ISO_SESSION_TTL_MS, other: SESSION_TTL_MS }): number {
  return isIsoSession(namespacedSession) ? ttl.iso : ttl.other;
}

// --- Relay health / self-heal ---------------------------------------------------------
// The daemon spawns a short-lived CLI child per command, but all commands share a long-lived
// per-session cliDaemon and a single extension↔relay path. Under sustained multi-session load
// the relay can wedge: navigations (`open`) hang to the 60s cap while cheap calls still return,
// and — critically — the wedge PERSISTS (every later command reuses the same broken cliDaemon),
// so historically only a manual `oxmgr restart rechrome` cleared it. We heal automatically on
// two layers, driven by real command timeouts (no synthetic probe → Chrome is never touched):
//   - per-session: after SESSION_CLOSE_TIMEOUTS consecutive timeouts on ONE session, run the
//     CLI `close` for it so the next command respawns a clean cliDaemon.
//   - global: after WATCHDOG_TIMEOUTS consecutive timeouts across ALL sessions with no success
//     in between (= the shared relay is dead), exit(1); oxmgr's `--restart always` respawns us
//     clean and the extension WS reconnects. Each timeout burns 60s of wall time, and commands
//     that ran side by side count once (TimeoutStreak), so this takes minutes of nothing else.
const SESSION_CLOSE_TIMEOUTS = Number(process.env.RECH_SESSION_CLOSE_TIMEOUTS) || 2;
const WATCHDOG_TIMEOUTS = Number(process.env.RECH_WATCHDOG_TIMEOUTS) || 3;
/**
 * Counts timeouts that came one after the other. Commands that ran side by side met the same slow moment, so together they
 * count once: five pages opened at once on a busy computer once made the daemon restart, which broke off everybody's commands.
 */
export class TimeoutStreak {
  count = 0;
  private countedAt = 0;
  add(startedAt: number, now = Date.now()): number {
    if (startedAt >= this.countedAt) { this.count++; this.countedAt = now; }
    return this.count;
  }
}
let timeouts = new TimeoutStreak();                       // global; reset on any non-timeout /run
const sessionTimeouts = new Map<string, TimeoutStreak>(); // per session
// Most-recently-used non-iso sessions, so the deep health probe can target something real
// instead of spawning a fresh session (which could open a browser window).
const recentSessions = new Map<string, number>();
// Values typed by `fill-secret`, masked in every output, log line and served text file for a
// while afterwards: snapshots echo input values (passwords included). See fill-secret.ts.
const secretMasker = new SecretMasker();
/** Where a secret was typed or read: the page can still show it, and only this daemon knows to mask it. */
const secretSessions = new Set<string>();
/** So long an installed update waits for a session to open, when none could keep the secrets for the next daemon. */
const KEEPER_WAIT_MS = 12 * 60 * 60_000;
/** A text file from another computer is held in memory, to look for secrets in it. */
const ELSEWHERE_TEXT_BYTES = 100 * 1024 * 1024;
const TEXT_OUTPUT = /\.(?:ya?ml|json|md|txt|log)$/i;
// /run commands in flight, with the (real) output dir each writes to once known. A snapshot file
// exists on disk before its command has checked it for password values, so a text download waits
// for the commands in flight that may have written it.
const runsInFlight = new Map<Promise<void>, string | undefined>();
// Files that a finished command checked, and that only its session writes: they don't wait for the
// others. Real path → the file as it was then (stampOf); one that has changed since waits again.
const checkedFiles = new Map<string, string>();
const stampOf = (path: string) => { try { const s = statSync(path, { bigint: true }); return `${s.ino} ${s.size} ${s.mtimeNs}`; } catch { return ""; } };
// Only the CLI's own artifacts are ever scrubbed or deleted, never a file a page merely names.
const CLI_TEXT_ARTIFACT = /(^|\/)\.playwright-cli(-multi-tab)?\/[^/]+\.(?:ya?ml|json|md|txt|log)$/;
// Artifacts that could not be checked AND could not be deleted: never served.
const deniedFiles = new Set<string>();
// Browser downloads go to the client: a download waits here (real path → the file then (stampOf), and its cleanup timer)
// until the client fetches it, then the host copy is deleted. A listener with keepDownloads: true
// keeps them on the host instead (opt-in).
const pendingDownloads = new Map<string, { stamp: string; timer: ReturnType<typeof setTimeout> }>();
const DOWNLOAD_PICKUP_MS = Number(process.env.RECH_DOWNLOAD_PICKUP_MS) || 10 * 60_000;
/** Once it was fetched. Not at once: a client whose connection broke off before the end asks again. */
const DOWNLOAD_FETCHED_MS = Number(process.env.RECH_DOWNLOAD_FETCHED_MS) || 30_000;
// Fetched, and there only for that second request: its name is free, and no answer hands it over again. Real path → the
// file then (stampOf), as the next download may have the same name.
const fetchedDownloads = new Map<string, string>();
const wasFetched = (path: string): boolean => { try { const real = realpathSync(path); return fetchedDownloads.get(real) === stampOf(real); } catch { return false; } };
const deleteDownloadIn = (real: string, ms: number): void => {
  clearTimeout(pendingDownloads.get(real)?.timer);
  const stamp = stampOf(real);
  pendingDownloads.set(real, { stamp, timer: setTimeout(() => {
    pendingDownloads.delete(real);
    fetchedDownloads.delete(real);
    // A newer download of that name waits for the command that hands it over.
    if (stampOf(real) === stamp) try { unlinkSync(real); } catch { /* already gone */ }
  }, ms) });
};
/** At the end of this process: the next one doesn't know them, and would hand them over as new ones or take another name. */
const deleteFetched = (): void => {
  for (const [real, stamp] of fetchedDownloads) if (stampOf(real) === stamp) try { unlinkSync(real); } catch { /* already gone */ }
};
// Per-request idle limit for POSTs (Bun's default is 10 s): past the client's 70 s plus the longest timed recording.
export const RUN_IDLE_SECONDS = 70 + RECORD_MAX_SECONDS + 20;
// rech record start/stop: the recording in progress (or finished by --max-seconds and not yet
// collected) per namespaced session. serve owns the capture loop; see record.ts.
type RecordingEntry = { rec: Recording; dir: string; outputPrefix: string; listener: string; keep: boolean; done?: RecordingSummary; expire?: ReturnType<typeof setTimeout> };
const recordings = new Map<string, RecordingEntry>();
const audioHandler = createAudioHandler();

/** Rename a finished recording to its final name and hand it to the client like a download. */
function deliverRecording(entry: RecordingEntry, s: RecordingSummary, filename: string | undefined): { stdout: string; files: string[] } {
  // Nothing captured is the real story (no tab, session gone); ffmpeg's "no stream" only follows from it.
  if (!s.frames || !existsSync(s.out)) {
    try { unlinkSync(s.out); } catch {}
    const why = s.error?.split("\n")[0];
    throw new Error(`record: nothing was captured${why ? ` (${why})` : ""}${why?.includes("rech open") ? "" : "; is a tab open? run \`rech open <url>\` first"}`);
  }
  if (s.encodeError) { try { unlinkSync(s.out); } catch {} throw new Error(s.encodeError); }
  // Never over a file that is still wanted: `--filename clip.mp4` twice keeps both (clip.mp4, clip-2.mp4) on a host that
  // keeps them, or until the client has fetched the first.
  // The name says what the file is: no ffmpeg on the host means mjpeg, whatever --filename asked for.
  const wanted = filename ? withFormatExt(filename, s.format) : undefined;
  const out = wanted ? join(entry.dir, freeName(wanted, n => existsSync(join(entry.dir, n)) && !wasFetched(join(entry.dir, n)))) : s.out.replace(/\/\.(recording-[^/]+)\.part$/, "/$1");
  if (out !== s.out) renameSync(s.out, out);
  log(`record: ${JSON.stringify({ listener: entry.listener, name: relative(entry.dir, out), frames: s.frames, captured: s.captured, fps: s.fps, format: s.format, size: statSync(out).size, kept: entry.keep, ...(s.error ? { ended: s.error.split("\n")[0] } : {}) })}`);
  if (!entry.keep) {
    deleteDownloadIn(realpathSync(out), DOWNLOAD_PICKUP_MS);
  }
  const note = (filename && wanted !== filename ? ` — saved as ${s.format}, not ${filename}${s.format === "mjpeg" ? " (no ffmpeg on the host)" : ""}` : "")
    + (s.error ? ` — capture ended early: ${s.error.split("\n")[0]}` : "");
  return { stdout: `record: saved ${relative(entry.dir, out)} (${s.format}, ${s.seconds.toFixed(1)} s at ${s.fps} fps, ${s.captured} screenshots)${note}\n`, files: [(entry.outputPrefix + relative(entry.dir, out)).replaceAll("\\", "/")] };
}
// playwright-cli's line for a finished download (tools/backend/response.ts).
const DOWNLOADED_LINE = /^- Downloaded file (.+?) to "(.+)"$/gm;
// Where the CLI saves downloads: its output dir under the session's cwd (context.ts outputDir).
const CLI_OUTPUT_DIRS = new Set([".playwright-cli", ".playwright-mcp"]);

/**
 * The downloads the CLI itself reported: `- Downloaded file …` lines inside its own `### Events`
 * section only, with paths in its output dir. The rest of the output carries page-controlled text
 * (snapshots, console messages, eval results), and a page that prints a look-alike line must not
 * be able to make the host forward and delete a file of its choosing.
 */
export function reportedDownloads(output: string): { name: string; rel: string }[] {
  const out: { name: string; rel: string }[] = [];
  for (const m of output.matchAll(/^### Events\n([\s\S]*?)(?=^### |(?![\s\S]))/gm)) {
    for (const [, name, rel] of m[1]!.matchAll(DOWNLOADED_LINE)) {
      const first = rel!.replaceAll("\\", "/").split("/")[0]!;
      if (CLI_OUTPUT_DIRS.has(first)) out.push({ name: name!, rel: rel! });
    }
  }
  return out;
}
function noteSession(sess: string, now: number): void {
  recentSessions.set(sess, now);
  if (recentSessions.size > 64) {
    let oldestKey: string | undefined, oldestAt = Infinity;
    for (const [k, t] of recentSessions) if (t < oldestAt) { oldestAt = t; oldestKey = k; }
    if (oldestKey) recentSessions.delete(oldestKey);
  }
}

/**
 * Did this returned command actually prove the relay is answering?
 *
 * The watchdog above clears its streaks whenever a command returns instead of timing out,
 * on the reasoning that a reply — even a failing one — means the relay is alive. That holds
 * for errors produced BY the browser, but not for ones the CLI raises locally before it ever
 * opens a connection. `Browser '<id>' is not open` is the important case: it is emitted the
 * instant a session is missing, which is precisely the state the per-session heal CREATES by
 * closing a wedged session. So the sequence was:
 *
 *   timeout, timeout      → per-session heal closes the session
 *   "browser is not open" → returned fast, counted as success, globalStreak reset to 0
 *   timeout, timeout      → heal again … forever
 *
 * WATCHDOG_TIMEOUTS (3) could therefore never be reached on a genuinely dead relay, and the
 * daemon-level restart that exists to fix exactly that never fired — leaving `oxmgr restart
 * rechrome` by hand as the only cure (observed 2026-08-05: three manual restarts in one
 * session, each buying only a handful of commands).
 *
 * Returning false here does NOT count against the relay; it just refuses to forgive the
 * timeouts already recorded.
 */
export function provesRelayAlive(o: { stdout: string; stderr: string }): boolean {
  const out = `${o.stdout ?? ""}\n${o.stderr ?? ""}`;
  // Both spellings the CLI uses for "no such session" (cli-client/output.ts).
  if (/Browser '[^']*' is not open/i.test(out)) return false;
  if (/is not open, please run open first/i.test(out)) return false;
  return true;
}

/** A command's whole output as one JSON object, or undefined. */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}

/**
 * The relay checks Chrome's data folder for the installed extension before connecting. Under
 * macOS TCC that read fails and it reports "Playwright Extension not found" although the
 * extension is installed — name the real cause instead of sending the user to reinstall.
 */
export function explainExtensionNotFound(output: string, accessProblem: string | undefined): string | undefined {
  if (!accessProblem || !/Playwright Extension not found in/i.test(output)) return undefined;
  return `[rech] the extension is probably installed; this daemon ${accessProblem}\n`;
}

export function inferSilentExtensionFailure(options: {
  status: number;
  stdout: string;
  stderr: string;
  isOpenCommand: boolean;
  hasExtensionCredentials: boolean;
  elapsedMs: number;
  handshakeTimeoutMs: number;
}): string {
  const { status, stdout, stderr, isOpenCommand, hasExtensionCredentials, elapsedMs, handshakeTimeoutMs } = options;
  if (stderr || status === 0 || stdout.trim() || !isOpenCommand || !hasExtensionCredentials)
    return stderr;
  if (elapsedMs < Math.max(1_000, handshakeTimeoutMs - 1_000))
    return stderr;
  return `Extension connection timeout after ${handshakeTimeoutMs}ms. Automatic recovery retry failed; reload the Playwright MCP Bridge extension at chrome://extensions and retry.\n`;
}

// The CLI starts Chrome, and Chrome gets the environment from here. On Windows it looks in ProgramFiles for whether it is installed for
// the whole computer. Without it, Chrome takes itself for another one, can't use the key of the profile's cookies (App-Bound
// Encryption) and deletes them all: every start of Chrome by rech signed the user out everywhere. On Linux, Chrome finds the keyring with
// its key by the desktop's variables. USERNAME stays out: the names of the sessions' sockets come from it.
const DESKTOP_ENV: Partial<Record<NodeJS.Platform, string[]>> = {
  win32: ["SystemRoot", "windir", "SystemDrive", "LOCALAPPDATA", "APPDATA", "ProgramData", "ALLUSERSPROFILE", "PUBLIC", "ProgramFiles", "ProgramFiles(x86)",
    "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "COMPUTERNAME", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP", "ComSpec",
    "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "USERDOMAIN"],
  linux: ["DBUS_SESSION_BUS_ADDRESS", "XDG_CURRENT_DESKTOP", "XDG_SESSION_DESKTOP", "XDG_SESSION_TYPE", "DESKTOP_SESSION", "KDE_FULL_SESSION", "KDE_SESSION_VERSION",
    "GNOME_DESKTOP_SESSION_ID", "GNOME_KEYRING_CONTROL", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_CONFIG_HOME", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS"],
};

// Every CLI child must agree on its socket namespace, including probes and reapers.
export function playwrightCliEnv(
  overrides: Record<string, string | undefined> = {},
  runtime = { env: process.env, platform: process.platform, uid: process.getuid?.() },
): Record<string, string | undefined> {
  const source = runtime.env;
  const env: Record<string, string | undefined> = {
    PATH: source.PATH,
    HOME: source.HOME || HOME,
    USERPROFILE: source.USERPROFILE,
    TMPDIR: source.TMPDIR,
    DISPLAY: source.DISPLAY,
    XDG_RUNTIME_DIR: source.XDG_RUNTIME_DIR,
    DEBUG: source.DEBUG,
    PWDEBUG: source.PWDEBUG,
    ...Object.fromEntries((DESKTOP_ENV[runtime.platform] ?? []).filter(name => source[name] !== undefined).map(name => [name, source[name]])),
    ...overrides,
    PLAYWRIGHT_SOCKETS_DIR: source.PLAYWRIGHT_SOCKETS_DIR,
  };
  // The daemon's own supervisor may have left it out.
  if (runtime.platform === "win32") env.ProgramFiles ??= source.ProgramW6432 || `${source.SystemDrive || "C:"}\\Program Files`;
  if (runtime.platform === "darwin") {
    if (runtime.uid === undefined) throw new Error("Cannot determine socket directory owner");
    const dir = source.PLAYWRIGHT_SOCKETS_DIR || `/tmp/pw-${runtime.uid}`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== runtime.uid)
      throw new Error(`Refusing unsafe Playwright socket directory: ${dir}`);
    chmodSync(dir, 0o700);
    env.PLAYWRIGHT_SOCKETS_DIR = dir;
  }
  // The name of it since Playwright 1.67. Without it, that would also put them into XDG_RUNTIME_DIR, where nobody here looks.
  env.PWTEST_SOCKETS_DIR = runtime.platform === "win32" ? env.PLAYWRIGHT_SOCKETS_DIR : dirname(tmpSocketRoot(env));
  return env;
}

export function tmpSocketRoot(env = playwrightCliEnv()): string {
  // Match the shipped coreBundle makeSocketPath('cli', session). CLI children do
  // not inherit USER/USERNAME, so the vendor's fallback username is "default".
  const userHash = createHash("sha1").update(env.USERNAME || env.USER || "default").digest("hex").slice(0, 8);
  return join(env.PLAYWRIGHT_SOCKETS_DIR || join(env.TMPDIR || tmpdir(), `pw-${userHash}`), "cli");
}

/**
 * Rech's sessions that have a cliDaemon: `<workspace hash>-<session>.sock` files in the sockets
 * folder, or on Windows (named pipes, which aren't files there) the CLI's session files. Only
 * names rech makes: both folders are shared with any other playwright-cli use on the machine.
 */
export function liveRechSessions(root = tmpSocketRoot(), opts: { platform?: string; env?: Record<string, string | undefined> } = {}): Set<string> {
  const names: string[] = [];
  let hashed: Set<string> | undefined; // a name that is too long for the address of a socket
  try {
    for (const f of readdirSync(root)) {
      const s = sessionOfSocket(f);
      if (s) names.push(s);
      if (/^[0-9a-f]{16}\.sock$/.test(f)) (hashed ??= new Set()).add(join(root, f));
    }
  } catch {}
  if (hashed) names.push(...daemonSessionNames(opts.env).filter(name => daemonSessionSockets(name, opts.env).some(path => hashed.has(path))));
  if ((opts.platform ?? process.platform) === "win32") names.push(...daemonSessionNames(opts.env));
  return new Set(names.filter(isRechSession));
}

/** Whether the session's cliDaemon answers a connection (within a second). */
function sessionAnswers(session: string): Promise<boolean> {
  const paths = [...new Set([...sessionSocketCandidates(tmpSocketRoot(), session), ...daemonSessionSockets(session)])];
  return paths.reduce<Promise<boolean>>(async (found, path) => (await found) || new Promise<boolean>(resolve => {
    const socket = createConnection({ path });
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1000, () => finish(false));
  }), Promise.resolve(false));
}

type CommandResult = { status: number; stdout: string; stderr: string; timedOut?: boolean; downloaded?: DownloadedFile[] };
const commandTimedOut = (timeoutMs: number): CommandResult => ({ status: 1, stdout: "", stderr: `Command timed out after ${Math.round(timeoutMs / 100) / 10}s\n`, timedOut: true });
/** The time for a command that starts `usedMs` after its request came in: the client gives up after 70 s and then blames the connection. */
export const commandTime = (usedMs: number): number => Math.min(60_000, Math.max(15_000, 66_000 - usedMs));

/** Starts the CLI for one command: PLAYWRIGHT_CLI, which daemonInstall bakes into the daemon's environment, or the one found here. */
async function runCli(args: string[], cwd: string, timeoutMs: number, env: Record<string, string | undefined> = {}): Promise<CommandResult> {
  const [bin, ...binArgs] = playwrightCliArgv();
  const proc = Bun.spawn([bin!, ...binArgs, ...args], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    windowsHide: true, // hide the CLI child's console; the user's Chrome (a GUI grandchild) stays visible
    env: playwrightCliEnv(env),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>(done => { timer = setTimeout(() => { proc.kill(); done(undefined); }, timeoutMs); });
  try {
    const out = await Promise.race([Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]), late]);
    return out ? { status: out[0], stdout: out[1], stderr: out[2] } : commandTimedOut(timeoutMs);
  } finally { clearTimeout(timer); }
}

type SessionRequest = { session?: string; args: Record<string, unknown>; raw: boolean; json: boolean };

/** The CLI's own reading of a command line that goes to an open session (`sessionRequest` in its program.ts). */
type ReadCommand = (argv: string[]) => SessionRequest | undefined;
let readCommand: ReadCommand | undefined;
export function loadReadCommand(entry = playwrightCliArgv().at(-1)!): ReadCommand | undefined {
  if (basename(entry) !== "playwright-cli.js") return; // somebody's own PLAYWRIGHT_CLI
  try {
    const { sessionRequest } = createRequire(entry)("playwright-core/lib/tools/cli-client/program");
    sessionRequest([]); // reads its list of commands now: an update of the files must not mix two versions
    return sessionRequest;
  } catch (error) { log(`every command starts the CLI: ${error instanceof Error ? error.message.split("\n")[0] : error}`); }
}

/**
 * Sends a command to its session's process, as the CLI would. Starting the CLI for it takes 0.1 s on a quiet computer,
 * but seconds on a busy one. Undefined when nothing was sent and the CLI has to run: for its own commands (open, close,
 * …), for a session that isn't open, and for a mistake, which it explains.
 */
export async function runOnSession(args: string[], session: string, cwd: string, timeoutMs: number, opts: { handsOver?: boolean; aside?: boolean; wake?: boolean; read?: ReadCommand } = {}): Promise<CommandResult | undefined> {
  const { handsOver, aside, read = readCommand } = opts;
  let request: SessionRequest | undefined;
  try { request = read?.(args); } catch { return; }
  if (request?.session !== session) return;
  // Beside the arguments, as rech's own scripts have it: a session that an older version opened refuses the option there.
  const { wait, ...rest } = request.args, isBeside = wait === "none" && ["eval", "run-code"].includes(String((rest._ as unknown[])[0]));
  const params = { args: isBeside ? rest : request.args, ...(isBeside ? { wait } : {}), handsOver, aside, ...(opts.wake ? { wake: true } : {}), cwd: realpathSync(cwd), raw: request.raw, json: request.json };
  for (const path of new Set([...sessionSocketCandidates(tmpSocketRoot(), session), ...daemonSessionSockets(session)])) {
    try {
      const { error, result } = await socketRequest(path, "run", params, timeoutMs);
      return error === undefined ? { status: result?.isError ? 1 : 0, stdout: `${result?.text}\n`, stderr: "", downloaded: result?.downloaded } : { status: 1, stdout: "", stderr: `${error}\n` };
    } catch (error) {
      if (!(error instanceof UnansweredError)) continue; // nobody listens there any more
      return error.timedOut ? commandTimedOut(timeoutMs) : { status: 1, stdout: "", stderr: "Session closed\n" };
    }
  }
}

/** The CLI's `close` for one session, awaited (with a cap) so the reaper goes one at a time. */
async function cliClose(session: string, cwd: string): Promise<void> {
  const [bin, ...binArgs] = playwrightCliArgv();
  try {
    const proc = Bun.spawn([bin, ...binArgs, "close", `-s=${session}`], {
      cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      windowsHide: true, // hide the CLI child's console; the user's Chrome (a GUI grandchild) stays visible
      env: playwrightCliEnv(),
    });
    await Promise.race([proc.exited, Bun.sleep(20_000).then(() => proc.kill())]);
  } catch (e) {
    log(`close failed for ${session}: ${e}`);
  }
}

async function renewCertIfNeeded(certPath: string, keyPath: string): Promise<boolean> {
  const certContent = await file(certPath).text().catch(() => null);
  if (!certContent) return false;
  try {
    const cert = new X509Certificate(certContent);
    const daysLeft = (new Date(cert.validTo).getTime() - Date.now()) / 86_400_000;
    if (daysLeft > CERT_RENEW_THRESHOLD_DAYS) return false;
    const domain = cert.subjectAltName?.match(/DNS:([^\s,]+)/)?.[1];
    if (!domain) { log("TLS cert renewal: could not determine domain"); return false; }
    log(`TLS cert expires in ${Math.floor(daysLeft)} days, renewing ${domain}...`);
    const proc = Bun.spawn([TAILSCALE_BIN, "cert", "--cert-file", certPath, "--key-file", keyPath, domain], {
      stdout: "pipe", stderr: "pipe", windowsHide: true,
    });
    const [status, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (status !== 0) { log(`TLS cert renewal failed: ${stderr.trim()}`); return false; }
    log(`TLS cert renewed for ${domain}`);
    return true;
  } catch (e) {
    log(`TLS cert check error: ${e}`);
    return false;
  }
}

export function isUnderDir(base: string, candidate: string): boolean {
  // Use path.relative rather than string-prefix: resolve() yields backslash paths on
  // Windows, so a "absBase + '/'" prefix check never matched there (every file was
  // rejected). A candidate is under base iff the relative path neither escapes (..) nor
  // is absolute (different drive).
  const rel = relative(resolve(base), resolve(base, candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export { splitCommand } from "./rechrome.ts";

/** Why this daemon cannot read Chrome's data folder; reported by /ping so `rech status` shows it. */
let chromeAccessProblem: string | undefined;
/** Log (once) why Chrome's data folder is unreadable — under launchd/oxmgr on macOS this is TCC. */
export function warnChromeDataAccess(path: string, error: unknown): void {
  if (chromeAccessProblem) return;
  const message = error instanceof Error ? error.message : String(error);
  chromeAccessProblem = `cannot read ${path} (${message}). ${chromeDataAccessHint(error) ?? "Profile names and emails cannot be resolved here."}`;
  log(chromeAccessProblem);
}

/** A profile name or email could not be mapped to its Chrome folder because Local State is unreadable. */
export class ProfileResolutionError extends Error {
  constructor(readonly profile: string, statePath: string, cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const hint = chromeDataAccessHint(cause);
    super(`[rech] cannot find the Chrome folder for profile "${profile}": ${statePath} is unreadable (${message}). Refusing, so Chrome does not create a new empty profile named "${profile}".\n`
      + `  Register it once (records its folder in ~/.rechrome): rech setup --profile ${JSON.stringify(profile)}\n`
      + `  Or select the folder directly, e.g. rech --profile "Profile 1" …\n`
      + (hint ? `  ${hint}\n` : ""));
    this.name = "ProfileResolutionError";
  }
}

export async function resolveProfileDirectory(
  nameOrEmail: string,
  registry?: Record<string, { profileDir?: string }>,
  statePaths: string[] = [
    join(HOME || "~", "Library/Application Support/Google/Chrome/Local State"),
    join(HOME || "~", ".config/google-chrome/Local State"),
    join(HOME || "~", "AppData/Local/Google/Chrome/User Data/Local State"),
  ],
): Promise<string> {
  if (/^(Default|Profile \d+)$/i.test(nameOrEmail)) return nameOrEmail;
  // setup recorded each registered profile's folder in ~/.rechrome, which macOS privacy (TCC)
  // never guards, so a launchd/oxmgr daemon resolves it without touching Chrome's data folder.
  const entry = (registry ?? await readTokenRegistry().catch(() => ({})) as Record<string, { profileDir?: string }>)[nameOrEmail];
  if (entry?.profileDir) return entry.profileDir;
  let unreadable: { path: string; error: unknown } | undefined;
  for (const statePath of statePaths) {
    try {
      // Read without an exists() probe: under TCC the stat fails too, and exists() would report
      // "missing" and hide the denial.
      const data = JSON.parse(await file(statePath).text());
      const cache: Record<string, any> = data?.profile?.info_cache ?? {};
      for (const [dir, info] of Object.entries(cache)) {
        if ([info.name, info.user_name, info.gaia_name].includes(nameOrEmail))
          return dir;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      warnChromeDataAccess(statePath, error);
      unreadable ??= { path: statePath, error };
    }
  }
  // Passing an email or display name through would make Chrome create a NEW empty profile folder
  // literally named after it (--profile-directory=me@example.com) instead of opening the real one.
  if (unreadable) throw new ProfileResolutionError(nameOrEmail, unreadable.path, unreadable.error);
  return nameOrEmail;
}

// Free the listening port from stale daemon holders before retrying a failed bind.
// On Windows the listening socket (created inheritable by Bun.serve) is swept into the
// detached cliDaemon grandchild via bInheritHandles, so an orphaned cliDaemon from a
// previous `serve` keeps the port in LISTEN after the old serve dies — the fresh serve
// then crash-loops on EADDRINUSE. A clean restart releases the port, so a failed bind
// only happens when such a stale holder exists; killing orphaned daemon holders here is
// safe because a freshly-starting serve owns no live sessions of its own yet (the user's
// Chrome tabs persist regardless — the cliDaemon only drives them).
// Command lines freeStalePort may kill: a previous rech serve, or a cliDaemon started from
// THIS install's playwright (lib/ or vendor/ under this directory) — never another app's
// Playwright daemon, which runs from its own node_modules.
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const OWN_CLI_DAEMON = import.meta.dir.split(/[\\/]/).map(escapeRegex).join(String.raw`[\\/]`) + String.raw`[\\/].*cliDaemon\.js`;
const RECH_SERVE = String.raw`rech(rome)?(\.ts)?"?\s+serve`;
const STALE_HOLDER_PATTERN = `${OWN_CLI_DAEMON}|${RECH_SERVE}`;
// A leaked socket (or a wedged serve) accepts connections but never answers. Anything that
// responds at an address is a live server there — possibly a healthy rech serve — so it is
// never killed. Both schemes: the holder's TLS setting may differ from this serve's.
async function answersAt(address: string, port: number): Promise<boolean> {
  const host = address === "0.0.0.0" || address === "*" ? "127.0.0.1"
    : address === "::" ? "[::1]"
    : address.includes(":") ? `[${address}]` : address;
  const probe = (scheme: string) => fetch(`${scheme}://${host}:${port}/`, {
    signal: AbortSignal.timeout(1500), tls: { rejectUnauthorized: false },
  } as RequestInit).then(() => true, () => false);
  return (await Promise.all([probe("http"), probe("https")])).includes(true);
}

type PortHolder = { address: string; pid: number; alive: boolean; command: string };

// Listeners on `port` that conflict with binding `host`: the same address, or a wildcard of
// its family (a wildcard bind conflicts with every address of the family). Never this serve's
// own sockets, which may already hold other addresses on the same port from this startup.
function conflictingHolders(port: number, host: string): PortHolder[] {
  let holders: PortHolder[] = [];
  if (process.platform === "win32") {
    const ps = [
      "$ErrorActionPreference='SilentlyContinue';",
      `$r=@(Get-NetTCPConnection -LocalPort ${port} -State Listen | ForEach-Object {`,
      "  $p=Get-CimInstance Win32_Process -Filter \"ProcessId=$($_.OwningProcess)\";",
      "  [pscustomobject]@{ address=[string]$_.LocalAddress; pid=[int]$_.OwningProcess; alive=[bool]$p; command=[string]$p.CommandLine } });",
      "ConvertTo-Json -Compress -InputObject $r",
    ].join(" ");
    const out = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true }).stdout?.toString().trim();
    try { holders = out ? [JSON.parse(out)].flat() : []; } catch { holders = []; }
  } else {
    const out = Bun.spawnSync(["sh", "-c", `lsof -nP -iTCP:${port} -sTCP:LISTEN -Fpn 2>/dev/null`]).stdout?.toString() ?? "";
    let pid = 0;
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && pid) {
        const address = line.slice(1).replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1");
        const command = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)]).stdout?.toString().trim() ?? "";
        holders.push({ address, pid, alive: true, command });
      }
    }
  }
  const v6 = (a: string) => a.includes(":");
  const wildcard = (a: string) => a === "0.0.0.0" || a === "::" || a === "*";
  // A `::` listener is dual-stack on Windows and most Linux setups: it conflicts with IPv4 binds too.
  return holders.filter(h => h.pid !== process.pid && (
    wildcard(host) ? (h.address === "*" || h.address === "::" || host === "::" || !v6(h.address))
      : h.address === host || h.address === "*" || h.address === "::" || (h.address === "0.0.0.0" && !v6(host))));
}

// Free the conflicting address from stale rech holders before retrying a failed bind.
// Narrow-first: (1) kill each conflicting owner that is a live rech serve / this install's
// cliDaemon AND doesn't answer at its own address — never an unrelated app, never a healthy
// server; (2) only if the address is STILL held by owners that are all dead — the
// inherited-handle case, where the socket lives in a child while netstat attributes it to a
// now-dead owner — sweep orphaned cliDaemons (Windows). That sweep is the only recovery for
// the case (the live holder can't be mapped from the port), so it is a logged last resort.
async function freeStalePort(port: number, host: string): Promise<void> {
  try {
    const stale = new RegExp(STALE_HOLDER_PATTERN, process.platform === "win32" ? "i" : "");
    for (const h of conflictingHolders(port, host)) {
      if (!h.alive) continue;
      if (!stale.test(h.command)) { log(`freeStalePort: port ${port} is held by an unrelated process (${h.pid}); not killing it`); continue; }
      if (await answersAt(h.address, port)) { log(`freeStalePort: ${h.address}:${port} is served by a live process (${h.pid}); not killing it`); continue; }
      log(`freeStalePort: killing stale rech holder ${h.pid} of ${h.address}:${port}`);
      try { process.kill(h.pid, "SIGKILL"); } catch {}
    }
    await new Promise(r => setTimeout(r, 400));
    const remaining = conflictingHolders(port, host);
    if (process.platform === "win32" && remaining.length && remaining.every(h => !h.alive)) {
      const q = (text: string) => text.replaceAll("'", "''");
      const ps = [
        "$ErrorActionPreference='SilentlyContinue';",
        // A cliDaemon's parent (playwright-cli) exits right after spawning it, so a live one
        // can't be told from an orphan by ancestry. They are only provably orphaned when no
        // other rech serve is running: exclude this serve and its own wrappers (oxmgr, cmd).
        `$self=@(); $x=${process.pid}; while($x){ $self+=$x; $x=(Get-CimInstance Win32_Process -Filter \"ProcessId=$x\").ParentProcessId; if($self -contains $x){ break } };`,
        `$live=@(Get-CimInstance Win32_Process | Where-Object { $self -notcontains $_.ProcessId -and $_.ProcessId -ne $PID -and $_.CommandLine -match '${q(RECH_SERVE)}' });`,
        "if($live.Count){ Write-Output (\"freeStalePort: port still held, but another rech serve is running (\" + ($live.ProcessId -join ',') + \"); not sweeping cliDaemons\") }",
        "else {",
        // Exclude this PowerShell itself: its own command line contains the pattern.
        `  $d=Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match '${q(OWN_CLI_DAEMON)}' };`,
        "  Write-Output (\"freeStalePort: port still held; killing orphaned cliDaemon holders: \" + ($d.ProcessId -join ','));",
        "  $d | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }",
        "}",
      ].join(" ");
      const out = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true }).stdout?.toString().trim();
      if (out) log(out);
    }
  } catch {
    // best effort — the retry will surface a clear error if the port is still held
  }
  await new Promise(r => setTimeout(r, 800)); // let the OS release the socket before retry
}

// --- Foreground/orphan self-exit ---------------------------------------------------
// A foreground `rech serve` (run directly by an agent, NOT under oxmgr/pm2) has no
// process-manager safety net: when the agent that spawned it exits, the OS re-parents
// the orphan to init (ppid 1) and it lives forever — the resource leak behind
// PERFORMANCE-EVENT.md. The managed daemon (oxmgr `--restart always`) keeps the
// process as its own child, so its ppid is stable and non-1 and it is never flagged.
// Once a serve is orphaned AND has had no real /run for the idle timeout, it exits so
// the leak self-heals. /ping is deliberately NOT activity (the tray polls it every 2s
// and would otherwise keep an orphan alive forever).
const ORPHAN_POLL_INTERVAL_MS = 15_000;
const ORPHAN_IDLE_EXIT_MS = parseIdleTimeout(process.env.RECH_SERVE_IDLE_TIMEOUT_MS);

// `RECH_SERVE_IDLE_TIMEOUT_MS=0` must disable self-exit; `Number(v) || default` turned 0 back into 5 min.
export function parseIdleTimeout(raw: string | undefined, fallback = 5 * 60_000): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

// A supervisor owns this serve's lifetime, so it is never a leaked foreground serve:
// RECH_SERVE_MANAGED=1 (set by `rech setup`'s oxmgr/pm2 install), or a LaunchAgent.
export function isManagedServe(startPpid: number, env: Record<string, string | undefined> = process.env): boolean {
  return env.RECH_SERVE_MANAGED === "1" || !!launchdJob(startPpid, env);
}

/**
 * Takes up an installed update: when `installed` is newer than `running` and starts well in a trial, `restart` is called
 * as soon as nothing is `inTheWay`. Returns which version that will be, for those who ask meanwhile; none any more when it
 * failed or has waited for a day, as somebody has to look at it then.
 */
export function restartWhenQuiet(o: {
  running: string;
  installed: () => string | null;
  /** What speaks against a restart right now, when the new version has waited for this long. */
  inTheWay: (waitedMs: number) => string | undefined;
  /** Both return what is in the way; `restart` returns at all only when it didn't happen. */
  trial: (version: string) => Promise<string | undefined>;
  restart: (version: string) => Promise<string | undefined>;
  log: (line: string) => void;
  everyMs?: number;
  patienceMs?: number;
}): () => string | undefined {
  const every = o.everyMs ?? 10_000, patience = o.patienceMs ?? 24 * 60 * 60_000;
  let seen: string | undefined, good: string | undefined, late: string | undefined, said: string | undefined, isAtIt = false, since = 0;
  let failed: { version: string; again: number } | undefined;
  const newer = () => { const v = o.installed(); return v && compareVersions(v, o.running) === 1 ? v : undefined; };
  const problemWith = (step: Promise<string | undefined>) => step.catch(error => error instanceof Error ? error.message : String(error));
  const tick = async () => {
    const version = newer();
    // Not at first sight: the package manager may still be copying files.
    if (!version || version !== seen) { seen = version; good = undefined; return; }
    if (failed?.version === version && Date.now() < failed.again) return;
    let problem = good === version ? undefined : await problemWith(o.trial(version));
    if (!problem) {
      if (good !== version) since = Date.now();
      good = version;
      failed = undefined;
      const use = o.inTheWay(Date.now() - since);
      if (!use) problem = await problemWith(o.restart(version));
      else if (late !== version && Date.now() - since >= patience) {
        late = version;
        o.log(`rechrome ${version} was installed a day ago, but this daemon still runs ${o.running}: ${use}. It restarts when that is over, or restart it yourself`);
      }
    }
    if (!problem) return;
    good = undefined;
    failed = { version, again: Date.now() + 60 * every };
    const line = `rechrome ${version} is installed, but this daemon goes on running ${o.running}: ${problem}`;
    if (line !== said) o.log(said = line);
  };
  setInterval(() => {
    if (isAtIt) return;
    isAtIt = true;
    void tick().finally(() => { isAtIt = false; });
  }, every).unref?.();
  return () => { const v = newer(); return v === failed?.version || v === late ? undefined : v; };
}

/** Starts a daemon with `command` in an empty home folder and has it run a command. Returns what went wrong. */
export async function trialStart(command: string[], version: string, timeoutMs = 90_000): Promise<string | undefined> {
  // It must not find any of the user's profiles, shares and live sessions, nor take a port of theirs.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "rech-trial-"))), key = randomBytes(18).toString("base64url");
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = free.port;
  await free.stop(true);
  const kept = Object.entries(process.env).filter(([name]) => !/^(RECH|PLAYWRIGHT|PWMCP|XDG)/i.test(name));
  const own = ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TMPDIR", "TEMP", "TMP", "PLAYWRIGHT_SOCKETS_DIR"].map(name => [name, home]);
  const child = Bun.spawn(command, {
    // Not in there: a daemon reads the .env.local of the folder it starts in and of all above it, and in /tmp anybody can
    // put one, with a program for it to run.
    cwd: "/", stdin: "ignore", stdout: "ignore", stderr: Bun.file(join(home, "errors.log")), windowsHide: true,
    env: { ...Object.fromEntries([...kept, ...own]), RECHROME_URL: `http://127.0.0.1:${port}/#key=${key}`, RECHROME_UPDATES: "off", RECH_LINK_PORT: "off", RECH_SERVE_IDLE_TIMEOUT_MS: "60000" },
  });
  const brief = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 400) || "it says nothing";
  const ask = async (path: string, init: RequestInit = {}) => (await fetch(`http://127.0.0.1:${port}/${path}`, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, signal: AbortSignal.timeout(30_000) })).json() as Promise<any>;
  try {
    const until = Date.now() + timeoutMs;
    let up: any;
    while (!(up = await ask("ping").catch(() => undefined)) && child.exitCode === null && Date.now() < until) await Bun.sleep(200);
    if (!up) return `it doesn't start (${child.exitCode === null ? "no answer" : `exit code ${child.exitCode}`}): ${brief(await Bun.file(join(home, "errors.log")).text().catch(() => ""))}`;
    if (up.version !== version) return `it says it is ${up.version}`;
    const { status, stderr } = await ask("run", { method: "POST", body: JSON.stringify({ args: ["--version"], identity: { key: "/trial" }, env: {} }) });
    return status === 0 ? undefined : `its playwright-cli doesn't run: ${brief(String(stderr))}`;
  } catch (error) {
    return `its trial failed: ${error instanceof Error ? error.message : error}`;
  } finally {
    child.kill("SIGKILL"); // it may hang, and then hears nothing else
    await child.exited;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

// Pure decision predicate (testable). idleTimeoutMs <= 0 disables orphan self-exit.
export function shouldExitOrphanedServe(opts: {
  orphaned: boolean;
  idleMs: number;
  idleTimeoutMs: number;
  managed?: boolean;
}): boolean {
  return !opts.managed && opts.idleTimeoutMs > 0 && opts.orphaned && opts.idleMs >= opts.idleTimeoutMs;
}

export const LANDING_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/**
 * The page a shared connection URL shows in a browser: two install-and-connect lines to copy,
 * identical for every shell. It is static; the script reads the full URL (with its #key) from the address
 * bar, shows it with the key masked, and copies it whole.
 */
export function landingPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to a shared Chrome · rechrome</title>
<style>
:root { --bg:#fff; --fg:#1d1d1f; --muted:#6e6e73; --card:#f5f5f7; --line:#d2d2d7; --accent:#0a66c2; --warn:#b25000; }
@media (prefers-color-scheme: dark) { :root { --bg:#161617; --fg:#f5f5f7; --muted:#a1a1a6; --card:#232325; --line:#3a3a3c; --accent:#4c9bff; --warn:#ffb86b; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 40px 16px 56px; }
h1 { font-size: 1.6rem; margin: 0 0 8px; }
p { margin: 0 0 16px; color: var(--muted); }
.row { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin: 0 0 12px; }
.cmd { display: flex; gap: 10px; align-items: flex-start; }
code { flex: 1; font: 13px/1.5 ui-monospace, "SF Mono", Menlo, Consolas, monospace; word-break: break-all; white-space: pre-wrap; }
button { flex: none; font: inherit; font-size: .9rem; padding: 4px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); cursor: pointer; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.warn { color: var(--warn); font-weight: 600; }
.small { font-size: .85rem; }
#plist { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 16px; }
#plist button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); font-weight: 600; }
a { color: var(--accent); }
</style></head>
<body><main>
<h1>Connect to a shared Chrome</h1>
<p>Someone shared a Chrome profile with you through <a href="https://github.com/snomiao/rechrome">rechrome</a>.
On your computer, inside the project folder that should use it, run these two lines
(the same in macOS/Linux terminals, PowerShell and cmd):</p>
<p id="nokey" class="warn" hidden>This link is missing its key (the part after # — #key=… or #rech1_…). Ask for the full link from <code>rech share</code>.</p>
<div id="cmds"></div>
<div id="profiles" hidden><p>Profiles this link can use (pick one to make it the default in the command above):</p><div id="plist"></div></div>
<p class="small">Needs <a href="https://bun.sh">Bun</a>. Then try <code>rechrome open https://example.com</code>.
This link contains a secret key: anyone with it can use this browser profile, so share it privately.</p>
</main>
<script>
(() => {
  let url = location.href;
  const key = (location.hash.match(/[#&]key=([^&]*)/) || [])[1];
  const invite = /^#rech1_(?:(?:invite|reusable|device)_)?[1-9A-HJ-NP-Za-km-z]{28}$/.test(location.hash);
  if (!/[#&?]key=/.test(location.hash) && !invite) document.getElementById("nokey").hidden = false;
  // One command for every shell: two lines (no && vs ; split), one double-quoted URL. Characters a
  // shell expands inside double quotes ($ \` " \\ !) are percent-encoded, which the URL reads the same;
  // %40 goes back to a readable @ (valid in a query, and one less % for cmd to try to expand).
  const quote = s => '"' + s.replace(/%40/g, "@").replace(/[$\`"\\\\!]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase()) + '"';
  const build = u => "bun i -g rechrome\\nrechrome connect " + quote(u);
  const mask = s => s.replace(/(key=)[^&"\\n]+/, "$1…").replace(/(#rech1_(?:(?:invite|reusable|device)_)?[1-9A-HJ-NP-Za-km-z]{4})[1-9A-HJ-NP-Za-km-z]+/, "$1…");
  const root = document.getElementById("cmds");
  const row = document.createElement("div"); row.className = "row";
  const line = document.createElement("div"); line.className = "cmd";
  const code = document.createElement("code");
  const entry = { text: "", update() { this.text = build(url); code.textContent = mask(this.text); } };
  entry.update();
  const button = document.createElement("button"); button.type = "button"; button.textContent = "Copy";
  button.setAttribute("aria-label", "Copy the commands");
  button.addEventListener("click", async () => {
    const text = entry.text;
    try { await navigator.clipboard.writeText(text); }
    catch {
      // Plain-HTTP pages (e.g. a LAN address) have no clipboard API: copy via a hidden textarea.
      const area = document.createElement("textarea"); area.value = text; document.body.append(area);
      area.select(); document.execCommand("copy"); area.remove();
    }
    button.textContent = "Copied"; setTimeout(() => { button.textContent = "Copy"; }, 1500);
  });
  line.append(code, button); row.append(line); root.append(row);
  // The key never leaves the browser except to this listener's own /ping, which lists what it
  // allows. Picking a profile only rewrites ?profile= in the command (the key works for all).
  if (!key || typeof fetch !== "function") return;
  const path = location.href.split("#")[0].split("?")[0], base = path.endsWith("/") ? path : path + "/";
  fetch(base + "ping", { headers: { Authorization: "Bearer " + decodeURIComponent(key) } })
    .then(r => r.ok ? r.json() : null)
    .then(body => {
      const profiles = body && Array.isArray(body.profiles) ? body.profiles : [];
      if (!profiles.length) return;
      const list = document.getElementById("plist"), buttons = [];
      const select = p => {
        const u = new URL(url); u.searchParams.set("profile", p); url = u.href;
        for (const b of buttons) b.setAttribute("aria-pressed", String(b.textContent === p));
        entry.update();
      };
      const current = new URL(url).searchParams.get("profile");
      for (const p of profiles) {
        const b = document.createElement("button"); b.type = "button"; b.textContent = p;
        b.setAttribute("aria-pressed", String(p === current));
        b.addEventListener("click", async () => select(p));
        buttons.push(b); list.append(b);
      }
      document.getElementById("profiles").hidden = false;
    })
    .catch(() => {});
})();
</script>
</body></html>
`;
}

export async function serve() {
  // The version this process runs, read once: after an update the package on disk is newer, but
  // this daemon goes on running what it started with until it is restarted.
  const ownVersion = rechromeVersion();
  let nextVersion: () => string | undefined = () => undefined; // the one it starts by itself, see the end
  const ownFields = () => { const restarts = nextVersion(); return { ...versionFields(ownVersion), ...(restarts ? { restarts } : {}) }; };
  readCommand = loadReadCommand();
  let windowsSessionError: string | undefined;
  let windowsSession = await inspectWindowsSession().catch(error => {
    windowsSessionError = error.message;
    console.error(`[rech] WARNING: ${windowsSessionError}`);
    return undefined;
  });
  const windowsSessionHint = windowsSession ? interactiveServeHint(windowsSession) : undefined;
  if (windowsSession) {
    const warning = windowsSessionWarning(windowsSession);
    if (warning) console.error(`[rech] ${warning}\n${windowsSessionHint}`);
    // Refresh after logon/disconnect, without making every status poll run PowerShell.
    setInterval(async () => {
      try { windowsSession = await inspectWindowsSession(); windowsSessionError = undefined; }
      catch (error) { windowsSessionError = (error as Error).message; }
    }, 30000).unref();
  }
  // The daemon owns logs/ and output/, so it migrates them before writing anything.
  const migrated = migrateLegacyDataDir();
  // Host configuration and the client's selected share are independent. In
  // particular, starting a host must not replace a saved WebRTC device link.
  const initialConfig = await readListeners();
  const primary = initialConfig?.listeners.find(l => l.profiles === "*") ?? initialConfig?.listeners[0];
  const url = primary ? listenerUrl(primary) : await getOrCreateUrl();
  const { key, port } = parseUrl(url);

  const workDir = join(RECH_DIR, "output");
  mkdirSync(workDir, { recursive: true });
  if (migrated.length) log(`Moved ${migrated.length} legacy entries from ${LEGACY_RECH_DIR} to ${RECH_DIR}`);

  // Foreground/orphan self-exit: a serve whose parent has been re-parented to init
  // (ppid 1) is a leaked foreground serve. Poll for that, track the last real /run,
  // and exit once orphaned + idle so an agent that died without shutting us down
  // doesn't leave a daemon behind.
  let orphaned = false;
  let idleSince = Date.now();
  const markActivity = () => { idleSince = Date.now(); };
  const startPpid = isRechromeApp(process.ppid) ? 1 : process.ppid; // the app only stands between launchd and this
  const managed = isManagedServe(startPpid);
  if (managed) log("serve is supervised (launchd, a process manager, or RECH_SERVE_MANAGED=1) — idle self-exit disabled");
  setInterval(() => {
    if (process.ppid === 1) orphaned = true;
    if (shouldExitOrphanedServe({ orphaned, managed, idleMs: Date.now() - idleSince, idleTimeoutMs: ORPHAN_IDLE_EXIT_MS })) {
      log(`orphaned foreground serve idle ${Math.round((Date.now() - idleSince) / 1000)}s — exiting (spawning agent is gone)`);
      process.exit(0);
    }
  }, ORPHAN_POLL_INTERVAL_MS);

  // Say at startup, not on the first failed open, when macOS privacy blocks Chrome's data folder.
  if (process.platform === "darwin") {
    const chromeDir = join(HOME, "Library/Application Support/Google/Chrome");
    try { readdirSync(chromeDir); } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") warnChromeDataAccess(chromeDir, error);
    }
  }

  const listenHost = process.env.RECH_HOST || "127.0.0.1";
  const canRead = (p?: string) => { try { accessSync(p!, fsConstants.R_OK); return true; } catch { return false; } };
  const certPath = canRead(process.env.RECH_TLS_CERT) ? process.env.RECH_TLS_CERT : undefined;
  const keyPath = canRead(process.env.RECH_TLS_KEY) ? process.env.RECH_TLS_KEY : undefined;
  if (certPath && keyPath) {
    const renewed = await renewCertIfNeeded(certPath, keyPath);
    if (renewed) { log("Restarting to load renewed TLS cert..."); process.exit(0); }
    // Check daily; the process manager (oxmgr --restart always, or pm2) restarts cleanly after exit(0)
    setInterval(async () => {
      if (await renewCertIfNeeded(certPath, keyPath)) { log("Restarting to load renewed TLS cert..."); process.exit(0); }
    }, 86_400_000);
  }
  const tls = certPath && keyPath ? { cert: Bun.file(certPath), key: Bun.file(keyPath) } : undefined;
  const legacy: Listener = { name: "legacy", host: listenHost, port, key, profiles: "*" };
  const policies = new Map<string, Listener>();
  const servers = new Map<string, ReturnType<typeof Bun.serve>>();
  // Shares (shares.json) are reloaded with the listeners below. sessionOwners remembers which
  // credential drove each session, for `rech session ls` and for closing a revoked share's sessions.
  let shares: ShareConfig = { version: 1, shares: [] };
  // Admin access (admin.ts, ~/.rechrome/admin.json): the hosted settings page's own tokens,
  // sockets and rooms. Reloaded with the shares below.
  let admin: AdminConfig = emptyAdmin();
  /** `link`: of the profile it is in (extension-link.ts). */
  type SessionOwner = { owner: string; label: string; profile?: string; name: string; lastUsed: number; version?: string; link?: string };
  const sessionOwners = new Map<string, SessionOwner>();
  type KnownSession = [session: string, known: { owner?: SessionOwner; lastUse?: number; browser?: string; hasSecrets?: boolean }];
  /** What this daemon tells the next one when it restarts itself. `secrets`: what `key` opens is in each of these sessions. */
  type RestartNote = { sessions: KnownSession[]; secrets?: { key: string; sessions: string[] } };
  const knownSessions = (): KnownSession[] => [...liveSessions()].map(s => [s, { owner: sessionOwners.get(s), lastUse: sessionActivity.get(s), browser: sessionBrowser.get(s), hasSecrets: secretSessions.has(s) }]);
  const inputRoot = join(RECH_DIR, "browser-inputs");
  let links: ExtensionLinks | undefined;
  let extensionUpdate: ExtensionUpdate | undefined;
  /** For `rech status`: each profile, with the version of its extension, "" when it only had its link before, or null. */
  const extensionLinks = async () => links && Object.fromEntries(Object.entries(await readTokenRegistry().catch(() => ({}))).map(([name, { token }]) => {
    const up = links!.status(token), next = extensionUpdate?.waitsFor(token);
    return [name, up ? [up.version, next ?? (up.manifest !== up.version && `press Reload for ${up.manifest}`)].filter(Boolean).join(", ") : next ?? (links!.known(token) ? "" : null)];
  }));
  const inputSessionLive = async (session: string) => {
    const paths = new Set([...sessionSocketCandidates(tmpSocketRoot(), session), ...daemonSessionSockets(session)]);
    for (const path of paths) {
      // A missing socket or refused connection confirms this endpoint is gone. On a timeout
      // or permission error keep the files; an editor may still be reading them.
      const live = await new Promise<boolean>(resolve => {
        const socket = createConnection({path});
        const finish = (keep: boolean) => { socket.destroy(); resolve(keep); };
        socket.once("connect", () => finish(true));
        socket.once("error", err => finish(!["ENOENT","ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "")));
        socket.setTimeout(1000, () => finish(true));
      });
      if (live) return true;
    }
    return false;
  };
  let sweepingInputs = false;
  setInterval(async () => {
    if (sweepingInputs) return;
    sweepingInputs = true;
    try { await reapInputFiles(inputRoot, inputSessionLive); }
    catch { log("Could not clean up disconnected sessions’ file selections"); }
    finally { sweepingInputs = false; }
  }, 10 * 60_000).unref();
  const deviceSeen = new Map<string, number>();
  // The audit trail (audit.ts, ~/.rechrome/audit.jsonl): what each client did, for the Audit tab.
  // Every string also goes through the masker of values filled or read this session.
  let auditFailure = "";
  const audit = (entry: NewAuditEntry) => appendAudit(entry, {
    // Values filled or read this session, and every listener key (a client may paste one into a command).
    mask: text => [...policies.values()].reduce((t, l) => l.key && l.key.length >= 16 ? t.replaceAll(l.key, "[redacted:listener-key]") : t, secretMasker.mask(text)),
    onError: error => { const m = String(error); if (m !== auditFailure) log(`audit: could not write the audit trail: ${m}`); auditFailure = m; },
  });
  // Unknown keys are recorded at most once per address every UNKNOWN_KEY_EVERY_MS, with how many
  // more came meanwhile, so a flood of junk requests can't rotate the real history out.
  const UNKNOWN_KEY_EVERY_MS = 10_000;
  const unknownKeys = new Map<string, { at: number; skipped: number }>();
  const auditUnknownKey = (entry: NewAuditEntry) => {
    const now = Date.now(), key = `${entry.listener}|${entry.addr ?? ""}`, seen = unknownKeys.get(key);
    if (seen && now - seen.at < UNKNOWN_KEY_EVERY_MS) { seen.skipped++; return; }
    unknownKeys.set(key, { at: now, skipped: 0 });
    if (unknownKeys.size > 1024) for (const [k, v] of unknownKeys) if (now - v.at >= UNKNOWN_KEY_EVERY_MS) unknownKeys.delete(k);
    audit({ ...entry, ...(seen?.skipped ? { detail: `${seen.skipped} more like it from here since the last entry` } : {}) });
  };
  // The rechrome a share device last ran, shown with the share's devices: written when it changes.
  const deviceVersions = new Map<string, string>();
  const noteDeviceVersion = (cred: Credential & { kind: "device" }, version: string) => {
    if ((deviceVersions.get(cred.device.id) ?? cred.device.version) === version) return;
    deviceVersions.set(cred.device.id, version);
    void updateShares(config => {
      const device = config.shares.find(s => s.id === cred.share.id)?.devices.find(d => d.id === cred.device.id);
      if (device) device.version = version;
    }).catch(error => log(`could not record a device's version: ${error}`));
  };
  const noteDeviceUse = (cred: Credential & { kind: "device" }) => {
    const now = Date.now();
    if (now - (deviceSeen.get(cred.device.id) ?? cred.device.lastSeen ?? 0) < 10 * 60_000) return;
    deviceSeen.set(cred.device.id, now);
    void updateShares(config => {
      const device = config.shares.find(s => s.id === cred.share.id)?.devices.find(d => d.id === cred.device.id);
      if (device) device.lastSeen = now;
    }).catch(error => log(`could not record device use: ${error}`));
  };

  const profileInfo = async (profiles: string[] | "*") => {
    const registry = await readTokenRegistry().catch(() => ({} as Awaited<ReturnType<typeof readTokenRegistry>>));
    const cache = await readChromeProfileCache().catch(() => null) ?? {};
    const keys = profiles === "*" ? Object.keys(registry) : profiles;
    return keys.map(k => ({ key: k, name: cache[registry[k]?.profileDir ?? ""]?.name ?? "", registered: !!registry[k] }));
  };
  // Sockets are named `<workspace hash>-<session>.sock`: the bare file name never matched a session.
  const liveSessions = () => liveRechSessions();

  // Ending a session (#183): close the tabs it drives in the user's Chrome first (session-tabs.ts),
  // then the CLI's `close`. Every way the daemon ends a session goes through here; a client's own
  // `rech close` closes the tabs the same way and then runs as a normal command (see /run).
  type Ended = { tabsLeft: number };
  const ending = new Map<string, Promise<Ended | false>>();
  /** Why the daemon is ending a session: its process only knows that it was told to close. */
  const endingWhy = new Map<string, string>();
  const deferredNoted = new Set<string>();
  const closeTabsOf = async (session: string, cwd: string, opts: { reap?: boolean; timeoutMs?: number } = {}): Promise<CloseTabsReport | undefined> => {
    if (TAB_POLICY === "off") {
      // A session from before the daemon was set to "off": its extension still means to close them.
      await keepSessionTabs({ socketRoot: tmpSocketRoot(), session, cwd }).catch(() => {});
      return undefined;
    }
    // Off macOS the last tab stays unless another live session, known to be on the same Chrome,
    // holds a window of it open (keepLastTab).
    let otherLive = false;
    if (TAB_POLICY === "auto" && process.platform !== "darwin" && sessionBrowser.has(session)) {
      for (const other of liveSessions()) {
        if (other === session || ending.has(other) || sessionBrowser.get(other) !== sessionBrowser.get(session)) continue;
        if (await sessionAnswers(other)) { otherLive = true; break; }
      }
    }
    const keepLast = keepLastTab({ policy: TAB_POLICY, platform: process.platform, otherLiveOnSameBrowser: otherLive });
    return await closeSessionTabs({ socketRoot: tmpSocketRoot(), session, cwd, keepLast, skipVisible: !!opts.reap, policy: TAB_POLICY, timeoutMs: opts.timeoutMs });
  };

  // Why sessions end (#184): each session's process is asked to say so, and it goes into the log.
  // The last end of a session is also told to whoever uses its name next.
  const watches = new Map<string, SessionWatch | "starting">();
  // Sessions whose process is being stopped right now. It normally says why it ends; one that hangs is killed and can't.
  const stopping = new Map<string, { detail: string; tabsLeft: boolean }>();
  const whileStopping = async <T>(session: string, by: { detail: string; tabsLeft: boolean }, stop: () => Promise<T>): Promise<T> => {
    stopping.set(session, by);
    // The news of its end may come a moment after the command that ended it.
    try { return await stop(); } finally { setTimeout(() => { if (stopping.get(session) === by) stopping.delete(session); }, 5_000); }
  };
  /** `closed`: `rech close` came after it was lost, so its next `open` starts without the old tabs. */
  type EndedSession = SessionEnd & { at: number; graceMs?: number; closed?: boolean };
  const endedSessions = new Map<string, EndedSession>();
  /** Somebody closed a session that was lost before: they don't want its old tabs back. */
  const forgetTabs = (session: string) => {
    const end = watches.has(session) ? undefined : endedSessions.get(session);
    if (end && wasLost(end) && end.graceMs !== undefined) endedSessions.set(session, { ...end, closed: true });
  };
  /**
   * When an `open` got no answer from the extension. The client then sends a `close` of its own and opens
   * again (`isBridgeTimeout` in rechrome.ts), which is not somebody closing the session.
   */
  const unansweredOpens = new Map<string, number>();
  /** How the last `open` in a profile went, by its extension's token: `ok`, or Chrome's extension didn't answer. */
  const lastOpens = new Map<string, { ok: boolean; at: number }>();
  /** Whether a session can probably open in this profile. After an `open` without an answer, time alone doesn't cure that. */
  const isReady = (token: string | undefined): boolean => {
    const last = token ? lastOpens.get(token) : undefined;
    if (!token) return false;
    return last && !last.ok ? (links?.status(token)?.since ?? 0) > last.at : !!last || !!links?.status(token) || !!links?.known(token);
  };
  const clock = (at: number) => new Date(at).toLocaleTimeString("en-GB");
  /** Its tabs may still be open: nobody closed them, and Chrome is still running. */
  const wasLost = (end: SessionEnd | undefined) => end?.cause === "extension-gone" || end?.cause === "process-gone";
  const whyTabsStay = TAB_GRACE_MS ? "the extension this session used is older than 0.2.4 and does not close them" : "RECH_TAB_GRACE is 0";
  const watchOver = async (session: string, inExtension = true): Promise<SessionWatch | undefined> => {
    const known = watches.get(session);
    if (known) return known === "starting" ? undefined : known;
    watches.set(session, "starting");
    if (!ending.has(session)) { endingWhy.delete(session); stopping.delete(session); } // from an earlier session of this name
    let watch: SessionWatch | undefined;
    try {
      watch = await watchSession({ socketRoot: tmpSocketRoot(), session }, end => {
        watches.delete(session);
        endedSessions.delete(session);
        secretSessions.delete(session);
        const why = endingWhy.get(session);
        const by = end.cause === "process-gone" ? stopping.get(session) : undefined;
        if (by) end = { cause: by.tabsLeft ? end.cause : "command", detail: by.detail };
        else if (why && end.cause === "command") end = { ...end, detail: `closed by rechrome: ${why}` };
        endedSessions.set(session, { ...end, at: Date.now(), graceMs: watch?.graceMs });
        if (endedSessions.size > 512) endedSessions.delete(endedSessions.keys().next().value!);
        const tabs = !wasLost(end) || !inExtension ? ""
          : TAB_POLICY === "off" ? (watch?.graceMs !== undefined ? "; it was opened before RECH_CLOSE_TABS=off, so the extension still closes tabs it opened since the restart" : "")
          : watch?.graceMs !== undefined ? `; the extension closes its tabs in ${Math.round(watch.graceMs / 1000)}s unless it comes back`
          : `; its tabs stay open (${whyTabsStay})`;
        log(`session ${session} ended: ${end.cause}: ${end.detail}${tabs}`);
      }, awayMs => log(`session ${session} goes on: its extension was gone for ${(awayMs / 1000).toFixed(1)}s, reloaded or restarted by Chrome`));
    } catch (error) { log(`could not watch session ${session}: ${error instanceof Error ? error.message : error}`); }
    if (watch) watches.set(session, watch); else watches.delete(session);
    if (!watch && !await sessionAnswers(session)) secretSessions.delete(session); // only its socket file is left
    return watch;
  };
  /**
   * End a session the daemon (or `rech session prune`) decided to end, and say how many of its tabs
   * stayed open. Resolves false when an idle reap is put off: a tab is on screen, or its last tab was
   * kept to keep Chrome open.
   * A /run for the session waits for this to finish first. `asked`: a person ended it.
   */
  const endSession = (session: string, why: string, opts: { reap?: boolean; timeoutMs?: number; asked?: boolean } = {}): Promise<Ended | false> => {
    // One end at a time per session. An explicit end that comes in during an idle reap waits for
    // it, and still closes the session when the reap put it off (a tab on screen).
    const previous = ending.get(session);
    const run = (async (): Promise<Ended | false> => {
      if (previous) { const ended = await previous.catch(() => false as const); if (ended || opts.reap) return ended; }
      endingWhy.set(session, why);
      if (opts.asked) forgetTabs(session);
      let tabs: CloseTabsReport | undefined, failed = 0;
      try { tabs = await closeTabsOf(session, workDir, opts); }
      catch (error) { failed = 1; log(`${why}: could not close the tabs of session ${session}, they may stay open: ${String(error instanceof Error ? error.message : error).split("\n")[0]}`); }
      if (opts.reap && tabs && (tabs.visible || tabs.blanked)) {
        if (!deferredNoted.has(session)) log(`${why}: keeping session ${session} for now (${describeCloseTabs(tabs)})`);
        deferredNoted.add(session);
        endingWhy.delete(session);
        return false;
      }
      endingWhy.set(session, why);
      await whileStopping(session, { detail: `closed by rechrome: ${why}`, tabsLeft: tabs ? !!tabsLeft(tabs) : !!failed }, () => cliClose(session, workDir));
      sessionActivity.delete(session);
      sessionBrowser.delete(session);
      deferredNoted.delete(session);
      log(`${why}: closed session ${session}${tabs?.total ? ` (${describeCloseTabs(tabs)})` : ""}`);
      return { tabsLeft: tabs ? tabsLeft(tabs) : failed };
    })();
    ending.set(session, run);
    return run.finally(() => { if (ending.get(session) === run) ending.delete(session); });
  };
  // Sessions a previous daemon left running: listed (`rech session ls`) and reaped like any other. One that restarted
  // itself said whose they are.
  {
    const now = Date.now(), before = restartNote() as RestartNote | undefined, known = new Map(before?.sessions ?? []);
    if (before?.secrets) {
      const { key, sessions } = before.secrets;
      // Each of them keeps everything.
      const isBack = await Promise.any(sessions.map(async session => secretMasker.unseal(key, (await keptInSession({ socketRoot: tmpSocketRoot(), session }))!))).then(() => true, () => false);
      if (!isBack) log("no session has given back the secrets that the previous daemon masked in answers: they are not masked any more");
    }
    const found = [...liveSessions()].filter(s => !sessionActivity.has(s));
    for (const s of found) {
      const { owner, lastUse, browser, hasSecrets } = known.get(s) ?? {};
      sessionActivity.set(s, lastUse ?? now);
      if (owner) sessionOwners.set(s, owner);
      if (browser !== undefined) sessionBrowser.set(s, browser);
      if (hasSecrets) secretSessions.add(s);
      void watchOver(s);
      // Opened before the daemon was set to "off": if it gets lost, its extension still means to close its tabs.
      if (TAB_POLICY === "off") void keepSessionTabs({ socketRoot: tmpSocketRoot(), session: s, cwd: workDir }).catch(() => {});
      if (!sessionOwners.has(s)) sessionOwners.set(s, { owner: "", label: "(before a restart)", name: sessionDisplayName(s), lastUsed: now });
    }
    if (found.length) log(`found ${found.length} browser session(s) from before this daemon started; idle ones are closed after ${ISO_SESSION_TTL_MS ? `${Math.round(ISO_SESSION_TTL_MS / 60_000)} min (--isolate)` : "never (--isolate)"} / ${SESSION_TTL_MS ? `${Math.round(SESSION_TTL_MS / 60_000)} min (others)` : "never (others)"}`);
  }
  let reaperRunning = false;
  setInterval(async () => {
    if (reaperRunning) return;
    reaperRunning = true;
    try {
      const now = Date.now();
      const busy = (s: string) => (sessionBusy.get(s) ?? 0) > 0 || recordings.has(s) || ending.has(s);
      // Forget sessions that ended on their own (no cliDaemon for 10 minutes).
      const live = liveSessions();
      for (const [s, last] of sessionActivity) if (!live.has(s) && now - last > 10 * 60_000 && !busy(s)) { sessionActivity.delete(s); sessionBrowser.delete(s); }
      for (const session of idleSessions(sessionActivity, now, s => sessionTtlMs(s), busy)) {
        if (busy(session)) continue; // a command came in while an earlier one was being reaped
        const idle = Math.round((now - (sessionActivity.get(session) ?? now)) / 1000);
        await endSession(session, `reaper (${isIsoSession(session) ? "--isolate session " : ""}idle ${idle < 120 ? `${idle}s` : `${Math.round(idle / 60)} min`})`, { reap: true });
      }
    } catch (error) {
      log(`reaper: ${error instanceof Error ? error.message : String(error)}`);
    } finally { reaperRunning = false; }
  }, REAP_INTERVAL_MS);

  /** What a session is doing, for another computer that asks (`/load`) and for this one. */
  const stateOf = async (session: string): Promise<SessionState> => {
    if (ending.has(session)) return "closing";
    if (liveSessions().has(session) && await inputSessionLive(session)) return "open";
    if ((sessionBusy.get(session) ?? 0) > 0) return "opening";
    const end = endedSessions.get(session);
    return end && wasLost(end) && !end.closed && Date.now() < end.at + (end.graceMs ?? 0) ? "waiting" : "none";
  };
  // How busy this computer is (computer-load.ts). RECH_TEST_LOAD: a file with other figures, for the tests.
  const meter = new LoadMeter({ log });
  const ownLoad = (): Load | undefined => {
    const file = process.env.RECH_TEST_LOAD;
    if (!file) return meter.load;
    try { return { ...JSON.parse(readFileSync(file, "utf8")), at: Date.now() }; } catch { return undefined; }
  };
  /** Measured only while rech chooses here, or while another computer of the owner's may ask. */
  const measureIfNeeded = () => {
    const isAsked = shares.shares.some(s => s.computer && s.devices.length > 0 && !shareProblem(s, Date.now()));
    const isNeeded = !!computers?.isOn || isAsked;
    if (isNeeded !== meter.isOn) log(isNeeded ? "measures how busy this computer is" : "no longer measures how busy this computer is");
    if (isNeeded) meter.start(); else meter.stop();
  };
  const accountOf = async (body: any): Promise<string> => {
    const registry = await readTokenRegistry(), keys = canonicalProfileKeys(registry), wanted = body.identity?.profile ?? body.env?.PLAYWRIGHT_MCP_PROFILE_DIRECTORY;
    if (!wanted && keys.length === 1) return keys[0]!;
    const names = Object.fromEntries(Object.entries(await readChromeProfileCache().catch(() => null) ?? {}).flatMap(([dir, info]) => info.name ? [[dir, info.name]] : []));
    try { return resolveAllowedProfile(wanted, keys, registry, names); }
    catch { throw new Error(`${wanted ? `"${wanted}" is not a registered profile` : "Which profile? Put --profile <name> in front"}. Registered here: ${keys.join(", ") || "none"}`); }
  };
  // The owner's other computers (computers.ts). Undefined without ~/.rechrome/computers.json: then nothing of it runs.
  let computers: Computers | undefined;
  const reloadComputers = () => {
    if (!computers && !hasComputers()) return;
    computers ??= new Computers({
      dir: RECH_DIR, me: versionFields(ownVersion), way: new Ways(log, versionFields(ownVersion)), now: Date.now, sleep: Bun.sleep, log, here: stateOf,
      account: accountOf,
      onlyHere: async body => {
        const entry = (await readTokenRegistry())[await accountOf(body)], token = body.env?.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
        if (entry?.userDataDir || entry?.loadExtension) return "its profile is a managed one";
        if (token && token !== entry?.token) return "it comes with another extension token than the registered one";
      },
      load: ownLoad, count: () => liveSessions().size,
      mask: text => maskPasswordLines(secretMasker.mask(text)),
      isSecret: value => { secretMasker.add(value, Infinity); },
    });
    if (!computers.reload()) { computers.close(); computers = undefined; return; }
    if (computers.isOn) measureIfNeeded();
    void computers.check();
  };
  reloadComputers(); // before the first command: it may be for a session on another one

  // What the management API (manage-api.ts) needs from this daemon. `management` is the listener
  // the request came in on; UI remote control runs through it like a local client would.
  const manageCtx = (management: Listener, caller: ManageCtx["caller"]): ManageCtx => ({
    caller,
    hostname: hostname().replace(/\.local$/, ""),
    reloadAdmin: () => reloadAdmin(),
    freeAdminPort: () => {
      const used = admin.transports.flatMap(t => t.kind === "http" ? [{ port: t.port }] : []);
      return freeListenerPort({ listeners: [...policies.values(), ...used] as Listener[] });
    },
    version: ownVersion,
    readRegistry: () => readTokenRegistry(),
    writeRegistry: registry => writeTokenRegistry(registry),
    readChromeProfiles: () => readChromeProfileCache(),
    listenChoices: () => detectListenChoices(),
    chooseListenAddress,
    freeListenerPort: config => freeListenerPort(config),
    addRtcListener: addRtcListenerTo,
    managedProfilesDir: join(RECH_DIR, "profiles"),
    sessions: () => {
      const live = liveSessions();
      return [...sessionOwners.entries()]
        .map(([id, o]) => ({ id, name: o.name, profile: o.profile, client: o.label, owner: o.owner, lastUsed: o.lastUsed, live: live.has(id), ...(o.version ? { version: o.version } : {}) }))
        .sort((a, b) => b.lastUsed - a.lastUsed);
    },
    closeSession: id => {
      if (!sessionOwners.has(id) && !liveSessions().has(id)) return false;
      sessionOwners.delete(id);
      void endSession(id, "from the web UI", { asked: true });
      return true;
    },
    run: async (profile, session, args) => {
      const entry = (await readTokenRegistry())[profile];
      if (!entry) throw new Error(`"${profile}" is not registered`);
      const env: Record<string, string> = {
        PLAYWRIGHT_MCP_PROFILE_DIRECTORY: entry.profileDir,
        PLAYWRIGHT_MCP_EXTENSION_ID: entry.extensionId,
        PLAYWRIGHT_MCP_EXTENSION_TOKEN: entry.token,
        ...(entry.userDataDir ? { PLAYWRIGHT_MCP_USER_DATA_DIR: entry.userDataDir } : {}),
        ...(entry.loadExtension ? { PLAYWRIGHT_MCP_LOAD_EXTENSION: entry.loadExtension } : {}),
      };
      const res = await handle(new Request("http://127.0.0.1/run", {
        method: "POST",
        headers: { authorization: `Bearer ${management.key}`, "content-type": "application/json" },
        body: JSON.stringify({ args: [...args, `-s=${session}`], identity: { key: "rech-ui", label: "settings", profile }, env, ...versionFields(ownVersion) }),
      }), management, () => "settings");
      return await res.json();
    },
    outputDir: workDir,
    chromeAccessProblem: () => chromeAccessProblem,
    reloadShares: () => reloadShares(),
    listenerLink,
    connect: (link, folder) => connectByCommand(link, folder),
    computers: {
      view: () => computers?.view ?? null,
      reload: reloadComputers,
      ask: async id => (await computers?.list(id))?.[0],
      closeAll: async id => await computers?.closeAll(id) ?? 0,
      closeSession: async (id, computer) => computers?.closeSession(id, computer),
      why: async (address, profile) => await computers?.why({
        session: "", name: "", args: normalizeCommandArgs(["open", address]), body: { identity: { profile }, balance: true }, label: "", labelThere: "", arrived: Date.now(), leaves: () => {},
      }) ?? ["Every new session opens on this computer: there are no others."],
      look: lookAtComputer,
      take: takeComputer,
      invite: makeComputerInvite,
    },
  });

  // Who is using this daemon now, for a restart at a moment when nobody is.
  const use = { requests: 0, local: 0, remote: 0 };
  let isEnding = false;
  const tracked = async (req: Request, transport: ReturnType<typeof transportOf>, answer: () => Promise<Response>): Promise<Response> => {
    const isAction = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    // Its answer would be lost with this process, and the caller would not know whether it was done.
    if (isEnding && isAction) return Response.json({ status: 1, stdout: "", stderr: "[rech] the daemon is restarting. Nothing was done: send the command again\n", files: [], restarting: true }, { status: 503 });
    use.requests++;
    let status = 0;
    try { const res = await answer(); status = res.status; return res; }
    finally {
      use.requests--;
      // Somebody without a valid key doesn't use it, and a page that is left open, or the tray, only looks.
      if (![401, 403, 404].includes(status) && (isAction || new URL(req.url).pathname.includes("/files/"))) use[transport === "loopback" ? "local" : "remote"] = Date.now();
    }
  };
  const canKeepSealed = (session: string): boolean => { const watch = watches.get(session); return typeof watch === "object" && watch.keepsSealed; };
  let hasSaidItWaits = false;
  /** What speaks against a restart right now, when the new version has waited for `waitedMs`. */
  const inTheWay = (waitedMs = Infinity): string | undefined => {
    const now = Date.now(), live = liveSessions();
    for (const s of secretSessions) if (live.has(s) && !watches.has(s)) void watchOver(s); // it was too busy to answer, or is gone
    if (use.requests > 0 || ending.size > 0 || webrtc.answering > 0 || [...servers.values()].some(server => server.pendingRequests > 0)) return "a command is running";
    if (links?.busy) return "a session is just opening over the extension";
    if (extensionUpdate?.isReloading) return "the extension is being updated";
    if (recordings.size > 0) return "a recording is running";
    if (audioHandler.isInUse(live)) return "its audio is in use";
    if (uploadsUnderWay()) return "an upload is under way";
    if (computers?.waitsForAnswer) return "an open on another computer has not been answered yet";
    // The next daemon would not know: files to delete or never to serve, secrets that a page can still show and that no
    // session can keep for it, and what an `open` or `close` has to do about a lost session before the extension closes
    // its tabs.
    if (pendingDownloads.size > 0) return "a download has not been fetched yet";
    if ([...deniedFiles].some(existsSync)) return "a file that must not be served could not be deleted";
    const isUnkept = secretMasker.active && ![...live].some(canKeepSealed);
    if (isUnkept && [...secretSessions].some(s => live.has(s))) return "a session in which a secret was typed, read or shown is still open, and too old to keep that for the next daemon";
    if ([...endedSessions.values()].some(end => wasLost(end) && now < end.at + (end.graceMs ?? 0))) return "the tabs of a lost session are about to be closed";
    // A program that sends one command after the other pauses between them. One on another computer gets an error during
    // the restart, where a local one waits.
    if (now - use.local <= 5_000) return "commands keep coming";
    if (now - use.remote <= 120_000) return "commands keep coming from other computers";
    // The sessions with the secrets have ended, but another page may show the same later.
    if (isUnkept && waitedMs < KEEPER_WAIT_MS) {
      if (!hasSaidItWaits) log("the installed update waits for a session to open, for up to 12 hours: only a session can keep the secrets that are masked in answers for the next daemon");
      hasSaidItWaits = true;
      return "no session is open that could keep the secrets for the next daemon";
    }
  };
  /** How else another computer reaches this one. The key goes there, so only over https or the tailnet. */
  const routesOf = async (share: ShareConfig["shares"][number]): Promise<Route[]> => {
    const config = await readListeners().catch(() => null);
    return share.via.flatMap((via): Route[] => {
      const rtc = shareRtcListeners({ via: [via], signal: share.signal }, config)[0], l = config?.listeners.find(x => x.name === via);
      if (rtc) return [{ webrtc: rtc.signal }];
      return l?.publicUrl?.startsWith("https:") ? [{ http: l.publicUrl }] : l && isTailnet(l.host) ? [{ http: `http://${listenerAddress(l)}${normalizePrefix(l.prefix)}` }] : [];
    });
  };
  /** A file of a session on another computer. Text comes through the masker of this one: what was typed here may stand in it. */
  const fileFromElsewhere = async (from: Computers, name: string, signal: AbortSignal): Promise<Response> => {
    let res: Response | undefined;
    try { res = await from.download(name, signal); }
    catch (error) { log(`could not get a file from another computer: ${error instanceof Error ? error.message : error}`); return new Response("The other computer doesn't answer", { status: 504 }); }
    if (!res) return new Response("Not found", { status: 404 });
    if (!res.ok || !res.body) { void res.body?.cancel(); return new Response("Not found", { status: res.status === 200 ? 404 : res.status }); }
    const reader = res.body.getReader(), first = await reader.read();
    // By content too: `snapshot --filename=x.png` writes text.
    const isText = TEXT_OUTPUT.test(name) || secretMasker.active && !first.value?.subarray(0, 8192).includes(0);
    if (!isText) return new Response(new ReadableStream({
      start(c) { if (first.value) c.enqueue(first.value); if (first.done) c.close(); },
      async pull(c) { const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); },
      cancel() { void reader.cancel(); },
    }));
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let next = first; !next.done; next = await reader.read()) {
      if ((size += next.value.length) > ELSEWHERE_TEXT_BYTES) {
        void reader.cancel();
        log(`a text file from another computer is over ${ELSEWHERE_TEXT_BYTES / 1024 / 1024} MB, too large to look for secrets in it: not passed on`);
        return new Response("Too large", { status: 413 });
      }
      chunks.push(next.value);
    }
    const bytes = Buffer.concat(chunks), text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), masked = secretMasker.mask(text);
    const shown = TEXT_OUTPUT.test(name) ? maskPasswordLines(masked) : masked;
    return new Response(shown === text ? bytes : shown); // unchanged: byte for byte, whatever its encoding
  };
  const handle = async (req: Request, initialListener: Listener, remoteAddr: () => string, socketAddr?: () => string | undefined): Promise<Response> => {
      let listener = initialListener;
      const reqUrl = new URL(req.url);
      // Where this request came from, for the audit trail: the transport and the peer's address
      // (with what a proxy in front says it forwarded for).
      const peerOf = (): Pick<NewAuditEntry, "listener" | "transport" | "addr"> => {
        const peer = socketAddr?.();
        const transport = transportOf(initialListener.host, peer, req.headers);
        const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 64);
        const addr = transport === "webrtc" || !peer ? undefined : forwarded && forwarded !== peer ? `${forwarded} via ${peer}` : peer;
        return { listener: initialListener.name, transport, ...(addr ? { addr } : {}) };
      };
      const prefix = normalizePrefix(listener.prefix);
      // Accept the path with or without the prefix, so a proxy works whether it keeps the
      // mount path (target .../rechrome) or strips it (bare port). The key, not the prefix,
      // guards every route.
      if (prefix !== "/") {
        if (reqUrl.pathname === prefix.slice(0, -1)) reqUrl.pathname = "/";
        else if (reqUrl.pathname.startsWith(prefix)) reqUrl.pathname = "/" + reqUrl.pathname.slice(prefix.length);
      }

      // Who is asking: the listener's own key (legacy links, the local management key), or a
      // share credential (an invite or a device, see shares.ts) offered on this transport. A
      // share narrows the listener to the share's own profiles.
      const presented = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      // An admin key (admin.ts) only ever reaches the settings API on its own sockets and rooms:
      // it may mint profile access, but is never itself a way into a profile or a browser session.
      const adminCred = presented && !safeEqual(presented, listener.key) ? adminCredentialForBearer(admin, presented) : null;
      if (adminCred) {
        const message = "This is a management key for the settings page (rechrome.pages.dev/admin); it never opens a browser session. Make a share for that: rech share <profile>.";
        if (reqUrl.pathname === "/run") audit({ kind: "command", ...peerOf(), auth: "admin", admin: { id: adminCred.grant.id, label: adminCred.grant.label }, result: "refused", reason: "an admin key never drives a browser" });
        return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, error: message }, { status: 403 });
      }
      const cred = presented && !safeEqual(presented, listener.key) ? credentialForBearer(shares, presented) : null;
      if (cred) {
        const route = reqUrl.pathname === "/ping" ? "ping" : reqUrl.pathname === "/redeem" ? "redeem" : "use";
        const denial = authorizeCredential(cred, listener.name, route);
        if (denial) {
          // A refused use of a share credential is worth seeing: a revoked device still trying, or a
          // used invite tried again (the link leaked).
          const who = { share: { id: cred.share.id, label: cred.share.label }, ...(cred.kind === "device" ? { auth: "device" as const, device: { id: cred.device.id, name: cred.device.name } } : { auth: "invite" as const }) };
          if (route === "use" && reqUrl.pathname === "/run") audit({ kind: "command", ...peerOf(), ...who, result: "refused", reason: denial.message });
          else if (route === "redeem") audit({ kind: "share", event: "invite-refused", ...peerOf(), ...who, result: "refused", reason: denial.message });
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${denial.message}\n`, error: denial.message, pending: denial.pending }, { status: denial.status });
        }
        if (cred.kind === "device") noteDeviceUse(cred);
        listener = { ...listener, key: presented, profiles: cred.share.profiles };
        // A computer share has its own rights (computer-share.ts), not those of the listener it comes in on: files
        // arrive as bytes, never from a folder that this listener opened to somebody else.
        if (cred.share.computer) listener.uploads = {};
      }
      const key = listener.key;
      const listenHost = listener.host;
      const scoped = listener.profiles !== "*";
      const owner = cred?.kind === "device" ? `share:${cred.share.id}:${cred.device.id}` : `listener:${listener.name}`;

      if (reqUrl.pathname === "/redeem" && req.method === "POST") {
        if (cred?.kind !== "invite") return Response.json({ error: "Only an invite link can be redeemed." }, { status: 400 });
        const { name } = await req.json().catch(() => ({})) as { name?: string };
        try {
          const device = await updateShares(config => redeemInvite(config, cred.share.id, String(name ?? "")), undefined, { by: { kind: "invite" }, extra: peerOf() });
          // Open the device's room now, not on the next 1 s reload: the client uses it right away.
          await reloadShares().catch(error => log(`shares.json reload rejected; previous shares retained: ${error}`));
          log(`share ${cred.share.label}: invite redeemed by device ${device.id} (${device.name})${device.approved ? "" : ", waiting for approval"}`);
          return Response.json({ token: device.token, device: { id: device.id, name: device.name, approved: device.approved }, share: cred.share.label, profiles: cred.share.profiles });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          audit({ kind: "share", event: "invite-refused", ...peerOf(), auth: "invite", share: { id: cred.share.id, label: cred.share.label }, result: "refused", reason: message });
          return Response.json({ error: message }, { status: 403 });
        }
      }

      // The management API behind the rechrome settings app (ui/src-tauri): only on the local
      // management listener, never through a share credential or a scoped/remote listener. No page
      // is served to browsers: the settings window holds the key, not a browser tab.
      if (reqUrl.pathname.startsWith("/api/")) {
        if (cred || !canManage(listener)) return new Response("rech server: nothing at this path\n", { status: 404 });
        const denied = authCheck(req, key);
        if (denied) return denied;
        return handleManageApi(req, reqUrl.pathname, manageCtx(listener, { kind: "local" }));
      }

      if (reqUrl.pathname === "/profiles") {
        const denied = authCheck(req, key);
        if (denied) return denied;
        return Response.json({ share: cred?.share.label, profiles: await profileInfo(listener.profiles) });
      }

      // What another computer of the owner's asks about its own sessions here. A GET, which doesn't count as use: it asks
      // every 30 s, and that must not hold back a restart. Nobody else gets an answer: it shows who is working here.
      if (reqUrl.pathname === "/load" && req.method === "GET" && cred?.kind === "device" && cred.share.computer) {
        const asked = reqUrl.searchParams.getAll("session").slice(0, 50);
        const isOwn = (session: string) => (sessionOwners.get(session)?.owner || owner) === owner; // unknown after a crash
        const states = await Promise.all(asked.map(async s => [s, isOwn(s) ? await stateOf(s) : "none"]));
        // How busy this computer is, for one that chooses among its computers (computer-load.ts).
        const figures = async () => {
          const registry = await readTokenRegistry(), load = ownLoad();
          return {
            ...(load ? tellLoad(load, Date.now()) : {}), ready: cred.share.profiles.filter(p => isReady(registry[p]?.token)), allows: cred.share.runCode ? ["run-code"] : [],
            open: liveSessions().size, accepting: !isEnding,
          };
        };
        return Response.json({ profiles: cred.share.profiles, sessions: Object.fromEntries(states), ...(reqUrl.searchParams.has("figures") ? await figures() : {}), ...versionFields(ownVersion) });
      }

      // `rech computer`, for this computer's own commands.
      if (reqUrl.pathname === "/computers" || ["/computers/close", "/computers/why"].includes(reqUrl.pathname) && req.method === "POST") {
        if (cred || !canManage(listener)) return new Response("rech server: nothing at this path\n", { status: 404 });
        const denied = authCheck(req, key);
        if (denied) return denied;
        reloadComputers();
        if (reqUrl.pathname === "/computers") return Response.json({ computers: reqUrl.searchParams.has("quick") ? [] : await computers?.list() ?? [], choosing: computers?.choosing ?? { enabled: false }, ...versionFields(ownVersion) });
        if (reqUrl.pathname === "/computers/why") {
          const body = await req.json().catch(() => ({})) as any, id = sessionIdOf(String(body.identity?.key ?? ""), body.identity?.profile);
          return Response.json({ lines: await computers?.why({ session: id, name: "", args: Array.isArray(body.args) ? body.args.map(String) : [], body, label: "", labelThere: "", arrived: Date.now(), leaves: () => {} }) ?? [], ...versionFields(ownVersion) });
        }
        const { id, name } = await req.json().catch(() => ({})) as { id?: unknown; name?: unknown };
        return Response.json(await (computers?.closeAll(String(id ?? name)) ?? Promise.resolve(0)).then(left => ({ left }), error => ({ error: String(error.message) })));
      }

      if (reqUrl.pathname === "/sessions") {
        const denied = authCheck(req, key);
        if (denied) return denied;
        const live = liveSessions();
        const all = listener.profiles === "*" && !cred;
        const rows = [...sessionOwners.entries()]
          .filter(([, o]) => all || o.owner === owner)
          .map(([session, o]) => ({ session: o.name, profile: o.profile, client: o.label, owner: all ? o.owner : undefined, lastUsed: o.lastUsed, live: live.has(session), ...(o.version ? { version: o.version } : {}), ...(cred?.share.computer ? { id: session } : {}) }))
          .sort((a, b) => b.lastUsed - a.lastUsed);
        const isQuick = reqUrl.searchParams.has("quick"); // only the names
        const others = computers && !cred && canManage(listener) ? isQuick ? { rows: computers.names.map(session => ({ session })) } : await computers.sessions() : undefined;
        return Response.json({ sessions: [...rows, ...others?.rows ?? []], ...(others && "unanswered" in others ? { unanswered: others.unanswered } : {}), ...versionFields(ownVersion) });
      }

      // `rech session prune`: close this link's sessions idle at least `idleMs` (the same sessions
      // /sessions lists), with their tabs. `dryRun` only says which.
      if (reqUrl.pathname === "/sessions/prune" && req.method === "POST") {
        const denied = authCheck(req, key);
        if (denied) return denied;
        const body = await req.json().catch(() => null) as { idleMs?: unknown; dryRun?: unknown } | null;
        const idleMs = typeof body?.idleMs === "number" && Number.isFinite(body.idleMs) && body.idleMs >= 0 ? body.idleMs : 3_600_000;
        const dryRun = body?.dryRun === true;
        const live = liveSessions();
        const all = listener.profiles === "*" && !cred;
        const now = Date.now();
        const picked = [...sessionOwners.entries()]
          .map(([session, o]) => ({ session, o, last: Math.max(o.lastUsed, sessionActivity.get(session) ?? 0) }))
          .filter(({ session, o, last }) => (all || o.owner === owner) && live.has(session) && now - last >= idleMs
            && !(sessionBusy.get(session) ?? 0) && !recordings.has(session))
          .sort((a, b) => a.last - b.last);
        const pruned = [];
        for (const { session, o, last } of picked) {
          const ended = !dryRun && await endSession(session, "rech session prune", { asked: true });
          if (!dryRun && !ended) continue;
          pruned.push({ session: o.name, profile: o.profile, client: o.label, owner: all ? o.owner : undefined, lastUsed: last, ...(cred?.share.computer ? { id: session } : {}), ...(ended && ended.tabsLeft ? { tabsLeft: ended.tabsLeft } : {}) });
        }
        const others = computers && !cred && canManage(listener) ? await computers.prune(idleMs, dryRun) : undefined;
        return Response.json({ pruned: [...pruned, ...others?.rows ?? []], dryRun, idleMs, ...(others ? { unanswered: others.unanswered } : {}), ...versionFields(ownVersion) });
      }

      // `rech session leftovers`: tabs rech opened in a profile that belong to no session any more.
      // They can come from any client, so only the management link may see or close them.
      if (reqUrl.pathname === "/sessions/leftovers" && req.method === "POST") {
        const denied = authCheck(req, key);
        if (denied) return denied;
        const refuse = (stderr: string, status = 200) => Response.json({ stderr, ...versionFields(ownVersion) }, { status });
        if (cred || !canManage(listener)) return refuse("Only this computer's own link can look for tabs left behind.", 403);
        const body = await req.json().catch(() => null) as { profile?: unknown; close?: unknown } | null;
        const close = body?.close === "all" ? "all" as const : Array.isArray(body?.close) ? body.close.filter((id): id is number => Number.isInteger(id)) : undefined;
        const registry = await readTokenRegistry().catch(() => ({} as Awaited<ReturnType<typeof readTokenRegistry>>));
        const wanted = typeof body?.profile === "string" && body.profile ? body.profile : "";
        const dir = wanted && !registry[wanted] ? await resolveProfileDirectory(wanted).catch(() => undefined) : undefined;
        const [name, entry] = Object.entries(registry).find(([k, e]) => wanted ? k === wanted || (dir !== undefined && e.profileDir === dir && !e.userDataDir) : true) ?? [];
        if (!entry?.token || !entry.extensionId || (!wanted && Object.keys(registry).length > 1))
          return refuse(`${wanted ? `"${wanted}" is not a registered profile` : "Which profile? Add --profile <name>"}. Registered here: ${Object.keys(registry).join(", ") || "none"}`);
        try {
          const folder = join(entry.userDataDir || await findChromeUserDataDir() || "", entry.profileDir);
          const openPage = async (url: string) => { if (!await links?.open(entry.token, url, folder)) await openExtensionPage(entry, url); };
          const found = await leftoverTabs({ extensionId: entry.extensionId, token: entry.token, openPage, close });
          log(`leftovers: ${found.tabs.length} tab(s) rech left behind${found.report ? `, closed ${found.report.closed}` : ""} (profile ${name})`);
          return Response.json({ profile: name, ...found, ...(computers ? { onlyHere: true } : {}), ...versionFields(ownVersion) });
        } catch (error) {
          return refuse(error instanceof Error ? error.message : String(error));
        }
      }

      // Serve files from output dir
      if (reqUrl.pathname.startsWith("/files/")) {
        const denied = authCheck(req, key);
        if (denied) return denied;
        const name = decodeURIComponent(reqUrl.pathname.slice(7));
        if (!isUnderDir(workDir, name)) return new Response("Forbidden", { status: 403 });
        if (computers && !cred && canManage(listener) && computers.hasFile(name)) return fileFromElsewhere(computers, name, req.signal);
        const readable = (path: string) => canReadProfileFile(listener, path)
          && (cred?.kind !== "device" || cred.share.profiles.some(p => path.startsWith(`${profileOutputPrefix(p)}d-${cred.device.id}/`)));
        if (!readable(name)) return new Response("Forbidden", { status: 403 });
        const resolved = resolve(workDir, name);
        const f = file(resolved);
        if (!(await f.exists())) return new Response("Not found", { status: 404 });
        const real = realpathSync(resolved);
        if (!isUnderDir(realpathSync(workDir), real) || !readable(relative(realpathSync(workDir), real).replaceAll("\\", "/"))) return new Response("Forbidden", { status: 403 });
        if (deniedFiles.has(real)) return new Response("Forbidden", { status: 403 });
        // A newer file of that name is not the one that was handed over: it goes the way of any other.
        if (stampOf(real) && pendingDownloads.get(real)?.stamp === stampOf(real)) {
          deleteDownloadIn(real, DOWNLOAD_PICKUP_MS);
          const stamp = stampOf(real), reader = file(real).stream().getReader();
          return new Response(new ReadableStream({
            async pull(c) {
              const { done, value } = await reader.read();
              if (!done) return c.enqueue(value);
              c.close();
              if (stampOf(real) !== stamp) return; // a newer one of that name by now, with a time of its own
              fetchedDownloads.set(real, stamp);
              deleteDownloadIn(real, DOWNLOAD_FETCHED_MS);
            },
            cancel() { void reader.cancel(); },
          }));
        }
        if (TEXT_OUTPUT.test(real)) {
          for (;;) {
            const stamp = stampOf(real);
            if (!stamp) return new Response("Not found", { status: 404 }); // withheld
            if (checkedFiles.get(real) !== stamp) await Promise.all([...runsInFlight].filter(([, dir]) => !dir || real.startsWith(dir + sep)).map(([p]) => p));
            if (deniedFiles.has(real)) return new Response("Forbidden", { status: 403 });
            const text = existsSync(real) ? readFileSync(real, "utf8") : "";
            // Written since the look at it: by one of those, which has checked it now, or by a new one, which has yet to.
            if (stampOf(real) !== stamp) continue;
            return new Response(maskPasswordLines(secretMasker.mask(text)));
          }
        }
        return new Response(f);
      }

      if (reqUrl.pathname === "/ping") {
        const denied = authCheck(req, key);
        if (denied) return denied;
        // Shallow ping proves only that the HTTP listener is up (it stayed up through past
        // relay wedges). `degraded` surfaces the passive timeout streak from real traffic so
        // clients / `rech status` can see trouble without an active probe.
        const consecutiveTimeouts = timeouts.count;
        const degraded = consecutiveTimeouts > 0;
        if (scoped || !reqUrl.searchParams.get("deep"))
          return Response.json({
            ok: true, bind: listenHost, listener: listener.name, profiles: listener.profiles, multiListener: true, consecutiveTimeouts, degraded, chromeAccessProblem, ...ownFields(),
            ...(!scoped ? { windowsSession, windowsSessionHint, windowsSessionError, adminApi: 1, extensionLinks: await extensionLinks() } : {}),
            ...(cred ? {
              share: cred.share.label, kind: cred.kind, host: hostname().replace(/\.local$/, ""), ...(cred.kind === "device" ? { device: { id: cred.device.id, name: cred.device.name, approved: cred.device.approved } } : { invite: inviteState(cred.share) }), expiresAt: cred.share.expiresAt,
              ...(cred.share.computer ? { computer: { machine: shares.machine, share: cred.share.id, ...(cred.share.runCode ? { runCode: true } : {}), routes: await routesOf(cred.share) } } : {}),
              profileInfo: await profileInfo(cred.share.profiles), sessions: shareSessions(cred.share, sessionOwners, liveSessions()),
            } : {}),
          });
        // Deep probe: exercise the relay read-only via `tab-list` (opens nothing) against the
        // most-recently-used session — never a fresh one, which could spawn a browser window.
        const target = [...recentSessions.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        if (!target)
          return Response.json({ ok: true, bind: listenHost, relay: "idle", consecutiveTimeouts, degraded, chromeAccessProblem, ...ownFields() });
        const probe = ["tab-list", `-s=${target}`];
        const { timedOut } = await runOnSession(probe, target, workDir, 5000, { aside: true }) ?? await runCli(probe, workDir, 5000);
        const healthy = !timedOut;
        return Response.json({
          ok: healthy, bind: listenHost, relay: healthy ? "healthy" : "degraded",
          consecutiveTimeouts, degraded: degraded || !healthy, chromeAccessProblem, ...ownFields(),
        });
      }
      // A browser opening a shared URL gets copyable connect instructions. The key stays in the
      // #fragment, which browsers never send, so the page is static and the key never reaches here.
      // Invite links open at /share/ (shares.ts INVITE_PATH); older links at the root.
      if ((reqUrl.pathname === "/" || reqUrl.pathname === "/share/") && req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html"))
        return new Response(landingPage(), { headers: LANDING_HEADERS });
      // Unknown paths are a 404, not the banner: a stale link (its listener removed, the port
      // reused by another with a different prefix) must fail loudly, not look like a live daemon.
      if (reqUrl.pathname !== "/run") return reqUrl.pathname === "/" ? new Response("rech server\n") : new Response("rech server: nothing at this path\n", { status: 404 });
      const denied = authCheck(req, key);
      if (denied) {
        auditUnknownKey({ kind: "command", ...peerOf(), auth: "unknown", result: "refused", reason: presented ? "a key this machine doesn't know (revoked, rotated or wrong)" : "no key" });
        return denied;
      }
      markActivity(); // a real command: this serve is not idle
      let runDone = () => {};
      const running = new Promise<void>((r) => { runDone = r; });
      runsInFlight.set(running, undefined); // dir not known yet: holds every text download
      // This command's audit entry, filled in as it is resolved and written once it is answered.
      const started = Date.now();
      const rec: NewAuditEntry = {
        kind: "command", ...peerOf(),
        ...(cred?.kind === "device" ? { auth: "device" as const, share: { id: cred.share.id, label: cred.share.label }, device: { id: cred.device.id, name: cred.device.name } } : { auth: "listener" as const }),
      };
      let typedValues: string[] = [];
      let busySession: string | undefined; // counted in sessionBusy until this command is answered
      let guard: PageGuard | undefined; // not for the local management link
      let endTurn: (() => void) | undefined; // a share's command or a local open (takeTurn)
      let guardedArgs: string[] = [], guardedFolder = "";
      let sessionEnded = false; // a `close`: don't track the session after it
      let placedHere: Here | undefined; // with other computers: this one was chosen
      let isOpened = false; // by an `open`
      // Typed text never reaches the log or the audit trail, even inside an error message, nor does what an address holds.
      const maskTyped = (text: string) => maskAddresses(typedValues.filter(v => v.length >= 3).sort((a, b) => b.length - a.length).reduce((t, v) => t.replaceAll(v, "***").replaceAll(JSON.stringify(v).slice(1, -1), "***"), text));
      // What a share's command answers, unless its tab was on another page than a website: then only why not.
      const onlyFromWebsites = async (answer: Response): Promise<Response> => {
        if (!guard) return answer;
        const { stdout = "", files = [] } = await answer.clone().json() as { stdout?: string; files?: string[] };
        const problem = await guard.problem(stdout);
        if (!problem) return answer;
        // Its files too, if it wrote them: also those that the answer doesn't name.
        const named = guardedArgs.filter(a => a.startsWith("--filename=")).map(a => join(guardedFolder, a.slice(11)));
        for (const path of [...files.map(f => join(workDir, f)), ...named]) {
          try { if (statSync(path).mtimeMs >= started - 1000) unlinkSync(path); }
          catch { try { deniedFiles.add(realpathSync(path)); } catch { /* there is none */ } }
        }
        log(`withheld: ${problem} (session=${busySession})`);
        return Response.json({ status: 1, stdout: errorOf(guardedArgs, stdout), stderr: `[rech] ${problem}\n`, files: [] });
      };
      try {
      const answer = await (async () => {

      let body: any;
      try { body = await readRequestJson(req); }
      catch { return Response.json({ status: 1, stdout: "", stderr: "Invalid JSON or command envelope exceeds the size limit\n" }, { status: 400 }); }
      // wake sends a bare open so an older daemon cannot navigate a recovered
      // tab. Treat its startup address exactly like an open operand for audit,
      // authorization, website restrictions and computer placement.
      const startOnly = body?.initialUrl !== undefined;
      if (startOnly) {
        const args = Array.isArray(body.args) && body.args.every((a: unknown) => typeof a === "string") ? splitSessionArgs(body.args).args : [];
        if (args.length !== 1 || args[0] !== "open" || typeof body.initialUrl !== "string" ||
            !/^(?:https?:\/\/|file:\/\/|about:blank$)/.test(body.initialUrl) || !URL.canParse(body.initialUrl))
          return Response.json({ status: 1, stdout: "", stderr: "Invalid startup address or command\n" }, { status: 400 });
        body.args.push(body.initialUrl);
      }
      {
        const raw: unknown[] = Array.isArray(body) ? body : Array.isArray(body?.args) ? body.args : [];
        // The command word first, as auditArgs expects: behind an option (`--raw type <text>`) the
        // typed text was shown as it is.
        const shown = auditArgs(commandWordFirst(splitSessionArgs(raw.filter((a): a is string => typeof a === "string")).args));
        typedValues = shown.typedValues;
        rec.cmd = shown.args[0] ?? "";
        rec.args = shown.args.slice(1);
        if (SECRET_COMMANDS.has(rec.cmd)) rec.secret = true;
        if (typeof body?.identity?.profile === "string") rec.profile = body.identity.profile.slice(0, 200);
        if (typeof body?.identity?.label === "string") rec.client = body.identity.label.slice(0, 200);
      }
      // Whether this command may put a tab in front of the user: with `--fg`, or when the client says
      // that a person at this computer's terminal asked. Everybody else works in the background.
      let foreground = false;
      {
        const given: unknown = Array.isArray(body) ? body : body?.args;
        if (Array.isArray(given) && given.every((a): a is string => typeof a === "string")) {
          const asked = takeForeground(given);
          if (Array.isArray(body)) body = asked.args; else body.args = asked.args;
          foreground = asked.foreground ?? body.foreground === true;
        }
      }
      let scopedProfile: string | undefined;
      let profileEnv: Record<string, string> = {};
      if (scoped) {
        try {
          const registry = await readTokenRegistry();
          // The client sends whatever the user typed (`rech --profile work`); resolve it here,
          // among this listener's profiles only, to one canonical key BEFORE authorization and
          // session hashing, so aliases of one profile share a session and a remote client needs
          // no registry of its own.
          if (body && !Array.isArray(body) && typeof body.identity === "object" && body.identity) {
            const chromeNames = Object.fromEntries(Object.entries(await readChromeProfileCache().catch(() => null) ?? {}).map(([dir, info]) => [dir, info.name ?? ""]).filter(([, name]) => name));
            const allowed = listener.profiles as string[];
            body.identity.profile = resolveAllowedProfile(body.identity.profile ?? body.env?.PLAYWRIGHT_MCP_PROFILE_DIRECTORY, allowed, registry, chromeNames);
            if (typeof body.env?.PLAYWRIGHT_MCP_PROFILE_DIRECTORY === "string")
              body.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY = resolveAllowedProfile(body.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY, allowed, registry, chromeNames);
          }
          const authorized = authorizeProfileCommand(listener, body, cred?.share.computer ? { runCode: !!cred.share.runCode } : undefined);
          scopedProfile = authorized.profile;
          body.args = authorized.args;
          const entry = registry[scopedProfile];
          if (!entry?.token || !entry?.extensionId || !entry?.profileDir) throw new Error("Profile is not registered on this server");
          profileEnv = {
            PLAYWRIGHT_MCP_PROFILE_DIRECTORY: entry.profileDir,
            PLAYWRIGHT_MCP_EXTENSION_ID: entry.extensionId,
            PLAYWRIGHT_MCP_EXTENSION_TOKEN: entry.token,
            PLAYWRIGHT_MCP_USER_DATA_DIR: entry.userDataDir || "",
            PLAYWRIGHT_MCP_LOAD_EXTENSION: entry.loadExtension || "",
          };
          // A share's devices never share browser state with each other or with legacy links.
          body.identity.key = cred?.kind === "device" ? deviceKey(cred.share.id, cred.device.id, body.identity.key) : `scoped:${body.identity.key}`;
          if (cred) body.identity.label = cred.share.label;
          body.env = {}; // Server-owned profile configuration wins over every client override.
        } catch (error) {
          if (Array.isArray(body?.args) && body.args.filter((a: unknown) => typeof a !== "string" || !/^-s=[a-zA-Z0-9_-]{1,64}$/.test(a))[0] === "upload")
            log(`upload: ${JSON.stringify({ listener: listener.name, profile: scopedProfile ?? null, name: typeof body.upload?.name === "string" ? body.upload.name.slice(0, 128) : null, size: null, sha256: null, origin: null, result: "rejected" })}`);
          return Response.json({ status: 1, stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n` }, { status: 403 });
        }
      }
      // A share device's files live under its own folder, so other devices and links on the same
      // profile can't fetch them (see the /files check above).
      const outputPrefix = scopedProfile ? profileOutputPrefix(scopedProfile) + (cred?.kind === "device" ? `d-${cred.device.id}/` : "") : "";
      const runWorkDir = scopedProfile ? join(workDir, outputPrefix) : workDir;
      mkdirSync(runWorkDir, { recursive: true });
      runsInFlight.set(running, realpathSync(runWorkDir));
      let args: string[];
      let sessionId: string;
      let clientName = "";
      let projectBase = ""; // none for a client that is known only by its address
      let clientEnv: Record<string, string> = {};
      if (Array.isArray(body)) {
        args = body;
        const clientAddr = remoteAddr();
        sessionId = createHash("sha256").update(clientAddr).digest("hex").slice(0, 8);
        clientName = clientAddr;
        log(`session from client IP: ${clientAddr} -> ${sessionId}`);
      } else {
        args = body.args;
        const id = body.identity as
          | { key?: string; label?: string; gitUrl?: string; hostname?: string; cwd?: string; profile?: string }
          | undefined;
        // New clients send {key,label} (key = worktree-root-based, decoupled from the pretty
        // label). Fall back to the legacy {gitUrl|hostname:cwd} shape for older clients.
        const legacy = id?.gitUrl || (id?.hostname && id?.cwd ? `${id.hostname}:${id.cwd}` : null);
        const keyBase = id?.key || legacy;
        const labelBase = id?.label || legacy || keyBase;
        if (keyBase) {
          // Hash the key (+ profile via a NUL separator that never appears in a label).
          sessionId = sessionIdOf(keyBase, id?.profile);
          clientName = labelBase || keyBase;
          projectBase = keyBase;
          log(`session from identity: ${clientName}${id?.profile ? ` profile:${id.profile}` : ""} [${keyBase}] -> ${sessionId}`);
        } else {
          const clientAddr = remoteAddr();
          sessionId = createHash("sha256").update(clientAddr).digest("hex").slice(0, 8);
          clientName = clientAddr;
          log(`session from client IP fallback: ${clientAddr} -> ${sessionId}`);
        }
        // Extract allowlisted env vars from client (client overrides server)
        if (body.env && typeof body.env === "object") {
          for (const key of PASSTHROUGH_ENV_KEYS) {
            if (typeof body.env[key] === "string") clientEnv[key] = body.env[key];
          }
        }
      }

      const parsed = splitSessionArgs(args);
      const clientSession = parsed.options.at(-1)?.slice(3) ?? "";
      let editor;
      try { editor = parseEditor(parsed.args); }
      catch { return Response.json({status:1,stdout:"",stderr:"Invalid editor arguments. Use -- before literal text.\n"}, {status:400}); }
      const command = commandFirst(parsed.args), filteredArgs = editor ? editorWire(editor) : pointerWire(command, !scoped) ?? command;
      const namespacedSession = namedSession(sessionId, clientSession);
      rec.session = namespacedSession;
      rec.profile = scopedProfile ?? rec.profile ?? clientEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY;
      rec.client ??= clientName || undefined;
      // Before anything here knows of the session: one on another computer leaves no traces of a local one.
      if (!cred && canManage(listener) && !Array.isArray(body)) {
        const on = readOn(body.on);
        if (on && on.from !== "address" && !computers) reloadComputers(); // added a moment ago
        const placed = await computers?.route({
          session: namespacedSession, name: clientSession, args: filteredArgs, body, label: clientName, labelThere: groupLabel(clientName), arrived: started,
          leaves: () => {
            // It writes nothing here, and must not hold up a download until the other computer has answered.
            runsInFlight.delete(running); runDone();
            if (typeof body.secret === "string" && body.secret) secretMasker.add(body.secret, filteredArgs.includes("--totp") ? undefined : Infinity);
          },
        });
        if (placed && "status" in placed) {
          if (placed.computer) rec.computer = placed.computer;
          log(`exit: ${placed.status} | ${rec.cmd} (session=${namespacedSession}${placed.computer ? ` on ${placed.computer}` : ""})`);
          rec.url = pageUrlOf(placed.stdout) ?? rec.url;
          return Response.json(placed);
        }
        if (!placed && on && !["here", "this"].includes(on.computer) && (on.from === "option" || on.from === "setting" && filteredArgs[0] === "open" && !onlyPrints(filteredArgs)))
          return Response.json({ status: 1, stdout: "", stderr: `[rech] There is no computer "${on.computer}" here${on.from === "setting" ? ` (RECH_ON=${on.computer})` : ""}. Add it: \`rech computer invite\` there, then \`rech computer add -\` here\n`, files: [], notReplayed: true });
        placedHere = placed;
      }
      // Track --isolate sessions so the idle-TTL reaper can close them later.
      const nowMs = Date.now();
      const client = Array.isArray(body) ? {} : peerVersionOf(body);
      sessionOwners.set(namespacedSession, { owner, label: cred ? `${cred.share.label}/${(cred as any).device?.name ?? ""}` : clientName, profile: scopedProfile ?? (body as any)?.identity?.profile, name: clientSession || "default", lastUsed: nowMs, ...(client.version ? { version: client.version } : {}), link: sessionOwners.get(namespacedSession)?.link });
      noteClientVersion(client, !cred && canManage(listener));
      if (cred?.kind === "device" && client.version) noteDeviceVersion(cred, client.version);
      if (sessionOwners.size > 512) sessionOwners.delete(sessionOwners.keys().next().value!);
      sessionActivity.set(namespacedSession, nowMs); // for the idle reaper
      deferredNoted.delete(namespacedSession);
      if (!isIsoSession(namespacedSession)) noteSession(namespacedSession, nowMs); // for the deep health probe to target
      busySession = namespacedSession;
      sessionBusy.set(namespacedSession, (sessionBusy.get(namespacedSession) ?? 0) + 1);
      // A command for a session the daemon is closing right now waits until it's closed, then
      // starts afresh (an `open` makes a new one) instead of racing the close.
      const closing = ending.get(namespacedSession);
      if (closing) { log(`session ${namespacedSession} is being closed; the command waits for that`); await closing; }

      if (filteredArgs.length === 0) {
        filteredArgs.push("--help");
      }

      if (filteredArgs[0] === "audio") {
        // Auth/profile/session resolution above is shared with every command.
        // Scoped listeners reject audio before here. Never log input paths,
        // page URLs, WAV bytes, generated code, or captured output.
        log(`run: rech audio (session=${namespacedSession})`);
        const reply = await audioHandler({ args: filteredArgs, upload: Array.isArray(body) ? undefined : body.upload, socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir });
        log(`exit: ${reply.status} | audio`);
        return Response.json(reply);
      }
      log(`run: rech ${[rec.cmd, ...rec.args ?? []].join(" ")} (session=${namespacedSession})`);
      if (scoped) {
        // A capture (`network`) can hold the address of the page where the session's tab started.
        secretMasker.hide(profileEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN);
        guardedArgs = [...filteredArgs];
        guardedFolder = runWorkDir;
        const refused = (why: string) => {
          log(`refused: ${why} (session=${namespacedSession})`);
          rec.result = "refused";
          guard = undefined; // nothing ran
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${why}\n`, files: [] });
        };
        try { endTurn = await takeTurn(namespacedSession, filteredArgs); }
        catch (error) { return refused(error instanceof Error ? error.message : String(error)); }
        guard = await guardPage({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir }, filteredArgs);
        if (guard.refusal) return refused(guard.refusal);
        filteredArgs.splice(0, filteredArgs.length, ...guardEval(filteredArgs));
      } else if (filteredArgs[0] === "open") {
        // The CLI stops an existing process on startup. Keep the session check
        // and startup together, even if two local clients wake it at once.
        try { endTurn = await takeTurn(namespacedSession, filteredArgs); }
        catch (error) { return Response.json({ status: 1, stdout: "", stderr: `[rech] ${error instanceof Error ? error.message : String(error)}\n`, files: [] }); }
      }

      // fill-secret: the value arrives in body.secret, never in args; it is handed to the live
      // session over its socket (no child argv) and never logged. See fill-secret.ts.
      if (filteredArgs[0] === "fill-secret") {
        const secret = !Array.isArray(body) && typeof body.secret === "string" ? body.secret : "";
        try {
          const { ref, allowDomains, submit, totp } = parseFillSecretWire(filteredArgs);
          if (!secret) throw new Error("fill-secret: the request carried no secret (this client is older than the daemon?)");
          secretMasker.add(secret, totp ? undefined : Infinity);
          secretSessions.add(namespacedSession);
          const reply = await fillSecretOnSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir, ref, value: secret, allowDomains, submit });
          // Drop the echoed run-code body (it embeds the value, masked or not, and is noise).
          const text = secretMasker.mask(reply.text).replace(/### Ran Playwright code\n```js\n[\s\S]*?\n```\n?/, "").trim();
          const status = reply.isError ? 1 : 0;
          log(`exit: ${status} | fill-secret ${ref}`);
          return Response.json(reply.isError ? { status, stdout: "", stderr: `${text}\n`, files: [] } : { status, stdout: `${text}\n`, stderr: "", files: [] });
        } catch (error) {
          const message = secretMasker.mask(secret ? (error instanceof Error ? error.message : String(error)).replaceAll(secret, "***") : (error instanceof Error ? error.message : String(error)));
          log(`exit: 1 | fill-secret: ${message.split("\n")[0]}`);
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, files: [] });
        }
      }

      // read-secret: the value goes back only in `secretOut`, never into stdout, a log line or a
      // file, and is masked in every later output. See fill-secret.ts.
      if (filteredArgs[0] === "read-secret") {
        try {
          const { ref, allowDomains } = parseReadSecretWire(filteredArgs);
          const { host, value } = await readSecretOnSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir, ref, allowDomains, websitesOnly: scoped });
          if (!value) throw new Error(`read-secret: ${ref} on ${host} is empty`);
          secretMasker.add(value, Infinity);
          secretSessions.add(namespacedSession);
          rec.host = host;
          log(`exit: 0 | read-secret ${ref} on ${host} (${value.length} chars, value not logged)`);
          return Response.json({ status: 0, stdout: "", stderr: "", files: [], secretOut: value });
        } catch (error) {
          const message = secretMasker.mask(error instanceof Error ? error.message : String(error));
          log(`exit: 1 | read-secret: ${message.split("\n")[0]}`);
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, files: [] });
        }
      }

      // read-storage: a localStorage/sessionStorage value, page-level; secretOut only.
      if (filteredArgs[0] === "read-storage") {
        try {
          const { area, key, path, allowDomains, gotoUrl } = parseReadStorageWire(filteredArgs);
          const { host, value } = await readStorageOnSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir, area, key, path, allowDomains, gotoUrl, websitesOnly: scoped });
          if (!value) throw new Error(`read-storage: ${area} ${key} on ${host} is empty`);
          secretMasker.add(value, Infinity);
          secretSessions.add(namespacedSession);
          rec.host = host;
          log(`exit: 0 | read-storage ${area} ${key}${path.length ? " " + path.join(".") : ""} on ${host} (${value.length} chars, value not logged)`);
          return Response.json({ status: 0, stdout: "", stderr: "", files: [], secretOut: value });
        } catch (error) {
          const message = secretMasker.mask(error instanceof Error ? error.message : String(error));
          log(`exit: 1 | read-storage: ${message.split("\n")[0]}`);
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, files: [] });
        }
      }

      // read-cookie: like read-secret, the value goes back only in secretOut. See fill-secret.ts.
      if (filteredArgs[0] === "read-cookie") {
        try {
          const { name, domain, allowDomains } = parseReadCookieWire(filteredArgs);
          const { domain: dom, value } = await readCookieOnSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir, name, domain, allowDomains });
          if (!value) throw new Error(`read-cookie: ${name} for ${dom} is empty`);
          secretMasker.add(value, Infinity);
          secretSessions.add(namespacedSession);
          rec.host = dom;
          log(`exit: 0 | read-cookie ${name} for ${dom} (${value.length} chars, value not logged)`);
          return Response.json({ status: 0, stdout: "", stderr: "", files: [], secretOut: value });
        } catch (error) {
          const message = secretMasker.mask(error instanceof Error ? error.message : String(error));
          log(`exit: 1 | read-cookie: ${message.split("\n")[0]}`);
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, files: [] });
        }
      }

      // read-headers: response status + headers (no bodies) for an --allow-domain host over a
      // window, credential header values and URL query values redacted. Written as a JSON evidence file in
      // the output dir and returned in `files`; header values never reach stdout or a log line.
      if (filteredArgs[0] === "read-headers") {
        try {
          const { allowDomains, seconds, gotoUrl } = parseReadHeadersWire(filteredArgs);
          runsInFlight.delete(running); // its file is masked before it is written: no other download has to wait for it
          const { host, captured } = await readHeadersOnSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir, allowDomains, seconds, gotoUrl });
          const name = `read-headers-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
          await Bun.write(join(runWorkDir, name), readHeadersEvidence(captured, t => secretMasker.mask(t)));
          rec.host = host;
          log(`exit: 0 | read-headers ${allowDomains.join(",")} (${captured.length} responses, ${seconds}s window, header values redacted)`);
          return Response.json({ status: 0, stdout: `[rech] read-headers: captured ${captured.length} responses on ${host} to ${name}\n`, stderr: "", files: [(outputPrefix + name).replaceAll("\\", "/")] });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`exit: 1 | read-headers: ${message.split("\n")[0]}`);
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, files: [] });
        }
      }

      // focus: the one command that brings a session's tab to the front (session-tabs.ts).
      if (filteredArgs[0] === "focus") {
        try {
          const shown = await focusSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir, index: parseFocusArgs(filteredArgs) });
          log(`exit: ${shown.ended ? 1 : 0} | focus`);
          if (shown.ended) return Response.json({ status: 1, stdout: "", stderr: `The browser '${namespacedSession}' is not open.\n`, files: [] });
          return Response.json({ status: 0, stdout: `[rech] ${shown.index === undefined ? "the current tab" : `tab ${shown.index}`} is in front now: ${secretMasker.mask(shown.url)}\n`, stderr: "", files: [] });
        } catch (error) {
          const message = secretMasker.mask(error instanceof Error ? error.message : String(error));
          log(`exit: 1 | focus: ${message.split("\n")[0]}`);
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, files: [] });
        }
      }

      if (filteredArgs[0] === "network") {
        try {
          const { action, json } = parseNetworkWire(filteredArgs);
          const result = await networkOnSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir, action });
          const stdout = json
            ? `${scoped ? secretMasker.mask(JSON.stringify(result)) : JSON.stringify(result)}\n`
            : action === "start"
              ? `[rech] network capture started (session=${namespacedSession})\n`
              : `[rech] network ${action}: ${Number(result.count ?? 0)} request(s)\n`;
          log(`exit: 0 | network ${action} (count=${Number(result.count ?? 0)})`);
          return Response.json({ status: 0, stdout, stderr: "", files: [] });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`exit: 1 | network: ${message.split("\n")[0]}`);
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, files: [] });
        }
      }

      // record: serve runs the capture loop (short run-code screenshot chunks, back to back) and
      // streams every frame into ffmpeg as it arrives. `record start` / `record stop` bracket an
      // open-ended recording; plain `record --seconds N` does both in one call. See record.ts.
      if (filteredArgs[0] === "record") {
        const fail = (message: string) => {
          log(`exit: 1 | ${message.split("\n")[0]}`);
          return Response.json({ status: 1, stdout: "", stderr: `[rech] ${message}\n`, files: [] });
        };
        try {
          const a = parseRecordArgs(filteredArgs);
          runsInFlight.delete(running); // it writes no text: the snapshots of what is being recorded don't wait for its end
          const existing = recordings.get(namespacedSession);
          if (a.mode === "stop") {
            if (!existing) return fail("record: no recording in progress; run `rech record start` first");
            recordings.delete(namespacedSession);
            clearTimeout(existing.expire);
            const s = existing.done ?? await existing.rec.stop();
            return Response.json({ status: 0, stderr: "", ...deliverRecording(existing, s, a.filename) });
          }
          if (existing) return fail(existing.done ? "record: a finished recording is waiting; run `rech record stop` to collect it first" : `record: already recording (since ${new Date(existing.rec.startAt).toISOString()}); run \`rech record stop\``);
          const ffmpegBin = resolveFfmpeg();
          const format = resolveFormat(a.format, ffmpegBin !== null);
          const out = join(runWorkDir, `.recording-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}.${format}.part`);
          const id = randomBytes(6).toString("hex");
          const chunkCode = (final: boolean) => { const code = buildCaptureChunkCode({ ...a, id, final }); return scoped ? onlyOnWebsite(code) : code; };
          const code = chunkCode(false), finalCode = chunkCode(true);
          const chunkGuard = guard; // also after `record start` was answered
          const capture = async (final?: boolean): Promise<CaptureChunk> => {
            const { isError, text } = await runCodeOnSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir, code: final ? finalCode : code, json: true, timeoutMs: RECORD_CHUNK_MS + 30_000 });
            if (isError) throw new Error(text.trim().split("\n")[0] || "record: could not screenshot the tab");
            const elsewhere = await chunkGuard?.problem();
            if (elsewhere) throw new Error(elsewhere);
            // The run-code return (a JSON string) comes back JSON-wrapped by the daemon; unwrap up to twice.
            let parsed: unknown; try { parsed = JSON.parse(text).result; } catch { parsed = text.match(/### Result\n([^\n]*)/)?.[1]; }
            for (let i = 0; i < 2 && typeof parsed === "string"; i++) { try { parsed = JSON.parse(parsed); } catch { parsed = undefined; } }
            const chunk = parsed as CaptureChunk | undefined;
            if (!Array.isArray(chunk?.frames) || !Array.isArray(chunk?.times)) throw new Error("record: the browser returned no frames");
            return chunk;
          };
          const entry: RecordingEntry = {
            dir: runWorkDir, outputPrefix, listener: listener.name, keep: listener.keepDownloads === true,
            rec: new Recording({
              fps: a.fps, format, out, maxMs: (a.mode === "timed" ? a.seconds : a.maxSeconds) * 1000,
              capture, sink: recordSink(format, ffmpegBin, a.fps, out),
              onAutoStop: s => {
                entry.done = s;
                // Nobody came for it: drop it like an uncollected download.
                entry.expire = setTimeout(() => { if (recordings.get(namespacedSession) === entry) recordings.delete(namespacedSession); try { unlinkSync(s.out); } catch {} }, DOWNLOAD_PICKUP_MS);
                log(`record: ${namespacedSession} stopped by itself after ${s.seconds.toFixed(1)} s${s.error ? ` (${s.error.split("\n")[0]})` : ""}`);
              },
            }),
          };
          recordings.set(namespacedSession, entry);
          if (a.mode === "start") {
            const note = format !== a.format ? ` (no ffmpeg on the host, so ${format})` : "";
            log(`exit: 0 | record start (${a.fps} fps, ${format}, max ${a.maxSeconds} s)`);
            return Response.json({ status: 0, stdout: `record: recording at ${a.fps} fps to ${format}${note}; run \`rech record stop\` to save (stops by itself after ${a.maxSeconds} s)\n`, stderr: "", files: [] });
          }
          // Answer early if the capture ends on its own (the tab went away).
          await Promise.race([Bun.sleep(a.seconds * 1000), entry.rec.ended]);
          recordings.delete(namespacedSession);
          clearTimeout(entry.expire);
          const s = await entry.rec.stop();
          return Response.json({ status: 0, stderr: "", ...deliverRecording(entry, s, a.filename) });
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }

      // For open commands, default to about:blank to avoid leaving connect.html visible
      // `open --help` opens nothing, `close --help` closes nothing.
      const prints = onlyPrints(filteredArgs);
      if (unreadableSession(filteredArgs)) {
        log(`refused a session name rech can't read (session=${namespacedSession})`);
        rec.result = "refused";
        return Response.json({ status: 1, stdout: "", stderr: `[rech] write -s=<name> for a session, with "=", and only letters, digits, _ and - in the name (at most 64). Nothing was done.\n`, files: [] });
      }
      const isOpenCmd = filteredArgs[0] === "open" && !prints;
      let openNote = placedHere?.note ? `[rech] ${placedHere.note}\n` : "";
      const isOpenNoUrl = isOpenCmd && operandIndex(filteredArgs) < 0;
      if (isOpenNoUrl) filteredArgs.push("about:blank");

      // Merge passthrough env: server .env.local defaults, then client overrides
      const passthroughEnv: Record<string, string | undefined> = {};
      for (const key of PASSTHROUGH_ENV_KEYS) {
        if (process.env[key]) passthroughEnv[key] = process.env[key];
      }
      Object.assign(passthroughEnv, clientEnv, profileEnv);
      // It is in the address of the extension's page where a session's tab starts, and a session may show that.
      secretMasker.hide(passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN);

      // Resolve profile name/email → directory name
      if (!scoped && passthroughEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY) {
        let resolved: string;
        try {
          resolved = await resolveProfileDirectory(passthroughEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY);
        } catch (error) {
          if (!(error instanceof ProfileResolutionError)) throw error;
          log(`refused unresolvable profile "${error.profile}" (session=${namespacedSession})`);
          rec.result = "refused";
          return Response.json({ status: 1, stdout: "", stderr: error.message, files: [] });
        }
        if (resolved !== passthroughEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY)
          log(`profile resolved: "${passthroughEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY}" → "${resolved}"`);
        passthroughEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY = resolved;
      }
      sessionBrowser.set(namespacedSession, passthroughEnv.PLAYWRIGHT_MCP_USER_DATA_DIR || "");

      // Never fall back silently: without extension credentials (a registered profile) or a managed
      // user-data dir, `open` would launch a separate headless browser with a throwaway profile —
      // the command "succeeds" and nothing shows up in the user's Chrome.
      const extensionMode = !!(passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_ID && passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN);
      const itsOwner = sessionOwners.get(namespacedSession);
      if (itsOwner) itsOwner.link = extensionMode ? links?.idOf(passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN!) : undefined;
      // Checked before the existing-session shortcuts below: reusing a leftover headless session
      // (bare `open` answered with its tab list, or `open <url>` rewritten to goto) is the same
      // silent fallback.
      if (isOpenCmd && !extensionMode && !passthroughEnv.PLAYWRIGHT_MCP_USER_DATA_DIR) {
        const requested = passthroughEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY;
        const registered = Object.keys(await readTokenRegistry().catch(() => ({})));
        const known = registered.length ? `Registered here: ${registered.join(", ")}` : "No profiles are registered here yet: rech setup";
        const stderr = requested
          ? `[rech] profile "${requested}" has no extension token on this machine, so rech would open a separate headless browser instead of your Chrome. Refusing.\n  Register it: rech setup --profile ${JSON.stringify(requested)}\n  ${known}\n`
          : `[rech] no Chrome profile selected, so rech would open a separate headless browser instead of your Chrome. Refusing.\n  Pick one: rech --profile <email> open <url>, or add ?profile=<email> to RECHROME_URL\n  ${known}\n`;
        log(`refused open without a profile (session=${namespacedSession}, requested=${requested ?? "-"})`);
        rec.result = "refused";
        return Response.json({ status: 1, stdout: "", stderr, files: [] });
      }

      // open against an existing session: bare `open` returns a tab-list hint; `open <url>`
      // converts to `goto` to reuse the live browser. (Guarding on filteredArgs.length===1
      // was dead — about:blank/<url> is already appended above, so length is always >=2.)
      if (isOpenCmd) {
        const uncertain = () => Response.json({ status: 1, stdout: "", stderr: "[rech] wake could not confirm the session was closed. Try rech tab-list.\n", files: [] });
        try {
          // Without an answer the CLI's `open` ends the session and starts over. On a busy computer a session
          // that is fine can take longer than 5 s, so one whose process is known to run gets more time.
          const running = watches.has(namespacedSession), patience = running ? 20_000 : 5_000;
          const tabList = ["tab-list", `-s=${namespacedSession}`];
          const list = readCommand ? await runOnSession(tabList, namespacedSession, runWorkDir, patience, { aside: true }) : await runCli(tabList, runWorkDir, patience);
          if (startOnly && list && !listsTabs(list.stdout) && !/^(?:the )?browser '[^'\r\n]*' is not open\b/im.test(list.stdout + "\n" + list.stderr))
            return uncertain();
          if (list?.timedOut && running) log(`session ${namespacedSession} is running but did not list its tabs in ${patience / 1000}s; starting its browser again`);
          if (list && (list.status === 0 ? list.stdout.trim() : listsTabs(list.stdout))) {
            if (isOpenNoUrl || startOnly) {
              log(`session ${namespacedSession} already has tabs, returning tab-list hint`);
              guard = undefined; // like tab-list
              return Response.json({
                status: 0,
                stdout: maskPasswordLines(secretMasker.mask(list.stdout)),
                stderr: `[rech] session "${namespacedSession}" already has open tabs:\n`,
                files: [],
                existingSession: true,
              });
            }
            // URL specified: navigate to it instead of returning tab-list
            log(`session ${namespacedSession} already has tabs, converting open to goto`);
            const { args: gotoArgs, dropped } = withoutOpenOptions(filteredArgs);
            filteredArgs.splice(0, filteredArgs.length, "goto", ...gotoArgs.slice(1));
            if (dropped.length) openNote += `[rech] this session's browser is already open, so ${dropped.join(", ")} changed nothing\n`;
          }
        } catch (e) {
          log(`tab-list check failed: ${e}`);
          if (startOnly) return uncertain();
        }
      }

      const project = projectBase ? projectOf({ label: clientName, key: projectBase, scope: cred || scoped ? owner : "", share: cred?.share.label, socketRoot: tmpSocketRoot() }) : undefined;
      // Wait for the document but not for every image before taking wake's
      // snapshot. Older CLIs and live sessions ignore this per-command hint.
      const wake = startOnly || (body?.wake === true && filteredArgs[0] === "tab-new");
      const childEnv: Record<string, string | undefined> = {
        ...(clientName ? { PLAYWRIGHT_MCP_CLIENT_NAME: groupLabel(clientName, clientSession) } : {}),
        ...passthroughEnv,
        PLAYWRIGHT_CLI_WAKE: wake ? "1" : undefined,
        // Which session the extension is connecting (session-tabs.ts). Without an address, a session
        // that takes its tabs back stays on the page it was on.
        PLAYWRIGHT_MCP_EXTENSION_SESSION: extensionMode ? extensionSessionParam({ socketRoot: tmpSocketRoot(), session: namespacedSession, policy: TAB_POLICY, graceMs: TAB_GRACE_MS, fresh: endedSessions.get(namespacedSession)?.closed, background: !foreground, project }) : undefined,
        // The session's process never brings a tab to the front by itself, whoever opened the session:
        // what is to be seen, focusSession() shows.
        PLAYWRIGHT_MCP_BACKGROUND: extensionMode ? "1" : undefined,
        // How it opens its tab without starting Chrome (extension-link.ts).
        PLAYWRIGHT_MCP_EXTENSION_LINK: extensionMode ? links?.forSession(passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN) : undefined,
        PLAYWRIGHT_MCP_EXTENSION_RESUME: isOpenNoUrl || startOnly ? "1" : undefined,
        // Enable extension bridge when credentials are present
        ...(passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_ID && passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN
          ? { PLAYWRIGHT_MCP_EXTENSION: "1" }
          : {}),
      };
      const runCommand = async (args: string[], timeoutMs: number, handsOver = false) =>
        await runOnSession(args, namespacedSession, runWorkDir, timeoutMs, { handsOver, wake }) ?? await runCli(args, runWorkDir, timeoutMs, childEnv);
      const runFileCommand = async (uploadArgs: string[]) => {
        const { timedOut, ...result } = await runCommand([...uploadArgs, `-s=${namespacedSession}`], 60_000);
        if (timedOut) throw new Error("Upload command timed out");
        return result;
      };
      if (editor?.command === "paste") return Response.json({ ...await pasteIntoPage(editor, runFileCommand), files: [] });
      if (filteredArgs[0] === "upload") {
        const result = await receiveUpload({
          stagingKey: JSON.stringify([owner, listener.name, scopedProfile, namespacedSession]),
          inputDirectory: join(inputRoot, namespacedSession),
          // The management key can already run any code, so uploads need no extra opt-in there.
          policy: listener.uploads === false ? undefined : listener.uploads ?? {}, payload: body.upload, args: filteredArgs,
          audit: event => {
            log(`upload: ${JSON.stringify({ listener: listener.name, profile: scopedProfile ?? body.identity?.profile ?? null, ...event })}`);
            // A multi-file drop audits each file; the entry keeps the first and names the others.
            if (rec.upload) rec.detail = `${rec.detail ? rec.detail + ", " : "same drop: "}${event.name}`;
            else rec.upload = { name: event.name, ...(event.contentType ? { contentType: event.contentType } : {}), size: event.size, sha256: event.sha256, ...(event.mode ? { mode: event.mode } : {}) };
            if (event.origin) rec.url = event.origin;
            if (event.result === "rejected") rec.result = "refused";
          },
          run: runFileCommand,
        });
        return Response.json({ ...result, files: [] });
      }

      // Only a remaining open needs cleanup; a successful probe converted it to
      // goto and its live daemon socket must remain reachable.
      if (filteredArgs[0] === "open") {
        const socketRoot = tmpSocketRoot();
        try {
          for (const f of readdirSync(socketRoot)) {
            if (f === `${namespacedSession}.sock`) {
              const sockPath = join(socketRoot, f);
              try { unlinkSync(sockPath); log(`Removed stale socket: ${sockPath}`); } catch {}
            }
          }
        } catch {}
      }

      // `close` ends the session: first close the tabs it drives in the user's Chrome, or the
      // extension only ungroups them and they stay open for good (#183). --keep-tabs leaves them.
      let closedTabs: CloseTabsReport | undefined;
      let tabsNote = computers && ["close-all", "kill-all"].includes(filteredArgs[0]!) ? `[rech] ${filteredArgs[0]} is about this computer: sessions on other computers stay as they are\n` : "";
      let tabsLeftOpen = false; // `close` then exits TABS_LEFT_EXIT
      let tabsNotAsAsked = false; // the same for --keep-tabs, when they will be closed
      let lateDownloads: DownloadedFile[] = []; // arrived since the last command, and gone with the session
      // What became of the session before this command, if it is not running any more.
      let ended = watches.has(namespacedSession) ? undefined : endedSessions.get(namespacedSession);
      if (isPlainClose(filteredArgs)) {
        // Opened again since, by an `open` that failed or timed out: it runs, but nobody watches it.
        if (ended && await sessionAnswers(namespacedSession)) ended = undefined;
        lateDownloads = await takeDownloaded({ socketRoot: tmpSocketRoot(), session: namespacedSession });
        const keep = filteredArgs.indexOf("--keep-tabs");
        const why = (error: unknown) => String(error instanceof Error ? error.message : error).split("\n")[0];
        // Lost earlier, and the extension is about to close its tabs.
        const closesAt = ended && wasLost(ended) && ended.graceMs !== undefined && Date.now() < ended.at + ended.graceMs ? ended.at + ended.graceMs : undefined;
        if (keep > 0) {
          filteredArgs.splice(keep, 1);
          if (ended && wasLost(ended) && ended.graceMs !== undefined) {
            // Its connection is gone, so nobody can tell the extension. An `open` gives the tabs back, also after a `close`.
            endedSessions.set(namespacedSession, { ...ended, closed: false });
            if (closesAt === undefined) tabsNote = `[rech] this session was lost at ${clock(ended.at)} (${ended.detail}), so the extension can't be told to keep its tabs. One that is still open closes once nobody looks at it: to keep it, drag it out of the "closing" tab group.\n`;
          }
          if (closesAt !== undefined) {
            tabsNotAsAsked = true;
            tabsNote = `[rech] this session was lost at ${clock(ended!.at)} (${ended!.detail}), so the extension can't be told to keep its tabs: it closes them at ${clock(closesAt)}. To keep them, drag them out of the "closing" tab group, or take them back with \`rech open\`.\n`;
          } else if (!tabsNote) try { await keepSessionTabs({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir }); }
          catch (error) {
            tabsNote = `[rech] could not tell the extension to keep the tabs (${why(error)}); it may close them later. Drag them out of the "closing" tab group to keep them.\n`;
            log(`close: ${namespacedSession}: --keep-tabs: ${why(error)}`);
          }
        } else {
          try { closedTabs = await closeTabsOf(namespacedSession, runWorkDir); }
          catch (error) {
            tabsLeftOpen = true;
            tabsNote = `[rech] ${why(error)}; they may stay open\n`;
            log(`close: ${namespacedSession}: ${why(error)}`);
          }
          if (closedTabs?.total) log(`close: ${namespacedSession}: ${describeCloseTabs(closedTabs)}`);
          if (closedTabs && tabsLeft(closedTabs)) {
            tabsLeftOpen = true;
            tabsNote = `[rech] ${describeCloseTabs(closedTabs)}\n`;
          }
          // Nothing to close now, but the session was lost earlier and nobody closed its tabs.
          if (!closedTabs?.total && !tabsLeftOpen && extensionMode && TAB_POLICY !== "off" && ended && wasLost(ended)) {
            const lostNote = `[rech] this session was lost at ${clock(ended.at)} (${ended.detail})`;
            if (ended.graceMs === undefined) {
              tabsLeftOpen = true;
              tabsNote = `${lostNote}, and its tabs may still be open: ${whyTabsStay}. Close them in Chrome${TAB_GRACE_MS ? `, or with \`rech session leftovers --close\`. This needs the newer extension: if you have not updated it yet, run \`rech setup\`, then press Reload at chrome://extensions. That ends the rech sessions open in that profile` : ""}.\n`;
            } else if (closesAt !== undefined) {
              tabsNote = `${lostNote}. The extension, unless it was turned off, closes its tabs at ${clock(closesAt)}, or once nobody looks at them.\n`;
            }
          }
          // Remembered until it is opened again: what is still open, and that the old tabs are not wanted back.
          const isRetry = Date.now() - (unansweredOpens.get(namespacedSession) ?? 0) < RETRY_CLOSE_MS;
          if (ended && wasLost(ended) && ended.graceMs !== undefined) { if (!isRetry) forgetTabs(namespacedSession); }
          else if (!tabsLeftOpen) endedSessions.delete(namespacedSession);
        }
        sessionActivity.delete(namespacedSession);
        sessionBrowser.delete(namespacedSession);
        sessionEnded = true;
      } else if (isPlainDetach(filteredArgs) && !ended) {
        // It leaves the tabs to the user. Without a word, the extension would take the session for lost and close them.
        try { await keepSessionTabs({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir }); }
        catch (error) {
          const why = String(error instanceof Error ? error.message : error).split("\n")[0];
          tabsNote = `[rech] could not tell the extension to keep the tabs (${why}); it may close them later. Drag them out of the "closing" tab group to keep them.\n`;
          log(`detach: ${namespacedSession}: ${why}`);
        }
      }

      const commandStartedAt = Date.now();
      const runStartedAt = Date.now(); // downloads must be newer than this
      const sessionOption = `-s=${namespacedSession}`;
      const cliArgs = filteredArgs.includes("--") ? [sessionOption, ...filteredArgs] : [...filteredArgs, sessionOption];
      const answer = runCommand(cliArgs, commandTime(Date.now() - started), true);
      if (sessionEnded) void whileStopping(namespacedSession, { detail: "closed by command", tabsLeft: tabsLeftOpen }, () => answer.catch(() => {}));
      const { stderr: rawStderr, timedOut, downloaded, ...ran } = await answer;
      let { status, stdout } = ran;
      if (scoped) stdout = stdout.replaceAll(EVAL_GUARD, "");

      const configuredHandshakeTimeout = Number(childEnv.PWMCP_TEST_CONNECTION_TIMEOUT);
      const handshakeTimeoutMs = Number.isFinite(configuredHandshakeTimeout) && configuredHandshakeTimeout > 0
        ? configuredHandshakeTimeout
        : 30_000;
      const tccNote = explainExtensionNotFound(`${stdout}\n${rawStderr}`, chromeAccessProblem);
      let stderr = (tccNote ?? "") + inferSilentExtensionFailure({
        status,
        stdout,
        stderr: rawStderr,
        isOpenCommand: isOpenCmd,
        hasExtensionCredentials: !!(passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_ID && passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN),
        elapsedMs: Date.now() - commandStartedAt,
        handshakeTimeoutMs,
      });

      // Snapshots print every input's value, password fields included (e.g. ones Chrome
      // autofilled). Read the live password values and mask them before anything is logged,
      // returned or left on disk; the label-based pass catches what the scan misses.
      // Fails closed: a snapshot that can't be fully checked is withheld, not passed through.
      const rawOutput = `${stdout}\n${stderr}`; // artifact paths come from the unmasked text
      const onlyPage = status === 0 && showsPage(commandWordFirst(filteredArgs)[0]) && !prints && !/^### Snapshot/m.test(rawOutput);
      const snapshotOut = onlyPage || hasSnapshot(rawOutput);
      let withheld = "";
      if (snapshotOut) {
        try {
          for (const v of await passwordValuesOnSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir })) {
            if (secretMasker.add(v, Infinity)) secretSessions.add(namespacedSession);
          }
        } catch (error) {
          withheld = "could not check it for password values";
          log(`snapshot withheld: ${secretMasker.mask(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
        }
      }
      stdout = maskPasswordLines(secretMasker.mask(stdout));
      stderr = maskPasswordLines(secretMasker.mask(stderr));
      if (withheld) { stdout = withholdSnapshots(stdout, withheld, onlyPage); stderr = withholdSnapshots(stderr, withheld); }
      // Judged by what the CLI itself said, before the text is changed below.
      const relayAlive = !!closedTabs?.total || provesRelayAlive({ stdout, stderr });
      if (isOpenCmd && status !== 0 && /Extension connection timeout/i.test(rawOutput)) unansweredOpens.set(namespacedSession, Date.now());
      else unansweredOpens.delete(namespacedSession);
      isOpened = isOpenCmd && status === 0;
      if (isOpenCmd && extensionMode && (status === 0 || unansweredOpens.has(namespacedSession)))
        lastOpens.set(passthroughEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN!, { ok: status === 0, at: Date.now() });
      if (closedTabs?.total) {
        // Closing its last tab already ended the session, so the CLI found it gone.
        const json = filteredArgs.includes("--json") ? parseJsonObject(stdout) : undefined;
        if (json) stdout = `${JSON.stringify({ ...json, status: "closed", tabs: { closed: closedTabs.closed, left: tabsLeft(closedTabs) } }, null, 2)}\n`;
        else {
          stdout = stdout.replace(/^Browser '([^']*)' is not open\.?$/m, "Browser '$1' closed");
          stdout = `${stdout.replace(/\n*$/, "\n")}[rech] ${describeCloseTabs(closedTabs)}\n`;
        }
      }
      if ((tabsLeftOpen || tabsNotAsAsked) && status === 0) status = TABS_LEFT_EXIT;
      if (tabsLeftOpen && !closedTabs?.total) {
        // Not "is not open": clients answer that with how to open the session.
        const json = filteredArgs.includes("--json") ? parseJsonObject(stdout) : undefined;
        stdout = json ? `${JSON.stringify({ ...json, tabs: { closed: 0, left: null } }, null, 2)}\n`
          : stdout.replace(/^Browser '([^']*)' is not open\.?$/m, "Browser '$1' was already gone");
      }
      if (!sessionEnded) {
        if (relayAlive && !timedOut) {
          const isNew = !watches.has(namespacedSession);
          const watch = await watchOver(namespacedSession, extensionMode);
          if (watch && isNew && isOpenCmd && watch.tookBack) {
            log(`session ${namespacedSession} took back ${watch.tookBack} tab(s)`);
            const tabs = watch.tookBack === 1 ? "tab" : `${watch.tookBack} tabs`;
            tabsNote = ended && !wasLost(ended) ? `[rech] this session has the ${tabs} back that stayed open when it ended at ${clock(ended.at)}\n`
              : `[rech] this session was lost${ended ? ` at ${clock(ended.at)} (${ended.detail})` : ""}; it has its ${tabs} back\n`;
          }
          // An `open` that failed has no session: what is known about the last one still holds.
          if (watch) endedSessions.delete(namespacedSession);
        } else if (ended && !timedOut && !isOpenCmd) {
          tabsNote = `[rech] this session ended at ${clock(ended.at)}: ${ended.detail}\n`;
        }
      }
      // Its first page didn't open, and whoever asked for it often doesn't come back: the blank tab would stay for good.
      const itsWatch = watches.get(namespacedSession), tookBack = itsWatch && itsWatch !== "starting" && itsWatch.tookBack;
      if (isOpenCmd && filteredArgs[0] === "open" && status !== 0 && !isOpenNoUrl && !tookBack) {
        const nothingLoaded = async () => {
          const tabList = ["tab-list", sessionOption];
          const list = readCommand ? await runOnSession(tabList, namespacedSession, runWorkDir, 5_000, { aside: true }) : await runCli(tabList, runWorkDir, 5_000);
          return !!list && onlyBlankTabs(list.stdout);
        };
        const end = async () => await nothingLoaded() && await endSession(namespacedSession, "its first page did not open");
        // An address that is a download ends as ERR_ABORTED, and the file is still on its way.
        const isDownload = /net::ERR_ABORTED|Download is starting/.test(rawOutput), isCertain = /net::ERR_/.test(rawOutput);
        if (isCertain && !isDownload) {
          if (await end().catch(() => false)) tabsNote += "[rech] nothing had loaded, so the session and its blank tab are closed. `open` starts it again\n";
        } else if (!isDownload) {
          // After a timeout the page may still come, and whoever asked may go on with it.
          const since = Date.now();
          setTimeout(() => { if ((sessionActivity.get(namespacedSession) ?? Infinity) < since + 1_000) void end().catch(() => {}); }, BLANK_TAB_MS).unref();
        }
      }
      // A new session's tab comes to the front while it connects.
      if (foreground && status === 0 && filteredArgs[0] !== "open" && !prints) {
        try { await focusSession({ socketRoot: tmpSocketRoot(), session: namespacedSession, cwd: runWorkDir }); }
        catch (error) { tabsNote += `[rech] could not bring the tab to the front: ${secretMasker.mask(error instanceof Error ? error.message : String(error)).split("\n")[0]}\n`; }
      }
      if (openNote) stderr = openNote + stderr;
      if (tabsNote) stderr = tabsNote + stderr;
      log(`exit: ${status}${stdout.trim() ? ` | ${maskTyped(stdout.trim()).slice(0, 200)}` : ""}`);
      rec.url = pageUrlOf(rawOutput) ?? rec.url;

      // Relay self-heal (see notes at SESSION_CLOSE_TIMEOUTS). A command that RETURNS usually
      // proves the relay answered — but NOT when the CLI short-circuited locally without ever
      // reaching it (provesRelayAlive). Treating those as success reset the global streak on
      // every per-session heal, so WATCHDOG_TIMEOUTS could never be reached. See that helper.
      if (timedOut) {
        const ofSession = sessionTimeouts.get(namespacedSession) ?? new TimeoutStreak();
        sessionTimeouts.set(namespacedSession, ofSession);
        const streak = ofSession.add(started);
        timeouts.add(started);
        log(`timeout: session=${namespacedSession} sessionStreak=${streak} globalStreak=${timeouts.count}`);
        if (streak >= SESSION_CLOSE_TIMEOUTS) {
          log(`session ${namespacedSession} wedged (${streak} consecutive timeouts) — closing so the next command respawns a clean cliDaemon`);
          // Its tabs get a short try (a wedged relay often can't close them either), unless the
          // watchdog below is about to restart the daemon: then the close starts right away.
          if (timeouts.count >= WATCHDOG_TIMEOUTS) void cliClose(namespacedSession, runWorkDir);
          else void endSession(namespacedSession, "wedged", { timeoutMs: 5_000 });
          sessionTimeouts.delete(namespacedSession);
        }
        if (timeouts.count >= WATCHDOG_TIMEOUTS) {
          log(`relay wedged: ${timeouts.count} consecutive timeouts, no success between — exiting for oxmgr (--restart always) to respawn clean; extension WS will reconnect (Chrome untouched)`);
          setTimeout(() => process.exit(1), 100); // brief delay to flush this response
        }
      } else if (relayAlive) {
        timeouts = new TimeoutStreak();
        sessionTimeouts.delete(namespacedSession);
      } else {
        // Returned, but proved nothing about the relay (local short-circuit). Leave BOTH
        // streaks untouched: not a timeout, so don't punish it — but don't let it forgive
        // the timeouts that came before, which is the bug this branch exists to fix.
        log(`inconclusive: session=${namespacedSession} did not reach the relay — streaks kept (globalStreak=${timeouts.count})`);
      }

      // Detect files mentioned in output
      const filePattern = /[\w./-]+\.(?:png|jpe?g|pdf|json|ya?ml)\b/gi;
      const mentionedFiles = [...new Set([...rawOutput.matchAll(filePattern)].map((m) => m[0]))];
      const outputFiles = new Set<string>();
      for (const f of mentionedFiles) {
        if (!isUnderDir(runWorkDir, f)) continue;
        // Forward-slash for the wire: join() would use "\" on the Windows daemon, which
        // a POSIX client can't treat as a separator (it builds a literal-backslash path).
        for (const path of [f, ...[".playwright-cli", ".playwright-cli-multi-tab"].map(subdir => `${subdir}/${f.split("/").pop()!}`)]) {
          if (!await file(join(runWorkDir, path)).exists()) continue;
          if (!wasFetched(join(runWorkDir, path))) outputFiles.add(path);
          break;
        }
      }

      // Browser downloads, whatever their type: forwarded to the client and logged. The session says which ones
      // nobody has got yet, however long ago they arrived. One that is older than that only has the text.
      const toDelete = new Set<string>(), realWorkDir = realpathSync(runWorkDir);
      const arrived: (DownloadedFile & { isText?: true })[] = [...lateDownloads, ...downloaded
        ?? reportedDownloads(rawOutput).filter(({ rel }) => isUnderDir(runWorkDir, rel)).map(({ name, rel }) => ({ name, path: resolve(runWorkDir, rel), isText: true as const }))];
      for (const { name, path, isText } of arrived) {
        if (!existsSync(path)) continue;
        // Only a regular file really inside the work dir: never follow a link to delete elsewhere.
        const real = realpathSync(path);
        if (!isUnderDir(realWorkDir, real) || !lstatSync(real).isFile()) continue;
        // Written during this command: an older file named by a replayed line is left alone.
        if (isText && statSync(real).mtimeMs < runStartedAt - 2000) continue;
        const f = relative(realWorkDir, real).replaceAll("\\", "/");
        outputFiles.add(f);
        const hash = createHash("sha256");
        let size = 0;
        for await (const chunk of file(real).stream()) { hash.update(chunk); size += chunk.byteLength; }
        const keep = listener.keepDownloads === true;
        log(`download: ${JSON.stringify({ listener: listener.name, name: name.slice(0, 256), size, sha256: hash.digest("hex"), kept: keep })}`);
        if (!keep) toDelete.add(real);
      }

      // A file the command was told to write (`snapshot --filename=x.yml`) is its own artifact too.
      const ownFilenames = filteredArgs.flatMap((a, i) => a.startsWith("--filename=") ? [a.slice(11)] : a === "--filename" && filteredArgs[i + 1] ? [filteredArgs[i + 1]!] : []);
      // Snapshot files echo input values: scrub them on disk too, not only on download. Only
      // files this command wrote (a page can merely mention an existing file's name). One that
      // can't be checked or scrubbed is deleted, or, failing that, never served.
      // The command's own --filename targets count even when the output doesn't name them.
      const ownTargets = ownFilenames.filter(n => isUnderDir(runWorkDir, n) && existsSync(join(runWorkDir, n)));
      const checked = new Map<string, string>(); // as checkedFiles
      if (snapshotOut || secretMasker.active || ownTargets.length) for (const f of [...new Set([...outputFiles, ...ownTargets])]) {
        const ownFile = ownFilenames.some(n => resolve(runWorkDir, n) === resolve(runWorkDir, f));
        if (!ownFile && !CLI_TEXT_ARTIFACT.test(f.replaceAll("\\", "/"))) continue;
        const path = join(runWorkDir, f);
        let mtimeMs = 0;
        try { mtimeMs = statSync(path).mtimeMs; } catch { continue; }
        if (mtimeMs < commandStartedAt - 1000) continue;
        try {
          // Unchecked: withhold every snapshot file, and anything the command was told to write.
          if (withheld && (ownFile || /\.ya?ml$/i.test(f))) throw new Error("withheld");
          const stamp = stampOf(path);
          // Text vs binary by content, not name: `snapshot --filename=x.png` writes text.
          const bytes = new Uint8Array(await file(path).arrayBuffer());
          if (bytes.subarray(0, 8192).includes(0)) continue; // binary (e.g. a screenshot)
          const text = new TextDecoder().decode(bytes);
          const masked = maskPasswordLines(secretMasker.mask(text));
          if (masked !== text) await Bun.write(path, masked);
          if (snapshotOut) checked.set(realpathSync(path), masked === text ? stamp : stampOf(path));
        } catch {
          try { unlinkSync(path); } catch { try { deniedFiles.add(realpathSync(path)); } catch {} }
          outputFiles.delete(f);
        }
      }

      // Also when nobody fetches it. Only now, as a secret in it may have been masked above.
      for (const real of toDelete) if (existsSync(real)) deleteDownloadIn(real, DOWNLOAD_PICKUP_MS);

      // With another command in flight in this session, the file may be that one's.
      if (checked.size && (sessionBusy.get(namespacedSession) ?? 0) <= 1) {
        for (const real of await ownFilesOf({ socketRoot: tmpSocketRoot(), session: namespacedSession }, [...checked.keys()])) checkedFiles.set(real, checked.get(real)!);
      }
      while (checkedFiles.size > 1000) checkedFiles.delete(checkedFiles.keys().next().value!);

      const rebrand = (s: string) => s.replaceAll("npx playwright-cli", "rech");
      return Response.json({
        status,
        stdout: rebrand(stdout),
        stderr: rebrand(stderr),
        ...(startOnly && tookBack === 0 && status === 0 ? { startedAtUrl: true } : {}),
        // Normalize any platform separators to "/" so relative paths are portable across
        // a cross-OS daemon↔client (e.g. Windows daemon serving a Linux container client).
        files: [...outputFiles].map((p) => (outputPrefix + p).replaceAll("\\", "/")),
        ...(closedTabs ? { tabs: { closed: closedTabs.closed, left: tabsLeft(closedTabs) } } : {}),
      });
      })();
      const res = await versioned(await onlyFromWebsites(answer));
      await recordRun(rec, res, started, maskTyped);
      return res;
      } catch (error) {
        audit({ ...rec, result: "error", reason: maskTyped(error instanceof Error ? error.message : String(error)).split("\n")[0], ms: Date.now() - started });
        throw error;
      } finally {
        runsInFlight.delete(running); runDone();
        placedHere?.done(unansweredOpens.has(rec.session!), isOpened);
        endTurn?.();
        if (busySession) {
          const n = (sessionBusy.get(busySession) ?? 1) - 1;
          if (n > 0) sessionBusy.set(busySession, n); else sessionBusy.delete(busySession);
          // Idle counts from the end of the last command. Set again even when a reap ended the
          // session meanwhile: this command may have opened a new one.
          if (!sessionEnded) sessionActivity.set(busySession, Date.now());
        }
      }
  };
  // Every /run answer says which rechrome answered it (peer-version.ts), so a CLI of another
  // version can say how to bring the two in line.
  const versioned = async (res: Response): Promise<Response> => {
    if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;
    const body = await res.clone().json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) return res;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return Response.json({ ...body, ...ownFields() }, { status: res.status, headers });
  };
  // A client newer than this daemon: on this machine, rechrome was updated and the daemon not yet
  // restarted; from elsewhere, this machine's rechrome is behind. Said once per version in the log.
  const newerClients = new Set<string>();
  const noteClientVersion = (client: { version?: string; protocol?: number }, local: boolean) => {
    const key = `${local}:${client.version}`;
    if (!client.version || newerClients.has(key) || versionOrder(client, ownVersion) <= 0) return;
    newerClients.add(key);
    const protocols = client.protocol !== undefined && client.protocol !== PROTOCOL ? `, protocol ${PROTOCOL} against its ${client.protocol}` : "";
    const next = nextVersion();
    log(next && (compareVersions(next, client.version) ?? -1) >= 0 ? `rechrome ${next} is installed; this daemon (${ownVersion}) starts it as soon as nobody uses it`
      : local ? `a rech on this machine runs rechrome ${client.version}, newer than this daemon (${ownVersion}${protocols}): restart the daemon to run the version installed here (Chrome is not touched)`
      : `a client runs rechrome ${client.version}, newer than this daemon (${ownVersion}${protocols}): update rechrome here (rech upgrade), then restart the daemon (Chrome is not touched)`);
  };
  /** Write a command's audit entry from its answer: ok, error (with the first line of why) or refused. */
  const recordRun = async (rec: NewAuditEntry, res: Response, started: number, maskTyped: (text: string) => string) => {
    const reply = await res.clone().json().catch(() => null) as { status?: number; stdout?: string; stderr?: string; error?: string; files?: string[]; computer?: string } | null;
    const failed = reply?.status !== 0 || /^### Error\b/m.test(reply?.stdout ?? "");
    const result = rec.result ?? (res.status === 401 || res.status === 403 ? "refused" : failed ? "error" : "ok");
    // Some failures come back on stdout only ("The browser '…' is not open"): use its first line,
    // but never from a ### section (they echo the code that ran, typed text included).
    const plain = (reply?.stdout ?? "").trimStart();
    // What another computer said stands behind this one's own lines (`told` in computers.ts).
    const stderr = (reply?.stderr ?? "").replace(reply?.computer ? new RegExp(`^[^]*?^\\[rech\\] on ${reply.computer}:?\n`, "m") : "", "");
    const why = result === "ok" ? undefined : whyOf(`${reply?.error ?? ""}\n${stderr}\n${/^### Error\b/m.test(reply?.stdout ?? "") ? reply!.stdout!.slice(reply!.stdout!.search(/^### Error\b/m)) : ""}`)
      ?? (plain && !plain.startsWith("###") ? whyOf(plain.split("\n")[0]!) : undefined);
    const files = reply?.files?.map(f => f.split("/").pop()!).filter(Boolean);
    audit({ ...rec, result, ...(why ? { reason: maskTyped(why) } : {}), ...(files?.length ? { files } : {}), ms: Date.now() - started });
  };

  // WebRTC: the same handler, reached over an encrypted DataChannel. Each request carries the
  // bearer of the credential whose room it came in on, so share checks apply unchanged.
  // Each WebRTC listener is its own transport: a share is checked against the one its room is on.
  const webrtcKey = randomBytes(24).toString("base64url");
  const webrtcListeners = new Map<string, Listener>();
  const webrtcListener = (name = WEBRTC): Listener => {
    let l = webrtcListeners.get(name);
    if (!l) webrtcListeners.set(name, l = { name, host: "webrtc", port: 0, key: webrtcKey, profiles: [] });
    return l;
  };
  const webrtc = new WebrtcHost(async (req, token, listenerName) => {
    const headers = new Headers(req.headers);
    headers.set("Authorization", `Bearer ${bearerOf(token)}`);
    return tracked(req, "webrtc", () => handle(new Request(req, { headers }), webrtcListener(listenerName), () => "webrtc"));
  }, log, versionFields(ownVersion));

  // ---- admin access (admin.ts): the hosted settings page, on its own sockets and rooms ----------
  // Nothing here goes through handle(): an admin socket or room answers /api/* and nothing else,
  // and only to an admin key. Share credentials and listener keys are unknown here.
  const localManagement = () => [...policies.values()].find(l => l.profiles === "*" && isLoopback(l.host));
  const adminSeen = new Map<string, number>();
  const noteAdminUse = (cred: AdminCredential) => {
    if (cred.kind !== "browser") return;
    const now = Date.now();
    if (now - (adminSeen.get(cred.grant.id) ?? cred.browser.lastSeen ?? 0) < 10 * 60_000) return;
    adminSeen.set(cred.grant.id, now);
    void updateAdmin(c => { const g = c.grants.find(x => x.id === cred.grant.id); if (g?.browser) g.browser.lastSeen = now; })
      .catch(error => log(`could not record admin use: ${error}`));
  };
  const adminHandle = async (req: Request, via: { name: string; prefix?: string; host?: string }, rtcToken?: string, socketAddr?: string): Promise<Response> => {
    const peer = (): Pick<NewAuditEntry, "listener" | "transport" | "addr"> => ({
      listener: via.name, transport: rtcToken ? "webrtc" : transportOf(via.host ?? "", socketAddr, req.headers), ...(!rtcToken && socketAddr ? { addr: socketAddr } : {}),
    });
    const origin = req.headers.get("origin");
    const cors = origin && originAllowed(origin, admin) ? corsHeaders(origin, req) : undefined;
    const reply = (res: Response) => { if (cors) for (const [k, v] of Object.entries(cors)) res.headers.set(k, v); res.headers.set("cache-control", "no-store"); return res; };
    // A page from anywhere else is refused even with a key: only the settings page drives this.
    if (origin && !cors) return new Response(`rech admin: pages from ${origin} may not use this. To allow one, add it to "origins" in ~/.rechrome/admin.json.\n`, { status: 403 });
    if (req.method === "OPTIONS") return reply(new Response(null, { status: 204 }));
    let path = new URL(req.url).pathname;
    const prefix = normalizeAdminPrefix(via.prefix);
    if (prefix !== "/" && path.startsWith(prefix)) path = "/" + path.slice(prefix.length);
    if (!path.startsWith("/api/")) return reply(new Response("rech admin: nothing here; this address only serves the settings API (/api/)\n", { status: 404 }));
    const presented = rtcToken ? bearerOf(rtcToken) : req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const cred = adminCredentialForBearer(admin, presented);
    if (!cred) return reply(Response.json({ error: "Not an admin key for this machine: it was revoked or removed, or it belongs to another machine." }, { status: 401 }));
    const route = path === "/api/redeem" ? "redeem" : "api";
    const denial = authorizeAdmin(cred, route);
    if (denial) return reply(Response.json({ error: denial.message }, { status: denial.status }));
    if (route === "redeem") {
      if (req.method !== "POST") return reply(Response.json({ error: "Redeem with POST." }, { status: 405 }));
      const { name } = await req.json().catch(() => ({})) as { name?: string };
      try {
        const redeemed = await updateAdmin(c => redeemGrant(c, cred.grant.id, String(name ?? "")), undefined, { by: { kind: "invite" }, extra: peer() });
        // Open the browser key's room now, not on the next 1 s reload: the page uses it right away.
        await reloadAdmin().catch(error => log(`admin.json reload rejected: ${error}`));
        log(`admin link ${redeemed.grant.label} opened by ${redeemed.name} via ${via.name}`);
        return reply(Response.json({ token: redeemed.token, id: redeemed.grant.id, label: redeemed.grant.label, host: hostname().replace(/\.local$/, ""), machine: admin.machine ?? null, ...versionFields(ownVersion) }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A second use of a single-use admin link: the link leaked.
        audit({ kind: "admin", event: "link-refused", ...peer(), auth: "admin", admin: { id: cred.grant.id, label: cred.grant.label }, result: "refused", reason: message });
        return reply(Response.json({ error: message }, { status: 403 }));
      }
    }
    noteAdminUse(cred);
    const management = localManagement();
    if (!management) return reply(Response.json({ error: "This machine has no local management listener; run rech setup on it." }, { status: 503 }));
    const res = await handleManageApi(req, path, manageCtx(management, { kind: "admin", grant: cred.grant.id }));
    // Every change an admin key makes (reads are not recorded): who, from which key, and how it went.
    if (req.method !== "GET" && req.method !== "HEAD") {
      const answer = res.ok ? null : await res.clone().json().catch(() => null) as { error?: string } | null;
      audit({
        kind: "admin", event: "api", ...peer(), auth: "admin",
        admin: { id: cred.grant.id, label: cred.grant.label, ...(cred.kind === "browser" ? { name: cred.browser.name } : {}) },
        detail: `${req.method} ${path.slice(0, 200)}`, result: res.ok ? "ok" : res.status === 401 || res.status === 403 ? "refused" : "error",
        ...(answer?.error ? { reason: whyOf(answer.error) } : {}),
      });
    }
    return reply(res);
  };
  const adminRtc = new WebrtcHost((req, token, listenerName) => tracked(req, "webrtc", () => adminHandle(req, { name: listenerName ?? "webrtc" }, token)), log, versionFields(ownVersion));
  const adminServers = new Map<string, { server: ReturnType<typeof Bun.serve>; transport: AdminHttp }>();
  const adminBindErrors = new Map<string, string>();
  const adminAddress = (t: AdminHttp) => `${t.host.includes(":") ? `[${t.host}]` : t.host}:${t.port}`;
  const reconcileAdmin = () => {
    const wanted = new Map(admin.transports.filter((t): t is AdminHttp => t.kind === "http").map(t => [adminAddress(t), t]));
    for (const [address, entry] of adminServers) {
      if (!wanted.has(address)) { entry.server.stop(false); adminServers.delete(address); log(`admin: stopped serving ${address}`); }
    }
    for (const [address, transport] of wanted) {
      const live = adminServers.get(address);
      if (live) { live.transport = transport; continue; }
      try {
        if (servers.has(address)) throw new Error("a listener already uses this address");
        const unsafe = adminHttpProblem(transport.host);
        if (unsafe) throw new Error(unsafe);
        const entry = { transport } as { server: ReturnType<typeof Bun.serve>; transport: AdminHttp };
        entry.server = Bun.serve({
          hostname: transport.host, port: transport.port,
          error(err) { log(`admin: unhandled error: ${err.message}`); return Response.json({ error: err.message }, { status: 500 }); },
          fetch: (req, server) => {
            const addr = server.requestIP(req)?.address;
            return tracked(req, transportOf(entry.transport.host ?? "", addr, req.headers), () => adminHandle(req, entry.transport, undefined, addr));
          },
        });
        adminServers.set(address, entry);
        adminBindErrors.delete(address);
        log(`admin: settings API on ${address} (${transport.name})`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (adminBindErrors.get(address) !== message) log(`admin: can't serve "${transport.name}" on ${address}: ${message}`);
        adminBindErrors.set(address, message);
      }
    }
  };
  let appliedAdmin = "";
  const reloadAdmin = async () => {
    const next = await readAdmin();
    const now = Date.now();
    // Expiry is time-based: fold "live right now" into the fingerprint, as for shares.
    const fingerprint = JSON.stringify(next) + JSON.stringify(next.grants.map(g => [!!grantProblem(g, now), !!(g.inviteExpiresAt && now >= g.inviteExpiresAt)]));
    const unbound = next.transports.some(t => t.kind === "http" && !adminServers.has(adminAddress(t)));
    if (fingerprint === appliedAdmin && !unbound) return;
    admin = next;
    appliedAdmin = fingerprint;
    reconcileAdmin();
    const rtc = next.transports.flatMap(t => t.kind === "webrtc" ? [t] : []);
    const rooms = adminRtcCredentials(next, now).flatMap(c => rtc.map(t => ({
      token: c.token, signal: t.signal, listener: t.name, ...(t.ice?.length ? { ice: t.ice } : {}),
      label: `admin ${c.grant.label}${c.kind === "invite" ? " (link)" : ""} via ${t.name}`,
    })));
    adminRtc.sync(rooms);
  };

  const startServer = (initial: Listener, reusePort = false) => Bun.serve({
    hostname: initial.host,
    port: initial.port,
    // reusePort is used only as a last-resort fallback (see bindAtStartup below): if an orphaned
    // holder can't be killed, binding with SO_REUSEADDR keeps serve up (degraded, port-shared)
    // instead of crash-looping on EADDRINUSE. The normal path binds a clean, exclusive socket.
    reusePort,
    tls,
    // Another computer of the owner's asks every 30 s how busy this one is. With Bun's 10 s it would have to connect anew
    // each time, and count as further away than it is.
    idleTimeout: 120,
    error(err) {
      log(`unhandled error: ${err.message}`);
      return Response.json({ status: 1, stdout: "", stderr: err.message }, { status: 500 });
    },
    async fetch(req, server) {
      // Bun 1.4 does not apply the idle limit to a POST with a body, but don't rely on that: a /run can take longer (`record --seconds 60`, a slow page). Allow it longer
      // than the client waits (70 s + a recording's length). A text file may wait for commands in flight.
      if (req.method === "POST" || req.url.includes("/files/")) server.timeout(req, RUN_IDLE_SECONDS);
      const listener = policies.get(listenerAddress(initial));
      if (!listener) return new Response("Listener removed", { status: 403 });
      const addr = server.requestIP(req)?.address;
      return tracked(req, transportOf(listener.host, addr, req.headers), () => handle(req, listener, () => `${req.headers.get("x-forwarded-for") || addr || "unknown"}`, () => addr));
    },
  });

  // A leaked listening-socket handle in an orphaned cliDaemon can keep a port in LISTEN after a
  // prior serve exits: Bun.serve creates the socket inheritable and Bun.spawn sweeps it into the
  // detached daemon grandchild via bInheritHandles, so the socket outlives its creating serve.
  // netstat then attributes the port to the now-dead *creator*, not the live holder, so we can't
  // map port -> killable PID — freeStalePort kills the orphan by its cliDaemon signature instead.
  // Startup only: a freshly-starting serve owns no live sessions, so clearing stale holders is
  // safe. Hot reloads never kill anything (see reconcile). As an absolute last resort, bind with
  // reusePort so a holder we genuinely can't kill degrades to "up but sharing the port" rather
  // than a permanent EADDRINUSE crash-loop.
  const isEaddrInUse = (e: any) => String(e?.code ?? e?.message ?? "").includes("EADDRINUSE");
  const MAX_BIND_ATTEMPTS = 4;
  const bindAtStartup = async (listener: Listener) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return startServer(listener);
      } catch (e: any) {
        if (!isEaddrInUse(e)) throw e;
        // Something answers at this exact address: a live server (never killed, never port-shared).
        if (await answersAt(listener.host, listener.port)) {
          throw new Error(`Port ${listener.port} already has a live server. Run rech status to inspect it. To move rechrome into this Terminal, first stop its managed daemon (oxmgr stop rechrome, or pm2 stop rechrome), then run rech serve again. Chrome does not need to be restarted.`);
        }
        if (attempt === MAX_BIND_ATTEMPTS) {
          log(`port ${listener.port} still held after ${attempt - 1} cleanup attempts — binding with reusePort (last resort)`);
          return startServer(listener, true);
        }
        log(`port ${listener.port} in use — clearing stale daemon holders and retrying (attempt ${attempt}/${MAX_BIND_ATTEMPTS - 1})`);
        await freeStalePort(listener.port, listener.host);
      }
    }
  };

  // Stage all new sockets before changing policy. Bind failure leaves existing
  // listeners and browser sessions intact; never kill a process holding another port
  // once serving (stale-holder recovery runs only at startup).
  const reconcile = async (listeners: Listener[], startup = false) => {
    const staged = new Map<string, ReturnType<typeof Bun.serve>>();
    try {
      for (const listener of listeners) {
        const address = listenerAddress(listener);
        if (!servers.has(address)) staged.set(address, startup ? await bindAtStartup(listener) : startServer(listener));
      }
    } catch (error) {
      for (const server of staged.values()) server.stop(true);
      throw error;
    }
    policies.clear();
    for (const listener of listeners) policies.set(listenerAddress(listener), listener);
    for (const [address, server] of staged) { servers.set(address, server); log(`listening on ${address}`); }
    for (const [address, server] of servers) {
      if (!policies.has(address)) { server.stop(false); servers.delete(address); log(`listener removed: ${address}`); }
    }
  };
  let applied = "";
  let configured = false;
  const reload = async (startup = false) => {
    const config = await readListeners();
    if (!config && configured) throw new Error("listeners.json disappeared; refusing to restore unrestricted legacy access");
    const listeners = config?.listeners ?? [legacy];
    const fingerprint = JSON.stringify(listeners);
    if (applied === fingerprint) return;
    await reconcile(listeners, startup);
    configured ||= !!config;
    applied = fingerprint;
  };
  // Shares change independently of listeners (redeem, approve, revoke); a bad shares.json keeps
  // the previous one, like listeners.json.
  let appliedShares = "";
  const expiryNoted = new Set<string>();
  const reloadShares = async () => {
    const next = await readShares();
    const listenerConfig = await readListeners().catch(() => null);
    // Expiry is time-based: fold "what is live right now" into the fingerprint so an expiring
    // share or invite closes its rooms and sessions without anyone touching the file.
    const now = Date.now();
    const fingerprint = JSON.stringify(next) + JSON.stringify(listenerConfig?.rtcListeners ?? []) + JSON.stringify(next.shares.map(s => [!!shareProblem(s, now), !!(s.inviteExpiresAt && now >= s.inviteExpiresAt)]));
    if (fingerprint === appliedShares) return;
    // A share that runs out is a lifecycle event nobody makes: record it when it happens (and, at
    // startup, one that ran out since the trail last heard anything, while the daemon was down).
    const since = appliedShares ? -Infinity : lastAuditTime() ?? Infinity;
    for (const s of next.shares) {
      if (!s.expiresAt || now < s.expiresAt || s.revokedAt) { expiryNoted.delete(s.id); continue; }
      if (expiryNoted.has(s.id)) continue;
      expiryNoted.add(s.id);
      if (s.expiresAt > since)
        audit({ kind: "share", event: "expired", share: { id: s.id, label: s.label }, by: { kind: "daemon" }, detail: `expired ${new Date(s.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC` });
    }
    const allowed = new Set(next.shares.filter(s => !shareProblem(s, now)).flatMap(s => s.devices.map(d => `share:${s.id}:${d.id}`)));
    const dropped = [...sessionOwners.entries()].filter(([, o]) => o.owner.startsWith("share:") && !allowed.has(o.owner));
    shares = next;
    appliedShares = fingerprint;
    // A revoked share or a removed device loses its browser sessions too.
    for (const [session, o] of dropped) {
      sessionOwners.delete(session);
      void endSession(session, `${o.label}'s share was revoked or its device removed`);
    }
    // One room per share credential on each WebRTC listener the share names.
    const creds = webrtcCredentials(next, now, rtcListeners(listenerConfig).map(l => l.name));
    const rooms = creds.flatMap(c => shareRtcListeners(c.share, listenerConfig).map(l => ({
      token: c.token, signal: l.signal, listener: l.name, ...(l.ice?.length ? { ice: l.ice } : {}), ...(c.share.revokedAt ? { ended: true as const } : {}),
      label: `${c.kind === "device" ? `${c.share.label}/${c.device.name}` : `${c.share.label} (invite)`} via ${l.name}`,
    })));
    webrtc.sync(rooms);
    if (rooms.length || webrtc.size) log(`webrtc: listening for ${creds.length} share credential(s) in ${rooms.length} room(s)`);
  };
  await reload(true);
  // The extensions' standing links. Without them, sessions open through the connect page. Not before the listeners: a
  // second daemon, which finds their port taken, must not move the links to a port of its own.
  try {
    const port = linkPort(process.env.RECH_LINK_PORT);
    if (port !== false) {
      const started = new ExtensionLinks({ file: join(RECH_DIR, "extension-link.json"), tokens: async () => Object.values(await readTokenRegistry()).map(e => e.token).filter(Boolean), log });
      started.start(port);
      links = started;
    }
  } catch (error) { log(`extension link: off (${error instanceof Error ? error.message : error})`); }
  endRestart(); // commands on this machine may have been waiting for it
  /** Else the computers at the other end go on sending into dead connections for half a minute. */
  const hangUp = async (): Promise<void> => {
    if (!webrtc.size && !adminRtc.size) return;
    webrtc.stop();
    adminRtc.stop();
    await Bun.sleep(300);
  };
  process.once("exit", deleteFetched);
  // Not SIGHUP or SIGINT: a handler would undo that `nohup`, or a script that starts it with `&`, has them ignored.
  process.once("SIGTERM", () => {
    isEnding = true;
    void hangUp().finally(() => {
      deleteFetched();
      process.kill(process.pid, "SIGTERM");
      setTimeout(() => process.exit(143), 1000); // the first process of a container doesn't end by a signal
    });
  });
  await reloadShares().catch(error => log(`shares.json rejected: ${error}`));
  await reloadAdmin().catch(error => log(`admin.json rejected: ${error}`));
  let adminError = "";
  let reloading = false;
  let lastError = "";
  setInterval(async () => {
    if (reloading) return;
    reloading = true;
    // Independent: a broken listeners.json must not freeze revocations (and vice versa).
    try { await reloadShares(); } catch (error) { log(`shares.json reload rejected; previous shares retained: ${error}`); }
    try { await reloadAdmin(); adminError = ""; }
    catch (error) { if (String(error) !== adminError) log(`admin.json reload rejected; previous admin access retained: ${error}`); adminError = String(error); }
    try { reloadComputers(); } catch (error) { log(`computers: ${error instanceof Error ? error.message : error}`); }
    measureIfNeeded();
    try { await reload(); lastError = ""; }
    catch (error) {
      const message = String(error);
      if (message !== lastError) log(`listener reload rejected; previous configuration retained: ${message}`);
      lastError = message;
    } finally { reloading = false; }
  }, 1000);
  log("Connection credentials remain in local configuration; listener changes reload automatically");
  // Keep Tailscale Serve routes on the listeners' current ports: right away, after every listener
  // change, and every few minutes (routes can be edited by hand). Each finding is logged once.
  let checkedFor = "", lastReport = "", lastCheck = 0, checking = false;
  setInterval(async () => {
    if (checking || (applied === checkedFor && Date.now() - lastCheck < 5 * 60_000)) return;
    checking = true;
    try {
      const listeners = JSON.parse(applied || "[]") as Listener[];
      const lines = await checkTailscaleServe(listeners);
      const report = lines.join("\n");
      if (report && report !== lastReport) for (const line of lines) log(line);
      lastReport = report; checkedFor = applied; lastCheck = Date.now();
    } catch (error) { log(`tailscale serve health check failed: ${error}`); }
    finally { checking = false; }
  }, 2000);
  // Updates (README "Updates"): hourly, the day's check is started detached when it is due (at
  // level auto it installs the new version), and a newer rechrome, available or installed, goes to
  // the log once.
  watchUpdates({ pkg: "rechrome", tool: "rechrome", from: import.meta.url, level: "auto", onNotice: notice => log(notice.replaceAll("\n", " ")) });
  // At level auto, the extension follows the running version, and a supervised daemon the installed one. Sessions and Chrome
  // live on.
  const root = packageRoot(import.meta.url, "rechrome");
  if (updateLevel("rechrome", "auto") !== "auto" || !root || !installedCopy(root)) return;
  if (links && !/^(off|no|false|0)$/i.test(process.env.RECH_EXTENSION_UPDATE?.trim() ?? "")) {
    const itsLinks = links;
    const profiles = async () => {
      const chrome = await findChromeUserDataDir() ?? "", found = new Map<string, ExtensionProfile>();
      for (const [name, { token, profileDir, userDataDir, loadExtension }] of Object.entries(await readTokenRegistry())) {
        // An extension from the command line doesn't come back from a reload. A profile may be registered under two names.
        if (!loadExtension && !found.has(token)) found.set(token, { name, token, folder: join(userDataDir || chrome, profileDir) });
      }
      return [...found.values()];
    };
    const mayComeBack = TAB_POLICY !== "off" && TAB_GRACE_MS >= 20_000; // MIN_GRACE_MS in the fork's cdpRelay.ts
    const openSession = (session: string, watch: SessionWatch): OpenSession => {
      const target = { socketRoot: tmpSocketRoot(), session };
      let timesBack = 0;
      const isMoved = !!watch.comesBack && watch.comesBack.opener !== itsLinks.opener;
      return {
        session, id: isMoved ? undefined : watch.comesBack?.session, lastUse: sessionActivity.get(session) ?? 0,
        whyLost: isMoved ? "this daemon has another port than when it was opened" : mayComeBack ? "its process is from an older rechrome" : "its tabs don't wait for it (RECH_TAB_GRACE, RECH_CLOSE_TABS)",
        isBusy: (sessionBusy.get(session) ?? 0) > 0 || recordings.has(session) || ending.has(session) || audioHandler.isInUse(new Set([session])),
        hold: (ms, evenIfLost) => { timesBack = watch.timesBack; return holdSession(target, ms, evenIfLost); },
        release: () => releaseSession(target),
        isBack: async () => {
          for (const end = Date.now() + 50_000; watch.timesBack === timesBack; await Bun.sleep(100)) if (watches.get(session) !== watch || Date.now() > end) return false;
          return true;
        },
      };
    };
    const watched = () => [...watches].flatMap(([session, watch]) => watch !== "starting" && watch.inExtension ? [{ session, watch }] : []);
    const update = extensionUpdate = new ExtensionUpdate({
      shipped: BUNDLED_EXTENSION_DIST_DIR, installed: EXTENSION_DIST_DIR, sync: syncExtensionDist, isComplete: () => versionAt(root) === ownVersion,
      links: itsLinks, profiles, log, idleMs: Number(process.env.RECH_EXTENSION_IDLE_MS) || undefined,
      sessions: ({ token }) => {
        for (const s of liveSessions()) if (!watches.has(s)) void watchOver(s); // it was too busy to answer, or is gone
        return watched().filter(({ session, watch }) => (watch.comesBack?.link ?? sessionOwners.get(session)?.link) === itsLinks.idOf(token)).map(({ session, watch }) => openSession(session, watch));
      },
      ofUnknownProfile: () => watched().filter(({ session, watch }) => !watch.comesBack && !sessionOwners.get(session)?.link).map(({ session }) => session),
    });
    setInterval(() => void update.check(), Number(process.env.RECH_EXTENSION_POLL_MS) || 30_000);
  }
  if (!managed) return;
  let supervisor!: Exclude<Awaited<ReturnType<typeof supervisorRestart>>, string>;
  nextVersion = restartWhenQuiet({
    running: ownVersion, installed: () => versionAt(root), inTheWay, log, everyMs: Number(process.env.RECH_RESTART_POLL_MS) || 10_000,
    trial: async version => {
      const found = await supervisorRestart(startPpid, root);
      if (typeof found === "string") return found;
      supervisor = found;
      return trialStart(process.argv, version);
    },
    restart: async version => {
      const { key, sealed, isCurrent } = secretMasker.seal(), live = [...liveSessions()], sessions: string[] = [];
      // In every session: a page can also show a secret that was typed in another one, which may be closed by now.
      if (secretMasker.active) await Promise.all(live.filter(canKeepSealed).map(async session => {
        if (await keptInSession({ socketRoot: tmpSocketRoot(), session }, sealed) === sealed) sessions.push(session);
      }));
      const isLost = secretMasker.active && !sessions.length;
      if (isLost && live.some(s => secretSessions.has(s) || canKeepSealed(s))) return "no session answers that could keep the secrets for the next daemon";
      noteRestart({ sessions: knownSessions(), ...(sessions.length ? { secrets: { key, sessions } } : {}) } satisfies RestartNote);
      try {
        await Bun.sleep(1000); // for commands that have just looked for the note
        if (inTheWay() || !isCurrent()) return;
        log(`restarting to run rechrome ${version} (this is ${ownVersion}): ${supervisor.command}`);
        if (isLost) log("no session is open that could keep the secrets masked in answers so far: from now on they are not masked any more");
        isEnding = true;
        await hangUp();
        // Normally this process ends here. Commands on this machine wait as long as the note is there.
        const problem = await Promise.race([supervisor.run(), Bun.sleep(40_000).then(() => "did not restart it")]);
        return `${supervisor.command} ${problem}`;
      } finally {
        endRestart();
        if (isEnding) appliedShares = appliedAdmin = ""; // opens the connections again
        isEnding = false;
      }
    },
  });
}
