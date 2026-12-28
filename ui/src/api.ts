// Talks to the daemon's management API (manage-api.ts), one of three ways:
// - in the rechrome app (ui/src-tauri) every call goes through the app's `api` command: Rust adds
//   the management key, so this page never holds it;
// - as the hosted page (https://rechrome.pages.dev/admin/) through an admin connection
//   (admin-client.ts: HTTP or WebRTC, with this browser's own admin key, see machines.ts);
// - in development, against a throwaway daemon (scripts/ui-dev-daemon.ts): the management key
//   arrives once in the #fragment (#key=…), is kept in this tab's sessionStorage, and is removed
//   from the address bar.
import type { AdminConnection } from "../../admin-client";

export type Exposure = { level: number; label: string; detail: string };
export type Profile = { key: string; dir: string; name: string; email: string; managed: boolean; registered: boolean };
export type Flags = { uploads: boolean; eval: boolean; readSecrets: boolean; readCookies: boolean; readHeaders: boolean; keepDownloads?: boolean };
export type UploadLimits = { contentTypes: string[] | null; maxBytes: number | null; hostDirs: string[] };
export type HttpListener = {
  name: string; host: string; port: number; prefix: string; publicUrl: string | null; address: string; management: boolean;
  profiles: string[]; flags: Flags; exposure: Exposure;
  /** Older daemons don't send it. */
  uploadLimits?: UploadLimits;
};
export type RtcListener = { name: string; signal: string; builtin: boolean; ice: string[] };
export type Device = { id: string; name: string; approved: boolean; addedAt: number; lastSeen: number | null; version?: string | null };
export type Share = {
  id: string; label: string; profiles: string[]; via: string[]; createdAt: number; expiresAt: number | null; maxDevices: number;
  approve: boolean; reusable: boolean; redeemed: number; revokedAt: number | null;
  invite: { state: "open" | "used" | "expired"; maxDevices: number; used: number; expiresAt?: number };
  status: string; active: boolean; devices: Device[]; exposure: Exposure;
  /** For another computer of the same person (`rech computer invite`); older daemons don't send it. */
  computer?: boolean; runCode?: boolean;
};
export type Session = { id: string; name: string; profile?: string; client: string; owner: string; lastUsed: number; live: boolean; version?: string };
export type Network = { kind: "local" | "lan" | "tailscale" | "other"; address: string; label: string };
export type AdminGrant = {
  id: string; label: string; createdAt: number; expiresAt: number | null; revokedAt: number | null;
  inviteExpiresAt: number | null; inviteUsedAt: number | null;
  browser: { name: string; addedAt: number; lastSeen: number | null } | null;
  status: string; active: boolean; self: boolean;
};
export type AdminTransport = { name: string; kind: "http" | "webrtc"; base: string; address: string; publicUrl: string | null };
/** Another computer of the owner's (computers.ts on the daemon). `asked`: when it last was. `why`: rech doesn't choose it for this account. */
export type OtherComputer = {
  id: string; name: string; state: "up" | "down" | "refused" | "unknown"; asked?: number; lastSeen?: number; version?: string; mayHaveEnded?: boolean; ms?: number;
  cores?: number; cpu?: number; memory?: number; pressure?: boolean;
  accounts: { email: string; why?: string }[]; notAccepted: string[]; routes: string[]; speed: number; drain: boolean; sessions: number; owed: number;
};
/** Without computers, only `enabled` counts: it was left on. */
export type OthersState = {
  enabled: boolean; computers: OtherComputer[]; sessions: { id: string; name: string; profile: string; client: string; computer: string; computerId: string; since: number }[];
  policy?: string; policies?: string[]; problem?: string; fine?: Record<string, { value: string | number; usual: string | number }>;
  here?: { speed: number; cores?: number; cpu?: number; memory?: number; pressure?: boolean };
};
export type State = {
  version: string; chromeAccessProblem: string | null; profiles: Profile[]; listeners: HttpListener[]; rtcListeners: RtcListener[];
  shares: Share[]; sessions: Session[]; networks: Network[]; levels: Exposure[];
  // Daemons before admin links (1.53) don't send these.
  host?: string; machine?: string | null; caller?: "local" | "admin";
  /** The protocol the daemon speaks (peer-version.ts); daemons before it don't send it. */
  protocol?: number;
  /** What the daemon takes from this page (manage-api.ts); older daemons don't send it, and take none of it. */
  can?: { newNetworks: boolean; hostFolders: boolean; listenerLinks: boolean; connect: boolean; adminSocket: boolean; localDownloads: boolean; computers?: boolean };
  /** null: there are none. Older daemons don't send it. */
  computers?: OthersState | null;
  admin?: { page: string; transports: AdminTransport[]; grants: AdminGrant[] };
};
export type Link = { via: string; link: string };
/** One line of the audit trail (audit.ts AuditEntry). */
export type AuditEntry = {
  id: string; t: number; kind: "command" | "share" | "admin"; event?: string;
  result?: "ok" | "error" | "refused"; reason?: string;
  share?: { id: string; label: string }; device?: { id: string; name: string }; admin?: { id: string; label: string; name?: string };
  auth?: "device" | "invite" | "listener" | "admin" | "unknown"; listener?: string;
  transport?: "loopback" | "lan" | "tailscale" | "webrtc" | "proxy"; addr?: string; client?: string;
  by?: { kind: "terminal" | "settings" | "daemon" | "invite" } | { kind: "admin"; id: string; label: string; name?: string };
  profile?: string; session?: string; cmd?: string; args?: string[]; url?: string; host?: string; secret?: true;
  upload?: { name: string | null; size: number | null; sha256: string | null; mode?: string }; files?: string[]; ms?: number; detail?: string;
};
export type AuditReply = { entries: AuditEntry[]; more: boolean; file?: string };

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
const tauri = (globalThis as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
/** Running inside the rechrome app, not a browser tab. */
export const inApp = !!tauri;

const STORE = "rech-ui-key";

export function takeKeyFromLocation(): string | null {
  const params = new URLSearchParams(location.hash.slice(1));
  const fromHash = params.get("key");
  if (fromHash) {
    try { sessionStorage.setItem(STORE, fromHash); } catch { /* private mode: keep it in memory */ }
    history.replaceState(null, "", location.pathname + location.search);
    memoryKey = fromHash;
    return fromHash;
  }
  try { return sessionStorage.getItem(STORE) ?? memoryKey; } catch { return memoryKey; }
}
let memoryKey: string | null = null;

export function forgetKey(): void {
  memoryKey = null;
  try { sessionStorage.removeItem(STORE); } catch { /* nothing stored */ }
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Set by vite (ui/vite.config.ts): true in the hosted build (public/admin/).
declare const __HOSTED__: boolean;

let connection: AdminConnection | null = null;
/** The hosted page's current machine; api() calls go to it. */
export function setConnection(next: AdminConnection | null): void { connection = next; }

/** A failure to reach the machine at all (as opposed to an answer saying no). */
export const unreachable = (e: unknown) => e instanceof ApiError && e.status === 0;

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  if (connection) {
    let reply;
    try { reply = await connection.request(method, path, body ?? (method === "POST" ? {} : undefined)); }
    catch (e) { throw new ApiError(0, e instanceof Error ? e.message : String(e)); }
    if (reply.status < 200 || reply.status >= 300) throw new ApiError(reply.status, reply.data?.error ?? `The machine answered ${reply.status}.`);
    return reply.data as T;
  }
  if (tauri) {
    try { return await tauri.invoke("api", { method, path, body: body ?? null }) as T; }
    catch (e) {
      const err = e as { status?: number; error?: string };
      throw new ApiError(err?.status ?? 0, err?.error ?? String(e));
    }
  }
  // The hosted page only ever talks to a machine through its admin connection.
  if (__HOSTED__) throw new ApiError(0, "No machine selected");
  const key = takeKeyFromLocation();
  if (!key) throw new ApiError(401, "No key");
  // The page lives at <listener prefix>ui/; the API sits beside it at <listener prefix>api/.
  const at = location.pathname.lastIndexOf("/ui/");
  const root = at >= 0 ? location.pathname.slice(0, at + 1) : "/";
  const res = await fetch(`${root}api/${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : method === "POST" ? "{}" : undefined,
  });
  const data = await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }));
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `${res.status} ${res.statusText}`);
  return data as T;
}

export const fmtDay = (ms?: number | null) => ms ? new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" }) : "never";
export const fmtDate = (ms?: number | null) => ms ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "never";
export const fmtAgo = (ms?: number | null) => {
  if (!ms) return "never";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
