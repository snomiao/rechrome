// Admin access: the hosted settings page (https://rechrome.pages.dev/admin/) reaching this
// machine's management API (manage-api.ts) over a dedicated HTTP socket or a WebRTC room.
//
// Managing a machine is "whole computer" access (it can mint a share with eval, or drop every
// share), so it is kept apart from profile sharing on every axis:
//  - its own secrets: rech1_admin_ tokens in their own file (~/.rechrome/admin.json), never a
//    listener key or a share credential, and never accepted where those are;
//  - its own transports: an admin HTTP socket answers /api/* and nothing else, an admin WebRTC
//    room answers /api/* only, and share listeners and share rooms never answer /api;
//  - the profile routes (/run, /files, /profiles, /sessions, /ping) refuse an admin token: it
//    can mint profile access (shares), but is never itself a way into a browser session;
//  - a link holds a single-use invite: the page that opens it trades it at once for its own
//    per-browser key, so a link left in a chat or the browser history stops working, and a
//    second use says "already used" (a sign the link leaked).
import { homedir } from "os";
import { join } from "path";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { randomBytes } from "crypto";
import { bearerOf, credentialIdOf, newToken, safeEqual } from "./secret.ts";
import { withFileLock, normalizeSignal, DEFAULT_SIGNAL, type Denial } from "./shares.ts";
import { adminEvents, recordChanges, type AuditMeta } from "./audit.ts";
import { ADMIN_PAGE, adminLink, formatAdminBase, type AdminBase } from "./admin-client.ts";

export { ADMIN_PAGE } from "./admin-client.ts";
export const ADMIN_FILE = join(homedir(), ".rechrome", "admin.json");
/** Web origins whose pages may call an admin HTTP socket (CORS). Loopback pages always may. */
export const DEFAULT_ADMIN_ORIGINS = ["https://rechrome.pages.dev"];
/** How long a fresh admin link can be opened, and how long the access it gives lasts. */
export const ADMIN_INVITE_TTL = "24h";
export const ADMIN_EXPIRES = "30d";

type IceServer = { urls: string | string[]; username?: string; credential?: string };
export type AdminHttp = { name: string; kind: "http"; host: string; port: number; prefix?: string; publicUrl?: string };
export type AdminRtc = { name: string; kind: "webrtc"; signal: string; ice?: IceServer[] };
export type AdminTransport = AdminHttp | AdminRtc;
export type AdminBrowser = { token: string; name: string; addedAt: number; lastSeen?: number };
/** One admin link: its invite, and once opened, the browser that redeemed it. */
export type AdminGrant = {
  id: string; label: string;
  invite: string; inviteExpiresAt?: number; inviteUsedAt?: number;
  createdAt: number; expiresAt?: number; revokedAt?: number;
  browser?: AdminBrowser;
};
/** machine: a random id, so a page can tell two machines apart whatever their names (never a secret
 *  that grants anything; a page uses it only to decide which of its stored keys a new one replaces). */
export type AdminConfig = { version: 1; machine?: string; transports: AdminTransport[]; grants: AdminGrant[]; origins?: string[] };

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function validateAdmin(value: unknown): AdminConfig {
  const c = value as AdminConfig;
  if (c?.version !== 1 || !Array.isArray(c.transports) || !Array.isArray(c.grants)) throw new Error("admin.json requires version 1, transports and grants");
  const names = new Set<string>();
  for (const t of c.transports) {
    if (!t || !NAME.test(t.name) || names.has(t.name)) throw new Error(`admin.json: bad or duplicate transport ${JSON.stringify(t?.name ?? "?")}`);
    names.add(t.name);
    if (t.kind === "http") { if (typeof t.host !== "string" || !Number.isInteger(t.port) || t.port < 1 || t.port > 65535) throw new Error(`admin.json: transport "${t.name}" needs a host and a port`); }
    else if (t.kind === "webrtc") { if (typeof t.signal !== "string") throw new Error(`admin.json: transport "${t.name}" needs a signal server`); }
    else throw new Error(`admin.json: transport "${(t as AdminTransport).name}" has an unknown kind`);
  }
  const labels = new Set<string>();
  for (const g of c.grants) {
    if (!g || typeof g.id !== "string" || !NAME.test(g.label) || typeof g.invite !== "string" || labels.has(g.label)) throw new Error(`admin.json: malformed or duplicate grant ${JSON.stringify(g?.label ?? "?")}`);
    labels.add(g.label);
  }
  if (c.origins !== undefined && (!Array.isArray(c.origins) || c.origins.some(o => typeof o !== "string"))) throw new Error("admin.json: origins must be a list of origins");
  return c;
}

export const emptyAdmin = (): AdminConfig => ({ version: 1, transports: [], grants: [] });

export async function readAdmin(path = ADMIN_FILE): Promise<AdminConfig> {
  let raw: string;
  try { raw = await readFile(path, "utf8"); }
  catch (error: any) { if (error.code === "ENOENT") return emptyAdmin(); throw error; }
  return validateAdmin(JSON.parse(raw));
}

export async function writeAdmin(config: AdminConfig, path = ADMIN_FILE): Promise<void> {
  validateAdmin(config);
  await mkdir(join(path, ".."), { recursive: true });
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, path);
}

/** Read-modify-write under the lock; what changed goes into the audit trail (see updateShares). */
export async function updateAdmin<T>(fn: (config: AdminConfig) => T | Promise<T>, path = ADMIN_FILE, audit?: AuditMeta): Promise<T> {
  return withFileLock(path, async () => {
    const config = await readAdmin(path);
    const before = structuredClone(config);
    const result = await fn(config);
    await writeAdmin(config, path);
    recordChanges(adminEvents(before, config), path, audit);
    return result;
  });
}

export function findGrant(config: AdminConfig, name: string): AdminGrant {
  const grant = config.grants.find(g => g.label === name || g.id === name);
  if (!grant) throw new Error(`No admin link named "${name}". See: rech admin ls`);
  return grant;
}

// ---- transports ---------------------------------------------------------------------------------

export function adminBaseOf(t: AdminTransport): AdminBase {
  if (t.kind === "webrtc") return { kind: "webrtc", signal: t.signal };
  if (t.publicUrl) return { kind: "http", url: `${t.publicUrl.replace(/\/+$/, "")}/api/` };
  const host = t.host.includes(":") ? `[${t.host}]` : t.host;
  return { kind: "http", url: `http://${host}:${t.port}${normalizeAdminPrefix(t.prefix)}api/` };
}

export function normalizeAdminPrefix(value = "/"): string {
  return `/${value.replace(/^\/+|\/+$/g, "")}/`.replace(/\/+/g, "/");
}

const TAILNET_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
/** Why an admin HTTP socket can't listen on this address, or null. The key crosses the socket in
 *  the clear, so only loopback (put HTTPS in front with --public-url) and Tailscale (WireGuard
 *  encrypts it) are allowed; anything else should use WebRTC (end-to-end encrypted). */
export function adminHttpProblem(host: string): string | null {
  if (/^127\./.test(host) || host === "::1" || host === "localhost") return null;
  if (TAILNET_V4.test(host) || /^fd7a:115c:a1e0:/i.test(host)) return null;
  return `An admin socket on ${host} would send its key unencrypted over that network. Use --webrtc (end-to-end encrypted, no open port), --listen tailscale, or a loopback socket behind HTTPS (--public-url).`;
}

export type TransportSpec =
  | { kind: "http"; host: string; port?: number; prefix?: string; publicUrl?: string; name?: string }
  | { kind: "webrtc"; signal: string; ice?: IceServer[]; name?: string };

/** Find or add a transport. An HTTP one on the same host is reused unless another port is asked for. */
export function addAdminTransport(config: AdminConfig, spec: TransportSpec, pickPort: () => number = () => { throw new Error("Pass a port"); }): { transport: AdminTransport; added: boolean } {
  if (spec.kind === "webrtc") {
    const signal = normalizeSignal(spec.signal);
    const existing = config.transports.find(x => x.kind === "webrtc" && x.signal === signal);
    if (existing) return { transport: existing, added: false };
    const name = spec.name ?? uniqueName(config, signal === DEFAULT_SIGNAL ? "admin-webrtc" : `admin-${new URL(signal).hostname.split(".")[0]!}`);
    const transport: AdminRtc = { name, kind: "webrtc", signal, ...(spec.ice?.length ? { ice: spec.ice } : {}) };
    config.transports.push(transport);
    return { transport, added: true };
  }
  const problem = adminHttpProblem(spec.host);
  if (problem) throw new Error(problem);
  const existing = config.transports.find(x => x.kind === "http" && x.host === spec.host && (spec.port === undefined || x.port === spec.port));
  if (existing) {
    if (spec.publicUrl !== undefined && existing.kind === "http") existing.publicUrl = spec.publicUrl || undefined;
    return { transport: existing, added: false };
  }
  const port = spec.port ?? pickPort();
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port must be 1-65535");
  if (spec.name && config.transports.some(t => t.name === spec.name)) throw new Error(`An admin transport named "${spec.name}" already exists`);
  const name = spec.name ?? uniqueName(config, /^127\.|^::1$/.test(spec.host) ? "admin-local" : `admin-${spec.host}`);
  const transport: AdminHttp = {
    name, kind: "http", host: spec.host, port,
    ...(spec.prefix && normalizeAdminPrefix(spec.prefix) !== "/" ? { prefix: normalizeAdminPrefix(spec.prefix) } : {}),
    ...(spec.publicUrl ? { publicUrl: spec.publicUrl } : {}),
  };
  config.transports.push(transport);
  return { transport, added: true };
}

function uniqueName(config: AdminConfig, base: string): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "admin";
  let name = clean;
  for (let i = 2; config.transports.some(t => t.name === name); i++) name = `${clean}-${i}`;
  return name;
}

// ---- grants -------------------------------------------------------------------------------------

export type NewGrantOptions = { label?: string; expiresAt?: number; inviteTtlMs?: number; now?: number };

export function createGrant(config: AdminConfig, opts: NewGrantOptions = {}): AdminGrant {
  const now = opts.now ?? Date.now();
  config.machine ??= randomBytes(9).toString("base64url");
  let label = opts.label?.trim().toLowerCase();
  if (label !== undefined) {
    if (!NAME.test(label)) throw new Error(`Admin link names use a-z, 0-9, "-" and "_" (up to 40); got "${label}"`);
    if (config.grants.some(g => g.label === label)) throw new Error(`An admin link named "${label}" already exists. Pick another --name, or revoke it: rech admin revoke ${label}`);
  } else {
    label = "admin";
    for (let i = 2; config.grants.some(g => g.label === label); i++) label = `admin-${i}`;
  }
  const invite = newToken("admin");
  const grant: AdminGrant = {
    id: credentialIdOf(invite), label, invite, createdAt: now,
    ...(opts.inviteTtlMs ? { inviteExpiresAt: now + opts.inviteTtlMs } : {}),
    ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
  };
  config.grants.push(grant);
  return grant;
}

/** The links for a grant's invite, one per transport (any one of them works, once). */
export function grantLinks(grant: AdminGrant, config: AdminConfig, page = ADMIN_PAGE): { via: string; base: string; link: string }[] {
  return config.transports.map(t => {
    const base = formatAdminBase(adminBaseOf(t));
    return { via: t.name, base, link: adminLink(base, grant.invite, page) };
  });
}

export type AdminCredential = { grant: AdminGrant; kind: "invite"; token: string } | { grant: AdminGrant; kind: "browser"; token: string; browser: AdminBrowser };

const bearers = new Map<string, string>();
const cachedBearer = (token: string) => {
  let b = bearers.get(token);
  if (b === undefined) { try { b = bearerOf(token); } catch { b = ""; } bearers.set(token, b); }
  return b;
};
const matches = (token: string, bearer: string) => { const b = cachedBearer(token); return !!b && safeEqual(b, bearer); };

/** The admin credential an HTTP bearer belongs to, if any. */
export function adminCredentialForBearer(config: AdminConfig, bearer: string | null | undefined): AdminCredential | null {
  if (!bearer) return null;
  for (const grant of config.grants) {
    if (matches(grant.invite, bearer)) return { grant, kind: "invite", token: grant.invite };
    if (grant.browser && matches(grant.browser.token, bearer)) return { grant, kind: "browser", token: grant.browser.token, browser: grant.browser };
  }
  return null;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function grantProblem(grant: AdminGrant, now = Date.now()): string | null {
  if (grant.revokedAt) return `Admin access "${grant.label}" was revoked.`;
  if (grant.expiresAt && now >= grant.expiresAt) return `Admin access "${grant.label}" expired on ${day(grant.expiresAt)}. Make a new link on the machine: rech admin link`;
  return null;
}

export function inviteProblem(grant: AdminGrant, now = Date.now()): string | null {
  if (grant.inviteUsedAt) return `This admin link was already used${grant.browser ? ` (by ${grant.browser.name})` : ""}. Make a new one on the machine: rech admin link. If that wasn't you, revoke it: rech admin revoke ${grant.label}`;
  if (grant.inviteExpiresAt && now >= grant.inviteExpiresAt) return "This admin link expired unopened. Make a new one on the machine: rech admin link";
  return null;
}

/** May this credential make this request? An invite may only be redeemed; a browser key may use the API. */
export function authorizeAdmin(cred: AdminCredential, route: "redeem" | "api", now = Date.now()): Denial | null {
  const problem = grantProblem(cred.grant, now);
  if (problem) return { status: 403, message: problem };
  if (cred.kind === "invite") {
    const inv = inviteProblem(cred.grant, now);
    if (inv) return { status: 403, message: inv };
    if (route === "redeem") return null;
    return { status: 403, message: "This is an admin link: open it in the settings page (https://rechrome.pages.dev/admin/), which trades it for its own key." };
  }
  if (route === "redeem") return { status: 400, message: "This browser already has its key." };
  return null;
}

export function redeemGrant(config: AdminConfig, id: string, name: string, now = Date.now()): AdminBrowser & { grant: AdminGrant } {
  const grant = config.grants.find(g => g.id === id);
  if (!grant) throw new Error("This admin link no longer exists.");
  const problem = grantProblem(grant, now) ?? inviteProblem(grant, now);
  if (problem) throw new Error(problem);
  const browser: AdminBrowser = { token: newToken("admin"), name: (name || "browser").replace(/[^\w .()@,-]/g, "").slice(0, 60) || "browser", addedAt: now, lastSeen: now };
  grant.browser = browser;
  grant.inviteUsedAt = now;
  return { ...browser, grant };
}

/** Credentials an admin WebRTC room is kept open for: browser keys of live grants, and invites
 *  until they expire (a used one still answers "already used"). */
export function adminRtcCredentials(config: AdminConfig, now = Date.now()): AdminCredential[] {
  const out: AdminCredential[] = [];
  for (const grant of config.grants) {
    if (grantProblem(grant, now)) continue;
    const inviteRoom = grant.inviteExpiresAt ? now < grant.inviteExpiresAt : !grant.inviteUsedAt;
    if (inviteRoom) out.push({ grant, kind: "invite", token: grant.invite });
    if (grant.browser) out.push({ grant, kind: "browser", token: grant.browser.token, browser: grant.browser });
  }
  return out;
}

// ---- CORS ---------------------------------------------------------------------------------------

/** Pages that may call an admin HTTP socket: rechrome.pages.dev, any listed in admin.json, and
 *  pages served from loopback (for developing the page). Every call still needs an admin key: CORS
 *  only keeps other sites' pages from even trying. */
export function originAllowed(origin: string, config: Pick<AdminConfig, "origins">): boolean {
  if ([...DEFAULT_ADMIN_ORIGINS, ...(config.origins ?? [])].some(o => o.replace(/\/+$/, "") === origin)) return true;
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch { return false; }
}

export function corsHeaders(origin: string, req: Request): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PATCH, DELETE",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "600",
    // Chrome's private-network preflight (older versions; newer ones ask the person instead).
    ...(req.headers.get("access-control-request-private-network") === "true" ? { "access-control-allow-private-network": "true" } : {}),
    vary: "Origin",
  };
}

// ---- views for the API and the CLI ---------------------------------------------------------------

export function grantStatus(grant: AdminGrant, now = Date.now()): string {
  if (grant.revokedAt) return "revoked";
  if (grant.expiresAt && now >= grant.expiresAt) return "expired";
  if (grant.browser) return "in use";
  if (grant.inviteExpiresAt && now >= grant.inviteExpiresAt) return "link expired unopened";
  return "link not opened yet";
}

export function grantView(grant: AdminGrant, now = Date.now()) {
  return {
    id: grant.id, label: grant.label, createdAt: grant.createdAt, expiresAt: grant.expiresAt ?? null, revokedAt: grant.revokedAt ?? null,
    inviteExpiresAt: grant.inviteExpiresAt ?? null, inviteUsedAt: grant.inviteUsedAt ?? null,
    browser: grant.browser ? { name: grant.browser.name, addedAt: grant.browser.addedAt, lastSeen: grant.browser.lastSeen ?? null } : null,
    status: grantStatus(grant, now), active: !grantProblem(grant, now),
  };
}

export function transportView(t: AdminTransport) {
  const base = formatAdminBase(adminBaseOf(t));
  return t.kind === "http"
    ? { name: t.name, kind: t.kind, base, address: `${t.host.includes(":") ? `[${t.host}]` : t.host}:${t.port}`, publicUrl: t.publicUrl ?? null }
    : { name: t.name, kind: t.kind, base, address: t.signal, publicUrl: null };
}
