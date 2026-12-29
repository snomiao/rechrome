// The share page's logic that doesn't touch the DOM (share-page-ui.ts renders it): what a link
// is, what this browser calls itself, the device credentials it keeps, and how a command's
// output reads. No Node imports: it is bundled into public/share/app.js.
import { parseToken } from "./token.ts";
import { parseRefs, type Ref } from "./ui/src/refs.ts";
import type { PingInfo } from "./invite-page.ts";

export { parseRefs, type Ref };

// ---- the link -----------------------------------------------------------------------------------

export type Link =
  | { kind: "none" }
  | { kind: "damaged"; reason: "format" | "checksum" }
  | { kind: "device"; token: string }
  | { kind: "invite"; token: string; reusable: boolean; labeled: boolean };

/** The #fragment of a share link: #rech1_invite_…, #rech1_reusable_…, or an older unlabeled #rech1_…. */
export function parseLink(hash: string): Link {
  const raw = hash.replace(/^#/, "").split("&")[0]!.trim();
  if (!raw) return { kind: "none" };
  if (!raw.startsWith("rech1_")) return { kind: "damaged", reason: "format" };
  const parsed = parseToken(raw);
  if (!parsed.ok) return { kind: "damaged", reason: parsed.reason };
  if (parsed.kind === "device") return { kind: "device", token: raw };
  if (parsed.kind === "admin") return { kind: "damaged", reason: "format" };
  return { kind: "invite", token: raw, reusable: parsed.kind === "reusable", labeled: !!parsed.kind };
}

/** A link pasted into the page's own field: the full URL, or just its #fragment. */
export function linkFromText(text: string): string | null {
  const t = text.trim();
  const i = t.indexOf("#rech1_");
  if (i >= 0) return t.slice(i);
  return t.startsWith("rech1_") ? `#${t}` : null;
}

// ---- this browser -------------------------------------------------------------------------------

type UAData = { brands?: { brand: string }[]; platform?: string } | undefined;

/** What the host sees this browser as: "web: Chrome on macOS". Up to 40 characters, the host's limit. */
export function deviceName(ua: string, data?: UAData): string {
  const brands = (data?.brands ?? []).map(b => b.brand).filter(b => !/not.?a.?brand|chromium/i.test(b));
  const browser = brands[0]?.replace(/^Google /, "")
    ?? (/Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser");
  const platform = data?.platform || (/Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "");
  return cleanName(`web: ${browser}${platform ? ` on ${platform}` : ""}`);
}

/** The characters a host keeps in a device name (shares.ts redeemInvite), so what's typed is what it shows. */
export const cleanName = (name: string) => name.replace(/[^\w .:@-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);

// ---- saved device credentials ------------------------------------------------------------------
// A redeemed device's credential lives in this tab's sessionStorage (gone with the tab), or, after
// "Remember this browser", in localStorage. Never in the address bar.

export type Saved = {
  token: string; signal: string; share: string;
  device: { id: string; name: string };
  profiles: string[]; host?: string; expiresAt?: number;
  /** The room of the invite it came from: opening that link again resumes this device. */
  inviteRoom?: string;
  savedAt: number;
};
export const STORE_KEY = "rech-share-devices";
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const valid = (s: any): s is Saved => {
  if (!s || typeof s.token !== "string" || typeof s.signal !== "string" || typeof s.share !== "string") return false;
  const parsed = parseToken(s.token);
  return parsed.ok && (parsed.kind === "device" || !parsed.kind) && typeof s.device?.id === "string" && Array.isArray(s.profiles);
};

export function loadSaved(store: Store | null): Saved[] {
  try {
    const list = JSON.parse(store?.getItem(STORE_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter(valid) : [];
  } catch { return []; }
}

function write(store: Store | null, list: Saved[]): boolean {
  try {
    if (list.length) store?.setItem(STORE_KEY, JSON.stringify(list)); else store?.removeItem(STORE_KEY);
    return !!store;
  } catch { return false; }
}

/** Keep `saved` in `store` (replacing the same device), and out of every other store. */
export function keep(saved: Saved, store: Store | null, others: (Store | null)[]): boolean {
  for (const o of others) if (o !== store) write(o, loadSaved(o).filter(s => s.device.id !== saved.device.id));
  return write(store, [saved, ...loadSaved(store).filter(s => s.device.id !== saved.device.id)]);
}

export function forget(deviceId: string, stores: (Store | null)[]): void {
  for (const s of stores) write(s, loadSaved(s).filter(x => x.device.id !== deviceId));
}

/** Expired saved shares are of no use: drop them. */
export function pruneExpired(stores: (Store | null)[], now = Date.now()): void {
  for (const s of stores) {
    const list = loadSaved(s);
    const live = list.filter(x => !x.expiresAt || x.expiresAt > now);
    if (live.length !== list.length) write(s, live);
  }
}

// ---- what the link gives ------------------------------------------------------------------------

export const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

export function profileLabel(info: Pick<PingInfo, "profileInfo" | "profiles">, key?: string): string {
  const all = info.profileInfo ?? (Array.isArray(info.profiles) ? info.profiles.map(k => ({ key: k, name: "", registered: true })) : []);
  const shown = key ? all.filter(p => p.key === key) : all;
  if (!shown.length) return key ?? "a Chrome profile";
  return shown.map(p => p.name && p.name !== p.key ? `${p.name} (${p.key})` : p.key).join(", ");
}

/** The plain-words opening line: what this link controls, where. */
export function explainLink(info: PingInfo): string {
  const n = info.profileInfo?.length ?? (Array.isArray(info.profiles) ? info.profiles.length : 0);
  const where = info.host ? ` on the computer "${info.host}"` : " on its owner's computer";
  return `This link controls the Chrome ${n > 1 ? "profiles" : "profile"} ${profileLabel(info)}${where}, shared as "${info.share ?? "?"}". `
    + "Whoever connects with it can open pages, click, type and read what's on screen in that profile, which may be signed in to its owner's accounts. "
    + "The owner sees the tabs it opens in their Chrome and can disconnect it at any time.";
}

// ---- commands -----------------------------------------------------------------------------------

/** One command line, split like a shell: words, "double" or 'single' quoted, \ escapes. */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  let cur = "", quote: string | null = null, any = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === '"' || c === "'") { quote = c; any = true; }
    else if (c === "\\" && i + 1 < line.length) { cur += line[++i]; any = true; }
    else if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ""; any = false; }
    else cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

/** The commands this page offers (all within what a share allows, listeners.ts SCOPED_COMMANDS). */
export const PAGE_COMMANDS = ["open", "goto", "go-back", "go-forward", "reload", "tab-list", "tab-new", "tab-select", "tab-close", "snapshot", "screenshot", "click", "dblclick", "hover", "fill", "type", "press", "select", "check", "uncheck", "dialog-accept", "dialog-dismiss", "console", "close"];

/** What the page checks before a command goes out; the host checks again, and decides. */
export function checkCommand(args: string[]): string | null {
  const [cmd, ...rest] = args;
  if (!cmd) return "Type a command, e.g. open https://example.com";
  if (rest.some(a => a.startsWith("-s="))) return "Sessions are chosen by the page, not by -s=.";
  if (!PAGE_COMMANDS.includes(cmd)) return `"${cmd}" isn't available here. Commands: ${PAGE_COMMANDS.join(", ")}`;
  if (["open", "goto", "tab-new"].includes(cmd) && rest[0] && !/^https?:\/\//i.test(rest[0]) && rest[0] !== "about:blank") return "Only http(s) addresses (or about:blank) can be opened.";
  return null;
}

/** "example.com" → "https://example.com"; what a person types in an address bar. */
export function normalizeAddress(text: string): string {
  const t = text.trim();
  if (!t || t === "about:blank" || /^https?:\/\//i.test(t)) return t;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[^:/]+:\d+(\/|$)/.test(t)) return t; // another scheme: the host refuses it, with its reason
  return `https://${t}`;
}

/** The roles whose elements get buttons, and which buttons. */
const FILLABLE = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const CHECKABLE = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"]);
const SELECTABLE = new Set(["combobox", "listbox"]);
export const INTERACTIVE = new Set(["link", "button", "textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "slider", "spinbutton", "treeitem"]);
export function actionsFor(role: string): ("click" | "fill" | "check" | "uncheck" | "select")[] {
  const out: ("click" | "fill" | "check" | "uncheck" | "select")[] = ["click"];
  if (FILLABLE.has(role)) out.push("fill");
  if (CHECKABLE.has(role)) out.push("check", "uncheck");
  if (SELECTABLE.has(role)) out.push("select");
  return out;
}

// ---- what a command printed ---------------------------------------------------------------------

export type Tab = { index: number; current: boolean; title: string; url: string };
export type Output = { url?: string; title?: string; tabs?: Tab[]; snapshot?: string; snapshotFile?: string; screenshotFile?: string; error?: string };

/** The ### sections of playwright-cli's output. */
function sections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = text.split(/^### /m);
  for (const part of parts.slice(1)) {
    const nl = part.indexOf("\n");
    const name = (nl < 0 ? part : part.slice(0, nl)).trim();
    out.set(name, nl < 0 ? "" : part.slice(nl + 1));
  }
  return out;
}

// The title as printed, brackets and all: everything up to the last "](".
const TAB = /^- (\d+): (\(current\) )?\[(.*)\]\((.*?)\)(?: \[crashed\])?(?: \[isolatedContext: .*\])?\s*$/;
export function parseTabs(block: string): Tab[] {
  const tabs: Tab[] = [];
  for (const line of block.split("\n")) {
    const m = TAB.exec(line.trim());
    if (m) tabs.push({ index: Number(m[1]), current: !!m[2], title: m[3]!, url: m[4]! });
  }
  return tabs;
}

export function parseOutput(stdout: string): Output {
  const s = sections(stdout);
  const out: Output = {};
  const page = s.get("Page");
  if (page !== undefined) {
    out.url = /^- Page URL: (.*)$/m.exec(page)?.[1]?.trim() ?? "";
    out.title = /^- Page Title: (.*)$/m.exec(page)?.[1]?.trim() ?? "";
  }
  const tabsBlock = s.get("Open tabs") ?? (s.has("Result") && TAB.test((s.get("Result") ?? "").trim().split("\n")[0] ?? "") ? s.get("Result") : undefined);
  if (tabsBlock !== undefined) out.tabs = parseTabs(tabsBlock);
  const snap = [...s].find(([name]) => /^Snapshot( r\d+)?$/.test(name))?.[1]; // the number since Playwright 1.67
  if (snap !== undefined) {
    const inline = /```ya?ml\n([\s\S]*?)```/.exec(snap);
    if (inline) out.snapshot = inline[1]!.replace(/\n$/, "");
    else out.snapshotFile = /\]\(([^)]+\.ya?ml)\)/.exec(snap)?.[1];
  }
  const shot = /\]\(([^)]+\.(?:png|jpe?g))\)/i.exec(s.get("Result") ?? "");
  if (shot) out.screenshotFile = shot[1];
  const error = s.get("Error");
  if (error !== undefined) out.error = error.trim().replace(/^Error: /, "");
  return out;
}

/** The output to show as the result: without the generated code and the snapshot (shown on its
 *  own), and without the error when the result's first line already says it. */
export function resultText(stdout: string, stderr: string, dropError = false): string {
  const drop = dropError ? /^### (Ran Playwright code|Snapshot|Error)\b/ : /^### (Ran Playwright code|Snapshot)\b/;
  const kept = stdout.split(/^(?=### )/m).filter(part => !drop.test(part)).join("");
  return `${kept.trim()}\n${stderr.trim()}`.trim();
}

/** "in 59 min", "in 5 h", "in 30 days"; "now" once it's past. */
export function fromNow(ms: number, now = Date.now()): string {
  const min = Math.round((ms - now) / 60_000);
  if (min <= 0) return "now";
  if (min < 120) return `in ${min} min`;
  const hours = Math.round(min / 60);
  return hours < 48 ? `in ${hours} h` : `in ${Math.round(hours / 24)} days`;
}

/** The file a /run answer names that ends like `suffix`, as the host listed it. */
export function pickFile(files: unknown, named: string | undefined, ext: RegExp): string | undefined {
  if (!Array.isArray(files)) return undefined;
  const list = files.filter((f): f is string => typeof f === "string" && ext.test(f));
  const base = named?.split("/").pop();
  return (base && list.find(f => f.endsWith(`/${base}`) || f === base)) || list[list.length - 1];
}

/** The /files/ path of a file a /run named (each segment escaped). */
export const filePath = (name: string) => `/files/${name.split("/").map(encodeURIComponent).join("/")}`;
