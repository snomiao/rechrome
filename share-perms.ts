// What a share's devices may do: a set of named permissions stored on the share (shares.json),
// not inherited from the listener the share rides on. A share made before permissions existed
// has no `permissions` field and keeps its old behaviour (the listener's flags) until the host
// edits it with `rech share perms`.
//
// Never grantable to a share, whatever its permissions: host-process run-code, raw CDP, host
// files, CLI/browser option overrides, session management, the admin API. Those stay on the
// local management listener.

export const PERMS = ["view", "navigate", "input", "upload", "eval", "read-secrets", "read-cookies", "read-headers"] as const;
export type Perm = typeof PERMS[number];

export const PERM_HELP: Record<Perm, string> = {
  view: "snapshot, screenshot, console, tab-list, record",
  navigate: "open, goto, tab-new/select/close, back, forward, reload, resize, close",
  input: "click, type, fill, press, select, check, hover, dialogs, fill-secret",
  upload: "rech upload (files the device sends)",
  eval: "JavaScript in browser pages (rech eval): reads page data, acts as the signed-in accounts",
  "read-secrets": "rech read-secret, read-storage: field values (saved passwords too) and app tokens leave the browser",
  "read-cookies": "rech read-cookie: session cookies (HttpOnly too) leave the browser",
  "read-headers": "rech read-headers, network: response status and headers",
};

/** Grants that let data or a signed-in session leave the browser: warned about when granted. */
export const HIGH_RISK: ReadonlySet<Perm> = new Set<Perm>(["eval", "read-secrets", "read-cookies", "read-headers"]);

export const PRESETS: Readonly<Record<string, readonly Perm[]>> = {
  "read-only": ["view"],
  interact: ["view", "navigate", "input", "upload"],
  full: PERMS,
};
/** What a new share gets with no permission flags: what share devices could always do. */
export const DEFAULT_PRESET = "interact";

const COMMAND_PERM: Record<string, Perm> = {
  snapshot: "view", screenshot: "view", console: "view", "tab-list": "view", record: "view",
  open: "navigate", goto: "navigate", "tab-new": "navigate", "tab-select": "navigate", "tab-close": "navigate",
  "go-back": "navigate", "go-forward": "navigate", reload: "navigate", resize: "navigate", close: "navigate",
  click: "input", dblclick: "input", fill: "input", type: "input", paste: "input", press: "input", hover: "input",
  select: "input", check: "input", uncheck: "input", "fill-secret": "input", "dialog-accept": "input", "dialog-dismiss": "input",
  upload: "upload",
  eval: "eval",
  "read-secret": "read-secrets", "read-storage": "read-secrets",
  "read-cookie": "read-cookies",
  "read-headers": "read-headers", network: "read-headers",
};

/** The permission a scoped command needs; undefined = never available to a share. */
export function permForCommand(command: string | undefined): Perm | undefined {
  return command !== undefined && Object.hasOwn(COMMAND_PERM, command) ? COMMAND_PERM[command] : undefined;
}
export const commandsFor = (perm: Perm): string[] => Object.keys(COMMAND_PERM).filter(c => COMMAND_PERM[c] === perm);

/** Stored on a share. `until`: a grant stops counting at this time (ms), the rest of the share doesn't. */
export type SharePermissions = { allow: Perm[]; origins?: string[]; until?: Partial<Record<Perm, number>> };
/** Stored on a device: narrows or widens its share's grants for that one device. */
export type DevicePermissions = { allow?: Perm[]; deny?: Perm[] };

export function isPerm(value: unknown): value is Perm {
  return typeof value === "string" && (PERMS as readonly string[]).includes(value);
}

/** `--allow eval,read-cookies --allow upload` style values to permission names. */
export function parsePermList(values: readonly string[] | undefined): Perm[] {
  const out: Perm[] = [];
  for (const raw of (values ?? []).flatMap(v => String(v).split(","))) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (!isPerm(name)) throw new Error(`Unknown permission "${raw.trim()}". Permissions: ${PERMS.join(", ")}`);
    out.push(name);
  }
  return [...new Set(out)];
}

export function presetPerms(name: string): Perm[] {
  const preset = PRESETS[name];
  if (!preset) throw new Error(`Unknown permission preset "${name}". Presets: ${Object.keys(PRESETS).join(", ")}`);
  return [...preset];
}

/** A grant from a preset (or a starting set) plus --allow minus --deny, in PERMS order. */
export function resolvePerms(opts: { preset?: string; base?: readonly Perm[]; allow?: readonly string[]; deny?: readonly string[] }): Perm[] {
  const allow = parsePermList(opts.allow), deny = parsePermList(opts.deny);
  const both = allow.filter(p => deny.includes(p));
  if (both.length) throw new Error(`Both --allow and --deny name ${both.join(", ")}`);
  const set = new Set<Perm>(opts.preset !== undefined ? presetPerms(opts.preset) : opts.base ?? presetPerms(DEFAULT_PRESET));
  for (const p of allow) set.add(p);
  for (const p of deny) set.delete(p);
  return PERMS.filter(p => set.has(p));
}

// ---- origins ------------------------------------------------------------------------------

/**
 * An origin pattern: `example.com` (that host), `*.example.com` (its subdomains, not the apex),
 * optionally with a scheme (`https://example.com`) to require it. Ports are not part of a match.
 */
export function normalizeOrigin(raw: string): string {
  const text = raw.trim().toLowerCase();
  const m = /^(?:(https?):\/\/)?(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::\d+)?\/?$/.exec(text);
  if (!m || !text) throw new Error(`An origin is a host like example.com, *.example.com or https://app.example.com; got "${raw}"`);
  return `${m[1] ? `${m[1]}://` : ""}${m[2] ?? ""}${m[3]}`;
}

export function originAllowed(url: string, origins: readonly string[] | undefined): boolean {
  if (!origins?.length) return true;
  if (url === "about:blank") return true;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  return origins.some(o => {
    const m = /^(?:(https?):\/\/)?(\*\.)?(.+)$/.exec(o)!;
    if (m[1] && `${m[1]}:` !== u.protocol) return false;
    return m[2] ? host.endsWith(`.${m[3]}`) : host === m[3];
  });
}

const NAVIGATE_TO = new Set(["open", "goto", "tab-new"]);
/** Commands that never touch the current page's content, so they may run while it is off-origin. */
const OFF_ORIGIN_OK = new Set(["tab-list", "tab-close", "close", "go-back"]);

/**
 * The origin guard for one command: a navigation target must be allowed; any other command
 * needs the session's current page (as last seen) to be allowed. A grant that lets data leave
 * the browser (HIGH_RISK) also needs that page to be known. Returns why it is refused, or null.
 *
 * This is a guardrail, not a boundary: a page can navigate itself between two commands; the
 * next command then refuses until the device navigates back to an allowed page.
 */
export function originProblem(args: readonly string[], origins: readonly string[] | undefined, pageUrl: string | undefined, label: string): string | null {
  if (!origins?.length) return null;
  const [command, target] = args;
  const scope = `share "${label}" is limited to ${origins.join(", ")}`;
  if (command && NAVIGATE_TO.has(command)) {
    if (target && !originAllowed(target, origins)) return `${hostOf(target)} is outside the pages this ${scope}.`;
    return null;
  }
  if (command && OFF_ORIGIN_OK.has(command)) return null;
  const perm = permForCommand(command);
  if (pageUrl === undefined) return perm && HIGH_RISK.has(perm) ? `${command} needs an allowed page first (${scope}): rech goto <url> on one of them.` : null;
  if (!originAllowed(pageUrl, origins)) return `The page is on ${hostOf(pageUrl)}, outside what this ${scope}. Go back to an allowed page (rech goto <url>, or rech go-back).`;
  return null;
}

function hostOf(url: string): string {
  try { return new URL(url).hostname || url; } catch { return JSON.stringify(url.slice(0, 80)); }
}

// ---- the effective grant -------------------------------------------------------------------

export type ShareGrantSource = { label: string; permissions?: SharePermissions };
export type DeviceGrantSource = { id: string; name: string; permissions?: DevicePermissions };

/**
 * What one device of a share may do right now. `legacy: true` = the share predates
 * permissions: the caller keeps the listener's own flags, as before.
 */
export type EffectiveGrant =
  | { legacy: true }
  | { legacy: false; perms: Set<Perm>; origins?: string[]; expired: Map<Perm, number> };

export function effectiveGrant(share: ShareGrantSource, device?: DeviceGrantSource, now = Date.now()): EffectiveGrant {
  const p = share.permissions;
  if (!p) return { legacy: true };
  const perms = new Set<Perm>(p.allow);
  for (const x of device?.permissions?.allow ?? []) perms.add(x);
  for (const x of device?.permissions?.deny ?? []) perms.delete(x);
  const expired = new Map<Perm, number>();
  for (const [perm, at] of Object.entries(p.until ?? {}) as [Perm, number][]) {
    if (perms.has(perm) && now >= at) { perms.delete(perm); expired.set(perm, at); }
  }
  return { legacy: false, perms, origins: p.origins?.length ? [...p.origins] : undefined, expired };
}

/** The refusal a device sees for a permission it lacks: which one, whose, and how the host grants it. */
export function permissionDenial(perm: Perm, command: string, share: ShareGrantSource, device: DeviceGrantSource | undefined, grant: Extract<EffectiveGrant, { legacy: false }>): string {
  const who = `share "${share.label}"${device ? ` (device ${device.name})` : ""}`;
  const expiredAt = grant.expired.get(perm);
  const why = expiredAt !== undefined ? `its "${perm}" grant expired at ${new Date(expiredAt).toISOString()}` : `it does not have the "${perm}" permission`;
  const fix = device?.permissions?.deny?.includes(perm)
    ? `rech share perms ${share.label} --device ${device.id} --allow ${perm}`
    : `rech share perms ${share.label} --allow ${perm}`;
  return `${command} refused for ${who}: ${why}. The host can grant it: ${fix}`;
}

/** One-line summary for `rech share ls` and the invite printout. */
export function describePerms(p: SharePermissions | undefined, now = Date.now()): string {
  if (!p) return "legacy (listener flags)";
  const named = Object.entries(PRESETS).find(([, v]) => v.length === p.allow.length && v.every(x => p.allow.includes(x)))?.[0];
  const parts = [named ?? p.allow.join(",") ?? "none"];
  if (!p.allow.length) parts[0] = "none";
  const timed = Object.entries(p.until ?? {}).filter(([perm]) => p.allow.includes(perm as Perm))
    .map(([perm, at]) => `${perm} ${now >= (at as number) ? "expired" : `until ${new Date(at as number).toISOString().slice(0, 16).replace("T", " ")}`}`);
  if (timed.length) parts.push(`(${timed.join("; ")})`);
  if (p.origins?.length) parts.push(`@ ${p.origins.join(",")}`);
  return parts.join(" ");
}

export function validateSharePermissions(value: unknown, where: string): void {
  const p = value as SharePermissions;
  if (!p || typeof p !== "object" || !Array.isArray(p.allow) || !p.allow.every(isPerm)) throw new Error(`${where}: permissions.allow must list ${PERMS.join(", ")}`);
  if (p.origins !== undefined && (!Array.isArray(p.origins) || p.origins.some(o => typeof o !== "string" || normalizeOrigin(o) !== o))) throw new Error(`${where}: permissions.origins must be normalized origin patterns`);
  if (p.until !== undefined && (typeof p.until !== "object" || Object.entries(p.until).some(([k, v]) => !isPerm(k) || !Number.isFinite(v)))) throw new Error(`${where}: permissions.until maps a permission to a time`);
}

export function validateDevicePermissions(value: unknown, where: string): void {
  const p = value as DevicePermissions;
  if (!p || typeof p !== "object") throw new Error(`${where}: device permissions must be an object`);
  for (const k of ["allow", "deny"] as const) if (p[k] !== undefined && (!Array.isArray(p[k]) || !p[k]!.every(isPerm))) throw new Error(`${where}: device permissions.${k} must list ${PERMS.join(", ")}`);
}

/** Lines to print when a grant includes high-risk permissions. */
export function riskWarnings(perms: readonly Perm[]): string[] {
  return perms.filter(p => HIGH_RISK.has(p)).map(p => `warning: "${p}" lets this share's devices ${p === "eval" ? "run JavaScript in your signed-in pages: they can read anything on them and act as those accounts; copies survive a revoke" : `copy data out of the browser (${PERM_HELP[p]}); copies survive a revoke`}.`);
}
