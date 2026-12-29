// The audit trail: what every client did with this computer's Chrome, and what happened to each
// share and admin link, for the owner to review afterwards (the Audit tab of the settings page,
// served by manage-api.ts GET /api/audit to the settings window and to admin keys only).
//
// - One JSON object per line in ~/.rechrome/audit.jsonl, next to logs/: append-only, mode 0600,
//   on the host only. At AUDIT_MAX_BYTES it rotates to audit.1.jsonl … audit.<AUDIT_KEEP>.jsonl
//   (the oldest is dropped), and entries older than AUDIT_MAX_AGE_MS are never served.
// - Never a secret: no tokens or keys (an entry names a share, device, listener or admin link by
//   its id and label), no typed text (`fill`/`type` and friends record the length), no values of
//   the secret-handling commands (read-secret, read-cookie, …: an event with names only), URL
//   query values and fragments masked, and every string goes through the secret scanner
//   (redact.ts) and the daemon's own masker (values filled or read this session) on the way in.
// - Lifecycle events (share created/rotated/revoked/…, device redeemed/approved/removed, admin
//   links) are diffs of shares.json and admin.json made by updateShares/updateAdmin, so the CLI,
//   the settings page and the daemon all record them the same way.
import { appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { randomBytes } from "crypto";
import { redact } from "./redact.ts";
import { TOKEN_PATTERN } from "./token.ts";

export const AUDIT_FILE = join(homedir(), ".rechrome", "audit.jsonl");
export const AUDIT_MAX_BYTES = Number(process.env.RECH_AUDIT_MAX_BYTES) || 8 * 1024 * 1024;
/** Rotated files kept besides the live one: up to (1 + AUDIT_KEEP) × AUDIT_MAX_BYTES on disk. */
export const AUDIT_KEEP = 3;
export const AUDIT_MAX_AGE_MS = 90 * 86_400_000;
const MAX_LINE = 8 * 1024;

export type Transport = "loopback" | "lan" | "tailscale" | "webrtc" | "proxy";
/** Who changed a share or an admin link. */
export type Actor =
  | { kind: "terminal" }                                          // rech … on this machine
  | { kind: "settings" }                                          // the settings window on this machine
  | { kind: "admin"; id: string; label: string; name?: string }   // an admin key of the hosted page
  | { kind: "invite" }                                            // whoever held the invite (redeem)
  | { kind: "daemon" };                                           // rechrome itself (expiry)

export type AuditEntry = {
  id: string;
  t: number;
  /** command: a request to drive a browser; share / admin: a lifecycle event or an admin-key action. */
  kind: "command" | "share" | "admin";
  event?: string;
  result?: "ok" | "error" | "refused";
  /** Why it was refused or failed (first line, secrets masked). */
  reason?: string;
  // ---- who ----
  share?: { id: string; label: string };
  device?: { id: string; name: string };
  admin?: { id: string; label: string; name?: string };
  /** device / invite: a share credential; listener: a listener's own key (legacy link or local); admin: an admin key. */
  auth?: "device" | "invite" | "listener" | "admin" | "unknown";
  /** The listener (socket or WebRTC listener) the request came in on. */
  listener?: string;
  transport?: Transport;
  addr?: string;
  /** The client's own label for itself (its worktree), as it sent it. */
  client?: string;
  by?: Actor;
  // ---- what ----
  profile?: string;
  session?: string;
  /** The other computer of the owner's where it ran (computers.ts). */
  computer?: string;
  cmd?: string;
  args?: string[];
  /** The page it acted on, when known (query values masked). */
  url?: string;
  /** The host a secret-handling command acted on. */
  host?: string;
  /** A secret-handling command: recorded as an event, never with its value. */
  secret?: true;
  upload?: { name: string | null; contentType?: string; size: number | null; sha256: string | null; mode?: string };
  files?: string[];
  ms?: number;
  detail?: string;
};
export type NewAuditEntry = Omit<AuditEntry, "id" | "t"> & { t?: number };

// ---- arguments ---------------------------------------------------------------------------------

/** Commands whose positional at this index (and after it) is text typed into a page or the browser's storage. */
const TYPED_AT: Record<string, number> = {
  fill: 2, type: 1, "cookie-set": 2, "localstorage-set": 2, "sessionstorage-set": 2, "dialog-accept": 1, "keyboard-type": 1, "insert-text": 1, find: 1,
};
/** Options whose values are kept (names, hosts, numbers, file names); every other option's value is masked. */
const SAFE_OPTIONS = new Set([
  "filename", "domain", "allow-domain", "goto", "seconds", "max-seconds", "fps", "quality", "format", "status", "path",
  "full-page", "submit", "totp", "raw", "depth", "into", "drop", "paste", "browser", "duration", "hide", "clear", "button",
  "modifiers", "count", "delay", "timeout", "wait", "persistent", "extension", "json", "host",
]);
/** Commands that handle secrets: recorded as events (names only), never with a value. */
export const SECRET_COMMANDS = new Set(["fill-secret", "read-secret", "read-cookie", "read-storage", "read-headers", "upload"]);
const CODE_COMMANDS = new Set(["eval", "run-code"]);

/** Command words that are shown. Anything else in their place may be what somebody typed. */
export const KNOWN_COMMANDS: ReadonlySet<string> = new Set(`
  open attach close detach goto type click dblclick fill drag drop hover select upload check uncheck snapshot eval console dialog-accept
  dialog-dismiss resize run-code delete-data go-back go-forward reload press keydown keyup mousemove mousedown mouseup mousewheel screenshot pdf
  tab-list tab-new tab-close tab-select focus state-load state-save cookie-list cookie-get cookie-set cookie-delete cookie-clear localstorage-list
  localstorage-get localstorage-set localstorage-delete localstorage-clear sessionstorage-list sessionstorage-get sessionstorage-set
  sessionstorage-delete sessionstorage-clear requests request request-headers request-body response-headers response-body route route-list
  unroute network-state-set config-print install install-browser tracing-start tracing-stop video-start video-stop video-chapter show pause-at
  resume step-over generate-locator find set-color-scheme set-reduced-motion set-forced-colors set-contrast set-media clear-color-scheme
  clear-reduced-motion clear-forced-colors clear-contrast clear-media recording-start recording-stop video-show-actions video-hide-actions
  webmcp-list webmcp-call highlight list close-all kill-all tray keyboard-type insert-text tabs
  ${[...SECRET_COMMANDS].join(" ")} paste record audio network status session help version`.split(/\s+/).filter(Boolean));

const typed = (value: string) => `[typed: ${[...value].length} chars]`;

/** A URL with its userinfo, parameter values (`;id=` in the path too) and fragment masked: what an audit line may say about it. */
export function maskUrl(url: string): string {
  let u = String(url);
  u = u.replace(/((?<![a-z0-9+.-])[a-z0-9+.-]*:\/\/)[^/?#]*@/gi, "$1…@"); // view-source: and proxies hold a second address
  const hash = u.indexOf("#");
  const frag = hash >= 0 && hash < u.length - 1 ? "#…" : "";
  if (hash >= 0) u = u.slice(0, hash);
  const q = u.indexOf("?");
  const path = (q < 0 ? u : u.slice(0, q)).replace(/(;[^=;/]+=)[^;/]+/g, "$1…");
  if (q < 0) return path + frag;
  const query = u.slice(q + 1).split("&").map(p => /^[^=]{12,}={1,2}$/.test(p) ? "…" /* base64 */ : p.includes("=") ? `${p.slice(0, p.indexOf("="))}=${p.indexOf("=") < p.length - 1 ? "…" : ""}` : p ? "…" : p).join("&");
  return `${path}?${query}${frag}`;
}

// Both patterns start only where a run of letters begins: from each letter of a long one, they took seconds.
/** Free text (a page's title, an error) with every address in it masked, also one without its scheme. */
export const maskAddresses = (text: string): string => String(text)
  .replace(/(?<![a-z0-9+.-])[a-z0-9+.-]*:\/\/[^\s"<>]+/gi, url => maskUrl(url))
  .replace(/[^\s"<>]+/g, word => /^[^?#;&=./]+&/.test(word) ? word // "S&P500=", "i&1==0": no address
    : word.replace(/([?&#;][^=&?#;]{1,64}=)[^&#]+/g, "$1…"));

const looksLikeUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\/\S/i.test(s);
const clip = (s: string, n: number) => [...s].length > n ? [...s].slice(0, n).join("") + "…" : s;

/**
 * A command's arguments as the audit trail (and the daemon's log) may show them: the command,
 * refs, keys and URLs kept; text typed with fill/type/… replaced by its length; values of options
 * not known to be harmless replaced by their length; URLs masked; code clipped. Without a command
 * this knows, every word may be typed text (`--unknown type <text>`), and is treated so. `typedValues` are
 * the raw texts taken out, so a caller can mask them in other output too.
 */
export function auditArgs(args: readonly string[]): { args: string[]; typedValues: string[] } {
  const cmd = args[0]?.startsWith("-") ? "" : args[0] ?? ""; // "": only options
  if (cmd === "paste") return {args:["paste"], typedValues:args.slice(1) as string[]};
  const known = KNOWN_COMMANDS.has(cmd);
  const typedAt = known ? TYPED_AT[cmd] : 1;
  let literal = false;
  const typedValues: string[] = [];
  const out: string[] = !cmd ? [] : known ? [cmd] : looksLikeUrl(cmd) ? [maskUrl(cmd)] : [typed(cmd)];
  if (cmd && !known && !looksLikeUrl(cmd)) typedValues.push(cmd);
  let positional = 0;
  for (const raw of args.slice(cmd ? 1 : 0)) {
    const a = String(raw);
    if (a === "--" && !literal) { literal = true; out.push(a); continue; }
    const opt = !literal && /^--?([A-Za-z][\w-]*)(=([\s\S]*))?$/.exec(a);
    if (opt) {
      const [, name, eq, value] = opt;
      if (!eq) out.push(a);
      else if (SAFE_OPTIONS.has(name!.toLowerCase())) out.push(`--${name}=${looksLikeUrl(value!) ? maskUrl(value!) : clip(value!, 200)}`);
      else { typedValues.push(value!); out.push(`--${name}=${typed(value!)}`); }
      continue;
    }
    positional++;
    if (!known && (KNOWN_COMMANDS.has(a) || looksLikeUrl(a))) { out.push(looksLikeUrl(a) ? maskUrl(a) : a); continue; }
    if (typedAt !== undefined && positional >= typedAt) { typedValues.push(a); out.push(typed(a)); continue; }
    if (looksLikeUrl(a)) out.push(maskUrl(a));
    else out.push(clip(a, CODE_COMMANDS.has(cmd) ? 500 : 200));
  }
  return { args: out, typedValues };
}

/** The page URL the CLI reported for this command (its own `### Page` section), masked. */
export function pageUrlOf(output: string): string | undefined {
  const m = /^### Page\n(?:- .*\n)*?- Page URL: (\S+)/m.exec(output);
  return m ? maskUrl(m[1]!) : undefined;
}

/** The first line that says why a command failed or was refused (not a `### Error` heading). */
export function whyOf(text: string): string | undefined {
  for (const line of text.split("\n")) {
    const l = line.trim().replace(/^\[rech\]\s*/, "").replace(/^Error:\s*/, "");
    if (l && !l.startsWith("###")) return clip(l, 300);
  }
  return undefined;
}

// ---- where a request came from -----------------------------------------------------------------

const TAILNET_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const plainAddr = (addr: string) => addr.replace(/^::ffff:/i, "");

/**
 * How a request reached this machine: a WebRTC room, Tailscale (a tailnet address, or a loopback
 * listener behind `tailscale serve`), another proxy in front of a loopback listener, the LAN, or
 * this machine itself.
 */
export function transportOf(listenerHost: string, addr: string | undefined, headers?: { get(name: string): string | null }): Transport {
  if (listenerHost === "webrtc") return "webrtc";
  const a = plainAddr(addr ?? "");
  if (TAILNET_V4.test(a) || /^fd7a:115c:a1e0:/i.test(a)) return "tailscale";
  const loop = a === "::1" || /^127\./.test(a) || (!a && (listenerHost === "::1" || /^127\./.test(listenerHost)));
  if (loop) {
    if (headers?.get("tailscale-user-login") || headers?.get("tailscale-user-name")) return "tailscale";
    if (headers?.get("x-forwarded-for") || headers?.get("forwarded")) return "proxy";
    return "loopback";
  }
  return "lan";
}

// ---- writing -----------------------------------------------------------------------------------

const rotated = (path: string, i: number) => path.replace(/(\.jsonl)?$/, `.${i}.jsonl`);
const secured = new Set<string>();

// rechrome's own secrets: rech1_ tokens and the HTTP bearers derived from them (secret.ts bearerOf).
const BEARER = /\brb_[1-9A-HJ-NP-Za-km-z]{33}\b/g;
const ownSecrets = (s: string) => s.replace(TOKEN_PATTERN, "[redacted:rech-token]").replace(BEARER, "[redacted:rech-bearer]");

/** Every string in `value` through `mask`, rechrome's token patterns and the secret scanner. */
export function scrub<T>(value: T, mask: (s: string) => string = s => s): T {
  if (typeof value === "string") return redact(ownSecrets(mask(value))).text as T;
  if (Array.isArray(value)) return value.map(v => scrub(v, mask)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, mask)])) as T;
  return value;
}

function rotateIfNeeded(path: string, now: number): void {
  let size = 0;
  try { size = statSync(path).size; } catch { return; }
  if (size < AUDIT_MAX_BYTES) return;
  for (let i = AUDIT_KEEP; i >= 1; i--) {
    try { renameSync(i === 1 ? path : rotated(path, i - 1), rotated(path, i)); } catch { /* not there yet */ }
  }
  // Past the age cap: nothing in it would be served any more.
  for (let i = 1; i <= AUDIT_KEEP; i++) {
    try { if (now - statSync(rotated(path, i)).mtimeMs > AUDIT_MAX_AGE_MS) unlinkSync(rotated(path, i)); } catch { /* gone */ }
  }
  secured.delete(path);
}

/**
 * Append one entry (secrets scrubbed, see the top of this file). Never throws: a command is not
 * failed because its audit line could not be written; `onError` hears about it instead.
 */
export function appendAudit(entry: NewAuditEntry, opts: { path?: string; mask?: (s: string) => string; onError?: (error: unknown) => void } = {}): AuditEntry | undefined {
  const path = opts.path ?? AUDIT_FILE;
  try {
    const { t, ...rest } = entry;
    let full: AuditEntry = scrub({ id: randomBytes(6).toString("hex"), t: t ?? Date.now(), ...rest } as AuditEntry, opts.mask ?? (s => s));
    let line = JSON.stringify(full);
    if (line.length > MAX_LINE) {
      full = { ...full, args: full.args?.map(a => clip(a, 60)), detail: full.detail && clip(full.detail, 200), reason: full.reason && clip(full.reason, 300) };
      line = JSON.stringify(full);
      if (line.length > MAX_LINE) { full = { ...full, args: full.args?.slice(0, 8), files: full.files?.slice(0, 8) }; line = JSON.stringify(full); }
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rotateIfNeeded(path, full.t);
    appendFileSync(path, line + "\n", { mode: 0o600 });
    if (!secured.has(path)) { chmodSync(path, 0o600); secured.add(path); }
    return full;
  } catch (error) {
    opts.onError?.(error);
    return undefined;
  }
}

// ---- reading -----------------------------------------------------------------------------------

/** The lines of a file, last first, read in chunks from the end (stops as soon as the caller does). */
export function* linesBackward(path: string, chunk = 64 * 1024): Generator<string> {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return; }
  try {
    let pos = fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    while (pos > 0) {
      const n = Math.min(chunk, pos);
      pos -= n;
      const buf = Buffer.alloc(n);
      readSync(fd, buf, 0, n, pos);
      const data = carry.length ? Buffer.concat([buf, carry]) : buf;
      let end = data.length;
      for (let i = data.length - 1; i >= 0; i--) {
        if (data[i] !== 0x0a) continue;
        if (end > i + 1) yield data.subarray(i + 1, end).toString("utf8");
        end = i;
      }
      carry = Buffer.from(data.subarray(0, end));
    }
    if (carry.length) yield carry.toString("utf8");
  } finally { closeSync(fd); }
}

export type AuditQuery = {
  share?: string; device?: string; profile?: string; kind?: string; result?: string;
  /** Entries at or after this time (ms). */
  since?: number;
  /** Entries before this time (ms): the next page of older ones. */
  before?: number;
  limit?: number;
};

export function parseAuditQuery(params: URLSearchParams): AuditQuery {
  const num = (k: string) => { const v = params.get(k); if (v === null || v === "") return undefined; const n = Number(v); if (!Number.isFinite(n)) throw new Error(`${k} must be a number (ms since 1970)`); return n; };
  const text = (k: string) => { const v = params.get(k)?.trim(); return v ? v.slice(0, 200) : undefined; };
  return { share: text("share"), device: text("device"), profile: text("profile"), kind: text("kind"), result: text("result"), since: num("since"), before: num("before"), limit: num("limit") };
}

function matches(e: AuditEntry, q: AuditQuery): boolean {
  if (q.share && e.share?.id !== q.share && e.share?.label !== q.share) return false;
  if (q.device && e.device?.id !== q.device && e.device?.name !== q.device) return false;
  if (q.profile && e.profile !== q.profile) return false;
  if (q.kind && e.kind !== q.kind) return false;
  if (q.result && e.result !== q.result) return false;
  return true;
}

/** Entries matching `q`, newest first, at most `limit` (default 100, up to 1000); `more` when older ones match too. */
export function readAudit(q: AuditQuery = {}, opts: { path?: string; now?: number } = {}): { entries: AuditEntry[]; more: boolean } {
  const path = opts.path ?? AUDIT_FILE;
  const limit = Math.max(1, Math.min(1000, Math.floor(q.limit ?? 100)));
  const floor = Math.max(q.since ?? 0, (opts.now ?? Date.now()) - AUDIT_MAX_AGE_MS);
  // Cheap prefilter on the raw line before parsing it: a filter's value must appear in it.
  const needles = [q.share, q.device, q.profile].filter((v): v is string => !!v).map(v => JSON.stringify(v).slice(1, -1));
  const out: AuditEntry[] = [];
  for (const file of [path, ...Array.from({ length: AUDIT_KEEP }, (_, i) => rotated(path, i + 1))]) {
    for (const line of linesBackward(file)) {
      if (needles.some(n => !line.includes(n))) continue;
      let e: AuditEntry;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e.t !== "number") continue;
      // Lines are in write order; several writers (the daemon, the CLI) may be a moment apart.
      if (e.t < floor - 60_000) return { entries: out, more: false };
      if (e.t < floor || (q.before !== undefined && e.t >= q.before) || !matches(e, q)) continue;
      if (out.length === limit) return { entries: out, more: true };
      out.push(e);
    }
  }
  return { entries: out, more: false };
}

/** The time of the newest entry, if any. */
export function lastAuditTime(path = AUDIT_FILE): number | undefined {
  for (const line of linesBackward(path)) {
    try { const t = JSON.parse(line).t; if (typeof t === "number") return t; } catch { /* a torn line */ }
  }
  return undefined;
}

// ---- lifecycle diffs ---------------------------------------------------------------------------

type ShareLike = {
  computer?: true; runCode?: true;
  id: string; label: string; invite: string; profiles: string[]; via: string[]; expiresAt?: number; revokedAt?: number;
  devices: { id: string; name: string; approved: boolean }[];
};

const day = (ms?: number) => ms ? new Date(ms).toISOString().slice(0, 10) : "never";

/** What changed between two versions of shares.json, as audit events (never a token). */
export function shareEvents(before: { shares: ShareLike[] }, after: { shares: ShareLike[] }): NewAuditEntry[] {
  const out: NewAuditEntry[] = [];
  const ev = (s: ShareLike, event: string, extra: Partial<NewAuditEntry> = {}): NewAuditEntry => ({ kind: "share", event, share: { id: s.id, label: s.label }, ...extra });
  for (const s of after.shares) {
    const b = before.shares.find(x => x.id === s.id);
    if (!b) { out.push(ev(s, "created", { detail: `${s.computer ? `for another computer${s.runCode ? ", also with run-code" : ""}; ` : ""}profiles ${s.profiles.join(", ")}; via ${s.via.join(", ")}; expires ${day(s.expiresAt)}` })); continue; }
    if (b.invite !== s.invite) out.push(ev(s, "rotated", { detail: "a new invite link; the old one stopped working" }));
    if (!b.revokedAt && s.revokedAt) out.push(ev(s, "revoked"));
    else if (b.expiresAt !== s.expiresAt && !s.revokedAt) out.push(ev(s, "renewed", { detail: `expires ${day(s.expiresAt)}` }));
    if (b.profiles.join("\n") !== s.profiles.join("\n")) out.push(ev(s, "profiles", { detail: `profiles ${s.profiles.join(", ")}` }));
    for (const d of s.devices) {
      const old = b.devices.find(x => x.id === d.id);
      if (!old) out.push(ev(s, "redeemed", { device: { id: d.id, name: d.name }, detail: d.approved ? "device added" : "device added, waiting for approval" }));
      else if (!old.approved && d.approved) out.push(ev(s, "approved", { device: { id: d.id, name: d.name } }));
    }
    for (const d of b.devices) if (!s.devices.some(x => x.id === d.id)) out.push(ev(s, "device-removed", { device: { id: d.id, name: d.name } }));
  }
  for (const b of before.shares) if (!after.shares.some(x => x.id === b.id)) out.push(ev(b, "deleted"));
  return out;
}

type GrantLike = { id: string; label: string; revokedAt?: number; expiresAt?: number; browser?: { name: string } };
type TransportLike = { name: string; kind: string };

/** What changed between two versions of admin.json, as audit events (never a token). */
export function adminEvents(before: { grants: GrantLike[]; transports: TransportLike[] }, after: { grants: GrantLike[]; transports: TransportLike[] }): NewAuditEntry[] {
  const out: NewAuditEntry[] = [];
  const ev = (g: GrantLike, event: string, extra: Partial<NewAuditEntry> = {}): NewAuditEntry => ({ kind: "admin", event, admin: { id: g.id, label: g.label, ...(g.browser ? { name: g.browser.name } : {}) }, ...extra });
  for (const g of after.grants) {
    const b = before.grants.find(x => x.id === g.id);
    if (!b) { out.push(ev(g, "link-created", { detail: `expires ${day(g.expiresAt)}` })); continue; }
    if (!b.browser && g.browser) out.push(ev(g, "link-opened", { detail: `opened by ${g.browser.name}` }));
    if (!b.revokedAt && g.revokedAt) out.push(ev(g, "link-revoked"));
  }
  for (const b of before.grants) if (!after.grants.some(x => x.id === b.id)) out.push(ev(b, "link-deleted"));
  for (const t of after.transports) if (!before.transports.some(x => x.name === t.name)) out.push({ kind: "admin", event: "transport-added", detail: `${t.name} (${t.kind})` });
  for (const t of before.transports) if (!after.transports.some(x => x.name === t.name)) out.push({ kind: "admin", event: "transport-removed", detail: `${t.name} (${t.kind})` });
  return out;
}

/** How updateShares/updateAdmin record their changes: who made them, plus fields for every event. */
export type AuditMeta = { by: Actor; extra?: Partial<NewAuditEntry>; path?: string };

/** Record the events of a config change, next to the config file (…/.rechrome/audit.jsonl). */
export function recordChanges(events: NewAuditEntry[], configPath: string, meta: AuditMeta | undefined): void {
  const by = meta?.by ?? { kind: "terminal" };
  const path = meta?.path ?? join(dirname(configPath), "audit.jsonl");
  for (const e of events) appendAudit({ ...e, ...meta?.extra, by }, { path });
}
