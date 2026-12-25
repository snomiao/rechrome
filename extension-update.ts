// Keeps the extension up to date without the user. Chrome goes on running the worker it has loaded until somebody presses
// Reload, in every profile and for every new version. The extension has a link to this daemon (extension-link.ts), and
// reloads itself when it is told to.
//
// 1. The files: ~/.rechrome/extension gets the ones that came with this rechrome, never older ones. The copy from before
//    stays beside it.
// 2. The workers: one profile after the other, as soon as nobody needs its sessions. A reload ends every connection in the
//    profile, so the daemon opens the sessions again right after it. Their tabs wait for them meanwhile (RECH_TAB_GRACE),
//    and so do commands.
//
// Nobody is told while that happens, so nothing may mean something else afterwards: the tabs keep their numbers, and refs
// from before are gone instead of naming other elements. The session's next command says so. A session whose process had
// more than its tabs, such as a route, can't be what it was. It waits much longer, and its next command isn't run, but
// says what is gone: a click that a route kept from the server must not get there now.
import { readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { ExtensionLinks } from "./extension-link.ts";
import { compareVersions } from "./peer-version.ts";

/** `folder` is where Chrome keeps the profile. */
export type ExtensionProfile = { name: string; token: string; folder: string };
export type OpenSession = {
  session: string;
  /** Under which the extension keeps its tabs (`extensionSessionId`). */
  id: string;
  lastUse: number;
  /** A command, a recording or sound is running in it. */
  isBusy: boolean;
  /** Its process has something that a new one won't have (`setsUp`). */
  hasMore: boolean;
  /**
   * Looks at its tabs, and returns how to open it again after the reload, which in turn says what went wrong. Undefined
   * when a page doesn't answer or shows a dialog: the extension would not give that one back.
   */
  prepare: () => Promise<(() => Promise<string | undefined>) | undefined>;
};
type Options = {
  /** The extension that came with this rechrome, the folder that Chrome loads, and where the one from before goes. */
  shipped: string; installed: string; previous: string;
  sync: (source: string, dest: string) => boolean;
  /** Whether all of the first one is there: the next rechrome may be just being installed. */
  isComplete: () => boolean;
  links: Pick<ExtensionLinks, "status" | "reload">;
  /** Without those whose extension Chrome gets from the command line: it doesn't come back from a reload. */
  profiles: () => Promise<ExtensionProfile[]>;
  /** Those that can be opened again. While there are others, the extension refuses ("Another client is connected"). */
  sessions: (profile: ExtensionProfile) => OpenSession[];
  /** Has the commands of this session wait. */
  hold: (session: string, until: Promise<void>) => void;
  log: (line: string) => void;
  now?: () => number;
  idleMs?: number;
};
type Waiting = { version: string; since: number; why: string; nextTry: number; isBroken?: boolean };

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const IDLE_MS = 10 * MINUTE;
/** Where some session is always in use, a pause between two commands has to do after a day. */
const LATE_MS = 24 * HOUR, SHORT_IDLE_MS = 20_000;
/** 12 hours, for a session that a new process could not be in full. */
const TIMES_WITH_MORE = 72;
const TRY_AGAIN_MS = 10 * MINUTE;
const AT_ONCE = 4;
/** Only sessions whose tabs wait at least this long for them are opened again: the reload and the sessions before them take their time. */
export const MIN_GRACE_MS = MINUTE;

const isOlder = (a: string, b: string): boolean => (compareVersions(a, b) ?? 0) < 0;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

function extensionVersion(dir: string): string | undefined {
  try { return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).version; } catch { return undefined; }
}

/** What the link (extension-link.ts) or the extension (`_inTheWay` in the fork's background.ts) says when only the moment is wrong. */
const PASSES = new Set(["A session is just starting", "it has no link", "it is reloading already"]);

/** What stands in the way, for the log and `rech status`. */
function inWords(problem: string, installed: string): string {
  if (problem === "Another client is connected") return "something else is connected to it, such as a second daemon, plain Playwright, or a session from before this daemon was started";
  const other = /^Version (\S+) is in the folder$/.exec(problem)?.[1];
  return other ? `Chrome loads it from another folder than ${installed}, and version ${other} is in that one` : problem;
}

const SETS_UP = new Map([
  ["route", "routes"], ["network-state-set", "network state"], ["resize", "page size"], ["tracing-start", "trace"], ["video-start", "video"],
  ["pause-at", "breakpoints"], ["audio", "sound setup"], ["highlight", "highlights"], ["keydown", "keys held down"], ["mousedown", "mouse button held down"],
]);
/** What a script leaves behind in the session's process. What it does in the page stays there. */
const SCRIPT_SETS_UP = /\b(route\w*|expose\w+|addInitScript|set(Extra|HTTP|Viewport|Offline|Geo|Default)\w*|grantPermissions|emulateMedia|addLocatorHandler|on)\s*\(/;

/** What this command leaves in the session's process, that a new one won't have. */
export function setsUp(args: readonly string[]): string | undefined {
  const [command = "", ...rest] = args;
  if (command === "network" && rest[0] === "start") return "network capture";
  if (command === "run-code") return rest.some(a => a.startsWith("--filename") || SCRIPT_SETS_UP.test(a)) ? "what run-code set up" : undefined;
  return SETS_UP.get(command);
}

/** Without Developer mode, Chrome turns an unpacked extension off that reloads itself. Undefined when it can't be read. */
function hasDeveloperMode(folder: string): boolean | undefined {
  let found: boolean | undefined;
  for (const name of ["Preferences", "Secure Preferences"]) { // it is in one or the other, depending on the platform
    try { found = JSON.parse(readFileSync(join(folder, name), "utf8")).extensions?.ui?.developer_mode ?? found ?? false; } catch {}
  }
  return found;
}

export class ExtensionUpdate {
  private _waiting = new Map<string, Waiting>();
  private _isChecking = false;
  private _said: string | undefined;

  constructor(private _o: Options) {}

  /** Why a profile still runs an older version than the one in the folder. */
  waitsFor(token: string): { version: string; why: string } | undefined { return this._waiting.get(token); }

  /** Called every now and then. */
  async check(): Promise<void> {
    if (this._isChecking) return;
    this._isChecking = true;
    try {
      const linked = (await this._o.profiles()).flatMap(profile => {
        const running = this._o.links.status(profile.token)?.version;
        return running ? [{ profile, running }] : [];
      });
      // An older extension can't reload itself, and its worker would only meet newer pages.
      const version = linked.length ? this._bringFiles() : undefined;
      for (const [token, { isBroken }] of this._waiting) {
        const running = linked.find(({ profile }) => profile.token === token)?.running;
        if (running ? !version || !isOlder(running, version) : !isBroken) this._waiting.delete(token);
      }
      if (linked.some(({ profile, running }) => running === version && this._o.sessions(profile).length)) this._failed = undefined;
      for (const { profile, running } of linked) if (version && isOlder(running, version) && this._failed !== version) await this._bringWorker(profile, running, version);
    } catch (error) {
      const line = `extension: could not bring it up to date: ${messageOf(error)}`;
      if (line !== this._said) this._o.log(this._said = line);
    } finally { this._isChecking = false; }
  }

  /**
   * The version that went wrong in the first profile: the others keep what works, also after a restart of the daemon.
   * Until a session has opened with it there.
   */
  private get _failed(): string | undefined { try { return readFileSync(`${this._o.installed}-failed`, "utf8"); } catch { return undefined; } }
  private set _failed(version: string | undefined) {
    if (version) writeFileSync(`${this._o.installed}-failed`, version);
    else rmSync(`${this._o.installed}-failed`, { force: true });
  }

  /** Returns the version in the folder. */
  private _bringFiles(): string | undefined {
    const { shipped, installed, previous, sync } = this._o;
    const [ours, theirs] = [extensionVersion(shipped), extensionVersion(installed)];
    if (!ours || !theirs || !isOlder(theirs, ours) || !this._o.isComplete()) return theirs;
    rmSync(previous, { recursive: true, force: true });
    sync(installed, previous);
    sync(shipped, installed); // the manifest last: the extension takes it as the sign that all files are there
    this._o.log(`extension: version ${ours} is in ${installed} now, and ${theirs} in ${previous}`);
    return ours;
  }

  private async _bringWorker(profile: ExtensionProfile, running: string, version: string): Promise<void> {
    const { links, log } = this._o, now = this._now(), before = this._waiting.get(profile.token);
    const waiting = before?.version === version ? before : { version, since: now, why: "", nextTry: 0 };
    this._waiting.set(profile.token, waiting);
    if (now < waiting.nextTry) return;
    /** Says so, but not each time another session is in use. */
    const wait = (why: string, forMs = 0) => {
      if (why !== waiting.why && (forMs || !waiting.why)) log(`extension: version ${version} is installed, but profile ${profile.name} goes on running ${running} for now: ${why}`);
      waiting.why = why;
      waiting.nextTry = forMs && now + forMs;
    };

    const sessions = this._o.sessions(profile).sort((a, b) => b.lastUse - a.lastUse), names = sessions.map(s => s.session);
    const isLate = now - waiting.since > LATE_MS, idleMs = this._o.idleMs ?? IDLE_MS;
    const inUse = sessions.find(s => s.isBusy || now - s.lastUse < (s.hasMore ? idleMs * (isLate ? 1 : TIMES_WITH_MORE) : isLate ? SHORT_IDLE_MS : idleMs));
    if (inUse) return wait(`session ${inUse.session} is in use`);
    const mode = hasDeveloperMode(profile.folder);
    if (!mode) return wait(`${mode === false ? "Developer mode is off" : "this daemon can't see whether Developer mode is on"}, and without it Chrome turns an extension off that reloads itself. Press Reload in chrome://extensions, after switching Developer mode on there`, TRY_AGAIN_MS);

    const held = new Map(names.map(name => [name, Promise.withResolvers<void>()]));
    for (const [name, { promise }] of held) this._o.hold(name, promise);
    try {
      const reopen = await Promise.all(sessions.map(s => s.prepare().catch(() => undefined)));
      const silent = reopen.indexOf(undefined);
      if (silent >= 0) return wait(`a page of session ${names[silent]} doesn't answer or shows a dialog, and the session would lose it`, TRY_AGAIN_MS);
      // A command came in before its session was held, or another session has opened.
      if (this._o.sessions(profile).some(s => s.isBusy || !held.has(s.session))) return;
      log(`extension: reloading it in profile ${profile.name} for version ${version} (this is ${running})${names.length ? `; ${plural(names.length, "session")} will open again after it` : ""}`);
      const { since } = links.status(profile.token) ?? {};
      const problem = await links.reload(profile.token, version, sessions.map(s => s.id));
      if (problem && PASSES.has(problem)) return;
      const isReloaded = !problem || links.status(profile.token)?.since !== since;
      if (!isReloaded) return wait(inWords(problem!, this._o.installed), TRY_AGAIN_MS);
      const { count, text } = await this._openAgain(names.map((name, i) => ({ name, reopen: reopen[i]!, isOpen: held.get(name)!.resolve })));
      const open = text && `. ${text}`;
      if (problem || names.length && !count) this._failed = version;
      if (problem) {
        waiting.isBroken = true;
        return wait(`${problem}. Look at it in chrome://extensions. The other profiles keep their version${open}`, TRY_AGAIN_MS);
      }
      this._waiting.delete(profile.token);
      log(`extension: version ${version} is running in profile ${profile.name}${open}${this._failed === version ? ". The other profiles keep their version until a session opens there" : ""}`);
    } finally { for (const { resolve } of held.values()) resolve(); }
  }

  private async _openAgain(sessions: { name: string; reopen: () => Promise<string | undefined>; isOpen: () => void }[]): Promise<{ count: number; text: string }> {
    const lost: string[] = [], queue = [...sessions];
    const lane = async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        const problem = await s.reopen().catch(messageOf);
        if (problem) lost.push(`${s.name} (${problem})`);
        s.isOpen();
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, lane));
    const count = sessions.length - lost.length;
    if (!sessions.length) return { count, text: "" };
    return { count, text: `${plural(count, "session")} ${count === 1 ? "is" : "are"} open again${lost.length ? `, but not ${lost.join(", ")}: \`rech open\` takes back what still waits of its tabs` : ""}` };
  }

  private _now(): number { return (this._o.now ?? Date.now)(); }
}
