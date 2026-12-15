// Password-book autofill, the browser-agnostic core.
//
// Nothing here imports rechrome (or Node): it is meant to be lifted as-is into other tools
// (dotenvdotenc's `dede`, a Playwright or Puppeteer script) that drive some other browser.
//
// - Book: parse a Chrome "Export passwords" CSV, or env vars grouped by key prefix
//   (`<PREFIX>_URL`, `<PREFIX>_USERNAME`, `<PREFIX>_PASSWORD`, optional `<PREFIX>_TOTP_SECRET`).
// - Match: pick the login for a page the way Chrome does: same host first; a login saved for
//   another host of the same site (registrable domain) only when the caller opts in.
// - Page: `detectLoginFields` runs inside a page (any driver's evaluate) and tags the username,
//   password, one-time-code and next/submit controls it finds; `autofillPage` drives a
//   Playwright-compatible page through one- and two-step sign-in forms, checking every field's own
//   document host against the login's site before it types into it.
//
// The page-side functions are self-contained (no outside references) so a driver that only takes
// code as a string can embed them with Function.prototype.toString().

export type BookEntry = {
  /** Where the entry came from, safe to show: the env key prefix, or "row <n>" of a CSV. */
  id: string;
  name?: string;
  url: string;
  username: string;
  password: string;
  note?: string;
  /** Base32 TOTP seed, when the book has one for this login. */
  totpSecret?: string;
};

// ---------- book parsing ----------

/** RFC 4180 CSV (quoted fields, doubled quotes, newlines inside quotes, CRLF, a leading BOM). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false, any = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += c;
      continue;
    }
    if (c === '"') { quoted = true; any = true; }
    else if (c === ",") { row.push(field); field = ""; any = true; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (any || row.length > 1 || row[0] !== "") rows.push(row);
      row = []; any = false;
    } else { field += c; any = true; }
  }
  if (any || field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** Whether text looks like a Chrome/Google password export (its header row). */
export function looksLikePasswordCsv(text: string): boolean {
  const first = text.replace(/^﻿/, "").split(/\r?\n/, 1)[0]!.toLowerCase();
  return /(^|,)url(,|$)/.test(first) && /(^|,)password(,|$)/.test(first);
}

/** Entries of a Chrome "Export passwords" CSV: columns name,url,username,password,note (any order). */
export function entriesFromCsv(text: string): BookEntry[] {
  const [header, ...rows] = parseCsv(text);
  if (!header) return [];
  const col = (n: string) => header.findIndex(h => h.trim().toLowerCase() === n);
  const [ni, ui, usi, pi, noi] = ["name", "url", "username", "password", "note"].map(col);
  if (ui! < 0 || pi! < 0) throw new Error("the CSV has no url and password columns (expected a browser's password export)");
  const out: BookEntry[] = [];
  rows.forEach((r, i) => {
    const url = (r[ui!] ?? "").trim(), password = r[pi!] ?? "";
    if (!url || !password) return;
    out.push({
      id: `row ${i + 2}`, url, password,
      username: usi! >= 0 ? r[usi!] ?? "" : "",
      ...(ni! >= 0 && r[ni!] ? { name: r[ni!] } : {}),
      ...(noi! >= 0 && r[noi!] ? { note: r[noi!] } : {}),
    });
  });
  return out;
}

const FIELD_ALIASES: Record<string, keyof Omit<BookEntry, "id">> = {
  URL: "url", NAME: "name", NOTE: "note",
  USERNAME: "username", USER: "username", LOGIN: "username", EMAIL: "username", ID: "username",
  PASSWORD: "password", PW: "password", PASS: "password",
  TOTP_SECRET: "totpSecret", MFA_SECRET: "totpSecret", TOTP: "totpSecret",
};
const FIELD_RE = new RegExp(`^(.+?)_(${Object.keys(FIELD_ALIASES).sort((a, b) => b.length - a.length).join("|")})(_B64)?$`);

function decodeB64(v: string): string {
  const bin = atob(v.replace(/\s+/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

/**
 * Entries from env vars grouped by prefix: `GITHUB_1_URL`, `GITHUB_1_USERNAME`, `GITHUB_1_PASSWORD`
 * (aliases: USER/LOGIN/EMAIL/ID, PW/PASS, MFA_SECRET/TOTP). A `_B64` suffix holds the value base64
 * (UTF-8). A prefix needs a URL and a password to count; values must already be decrypted.
 */
export function entriesFromEnv(vars: Record<string, string>): BookEntry[] {
  const groups = new Map<string, Partial<BookEntry>>();
  for (const [key, raw] of Object.entries(vars)) {
    const m = key.match(FIELD_RE);
    if (!m) continue;
    const [, prefix, field, b64] = m;
    const g = groups.get(prefix!) ?? {};
    // A longer alias wins over a shorter one for the same field (TOTP_SECRET over TOTP).
    g[FIELD_ALIASES[field!]!] = b64 ? decodeB64(raw) : raw;
    groups.set(prefix!, g);
  }
  const out: BookEntry[] = [];
  for (const [prefix, g] of groups) {
    if (!g.url || !g.password) continue;
    out.push({ id: prefix, url: g.url, username: g.username ?? "", password: g.password, ...(g.name ? { name: g.name } : {}), ...(g.note ? { note: g.note } : {}), ...(g.totpSecret ? { totpSecret: g.totpSecret } : {}) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// ---------- matching ----------

/**
 * Multi-label public suffixes this matcher knows. Not the full Public Suffix List: the common
 * country second levels, and hosting platforms where every subdomain is someone else's site
 * (so `a.pages.dev` and `b.pages.dev` are never the same site). Callers can add more.
 */
export const KNOWN_PUBLIC_SUFFIXES: readonly string[] = [
  // country second levels
  "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "ed.jp", "lg.jp", "gr.jp", "ad.jp",
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "co.nz", "org.nz", "net.nz",
  "com.br", "net.br", "org.br", "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn",
  "com.tw", "org.tw", "net.tw", "edu.tw", "com.hk", "org.hk", "net.hk", "co.kr", "or.kr", "ne.kr",
  "co.in", "net.in", "org.in", "com.sg", "edu.sg", "com.my", "co.id", "com.mx", "com.ar", "co.za",
  "com.tr", "com.ua", "co.il", "com.ph", "com.vn", "co.th",
  // platforms: each subdomain is a separate site
  "github.io", "githubusercontent.com", "gitlab.io", "pages.dev", "workers.dev", "vercel.app",
  "netlify.app", "herokuapp.com", "web.app", "firebaseapp.com", "appspot.com", "azurewebsites.net",
  "cloudapp.net", "blogspot.com", "fly.dev", "onrender.com", "ngrok.io", "ngrok-free.app",
  "trycloudflare.com", "ts.net", "glitch.me", "surge.sh", "deno.dev", "amplifyapp.com", "cloudfront.net",
];

const isIp = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");

/** The registrable domain ("site") of a host: `login.example.co.jp` → `example.co.jp`. */
export function registrableDomain(host: string, extraSuffixes: readonly string[] = []): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (isIp(h) || !h.includes(".")) return h;
  const labels = h.split(".");
  const suffixes = new Set([...KNOWN_PUBLIC_SUFFIXES, ...extraSuffixes].map(s => s.toLowerCase()));
  // The longest known suffix that the host ends with (and is not the host itself).
  for (let i = 1; i < labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    if (suffixes.has(suffix)) return labels.slice(i - 1).join(".");
  }
  return labels.slice(-2).join(".");
}

type Origin = { scheme: string; host: string; port: string };
function originOf(url: string): Origin | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return { scheme: u.protocol.slice(0, -1), host: u.hostname.toLowerCase().replace(/^\[|\]$/g, ""), port: u.port };
  } catch { return null; }
}
const isLocal = (host: string) => host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1";

export type Candidate = { id: string; username: string; url: string; match: "exact" | "same-site" };
export type Choice =
  | { ok: true; entry: BookEntry; match: "exact" | "same-site"; allowDomains: string[]; candidates: Candidate[] }
  | { ok: false; reason: "no-login" | "pick-one" | "same-site-only" | "bad-page"; message: string; candidates: Candidate[] };

/**
 * Choose the book entry for a page. Same host (and port) first. A login saved for another host
 * of the same site is used only with `sameSite: true`, like Chrome offering (never auto-filling)
 * a public-suffix match. Never fills a login saved for https into an http page.
 * Several matches need `user` (an exact username, or a unique substring of one).
 * `allowDomains` is what the page side must check each field's own document host against.
 */
export function chooseEntry(entries: BookEntry[], pageUrl: string, opts: { user?: string; sameSite?: boolean; extraSuffixes?: readonly string[] } = {}): Choice {
  const page = originOf(pageUrl);
  if (!page) return { ok: false, reason: "bad-page", message: `the page is not an http(s) page (${pageUrl.split(/[?#]/)[0]})`, candidates: [] };
  const site = registrableDomain(page.host, opts.extraSuffixes);
  const exact: BookEntry[] = [], sameSite: BookEntry[] = [];
  for (const e of entries) {
    const o = originOf(e.url);
    if (!o) continue;
    if (o.scheme === "https" && page.scheme === "http" && !isLocal(page.host)) continue; // no downgrade
    if (o.host === page.host && o.port === page.port) exact.push(e);
    else if (registrableDomain(o.host, opts.extraSuffixes) === site && !isIp(page.host) && page.host.includes(".")) sameSite.push(e);
  }
  const cand = (match: "exact" | "same-site") => (e: BookEntry): Candidate => ({ id: e.id, username: e.username, url: e.url.split(/[?#]/)[0]!, match });
  const candidates = [...exact.map(cand("exact")), ...sameSite.map(cand("same-site"))];
  const byUser = (list: BookEntry[]) => {
    if (opts.user === undefined) return list;
    const exactUser = list.filter(e => e.username === opts.user);
    return exactUser.length ? exactUser : list.filter(e => e.username.toLowerCase().includes(opts.user!.toLowerCase()));
  };
  const pool = byUser(exact).length ? byUser(exact) : opts.sameSite ? byUser(sameSite) : [];
  const match = byUser(exact).length ? "exact" : "same-site";
  if (!pool.length) {
    if (!exact.length && sameSite.length && !opts.sameSite)
      return { ok: false, reason: "same-site-only", message: `no login saved for ${page.host}; ${sameSite.length} saved for other hosts of ${site} (pass --same-site to use one)`, candidates };
    return { ok: false, reason: "no-login", message: opts.user !== undefined && candidates.length ? `no login for ${page.host} has a username matching "${opts.user}"` : `no login saved for ${page.host}`, candidates };
  }
  // The same username and password saved twice (Chrome keeps one per URL path) is one login.
  const distinct = pool.filter((e, i) => pool.findIndex(o => o.username === e.username && o.password === e.password) === i);
  if (distinct.length > 1)
    return { ok: false, reason: "pick-one", message: `${distinct.length} logins saved for ${match === "exact" ? page.host : site}: pick one with --user`, candidates };
  const entry = distinct[0]!;
  const entryHost = originOf(entry.url)!.host;
  const allowDomains = match === "exact" ? [entryHost] : [site, `*.${site}`];
  return { ok: true, entry, match, allowDomains, candidates };
}

// ---------- page side ----------

export type FieldRole = "username" | "password" | "otp" | "next" | "submit";
export type DetectReport = { host: string; roles: FieldRole[]; signupOnly: boolean };

/**
 * Runs INSIDE a page (pass it to any driver's evaluate). Finds the visible username, password and
 * one-time-code inputs and the next/submit control, and marks each with
 * `<attr>="<nonce>:<role>"` so the driver can type into it with its own trusted input
 * (Playwright `fill`, Puppeteer `type`, CDP Input.*). Reads no values. Self-contained.
 */
export function detectLoginFields(arg: { attr: string; nonce: string }): DetectReport {
  const { attr, nonce } = arg;
  const roots: (Document | ShadowRoot)[] = [document];
  for (let i = 0; i < roots.length; i++) for (const el of Array.from(roots[i]!.querySelectorAll("*"))) if ((el as Element).shadowRoot) roots.push((el as Element).shadowRoot!);
  const all = <T extends Element>(sel: string): T[] => roots.flatMap(r => Array.from(r.querySelectorAll<T>(sel)));
  for (const el of all(`[${attr}]`)) el.removeAttribute(attr);
  const visible = (el: Element): boolean => {
    if ((el as HTMLInputElement).disabled) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0) return false;
    return !el.closest("[aria-hidden=true],[hidden],[inert]");
  };
  const words = (el: HTMLInputElement) => [el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label"), el.labels?.[0]?.textContent].filter(Boolean).join(" ");
  const ac = (el: Element) => (el.getAttribute("autocomplete") ?? "").toLowerCase();
  const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const inputs = all<HTMLInputElement>("input").filter(visible);
  const roles: FieldRole[] = [];
  const tag = (el: Element | null | undefined, role: FieldRole) => { if (el) { el.setAttribute(attr, `${nonce}:${role}`); roles.push(role); } };

  const passwords = inputs.filter(i => i.type === "password" && !i.readOnly);
  const password = passwords.find(p => ac(p).includes("current-password")) ?? passwords.find(p => !ac(p).includes("new-password")) ?? null;
  const signupOnly = !password && passwords.length > 0;

  const USER = /user|e-?mail|login|account|identifier|sign.?in|ユーザ|メール|ログイン|アカウント|(^|[\W_])id($|[\W_])|loginid|userid|mail/i;
  const NOT_USER = /search|query|captcha|otp|one.?time|coupon|promo|zip|postal|phone.?code|verification/i;
  const scoreUser = (i: HTMLInputElement) => {
    let s = 0;
    const a = ac(i), w = words(i);
    if (a.includes("username")) s += 6;
    if (a.includes("email") || i.type === "email") s += 4;
    if (USER.test(w)) s += 3;
    if (NOT_USER.test(w) || a.includes("one-time-code") || i.type === "search") s -= 10;
    if (password) {
      if (password.form && i.form === password.form) s += 3;
      s += before(i, password) ? 1 : -3;
    }
    return s;
  };
  const users = inputs.filter(i => ["text", "email", "tel", ""].includes(i.type) && !i.readOnly).map(i => ({ i, s: scoreUser(i) })).filter(x => x.s >= 3).sort((a, b) => b.s - a.s);
  const username = users[0]?.i ?? null;

  const OTP = /otp|totp|mfa|2fa|one.?time|verif|auth.?code|security.?code|passcode|(^|[\W_])code($|[\W_])|認証|確認コード|ワンタイム/i;
  let otp: HTMLInputElement | null = null;
  if (!password) {
    const scored = inputs.filter(i => ["text", "tel", "number", ""].includes(i.type) && !i.readOnly).map(i => {
      let s = 0;
      if (ac(i).includes("one-time-code")) s += 6;
      if (OTP.test(words(i))) s += 4;
      if (i.inputMode === "numeric" || i.type === "tel" || i.type === "number") s += 1;
      if (i.maxLength >= 4 && i.maxLength <= 8) s += 1;
      return { i, s };
    }).filter(x => x.s >= 5).sort((a, b) => b.s - a.s);
    otp = scored[0]?.i ?? null;
  }

  // The control that moves the form on: the field's form's submit button, else a visible
  // button whose text says next/continue/sign in.
  const ACTION = /^(next|continue|sign ?in|log ?in|log ?on|submit|verify|confirm|次へ|続ける|続行|ログイン|サインイン|確認|送信)$/i;
  const buttonFor = (field: HTMLInputElement | null): Element | null => {
    const label = (b: Element) => ((b as HTMLInputElement).value && b.tagName === "INPUT" ? (b as HTMLInputElement).value : b.textContent ?? "").replace(/\s+/g, " ").trim();
    const buttons = all<HTMLElement>("button, input[type=submit], input[type=button], [role=button]").filter(visible);
    if (field?.form) {
      const inForm = buttons.filter(b => (b as HTMLButtonElement).form === field.form && ((b as HTMLButtonElement).type === "submit" || b.tagName === "BUTTON" && !b.getAttribute("type")));
      if (inForm.length) return inForm.find(b => ACTION.test(label(b))) ?? inForm[0]!;
    }
    const named = buttons.filter(b => ACTION.test(label(b)));
    return (field ? named.find(b => before(field, b)) : null) ?? named[0] ?? null;
  };

  tag(username, "username");
  tag(password, "password");
  tag(otp, "otp");
  const focus = password ?? otp ?? username;
  const button = buttonFor(focus);
  if (button) tag(button, password || otp ? "submit" : "next");
  return { host: location.hostname, roles, signupOnly };
}

/** Minimal Playwright surface autofillPage needs (a Playwright `Page` satisfies it). */
export type PageLike = {
  frames(): FrameLike[];
  waitForTimeout(ms: number): Promise<void>;
};
export type FrameLike = {
  evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R>;
  locator(selector: string): { first(): { elementHandle(opts?: { timeout?: number }): Promise<HandleLike | null> } };
};
export type HandleLike = {
  evaluate<R>(fn: (el: any) => R): Promise<R>;
  fill(value: string, opts?: { timeout?: number }): Promise<void>;
  click(opts?: { timeout?: number }): Promise<void>;
  press(key: string, opts?: { timeout?: number }): Promise<void>;
  dispose(): Promise<void>;
};

export type AutofillInput = {
  username?: string;
  password?: string;
  /** A one-time code, typed if a code field shows up after the password step (with submit). */
  otp?: string;
  /** Regex sources (case-insensitive, whole host): a field's own document host must match one. */
  allowHosts: string[];
  submit?: boolean;
  /** Only report what is on the page; type nothing. */
  detectOnly?: boolean;
  timeoutMs?: number;
};
export type AutofillResult = { host?: string; steps: string[]; frames: DetectReport[] };

/**
 * Drive a sign-in form on a Playwright-compatible page: username, then (after "Next" when the
 * form asks for it) password, optional submit, then a one-time code if a code field appears.
 * Every field and button is resolved to an element handle and its OWN document's host is checked
 * against `allowHosts` right before it is used, so a cross-origin iframe or a navigation in
 * between cannot receive the secret. Self-contained (pass `detect` when embedding as a string).
 */
export async function autofillPage(page: PageLike, input: AutofillInput, detect: typeof detectLoginFields = detectLoginFields): Promise<AutofillResult> {
  const attr = "data-autofill-role";
  const nonce = Math.random().toString(36).slice(2, 10);
  const allow = input.allowHosts.map(p => new RegExp(p, "i"));
  const deadline = Date.now() + (input.timeoutMs ?? 20_000);
  const steps: string[] = [];
  let lastHost: string | undefined;
  type Scan = { frame: FrameLike; report: DetectReport };
  const scan = async (): Promise<Scan[]> => {
    const out: Scan[] = [];
    for (const frame of page.frames()) {
      try { out.push({ frame, report: await frame.evaluate(detect, { attr, nonce }) }); } catch { /* detached or not scriptable */ }
    }
    return out;
  };
  const withRole = (scans: Scan[], role: FieldRole) => scans.find(s => s.report.roles.includes(role));
  const waitFor = async (pred: (s: Scan[]) => Scan | undefined, untilMs = deadline): Promise<Scan | undefined> => {
    for (;;) {
      const hit = pred(await scan());
      if (hit || Date.now() >= untilMs) return hit;
      await page.waitForTimeout(300);
    }
  };
  const use = async (frame: FrameLike, role: FieldRole, act: (el: HandleLike) => Promise<void>) => {
    const el = await frame.locator(`[${attr}="${nonce}:${role}"]`).first().elementHandle({ timeout: 5000 });
    if (!el) throw new Error(`autofill: the ${role} field went away`);
    try {
      const host = String(await el.evaluate((e: Element) => e.ownerDocument!.location.hostname)).toLowerCase();
      if (!allow.some(r => r.test(host))) throw new Error(`autofill refused: the ${role} field is on ${host}, not this login's site`);
      lastHost = host;
      await act(el);
    } finally {
      await el.dispose().catch(() => {});
    }
  };
  const advance = async (s: Scan, field: FieldRole, button: FieldRole) => {
    if (s.report.roles.includes(button)) await use(s.frame, button, el => el.click({ timeout: 10_000 }));
    else await use(s.frame, field, el => el.press("Enter", { timeout: 10_000 }));
    steps.push(button);
  };

  const first = await scan();
  if (input.detectOnly) return { steps, frames: first.map(s => s.report) };
  if (!allow.length) throw new Error("autofill: no allowed host given");

  let pw = withRole(first, "password");
  if (!pw) {
    const user = withRole(first, "username");
    if (!user) {
      const signup = first.some(s => s.report.signupOnly);
      throw new Error(signup ? "autofill: this page only has new-password fields (a sign-up or change-password form)" : `autofill: no sign-in form found (looked in ${first.length} frame${first.length === 1 ? "" : "s"})`);
    }
    if (input.username === undefined) throw new Error("autofill: the form asks for a username first, and the login has none");
    await use(user.frame, "username", el => el.fill(input.username!, { timeout: 10_000 }));
    steps.push("username");
    await advance(user, "username", "next");
    pw = await waitFor(s => withRole(s, "password"));
    if (!pw) throw new Error("autofill: no password field appeared after the username step");
  } else if (input.username !== undefined && pw.report.roles.includes("username")) {
    await use(pw.frame, "username", el => el.fill(input.username!, { timeout: 10_000 }));
    steps.push("username");
  }
  if (input.password === undefined) throw new Error("autofill: no password to fill");
  await use(pw.frame, "password", el => el.fill(input.password!, { timeout: 10_000 }));
  steps.push("password");
  if (!input.submit) return { host: lastHost, steps, frames: first.map(s => s.report) };
  await advance(pw, "password", "submit");

  if (input.otp !== undefined) {
    // Give the next page time to come up; a sign-in without a second factor ends here.
    const code = await waitFor(s => withRole(s, "otp"), Math.min(deadline, Date.now() + 15_000));
    if (code) {
      await use(code.frame, "otp", el => el.fill(input.otp!, { timeout: 10_000 }));
      steps.push("otp");
      await advance(code, "otp", "submit");
    } else steps.push("no-otp-field");
  }
  return { host: lastHost, steps, frames: first.map(s => s.report) };
}
