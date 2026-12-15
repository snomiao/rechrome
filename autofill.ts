// `rech autofill`: sign in to the active page from a password book on the client.
//
// The book never leaves the client. The client asks the daemon only for the page's origin and
// which sign-in fields it sees (`autofill --detect`), picks the one login for that site
// (autofill-core.ts chooseEntry), and sends just that login through fill-secret's secret channel
// (`body.secret`, never in args or logs, masked in every later output) together with
// `--allow-domain` for the login's own site. The daemon types it with the page-side driver from
// autofill-core.ts, which checks every field's own document host before typing into it.
import { dirname, join } from "path";
import { autofillPage, chooseEntry, detectLoginFields, entriesFromCsv, entriesFromEnv, looksLikePasswordCsv, type AutofillInput, type BookEntry, type Candidate, type DetectReport } from "./autofill-core.ts";
import { domainGlobToRegExp, parseDotenv, runCodeOnSession, totpCode, totpWaitMs } from "./fill-secret.ts";

export const AUTOFILL_USAGE = `Usage: rech autofill --book <file|-> [--user <name>] [--submit] [--same-site] [--no-totp] [--dry-run]
  Signs in to the active page with the matching login from a password book on this machine.
  Only the one matching login is sent, and only for its own site; the book stays here.
  --book PATH     a browser's password export (CSV: name,url,username,password,note), or a dotenv
                  file with <PREFIX>_URL / _USERNAME / _PASSWORD [/ _TOTP_SECRET] per login.
                  dotenvx-encrypted values are decrypted here (needs @dotenvx/primitives and a
                  DOTENV_PRIVATE_KEY_* in the environment or a .env.keys beside the book).
                  "-" reads the book from stdin.
  --user NAME     pick one of several logins for the site (a username or a unique part of one)
  --submit        submit the form; if the login has a TOTP seed, then type the code too
  --same-site     allow a login saved for another host of the same site (e.g. login.example.com
                  for accounts.example.com); off by default, as in Chrome
  --no-totp       never type a TOTP code
  --dry-run       show which login would be used and what the page has; send nothing`;

export type AutofillRequest = { book: string; user?: string; submit: boolean; sameSite: boolean; totp: boolean; dryRun: boolean };

export function parseAutofillArgs(args: string[]): AutofillRequest {
  let book: string | undefined, user: string | undefined;
  let submit = false, sameSite = false, totp = true, dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf("=");
    const flag = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    const value = () => {
      if (a.startsWith("--") && eq > 0) return a.slice(eq + 1);
      const next = args[++i];
      if (next === undefined || (next.startsWith("--") && next !== "-")) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === "--book") book = value();
    else if (flag === "--user") user = value();
    else if (flag === "--submit") submit = true;
    else if (flag === "--same-site") sameSite = true;
    else if (flag === "--no-totp") totp = false;
    else if (flag === "--dry-run") dryRun = true;
    else if (a.startsWith("-")) throw new Error(`autofill: unknown option ${a}`);
    // A positional is likely a password typed on the command line: never echo it.
    else throw new Error("autofill takes no positional arguments (the login comes from --book)");
  }
  if (!book) throw new Error("autofill needs --book <file> (or --book - for stdin)");
  return { book, ...(user !== undefined ? { user } : {}), submit, sameSite, totp, dryRun };
}

// ---------- the book ----------

type Decrypt = (privateKey: string, value: string) => string;

/** DOTENV_PRIVATE_KEY_* values from the environment and a .env.keys beside the book. */
export async function bookKeys(bookPath: string | undefined, env: Record<string, string | undefined> = process.env): Promise<string[]> {
  const keys = Object.entries(env).filter(([k, v]) => /^DOTENV_PRIVATE_KEY/.test(k) && v).map(([, v]) => v!);
  if (bookPath) {
    const file = Bun.file(join(dirname(bookPath), ".env.keys"));
    if (await file.exists()) for (const [k, v] of Object.entries(parseDotenv(await file.text()))) if (/^DOTENV_PRIVATE_KEY/.test(k) && v) keys.push(v);
  }
  return [...new Set(keys)];
}

async function loadDecrypt(): Promise<Decrypt> {
  try {
    const mod: any = await import("@dotenvx/primitives" as string);
    if (typeof mod.decrypt === "function") return mod.decrypt;
  } catch {}
  throw new Error("autofill: the book's values are dotenvx-encrypted; decrypt it first (e.g. `dede dec`, or `dotenvx decrypt --stdout -f <book> | rech autofill --book -`), or install @dotenvx/primitives");
}

/** Decrypt `encrypted:` values with whichever key opens them. Messages never quote a value. */
export async function decryptValues(vars: Record<string, string>, keys: string[], decrypt?: Decrypt): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let fn = decrypt;
  for (const [k, v] of Object.entries(vars)) {
    if (!v.startsWith("encrypted:")) { out[k] = v; continue; }
    fn ??= await loadDecrypt();
    if (!keys.length) throw new Error("autofill: the book is encrypted and no DOTENV_PRIVATE_KEY_* is set (or in a .env.keys beside it)");
    let plain: string | undefined;
    for (const key of keys) { try { plain = fn(key, v); break; } catch {} }
    if (plain === undefined) throw new Error(`autofill: no key opens ${k}`);
    out[k] = plain;
  }
  return out;
}

/** Parse a book's text: a password CSV, or dotenv (decrypted on this machine when needed). */
export async function parseBook(text: string, opts: { path?: string; keys?: string[]; decrypt?: Decrypt } = {}): Promise<BookEntry[]> {
  if (opts.path?.toLowerCase().endsWith(".csv") || looksLikePasswordCsv(text)) return entriesFromCsv(text);
  const vars = parseDotenv(text);
  const needsKey = Object.values(vars).some(v => v.startsWith("encrypted:"));
  const plain = needsKey ? await decryptValues(vars, opts.keys ?? await bookKeys(opts.path), opts.decrypt) : vars;
  return entriesFromEnv(plain);
}

export async function readBook(path: string, stdin: () => Promise<string> = () => Bun.stdin.text()): Promise<BookEntry[]> {
  const text = path === "-" ? await stdin() : await Bun.file(path).text().catch(() => { throw new Error(`autofill: cannot read ${path}`); });
  const entries = await parseBook(text, path === "-" ? {} : { path });
  if (!entries.length) throw new Error(`autofill: no logins in ${path === "-" ? "the book on stdin" : path} (expected a password CSV, or <PREFIX>_URL/_USERNAME/_PASSWORD keys)`);
  return entries;
}

// ---------- wire ----------

export type AutofillWire = { detect: boolean; allowDomains: string[]; submit: boolean };

export function autofillWireArgs(w: AutofillWire): string[] {
  return ["autofill", ...(w.detect ? ["--detect"] : []), ...w.allowDomains.map(d => `--allow-domain=${d}`), ...(w.submit ? ["--submit"] : [])];
}

/** What the daemon received; exactly the shape autofillWireArgs sends. */
export function parseAutofillWire(args: string[]): AutofillWire {
  const [cmd, ...rest] = args;
  if (cmd !== "autofill") throw new Error("Expected autofill");
  let detect = false, submit = false;
  const allowDomains: string[] = [];
  for (const a of rest) {
    if (a === "--detect") detect = true;
    else if (a === "--submit") submit = true;
    else if (a.startsWith("--allow-domain=")) { const d = a.slice("--allow-domain=".length); domainGlobToRegExp(d); allowDomains.push(d); }
    else throw new Error(`autofill: unexpected argument ${a.startsWith("-") ? a : "(positional)"}`);
  }
  if (!detect && !allowDomains.length) throw new Error("autofill needs --allow-domain (the login's own site)");
  return { detect, allowDomains, submit };
}

/** The login as it travels in body.secret: JSON, so one secret field carries all of it. */
export type AutofillSecret = { username?: string; password: string; otp?: string };

export function parseAutofillSecret(secret: string): AutofillSecret {
  let s: any;
  try { s = JSON.parse(secret); } catch { throw new Error("autofill: the request's login is not readable (this client is older than the daemon?)"); }
  if (!s || typeof s.password !== "string" || !s.password) throw new Error("autofill: the request carried no password");
  return { password: s.password, ...(typeof s.username === "string" ? { username: s.username } : {}), ...(typeof s.otp === "string" ? { otp: s.otp } : {}) };
}

/**
 * The run-code function the cliDaemon executes: autofill-core's page driver, embedded by source.
 * The login is embedded as a JSON literal; the cliDaemon echoes the code, which the daemon drops.
 * run-code evaluates in a bare `vm` context (ECMAScript built-ins only: no URL, no timers), so
 * the origin is cut from page.url() by hand; autofillPage itself needs nothing more.
 */
export function buildAutofillCode(input: AutofillInput): string {
  return `async page => {
  const detectLoginFields = ${detectLoginFields.toString()};
  const autofillPage = ${autofillPage.toString()};
  const origin = (String(await page.url()).replace(/^(https?:\\/\\/)[^@/?#]*@/i, "$1").match(/^https?:\\/\\/[^/?#]+/i) || ["null"])[0];
  const result = await autofillPage(page, ${JSON.stringify(input)}, detectLoginFields);
  return JSON.stringify({ origin, ...result });
}`;
}

export type SessionAutofillResult = { origin: string; host?: string; steps: string[]; frames: DetectReport[] };

/** Run the driver on the session's live page. Errors carry only this module's own messages. */
export async function autofillOnSession(opts: { socketRoot: string; session: string; cwd: string; input: AutofillInput }): Promise<SessionAutofillResult> {
  const { isError, text } = await runCodeOnSession({ ...opts, code: buildAutofillCode(opts.input), json: true, timeoutMs: 60_000 });
  if (isError) {
    // The page driver's own messages hold hosts and field roles, never a value. Cut at a quote:
    // the reply may carry the message inside a JSON string.
    const own = text.match(/autofill(?: refused)?: [^\n"\\]*/)?.[0]?.trim();
    throw new Error(own ?? (/no browser is open|could not reach/.test(text) ? text.trim().split("\n")[0]! : "autofill: the page driver failed (is a page open in this session?)"));
  }
  let out: any;
  try { out = JSON.parse(text).result; } catch { out = text.match(/### Result\n([^\n]*)/)?.[1]; }
  for (let i = 0; i < 2 && typeof out === "string"; i++) { try { out = JSON.parse(out); } catch { out = undefined; } }
  if (!out || typeof out.origin !== "string" || !Array.isArray(out.steps)) throw new Error("autofill: the page returned no result");
  return out;
}

// ---------- client ----------

export const DETECT_MARKER = "autofill-detect: ";

export function describeCandidates(candidates: Candidate[]): string {
  return candidates.map(c => `  ${c.id}  ${c.username || "(no username)"}  ${c.url}${c.match === "same-site" ? "  (same site, other host)" : ""}`).join("\n");
}

type Served = { status: number; stdout: string; stderr: string };

/**
 * Client side: read the book, ask the daemon what the page is, choose the login, and return the
 * wire args + secret for the normal /run call (or a finished status for --dry-run / no match).
 */
export async function prepareAutofill(args: string[], serve: (args: string[]) => Promise<Served>, log: (line: string) => void = l => console.error(l)): Promise<{ args: string[]; secret: string; scrub: string[] } | { status: number }> {
  const sessionArgs = args.filter(a => a.startsWith("-s="));
  const req = parseAutofillArgs(args.filter(a => !a.startsWith("-s=")).slice(1));
  const book = await readBook(req.book);
  const detected = await serve([...autofillWireArgs({ detect: true, allowDomains: [], submit: false }), ...sessionArgs]);
  if (detected.status !== 0) { log((detected.stderr || detected.stdout).trim() || "[rech] autofill: could not read the page"); return { status: detected.status || 1 }; }
  const line = detected.stdout.split("\n").find(l => l.startsWith(DETECT_MARKER));
  let page: SessionAutofillResult;
  try { page = JSON.parse(line!.slice(DETECT_MARKER.length)); } catch { log("[rech] autofill: the daemon does not support autofill (update rechrome on the daemon host)"); return { status: 1 }; }
  const roles = [...new Set(page.frames.flatMap(f => f.roles))];
  const choice = chooseEntry(book, page.origin, { ...(req.user !== undefined ? { user: req.user } : {}), sameSite: req.sameSite });
  if (!choice.ok) {
    log(`[rech] autofill: ${choice.message}`);
    if (choice.candidates.length) log(describeCandidates(choice.candidates));
    return { status: 1 };
  }
  const { entry } = choice;
  log(`[rech] autofill: ${req.dryRun ? "would use" : "using"} ${entry.id} (${entry.username || "no username"}) for ${page.origin}${choice.match === "same-site" ? ", saved for another host of this site" : ""}`);
  if (req.dryRun) {
    log(`[rech] autofill: the page has ${roles.length ? roles.join(", ") : "no sign-in fields"}${entry.totpSecret ? "; the login has a TOTP seed" : ""}`);
    return { status: 0 };
  }
  let otp: string | undefined;
  if (req.submit && req.totp && entry.totpSecret) {
    // The code is typed after the password step: send it with at least 20s left to live.
    const wait = totpWaitMs(Date.now(), 30, 20_000);
    if (wait) { log(`[rech] autofill: waiting ${Math.ceil(wait / 1000)}s for a fresh TOTP code`); await Bun.sleep(wait); }
    otp = totpCode(entry.totpSecret); // only the code leaves this machine, never the seed
  }
  const secret: AutofillSecret = { password: entry.password, ...(entry.username ? { username: entry.username } : {}), ...(otp ? { otp } : {}) };
  return {
    args: [...autofillWireArgs({ detect: false, allowDomains: choice.allowDomains, submit: req.submit }), ...sessionArgs],
    secret: JSON.stringify(secret),
    scrub: [entry.password, ...(otp ? [otp] : [])],
  };
}
