// The hosted page's saved machines (https://rechrome.pages.dev/admin/): each is a base (where the
// daemon answers: http(s)://…/api/ or webrtc[:<signal>]) and this browser's own admin key for it.
// Kept in this site's localStorage so the page can switch between several machines. A link's
// token is a single-use invite: it is removed from the address bar at once (which keeps only
// #?base=… so a reload stays on that machine) and traded for the key (redeemAdmin) once the person
// confirms.
import { adminLink, parseAdminLink } from "../../admin-client";
import { compareVersions } from "../../peer-version";

/** `version`: the machine's rechrome when this page last reached it (daemons that say). */
export type Machine = { id: string; base: string; token: string; label: string; grant?: string; host?: string; machine?: string; addedAt: number; lastUsed?: number; version?: string };

const KEY = "rech-admin-machines";
const CURRENT = "rech-admin-current";
let memory: Machine[] = []; // when storage is blocked (private mode, strict settings)

const valid = (m: any): m is Machine => m && typeof m.id === "string" && typeof m.base === "string" && typeof m.token === "string" && typeof m.label === "string";

export function loadMachines(): Machine[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return memory;
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter(valid) : [];
  } catch { return memory; }
}

export function saveMachines(list: Machine[]): void {
  memory = list;
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* kept in memory for this tab */ }
}

export function currentMachine(): string | null {
  try { return localStorage.getItem(CURRENT); } catch { return null; }
}
export function rememberCurrent(id: string | null): void {
  try { if (id) localStorage.setItem(CURRENT, id); else localStorage.removeItem(CURRENT); } catch { /* fine */ }
}

/** What the address bar asks for: a machine to focus (base) and/or a link's invite (token). */
export function linkFromLocation(): { base?: string; token?: string } {
  return parseAdminLink(location.hash) ?? {};
}

/** Keep only #?base=… in the address bar (never a token), or nothing. */
export function showBase(base?: string): void {
  const hash = base ? adminLink(base).slice(adminLink(base).indexOf("#")) : "";
  if (location.hash === hash || (!hash && !location.hash)) return;
  history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
}

/** "Chrome on macOS": how the machine lists this browser among its admin links. */
export function browserName(): string {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

/** The newest rechrome among these machines: the page has no release version of its own (the site
 *  serves it), so a machine is marked older than the newest one this browser manages. */
export function newestVersion(machines: Pick<Machine, "version">[]): string | undefined {
  let newest: string | undefined;
  for (const { version } of machines) {
    if (!version || compareVersions(version, version) === null) continue; // not a release
    if (!newest || compareVersions(version, newest)! > 0) newest = version;
  }
  return newest;
}

export const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, "0")).join("");
