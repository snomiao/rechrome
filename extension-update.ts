// Keeps the extension up to date without the user. Chrome runs the worker that it has once loaded until somebody presses
// Reload, in every profile and for every new version. The extension has a link to this daemon (extension-link.ts), and
// reloads itself when it is told to.
//
// 1. The files: ~/.rechrome/extension gets the ones that came with this rechrome, never older ones. The ones from before
//    are kept beside it, and who puts those back keeps them until the next version.
// 2. The workers: one profile after the other, when nobody has used its sessions for a while. They go on after it, each in
//    its own process (extensionAway.ts in the fork): Chrome keeps the tabs, and commands wait for the few seconds. All of
//    them are asked first. One that would lose something, such as a route that a script has set on its page, keeps the
//    extension as it is until it is closed or hasn't been used for half a day. Its next command then says what is gone.
//
// A version that goes wrong stays with the first profile, and is not put into the folder again. `rech status` says what each
// profile waits for.
import { lstatSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import type { ExtensionLinks } from "./extension-link.ts";
import { compareVersions } from "./peer-version.ts";
import type { Hold } from "./session-tabs.ts";

/** `folder` is where Chrome keeps the profile. */
export type ExtensionProfile = { name: string; token: string; folder: string };
export type OpenSession = {
  session: string;
  /** What the extension knows it by. Undefined for one that would end with the reload, and `whyLost` says why. */
  id?: string;
  whyLost: string;
  lastUse: number;
  /** A command, a recording or sound is running in it. */
  isBusy: boolean;
  /** Has its commands wait for the reload, for `ms` at most, or says what speaks against it. */
  hold: (ms: number, evenIfLost: boolean) => Promise<Hold>;
  release: () => Promise<unknown>;
  /** After the reload: whether it goes on. */
  isBack: () => Promise<boolean>;
};
type Options = {
  /** The extension that came with this rechrome, and the folder that Chrome loads. */
  shipped: string; installed: string;
  sync: (source: string, dest: string) => boolean;
  /** Whether all of the first one is there: the next rechrome may be just being installed. */
  isComplete: () => boolean;
  links: Pick<ExtensionLinks, "idOf" | "status" | "reload">;
  /** Without those whose extension Chrome gets from the command line: it doesn't come back from a reload. */
  profiles: () => Promise<ExtensionProfile[]>;
  sessions: (profile: ExtensionProfile) => OpenSession[];
  /** Sessions that would end with a reload, but nobody knows of which profile. */
  ofUnknownProfile: () => string[];
  log: (line: string) => void;
  now?: () => number;
  idleMs?: number;
};
/** `profile` by the id of its link. `isRunning`: it came up there, but no session could go on with it. */
type Failure = { version: string; profile: string; name: string; why: string; isRunning: boolean };
/** The version that was put into the folder. Not `isDone`: files of both versions may be in there. */
type Brought = { version: string; isDone: boolean };

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const IDLE_MS = 2 * MINUTE;
/** Where some session is always in use, a pause between two commands has to do after a day. */
const LATE_MS = 24 * HOUR, SHORT_IDLE_MS = 20_000;
/** Whoever comes back to a session after this long can set up again what it had. */
const FORGOTTEN_MS = 12 * HOUR;
/** For what doesn't change by itself soon: asking the sessions has their commands wait. */
const TRY_AGAIN_MS = 5 * MINUTE;
/** How long commands wait for a reload at most, and by when it has to happen: after that, a slow extension leaves it. */
const HOLD_MS = 20_000, RELOAD_BY_MS = 12_000;

const isOlder = (a: string, b: string): boolean => (compareVersions(a, b) ?? 0) < 0;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
const named = (sessions: string[]): string => `${sessions.length === 1 ? "session" : "sessions"} ${sessions.join(", ")}`;

function versionIn(dir: string): string | undefined {
  try { return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).version; } catch { return undefined; }
}

function noteIn<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
}

/** What the link (extension-link.ts) or the extension (daemonLink.ts and background.ts in the fork) says when only the moment is wrong. */
const PASSES = new Set(["A session is just starting", "it has no link", "it is reloading already", "It took too long"]);

/**
 * Chrome's settings of the profile in `folder`: "Preferences" and "Secure Preferences", which has the ones that Chrome signs.
 * What is in which depends on the platform. `isBroken`: one of them is there but can't be read, or Chrome is just writing it.
 */
export function chromeSettings(folder: string): { preferences?: any; secure?: any; isBroken: boolean } {
  let isBroken = false;
  const read = (name: string) => {
    try { return JSON.parse(readFileSync(join(folder, name), "utf8")) ?? undefined; }
    catch (error) { if ((error as { code?: string }).code !== "ENOENT") isBroken = true; }
  };
  return { preferences: read("Preferences"), secure: read("Secure Preferences"), isBroken };
}

/** Without Developer mode, Chrome turns an extension off that reloads itself. Undefined when it can't be seen. */
export function hasDeveloperMode(folder: string, settings = chromeSettings(folder)): boolean | undefined {
  const { preferences, secure, isBroken } = settings;
  if (!preferences && !secure) return undefined;
  const mode = (of: any): boolean | undefined => of?.extensions?.ui?.developer_mode;
  // For who is signed in to Chrome, it is with the settings of the account, and those come first, whichever file has them.
  const isOn = mode(secure?.account_values) ?? mode(preferences?.account_values) ?? mode(secure) ?? mode(preferences) ?? false;
  return isOn || !isBroken ? isOn : undefined; // the other file may say that it is on
}

export class ExtensionUpdate {
  /** By token: why a profile still runs an older version, and until when or which session is closed there is nothing new. */
  private _waits = new Map<string, { version: string; why: string; nextTry: number; session?: string }>();
  private _isChecking = false;
  private _said = new Set<string>();
  isReloading = false;
  /** Set when it could not be written down. */
  private _unnoted?: Failure;
  /** For `rech status`: why the files are not the newest ones. */
  private _filesWait?: string;

  constructor(private _o: Options) {}

  /** What `rech status` says about the profile with this token, as of the last check. */
  waitsFor(token: string): string | undefined {
    const waits = this._waits.get(token), failure = this._failure, { links } = this._o;
    if (waits) return `${waits.version} follows${waits.why ? `: ${waits.why}` : " soon"}`;
    if (this._filesWait && links.status(token)) return this._filesWait;
    return failure?.profile === links.idOf(token) && !links.status(token) ? `${failure.version} went wrong: ${failure.why}` : undefined;
  }

  /** Called every now and then. */
  async check(): Promise<void> {
    if (this._isChecking) return;
    this._isChecking = true;
    try {
      const linked = (await this._o.profiles()).flatMap(profile => {
        const running = this._o.links.status(profile.token)?.version;
        return running ? [{ profile, running }] : [];
      });
      const failure = this._failure;
      // Somebody has helped it up, or it was only slow.
      if (failure && !failure.isRunning && linked.some(({ running }) => running === failure.version)) this._failure = undefined;
      const version = this._bringFiles(linked.length > 0);
      const behind = linked.filter(({ running }) => version && isOlder(running, version));
      for (const token of this._waits.keys()) if (!behind.some(({ profile }) => profile.token === token)) this._waits.delete(token);
      for (const { profile, running } of behind) await this._bringWorker(profile, running, version!);
    } catch (error) {
      this._filesWait = `could not bring it up to date: ${messageOf(error)}`;
      this._sayOnce(`extension: ${this._filesWait}`);
    }
    finally { this._isChecking = this.isReloading = false; }
  }

  /** In a file: the next daemon must not try that version again. */
  private get _failureFile(): string { return `${this._o.installed}-failed.json`; }
  private get _failure(): Failure | undefined { return this._unnoted ?? noteIn(this._failureFile); }
  private set _failure(failure: Failure | undefined) {
    this._unnoted = undefined;
    if (!failure) rmSync(this._failureFile, { force: true });
    else try { writeFileSync(this._failureFile, JSON.stringify(failure)); } catch (error) {
      this._unnoted = failure;
      this._sayOnce(`extension: could not write ${this._failureFile}: ${messageOf(error)}`);
    }
  }

  private _sayOnce(line: string): void {
    if (this._said.has(line)) return;
    this._said.add(line);
    this._o.log(line);
  }

  /** Returns the version in the folder. */
  private _bringFiles(hasLink: boolean): string | undefined {
    const { shipped, installed, sync } = this._o, previous = `${installed}-previous`, note = `${installed}-brought.json`, failed = this._failure?.version;
    this._filesWait = undefined;
    const ours = versionIn(shipped), theirs = versionIn(installed);
    if (!ours || !theirs || !isOlder(theirs, ours) || ours === failed) return theirs;
    // An extension from before 0.2.6 has no link and can't reload itself: its worker would only meet newer pages. One that
    // went wrong has no link either, but anything newer is better there.
    if (!hasLink && theirs !== failed || !this._o.isComplete()) return theirs;
    if (lstatSync(installed).isSymbolicLink()) {
      this._filesWait = `${installed} is a link, so what is in there stays as it is`;
      return theirs;
    }
    const brought = noteIn<Brought>(note);
    if (brought?.isDone && !isOlder(brought.version, ours)) {
      this._filesWait = `somebody went back from ${brought.version}, so it stays until a newer version comes. \`rech setup\` brings ${ours} again`;
      return theirs;
    }
    // Not once more after an attempt that was broken off.
    if (theirs !== failed && !(brought && !brought.isDone && versionIn(previous))) {
      rmSync(previous, { recursive: true, force: true });
      sync(installed, previous);
    }
    writeFileSync(note, JSON.stringify({ version: ours, isDone: false } satisfies Brought));
    sync(shipped, installed); // the manifest last: the extension takes it as the sign that all files are there
    if (versionIn(installed) !== ours) throw new Error(`the files in ${installed} could not be replaced`);
    writeFileSync(note, JSON.stringify({ version: ours, isDone: true } satisfies Brought));
    this._o.log(`extension: version ${ours} is in ${installed} now${theirs === failed ? "" : `, and ${theirs} in ${previous}`}`);
    return ours;
  }

  private async _bringWorker(profile: ExtensionProfile, running: string, version: string): Promise<void> {
    const { links, log, installed } = this._o, now = (this._o.now ?? Date.now)(), failure = this._failure;
    const before = this._waits.get(profile.token);
    const waits = before?.version === version ? before : { version, why: "", nextTry: 0 };
    this._waits.set(profile.token, waits);
    /** `isLasting`: it doesn't change by itself soon, so it is worth a line in the log. A new look comes after a while, or once `session` is closed. */
    const wait = (why: string, isLasting = false, session?: string) => {
      Object.assign(waits, { why, session, nextTry: isLasting ? now + TRY_AGAIN_MS : 0 });
      if (isLasting) this._sayOnce(`extension: version ${version} is installed, but profile ${profile.name} still runs ${running}: ${why}`);
    };
    const sessions = this._o.sessions(profile), idleFor = (s: OpenSession) => now - s.lastUse;
    if (failure?.version === version && !failure.isRunning) return wait(failure.profile === links.idOf(profile.token) ? failure.why : `it went wrong in profile ${failure.name}: ${failure.why}`);
    if (failure?.version === version && sessions.length) return wait(`no session in profile ${failure.name} could go on with it. It comes once none is open here`);
    if (now < waits.nextTry && (!waits.session || sessions.some(s => s.session === waits.session))) return;

    // Not the time that it was changed: a copy may keep that of the original.
    const isLate = now - statSync(join(installed, "manifest.json")).ctimeMs > LATE_MS;
    const inUse = sessions.find(s => s.isBusy || idleFor(s) < (isLate ? SHORT_IDLE_MS : this._o.idleMs ?? IDLE_MS));
    if (inUse) return wait(`${named([inUse.session])} is in use`);
    const lost = sessions.filter(s => !s.id);
    if (lost.length) return wait(`${named(lost.map(s => s.session))} would end with it: ${lost[0]!.whyLost}. It comes once ${lost.length === 1 ? "that one is" : "those are"} closed`, true, lost[0]!.session);
    const mode = hasDeveloperMode(profile.folder);
    if (!mode) return wait(`${mode === false ? "Developer mode is off there" : "this daemon can't see whether Developer mode is on there"}, and without it Chrome turns an extension off that reloads itself. Press Reload at chrome://extensions, with Developer mode on`, true);

    this.isReloading = true;
    const start = Date.now(), release = () => Promise.all(sessions.map(s => s.release().catch(() => {})));
    const holds = await Promise.all(sessions.map(async s => {
      try { return { s, ...await s.hold(HOLD_MS, idleFor(s) > FORGOTTEN_MS) }; } catch { return { s, isHeld: false, inUse: [], wouldLose: [] }; }
    }));
    const no = holds.find(h => !h.isHeld);
    if (no) {
      await release();
      const { session } = no.s, who = named([session]);
      if (no.wouldLose.length) return wait(`${who} would lose ${no.wouldLose.join(", ")}. It comes once that session is closed, or hasn't been used for 12 hours`, true, session);
      return no.inUse.length ? wait(`${who} is in use (${no.inUse.join(", ")})`) : wait(`${who} doesn't answer`, true, session);
    }

    const { since } = links.status(profile.token) ?? {};
    const problem = await links.reload(profile.token, version, sessions.map(s => s.id!), start + RELOAD_BY_MS);
    if (problem && links.status(profile.token)?.since === since) { // it is as it was
      await release();
      return PASSES.has(problem) ? wait("") : wait(this._inWords(problem), true);
    }
    const goOn = await Promise.all(sessions.map(s => s.isBack())), gone = sessions.filter((_, i) => !goOn[i]).map(s => s.session);
    if (problem || gone.length && gone.length === sessions.length) {
      const isRunning = !problem, why = isRunning ? "none of its sessions could go on with it" : `${problem}. Look at it at chrome://extensions: switch it on, or press Reload`;
      this._failure = { version, profile: links.idOf(profile.token), name: profile.name, why, isRunning };
      if (isRunning) this._waits.delete(profile.token);
      else wait(why);
      return log(`extension: version ${version} went wrong in profile ${profile.name}: ${why}. The other profiles keep theirs. To go back to ${running}, put what is in ${installed}-previous into ${installed}, then press Reload`);
    }
    this._waits.delete(profile.token);
    const count = sessions.length - gone.length;
    log(`extension: profile ${profile.name} runs version ${version} now (it was ${running})${count ? `, and ${count === 1 ? "its session" : `its ${count} sessions`} went on` : ""}${gone.length ? `, but not ${gone.join(", ")}` : ""}`);
  }

  /** What stands in the way, for the log and `rech status`. */
  private _inWords(problem: string): string {
    if (problem === "Another client is connected") {
      const sessions = this._o.ofUnknownProfile();
      return `something else is connected to it that would end: ${sessions.length ? `${named(sessions)}, from an older rechrome,` : "a second daemon"} or plain Playwright`;
    }
    const other = /^Version (\S+) is in the folder$/.exec(problem)?.[1];
    if (other) return `Chrome loads it from another folder than ${this._o.installed}, with version ${other} in it. Load unpacked ${this._o.installed} there, on top of the one it has`;
    if (/needs Chrome/.test(problem)) return `${problem}, and this one is older. Restart Chrome, or update it`;
    return /^After a reload/.test(problem) ? `${problem}. Press Reload at chrome://extensions` : problem;
  }
}
