// Talks to the daemon's management API (manage-api.ts).
// In the rechrome app (ui/src-tauri) every call goes through the app's `api` command: Rust adds
// the management key, so this page never holds it. In a browser (development only, against a
// throwaway daemon: scripts/ui-dev-daemon.ts) the key arrives once in the #fragment, is kept in
// this tab's sessionStorage, and is removed from the address bar.

export type Exposure = { level: number; label: string; detail: string };
export type Profile = { key: string; dir: string; name: string; email: string; managed: boolean; registered: boolean };
export type Flags = { uploads: boolean; eval: boolean; readSecrets: boolean; readCookies: boolean; readHeaders: boolean };
export type HttpListener = {
  name: string; host: string; port: number; prefix: string; publicUrl: string | null; address: string; management: boolean;
  profiles: string[]; flags: Flags; exposure: Exposure;
};
export type RtcListener = { name: string; signal: string; builtin: boolean; ice: string[] };
export type Device = { id: string; name: string; approved: boolean; addedAt: number; lastSeen: number | null };
export type Share = {
  id: string; label: string; profiles: string[]; via: string[]; createdAt: number; expiresAt: number | null; maxDevices: number;
  approve: boolean; reusable: boolean; redeemed: number; revokedAt: number | null;
  invite: { state: "open" | "used" | "expired"; maxDevices: number; used: number; expiresAt?: number };
  status: string; active: boolean; devices: Device[]; exposure: Exposure;
};
export type Session = { id: string; name: string; profile?: string; client: string; owner: string; lastUsed: number; live: boolean };
export type Network = { kind: "local" | "lan" | "tailscale" | "other"; address: string; label: string };
export type State = {
  version: string; chromeAccessProblem: string | null; profiles: Profile[]; listeners: HttpListener[]; rtcListeners: RtcListener[];
  shares: Share[]; sessions: Session[]; networks: Network[]; levels: Exposure[];
};
export type Link = { via: string; link: string };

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

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  if (tauri) {
    try { return await tauri.invoke("api", { method, path, body: body ?? null }) as T; }
    catch (e) {
      const err = e as { status?: number; error?: string };
      throw new ApiError(err?.status ?? 0, err?.error ?? String(e));
    }
  }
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
