// Several computers of the same person (README "Use several computers"). This daemon (A) forwards the commands of a session
// that is on another one (B) to B's daemon, which has let this computer in with `rech computer invite` (computer-share.ts).
// What must always hold:
// - Without ~/.rechrome/computers.json none of this runs.
// - Which computer a session is on, its binding, is on disk before the first byte leaves. It never changes: if B is gone,
//   that is an error with B's name in it.
// - A command is sent again only when it is certain that it has not run. "Probably not" counts as sent.
// - B gets sessions only for accounts that were accepted here. What it says about itself later adds none.
// The clock and the way to the others are passed in, for the tests and for a computer without a daemon.
import { createHash, randomBytes } from "crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { isIP } from "net";
import { homedir, networkInterfaces } from "os";
import { join } from "path";
import { NoAnswer, PersistentTransportPool, TOO_LARGE, type ClientDaemonRunRequest } from "./client-daemon.ts";
import { COMPUTER_COMMANDS, COMPUTER_OWN_COMMANDS, COMPUTER_REFUSED, computerWire } from "./computer-share.ts";
import { commandWordFirst, isPlainClose, onlyPrints, operandIndex } from "./editor-input.ts";
import { recordHoldMs } from "./record.ts";
import { bearerOf, parseToken } from "./secret.ts";
import { withFileLock } from "./shares.ts";
import type { PeerVersion } from "./peer-version.ts";
import { NOBODY_THERE } from "./webrtc.ts";

export const COMPUTERS_FILE = join(homedir(), ".rechrome", "computers.json");

/** `from`: this computer's own address in the tailnet. The other one's leads to somebody else while Tailscale is off. */
export type Route = { http: string; from?: string } | { webrtc: string };
/** `remote`: what the other computer calls the profile. */
export type Account = { email: string; remote: string };
/** `share` and `device`: what this computer is there. `machine`: which computer it is, whatever it is called. */
export type Computer = { id: string; name: string; key: string; share: string; device: string; machine?: string; accounts: Account[]; routes: Route[] };
export type ComputersFile = { version: 1; computers: Computer[] };

const NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/;
export const meansHere = (name: string) => name === "here" || name === "this";
export function checkComputerName(name: string): string {
  if (!NAME.test(name)) throw new Error(`Computer names use a-z, 0-9, "-" and "_" (up to 31), e.g. desk; got "${name}"`);
  if (meansHere(name)) throw new Error(`"${name}" means this computer. Pick another name.`);
  return name;
}

const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
function checkFile(value: unknown): ComputersFile {
  const file = value as ComputersFile;
  if (file?.version !== 1 || !Array.isArray(file.computers)) throw new Error("it needs version 1 and a list of computers");
  const seen = new Set<string>();
  for (const c of file.computers) {
    const what = `"${c?.name ?? "?"}"`;
    checkComputerName(String(c?.name));
    if (![c.id, c.share, c.device].every(isText) || !/^[\w-]+$/.test(c.id) || !parseToken(String(c.key)).ok) throw new Error(`the entry of ${what} is incomplete`);
    if (!Array.isArray(c.accounts) || !c.accounts.every(a => isText(a?.email) && isText(a.remote))) throw new Error(`the accounts of ${what} need an email and a remote name`);
    if (!Array.isArray(c.routes) || !c.routes.length || !c.routes.every(r => URL.canParse("http" in r ? r.http : r?.webrtc))) throw new Error(`the routes of ${what} need an address`);
    for (const r of c.routes) {
      const problem = "http" in r && wayProblem(r.http, r.from);
      if (problem) throw new Error(`a route of ${what} isn't safe: ${problem}`);
    }
    for (const key of [c.name, c.id]) if (seen.has(key)) throw new Error(`${what} is there twice`); else seen.add(key);
  }
  return file;
}

const TAILNET = /^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fd7a:115c:a1e0:)/i;
const LOOPBACK = /^(127(\.\d{1,3}){3}|\[?::1\]?)$/;
/** An address, never a name that begins like one. */
export const isTailnet = (host: string) => { const address = host.replace(/^\[|\]$/g, ""); return isIP(address) > 0 && TAILNET.test(address); };
export const isLoopbackHost = (host: string) => LOOPBACK.test(host);
/** Why the key must not go to this address: over plain http, anybody on the way can read it. */
export function wayProblem(address: string, from?: string): string | undefined {
  const { protocol, hostname } = new URL(address);
  if (protocol === "https:" || protocol === "http:" && isLoopbackHost(hostname)) return;
  if (protocol !== "http:" || !isTailnet(hostname)) return "over plain http in a network, others could read the key";
  if (!from) return "a tailnet address needs this computer's own one (from)";
}

/** The parser's own error quotes what it can't read, which may be a key. */
function parseFile(text: string): ComputersFile {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("it is not valid JSON"); }
  return checkFile(value);
}

/** Whether there are others. A file that can't be read counts: it is said what is wrong with it. */
export function hasComputers(path = COMPUTERS_FILE): boolean {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  try { return parseFile(text).computers.length > 0; } catch { return true; }
}

/** Undefined: there is none. */
export async function readComputers(path = COMPUTERS_FILE): Promise<ComputersFile | undefined> {
  try { return parseFile(await readFile(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`${path} can't be used: ${(error as Error).message}. Repair it, or move it away`);
  }
}

/** Keys that this version doesn't know stay in the file. */
export async function updateComputers<T>(change: (file: ComputersFile) => T, path = COMPUTERS_FILE): Promise<T> {
  await mkdir(join(path, ".."), { recursive: true });
  return withFileLock(path, async () => {
    const file = await readComputers(path) ?? { version: 1, computers: [] };
    const result = change(file);
    checkFile(file);
    const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, path);
    return result;
  });
}

export function findComputer(file: ComputersFile | undefined, name: string): Computer {
  const found = file?.computers.find(c => c.name === name.toLowerCase());
  if (!found) throw new Error(unknownComputer(name, file?.computers ?? []));
  return found;
}
const unknownComputer = (name: string, all: { name: string }[]) =>
  `There is no computer "${name}" here. ${all.length ? `There is: ${all.map(c => c.name).join(", ")}` : "Add it: `rech computer invite` there, then `rech computer add -` here"}`;

/** A name or a version from another computer, for a line of output: nothing in it can move the cursor or hide the rest. */
export const shortText = (v: unknown, max = 100): string => typeof v === "string" ? v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, "").slice(0, max) : "";
const plain = (v: unknown): string | undefined => shortText(v) || undefined;

/** How long ago, which is the same in every time zone. */
export function ago(ms: number): string {
  const minutes = Math.floor(Math.abs(ms) / 60_000);
  return minutes < 1 ? "less than a minute ago" : minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} days ago`;
}

// ---------- the session's id ----------

/**
 * A session's id in a daemon. Both computers compute it, so a changed formula would leave open sessions behind that nobody
 * can name: computers.test.ts holds it fast.
 */
export const sessionIdOf = (key: string, profile?: string) => createHash("sha256").update(profile ? `${key}\0${profile}` : key).digest("hex").slice(0, 8);
export const deviceKey = (share: string, device: string, key: string) => `share:${share}:${device}:${key}`;
export const namedSession = (id: string, name: string) => name ? `${id}-${name}` : id;
/** What the other computer calls a session of ours. Its key there is our id for it, so two sessions here are two there. */
export const idThere = (c: Pick<Computer, "share" | "device">, s: Pick<Place, "session" | "profile" | "name">) =>
  namedSession(sessionIdOf(deviceKey(c.share, c.device, s.session), s.profile), s.name);

/** `waiting`: lost, and its tabs are still there. Only `none` means that it isn't there. */
export type SessionState = "open" | "opening" | "closing" | "waiting" | "none";
const STATES = new Set<unknown>(["open", "opening", "closing", "waiting", "none"]);

// ---------- where the sessions are ----------

type Place = { session: string; computer: string; name: string; profile: string; at: number };
/**
 * A session's binding. `profile`: the other computer's name for it. `at`: when it was made, or an `open` last got no answer.
 * `opens`: how many were sent. `lostAt`: when one last got no answer. In the file, one that is under way counts as lost: this
 * daemon may end before the answer comes.
 */
export type Binding = Place & { number: number; project: string; label: string; on: "option" | "setting"; opens: number; lostAt?: number };
/** What only this process knows: whether anything was sent for it, when the last `open` under way was sent, how often it was missing there. */
type Known = Binding & { hasRun?: boolean; sentAt?: number; missed?: number };
/** A `close` that the other computer has yet to get. `until`: so long an `open` from before it may still come up there. */
export type Owed = Place & { keepTabs?: true; until?: number };
/** An `open` under way on this computer. After a crash it may still come up. */
type OpeningHere = { session: string; at: number };

const isPlace = (p: any) => [p?.session, p?.computer, p?.profile].every(isText) && typeof p.name === "string" && Number.isFinite(p.at);

/** ~/.rechrome/computer-sessions.json. Only the daemon writes it, at once, and only when something in it changes. */
export class Places {
  bindings = new Map<string, Known>();
  owed: Owed[] = [];
  here: OpeningHere[] = [];
  private rest: Record<string, unknown> = { version: 1 };
  private next = 1;
  /** Why it can't be read. An `open` here could then make a second session of the same name. */
  damaged?: string;
  constructor(readonly path: string) { this.read(); }

  read(): void {
    this.damaged = undefined;
    let text: string;
    try { text = readFileSync(this.path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.damaged = String((error as Error).message); return; }
    try {
      const { bindings, owed, here = [], ...rest } = JSON.parse(text);
      if (rest.version !== 1 || !Array.isArray(bindings) || !Array.isArray(owed) || !bindings.every(b => isPlace(b) && Number.isInteger(b.number)) || !owed.every(isPlace) || !Array.isArray(here)) throw new Error("something in it isn't as rech writes it");
      this.bindings = new Map(bindings.map((b: Binding) => [b.session, { ...b, hasRun: true, opens: Number.isInteger(b.opens) ? b.opens : 2 }]));
      this.owed = owed;
      this.here = here.filter(h => isText(h?.session) && Number.isFinite(h.at));
      this.rest = rest;
      this.next = Math.max(0, ...bindings.map((b: Binding) => b.number)) + 1;
    } catch (error) { this.damaged = error instanceof Error ? error.message : String(error); }
  }

  save(): void {
    if (this.damaged) throw new Error(`${this.path} can't be read (${this.damaged})`);
    const bindings = [...this.bindings.values()].map(({ hasRun, sentAt, missed, ...b }) => sentAt === undefined ? b : { ...b, lostAt: Math.max(sentAt, b.lostAt ?? sentAt) });
    const temp = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ ...this.rest, bindings, owed: this.owed, ...(this.here.length ? { here: this.here } : {}) }, null, 1) + "\n", { mode: 0o600 });
      renameSync(temp, this.path);
    } catch (error) { try { unlinkSync(temp); } catch { /* there is none */ } throw error; }
  }

  /** For an `open` that goes out next. */
  bind(b: Omit<Binding, "number" | "opens">): Known {
    const bound: Known = { number: this.next++, ...b, opens: 1, sentAt: b.at };
    this.bindings.set(b.session, bound);
    try { this.save(); } catch (error) { this.bindings.delete(b.session); throw error; }
    return bound;
  }
}

// ---------- the way there ----------

/** `sendBy` and `until` are times: when it has to be sent, and when its answer is no longer waited for. */
export type Message = { method: "GET" | "POST"; path: string; body?: unknown; args?: string[]; sendBy: number; until: number };
export type Reply = { status: number; body: any };
export interface Way {
  /** The other computer's answer, or a NoAnswer that says whether it can have got the message. */
  request(c: Computer, m: Message): Promise<Reply>;
  /** One of its files, as it comes. */
  file(c: Computer, path: string, signal?: AbortSignal): Promise<Response>;
  close(): void;
}

const ownAddresses = () => new Set(Object.values(networkInterfaces()).flatMap(list => (list ?? []).map(i => i.address.toLowerCase())));
const DIAL_MS = 3_000, FILE_DIAL_MS = 10_000;
/** A connection that was silent for longer may only look open: the computer went to sleep, and the command would vanish into it. */
const QUIET_MS = 5_000, LOOK_MS = 2_000;
/** What of an answer is held in memory. A file has its own limit (serve.ts). */
const ANSWER_BYTES = 32 * 1024 * 1024;

export class Ways implements Way {
  private pool: PersistentTransportPool;
  private heard = new Map<string, number>();
  /** Which kind of way the last answer came. */
  last?: "http" | "webrtc";
  constructor(log: (m: string) => void, me: PeerVersion, private addresses = ownAddresses) { this.pool = new PersistentTransportPool(log, me); }

  /** The ways that can be used now. Before each request, also on an open connection: without Tailscale, the address is somebody else's. */
  private routes(c: Computer): Route[] {
    const own = this.addresses();
    return c.routes.filter(r => !("http" in r) || !r.from || own.has(r.from.toLowerCase()));
  }

  private async over<T>(c: Computer, sendBy: number, go: (r: Route) => Promise<T>): Promise<T> {
    let last = new NoAnswer(new Error("no way there from this network"), false);
    for (const route of this.routes(c)) {
      if (Date.now() >= sendBy) break;
      try { return await go(route); }
      catch (error) {
        last = error instanceof NoAnswer ? error : new NoAnswer(error, false);
        if (last.sent) break;
      }
    }
    throw last;
  }

  private to(c: Computer, r: Route, m: Omit<Message, "sendBy">, dialMs: number): ClientDaemonRunRequest {
    const isHttp = "http" in r;
    return {
      url: isHttp ? new URL(m.path.slice(1), r.http).toString() : r.webrtc, method: m.method, args: m.args,
      headers: { Authorization: `Bearer ${bearerOf(c.key)}`, "Content-Type": "application/json" },
      ...(m.body === undefined ? {} : { body: JSON.stringify(m.body) }),
      ...(isHttp ? {} : { webrtc: { token: c.key, signal: r.webrtc, path: m.path } }),
      timeoutMs: Math.max(1, m.until - Date.now()), dialMs: Math.max(1, dialMs), maxBytes: ANSWER_BYTES,
    };
  }

  request(c: Computer, m: Message): Promise<Reply> {
    return this.over(c, m.sendBy, async route => {
      const key = `${c.id} ${JSON.stringify(route)}`, left = () => m.sendBy - Date.now();
      const heard = this.heard.get(key);
      if (heard !== undefined && Date.now() - heard > QUIET_MS) {
        const look = this.to(c, route, { method: "GET", path: "/load", until: Date.now() + LOOK_MS }, LOOK_MS);
        try { await this.pool.exchange(look); }
        catch { this.pool.forget(look); this.heard.delete(key); }
      }
      if (left() <= 0) throw new NoAnswer(new Error("it took too long to connect"), false);
      const asked = this.to(c, route, m, "http" in route ? Math.min(DIAL_MS, left()) : left());
      try {
        const { status, body } = await this.pool.exchange(asked);
        this.heard.set(key, Date.now());
        this.last = "http" in route ? "http" : "webrtc";
        let answer: unknown;
        try { answer = JSON.parse(body); } catch { /* not a daemon's */ }
        return { status, body: answer };
      } catch (error) {
        this.pool.forget(asked);
        this.heard.delete(key);
        throw error;
      }
    });
  }

  file(c: Computer, path: string, signal?: AbortSignal): Promise<Response> {
    return this.over(c, Date.now() + FILE_DIAL_MS, async route => {
      if ("http" in route) return fetch(new URL(path.slice(1), route.http), { headers: { Authorization: `Bearer ${bearerOf(c.key)}` }, signal, redirect: "error" });
      return (await this.pool.rtc(c.key, route.webrtc, FILE_DIAL_MS)).request("GET", path, undefined, undefined, signal);
    });
  }

  close(): void { this.pool.closeAll(); }
}

// ---------- which computer, and sending ----------

/** What the client said about it. Only `option` (`--on`) is about every command. The others count for a session that has no place yet. */
export type On = { computer: string; from: "option" | "setting" | "address" };
export function readOn(value: unknown): On | undefined {
  const on = value as On | undefined;
  if (typeof on?.computer !== "string" || !["option", "setting", "address"].includes(on.from)) return;
  return { computer: on.computer.trim().toLowerCase(), from: on.from };
}

/** What /run answers, and in `computer` where it ran. */
export type Answer = { status: number; stdout: string; stderr: string; files: string[]; computer?: string; notReplayed?: true; [more: string]: unknown };
export type Command = {
  /** This daemon's id of the session, and the name in it. */
  session: string; name: string;
  args: string[];
  /** The request: `identity`, `upload`, `secret`, `on`. */
  body: any;
  /** Who asks, as this computer shows it, and as the other one may see it: without a folder. */
  label: string; labelThere: string;
  arrived: number;
  /** Called before it is sent. */
  leaves: () => void;
};
/** `done`: once this computer has carried the command out. `noAnswer`: Chrome's extension didn't answer an `open`. */
export type Here = { note?: string; done: (noAnswer: boolean) => void };

export type Surroundings = {
  dir: string;
  way: Way;
  /** This computer's version, which the others are told. */
  me?: PeerVersion;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  log: (line: string) => void;
  /** What a session of this computer is doing. */
  here: (session: string) => Promise<SessionState>;
  /** This computer's name for the profile that a request is for. */
  account: (body: any) => Promise<string>;
  /** Takes out what is secret here. */
  mask: (text: string) => string;
  isSecret: (value: string) => void;
};

/** The client gives up after 70 s, and a command may take 60 s there. */
const SEND_MS = 8_000, ANSWER_MS = 68_000;
/** A computer that answered so recently is probably just starting its daemon again. */
const RECENT_MS = 30_000;
/** So long an `open` may still be under way there, also after a crash of either daemon. */
const OPENING_MS = 70_000;
/** The client's own `close` and second `open` after Chrome's extension didn't answer come within this time. */
export const RETRY_CLOSE_MS = 5_000;
const CHECK_MS = Number(process.env.RECH_COMPUTERS_CHECK_MS) || 30_000, CHECK_ANSWER_MS = 5_000;
/** A session that isn't there any more is forgotten after this. */
const FORGET_MS = 120_000;
const ASK_AT_ONCE = 50;

/** The clock can be set back: a time that lies far ahead is as good as over. */
const isWithin = (now: number, at: number, ms: number) => Math.abs(now - at) < ms;

/** Certainly not carried out. */
class NotRun extends Error {
  constructor(readonly why: "away" | "restarting" | "closing" | "refused" | "forbidden" | "old", readonly detail = "") { super(why); }
}
/** `isEmpty`: the signal server answers, but nobody is there: the other computer is off, or has ended the access. */
type Health = { state: "up" | "down" | "refused"; seen?: number; version?: string; isEmpty?: boolean };
/**
 * A session with something under way. `retryUntil`: Chrome's extension didn't answer an `open`, so the client's own `close`
 * and second `open` may come until then. `isRetry`: that `close` was here.
 */
type Live = { commands: number; opening: number; here: number; retryUntil: number; isRetry?: boolean };

/** These are about a computer, not about a session: this one. */
const ABOUT_HERE: ReadonlySet<string> = new Set(["list", "close-all", "kill-all", "install", "install-browser", "tray"]);

/** These answer with a secret. */
const READS_SECRET: ReadonlySet<string> = new Set(["read-secret", "read-cookie", "read-storage"]);

const clock = (at: number) => new Date(at).toLocaleTimeString("en-GB").slice(0, 5);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const word = (text: string) => /^[\w.@+:/-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

/** The address in a command that leads to the computer it is opened on. */
export function ownAddress(args: readonly string[]): string | undefined {
  if (!["open", "goto", "tab-new"].includes(args[0]!) || onlyPrints(args)) return;
  const address = args[operandIndex(args)];
  if (!address || !URL.canParse(address)) return;
  const { hostname } = new URL(address);
  return isLoopbackHost(hostname) || /^(.+\.)?localhost\.?$/.test(hostname) || hostname === "0.0.0.0" || hostname === "[::]" ? address : undefined;
}

export class Computers {
  readonly places: Places;
  private file?: ComputersFile;
  private text?: string;
  /** Why computers.json can't be used. The last good one stays in force. */
  private broken?: string;
  private live = new Map<string, Live>();
  private turns = new Map<string, Promise<unknown>>();
  private settling = new Map<string, Promise<void>>();
  /** Owed closes that were sent, and will be again. */
  private paid = new WeakSet<Owed>();
  private health = new Map<string, Health>();
  private checkedAt = -Infinity;
  private isChecking = false;

  constructor(private at: Surroundings) { this.places = new Places(join(at.dir, "computer-sessions.json")); }

  get all(): Computer[] { return this.file?.computers ?? []; }
  private byId(id: string): Computer | undefined { return this.all.find(c => c.id === id); }

  /** Reads computers.json again. False: there are no others any more. */
  reload(): boolean {
    const path = join(this.at.dir, "computers.json");
    let text: string;
    try { text = readFileSync(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      text = `can't be read: ${(error as Error).message}`;
    }
    const isUsed = () => !!this.broken || this.all.length > 0;
    if (text === this.text) return isUsed();
    this.text = text;
    try {
      this.file = parseFile(text);
      this.broken = undefined;
      this.health.clear(); // a computer that refused may have been added anew
      this.forgetRemoved();
    } catch (error) {
      this.broken = error instanceof Error ? error.message : String(error);
      this.at.log(`computers.json can't be used, ${this.file ? "the last good one stays in force" : "so every new session opens here"}: ${this.broken}`);
    }
    return isUsed();
  }

  /** `rech computer rm` only changes computers.json. */
  private forgetRemoved(): void {
    if (this.places.damaged) return;
    const gone = [...this.places.bindings.values()].filter(b => !this.byId(b.computer)), owed = this.places.owed.filter(o => this.byId(o.computer));
    if (!gone.length && owed.length === this.places.owed.length) return;
    for (const b of gone) this.places.bindings.delete(b.session);
    this.places.owed = owed;
    this.save();
  }

  private save(): void {
    try { this.places.save(); } catch (error) { this.at.log(`could not write down which computer the sessions are on: ${error instanceof Error ? error.message : error}`); }
  }

  /** The answer to an `open` is missing: only this process knows that it may still be under way there. */
  get waitsForAnswer(): boolean { return [...this.live.values()].some(l => l.opening > 0) || [...this.places.bindings.values()].some(b => this.mayComeUp(b)); }

  // ----- where a session goes -----

  private liveOf(session: string): Live {
    let live = this.live.get(session);
    if (!live) this.live.set(session, live = { commands: 0, opening: 0, here: 0, retryUntil: 0 });
    return live;
  }
  private isRetrying(live: Live | undefined, at = this.at.now()): boolean { return !!live && live.retryUntil > at && live.retryUntil - this.at.now() <= RETRY_CLOSE_MS; }
  /** After an `open`: only the first that Chrome's extension didn't answer is tried again. */
  private opened(live: Live, noAnswer: boolean, wasRetry: boolean): void {
    live.retryUntil = noAnswer && !wasRetry ? this.at.now() + RETRY_CLOSE_MS : 0;
    live.isRetry = false;
  }
  /** Whether a `close` is the client's own between the two tries, after which the session stays where it is. Only one is. */
  private isBetweenTries(live: Live, arrived: number): boolean {
    if (!this.isRetrying(live, arrived) || live.isRetry) return false;
    live.retryUntil = this.at.now() + RETRY_CLOSE_MS;
    return live.isRetry = true;
  }
  private tidy(session: string): void {
    const l = this.live.get(session);
    if (l && !l.commands && !l.here && !this.isRetrying(l)) this.live.delete(session);
  }

  /** One `open` of a session after the other finds its place, so that they all find the same. */
  private async inTurn<T>(session: string, find: () => Promise<T>): Promise<T> {
    const before = this.turns.get(session), mine = (async () => { await before?.catch(() => {}); return find(); })();
    this.turns.set(session, mine);
    try { return await mine; } finally { if (this.turns.get(session) === mine) this.turns.delete(session); }
  }

  /** Where a command goes: an answer from elsewhere, or an error; or it is for this computer. */
  async route(a: Command): Promise<Answer | Here> {
    const named = readOn(a.body.on);
    // On this one, it would end what nobody meant.
    if (ABOUT_HERE.has(a.args[0]!) && named?.from === "option" && !meansHere(named.computer)) return failed(`${a.args[0]} is only about this computer, so --on ${named.computer} doesn't go with it. Nothing was done`);
    if (!a.args.length || ABOUT_HERE.has(a.args[0]!) || onlyPrints(a.args)) return { done: () => {} };
    const isOpen = a.args[0] === "open", isClose = isPlainClose(a.args);
    if (this.places.damaged) this.places.read(); // repaired by now?
    if (this.places.damaged && isOpen) return failed(`${this.places.path} can't be read (${this.places.damaged}). It says which sessions are on other computers, so opening one here could make a second one. Repair the file, or move it away`);
    const on = readOn(a.body.on);
    const find = () => this.find(a, on, isOpen, isClose);
    const found = await (isOpen ? this.inTurn(a.session, find) : find());
    if ("status" in found || "done" in found) return found;
    return this.send(a, found.b, found.c, { isOpen, isClose, note: found.note });
  }

  private async find(a: Command, on: On | undefined, isOpen: boolean, isClose: boolean): Promise<Answer | Here | { b: Known; c: Computer; note?: string }> {
    let b = this.places.bindings.get(a.session);
    if (b) {
      const c = this.byId(b.computer);
      if (!c) return failed(`This session is on a computer that ${this.broken ? `can't be looked up: computers.json can't be used (${this.broken})` : "is not in computers.json any more"}`);
      if (!isClose && on?.from === "option" && on.computer !== c.name) return failed(`This session is on ${c.name}. Close it first: \`${this.line(a, "close")}\``, c.name);
      if (isOpen && !this.mayBeOpening(b)) {
        let state: SessionState | undefined;
        let error: NotRun | undefined;
        try { state = (await this.ask(c, [idThere(c, b)], a.arrived + SEND_MS)).get(idThere(c, b)); }
        catch (e) { error = e as NotRun; }
        // A `close` was answered meanwhile.
        if (this.places.bindings.get(a.session) !== b) return this.find(a, on, isOpen, isClose);
        if (error) return this.notRun(a, b, c, error);
        // This is a new session then, and finds a new place.
        if (state === "none" && this.release(b, 0)) b = undefined;
      }
      if (b) {
        const address = b.on === "option" ? undefined : ownAddress(a.args);
        if (address) return failed(`${address} would be ${c.name}'s own: this session is there. To open this computer's:\n  ${this.line(a, "close")}\n  ${this.line(a, "open", address, "here")}`, c.name);
        const note = on && on.from !== "option" && on.computer !== c.name && !isClose
          ? `this session is already on ${c.name}, so ${on.from === "address" ? "the exported RECHROME_URL" : `RECH_ON=${on.computer}`} doesn't count for it` : undefined;
        const unfit = this.unfit(a, c, false);
        if (unfit) return unfit;
        if (isOpen) {
          if (!this.mayComeUp(b)) b.lostAt = undefined;
          b.opens++;
          b.sentAt = this.at.now();
          this.save();
        }
        this.starts(b, isOpen);
        return { b, c, note };
      }
    }
    const other = on && on.from !== "address" && !meansHere(on.computer) ? on : undefined;
    if (other && !isClose && (isOpen || other.from === "option")) {
      const lost = this.places.here.find(h => h.session === a.session && isWithin(this.at.now(), h.at, OPENING_MS));
      if (lost && other.from === "option" && !this.live.get(a.session)?.here) return failed(`This session was being opened on this computer when its rechrome daemon ended, and may still come up. Try again in ${Math.ceil((OPENING_MS - Math.abs(this.at.now() - lost.at)) / 1000)} s`);
      if (lost || this.isOpeningHere(a.session) || await this.at.here(a.session) !== "none") {
        if (other.from === "option") return failed(`This session is open on this computer. Close it first: \`${this.line(a, "close")}\``);
      } else if (isOpen) return this.place(a, other);
    }
    const live = isOpen || isClose ? this.liveOf(a.session) : undefined;
    const isRetry = !!live?.isRetry && this.isRetrying(live, a.arrived);
    if (isOpen && ++live!.here === 1) this.noteHere(a.session, true);
    return {
      ...(isOpen && this.broken && !this.file ? { note: `computers.json can't be used, so this session is on this computer: ${this.broken}` } : {}),
      done: noAnswer => {
        if (!live) return;
        if (!isOpen) this.isBetweenTries(live, a.arrived);
        else {
          if (--live.here === 0) this.noteHere(a.session, false);
          this.opened(live, noAnswer, isRetry);
        }
        this.tidy(a.session);
      },
    };
  }

  /** On disk while it is being opened here: only the daemon of before a crash knew of it, and Chrome may still be connecting. */
  private noteHere(session: string, isOpening: boolean): void {
    if (!this.all.length || this.places.damaged) return;
    const now = this.at.now(), others = this.places.here.filter(h => h.session !== session && isWithin(now, h.at, OPENING_MS));
    this.places.here = isOpening ? [...others, { session, at: now }] : others;
    this.save();
  }

  /** Why a command can't go to another computer, found out before anything is sent: it may name a folder of this one. */
  private unfit(a: Command, c: Computer, isNew: boolean): Answer | undefined {
    const word = commandWordFirst(a.args)[0] ?? "";
    // The client makes its usual hint of this, with the commands that it lists.
    if (word && ![COMPUTER_COMMANDS, COMPUTER_REFUSED].some(list => Object.hasOwn(list, word)) && !COMPUTER_OWN_COMMANDS.has(word))
      return { ...failed("", c.name), stderr: `Unknown command: ${word}\n\n${[...Object.keys(COMPUTER_COMMANDS), ...COMPUTER_OWN_COMMANDS, ...Object.keys(COMPUTER_REFUSED)].map(w => `  ${w} \n`).join("")}` };
    // Only the other computer knows whether it allows run-code.
    try {
      computerWire(a.args, { runCode: true });
      if (a.body.upload?.hostPath !== undefined) throw new Error("upload --host takes a file of the computer where the session is. Without --host, rech sends one of this computer");
    }
    catch (error) { return this.forbidden(a, c, word, error instanceof Error ? error.message : String(error), isNew); }
  }

  private forbidden(a: Command, c: Computer, word: string, detail: string, isNew: boolean): Answer {
    // Another place helps only when the command itself isn't possible there.
    const elsewhere = isNew || !Object.hasOwn(COMPUTER_REFUSED, word) ? "" : `. To do it on this computer: \`${this.line(a, "close")}\`, then \`${this.line(a, "open", undefined, "here")} <url>\``;
    return failed(`Nothing ran${elsewhere ? `: ${c.name} doesn't allow ${word} like this${elsewhere}` : ""}.${detail ? `${elsewhere ? "\n[rech]" : ""} ${detail}` : ""}`, c.name);
  }

  /** A new session, on the computer that was asked for. */
  private async place(a: Command, on: On): Promise<Answer | { b: Known; c: Computer }> {
    const c = this.all.find(x => x.name === on.computer), hint = on.from === "setting" ? ` (RECH_ON=${on.computer})` : "";
    if (!c) return failed(this.broken && !this.file ? `computers.json can't be used: ${this.broken}` : unknownComputer(on.computer, this.all) + hint);
    let email: string;
    try { email = await this.at.account(a.body); }
    catch (error) { return failed(error instanceof Error ? error.message : String(error)); }
    const account = c.accounts.find(x => same(x.email, email));
    if (!account) return failed(`${email} isn't accepted for ${c.name}${hint}. If ${c.name} has it too: \`rech computer set ${c.name} --profile ${word(email)}\``, c.name);
    const address = on.from === "option" ? undefined : ownAddress(a.args);
    if (address) return failed(`${address} would be ${c.name}'s own${hint}. To open this computer's: \`${this.line(a, "open", address, "here")}\`. If you mean ${c.name}'s: \`${this.line(a, "open", address, c.name)}\``, c.name);
    const unfit = this.unfit(a, c, true);
    if (unfit) return unfit;
    try {
      const b = this.places.bind({
        session: a.session, computer: c.id, project: createHash("sha256").update(String(a.body.identity?.key ?? "")).digest("hex").slice(0, 16),
        label: a.label, name: a.name, profile: account.remote, on: on.from as "option" | "setting", at: this.at.now(),
      });
      this.starts(b, true);
      return { b, c };
    } catch (error) { return failed(`Could not write down that this session is on ${c.name}, so nothing was sent: ${error instanceof Error ? error.message : error}`); }
  }

  /** Counted at once when its place is found, before anything else can look at the session. */
  private starts(b: Known, isOpen: boolean): void {
    const live = this.liveOf(b.session);
    live.commands++;
    if (isOpen) live.opening++;
  }

  private isOpeningHere(session: string): boolean {
    const live = this.live.get(session);
    return !!live && (live.here > 0 || this.isRetrying(live));
  }
  /** An `open` is under way there, or may be: then it stays there, whatever the other computer says. */
  private mayBeOpening(b: Known): boolean {
    const live = this.live.get(b.session);
    return !!live && (live.opening > 0 || this.isRetrying(live)) || this.mayComeUp(b);
  }
  /** An `open` got no answer: it may still come up there, although the other computer doesn't know of it. */
  private mayComeUp(b: Known): boolean { return b.lostAt !== undefined && isWithin(this.at.now(), b.lostAt, OPENING_MS); }
  /** The session was there. If more than one `open` was sent, the lost one can still be another. */
  private isUp(b: Known): void {
    if (b.opens > 1 || b.lostAt === undefined) return;
    b.lostAt = undefined;
    this.save();
  }

  /** Forgets a binding, unless another command of the session is under way, or an `open` was sent since: one too many does no harm. */
  private release(b: Known, own: number, opens = b.opens): boolean {
    if (this.places.bindings.get(b.session) !== b || (this.live.get(b.session)?.commands ?? 0) > own || b.opens !== opens) return false;
    this.places.bindings.delete(b.session);
    this.save();
    return true;
  }

  /** A command line for this very session. */
  private line(a: Pick<Command, "name" | "body">, command: string, address?: string, on?: string): string {
    // An account's name gives the same session with --profile. Any other spelling came with the address.
    const profile = String(a.body.identity?.profile ?? "");
    return ["rech", ...on ? [`--on ${on}`] : [], ...profile.includes("@") ? [`--profile ${word(profile)}`] : [],
      ...a.name ? [a.name.startsWith("iso_") ? `--isolate=${a.name.slice(4)}` : `-s=${a.name}`] : [], command, ...address ? [word(address)] : []].join(" ");
  }

  // ----- sending -----

  private async send(a: Command, b: Known, c: Computer, o: { isOpen: boolean; isClose: boolean; note?: string }): Promise<Answer> {
    const live = this.liveOf(b.session), opens = b.opens, isCrossed = o.isClose && live.opening > 0, sendBy = a.arrived + SEND_MS;
    const isRetry = o.isOpen && !!live.isRetry && this.isRetrying(live, a.arrived);
    let answer: any;
    try {
      a.leaves();
      const { upload, secret } = a.body;
      const body = {
        args: [...a.name ? [`-s=${a.name}`] : [], ...a.args],
        identity: { key: b.session, profile: b.profile, label: a.labelThere }, env: {}, ...this.at.me,
        ...(upload === undefined ? {} : { upload }), ...(typeof secret === "string" ? { secret } : {}),
      };
      try {
        if (!o.isClose) await this.settle(c, sendBy, o.isOpen ? b : undefined);
        answer = await this.run(c, body, a.args, sendBy, a.arrived + ANSWER_MS + recordHoldMs(a.args), () => { b.hasRun = true; });
      } catch (error) {
        if (error instanceof NotRun) return this.notRun(a, b, c, error, { ...o, opens });
        if (!(error instanceof NoAnswer)) throw error;
        if (o.isOpen) b.at = b.lostAt = this.at.now();
        if (error.message === TOO_LARGE) return failed(`Sent to ${c.name}, but its answer is too large to be shown (over ${ANSWER_BYTES / 1024 / 1024} MB). The command may have run; it was not repeated`, c.name);
        return failed(`Sent to ${c.name}, but no answer came. It may have run; it was not repeated. Look first: \`${this.line(a, "snapshot")}\``, c.name);
      }
      const reply = this.told(a, c, answer, o);
      if (o.isOpen) this.opened(live, reply.status !== 0 && EXTENSION_TIMEOUT.test(reply.stderr), isRetry);
      else if (!o.isClose) { if (reply.status === 0) this.isUp(b); }
      else return await this.closed(a, b, c, reply, live, { opens, isCrossed });
      return reply;
    } finally {
      live.commands--;
      if (o.isOpen) {
        if (!--live.opening) b.sentAt = undefined;
        if (this.places.bindings.get(b.session) === b) this.save();
      }
      this.tidy(b.session);
    }
  }

  /** `isCrossed`: an `open` was under way when this `close` went out. Either can have been carried out last. */
  private async closed(a: Command, b: Known, c: Computer, reply: Answer, live: Live, { opens, isCrossed }: { opens: number; isCrossed: boolean }): Promise<Answer> {
    if (this.isBetweenTries(live, a.arrived) || reply.status === 3) return reply; // or some of its tabs are left
    const isGone = reply.status === 0 && !isCrossed || await this.ask(c, [idThere(c, b)], this.at.now() + CHECK_ANSWER_MS).then(s => s.get(idThere(c, b)) === "none", () => false);
    if ((reply.tabs as { closed: number } | undefined)?.closed) this.isUp(b);
    if (this.mayComeUp(b)) {
      const note = `[rech] an earlier \`open\` got no answer and may still come up on ${c.name}. Close it again in ${OPENING_MS / 1000} s: \`${this.line(a, a.args.includes("--keep-tabs") ? "close --keep-tabs" : "close")}\`\n`;
      return { ...reply, status: reply.status || 3, stderr: reply.stderr + note };
    }
    if (isGone) this.release(b, 1, opens);
    return reply;
  }

  /** What the client gets of the other computer's answer: only what is expected, and nothing that is secret here. */
  private told(a: Command, c: Computer, answer: any, o: { isOpen: boolean; note?: string }): Answer {
    // From any other command it would only blank out words here, in every session.
    const secretOut = READS_SECRET.has(commandWordFirst(a.args)[0]!) && typeof answer.secretOut === "string" ? answer.secretOut as string : undefined;
    if (secretOut) this.at.isSecret(secretOut);
    const text = (v: unknown) => typeof v === "string" ? this.at.mask(v) : "";
    const status = Number.isInteger(answer.status) ? answer.status as number : 1, stderr = text(answer.stderr || answer.error);
    const where = status !== 0 && stderr ? `on ${c.name}:` : o.isOpen ? `this session is on ${c.name}` : `on ${c.name}`;
    const files = Array.isArray(answer.files) ? answer.files.filter((f: unknown) => typeof f === "string").map((f: string) => f.split("/").filter(part => part !== ".").join("/")) // the CLI writes ./shot.png
      .filter(isPlainPath).map((f: string) => `@${c.id}/${f}`) : [];
    const { closed, left } = answer.tabs ?? {};
    return {
      status, stdout: text(answer.stdout), stderr: `${o.note ? `[rech] ${o.note}\n` : ""}[rech] ${where}\n${stderr}`, files, computer: c.name,
      ...(answer.existingSession === true ? { existingSession: true } : {}),
      ...(secretOut === undefined ? {} : { secretOut }),
      // The same account is on both computers: nobody shall repair the healthy one.
      ...(status !== 0 && EXTENSION_TIMEOUT.test(stderr) ? { advice: `Repair it on ${c.name}: \`rech setup\` there. Or open it here: \`${this.line(a, "close")}\`, then \`${this.line(a, "open", undefined, "here")} <url>\`` } : {}),
      ...(Number.isInteger(closed) && Number.isInteger(left) ? { tabs: { closed, left } } : {}),
    };
  }

  private seen(c: Computer): string { const at = this.health.get(c.id)?.seen; return at ? ` (last seen ${ago(this.at.now() - at)})` : ""; }

  /** The error for a command that certainly didn't run, and what becomes of the binding. */
  private notRun(a: Command, b: Known, c: Computer, error: NotRun, o?: { isOpen: boolean; isClose: boolean; opens: number }): Answer {
    const own = o ? 1 : 0, close = this.line(a, "close"), isEmpty = error.why === "away" && !!this.health.get(c.id)?.isEmpty;
    const why = error.why === "restarting" ? `${c.name}'s daemon is restarting and didn't come back in time. Nothing was sent`
      : error.why === "closing" ? `${c.name} has yet to close an earlier session. Nothing was sent. Try again`
      : error.why === "old" ? `${c.name} doesn't understand this. Its rechrome${this.versionOf(c)} may be older than this one. Nothing ran`
      : `${c.name} doesn't answer${this.seen(c)}. Nothing was sent`;
    // It looks the same from here whether it is off or has removed this computer.
    const ended = isEmpty ? `. If it is on, it may have ended this computer's access: \`rech computer invite\` there makes a new link` : "";
    if (o?.isClose) {
      if (this.isBetweenTries(this.liveOf(b.session), a.arrived)) return failed(why, c.name);
      if (!this.release(b, own, o.opens)) return failed(`${why}. Another command of this session is under way`, c.name);
      const keepTabs = a.args.includes("--keep-tabs"), isOut = ["refused", "forbidden", "old"].includes(error.why);
      if (!isOut) {
        this.places.owed.push({ session: b.session, computer: c.id, name: b.name, profile: b.profile, at: this.at.now(), ...(keepTabs ? { keepTabs } : {}), ...(this.mayComeUp(b) ? { until: b.lostAt! + OPENING_MS } : {}) });
        this.save();
      }
      const text = !isOut ? `${c.name} doesn't answer${this.seen(c)}. This session is free again, and ${c.name} ${keepTabs ? "ends it there" : "closes these tabs"} when it is back${ended}`
        : `${error.why === "refused" ? `${c.name} refuses this computer` : `${c.name} doesn't let this computer use that profile any more`}. This session is free again, but its tabs there may still be open`;
      return { ...failed(text, c.name), status: 3 };
    }
    // Of a new session, nothing is there. `hasRun`: another `open` of it may have got through, meanwhile or before.
    const isFree = !b.hasRun;
    if (isFree) this.release(b, own);
    if (error.why === "forbidden") {
      const detail = this.at.mask(error.detail).trim();
      return this.forbidden(a, c, commandWordFirst(a.args)[0] ?? "", detail && `On ${c.name}:\n${detail}`, isFree);
    }
    if (error.why === "refused") return failed(`${c.name} refuses this computer. New link: \`rech computer invite\` there${isFree ? "" : `. To give this session up: \`${close}\``}`, c.name);
    if (error.why !== "away") return failed(why, c.name);
    return failed(isFree ? `${why}. Wake it, or stay here: \`${this.line(a, "open", undefined, "here")} <url>\`${ended}` : `${why}. This session's tabs are there. Wake it, or give the session up: \`${close}\`${ended}`, c.name);
  }

  private versionOf(c: Computer): string { const v = this.health.get(c.id)?.version; return v ? ` (${v})` : ""; }

  // ----- the other computer -----

  private note(c: Computer, state: Health["state"], version?: string, isEmpty = false): void {
    const before = this.health.get(c.id);
    if (before?.state !== state && (before || state !== "up")) this.at.log(`computer ${c.name}: ${state === "up" ? "answers again" : state === "down" ? "doesn't answer" : "refuses this computer"}`);
    this.health.set(c.id, { state, seen: state === "up" ? this.at.now() : before?.seen, version: version ?? before?.version, isEmpty });
  }

  /** Until it is answered, or may have been. While nothing was sent, a computer that was there a moment ago gets another try. */
  private async attempt(c: Computer, m: Message): Promise<any> {
    const seen = this.health.get(c.id)?.seen ?? -Infinity;
    let isRestarting = false;
    for (;;) {
      let reply: Reply | undefined;
      try { reply = await this.at.way.request(c, m); }
      catch (error) {
        if (!(error instanceof NoAnswer) || error.sent) { if (error instanceof NoAnswer) this.at.log(`computer ${c.name}: no answer to ${m.path.replace(/\?.*/, "")}: ${error.message}`); throw error; }
        const now = this.at.now();
        if (now + 300 >= m.sendBy || !isRestarting && !isWithin(now, seen, RECENT_MS)) {
          if (this.health.get(c.id)?.state !== "down") this.at.log(`computer ${c.name}: nothing sent: ${error.message}`); // not at every check
          this.note(c, "down", undefined, error.message.includes(NOBODY_THERE));
          throw new NotRun(isRestarting ? "restarting" : "away");
        }
      }
      if (reply) {
        const { status, body } = reply;
        if (status === 503 && body?.restarting === true) {
          isRestarting = true;
          if (this.at.now() + 300 >= m.sendBy) throw new NotRun("restarting");
        } else if (status === 401 || status === 403 && typeof body?.error === "string") {
          this.note(c, "refused");
          throw new NotRun("refused");
        } else {
          if (body) this.note(c, "up", plain(body.version));
          if (status === 403) throw new NotRun("forbidden", String(body?.stderr ?? ""));
          if (status === 404) throw new NotRun("old");
          // A proxy in between, for example. Whether it has passed the command on is not known.
          if (!body || typeof body !== "object") throw new NoAnswer(new Error(`HTTP ${status}`), true);
          return body;
        }
      }
      await this.at.sleep(300);
    }
  }

  /** `sent`: called unless it is certain that nothing arrived. */
  private async run(c: Computer, body: object, args: string[], sendBy: number, until: number, sent: () => void): Promise<any> {
    try {
      const answer = await this.attempt(c, { method: "POST", path: "/run", body, args, sendBy, until });
      sent();
      return answer;
    } catch (error) { if (error instanceof NoAnswer) sent(); throw error; }
  }

  /** What these sessions are doing there. */
  private async ask(c: Computer, ids: string[], sendBy: number): Promise<Map<string, SessionState>> {
    const found = new Map<string, SessionState>();
    for (let i = 0; i < Math.max(1, ids.length); i += ASK_AT_ONCE) {
      const query = new URLSearchParams(ids.slice(i, i + ASK_AT_ONCE).map(id => ["session", id]));
      let body: any;
      try { body = await this.attempt(c, { method: "GET", path: `/load${ids.length ? `?${query}` : ""}`, sendBy, until: sendBy }); }
      catch (error) { throw error instanceof NoAnswer ? new NotRun("away") : error; } // it only asks
      for (const [id, state] of Object.entries(body.sessions ?? {})) if (STATES.has(state)) found.set(id, state as SessionState);
    }
    return found;
  }

  /**
   * Closes what is owed, before anything else goes there: the next session of the same name has the same id, and a late
   * `close` would end it. One that has to be repeated, because an `open` may still come up there, waits for the next
   * `check`. Until then, a new `open` of that session (`mine`) takes it over,
   * and with it that an earlier one may still come up.
   */
  private async settle(c: Computer, sendBy: number, mine?: Known): Promise<void> {
    let late: Promise<never> | undefined;
    for (;;) {
      let run = this.settling.get(c.id);
      if (!run) {
        if (!this.places.owed.some(o => o.computer === c.id && !this.paid.has(o))) break;
        run = this.payAll(c, sendBy).finally(() => this.settling.delete(c.id));
        this.settling.set(c.id, run);
        run.catch(() => {});
      }
      if (!late) {
        late = this.at.sleep(Math.max(0, sendBy - this.at.now())).then(() => { throw new NotRun("closing"); });
        late.catch(() => {});
      }
      await Promise.race([run, late]);
    }
    const taken = mine ? this.places.owed.filter(o => o.computer === c.id && o.session === mine.session) : [];
    if (!mine || !taken.length) return;
    for (const o of taken) if (this.mayStillComeUp(o)) {
      mine.lostAt = Math.max(mine.lostAt ?? 0, o.until! - OPENING_MS);
      mine.opens++;
      mine.hasRun = true;
    }
    this.places.owed = this.places.owed.filter(o => !taken.includes(o));
    this.save();
  }

  private mayStillComeUp(o: Owed): boolean { return !!o.until && o.until > this.at.now() && o.until - this.at.now() <= OPENING_MS; }

  /** Once each. */
  private async payAll(c: Computer, sendBy: number): Promise<void> {
    for (;;) {
      const owed = this.places.owed.filter(o => o.computer === c.id && !this.paid.has(o));
      if (!owed.length) return;
      const states = await this.ask(c, owed.map(o => idThere(c, o)), sendBy);
      for (const o of owed) {
        if (states.get(idThere(c, o)) !== "none") {
          const args = ["close", ...o.keepTabs ? ["--keep-tabs"] : []];
          const body = { args: [...o.name ? [`-s=${o.name}`] : [], ...args], identity: { key: o.session, profile: o.profile, label: "" }, env: {}, ...this.at.me };
          const now = this.at.now();
          try { await this.run(c, body, args, now + SEND_MS, now + ANSWER_MS, () => {}); }
          catch (error) { if (!(error instanceof NotRun && error.why === "forbidden")) throw error instanceof NoAnswer ? new NotRun("closing") : error; } // its profile isn't shared any more
          this.at.log(`computer ${c.name}: closed session ${o.session}, as asked at ${clock(o.at)}`);
        }
        if (this.mayStillComeUp(o)) { this.paid.add(o); continue; }
        this.places.owed = this.places.owed.filter(x => x !== o);
        this.save();
      }
    }
  }

  /**
   * From time to time: sends what is owed, and forgets sessions that ended there without a `close` from here, such as bare
   * `--isolate` ones. Only computers with something of this one are asked.
   */
  async check(): Promise<void> {
    if (this.isChecking || isWithin(this.at.now(), this.checkedAt, CHECK_MS)) return;
    this.isChecking = true;
    this.checkedAt = this.at.now();
    try { await Promise.all(this.all.map(c => this.checkOne(c).catch(() => {}))); }
    finally { this.isChecking = false; }
    for (const session of [...this.live.keys()]) this.tidy(session);
  }

  private async checkOne(c: Computer): Promise<void> {
    const bound = [...this.places.bindings.values()].filter(b => b.computer === c.id);
    if (this.health.get(c.id)?.state === "refused" || !bound.length && !this.places.owed.some(o => o.computer === c.id)) return;
    const sendBy = () => this.at.now() + CHECK_ANSWER_MS;
    if (!this.settling.has(c.id)) for (const o of this.places.owed) if (o.computer === c.id) this.paid.delete(o);
    await this.settle(c, sendBy());
    if (!bound.length) return;
    const states = await this.ask(c, bound.map(b => idThere(c, b)), sendBy());
    let isChanged = false;
    for (const b of bound) {
      const isQuiet = !this.live.get(b.session)?.commands && !this.mayBeOpening(b);
      if (states.get(idThere(c, b)) !== "none" || !isQuiet || isWithin(this.at.now(), b.at, FORGET_MS)) { b.missed = 0; continue; }
      b.missed = (b.missed ?? 0) + 1;
      if (b.missed < 2 || this.places.bindings.get(b.session) !== b) continue;
      this.places.bindings.delete(b.session);
      isChanged = true;
    }
    if (isChanged) this.save();
  }

  // ----- lists -----

  private async each<T>(ask: (c: Computer) => Promise<T>): Promise<{ c: Computer; got?: T }[]> {
    return Promise.all(this.all.map(async c => ({ c, got: await ask(c).catch(() => undefined) })));
  }

  /** For `rech computer`, without the keys. `open`: this computer's sessions there. */
  async list(): Promise<object[]> {
    const told = await this.each(async c => {
      const bound = [...this.places.bindings.values()].filter(b => b.computer === c.id), started = this.at.now();
      const body = await this.attempt(c, { method: "GET", path: "/load", sendBy: started + CHECK_ANSWER_MS, until: started + CHECK_ANSWER_MS });
      await this.settle(c, started + CHECK_ANSWER_MS).catch(() => {});
      const again = this.at.now(); // the first one may have had to connect
      const states = await this.ask(c, bound.map(b => idThere(c, b)), again + CHECK_ANSWER_MS);
      return {
        ms: this.at.now() - again, open: bound.filter(b => states.get(idThere(c, b)) !== "none").map(b => ({ session: b.name || "default", client: b.label, profile: this.email(c, b.profile) })),
        profiles: Array.isArray(body.profiles) ? body.profiles.map((p: unknown) => shortText(p)).filter(Boolean) : [],
      };
    });
    return told.map(({ c, got }) => {
      const h = this.health.get(c.id);
      return {
        id: c.id, name: c.name, state: got ? "up" : h?.state === "refused" ? "refused" : "down", ...(h?.seen ? { lastSeen: h.seen } : {}), ...(h?.version ? { version: h.version } : {}), ...(!got && h?.isEmpty ? { mayHaveEnded: true } : {}),
        accounts: c.accounts.map(x => x.email), routes: c.routes.map(r => "http" in r ? "http" : "webrtc"),
        ...got ?? { bound: [...this.places.bindings.values()].filter(b => b.computer === c.id).length }, owed: this.places.owed.filter(o => o.computer === c.id).length,
      };
    });
  }

  private email(c: Computer, remote: string): string { return c.accounts.find(x => x.remote === remote)?.email ?? remote; }

  /** A row of B's list as this computer knows it: there, all of them have the same label. */
  private row(c: Computer, r: any) {
    const b = [...this.places.bindings.values()].find(x => x.computer === c.id && idThere(c, x) === r.id);
    const lastUsed = Number.isInteger(r.lastUsed) && r.lastUsed >= 0 && r.lastUsed <= 8.64e15 ? r.lastUsed as number : 0; // what a date can be
    const version = plain(r.version);
    return { b, row: { session: plain(r.session) ?? "?", profile: b ? this.email(c, b.profile) : plain(r.profile), client: b?.label ?? plain(r.client), lastUsed, live: r.live === true, ...(version ? { version } : {}), computer: c.name } };
  }
  private rows(c: Computer, list: unknown) { return (Array.isArray(list) ? list : []).filter(r => r && typeof r === "object").map(r => ({ r, ...this.row(c, r) })); }

  /** This computer's sessions on the others. `unanswered`: who didn't say. */
  async sessions(): Promise<{ rows: object[]; unanswered: string[] }> {
    const told = await this.each(async c => {
      const by = this.at.now() + CHECK_ANSWER_MS, body = await this.attempt(c, { method: "GET", path: "/sessions", sendBy: by, until: by });
      if (!Array.isArray(body.sessions)) return;
      const known = this.rows(c, body.sessions), listed = new Set(known.map(k => k.b));
      // After a crash its list is empty, but its sessions are open.
      const others = [...this.places.bindings.values()].filter(b => b.computer === c.id && !listed.has(b));
      const states = others.length ? await this.ask(c, others.map(b => idThere(c, b)), by) : new Map<string, SessionState>();
      return [...known.map(k => k.row), ...others.flatMap(b => {
        const state = states.get(idThere(c, b)) ?? "none";
        return state === "none" ? [] : [{ session: b.name || "default", profile: this.email(c, b.profile), client: b.label, lastUsed: 0, live: state === "open", computer: c.name }];
      })];
    });
    return { rows: told.flatMap(t => t.got ?? []), unanswered: told.filter(t => !t.got).map(t => t.c.name) };
  }

  /** The names of the sessions that are elsewhere, without asking there. */
  get names(): string[] { return [...this.places.bindings.values()].map(b => b.name || "default"); }

  async prune(idleMs: number, dryRun: boolean): Promise<{ rows: object[]; unanswered: string[] }> {
    // It closes one after the other, and meanwhile a session may be opened again.
    const before = new Map([...this.places.bindings.values()].map(b => [b, b.opens]));
    const told = await this.each(c => { const now = this.at.now(); return this.attempt(c, { method: "POST", path: "/sessions/prune", body: { idleMs, dryRun }, sendBy: now + SEND_MS, until: now + 240_000 }); });
    const rows = told.flatMap(({ c, got }) => this.rows(c, got?.pruned).map(({ r, b, row }) => {
      if (b && !dryRun && !r.tabsLeft && before.has(b) && !this.mayBeOpening(b)) this.release(b, 0, before.get(b));
      return { ...row, ...(Number.isInteger(r.tabsLeft) && r.tabsLeft > 0 ? { tabsLeft: r.tabsLeft } : {}) };
    }));
    return { rows, unanswered: told.filter(t => !Array.isArray(t.got?.pruned)).map(t => t.c.name) };
  }

  /** For `rech computer rm --close`: ends every session of this computer there. How many are left. */
  async closeAll(name: string): Promise<number> {
    const c = this.all.find(x => x.name === name);
    if (!c) return 0;
    await this.settle(c, this.at.now() + SEND_MS).catch(() => {});
    const bound = [...this.places.bindings.values()].filter(b => b.computer === c.id);
    await Promise.all(bound.map(b => {
      this.starts(b, false);
      return this.send({ session: b.session, name: b.name, args: ["close"], body: {}, label: b.label, labelThere: "", arrived: this.at.now(), leaves: () => {} }, b, c, { isOpen: false, isClose: true });
    }));
    return [...this.places.bindings.values(), ...this.places.owed].filter(p => p.computer === c.id).length;
  }

  /** Whether `told` gave this name to a file: one of this computer may begin with an @ too. */
  hasFile(name: string): boolean { return this.all.some(c => name.startsWith(`@${c.id}/`)); }

  /** A file there, by the name that `told` gave it: `@<computer>/<name>`. */
  async download(name: string, signal?: AbortSignal): Promise<Response | undefined> {
    const [, id, path] = /^@([\w-]+)\/([\s\S]+)$/.exec(name) ?? [], c = id && this.byId(id);
    if (!c || !isPlainPath(path!)) return;
    return this.at.way.file(c, `/files/${path!.split("/").map(encodeURIComponent).join("/")}`, signal);
  }

  close(): void { this.at.way.close(); }
}

const isPlainPath = (path: string) => !/[\\\0]/.test(path) && path.split("/").every(part => part && part !== "." && part !== "..");
const EXTENSION_TIMEOUT = /Extension connection timeout/i;
const failed = (text: string, computer?: string): Answer => ({ status: 1, stdout: "", stderr: `[rech] ${text}\n`, files: [], notReplayed: true, ...(computer ? { computer } : {}) });
