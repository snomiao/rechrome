// The management API behind the rechrome settings page (ui/): the app window (ui/src-tauri) and the
// hosted page (https://rechrome.pages.dev/admin/). Served by `rech serve` under /api/ on the local
// management listener (with its key), and on the admin sockets and rooms of admin.ts (with an
// admin key), never through a share or a profile listener. Everything that needs the CLI module
// (rechrome.ts) is injected through ManageCtx, so this file bundles on its own (bun build) and is
// testable without a daemon.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  readListeners, writeListeners, listenerAddress, normalizePrefix, isLoopback, allowProfiles, denyProfiles, rotateListenerKey,
  setPublicUrl, setUploads, uploadPolicy, normalizePublicUrl, rtcListeners, shareRtcListeners, parseIceUrl, iceLabel, planProfileRemoval, DEFAULT_RTC, LEGACY_RTC,
  type Listener, type ListenerConfig, type RtcListener, type IceServer,
} from "./listeners.ts";
import { readShares, updateShares, createShare, rotateInvite, computerRemoved, findShare, findDevice, inviteLink, inviteState, shareProblem, inviteProblem, parseDuration, normalizeSignal, DEFAULT_SIGNAL, REUSABLE_DEFAULT_TTL, type Share } from "./shares.ts";
import { parseByteSize, parseUploadTypes, validateUploadPolicy } from "./scoped-upload.ts";
import {
  readAdmin, updateAdmin, createGrant, findGrant, grantLinks, grantView, transportView, addAdminTransport,
  ADMIN_PAGE, ADMIN_EXPIRES, ADMIN_INVITE_TTL,
} from "./admin.ts";
import { readAudit, parseAuditQuery, AUDIT_FILE, type Actor, type AuditMeta } from "./audit.ts";
import { PROTOCOL } from "./peer-version.ts";
import { accountsToAccept, changeChoice, changeComputer, readComputers, removeComputer, shortText, withoutKeys, type Answer, type AskedComputer, type Computer, type Computers } from "./computers.ts";

export type TokenEntry = { extensionId: string; token: string; profileDir: string; userDataDir?: string; loadExtension?: string };
export type ChromeProfile = { user_name?: string; name?: string };
export type ListenChoice = { kind: "local" | "lan" | "tailscale" | "other"; address: string; label: string };
/** `version`: the rechrome of the client that last drove the session, when it said. */
export type SessionRow = { id: string; name: string; profile?: string; client: string; owner: string; lastUsed: number; live: boolean; version?: string };
export type RunResult = { status: number; stdout: string; stderr: string; files?: string[] };

export type ManageCtx = {
  /** Who is asking: this machine (the app window, through the local management key) or an admin
   *  key of the hosted page (admin.ts). Only this machine may make new admin links. */
  caller: { kind: "local" } | { kind: "admin"; grant: string };
  /** This machine's name, so the hosted page can tell several machines apart. */
  hostname: string;
  /** Apply admin.json now instead of on the next periodic reload. */
  reloadAdmin(): Promise<void>;
  /** A free loopback port for a new admin socket. */
  freeAdminPort(): number;
  version: string;
  readRegistry(): Promise<Record<string, TokenEntry>>;
  writeRegistry(registry: Record<string, TokenEntry>): Promise<void>;
  readChromeProfiles(): Promise<Record<string, ChromeProfile> | null>;
  listenChoices(): Promise<ListenChoice[]>;
  chooseListenAddress(choices: ListenChoice[], selector: string): string;
  freeListenerPort(config: ListenerConfig): number;
  addRtcListener(config: ListenerConfig, opts: { name?: string; signal: string; ice?: IceServer[] }): RtcListener;
  /** Where managed (provisioned) profiles keep their data; those are removed with the CLI. */
  managedProfilesDir: string;
  sessions(): SessionRow[];
  closeSession(id: string): boolean;
  /** Run a browser command for `profile` in the UI's own session `session` (the daemon resolves the profile's token). */
  run(profile: string, session: string, args: string[]): Promise<RunResult>;
  /** The daemon's output folder; RunResult.files are relative to it. */
  outputDir: string;
  chromeAccessProblem(): string | undefined;
  /** Apply shares.json now instead of on the next periodic reload. */
  reloadShares(): Promise<void>;
  /** A listener's own link with its key, as `rech share` prints it; `direct`: also when it has a public URL. */
  listenerLink(listener: Listener, direct?: boolean): string;
  /** `rech connect`: save another machine's link, for one project folder or for all of them. */
  connect(link: string, folder?: string): Promise<{ ok: boolean; text: string }>;
  /** The audit trail (audit.ts); tests point it elsewhere. */
  auditFile?: string;
  /** This computer's other ones (computers.ts). `view`: from memory; null when there are none. */
  computers?: {
    view(): Computers["view"] | null;
    /** Apply computers.json now. */
    reload(): void;
    /** Asks one how it is. */
    ask(id: string): Promise<AskedComputer | undefined>;
    closeAll(id: string): Promise<number>;
    /** Undefined: the session isn't on that computer. */
    closeSession(id: string, computer: string): Promise<Answer | undefined>;
    why(address: string, profile?: string): Promise<string[]>;
    /** `rech computer add`, before and after the yes. */
    look(link: string, name?: string): Promise<ComputerLook>;
    take(look: ComputerLook, by: AuditMeta): Promise<Computer>;
    invite(profiles: string[], opts: { name?: string; tailscale?: boolean; runCode?: boolean }, by: AuditMeta): Promise<Share>;
  };
};
/** What is told of a link before it is used. rechrome.ts has the rest, with the key. */
type ComputerLook = { host: string; name: string; profiles: string[]; accounts: { email: string; remote: string }[]; runCode: boolean } & Record<string, any>;

/** Who is making a change through this API, for the audit trail: the settings window, or an admin key by its label. */
export async function actorOf(ctx: Pick<ManageCtx, "caller">): Promise<AuditMeta> {
  if (ctx.caller.kind === "local") return { by: { kind: "settings" } };
  const id = ctx.caller.grant;
  const grant = (await readAdmin().catch(() => null))?.grants.find(g => g.id === id);
  const by: Actor = { kind: "admin", id, label: grant?.label ?? id, ...(grant?.browser ? { name: grant.browser.name } : {}) };
  return { by };
}

// ---- what a grant really exposes ------------------------------------------------------------
// Named by real reach, not nominal scope: control with free navigation already reaches every
// site the profile is signed in to, so there is no honest "one tab" level once input is allowed.

export type Exposure = { level: number; label: string; detail: string };
export const EXPOSURE: Record<number, Exposure> = {
  3: { level: 3, label: "Whole profile, while connected", detail: "Can open any site this profile is signed in to and act there as you. Stops when you revoke." },
  4: { level: 4, label: "Whole profile, page data readable", detail: "Page code can read what any site in the profile shows or stores (not HttpOnly cookies) and copy it out. Copied data stays copied after you revoke." },
  5: { level: 5, label: "Whole profile, credentials can leave", detail: "Cookies, saved secrets or response headers can be taken to the other machine and keep working after you revoke. Recovering means signing out of those sites." },
  7: { level: 7, label: "Whole computer", detail: "Runs any code and reads any file as you, in every profile. Keep it on this machine." },
};

export function listenerExposure(l: Pick<Listener, "profiles" | "eval" | "readSecrets" | "readCookies" | "readHeaders">): Exposure {
  if (l.profiles === "*") return EXPOSURE[7]!;
  if (l.readSecrets || l.readCookies || l.readHeaders) return EXPOSURE[5]!;
  if (l.eval) return EXPOSURE[4]!;
  return EXPOSURE[3]!;
}

/** A share for one of the owner's own computers (computer-share.ts). */
export const COMPUTER_EXPOSURE: Exposure = { level: 5, label: "Everything this Chrome profile can do", detail: "One of your computers uses this Chrome profile as you would, also on the websites where it is signed in: it reads pages, cookies and saved data, and what it has copied stays copied after you revoke. It can't reach your files or other profiles." };
export const COMPUTER_CODE_EXPOSURE: Exposure = { level: 7, label: "Everything this Chrome profile can do, and everything on this computer", detail: "One of your computers can run any program here as you, so it also reaches your files and every profile." };

/** A share reaches through every transport it names; WebRTC devices get the base command set. */
export function shareExposure(share: Pick<Share, "via" | "computer" | "runCode">, config: ListenerConfig | null): Exposure {
  if (share.computer) return share.runCode ? COMPUTER_CODE_EXPOSURE : COMPUTER_EXPOSURE;
  let worst = EXPOSURE[3]!;
  for (const via of share.via) {
    const l = config?.listeners.find(x => x.name === via);
    if (l) { const e = listenerExposure(l); if (e.level > worst.level) worst = e; }
  }
  return worst;
}

export function shareStatus(s: Share, now = Date.now()): string {
  const pending = s.devices.filter(d => !d.approved).length;
  if (s.revokedAt) return "revoked";
  if (s.expiresAt && now >= s.expiresAt) return "expired";
  if (computerRemoved(s)) return "computer removed";
  if (inviteProblem(s, now)) return pending ? `${pending} waiting for approval` : "active";
  return `invite open${pending ? `, ${pending} waiting` : ""}`;
}

/** Where a share's invite can be used, as full links (each holds the secret). */
export function shareLinks(share: Share, config: ListenerConfig | null): { via: string; link: string }[] {
  return share.via.map(via => {
    const rtc = shareRtcListeners({ via: [via], signal: share.signal }, config)[0];
    if (rtc) return { via: rtc.name, link: inviteLink(share, rtc.signal) };
    const l = config?.listeners.find(x => x.name === via);
    if (!l) return { via, link: "" };
    return { via: l.name, link: inviteLink(share, l.publicUrl ?? `http://${listenerAddress(l)}${normalizePrefix(l.prefix)}`) };
  });
}

// ---- state -----------------------------------------------------------------------------------

// Off unless set. Uploads are the other way round and have limits: changeUploads.
const FLAGS = ["eval", "readSecrets", "readCookies", "readHeaders", "keepDownloads"] as const;

function listenerView(l: Listener) {
  const limits = uploadPolicy(l);
  return {
    name: l.name, host: l.host, port: l.port, prefix: normalizePrefix(l.prefix), publicUrl: l.publicUrl ?? null,
    address: `${listenerAddress(l)}${normalizePrefix(l.prefix)}`, management: l.profiles === "*",
    profiles: l.profiles === "*" ? [] : l.profiles,
    flags: { uploads: l.uploads !== false, eval: !!l.eval, readSecrets: !!l.readSecrets, readCookies: !!l.readCookies, readHeaders: !!l.readHeaders, keepDownloads: !!l.keepDownloads },
    // Also while uploads are off: these apply again when they are switched on.
    uploadLimits: { contentTypes: limits.contentTypes ?? null, maxBytes: limits.maxBytes ?? null, hostDirs: limits.hostDirs ?? [] },
    exposure: listenerExposure(l),
  };
}

function shareView(s: Share, config: ListenerConfig | null, now: number) {
  return {
    id: s.id, label: s.label, profiles: s.profiles, via: s.via, createdAt: s.createdAt, expiresAt: s.expiresAt ?? null,
    maxDevices: s.maxDevices, approve: s.approve, reusable: !!s.reusable, redeemed: s.redeemed ?? 0, revokedAt: s.revokedAt ?? null,
    invite: inviteState(s, now), status: shareStatus(s, now), active: !shareProblem(s, now),
    devices: s.devices.map(d => ({ id: d.id, name: d.name, approved: d.approved, addedAt: d.addedAt, lastSeen: d.lastSeen ?? null, version: d.version ?? null })),
    exposure: shareExposure(s, config), computer: !!s.computer, runCode: !!s.runCode,
  };
}

export async function manageState(ctx: ManageCtx) {
  const [registry, chrome, config, shares, networks, admin] = await Promise.all([
    ctx.readRegistry().catch(() => ({} as Record<string, TokenEntry>)),
    ctx.readChromeProfiles().catch(() => null),
    readListeners().catch(() => null),
    readShares().catch(() => ({ version: 1 as const, shares: [] as Share[] })),
    ctx.listenChoices().catch(() => [] as ListenChoice[]),
    readAdmin().catch(() => null),
  ]);
  const now = Date.now(), local = ctx.caller.kind === "local";
  const registered = Object.entries(registry).map(([key, e]) => ({
    key, dir: e.profileDir, name: chrome?.[e.profileDir]?.name ?? "", email: chrome?.[e.profileDir]?.user_name ?? "",
    managed: !!e.loadExtension, registered: true,
  }));
  const seenDirs = new Set(registered.filter(p => !p.managed).map(p => p.dir));
  const unregistered = Object.entries(chrome ?? {}).filter(([dir]) => !seenDirs.has(dir)).map(([dir, info]) => ({
    key: info.user_name || dir, dir, name: info.name ?? "", email: info.user_name ?? "", managed: false, registered: false,
  }));
  const mine = registered.map(p => p.key), others = ctx.computers && await computersView(ctx.computers, mine);
  return {
    version: ctx.version,
    protocol: PROTOCOL,
    host: ctx.hostname,
    machine: admin?.machine ?? null,
    caller: ctx.caller.kind,
    // What this daemon takes from this caller. The hosted page is often newer than the daemon, which then doesn't send this.
    can: { newNetworks: !!config, hostFolders: local, listenerLinks: local, connect: local, adminSocket: local, localDownloads: local, computers: local },
    // null: there are none. Missing: this daemon doesn't have this.
    ...(others === undefined ? {} : { computers: others }),
    chromeAccessProblem: ctx.chromeAccessProblem() ?? null,
    profiles: [...registered, ...unregistered],
    listeners: (config?.listeners ?? []).map(listenerView),
    rtcListeners: rtcListeners(config).map(l => ({ name: l.name, signal: l.signal, builtin: !!l.builtin, ice: (l.ice ?? []).map(iceLabel) })),
    shares: shares.shares.map(s => shareView(s, config, now)).sort((a, b) => Number(!!a.revokedAt) - Number(!!b.revokedAt) || b.createdAt - a.createdAt),
    sessions: ctx.sessions(),
    networks: networks.map(n => ({ kind: n.kind, address: n.address, label: n.label })),
    levels: Object.values(EXPOSURE),
    admin: {
      page: ADMIN_PAGE,
      transports: (admin?.transports ?? []).map(transportView),
      grants: (admin?.grants ?? []).map(g => ({ ...grantView(g, now), self: ctx.caller.kind === "admin" && ctx.caller.grant === g.id }))
        .sort((a, b) => Number(!a.active) - Number(!b.active) || b.createdAt - a.createdAt),
    },
  };
}

// ---- mutations -------------------------------------------------------------------------------

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
const bad = (message: string) => new HttpError(400, message);

async function requireConfig(): Promise<ListenerConfig> {
  const config = await readListeners();
  if (!config) throw new HttpError(409, "This machine has no listeners yet; run rech setup first.");
  return config;
}

const str = (v: unknown, what: string) => { if (typeof v !== "string" || !v.trim()) throw bad(`${what} is required`); return v.trim(); };
const strList = (v: unknown, what: string) => {
  if (!Array.isArray(v) || v.some(x => typeof x !== "string" || !x)) throw bad(`${what} must be a list of names`);
  return [...new Set(v as string[])];
};

async function knownProfiles(ctx: ManageCtx, names: string[]): Promise<string[]> {
  const registry = await ctx.readRegistry();
  const unknown = names.filter(n => !Object.hasOwn(registry, n));
  if (unknown.length) throw bad(`Not registered: ${unknown.join(", ")}. Register a profile with rech setup <profile> first.`);
  return names;
}

const LABEL = /^[a-z0-9][a-z0-9_-]{0,39}$/;

async function addListener(ctx: ManageCtx, body: any) {
  const config = await requireConfig();
  const profiles = await knownProfiles(ctx, strList(body.profiles, "profiles"));
  if (!profiles.length) throw bad("Pick at least one profile");
  const host = ctx.chooseListenAddress(await ctx.listenChoices(), str(body.listen, "listen"));
  const name = body.name ? str(body.name, "name") : `share-${host.replace(/[^a-zA-Z0-9]+/g, "-")}`;
  if (!LABEL.test(name)) throw bad(`Listener names use a-z, 0-9, "-" and "_" (up to 40); got "${name}"`);
  if (config.listeners.some(l => l.name === name) || rtcListeners(config).some(l => l.name === name)) throw new HttpError(409, `Listener "${name}" already exists`);
  const port = body.port === undefined || body.port === null || body.port === "" ? ctx.freeListenerPort(config) : Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad("Port must be 1-65535");
  if (config.listeners.some(l => l.port === port && l.host === host && normalizePrefix(l.prefix) === normalizePrefix(body.prefix))) throw new HttpError(409, `${host}:${port} is already used by another listener`);
  const listener: Listener = { name, host, port, prefix: normalizePrefix(body.prefix), key: randomBytes(24).toString("base64url"), profiles };
  config.listeners.push(listener);
  await writeListeners(config);
  return { listener: listenerView(listener) };
}

/** A folder of this machine that uploads may read, as `rech listener set --host-upload-dir` saves it. */
function hostFolder(path: string): string {
  if (!isAbsolute(path)) throw bad(`"${path}" must be the full path of a folder on this machine`);
  let real: string;
  try { real = realpathSync(path); if (!statSync(real).isDirectory()) throw new Error(); } catch { throw bad(`There is no folder ${path} on this machine`); }
  if (dirname(real) === real) throw bad("Not the whole disk: name a folder in it");
  return real;
}

/**
 * `uploads` (on or off) and `uploadLimits` { contentTypes, maxBytes, hostDirs } of a listener. What isn't named stays.
 * hostDirs lets files that are already on this machine leave it. An admin key may take such a folder away, but
 * never add one, and while there is one it can't widen what goes out either: other types, bigger ones, or uploads on.
 * It can still give new devices access: a share over a listener with an open folder reaches that folder.
 */
function changeUploads(ctx: ManageCtx, listener: Listener, body: any) {
  if (body.uploads === undefined && body.uploadLimits === undefined) return;
  if (body.uploads !== undefined && typeof body.uploads !== "boolean") throw bad("uploads must be true or false");
  const limits = body.uploadLimits ?? {};
  if (typeof limits !== "object" || Array.isArray(limits)) throw bad("uploadLimits must be an object");
  const { contentTypes, maxBytes, hostDirs } = limits;
  const wasOn = listener.uploads !== false, on = body.uploads ?? wasOn;
  const next = { ...uploadPolicy(listener) };
  if (hostDirs !== undefined) {
    const known = next.hostDirs ?? [], wanted = strList(hostDirs, "Folders");
    if (wanted.some(d => !known.includes(d))) localOnly(ctx, "Folders of this machine are opened to uploads", "so a lost admin key can't open more of them");
    const dirs = [...new Set(wanted.map(d => known.includes(d) ? d : hostFolder(d)))];
    if (dirs.length) next.hostDirs = dirs; else delete next.hostDirs;
  }
  try {
    if (contentTypes === null) delete next.contentTypes;
    else if (contentTypes !== undefined) {
      const types = parseUploadTypes(strList(contentTypes, "File types"));
      if (types) next.contentTypes = types; else delete next.contentTypes;
    }
    if (maxBytes !== undefined) {
      const bytes = maxBytes === null ? null : parseByteSize(String(maxBytes));
      if (bytes) next.maxBytes = bytes; else delete next.maxBytes;
    }
    validateUploadPolicy(next);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // These messages are written for the command line.
    throw bad((error as Error).message.replace(/^--upload-types takes/, "File types are").replace(/^--upload-max-bytes takes/, "The largest file is"));
  }
  if (next.hostDirs && ((on && !wasOn) || contentTypes !== undefined || maxBytes !== undefined))
    localOnly(ctx, "While uploads can read folders of this machine, they are switched on and their limits changed", "so a lost admin key can't widen what leaves them; you can take the folders away here");
  setUploads(listener, on, next);
}

async function patchListener(ctx: ManageCtx, name: string, body: any) {
  const config = await requireConfig();
  const listener = config.listeners.find(l => l.name === name);
  if (!listener) throw new HttpError(404, `Unknown listener "${name}"`);
  if (listener.profiles === "*") {
    // Its one switch, as with `rech listener set`.
    if (body.keepDownloads === undefined || Object.keys(body).length > 1) throw bad("The local management listener can't be changed here, except for keeping downloads; it is what this page runs on.");
    localOnly(ctx, "The local listener is changed", "since only that machine uses it");
  }
  if (body.profiles !== undefined) {
    const next = await knownProfiles(ctx, strList(body.profiles, "profiles"));
    if (!next.length) throw bad("A listener needs at least one profile; remove it instead.");
    denyProfiles(config, name, (listener.profiles as string[]).filter(p => !next.includes(p)));
    allowProfiles(config, name, next);
  }
  if (body.publicUrl !== undefined) setPublicUrl(config, name, body.publicUrl ? String(body.publicUrl) : null);
  changeUploads(ctx, listener, body);
  for (const flag of FLAGS) {
    if (body[flag] === undefined) continue;
    if (typeof body[flag] !== "boolean") throw bad(`${flag} must be true or false`);
    if (body[flag]) listener[flag] = true;
    else delete listener[flag];
  }
  await writeListeners(config);
  return { listener: listenerView(config.listeners.find(l => l.name === name)!) };
}

async function deleteListener(name: string) {
  const config = await requireConfig();
  const rtc = config.rtcListeners?.find(l => l.name === name);
  if (name === DEFAULT_RTC || name === LEGACY_RTC) throw bad(`"${name}" is built in; it can't be removed.`);
  const using = (await readShares()).shares.filter(s => !s.revokedAt && s.via.includes(name)).map(s => s.label);
  if (using.length) throw new HttpError(409, `Shares still use "${name}": ${using.join(", ")}. Revoke them first.`);
  if (rtc) config.rtcListeners = config.rtcListeners!.filter(l => l !== rtc);
  else {
    const listener = config.listeners.find(l => l.name === name);
    if (!listener) throw new HttpError(404, `Unknown listener "${name}"`);
    if (listener.profiles === "*") throw bad("Keep the local management listener; setup and this page need it.");
    config.listeners = config.listeners.filter(l => l !== listener);
  }
  await writeListeners(config);
  return { removed: name };
}

async function addRtc(ctx: ManageCtx, body: any) {
  const config = await requireConfig();
  const ice = Array.isArray(body.turn) ? body.turn.filter((t: unknown) => typeof t === "string" && t.trim()).map((t: string) => parseIceUrl(t)) : [];
  const listener = ctx.addRtcListener(config, { name: body.name ? str(body.name, "name") : undefined, signal: str(body.signal, "signal"), ice });
  await writeListeners(config);
  return { rtcListener: { name: listener.name, signal: listener.signal, builtin: false, ice: (listener.ice ?? []).map(iceLabel) } };
}

/**
 * A share's transports as `rech share --via` takes them: names, "lan", "tailscale" or an address of this machine, and
 * "webrtc=<signal server>". Missing listeners are added to `config`, which the caller saves.
 */
async function shareTransports(ctx: ManageCtx, config: ListenerConfig | null, tokens: string[], profiles: string[], label: string): Promise<{ via: string[]; added: boolean }> {
  const names = () => [...(config?.listeners ?? []).map(l => l.name), ...rtcListeners(config).map(l => l.name)];
  const via: string[] = [];
  let added = false;
  for (const token of tokens) {
    if (config?.listeners.some(l => l.name === token && l.profiles === "*")) throw bad(`Unknown transport: ${token} (the management listener is never shared)`);
    if (names().includes(token)) { via.push(token); continue; }
    if (token.startsWith("webrtc=")) {
      const signal = normalizeSignal(token.slice("webrtc=".length));
      const known = rtcListeners(config).find(l => l.signal === signal);
      if (!known) added = true;
      via.push((known ?? ctx.addRtcListener(config ?? await requireConfig(), { signal })).name);
      continue;
    }
    const choices = await ctx.listenChoices();
    if (!config || !choices.some(c => c.kind === token || c.address === token)) throw bad(`Unknown transport: ${token}`);
    const host = ctx.chooseListenAddress(choices, token);
    const known = config.listeners.find(l => l.host === host && l.profiles !== "*" && normalizePrefix(l.prefix) === "/");
    if (known) { via.push(known.name); continue; }
    const base = `share-${label}`.slice(0, 36);
    let name = base;
    for (let i = 2; names().includes(name); i++) name = `${base}-${i}`;
    config.listeners.push({ name, host, port: ctx.freeListenerPort(config), key: randomBytes(24).toString("base64url"), profiles });
    via.push(name);
    added = true;
  }
  return { via: [...new Set(via)], added };
}

/** What makes a share one for another computer is only decided in a terminal of this one. */
function noComputerRights(body: any) {
  if (["computer", "runCode", "run-code"].some(k => body[k] !== undefined)) throw bad("Access for another computer is made on the machine itself: under Computers in its settings window, or in a terminal with rech computer invite");
}

/** An admin key can end a computer's access, but not give or widen it. */
function computerOnlyLocal(ctx: ManageCtx, share: Share, what: string) {
  if (share.computer) localOnly(ctx, `"${share.label}" is for another computer. ${what}`, "so a lost admin key can't get into this browser");
}

async function newShare(ctx: ManageCtx, body: any) {
  noComputerRights(body);
  const profiles = await knownProfiles(ctx, strList(body.profiles, "profiles"));
  if (!profiles.length) throw bad("Pick at least one profile");
  const config = await readListeners().catch(() => null);
  const shares = await readShares();
  const base = (profiles[0]!.split("@")[0]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "share").slice(0, 36);
  let label = body.label ? str(body.label, "label").toLowerCase() : base;
  for (let i = 2; !body.label && shares.shares.some(s => s.label === label); i++) label = `${base}-${i}`;
  // Before a listener is made for it.
  if (!LABEL.test(label)) throw bad(`Share names use a-z, 0-9, "-" and "_" (up to 40), e.g. alice or ci-bot; got "${label}"`);
  if (shares.shares.some(s => s.label === label)) throw new HttpError(409, `A share named "${label}" already exists. Pick another name.`);
  const { via, added } = await shareTransports(ctx, config, strList(body.via, "via"), profiles, label);
  const rtc = shareRtcListeners({ via }, config).length > 0;
  const expires = typeof body.expires === "string" && body.expires ? body.expires : rtc ? "30d" : "never";
  const expiresMs = parseDuration(expires);
  const reusable = !!body.reusable;
  const devices = body.devices === undefined || body.devices === "" ? undefined : Number(body.devices);
  if (devices !== undefined && (!Number.isInteger(devices) || devices < 1 || devices > 1000)) throw bad("Devices must be 1-1000");
  const inviteTtlMs = parseDuration(typeof body.inviteTtl === "string" && body.inviteTtl ? body.inviteTtl : reusable ? REUSABLE_DEFAULT_TTL : "24h");
  if (added) await writeListeners(config!);
  const share = await updateShares(c => createShare(c, {
    label, profiles, via,
    expiresAt: expiresMs ? Date.now() + expiresMs : undefined,
    inviteTtlMs,
    maxDevices: devices, approve: !!body.approve, reusable,
  }), undefined, await actorOf(ctx));
  await ctx.reloadShares().catch(() => {});
  return { share: shareView(share, config, Date.now()), links: shareLinks(share, config) };
}

async function editShare(ctx: ManageCtx, id: string, action: string, body: any) {
  const config = await readListeners().catch(() => null);
  const by = await actorOf(ctx);
  const byId = (c: { shares: Share[] }) => { const s = c.shares.find(x => x.id === id) ?? findShare(c as any, id); return s; };
  let result: unknown;
  if (action === "links") {
    const share = byId(await readShares());
    computerOnlyLocal(ctx, share, "Its link is shown");
    return { links: shareLinks(share, config) };
  } else if (action === "patch") {
    noComputerRights(body);
    const next = body.profiles !== undefined ? await knownProfiles(ctx, strList(body.profiles, "profiles")) : undefined;
    if (next && !next.length) throw bad("A share needs at least one profile; revoke it instead.");
    result = await updateShares(c => { const s = byId(c); computerOnlyLocal(ctx, s, "Its profiles are changed"); if (next) s.profiles = next; return s; }, undefined, by);
  } else if (action === "rotate") {
    result = await updateShares(c => {
      const s = byId(c);
      computerOnlyLocal(ctx, s, "A new link is made");
      if (s.revokedAt) throw bad(`"${s.label}" was revoked; create a new share instead.`);
      rotateInvite(s);
      return s;
    }, undefined, by);
  } else if (action === "revoke") {
    result = await updateShares(c => { const s = byId(c); s.revokedAt ??= Date.now(); return s; }, undefined, by);
  } else if (action === "renew") {
    result = await updateShares(c => {
      const s = byId(c);
      const ms = parseDuration(typeof body.expires === "string" && body.expires ? body.expires : s.computer ? "never" : "30d");
      computerOnlyLocal(ctx, s, "It is renewed");
      if (s.revokedAt) throw bad(`"${s.label}" was revoked; create a new share instead.`);
      s.expiresAt = ms ? Date.now() + ms : undefined;
      return s;
    }, undefined, by);
  } else if (action === "delete") {
    await updateShares(c => { const s = byId(c); c.shares = c.shares.filter(x => x !== s); }, undefined, by);
    await ctx.reloadShares().catch(() => {});
    return { removed: id };
  } else throw new HttpError(404, `Unknown share action "${action}"`);
  await ctx.reloadShares().catch(() => {});
  const share = result as Share;
  return { share: shareView(share, config, Date.now()), ...(action === "rotate" ? { links: shareLinks(share, config) } : {}) };
}

async function editDevice(ctx: ManageCtx, id: string, deviceId: string, action: "approve" | "remove") {
  const config = await readListeners().catch(() => null);
  const share = await updateShares(c => {
    const s = c.shares.find(x => x.id === id) ?? findShare(c, id);
    const d = findDevice(s, deviceId);
    if (action === "approve") computerOnlyLocal(ctx, s, "It is approved");
    if (action === "approve") d.approved = true;
    else s.devices = s.devices.filter(x => x !== d);
    return s;
  }, undefined, await actorOf(ctx));
  await ctx.reloadShares().catch(() => {});
  return { share: shareView(share, config, Date.now()) };
}

async function unregisterProfile(ctx: ManageCtx, key: string) {
  const registry = await ctx.readRegistry();
  if (!registry[key]) throw new HttpError(404, `"${key}" is not registered`);
  const config = await readListeners().catch(() => null);
  const plan = planProfileRemoval(key, registry as any, config?.listeners ?? [], ctx.managedProfilesDir);
  if (plan.dataDir) throw bad(`"${key}" is a managed profile with its own browser data; remove it in a terminal: rech profile rm ${JSON.stringify(key)}`);
  const sharing = (await readShares()).shares.filter(s => !s.revokedAt && s.profiles.some(p => plan.keys.includes(p)));
  if (sharing.length) throw new HttpError(409, `Shares still include it: ${sharing.map(s => s.label).join(", ")}. Remove it from them or revoke them first.`);
  if (config && plan.listeners.length) {
    for (const edit of plan.listeners) {
      if (edit.drop) config.listeners = config.listeners.filter(l => l.name !== edit.name);
      else { const l = config.listeners.find(x => x.name === edit.name)!; l.profiles = (l.profiles as string[]).filter(p => !plan.keys.includes(p)); }
    }
    await writeListeners(config);
  }
  for (const k of plan.keys) delete registry[k];
  await ctx.writeRegistry(registry);
  return { removed: plan.keys, listeners: plan.listeners };
}

// ---- admin links (admin.ts) ------------------------------------------------------------------

function localOnly(ctx: ManageCtx, what: string, why = "so a lost admin key can't make itself new ones") {
  if (ctx.caller.kind !== "local") throw new HttpError(403, `${what} only on the machine itself (the settings window, or a terminal), ${why}.`);
}

async function newGrant(ctx: ManageCtx, body: any) {
  localOnly(ctx, "New admin links are made");
  const expires = parseDuration(typeof body.expires === "string" && body.expires ? body.expires : ADMIN_EXPIRES);
  const ttl = parseDuration(typeof body.inviteTtl === "string" && body.inviteTtl ? body.inviteTtl : ADMIN_INVITE_TTL);
  const label = body.label ? str(body.label, "label") : undefined;
  // The HTTP socket: asked for with any of these (or `local`), as with `rech admin link`.
  const given = (v: unknown) => v !== undefined && v !== null && v !== "";
  const http = !!body.local || given(body.listen) || given(body.port) || given(body.publicUrl);
  const host = !given(body.listen) || body.listen === "local" ? "127.0.0.1" : ctx.chooseListenAddress(await ctx.listenChoices(), str(body.listen, "listen"));
  const port = given(body.port) ? Number(body.port) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw bad("Port must be 1-65535");
  if (port !== undefined && (await readListeners().catch(() => null))?.listeners.some(l => l.port === port))
    throw new HttpError(409, `Port ${port} belongs to a listener; admin access never shares one. Pick another, or leave it empty.`);
  const publicUrl = given(body.publicUrl) ? normalizePublicUrl(body.publicUrl) : undefined;
  const result = await updateAdmin(c => {
    if (body.webrtc) addAdminTransport(c, { kind: "webrtc", signal: typeof body.webrtc === "string" ? body.webrtc : DEFAULT_SIGNAL });
    if (!c.transports.length || http) addAdminTransport(c, { kind: "http", host, port, publicUrl }, () => ctx.freeAdminPort());
    const now = Date.now();
    const grant = createGrant(c, { label, expiresAt: expires ? now + expires : undefined, inviteTtlMs: ttl, now });
    return { grant: grantView(grant, now), links: grantLinks(grant, c) };
  }, undefined, await actorOf(ctx));
  await ctx.reloadAdmin().catch(() => {});
  return result;
}

// ---- another machine's link ------------------------------------------------------------------

async function connect(ctx: ManageCtx, body: any) {
  localOnly(ctx, "Another machine's link is saved", "so a lost admin key can't send this machine's commands elsewhere");
  const link = str(body.link, "link");
  const folder = body.folder === undefined ? undefined : hostFolder(str(body.folder, "folder"));
  const { ok, text } = await ctx.connect(link, folder);
  const shown = text.replaceAll(link, "(the link)").replace(/\brech1_\w+/g, "rech1_…").replace(/([#&?]key=)[^&\s]+/g, "$1…");
  if (!ok) throw bad(shown);
  return { text: shown };
}

async function editGrant(ctx: ManageCtx, id: string, action: "revoke" | "delete") {
  const result = await updateAdmin(c => {
    const grant = findGrant(c, id);
    if (action === "delete") { c.grants = c.grants.filter(g => g !== grant); return { removed: grant.id }; }
    grant.revokedAt ??= Date.now();
    return { grant: grantView(grant) };
  }, undefined, await actorOf(ctx));
  await ctx.reloadAdmin().catch(() => {});
  return result;
}

async function removeAdminTransport(ctx: ManageCtx, name: string) {
  localOnly(ctx, "Admin transports are removed");
  const result = await updateAdmin(c => {
    if (!c.transports.some(t => t.name === name)) throw new HttpError(404, `No admin transport "${name}"`);
    c.transports = c.transports.filter(t => t.name !== name);
    return { removed: name };
  }, undefined, await actorOf(ctx));
  await ctx.reloadAdmin().catch(() => {});
  return result;
}

// ---- the owner's other computers (computers.ts) ------------------------------------------------

/** The accounts that another computer offers and this one has too, but nobody has accepted here. */
async function computersView(computers: NonNullable<ManageCtx["computers"]>, mine: string[]) {
  const view = computers.view();
  // Left on from before: the next one that is added is chosen too, and whoever looks here has to see that.
  if (!view) return (await readComputers().catch(() => undefined))?.enabled ? { enabled: true, computers: [], sessions: [] } : null;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return { ...view, computers: view.computers.map(({ offers, ...c }) => ({ ...c, notAccepted: mine.filter(m => m.includes("@") && offers.some(o => same(o, m)) && !c.accounts.some(a => same(a.email, m))) })) };
}

/** Its own words can hold the other side's, and those a link. */
const said = (text: string) => withoutKeys(text.split("\n").map(line => shortText(line, 1000)).join("\n"));
const flag = (v: unknown, what: string) => { if (v !== undefined && typeof v !== "boolean") throw bad(`${what} must be true or false`); return v; };

/**
 * All that changes something is only for the machine itself. With a lost admin key somebody could otherwise add a computer of
 * their own, or turn choosing on, and get this one's sessions with what is typed in them.
 */
async function computersApi(ctx: ManageCtx, method: string, name: string | undefined, action: string | undefined, req: Request, body: any): Promise<unknown> {
  const at = ctx.computers, search = new URL(req.url).searchParams, route = `${method} ${[name && !["choice", "look", "invite"].includes(name) ? "<id>" : name, action].filter(Boolean).join("/")}`;
  if (!at) throw new HttpError(404, "This daemon has no other computers");
  if (method !== "GET" && route !== "POST <id>/check") localOnly(ctx, "Other computers are added, changed and removed", "so a lost admin key can't send its sessions elsewhere");
  const by = await actorOf(ctx);
  const known = async () => {
    const c = (await readComputers())?.computers.find(c => c.id === name);
    if (!c) throw new HttpError(404, "This computer isn't there any more");
    return c;
  };
  const nothingElse = (...allowed: string[]) => {
    const other = Object.keys(body).filter(k => !allowed.includes(k));
    if (other.length || !Object.keys(body).length) throw bad(other.length ? `Unknown: ${other.map(o => shortText(o)).join(", ")}` : "Nothing to change");
  };
  switch (route) {
    case "GET choice": {
      const address = search.get("url")?.trim() || "https://example.com/", profile = search.get("profile") || undefined;
      if (address.startsWith("-")) throw bad("That is not an address");
      return { lines: (await at.why(address, profile)).map(said) };
    }
    case "PATCH ": {
      nothingElse("enabled", "policy", "speed", "fine");
      if (body.fine !== undefined && (!body.fine || typeof body.fine !== "object" || Array.isArray(body.fine) || Object.values(body.fine).some(v => v !== null && !["string", "number"].includes(typeof v)))) throw bad("fine must be an object of settings");
      await changeChoice({ enabled: flag(body.enabled, "enabled"), policy: body.policy, speed: body.speed, fine: body.fine }, by);
      break;
    }
    case "POST look": case "POST ": {
      const link = str(body.link, "The link"), look = await at.look(link, body.name === undefined || body.name === "" ? undefined : str(body.name, "name"));
      const { host, profiles, runCode } = look, accounts = look.accounts.map(a => a.email);
      if (name) return { look: { host, name: look.name, profiles, accounts, runCode } };
      // Only what somebody has seen and said yes to.
      const seen = body.seen ?? {}, list = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].sort() : v);
      if (seen.host !== host || list(seen.accounts) !== list(accounts) || list(seen.profiles) !== list(profiles)) throw new HttpError(409, "The other computer says something else about itself than a moment ago. Nothing was added. Look at the link again.");
      const c = await at.take(look, by);
      at.reload();
      return { added: { id: c.id, name: c.name, accounts } };
    }
    case "POST invite": {
      nothingElse("profiles", "name", "tailscale", "runCode");
      const profiles = await knownProfiles(ctx, strList(body.profiles, "profiles"));
      if (!profiles.length) throw bad("Pick at least one profile");
      const share = await at.invite(profiles, { name: body.name ? str(body.name, "name") : undefined, tailscale: flag(body.tailscale, "tailscale"), runCode: flag(body.runCode, "runCode") }, by);
      await ctx.reloadShares().catch(() => {});
      const config = await readListeners().catch(() => null);
      return { share: shareView(share, config, Date.now()), links: shareLinks(share, config) };
    }
    case "POST <id>/check": await known(); await at.ask(name!); break;
    case "PATCH <id>": {
      nothingElse("name", "speed", "drain", "accept");
      const c = await known(), accept = body.accept === undefined ? undefined : accountsToAccept(c, await knownProfiles(ctx, strList(body.accept, "accept")), (await at.ask(c.id))?.profiles);
      await changeComputer(c, { name: body.name === undefined ? undefined : str(body.name, "name"), speed: body.speed, drain: flag(body.drain, "drain"), accept }, by);
      break;
    }
    case "DELETE <id>": {
      const c = await known(), left = await removeComputer(c, { close: search.has("close"), anyway: search.has("anyway") }, { ask: () => at.ask(c.id), closeAll: () => at.closeAll(c.id) }, by);
      if (left) return { left };
      at.reload();
      return { removed: c.name };
    }
    default: throw new HttpError(404, `No API at ${method} /api/computers`);
  }
  at.reload();
  return { ok: true };
}

// ---- remote control --------------------------------------------------------------------------

/** What the page may ask for: browser commands only, never code or host paths. */
const CONTROL = new Set(["open", "goto", "tab-list", "tab-new", "tab-select", "tab-close", "focus", "snapshot", "screenshot", "click", "fill", "type", "press", "hover", "go-back", "go-forward", "reload", "close"]);
const SESSION = /^[a-zA-Z0-9_-]{1,32}$/;

export function controlArgs(body: any): { profile: string; session: string; args: string[] } {
  const profile = str(body?.profile, "profile");
  const session = body?.session === undefined ? "ui" : str(body.session, "session");
  if (!SESSION.test(session)) throw bad("Session names use letters, digits, _ and - (up to 32)");
  const command = str(body?.command, "command");
  if (!CONTROL.has(command)) throw bad(`"${command}" is not available here`);
  const rest = Array.isArray(body?.args) ? body.args : [];
  if (rest.some((a: unknown) => typeof a !== "string") || rest.length > 4) throw bad("args must be up to 4 strings");
  if (rest.some((a: string) => a.startsWith("-"))) throw bad("Options are not available here");
  if ((command === "open" || command === "goto" || command === "tab-new") && rest[0] && !/^https?:\/\//i.test(rest[0]) && rest[0] !== "about:blank")
    throw bad("Only http(s) URLs or about:blank");
  return { profile, session, args: [command, ...rest] };
}

async function control(ctx: ManageCtx, body: any) {
  // An admin key may grant profile access (a share), never use it itself.
  if (ctx.caller.kind !== "local") throw new HttpError(403, "Remote control isn't available with an admin key: it never drives a browser itself. Make a share for the machine you want to drive from (Shares → New share).");
  const { profile, session, args } = controlArgs(body);
  const registry = await ctx.readRegistry();
  if (!registry[profile]) throw bad(`"${profile}" is not registered on this machine`);
  const result = await ctx.run(profile, session, args);
  const out: Record<string, unknown> = { status: result.status, stdout: result.stdout, stderr: result.stderr };
  const root = resolve(ctx.outputDir);
  for (const name of result.files ?? []) {
    const path = resolve(root, name);
    if (!path.startsWith(root + sep) || !existsSync(path)) continue;
    if (/\.(png|jpe?g)$/i.test(path)) out.image = `data:image/${/png$/i.test(path) ? "png" : "jpeg"};base64,${readFileSync(path).toString("base64")}`;
    else if (/\.(ya?ml|md|txt)$/i.test(path)) out.text = readFileSync(path, "utf8");
    out.file = relative(root, path);
  }
  return out;
}

// ---- routing ---------------------------------------------------------------------------------

/** Handle /api/* for an already-authenticated management request. */
export async function handleManageApi(req: Request, pathname: string, ctx: ManageCtx): Promise<Response> {
  const parts = pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method;
  try {
    let body: any = {};
    if (method !== "GET" && method !== "DELETE") {
      const text = await req.text();
      if (text.length > 64 * 1024) throw bad("Request too large");
      try { body = text ? JSON.parse(text) : {}; } catch { throw bad("Expected a JSON body"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("Expected a JSON object");
    }
    const [area, name, action, sub, subAction] = parts;
    let result: unknown;
    if (area === "state" && method === "GET") result = await manageState(ctx);
    // The audit trail: read-only, newest first (audit.ts). Only here, so only the settings window
    // and admin keys see it; share listeners and rooms never serve /api.
    else if (area === "audit" && !name && method === "GET") result = { ...readAudit(parseAuditQuery(new URL(req.url).searchParams), { path: ctx.auditFile }), file: (ctx.auditFile ?? AUDIT_FILE).replace(/^.*[\\/](\.rechrome[\\/])/, "~/$1") };
    else if (area === "listeners" && !name && method === "POST") result = await addListener(ctx, body);
    else if (area === "listeners" && name && !action && method === "PATCH") result = await patchListener(ctx, name, body);
    else if (area === "listeners" && name && action === "rotate-key" && method === "POST") {
      const config = await requireConfig();
      if (config.listeners.find(l => l.name === name)?.profiles === "*") throw bad("Rotate the management key in a terminal; this page uses it.");
      rotateListenerKey(config, name); await writeListeners(config); result = { rotated: name };
    }
    else if (area === "listeners" && name && action === "links" && method === "GET") {
      localOnly(ctx, "A listener's links are shown", "since they hold its key; share it with an invite instead");
      const listener = (await requireConfig()).listeners.find(l => l.name === name);
      if (!listener) throw new HttpError(404, `Unknown listener "${name}"`);
      if (listener.profiles === "*") throw bad("The management listener is never shared.");
      result = { links: [...(listener.publicUrl ? [{ via: "public URL", link: ctx.listenerLink(listener) }] : []), { via: "address", link: ctx.listenerLink(listener, true) }] };
    }
    else if (area === "connect" && !name && method === "POST") result = await connect(ctx, body);
    else if (area === "listeners" && name && !action && method === "DELETE") result = await deleteListener(name);
    else if (area === "rtc" && !name && method === "POST") result = await addRtc(ctx, body);
    else if (area === "rtc" && name && method === "DELETE") result = await deleteListener(name);
    else if (area === "shares" && !name && method === "POST") result = await newShare(ctx, body);
    else if (area === "shares" && name && !action && method === "PATCH") result = await editShare(ctx, name, "patch", body);
    else if (area === "shares" && name && !action && method === "DELETE") result = await editShare(ctx, name, "delete", body);
    else if (area === "shares" && name && action === "links" && method === "GET") result = await editShare(ctx, name, "links", body);
    else if (area === "shares" && name && ["rotate", "revoke", "renew"].includes(action ?? "") && method === "POST") result = await editShare(ctx, name, action!, body);
    else if (area === "shares" && name && action === "devices" && sub && subAction === "approve" && method === "POST") result = await editDevice(ctx, name, sub, "approve");
    else if (area === "shares" && name && action === "devices" && sub && !subAction && method === "DELETE") result = await editDevice(ctx, name, sub, "remove");
    else if (area === "profiles" && name && !action && method === "DELETE") result = await unregisterProfile(ctx, name);
    else if (area === "sessions" && name && method === "DELETE") {
      // One that is idle here can have the same id as an open one there, so the page says which it means.
      const computer = new URL(req.url).searchParams.get("computer"), there = computer === null ? undefined : await ctx.computers?.closeSession(name, computer);
      // 3: it is ended here, and something is left to say, such as that the other computer is away.
      const text = there && said(there.stderr.replace(/^\[rech\] /gm, "")).trim();
      if (there && there.status !== 0 && there.status !== 3) throw bad(text!);
      if (!there && (computer !== null || !ctx.closeSession(name))) throw new HttpError(404, "No such session");
      result = { closed: name, ...(there?.status === 3 ? { note: text } : {}) };
    }
    else if (area === "computers" && !sub) result = await computersApi(ctx, method, name, action, req, body)
      .catch(error => { throw error instanceof HttpError ? error : bad(said(error instanceof Error ? error.message : String(error))); });
    else if (area === "control" && method === "POST") result = await control(ctx, body);
    else if (area === "admin" && name === "grants" && !action && method === "POST") result = await newGrant(ctx, body);
    else if (area === "admin" && name === "grants" && action && sub === "revoke" && method === "POST") result = await editGrant(ctx, action, "revoke");
    else if (area === "admin" && name === "grants" && action && !sub && method === "DELETE") result = await editGrant(ctx, action, "delete");
    else if (area === "admin" && name === "transports" && action && !sub && method === "DELETE") result = await removeAdminTransport(ctx, action);
    else throw new HttpError(404, `No API at ${method} ${pathname}`);
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 400;
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status, headers: { "cache-control": "no-store" } });
  }
}

/** True when the management API may be served on this listener: loopback, all profiles. Admin
 *  sockets and rooms (admin.ts) serve it too, with admin keys, through serve.ts's adminHandle. */
export function canManage(listener: Pick<Listener, "profiles" | "host">): boolean {
  return listener.profiles === "*" && isLoopback(listener.host);
}
