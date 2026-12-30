// Several computers of the same person (README "Use several computers"). This daemon (A) forwards the commands of a session
// that is on another one (B) to B's daemon, which has let this computer in with `rech computer invite` (computer-share.ts).
// What must always hold:
// - Without ~/.rechrome/computers.json none of this runs.
// - Which computer a session is on, its binding, is on disk before the first byte leaves. It never changes: if B is gone,
//   that is an error with B's name in it.
// - A command is sent again only when it is certain that it has not run. "Probably not" counts as sent.
// - B gets sessions only for accounts that were accepted here. What it says about itself later adds none.
// - rech chooses a computer by itself only after `rech computer on` here (`isOn`), only for a new session, and only for a
//   program. Until then nobody is asked how busy they are.
// The clock and the way to the others are passed in, for the tests and for a computer without a daemon.
import { createHash, randomBytes } from "crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { isIP } from "net";
import { homedir, networkInterfaces } from "os";
import { isAbsolute, join } from "path";
import { appendAudit, type AuditMeta } from "./audit.ts";
import { NoAnswer, PersistentTransportPool, TOO_LARGE, type ClientDaemonRunRequest } from "./client-daemon.ts";
import { choose, cost, hasToAsk, hearLoad, HERE, isCurrent, POLICIES, START_MS, type Load, type OtherComputer, type Policy, type Situation } from "./computer-load.ts";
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
/** `share` and `device`: what this computer is there. `machine`: which computer it is, whatever it is called. `drain`: no new sessions. */
export type Computer = { id: string; name: string; key: string; share: string; device: string; machine?: string; accounts: Account[]; routes: Route[]; speed?: number; drain?: boolean };
/** The names of the settings are Caddy's, except `enabled`, `speed` and `least_time`. */
export type ComputersFile = {
  version: 1; enabled?: boolean; lb_policy?: Policy; lb_retries?: number; lb_try_duration?: string; dial_timeout?: string;
  health_interval?: string; health_timeout?: string; fail_duration?: string; max_fails?: number; here?: { speed?: number };
  computers: Computer[];
};

const NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/;
export const meansHere = (name: string) => name === "here" || name === "this";
export function checkComputerName(name: string): string {
  if (!NAME.test(name)) throw new Error(`Computer names use a-z, 0-9, "-" and "_" (up to 31), e.g. desk; got "${name}"`);
  if (meansHere(name)) throw new Error(`"${name}" means this computer. Pick another name.`);
  return name;
}

const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
/** For words that are shown: they can quote a key that stands in the wrong field, or a link. */
export const withoutKeys = (text: string) => text.replace(/rech1_\w+/g, "rech1_…");
/** Of what is shown in lists. */
const isShown = (v: unknown): v is string => isText(v) && withoutKeys(v) === v;

const TIMES = { lb_try_duration: "5s", dial_timeout: "3s", health_interval: "30s", health_timeout: "5s", fail_duration: "30s" };
/** The settings that only the file and the settings window have, with what counts when they aren't there. */
export const FINE_SETTINGS = { lb_retries: 2, max_fails: 1, ...TIMES };
const UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
const KNOWN_KEYS = new Set(["version", "enabled", "lb_policy", "here", "computers", ...Object.keys(FINE_SETTINGS)]);
/** `typed`: as it was written, for the error. */
export const checkSpeed = (v: unknown, typed = v): number => {
  if (typeof v !== "number" || !(v >= 0.01 && v <= 100)) throw new Error(`speed is a number from 0.01 to 100: 2 counts as twice as fast; got ${JSON.stringify(typed)}`);
  return v;
};
export const checkPolicy = (v: unknown): Policy => {
  if (!POLICIES.includes(v as Policy)) throw new Error(`there is no policy ${JSON.stringify(v)}. There is: ${POLICIES.join(", ")}`);
  return v as Policy;
};

/** What the file says about choosing, in ms. Only `true` turns it on: anything else is no decision of a person. */
function settingsOf(file?: ComputersFile) {
  const time = (key: keyof typeof TIMES) => {
    const [, n, unit] = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(file?.[key] ?? TIMES[key])) ?? [];
    if (!unit || !Number(n)) throw new Error(`${key} is a time such as ${TIMES[key]}`);
    return Number(n) * UNITS[unit]!;
  };
  const count = (key: "lb_retries" | "max_fails", least: number) => {
    const n = file?.[key] ?? FINE_SETTINGS[key];
    if (!Number.isInteger(n) || n < least) throw new Error(`${key} is a whole number from ${least} on`);
    return n;
  };
  return {
    isEnabled: file?.enabled === true, policy: checkPolicy(file?.lb_policy ?? "least_time"), speed: checkSpeed(file?.here?.speed ?? 1),
    retries: count("lb_retries", 0), maxFails: count("max_fails", 1),
    tryMs: time("lb_try_duration"), dialMs: time("dial_timeout"), everyMs: time("health_interval"), answerMs: time("health_timeout"), failMs: time("fail_duration"),
  };
}

/** Whether rech chooses among them, as this file says. */
export const isBalancing = (file: ComputersFile | undefined): boolean => file?.enabled === true && file.computers.length > 0;

function checkFile(value: unknown): ComputersFile {
  const file = value as ComputersFile;
  if (file?.version !== 1 || !Array.isArray(file.computers)) throw new Error("it needs version 1 and a list of computers");
  settingsOf(file);
  const seen = new Set<string>();
  for (const c of file.computers) {
    if (c?.speed !== undefined) checkSpeed(c.speed);
    const what = `"${c?.name ?? "?"}"`;
    checkComputerName(String(c?.name));
    if (!isShown(c.id) || ![c.share, c.device].every(isText) || !/^[\w-]+$/.test(c.id) || !parseToken(String(c.key)).ok) throw new Error(`the entry of ${what} is incomplete`);
    if (!Array.isArray(c.accounts) || !c.accounts.every(a => isShown(a?.email) && isShown(a.remote))) throw new Error(`the accounts of ${what} need an email and a remote name`);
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

/** Its errors hold no key. The parser's own one quotes what it can't read. */
function parseFile(text: string): ComputersFile {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("it is not valid JSON"); }
  try { return checkFile(value); } catch (error) { throw new Error(withoutKeys((error as Error).message)); }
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

// ---------- changing the file: `rech computer` and the settings window ----------

const NO_OTHERS = "There are no other computers yet. On the other one: rech computer invite     Then here: rech computer add -";
/** `by`: who did it, for the audit trail. */
type By = Pick<AuditMeta, "by">;
const TERMINAL: By = { by: { kind: "terminal" } };
const noted = (event: string, detail: string, by: By) => { appendAudit({ kind: "share", event, detail, ...by }); };

/** Throws when a new computer can't have this name. */
export function freeName(name: string, all: { name: string }[]): string {
  const wanted = checkComputerName(name.trim().toLowerCase());
  if (all.some(c => c.name === wanted)) throw new Error(`There is a "${wanted}" already. Pick another name.`);
  return wanted;
}

export async function addComputer(c: Computer, by = TERMINAL): Promise<void> {
  await updateComputers(file => {
    if (file.computers.some(x => x.name === c.name)) throw new Error(`There is a "${c.name}" by now. Make a new link on the other computer: rech computer invite`);
    file.computers.push(c);
  });
  noted("computer-added", `${c.name}, for ${c.accounts.map(a => a.email).join(", ")}`, by);
}

/** `speed`: this computer's. `fine`: some of FINE_SETTINGS; null puts one back to what is usual. */
export type Choice = { enabled?: boolean; policy?: string; speed?: number; fine?: Record<string, unknown> };
/**
 * Changes how rech chooses, which only means something with other computers. Nothing but `enabled: true` turns it on: whose
 * sessions go elsewhere decides that here, by hand.
 */
export async function changeChoice({ enabled, policy, speed, fine = {} }: Choice, by = TERMINAL): Promise<void> {
  const needsOthers = (file?: ComputersFile) => { if (enabled !== false && !file?.computers.length) throw new Error(NO_OTHERS); };
  const known = await readComputers();
  needsOthers(known);
  if (!known) return; // nothing to turn off
  for (const key of Object.keys(fine)) if (!Object.hasOwn(FINE_SETTINGS, key)) throw new Error(`There is no setting ${JSON.stringify(key)}. There is: ${Object.keys(FINE_SETTINGS).join(", ")}`);
  await updateComputers(file => {
    needsOthers(file);
    if (enabled !== undefined) file.enabled = enabled;
    if (policy !== undefined) file.lb_policy = checkPolicy(policy);
    if (speed !== undefined) file.here = { ...file.here, speed: checkSpeed(speed) };
    for (const [key, value] of Object.entries(fine)) if (value === null) delete file[key as keyof typeof FINE_SETTINGS]; else Object.assign(file, { [key]: value });
  });
  if (enabled !== undefined) noted("computer-choice", enabled ? "on" : "off", by);
  if (policy !== undefined) noted("computer-choice", `policy ${policy}`, by);
  if (speed !== undefined) noted("computer-changed", `this computer, speed ${speed}`, by);
  const set = Object.entries(fine).map(([key, value]) => `${key} ${value ?? "as usual"}`);
  if (set.length) noted("computer-choice", set.join(", "), by);
}

/** The accounts to accept, with the other computer's names for them. `theirs`: what it lets this computer use, if it answers. */
export function accountsToAccept(c: Computer, emails: string[], theirs: string[] | undefined): Account[] {
  if (!theirs) throw new Error(`${c.name} doesn't answer, so rech can't see which profiles it lets this computer use. Nothing was changed.`);
  return emails.map(email => {
    const remote = theirs.find(p => same(p, email));
    if (!email.includes("@") || !remote) throw new Error(`${c.name} doesn't let this computer use ${email}. It has: ${theirs.join(", ")}. Nothing was changed.`);
    return { email, remote };
  });
}

export type ComputerChange = { name?: string; speed?: number; drain?: boolean; accept?: Account[] };
export const describeChange = ({ speed, drain }: ComputerChange) => [...speed === undefined ? [] : [`speed ${speed}`], ...drain === undefined ? [] : [drain ? "no new sessions" : "takes new sessions"]].join(", ");
/** Changes one computer, and only what is named. Its name afterwards. */
export async function changeComputer(c: Computer, change: ComputerChange, by = TERMINAL): Promise<string> {
  const { speed, drain, accept = [] } = change, name = change.name === undefined ? undefined : checkComputerName(change.name.trim().toLowerCase());
  await updateComputers(file => {
    const entry = file.computers.find(x => x.id === c.id);
    if (!entry) throw new Error(`${c.name} was removed meanwhile.`);
    if (name) {
      if (file.computers.some(x => x.name === name && x.id !== c.id)) throw new Error(`There is a "${name}" already.`);
      entry.name = name;
    }
    if (speed !== undefined) entry.speed = checkSpeed(speed);
    if (drain !== undefined) entry.drain = drain;
    entry.accounts = [...entry.accounts.filter(a => !accept.some(x => same(x.email, a.email))), ...accept];
  });
  const now = name ?? c.name, said = describeChange(change);
  if (said) noted("computer-changed", `${now}, ${said}`, by);
  if (name) noted("computer-renamed", `${c.name}, now ${name}`, by);
  if (accept.length) noted("computer-account", `${now}, for ${accept.map(a => a.email).join(", ")}`, by);
  return now;
}

type SessionThere = { session: string; client: string; profile: string };
/** What `rech computer` says of one. `open`: this computer's sessions there; without an answer, `bound` is how many there may be. */
export type AskedComputer = { state: string; open?: SessionThere[]; bound?: number; owed: number; profiles?: string[] };
/** `why`: it wasn't removed. `close` would end its sessions first, and `anyway` leaves them. */
export type NotRemoved = { why: string; kind: "open" | "unclosed" | "owed" | "unknown"; next: "close" | "anyway"; open?: SessionThere[] };
/** Forgets a computer here. `ask`: what it says now; undefined when this can't be found out. `closeAll`: how many are left. */
export async function removeComputer(c: Computer, o: { close?: boolean; anyway?: boolean }, at: { ask: () => Promise<AskedComputer | undefined>; closeAll: () => Promise<number> }, by = TERMINAL): Promise<NotRemoved | undefined> {
  const other = await at.ask(), sessions = (n: number) => n === 1 ? "1 session" : `${n} sessions`;
  if (other?.open) {
    if (other.open.length && !o.close) return { kind: "open", next: "close", open: other.open, why: `This computer has ${other.open.length} open session${other.open.length === 1 ? "" : "s"} on ${c.name}, so nothing was removed.` };
    if (o.close) {
      const left = await at.closeAll();
      if (left) return { kind: "unclosed", next: "close", why: `${sessions(left)} on ${c.name} did not close completely, so nothing was removed.` };
    } else if (other.owed && !o.anyway) return { kind: "owed", next: "anyway", why: `${c.name} has yet to close ${sessions(other.owed)} of this computer, so nothing was removed.` };
  } else if (!o.anyway) {
    const count = other && (other.bound ?? 0) + other.owed;
    return { kind: "unknown", next: "anyway", why: `${c.name} ${other?.state === "refused" ? "refuses this computer" : "can't be asked"}, so ${count === undefined ? "sessions" : sessions(count)} of this computer may be left open there.` };
  }
  // Without others, nobody could have turned choosing on: the next one that is added must find it off.
  const isOff = await updateComputers(file => {
    file.computers = file.computers.filter(x => x.id !== c.id);
    if (file.computers.length || !file.enabled) return false;
    file.enabled = false;
    return true;
  });
  noted("computer-removed", c.name, by);
  if (isOff) noted("computer-choice", "off: there are no other computers", by);
}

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
export type Binding = Place & { number: number; project: string; label: string; on: "option" | "setting" | "policy"; opens: number; lostAt?: number };
/** What only this process knows: whether anything was sent for it, when the last `open` under way was sent, how often it was missing there. */
type Known = Binding & { hasRun?: boolean; sentAt?: number; missed?: number };
/** A `close` that the other computer has yet to get. `until`: so long an `open` from before it may still come up there. */
export type Owed = Place & { keepTabs?: true; until?: number };
/**
 * What is remembered of a project while rech chooses. `last`: the computer of its last session, where somebody may have
 * signed in. `needs`: what another computer has refused it, which its next sessions shall find.
 */
type Project = { project: string; profile: string; last: string; needs: string[]; at: number };
/** An `open` under way on this computer. After a crash it may still come up. */
type OpeningHere = { session: string; at: number };

const isPlace = (p: any) => [p?.session, p?.computer, p?.profile].every(isText) && typeof p.name === "string" && Number.isFinite(p.at);

/** ~/.rechrome/computer-sessions.json. Only the daemon writes it, at once, and only when something in it changes. */
export class Places {
  bindings = new Map<string, Known>();
  owed: Owed[] = [];
  here: OpeningHere[] = [];
  projects: Project[] = [];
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
      const { bindings, owed, here = [], projects = [], ...rest } = JSON.parse(text);
      if (rest.version !== 1 || !Array.isArray(bindings) || !Array.isArray(owed) || !bindings.every(b => isPlace(b) && Number.isInteger(b.number)) || !owed.every(isPlace) || !Array.isArray(here)) throw new Error("something in it isn't as rech writes it");
      this.bindings = new Map(bindings.map((b: Binding) => [b.session, { ...b, hasRun: true, opens: Number.isInteger(b.opens) ? b.opens : 2 }]));
      this.owed = owed;
      this.here = here.filter(h => isText(h?.session) && Number.isFinite(h.at));
      this.projects = (Array.isArray(projects) ? projects : []).filter(p => [p?.project, p?.profile, p?.last].every(isText) && Array.isArray(p.needs) && p.needs.every(isText) && Number.isFinite(p.at));
      this.rest = rest;
      this.next = Math.max(0, ...bindings.map((b: Binding) => b.number)) + 1;
    } catch (error) { this.damaged = error instanceof Error ? error.message : String(error); }
  }

  save(): void {
    if (this.damaged) throw new Error(`${this.path} can't be read (${this.damaged})`);
    const bindings = [...this.bindings.values()].map(({ hasRun, sentAt, missed, ...b }) => sentAt === undefined ? b : { ...b, lostAt: Math.max(sentAt, b.lostAt ?? sentAt) });
    const temp = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ ...this.rest, bindings, owed: this.owed, ...(this.here.length ? { here: this.here } : {}), ...(this.projects.length ? { projects: this.projects } : {}) }, null, 1) + "\n", { mode: 0o600 });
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

/**
 * `sendBy` and `until` are times: when it has to be sent, and when its answer is no longer waited for. `once`: another
 * computer can take it, so a second try here isn't worth the time.
 */
export type Message = { method: "GET" | "POST"; path: string; body?: unknown; args?: string[]; sendBy: number; until: number; dialMs?: number; once?: boolean };
/** `ms`: how long the answer took, unless it had to connect first. */
export type Reply = { status: number; body: any; ms?: number };
export interface Way {
  /** The other computer's answer, or a NoAnswer that says whether it can have got the message. */
  request(c: Computer, m: Message): Promise<Reply>;
  /** One of its files, as it comes. */
  file(c: Computer, path: string, signal?: AbortSignal): Promise<Response>;
  close(): void;
}

const ownAddresses = () => new Set(Object.values(networkInterfaces()).flatMap(list => (list ?? []).map(i => i.address.toLowerCase())));
const FILE_DIAL_MS = 10_000;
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
      const send = async (what: Omit<Message, "sendBy">, dialMs: number): Promise<Reply> => {
        const asked = this.to(c, route, what, dialMs), isOpen = this.heard.has(key), start = performance.now();
        try {
          const { status, body } = await this.pool.exchange(asked), ms = performance.now() - start;
          this.heard.set(key, Date.now());
          this.last = "http" in route ? "http" : "webrtc";
          let answer: unknown;
          try { answer = JSON.parse(body); } catch { /* not a daemon's */ }
          return { status, body: answer, ...(isOpen ? { ms } : {}) };
        } catch (error) {
          this.pool.forget(asked);
          this.heard.delete(key);
          throw error;
        }
      };
      const heard = this.heard.get(key);
      if (heard !== undefined && Date.now() - heard > QUIET_MS) {
        // A question for `/load` is such a look itself. A second one would double the way, and an `open` waits only ASK_MS.
        const isLook = m.path.startsWith("/load"), until = Date.now() + LOOK_MS;
        try {
          const reply = await send(isLook ? { ...m, until: Math.min(m.until, until) } : { method: "GET", path: "/load", until }, LOOK_MS);
          if (isLook) return reply;
        } catch { /* a new connection, below */ }
      }
      if (left() <= 0) throw new NoAnswer(new Error("it took too long to connect"), false);
      return send(m, "http" in route ? Math.min(m.dialMs ?? 3_000, left()) : left());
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
  /** The request: `identity`, `upload`, `secret`, `on`, and `balance`: a program asks, and nothing on its side says where. */
  body: any;
  /** Who asks, as this computer shows it, and as the other one may see it: without a folder. */
  label: string; labelThere: string;
  arrived: number;
  /** Called before it is sent. */
  leaves: () => void;
};
/** `done`: once this computer has carried the command out. `noAnswer`: Chrome's extension didn't answer an `open`. `isOpened`: it did. */
export type Here = { note?: string; done: (noAnswer: boolean, isOpened?: boolean) => void };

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
  /** Why that profile is only here: it is one for tests, or not the registered one. */
  onlyHere: (body: any) => Promise<string | undefined>;
  /** How busy this computer is, as last measured, and how many sessions are open on it. */
  load: () => Load | undefined;
  count: () => number;
  random?: () => number;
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
/** What a computer has said about itself. `ready`: the profiles in which a session can probably open. `open`: how many sessions it has. */
type Told = { at: number; load?: Load; isOld: boolean; profiles: string[]; ready: string[]; allows: string[]; open: number; isAccepting: boolean };
/**
 * `isEmpty`: the signal server answers, but nobody is there: the other computer is off, or has ended the access. `fails`: when
 * it couldn't be reached. `trips`: how long its last answers took. `at`: when it was last asked. `looked`: what the last
 * look (`rech computer`, the settings window) has found.
 */
type Health = { state: "up" | "down" | "refused"; at: number; looked?: { ms: number; profiles: string[] }; seen?: number; version?: string; isEmpty?: boolean; fails: number[]; trips: number[]; told?: Told };
/**
 * A session with something under way. `retryUntil`: Chrome's extension didn't answer an `open`, so the client's own `close`
 * and second `open` may come until then. `isRetry`: that `close` was here.
 */
type Live = { commands: number; opening: number; here: number; retryUntil: number; isRetry?: boolean };

/** With `figures`, a computer also says how busy it is. Only asked for while rech chooses. */
const FIGURES = "/load?figures=1";
/** A choice uses figures up to this old, and waits so long for newer ones. */
const FRESH_MS = 5_000, ASK_MS = 300;
const PROJECT_MS = 30 * 86_400_000, DAY_MS = 86_400_000;
/** Of what a project needs, only this can be allowed elsewhere. */
const RUN_CODE = "run-code";
const OWN_ADDRESS = "an address of this computer";
/** `why`: what decided, if not the numbers. `out`: why the others can't have it. `anyOf`: more than one when chance decides between them. */
type Weighed = { id: string; email: string; last: string; needs: string[]; anyOf: string[]; why?: string; costs: Map<string, number>; numbers: string[]; out: Map<string, string> };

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

/** An address in the network that this computer is in, or by a name that only counts there. Another computer may not reach it, or reach another one. */
const PRIVATE = /^(?=[\d.]+$)(0|10|127|192\.168|169\.254|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.|^\[(::1?\]|f[cd]|fe[89ab])|^[^.:[]+$|\.(localhost|local|internal|home\.arpa|ts\.net)$/;
const OWN = /^(0\.0\.0\.0|127\.[\d.]+|\[::1?\]|(.+\.)?localhost)$/;
function isPrivateHost(hostname: string, onlyThis: boolean): boolean {
  let host = hostname.replace(/\.$/, "");
  const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(host)?.slice(1).map(part => parseInt(part, 16)); // IPv4 written as IPv6
  if (mapped) host = mapped.flatMap(n => [n >> 8, n & 255]).join(".");
  return (onlyThis ? OWN : PRIVATE).test(host);
}
const decoded = (text: string) => text.replace(/(%[\da-f]{2})+/gi, part => { try { return decodeURIComponent(part); } catch { return part; } });

/**
 * Whether a page with this address needs this computer or its network, or with `onlyThis` this very computer. An address in
 * the query or the fragment counts too, also encoded several times: a login at a terminal returns to
 * redirect_uri=http%3A%2F%2Flocalhost%3A8976, where only this computer listens, or com.example.app:/cb. Such a value may
 * have no scheme (//localhost:3000, localhost:3000), or its slashes written as in JSON.
 */
export function leadsHere(address: string, onlyThis = false): boolean {
  if (!URL.canParse(address)) return !onlyThis;
  const url = new URL(address), isWeb = (u: URL) => u.protocol === "http:" || u.protocol === "https:";
  if (!isWeb(url)) return !onlyThis;
  if (isPrivateHost(url.hostname, onlyThis)) return true;
  let text = url.search + url.hash;
  for (let i = 0; i < 4; i++) {
    text = text.replaceAll("\\/", "/");
    for (const [, slashes, host, port] of text.matchAll(/(?<=^|[=,;\s"'(?&#])(\/\/(?:[^\s"'<>&,;|\\/?#@]*@)?)?((?:[\w-]+\.)*localhost\.?|(?:[\w-]+\.)+(?:local|internal|home\.arpa|ts\.net)(?=:\d)|[a-z][\w-]*(?=:\d{2,5}\/)|\d+(?:\.\d+){3}|\[[\da-f:.]+\]|(?<=\/\/|@)[\w.-]+)(:\d+)?(?=$|[/,;\s"')?&#])/gi)) {
      const inner = `http://${host}`;
      // Without slashes or a port, 10.1.2.3 may be a version.
      if (URL.canParse(inner) && isPrivateHost(new URL(inner).hostname, onlyThis || !slashes && !port)) return true;
    }
    for (const [found] of text.matchAll(/(?:[a-z][a-z\d+.-]*:\/\/|(?<=^|[=,;\s"'(?&#])[a-z][a-z\d+.-]+:\/)[^\s"'<>&,;|\\/?#]*/gi)) {
      if (!URL.canParse(found)) continue;
      const inner = new URL(found);
      if (isWeb(inner) ? isPrivateHost(inner.hostname, onlyThis) : !onlyThis) return true;
    }
    const next = decoded(text);
    if (next === text) break;
    text = next;
  }
  return false;
}

/** The address that a command opens, however it is written. */
const addressOf = (args: readonly string[]) => ["open", "goto", "tab-new"].includes(args[0]!) && !onlyPrints(args) && operandIndex(args) > 0 ? args[operandIndex(args)] : undefined;

/** "CPU 85 %, 0.4 GB free" */
export const howBusy = (load: Load | undefined): string => !load ? "no figures"
  : [`CPU ${Math.round(load.cpu * 100)} %`, ...load.memory < 1 ? [`${load.memory.toFixed(2)} GB free`] : [], ...load.pressure ? ["memory pressure"] : []].join(", ");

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
  /** What was known before computers.json changed. Only for the settings window: nothing is decided by it. */
  private before = new Map<string, Health>();
  /** Since when a computer hasn't answered a question that was sent. It may only be slow, so this too is just for the window. */
  private silent = new Map<string, number>();
  private checkedAt = -Infinity;
  private isChecking = false;
  private settings = settingsOf();
  private asking = new Map<string, Promise<void>>();
  /** When sessions were started, by computer: at first they don't show in its figures. */
  private started = new Map<string, number[]>();
  private turn = 0;
  /** Sessions that a choice has just left on this computer, until they are counted in `live`. */
  private coming = new Set<string>();

  constructor(private at: Surroundings) { this.places = new Places(join(at.dir, "computer-sessions.json")); }

  get all(): Computer[] { return this.file?.computers ?? []; }
  /** Whether rech chooses a computer by itself. */
  get isOn(): boolean { return isBalancing(this.file); }
  private byId(id: string): Computer | undefined { return this.all.find(c => c.id === id); }

  /** Reads computers.json again. False: there are no others any more. */
  reload(): boolean {
    const path = join(this.at.dir, "computers.json");
    let text: string;
    try { text = readFileSync(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.file = this.text = undefined; return false; } // also for an `open` that waits for figures
      text = `can't be read: ${(error as Error).message}`;
    }
    const isUsed = () => !!this.broken || this.all.length > 0;
    if (text === this.text) return isUsed();
    this.text = text;
    try {
      const file = parseFile(text), unknown = Object.keys(file).filter(key => !KNOWN_KEYS.has(key));
      this.settings = settingsOf(file);
      this.file = file;
      this.broken = undefined;
      if (unknown.length) this.at.log(`computers.json: this version doesn't know ${withoutKeys(unknown.join(", "))}`);
      this.before = new Map([...this.before, ...this.health]);
      this.health.clear(); // a computer that refused may have been added anew
      if (this.isOn) this.checkedAt = -Infinity; // connects before the first choice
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
    const on = readOn(a.body.on), tried = new Set<string>();
    for (;;) {
      const find = () => this.find(a, on, isOpen, isClose, tried);
      const found = await (isOpen ? this.inTurn(a.session, find) : find());
      if ("status" in found || "done" in found) return found;
      const answer = await this.send(a, found.b, found.c, { isOpen, isClose, note: found.note });
      if (answer) return answer;
      // rech had chosen that computer, and certainly nothing ran there.
      tried.add(found.c.id);
      if (this.places.bindings.get(a.session) === found.b) await this.at.sleep(100); // until the other `open`s of the session know it too
    }
  }

  /** `tried`: the computers that this command certainly didn't run on. */
  private async find(a: Command, on: On | undefined, isOpen: boolean, isClose: boolean, tried: ReadonlySet<string>): Promise<Answer | Here | { b: Known; c: Computer; note?: string }> {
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
        if (this.places.bindings.get(a.session) !== b) return this.find(a, on, isOpen, isClose, tried);
        if (error) return this.notRun(a, b, c, error);
        // This is a new session then, and finds a new place.
        if (state === "none" && this.release(b, 0)) b = undefined;
      }
      if (b) {
        const own = b.on === "option" ? undefined : ownAddress(a.args), given = addressOf(a.args);
        const address = own ?? (b.on === "policy" && given && leadsHere(given, true) ? given : undefined);
        if (address) {
          const why = own ? `would be ${c.name}'s own: this session is there. To open this computer's:` : `leads back to this computer, and this session is on ${c.name}. To open it here:`;
          const after = this.noteNeed(b, c, OWN_ADDRESS) ? `\nNew sessions of this project now open here${this.howLong(a, c)}.` : "";
          return failed(`${address} ${why}\n  ${this.line(a, "close")}\n  ${this.line(a, "open", address, "here")}${after}`, c.name);
        }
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
    const isHereAlready = async () => this.isOpeningHere(a.session) || this.places.here.some(h => h.session === a.session && isWithin(this.at.now(), h.at, OPENING_MS)) || await this.at.here(a.session) !== "none";
    const other = on && on.from !== "address" && !meansHere(on.computer) ? on : undefined;
    if (other && !isClose && (isOpen || other.from === "option")) {
      const lost = this.places.here.find(h => h.session === a.session && isWithin(this.at.now(), h.at, OPENING_MS));
      if (lost && other.from === "option" && !this.live.get(a.session)?.here) return failed(`This session was being opened on this computer when its rechrome daemon ended, and may still come up. Try again in ${Math.ceil((OPENING_MS - Math.abs(this.at.now() - lost.at)) / 1000)} s`);
      if (await isHereAlready()) {
        if (other.from === "option") return failed(`This session is open on this computer. Close it first: \`${this.line(a, "close")}\``);
      } else if (isOpen) return this.place(a, other);
    }
    let note = isOpen && this.broken && !this.file ? `computers.json can't be used, so this session is on this computer: ${this.broken}` : undefined;
    let project: { email: string } | undefined; // to remember that its last session was here
    if (isOpen && !other && this.isOn && !await isHereAlready()) {
      const w = await this.weigh(a, on, tried), c = this.byId(w.id);
      this.at.log(`choice: ${this.nameOf(w.id)} for session ${a.session}: ${this.figures(w)}`);
      if (c) {
        try { return { ...this.bindTo(a, c, c.accounts.find(x => same(x.email, w.email))!.remote, "policy"), note: this.lines(a, w) }; }
        catch (error) { this.at.log(`could not write down that session ${a.session} is on ${c.name}, so it opens here: ${error instanceof Error ? error.message : error}`); }
      }
      if (!w.why || on && on.from !== "address") project = w;
      if (!w.why && !c) note = this.lines(a, w);
    }
    const live = isOpen || isClose ? this.liveOf(a.session) : undefined;
    const isRetry = !!live?.isRetry && this.isRetrying(live, a.arrived);
    this.coming.delete(a.session);
    if (isOpen && ++live!.here === 1) this.noteHere(a.session, true);
    return {
      ...(note ? { note } : {}),
      done: (noAnswer, isOpened) => {
        if (!live) return;
        if (isOpened && project && this.isOn) this.remember(projectKey(a), project.email, { last: HERE });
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
    // Checked here or, for run-code, there. Anything else that it refuses is about the access, not about the command.
    // Only a whole command is remembered. An option can be written so that it works there, and the error says how.
    const b = this.places.bindings.get(a.session), isNeed = word === RUN_CODE || Object.hasOwn(COMPUTER_REFUSED, word) && !detail.startsWith(`On ${c.name}:`);
    if (!isNew && b && isNeed && this.noteNeed(b, c, word))
      return failed(`Nothing ran: ${c.name} doesn't allow ${word}. New sessions of this project now open where that is possible${this.howLong(a, c)}. Close this one and open it again: \`${this.line(a, "close")}\`, then \`${this.line(a, "open")} <url>\`${detail ? `\n[rech] ${detail}` : ""}`, c.name);
    // Another place helps only when the command itself isn't possible there.
    const elsewhere = isNew || !Object.hasOwn(COMPUTER_REFUSED, word) ? "" : `. To do it on this computer: \`${this.line(a, "close")}\`, then \`${this.line(a, "open", undefined, "here")} <url>\``;
    return failed(`Nothing ran${elsewhere ? `: ${c.name} doesn't allow ${word} like this${elsewhere}` : ""}.${detail ? `${elsewhere ? "\n[rech]" : ""} ${detail}` : ""}`, c.name);
  }

  /** What was refused is remembered. */
  private howLong(a: Command, c: Computer): string { return `, for 30 days or until \`${this.line(a, "open", undefined, c.name)} <url>\``; }

  /** Whether the computer that was asked for can have this new session. */
  private async suits(a: Command, on: On): Promise<Answer | { c: Computer; remote: string }> {
    const c = this.all.find(x => x.name === on.computer), hint = on.from === "setting" ? ` (RECH_ON=${on.computer})` : "";
    if (!c) return failed(this.broken && !this.file ? `computers.json can't be used: ${this.broken}` : unknownComputer(on.computer, this.all) + hint);
    let email: string;
    try { email = await this.at.account(a.body); }
    catch (error) { return failed(error instanceof Error ? error.message : String(error)); }
    const account = c.accounts.find(x => same(x.email, email));
    if (!account) return failed(`${email} isn't accepted for ${c.name}${hint}. If ${c.name} has it too: \`rech computer set ${c.name} --profile ${word(email)}\``, c.name);
    const address = on.from === "option" ? undefined : ownAddress(a.args);
    if (address) return failed(`${address} would be ${c.name}'s own${hint}. To open this computer's: \`${this.line(a, "open", address, "here")}\`. If you mean ${c.name}'s: \`${this.line(a, "open", address, c.name)}\``, c.name);
    return this.unfit(a, c, true) ?? { c, remote: account.remote };
  }

  /** A new session, on the computer that was asked for. */
  private async place(a: Command, on: On): Promise<Answer | { b: Known; c: Computer }> {
    const found = await this.suits(a, on);
    if ("status" in found) return found;
    const { c, remote } = found;
    try {
      const bound = this.bindTo(a, c, remote, on.from as "option" | "setting");
      this.startedOn(c.id);
      return bound;
    } catch (error) { return failed(`Could not write down that this session is on ${c.name}, so nothing was sent: ${error instanceof Error ? error.message : error}`); }
  }

  private bindTo(a: Command, c: Computer, remote: string, on: Binding["on"]): { b: Known; c: Computer } {
    const b = this.places.bind({ session: a.session, computer: c.id, project: projectKey(a), label: a.label, name: a.name, profile: remote, on, at: this.at.now() });
    this.starts(b, true);
    return { b, c };
  }

  // ----- which computer, when nobody said it -----

  private startedOn(id: string): void {
    if (this.isOn) this.started.set(id, [...(this.started.get(id) ?? []).filter(at => isWithin(this.at.now(), at, START_MS)), this.at.now()]);
  }

  /** Why a new session has to be on this computer. `on` names no other one. */
  private staysHere(a: Command, on: On | undefined): string | undefined {
    if (on?.from === "address") return "RECHROME_URL is exported and leads here";
    if (on) return on.from === "option" ? "--on here" : "RECH_ON=here";
    if (a.body.foreground === true) return "its tab comes to the front, as for a person at the terminal";
    if (a.body.balance !== true) return "this client doesn't say whether a program asks, or where its RECHROME_URL is from";
    const address = addressOf(a.args);
    if (!address || address === "about:blank") return "it has no address yet";
    if (leadsHere(address)) return "the address leads to this computer or its network";
    try { computerWire(a.args, { runCode: false }); } catch { return "its options only work on this computer"; }
  }

  private recalled(project: string, email: string): Project | undefined {
    return this.places.projects.find(p => p.project === project && same(p.profile, email) && isWithin(this.at.now(), p.at, PROJECT_MS));
  }

  /** Written only when something changes, and once a day so that it stays. */
  private remember(project: string, email: string, change: { last?: string; need?: string; isReset?: boolean }): void {
    const now = this.at.now(), before = this.recalled(project, email), needs = change.isReset && before?.needs.length ? [] : before?.needs ?? [];
    const next: Project = { project, profile: email, last: change.last ?? before?.last ?? HERE, needs: change.need && !needs.includes(change.need) ? [...needs, change.need] : needs, at: now };
    if (before ? before.last === next.last && before.needs === next.needs && isWithin(now, before.at, DAY_MS) : next.last === HERE && !next.needs.length) return;
    this.places.projects = [...this.places.projects.filter(p => p !== before && isWithin(now, p.at, PROJECT_MS)), next];
    this.save();
  }

  /** Also while rech doesn't choose: the refusal has promised it. */
  private forgetNeeds(project: string, email: string): void {
    const known = this.recalled(project, email);
    if (!known?.needs.length) return;
    known.needs = [];
    this.save();
  }

  /** Something didn't work there that works here. False when rech doesn't choose, so that it changes nothing. */
  private noteNeed(b: Known, c: Computer, need: string): boolean {
    if (this.isOn) this.remember(b.project, this.email(c, b.profile), { need });
    return this.isOn;
  }

  private isOut(c: Computer): boolean {
    const h = this.health.get(c.id);
    return h?.state === "down" && h.fails.filter(at => isWithin(this.at.now(), at, this.settings.failMs)).length >= this.settings.maxFails;
  }
  private isFresh(c: Computer, ms = this.settings.policy === "least_time" ? FRESH_MS : 2 * this.settings.everyMs): boolean {
    const { told, trips = [] } = this.health.get(c.id) ?? {};
    // Until it is known how far away it is, it would count as next door.
    return !!told && (trips.length > 0 || this.settings.policy !== "least_time") && isWithin(this.at.now(), told.at, ms + ASK_MS);
  }

  /** Why a computer can't have a new session of this account, as far as it is known without asking. */
  private unsuited(c: Computer, email: string): string | undefined {
    if (!c.accounts.some(x => same(x.email, email))) return `${email} isn't accepted for it`;
    if (c.drain) return "drained";
    if (this.health.get(c.id)?.state === "refused") return "refuses this computer";
    if (this.isOut(c)) return `doesn't answer${this.seen(c)}`;
  }
  /** The same, by what it has said about itself. `isView`: only to show it, so what it said last is enough. */
  private unready(c: Computer, email: string, needs: string[], isView = false): string | undefined {
    const told = this.health.get(c.id)?.told, remote = c.accounts.find(x => same(x.email, email))?.remote ?? email;
    if (!told && isView) return;
    if (!told || !isView && !this.isFresh(c)) return "didn't answer in time";
    if (told.isOld) return "its rechrome is too old to say how busy it is";
    if (!told.isAccepting) return "its daemon is restarting";
    if (!told.profiles.some(p => same(p, remote))) return `doesn't let this computer use ${email} any more`;
    if (!told.ready.some(p => same(p, remote))) return `no session has opened in ${email} since its rechrome was started, or Chrome's extension didn't answer. Try it once: rech --on ${c.name} open <url>`;
    const need = needs.find(n => !told.allows.includes(n));
    if (need) return `doesn't allow ${need}, which this project needs`;
    if (!isView && this.settings.policy === "least_time" && !isCurrent(told.load, this.at.now())) return "has no current figures";
  }

  private hereNow() {
    return { load: this.at.load(), starts: this.started.get(HERE), speed: this.settings.speed, sessions: this.at.count() + this.coming.size + [...this.live.values()].filter(l => l.here > 0).length };
  }
  private otherNow(c: Computer): OtherComputer {
    const { told, trips = [] } = this.health.get(c.id) ?? {}, starts = this.started.get(c.id) ?? [];
    return { id: c.id, load: told?.load, starts, speed: c.speed, roundTripMs: trips.length ? Math.min(...trips) : 0, sessions: (told?.open ?? 0) + starts.filter(at => at >= (told?.at ?? 0)).length };
  }

  /** The choice for a new session. `isLook`: only to say what it would be. */
  private async weigh(a: Command, on: On | undefined, tried: ReadonlySet<string>, isLook = false): Promise<Weighed> {
    const s = this.settings, w: Weighed = { id: HERE, email: "", last: HERE, needs: [], anyOf: [], costs: new Map(), numbers: [], out: new Map() };
    const take = (id: string) => { if (isLook) return; this.startedOn(id); if (id === HERE) this.coming.add(a.session); };
    const here = (why?: string) => { take(HERE); return { ...w, why }; };
    try { w.email = await this.at.account(a.body); } catch (error) { return here(error instanceof Error ? error.message : String(error)); }
    const known = this.recalled(projectKey(a), w.email), needs = w.needs = known?.needs ?? [], only = needs.find(n => n !== RUN_CODE);
    if (known && this.byId(known.last)) w.last = known.last;
    const why = this.staysHere(a, on) ?? (w.email.includes("@") ? await this.at.onlyHere(a.body) : "its profile has no account email") ?? (only && `this project needs ${only}`);
    if (why) return here(why);
    if (tried.size > s.retries || tried.size && !isWithin(this.at.now(), a.arrived, s.tryMs)) return here("no other computer took it in time");

    let able = this.all.filter(c => {
      const why = tried.has(c.id) ? "didn't take it just now" : this.unsuited(c, w.email);
      if (why) w.out.set(c.id, why);
      return !why;
    });
    const now = (others: Computer[]): Situation => ({ policy: this.settings.policy, here: this.hereNow(), others: others.map(c => this.otherNow(c)), last: w.last, now: this.at.now() });
    let candidates: Computer[] = [];
    if (isLook || able.length && (s.policy !== "least_time" || hasToAsk(now(able)))) {
      const old = able.filter(c => !this.isFresh(c, isLook ? 0 : undefined));
      if (old.length) await Promise.race([Promise.all(old.map(c => this.refresh(c))), this.at.sleep(isLook ? s.answerMs : ASK_MS)]);
      // computers.json may have changed meanwhile: turned off, drained, an account or a computer less.
      able = able.flatMap(c => this.byId(c.id) ?? []);
      if (!this.byId(w.last)) w.last = HERE;
      candidates = able.filter(c => {
        const why = this.unsuited(c, w.email) ?? this.unready(c, w.email, needs);
        if (why) w.out.set(c.id, why);
        return !why;
      });
    } else for (const c of able) w.out.set(c.id, "not asked: it couldn't be clearly quicker");
    // From here on nothing waits: the next choice has to see this one.
    if (!this.isOn) return here("rech was told meanwhile not to choose");
    const at = now(candidates), sides = at.others.length + 1, turn = this.turn;
    if (isLook) w.anyOf = [...new Set(Array.from({ length: sides }, (_, i) => choose(at, { random: () => i / sides, turn })))];
    else this.turn++;
    w.id = choose(at, { random: this.at.random ?? Math.random, turn });
    w.costs.set(HERE, cost(at.here, at.now));
    for (const o of at.others) w.costs.set(o.id, cost(o, at.now));
    w.numbers = this.numbers(w);
    take(w.id);
    return w;
  }

  private nameOf(id: string): string { return this.byId(id)?.name ?? "this computer"; }
  private loadOf(id: string): Load | undefined { return id === HERE ? this.at.load() : this.health.get(id)?.told?.load; }

  /** Every number of a choice, for the log and `rech computer why`. */
  private numbers(w: Weighed): string[] {
    const count = (id: string) => (this.started.get(id) ?? []).filter(at => isWithin(this.at.now(), at, START_MS)).length;
    return [...w.costs].map(([id, ms]) => {
      const load = this.loadOf(id), started = count(id), now: { speed?: number; sessions?: number; roundTripMs?: number } = id === HERE ? this.hereNow() : this.otherNow(this.byId(id)!), { speed = 1, sessions, roundTripMs: trip = 0 } = now;
      const parts = [load ? `CPU ${Math.round(load.cpu * 100)} % of ${load.cores} cores, ${load.memory.toFixed(2)} GB free${load.pressure ? ", memory pressure" : ""}` : "no figures",
        ...id === HERE ? [] : [`${Math.round(trip)} ms away${trip > ASK_MS ? `, and a new session waits only ${ASK_MS} ms for its figures` : ""}`], ...this.settings.policy === "least_conn" ? [`${sessions} open sessions`] : [], ...speed === 1 ? [] : [`speed ${speed}`], ...started ? [`${started} started in the last ${START_MS / 1000} s`] : []];
      return `${id === HERE ? "here" : this.nameOf(id)} ${Math.round(ms)} ms (${parts.join(", ")})`;
    }).concat([...w.out].map(([id, why]) => `${this.nameOf(id)}: ${why}`));
  }
  private figures(w: Weighed): string { return w.why ?? `${this.settings.policy}: ${w.numbers.join("; ")}; last on ${this.nameOf(w.last)}`; }

  /** What whoever opens the session is told: where it is, when that isn't here as always, or isn't where it was last time. */
  private lines(a: Command, w: Weighed): string | undefined {
    const isMoved = w.id !== w.last;
    if (w.id === HERE && !isMoved) return;
    const there = this.nameOf(w.id), isHere = w.id === HERE, other = isHere ? w.last : HERE, ms = (id: string) => Math.round(w.costs.get(id)!);
    const why = w.out.has(other) ? ` (${this.nameOf(other)}: ${w.out.get(other)})`
      : this.settings.policy !== "least_time" ? ` (policy ${this.settings.policy})`
      : `: about ${ms(w.id)} ms per command ${isHere ? "here" : "there"}, ${ms(other)} ms ${isHere ? `on ${this.nameOf(other)}` : "here"} (${howBusy(this.loadOf(other))})`;
    const said = [`this session runs on ${there}${why}`];
    if (isMoved) {
      const last = w.last === HERE ? "here" : this.nameOf(w.last), folder = String(a.body.identity?.key ?? "").replace(/^(worktree|cwd):/, "");
      said.push(`this project was on ${this.nameOf(w.last)} last time: website sign-ins can differ ${isHere ? "here" : `on ${there}`}`);
      said.push(`to stay ${last === "here" ? last : `on ${last}`}: ${this.line(a, "close")}, then ${this.line(a, "open", undefined, last)} <url>   for good: RECH_ON=${last} in ${isAbsolute(folder) ? folder : "<project>"}/.rechrome/.env.local`);
    }
    return said.join("\n[rech] ");
  }

  /** For `rech computer why`: what a new session of a program would get now. Opens nothing. */
  async why(a: Command): Promise<string[]> {
    const on = readOn(a.body.on), b = this.places.bindings.get(a.session), said: string[] = [];
    if (b) said.push(`This project's session is on ${this.nameOf(b.computer)}, and stays there until \`${this.line(a, "close")}\`. For a new one:`);
    else if (await this.at.here(a.session) !== "none") said.push(`This project's session is on this computer, and stays here until \`${this.line(a, "close")}\`. For a new one:`);
    if (on && on.from !== "address" && !meansHere(on.computer)) {
      const found = await this.suits(a, on);
      if ("status" in found) return [...said, ...found.stderr.trim().replaceAll("[rech] ", "").split("\n")];
      return [...said, `${on.from === "setting" ? `RECH_ON=${on.computer}` : `--on ${on.computer}`} decides: a new session opens on ${on.computer}.`];
    }
    const isProject = a.body.identity?.key !== undefined; // the settings window asks for any new one
    if (this.broken && !this.file) return [...said, `computers.json can't be used, so every new session opens on this computer: ${this.broken}`];
    if (!this.isOn) return [...said, "Every new session opens on this computer: rech doesn't choose. To turn that on: rech computer on"];
    const w = await this.weigh(a, on, new Set(), true);
    const needs = w.needs.length ? [`That it needs ${w.needs.join(", ")} is remembered for 30 days after it was refused. To end that: ${this.line(a, "open", undefined, "<name>")} <url>`] : [];
    if (w.why) return [...said, `A new session opens on this computer: ${w.why}.`, ...needs];
    return [...said, `A new session of a program opens on ${w.anyOf.length > 1 ? "one of: " : ""}${w.anyOf.map(id => this.nameOf(id)).join(", ")} (${this.settings.policy}). About one command:`, ...w.numbers.map(line => `  ${line}`),
      ...isProject ? [`This project was on ${this.nameOf(w.last)} last time${this.settings.policy === "least_time" ? ", and changes only for one that takes less than 0.7 of the time" : ""}.`]
        : this.settings.policy === "least_time" ? ["A project goes back to the computer of its last session, unless another one takes less than 0.7 of the time."] : [],
      ...needs, "What a person opens in a terminal is always on this computer."];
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

  /** Undefined: it certainly didn't run, and rech may choose another computer for it. */
  private async send(a: Command, b: Known, c: Computer, o: { isOpen: boolean; isClose: boolean; note?: string }): Promise<Answer | undefined> {
    const live = this.liveOf(b.session), opens = b.opens, isCrossed = o.isClose && live.opening > 0;
    // Of a session that rech placed there, and that isn't there yet: another computer can take it.
    const isFree = o.isOpen && b.on === "policy" && !b.hasRun, sendBy = isFree ? Math.min(a.arrived + SEND_MS, this.at.now() + this.settings.dialMs) : a.arrived + SEND_MS;
    const isRetry = o.isOpen && !!live.isRetry && this.isRetrying(live, a.arrived);
    let answer: any;
    try {
      a.leaves();
      const { upload, secret } = a.body;
      // As on the first hop, an older daemon must only see a bare open.
      const startOnly = o.isOpen && a.args.length === 2 && a.body.initialUrl === a.args[1];
      const body = {
        args: [...a.name ? [`-s=${a.name}`] : [], ...startOnly ? ["open"] : a.args],
        ...(startOnly ? { initialUrl: a.args[1] } : {}),
        ...(a.args[0] === "tab-new" && a.body.wake === true ? { wake: true } : {}),
        identity: { key: b.session, profile: b.profile, label: a.labelThere }, env: {}, ...this.at.me,
        ...(upload === undefined ? {} : { upload }), ...(typeof secret === "string" ? { secret } : {}),
      };
      try {
        if (!o.isClose) await this.settle(c, sendBy, o.isOpen ? b : undefined);
        answer = await this.run(c, body, a.args, sendBy, a.arrived + ANSWER_MS + recordHoldMs(a.args), () => { b.hasRun = true; }, isFree);
      } catch (error) {
        if (error instanceof NotRun && isFree && !b.hasRun) {
          if (this.release(b, 1)) this.started.get(c.id)?.pop();
          return;
        }
        if (error instanceof NotRun) return this.notRun(a, b, c, error, { ...o, opens });
        if (!(error instanceof NoAnswer)) throw error;
        if (o.isOpen) b.at = b.lostAt = this.at.now();
        if (error.message === TOO_LARGE) return failed(`Sent to ${c.name}, but its answer is too large to be shown (over ${ANSWER_BYTES / 1024 / 1024} MB). The command may have run; it was not repeated`, c.name);
        return failed(`Sent to ${c.name}, but no answer came. It may have run; it was not repeated. Look first: \`${this.line(a, "snapshot")}\``, c.name);
      }
      const reply = this.told(a, c, answer, o);
      if (o.isOpen) {
        const noAnswer = reply.status !== 0 && EXTENSION_TIMEOUT.test(reply.stderr), told = this.health.get(c.id)?.told;
        if (noAnswer && told) told.ready = told.ready.filter(p => !same(p, b.profile)); // until it says so again
        if (reply.status === 0) {
          const email = this.email(c, b.profile), isReset = readOn(a.body.on)?.from === "option"; // somebody wants it there
          if (this.isOn) this.remember(b.project, email, { last: c.id, isReset });
          else if (isReset) this.forgetNeeds(b.project, email);
        }
        this.opened(live, noAnswer, isRetry);
      }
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
    const isSaid = o.isOpen && !!o.note?.startsWith("this session runs on "); // by lines()
    const where = status !== 0 ? `on ${c.name}${stderr ? ":" : ""}` : isSaid ? "" : o.isOpen ? `this session is on ${c.name}` : `on ${c.name}`;
    const files = Array.isArray(answer.files) ? answer.files.filter((f: unknown) => typeof f === "string").map((f: string) => f.split("/").filter(part => part !== ".").join("/")) // the CLI writes ./shot.png
      .filter(isPlainPath).map((f: string) => `@${c.id}/${f}`) : [];
    const { closed, left } = answer.tabs ?? {};
    return {
      status, stdout: text(answer.stdout), stderr: `${o.note ? `[rech] ${o.note}\n` : ""}${where && `[rech] ${where}\n`}${stderr}`, files, computer: c.name,
      ...(answer.existingSession === true ? { existingSession: true } : {}),
      ...(o.isOpen && a.body.initialUrl && answer.startedAtUrl === true ? { startedAtUrl: true } : {}),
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
    const now = this.at.now(), fails = state === "down" ? [...(before?.fails ?? []).filter(at => isWithin(now, at, this.settings.failMs)), now] : [];
    this.silent.delete(c.id);
    this.health.set(c.id, { state, at: now, looked: before?.looked, seen: state === "up" ? now : before?.seen, version: version ?? before?.version, isEmpty, fails, trips: before?.trips ?? [], told: before?.told });
  }

  /** What it says about itself, with `figures` or without. */
  private hear(c: Computer, body: any): void {
    const h = this.health.get(c.id), now = this.at.now(), texts = (v: unknown) => Array.isArray(v) ? v.filter(isText) : [];
    if (h) h.told = {
      at: now, load: hearLoad(body, now), isOld: !Array.isArray(body.ready), profiles: texts(body.profiles), ready: texts(body.ready), allows: texts(body.allows),
      open: Number.isInteger(body.open) && body.open >= 0 ? body.open : 0, isAccepting: body.accepting !== false,
    };
  }

  /** Asks for its figures, once for everybody who waits for them. Whoever waits less than it takes leaves them for the next one. */
  private refresh(c: Computer): Promise<void> {
    let run = this.asking.get(c.id);
    if (!run) {
      const by = this.at.now() + this.settings.answerMs, ask = async () => this.hear(c, await this.attempt(c, { method: "GET", path: FIGURES, sendBy: by, until: by }));
      run = (async () => {
        await ask();
        if (this.isOn && !this.health.get(c.id)?.trips.length) await ask(); // the first one had to connect
      })().catch(() => {}).finally(() => this.asking.delete(c.id));
      this.asking.set(c.id, run);
    }
    return run;
  }

  /** Until it is answered, or may have been. While nothing was sent, a computer that was there a moment ago gets another try. */
  private async attempt(c: Computer, m: Message): Promise<any> {
    const seen = this.health.get(c.id)?.seen ?? -Infinity, isQuestion = m.path.startsWith("/load");
    let isRestarting = false;
    for (;;) {
      let reply: Reply | undefined;
      try { reply = await this.at.way.request(c, { dialMs: this.settings.dialMs, ...m }); }
      catch (error) {
        if (!(error instanceof NoAnswer) || error.sent) { if (isQuestion) this.silent.set(c.id, this.at.now()); if (error instanceof NoAnswer) this.at.log(`computer ${c.name}: no answer to ${m.path.replace(/\?.*/, "")}: ${error.message}`); throw error; }
        const now = this.at.now();
        if (m.once || now + 300 >= m.sendBy || !isRestarting && !isWithin(now, seen, RECENT_MS)) {
          if (this.health.get(c.id)?.state !== "down") this.at.log(`computer ${c.name}: nothing sent: ${error.message}`); // not at every check
          this.note(c, "down", undefined, error.message.includes(NOBODY_THERE));
          throw new NotRun(isRestarting ? "restarting" : "away");
        }
      }
      if (reply) {
        const { status, body } = reply;
        if (status === 503 && body?.restarting === true) {
          isRestarting = true;
          const told = this.health.get(c.id)?.told;
          if (told) told.isAccepting = false;
          if (m.once || this.at.now() + 300 >= m.sendBy) throw new NotRun("restarting");
        } else if (status === 401 || status === 403 && typeof body?.error === "string") {
          this.note(c, "refused");
          throw new NotRun("refused");
        } else {
          if (body) this.note(c, "up", plain(body.version)); else if (isQuestion) this.silent.set(c.id, this.at.now());
          const h = this.health.get(c.id);
          if (h && reply.ms !== undefined && isQuestion) h.trips = [...h.trips, reply.ms].slice(-3); // the best of them: a slow one was just unlucky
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
  private async run(c: Computer, body: object, args: string[], sendBy: number, until: number, sent: () => void, once = false): Promise<any> {
    try {
      const answer = await this.attempt(c, { method: "POST", path: "/run", body, args, sendBy, until, once });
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
   * `--isolate` ones. Only computers with something of this one are asked, and while rech chooses all, how busy they are:
   * that also keeps the connections open.
   */
  async check(): Promise<void> {
    if (this.isChecking || isWithin(this.at.now(), this.checkedAt, this.isOn && !process.env.RECH_COMPUTERS_CHECK_MS ? this.settings.everyMs : CHECK_MS)) return;
    this.isChecking = true;
    this.checkedAt = this.at.now();
    try { await Promise.all(this.all.map(c => this.checkOne(c).catch(() => {}))); }
    finally { this.isChecking = false; }
    for (const session of [...this.live.keys()]) this.tidy(session);
  }

  private async checkOne(c: Computer): Promise<void> {
    const bound = [...this.places.bindings.values()].filter(b => b.computer === c.id);
    if (this.isOn && this.health.get(c.id)?.state !== "refused") await this.refresh(c);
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

  private async each<T>(ask: (c: Computer) => Promise<T>, all = this.all): Promise<{ c: Computer; got?: T }[]> {
    return Promise.all(all.map(async c => ({ c, got: await ask(c).catch(() => undefined) })));
  }

  /** Asks a computer how it is, and for this computer's sessions there. */
  private async look(c: Computer) {
    const bound = this.boundTo(c), started = this.at.now();
    const body = await this.attempt(c, { method: "GET", path: this.isOn ? FIGURES : "/load", sendBy: started + CHECK_ANSWER_MS, until: started + CHECK_ANSWER_MS });
    if (this.isOn) this.hear(c, body);
    await this.settle(c, started + CHECK_ANSWER_MS).catch(() => {});
    const again = this.at.now(); // the first one may have had to connect
    const states = await this.ask(c, bound.map(b => idThere(c, b)), again + CHECK_ANSWER_MS);
    const ms = this.at.now() - again, profiles: string[] = Array.isArray(body.profiles) ? body.profiles.map((p: unknown) => shortText(p)).filter(Boolean) : [], h = this.health.get(c.id);
    if (h) h.looked = { ms, profiles };
    return { ms, open: bound.filter(b => states.get(idThere(c, b)) !== "none").map(b => ({ session: b.name || "default", client: b.label, profile: this.email(c, b.profile) })), profiles };
  }
  private boundTo(c: Computer): Known[] { return [...this.places.bindings.values()].filter(b => b.computer === c.id); }
  private owedTo(c: Computer): number { return this.places.owed.filter(o => o.computer === c.id).length; }

  /** For `rech computer`, without the keys. `open`: this computer's sessions there. `id`: only that one. */
  async list(id?: string) {
    const told = await this.each(c => this.look(c), this.all.filter(c => id === undefined || c.id === id));
    return told.map(({ c, got }) => {
      const h = this.health.get(c.id), load = got && h?.told?.load;
      return {
        id: c.id, name: c.name, state: got ? "up" : h?.state === "refused" ? "refused" : "down", ...(h?.seen ? { lastSeen: h.seen } : {}), ...(h?.version ? { version: h.version } : {}), ...(!got && h?.isEmpty ? { mayHaveEnded: true } : {}),
        accounts: c.accounts.map(x => x.email), routes: c.routes.map(r => "http" in r ? "http" : "webrtc"),
        ...(c.speed === undefined ? {} : { speed: c.speed }), ...(c.drain ? { drain: true } : {}),
        ...(this.isOn && got ? { ...(load ? { cores: load.cores, cpu: load.cpu, memory: load.memory, pressure: load.pressure } : {}), ready: c.accounts.filter(x => h?.told?.ready.some(p => same(p, x.remote))).map(x => x.email), ...(h?.told?.isOld ? { isOld: true } : {}) } : {}),
        ...got ?? { bound: this.boundTo(c).length }, owed: this.owedTo(c),
      };
    });
  }

  /**
   * For the settings window, which wants it every 4 s: only what is known already, and nobody is asked. Without keys and
   * addresses. `offers`: the profiles that a computer lets this one use. `sessions`: this computer's on the others.
   */
  get view() {
    const figures = (load?: Load) => load ? { cores: load.cores, cpu: load.cpu, memory: load.memory, pressure: load.pressure } : {}, isOn = this.isOn;
    return {
      enabled: this.file?.enabled === true, policy: this.settings.policy, policies: [...POLICIES],
      ...(this.broken ? { problem: `computers.json can't be used${this.file ? ", so what it said before counts" : ", so every new session opens here"}: ${this.broken}` } : {}),
      fine: Object.fromEntries(Object.entries(FINE_SETTINGS).map(([key, usual]) => [key, { value: this.file?.[key as keyof typeof FINE_SETTINGS] ?? usual, usual }])),
      here: { speed: this.settings.speed, ...(isOn ? figures(this.at.load()) : {}) },
      computers: this.all.map(c => {
        const h = this.health.get(c.id) ?? this.before.get(c.id), silent = this.silent.get(c.id), state = silent === undefined ? h?.state ?? "unknown" : "down", asked = silent ?? h?.at, isUp = state === "up", trip = isOn && h?.trips.length ? Math.min(...h.trips) : h?.looked?.ms;
        const why = (email: string) => isOn && isUp && !c.drain ? this.unready(c, email, [], true) : undefined;
        return {
          id: c.id, name: c.name, state, ...(asked === undefined ? {} : { asked }), ...(h?.seen ? { lastSeen: h.seen } : {}), ...(h?.version ? { version: h.version } : {}), ...(h?.state === "down" && h.isEmpty ? { mayHaveEnded: true } : {}),
          ...(isUp && trip !== undefined ? { ms: Math.max(1, Math.round(trip)) } : {}), ...(isOn && isUp ? figures(h?.told?.load) : {}),
          accounts: c.accounts.map(({ email }) => { const reason = why(email); return { email, ...(reason ? { why: reason } : {}) }; }),
          offers: (h?.told?.profiles ?? h?.looked?.profiles ?? []).map(p => shortText(p)).filter(Boolean),
          routes: c.routes.map(r => "http" in r ? "http" : "webrtc"), speed: c.speed ?? 1, drain: !!c.drain, sessions: this.boundTo(c).length, owed: this.owedTo(c),
        };
      }),
      sessions: [...this.places.bindings.values()].flatMap(b => { const c = this.byId(b.computer); return c ? [{ id: b.session, name: b.name || "default", profile: this.email(c, b.profile), client: b.label, computer: c.name, computerId: c.id, since: b.at }] : []; }),
    };
  }

  /** How this computer chooses, for `rech computer`. */
  get choosing(): object {
    const load = this.isOn ? this.at.load() : undefined;
    return { enabled: this.isOn, ...(this.isOn ? { policy: this.settings.policy, here: { speed: this.settings.speed, ...(load ? { cores: load.cores, cpu: load.cpu, memory: load.memory, pressure: load.pressure } : {}) } } : {}) };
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

  /** For `rech computer rm --close`: ends every session of this computer there. How many are left. `which`: its id, or its name from an older rech. */
  async closeAll(which: string): Promise<number> {
    const c = this.byId(which) ?? this.all.find(x => x.name === which);
    if (!c) throw new Error(unknownComputer(which, this.all));
    await this.settle(c, this.at.now() + SEND_MS).catch(() => {});
    await Promise.all(this.boundTo(c).map(b => this.closeOne(b, c)));
    return [...this.places.bindings.values(), ...this.places.owed].filter(p => p.computer === c.id).length;
  }

  private closeOne(b: Known, c: Computer): Promise<Answer | undefined> {
    this.starts(b, false);
    return this.send({ session: b.session, name: b.name, args: ["close"], body: {}, label: b.label, labelThere: "", arrived: this.at.now(), leaves: () => {} }, b, c, { isOpen: false, isClose: true });
  }

  /** For the settings window: ends a session that is on this other computer. Undefined: it isn't. */
  async closeSession(session: string, computer: string): Promise<Answer | undefined> {
    const b = this.places.bindings.get(session), c = b?.computer === computer && this.byId(computer);
    return c ? await this.closeOne(b!, c) : undefined;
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

/** A project, without its folder's name. */
const projectKey = (a: Pick<Command, "body">) => createHash("sha256").update(String(a.body.identity?.key ?? "")).digest("hex").slice(0, 16);
const isPlainPath = (path: string) => !/[\\\0]/.test(path) && path.split("/").every(part => part && part !== "." && part !== "..");
const EXTENSION_TIMEOUT = /Extension connection timeout/i;
const failed = (text: string, computer?: string): Answer => ({ status: 1, stdout: "", stderr: `[rech] ${text}\n`, files: [], notReplayed: true, ...(computer ? { computer } : {}) });
