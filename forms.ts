// forms & trial: read-only form introspection and a per-session submit guard, for crawler form
// trials on profile-scoped listeners (no eval/CDP).
//
// - `rech forms` returns JSON describing every <form> on the current page: its fields (tag, type,
//   name, id, label, placeholder, required, value LENGTH only — never the value, select options, a
//   selector/ref usable with fill/fill-secret/click) and its submit controls. It never types,
//   clicks or submits. Field values are never returned, only their length.
// - `rech --isolate=<name> trial on|off|status` toggles a per-session guard. While on, the session
//   refuses the actions that can submit a form: click/dblclick on a submit control, press Enter (or
//   Return) in a form field, and the --submit flag of type/fill-secret. form.submit()/requestSubmit
//   need eval, which profile-scoped listeners already deny.
//
// Everything that can run without a browser (arg parsing, wire args, the aria-ref matcher, the
// submit-control classifier, the trial decision) is a pure function, so it is unit-tested without a
// real Chrome; the generated page code is verified end-to-end on a machine with a browser.

import { redact } from "./redact.ts";
import { runCodeOnSession } from "./fill-secret.ts";

// ---------------- forms ----------------

export type FormField = {
  tag: string;
  type: string | null;
  name: string | null;
  id: string | null;
  label: string | null;
  placeholder: string | null;
  required: boolean;
  disabled: boolean;
  autocomplete: string | null;
  valueLength: number;
  checked?: boolean;
  options?: { index: number; label: string | null; selected: boolean }[];
  selector: string;
  role: string;
  accessibleName: string;
  ref: string | null;
};

export type SubmitControl = {
  tag: string;
  type: string | null;
  label: string | null;
  submits: boolean;
  selector: string;
  ref: string | null;
};

export type FormInfo = {
  index: number;
  id: string | null;
  name: string | null;
  action: string | null;
  method: string | null;
  fields: FormField[];
  submits: SubmitControl[];
};

export type FormsReport = { forms: FormInfo[]; standalone: FormField[] };

/** Mask string values before JSON escaping so quotes and newlines in known values match. */
export function formatFormsReport(report: FormsReport, mask: (text: string) => string): string {
  return JSON.stringify(report, (_key, value) => typeof value === "string" ? redact(mask(value)).text : value, 2);
}

export const FORMS_USAGE = `Usage: rech forms

Read-only. Prints JSON describing every <form> on the current page and the form
controls that belong to no form (under "standalone"):

  - each field: tag, type, name, id, label, placeholder, required, disabled,
    autocomplete, the current value's LENGTH only (never the value), select
    option indexes and distinct display labels, a role, and a "selector" you can pass straight to fill / fill-secret
    / click. When the field also appears in the page's accessibility snapshot, its
    aria "ref" (the eNN id 'rech snapshot' shows) is filled in too.
  - each form's HTTP(S) action origin and submit controls, each flagged whether a click would submit.

It never types, clicks, navigates or submits, and never returns field values.`;

/** Validate the client-side `forms` argv (after the -s= session flags are removed). */
export function parseFormsArgs(args: string[]): Record<string, never> {
  const rest = args.slice(1).filter(a => a !== "--help" && a !== "-h" && !a.startsWith("-s="));
  if (rest.length) throw new Error(`forms takes no arguments (got ${JSON.stringify(rest[0])}); it reports the current page's forms`);
  return {};
}

export function formsWireArgs(): string[] { return ["forms"]; }

/** What the daemon received must be exactly ["forms"]. */
export function parseFormsWire(args: string[]): void {
  if (args.length !== 1 || args[0] !== "forms") throw new Error("forms takes no arguments");
}

/**
 * Parse the `[ref=eNN]` lines out of an AI-mode aria snapshot. Each interactive node is a line like
 *   - textbox "Email" [ref=e5]
 *   - button "Sign in" [active] [ref=e9]
 *   - textbox "Password" [ref=e7]: secret        (value echoed; ignored here)
 * We keep role, accessible name and ref, in document order.
 */
export function parseAriaRefs(yaml: string | undefined | null): { role: string; name: string; ref: string }[] {
  const out: { role: string; name: string; ref: string }[] = [];
  for (const line of (yaml || "").split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+([a-z][a-z-]*)(?:\s+"((?:[^"\\]|\\.)*)")?[^\n]*?\[ref=((?:f\d+)?e\d+)\]/i);
    if (m) out.push({ role: m[1].toLowerCase(), name: (m[2] || "").replace(/\\(.)/g, "$1"), ref: m[3] });
  }
  return out;
}

/**
 * Fill in each field's/submit's aria `ref` by matching it to a snapshot node of the same role and
 * accessible name, consuming each ref at most once in document order. Best-effort: a field with no
 * match keeps ref=null (its `selector` is always the reliable handle). Mutates and returns report.
 */
export function attachAriaRefs(report: FormsReport, refs: { role: string; name: string; ref: string }[]): FormsReport {
  const normName = (s: string | null | undefined): string => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const pool = refs.map(r => ({ ...r, used: false }));
  const take = (role: string, name: string): string | null => {
    const n = normName(name);
    let cand = n ? pool.find(r => !r.used && r.role === role && normName(r.name) === n) : undefined;
    if (!cand) cand = pool.find(r => !r.used && r.role === role && !normName(r.name) && !n);
    if (cand) { cand.used = true; return cand.ref; }
    return null;
  };
  const applyField = (f: FormField) => { f.ref = take(f.role, f.accessibleName); };
  for (const form of report.forms) {
    form.fields.forEach(applyField);
    form.submits.forEach(s => { s.ref = take("button", s.label || ""); });
  }
  report.standalone.forEach(applyField);
  return report;
}

/**
 * The run-code function the daemon evaluates on the session's live browser. It is read-only: it
 * enumerates forms and their controls via the DOM and takes one AI-mode aria snapshot (which only
 * reads the page). No template-literal/`${}` interpolation lives inside the page function, so the
 * only escaping here is doubled backslashes in regexes.
 */
export function buildFormsCode(): string {
  const pageFn = String.raw`() => {
    var MAX_OPTIONS = 200;
    var clip = function (s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, 300); };
    var cssEscape = (window.CSS && CSS.escape) ? function (s) { return CSS.escape(s); } : function (s) { return String(s).replace(/[^a-zA-Z0-9_-]/g, function (c) { return "\\" + c; }); };
    var uniqueSelector = function (el) {
      try {
        if (el.id && document.querySelectorAll("#" + cssEscape(el.id)).length === 1) return "#" + cssEscape(el.id);
        var name = el.getAttribute && el.getAttribute("name");
        if (name) { var byName = el.tagName.toLowerCase() + "[name=" + JSON.stringify(name) + "]"; if (document.querySelectorAll(byName).length === 1) return byName; }
      } catch (e) {}
      var parts = [];
      var node = el;
      while (node && node.nodeType === 1 && parts.length < 6) {
        if (node.id) { parts.unshift("#" + cssEscape(node.id)); break; }
        var part = node.tagName.toLowerCase();
        var parent = node.parentElement;
        if (parent) {
          var same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; });
          if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
        }
        parts.unshift(part);
        node = node.parentElement;
      }
      return parts.join(" > ");
    };
    var labelText = function (node) {
      if (node.matches("input, select, textarea, button, script, style")) return "";
      var copy = node.cloneNode(true);
      copy.querySelectorAll("input, select, textarea, button, script, style").forEach(function (el) { el.remove(); });
      return copy.textContent;
    };
    var labelFor = function (el) {
      var label = "";
      try { if (el.id) { var l = document.querySelector("label[for=" + JSON.stringify(el.id) + "]"); if (l) label = labelText(l); } } catch (e) {}
      if (!label) { var wrap = el.closest ? el.closest("label") : null; if (wrap) label = labelText(wrap); }
      if (!label && el.getAttribute) label = el.getAttribute("aria-label") || "";
      if (!label && el.getAttribute && el.getAttribute("aria-labelledby")) {
        label = el.getAttribute("aria-labelledby").split(/\s+/).map(function (id) { var n = document.getElementById(id); return n ? labelText(n) : ""; }).join(" ");
      }
      return clip(label);
    };
    var attr = function (el, n) { return (el.getAttribute && el.getAttribute(n)) || null; };
    var typeOf = function (el) { return (attr(el, "type") || "").toLowerCase(); };
    var roleOf = function (el) {
      var explicit = attr(el, "role"); if (explicit) return explicit.toLowerCase();
      var tag = el.tagName.toLowerCase(), t = typeOf(el);
      if (tag === "select") return el.multiple ? "listbox" : "combobox";
      if (tag === "textarea") return "textbox";
      if (tag === "button") return "button";
      if (tag === "input") {
        if (["submit", "button", "reset", "image"].indexOf(t) >= 0) return "button";
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "range") return "slider";
        if (t === "number") return "spinbutton";
        return "textbox";
      }
      return tag;
    };
    var isSubmit = function (el) {
      var tag = el.tagName.toLowerCase(), t = typeOf(el);
      if (tag === "input") return t === "submit" || t === "image";
      if (tag === "button") return t === "" || t === "submit";
      return false;
    };
    var describeField = function (el) {
      var tag = el.tagName.toLowerCase(), t = typeOf(el);
      var info = {
        tag: tag,
        type: attr(el, "type"),
        name: attr(el, "name"),
        id: el.id || null,
        label: labelFor(el) || null,
        placeholder: attr(el, "placeholder"),
        required: !!(el.required || attr(el, "aria-required") === "true"),
        disabled: !!el.disabled,
        autocomplete: attr(el, "autocomplete"),
        valueLength: typeof el.value === "string" ? el.value.length : 0,
        selector: uniqueSelector(el),
        role: roleOf(el)
      };
      info.accessibleName = info.label || info.placeholder || info.name || "";
      info.ref = null;
      if (tag === "select" && el.options) info.options = Array.prototype.slice.call(el.options, 0, MAX_OPTIONS).map(function (o, index) {
        var label = clip(o.label);
        return { index: index, label: label && label !== clip(o.value) ? label : null, selected: !!o.selected };
      });
      if (t === "checkbox" || t === "radio") info.checked = !!el.checked;
      return info;
    };
    var describeSubmit = function (el) {
      return { tag: el.tagName.toLowerCase(), type: attr(el, "type"), label: clip(attr(el, "aria-label") || el.textContent || "") || null, submits: isSubmit(el), selector: uniqueSelector(el), ref: null };
    };
    var isFieldTag = function (el) {
      var tag = el.tagName.toLowerCase(), t = typeOf(el);
      if (tag === "select" || tag === "textarea") return true;
      if (tag === "input") return ["submit", "button", "reset", "image", "hidden"].indexOf(t) < 0;
      return false;
    };
    var isSubmitTag = function (el) {
      var tag = el.tagName.toLowerCase(), t = typeOf(el);
      if (tag === "button") return true;
      if (tag === "input") return ["submit", "image", "button", "reset"].indexOf(t) >= 0;
      return false;
    };
    var actionOrigin = function (form) {
      if (!form.hasAttribute("action")) return null;
      try { var u = new URL(form.action, document.baseURI); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch (e) { return null; }
    };
    var seenField = new Set(), seenSubmit = new Set();
    var forms = Array.prototype.map.call(document.forms, function (form, index) {
      var controls = Array.prototype.slice.call(form.elements);
      var fields = [], submits = [];
      controls.forEach(function (el) {
        if (isFieldTag(el)) { seenField.add(el); fields.push(describeField(el)); }
        else if (isSubmitTag(el)) { seenSubmit.add(el); submits.push(describeSubmit(el)); }
      });
      return { index: index, id: form.id || null, name: attr(form, "name"), action: actionOrigin(form), method: (attr(form, "method") || "get").toLowerCase(), fields: fields, submits: submits };
    });
    var standalone = [];
    Array.prototype.forEach.call(document.querySelectorAll("input, select, textarea"), function (el) {
      if (!seenField.has(el) && isFieldTag(el)) standalone.push(describeField(el));
    });
    return { forms: forms, standalone: standalone };
  }`;
  return `async page => {
  let ariaYaml = "";
  try { ariaYaml = await page.ariaSnapshot({ mode: "ai" }); } catch (e) {}
  const report = await page.evaluate(${pageFn});
  const refs = (${parseAriaRefs.toString()})(ariaYaml);
  return JSON.stringify((${attachAriaRefs.toString()})(report, refs));
}`;
}

/** Extract a run-code result (json mode), unwrapping the daemon's JSON envelope up to twice. */
export function extractRunResult(text: string): any {
  let raw: unknown;
  try { raw = JSON.parse(text).result; } catch { raw = text.match(/### Result\n([^\n]*)/)?.[1]; }
  let o: any = raw;
  for (let i = 0; i < 2 && typeof o === "string"; i++) { try { o = JSON.parse(o); } catch { break; } }
  return o;
}

/** Run `forms` on the session's live browser and return the merged report. */
export async function formsOnSession(opts: { socketRoot: string; session: string; cwd: string }): Promise<FormsReport> {
  const { isError, text } = await runCodeOnSession({ ...opts, code: buildFormsCode(), json: true });
  if (isError) throw new Error("forms: could not read the page");
  const report = extractRunResult(text);
  if (!Array.isArray(report?.forms) || !Array.isArray(report.standalone)) throw new Error("forms: the page returned no form data");
  return report;
}

// ---------------- trial (per-session submit guard) ----------------

/** Ordinary commands can overlap. Mode transitions and guarded commands need exclusive use
 * of the session through the browser action, including its preflight and cleanup. */
export class TrialActivity {
  private active = new Map<string, { count: number; exclusive: boolean }>();

  enter(session: string, exclusive: boolean): (() => void) | undefined {
    const current = this.active.get(session);
    if (current && (current.exclusive || exclusive)) return;
    const entry = current ?? { count: 0, exclusive };
    entry.count++;
    this.active.set(session, entry);
    return () => { if (--entry.count === 0) this.active.delete(session); };
  }
}

export type TrialAction = "on" | "off" | "status";

export const TRIAL_USAGE = `Usage: rech [--isolate=<name>] trial <on|off|status> [--offline]

Load a page in a disposable, server-registered managed profile, then run
'trial on --offline' (alias --block-network). The command puts the browser
context offline and checks that a fetch from the current page fails. The daemon
checks the probe again before guarded input. Use 'trial off' to restore the
network and remove this session's route.

Use synthetic inputs. Exclusive ownership of the browser context and containment
of all outgoing traffic remain unverified, including existing connections,
other browser targets and background activity.

Without --offline it is the lighter form-submit guard:

Toggle a per-session "trial" guard, for crawling and filling forms without
submitting them by accident. While it is on, this session refuses the actions that
can submit a form:
  - click / dblclick on a submit control (a submit button, input[type=submit|image])
  - press Enter (or Return) — it submits a single-field form
  - the --submit flag of 'type' and 'fill-secret' (it presses Enter)
Before each guarded action, the current frames must confirm installation of the
submit blocker. Page scripts and newly loaded documents are outside this guarantee.
A form trial can still send network requests. Use synthetic inputs for online trials.

Scope it to a named session so other sessions are unaffected:
  rech --isolate=crawl trial on
  rech --isolate=crawl fill '#email' ...       # allowed
  rech --isolate=crawl click '#submit'         # refused while on
  rech --isolate=crawl trial off`;

/** Validate the client-side `trial` argv (after -s= flags are removed). */
export function parseTrialArgs(args: string[]): { action: TrialAction; offline: boolean } {
  const rest = args.slice(1).filter(a => a !== "--help" && a !== "-h" && !a.startsWith("-s="));
  const offline = rest.some(a => a === "--offline" || a === "--block-network");
  const positionals = rest.filter(a => a !== "--offline" && a !== "--block-network");
  const action = (positionals[0] || (offline ? "on" : "status")).toLowerCase() as TrialAction;
  if (positionals.length > 1) throw new Error("trial takes one of: on, off, status");
  if (action !== "on" && action !== "off" && action !== "status") throw new Error(`trial: unknown action ${JSON.stringify(positionals[0])}; use on, off or status`);
  if (offline && action !== "on") throw new Error("--offline / --block-network only applies to `trial on`");
  return { action, offline };
}

export function trialWireArgs(req: { action: TrialAction; offline?: boolean }): string[] { return req.offline ? ["trial", "on", "--offline"] : ["trial", req.action]; }

export function parseTrialWire(args: string[]): { action: TrialAction; offline: boolean } {
  const offline = args.includes("--offline");
  const positionals = args.slice(1).filter(a => a !== "--offline");
  const action = positionals[0];
  if (args[0] !== "trial" || positionals.length !== 1 || (action !== "on" && action !== "off" && action !== "status") || (offline && action !== "on"))
    throw new Error("trial wire args must be [\"trial\", on|off|status] with an optional --offline on `on`");
  return { action: action as TrialAction, offline };
}

export type TrialState = { offline: boolean; pending?: boolean };

/** Restore browser state before clearing our record. With no recorded trial, off is a no-op. */
export async function restoreTrial(state: TrialState | undefined, removeBlocker: () => Promise<void>, restoreNetwork: () => Promise<void>): Promise<void> {
  if (!state) return;
  await removeBlocker();
  if (state.offline) await restoreNetwork();
}

/**
 * Apply a trial command to the map of sessions with the guard on, and describe the result. The map
 * lives in the daemon's memory (an ephemeral --isolate session dies with the daemon anyway), keyed
 * by the namespaced session id. `offline` marks the stronger network-isolation mode.
 */
export function applyTrialCommand(sessions: Map<string, TrialState>, session: string, action: TrialAction, offline = false): { message: string; offline: boolean } {
  if (action === "on") {
    sessions.set(session, { offline });
    return {
      message: offline
        ? "trial: ON + network isolation — the page is held offline; the current page passed its offline probe. fill/select/type stay usable. `trial off` restores the network."
        : "trial: ON — this session will refuse clicks on submit controls, Enter, and --submit until `trial off`",
      offline,
    };
  }
  if (action === "off") { sessions.delete(session); return { message: "trial: OFF — form submission and the network are allowed again in this session", offline: false }; }
  const st = sessions.get(session);
  return { message: st?.pending ? "trial: offline setup unconfirmed; run trial off to clean up" : st ? (st.offline ? "trial: ON (network isolation)" : "trial: ON") : "trial: OFF", offline: !!st?.offline };
}

export type TrialDecision =
  | { kind: "allow" }
  | { kind: "refuse"; reason: string }
  | { kind: "probe"; target: string };

const SUBMIT_KEY = /^(enter|return|numpadenter)$/i;
const OFF_HINT = "Turn the guard off to allow it: rech trial off";

/**
 * Decide what the trial guard does with a command, from the args alone. Returns `allow`, an
 * immediate `refuse`, or `probe` (click/dblclick — the target must be inspected in the browser to
 * see whether it is a submit control). `args` is the wire args with -s= flags already removed.
 */
export function trialDecision(on: boolean, args: string[]): TrialDecision {
  if (!on) return { kind: "allow" };
  const cmd = args[0];
  if (cmd === "press" || cmd === "keydown") {
    if (SUBMIT_KEY.test(args[1] || "")) return { kind: "refuse", reason: `trial mode is on: refusing to press ${args[1]} (it can submit a form). ${OFF_HINT}` };
    return { kind: "allow" };
  }
  if ((cmd === "type" || cmd === "fill-secret") && args.some(a => a === "--submit" || a === "--submit=true")) {
    return { kind: "refuse", reason: `trial mode is on: refusing ${cmd} --submit (it presses Enter after typing, which can submit). Drop --submit. ${OFF_HINT}` };
  }
  if (cmd === "click" || cmd === "dblclick") {
    const target = args.find((a, i) => i > 0 && !a.startsWith("-"));
    if (target) return { kind: "probe", target };
    return { kind: "refuse", reason: "trial: a click needs an identifiable target" };
  }
  return { kind: "allow" };
}

// Commands that interact with the page and could therefore trigger a form submission (directly or
// via a page event handler). Before any of these runs while trial is on, the submit-blocker is
// (re)installed on the session's page, so page JS calling form.submit()/requestSubmit() — or a
// native submit from an allowed click — is neutralized, not just the CLI action itself.
export const TRIAL_ACTION_COMMANDS = new Set(["click", "dblclick", "press", "keydown", "keyup", "type", "fill", "fill-secret", "select", "check", "uncheck", "hover"]);

// The page function installed on each frame. Idempotent: it adds a capturing submit listener and
// overrides HTMLFormElement.prototype.submit/requestSubmit ONCE, both gated on a live flag so
// `trial off` re-enables submission without a reload. It blocks every form-submission API:
//   - native submit (submit-button click, Enter) and requestSubmit() fire a cancelable submit event
//     → preventDefault + stopImmediatePropagation,
//   - form.submit() fires no event → the prototype override returns early.
// It cannot block a handler that issues a raw fetch()/XHR (that is not a form submission) — that is
// the documented residual gap.
const TRIAL_BLOCKER_FN = `function () {
  try {
    window.__rechTrialSubmitGuard = true;
    if (!window.__rechTrialGuardInstalled) {
      window.addEventListener("submit", function (e) { if (window.__rechTrialSubmitGuard) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
      var P = HTMLFormElement.prototype;
      var origSubmit = P.submit, origRequest = P.requestSubmit;
      P.submit = function () { if (window.__rechTrialSubmitGuard) return; return origSubmit.apply(this, arguments); };
      if (origRequest) P.requestSubmit = function () { if (window.__rechTrialSubmitGuard) return; return origRequest.apply(this, arguments); };
      window.__rechTrialGuardInstalled = true;
    }
    return true;
  } catch (e) { return false; }
}`;

/** run-code that (re)installs the submit-blocker on every frame of the session's page. */
export function buildTrialBlockerInstallCode(): string {
  return `async page => {
  const frames = page.frames();
  for (const frame of frames) { if (!(await frame.evaluate(${TRIAL_BLOCKER_FN}))) return false; }
  return frames.length > 0;
}`;
}

/** run-code that disarms the submit-blocker (flips the live flag off) on every frame. */
export function buildTrialBlockerUninstallCode(): string {
  return `async page => {
  for (const frame of page.frames()) await frame.evaluate(() => { window.__rechTrialSubmitGuard = false; });
  return true;
}`;
}

type SessionSocket = { socketRoot: string; session: string; cwd: string };

async function setTrialBlocker(opts: SessionSocket, code: string): Promise<void> {
  const reply = await runCodeOnSession({ ...opts, code, json: true, timeoutMs: 10_000 });
  if (reply.isError || extractRunResult(reply.text) !== true) throw new Error("trial: could not confirm form guard state");
}

export function installTrialBlocker(opts: SessionSocket): Promise<void> {
  return setTrialBlocker(opts, buildTrialBlockerInstallCode());
}

export function uninstallTrialBlocker(opts: SessionSocket): Promise<void> {
  return setTrialBlocker(opts, buildTrialBlockerUninstallCode());
}

// ---------------- trial --offline (network isolation) ----------------
// Navigation commands refused while network isolation is on (you load the page first, then isolate).
export const NAVIGATION_COMMANDS = new Set(["open", "goto", "reload", "go-back", "go-forward", "tab-new"]);

/** Only server-resolved managed profile settings qualify for an offline trial. */
export function offlineContextAllowed(env: Record<string, string | undefined>): boolean {
  return !!env.PLAYWRIGHT_MCP_LOAD_EXTENSION && env.PLAYWRIGHT_MCP_LOAD_EXTENSION.trim() !== "";
}

/** Keep routing ownership on the Playwright object, outside the browser document. */
export function buildOfflineEnableCode(session: string): string {
  return `async page => {
  const context = page.context();
  const key = Symbol.for("rechrome.trial.offline");
  let state = context[key];
  if (context.pages().length !== 1 || (state && (state.session !== ${JSON.stringify(session)} || state.page !== page))) return JSON.stringify({ refused: true });
  if (!state) {
    state = { session: ${JSON.stringify(session)}, page, abort: route => route.abort(), routed: false };
    context[key] = state;
  }
  await context.setOffline(true);
  if (!state.routed) {
    await page.route("**/*", state.abort);
    state.routed = true;
  }
  const confirmed = await page.evaluate(() => fetch("/__rech_offline_probe__", { cache: "no-store" }).then(() => false, () => true));
  return JSON.stringify({ confirmed });
}`;
}

export function buildOfflineDisableCode(session: string): string {
  return `async page => {
  const context = page.context();
  const key = Symbol.for("rechrome.trial.offline");
  const state = context[key];
  if (!state || state.session !== ${JSON.stringify(session)}) return false;
  if (state.routed) { await state.page.unroute("**/*", state.abort); state.routed = false; }
  await context.setOffline(false);
  delete context[key];
  return true;
}`;
}

/** A refused preflight made no change. A lost acknowledgement may require cleanup. */
export async function enableOffline(opts: SessionSocket): Promise<"confirmed" | "refused" | "unconfirmed"> {
  const reply = await runCodeOnSession({ ...opts, code: buildOfflineEnableCode(opts.session), json: true, timeoutMs: 15_000 });
  const result = !reply.isError && extractRunResult(reply.text);
  if (result?.refused === true) return "refused";
  return result?.confirmed === true ? "confirmed" : "unconfirmed";
}

/** Restore the session's network only after the browser acknowledges cleanup. */
export async function disableOffline(opts: { socketRoot: string; session: string; cwd: string }): Promise<void> {
  const reply = await runCodeOnSession({ ...opts, code: buildOfflineDisableCode(opts.session), json: true, timeoutMs: 10_000 });
  if (reply.isError || extractRunResult(reply.text) !== true) throw new Error("trial: could not confirm network restoration");
}

export type SubmitProbe = { tag?: string; type?: string | null; inForm?: boolean; formHasOneTextField?: boolean };

/** Would clicking this control submit a form? Pure classification of what the probe reads. */
export function classifySubmitControl(info: SubmitProbe | null | undefined): boolean {
  if (!info) return false;
  const tag = (info.tag || "").toLowerCase();
  const type = (info.type || "").toLowerCase();
  if (tag === "input") return type === "submit" || type === "image";
  if (tag === "button") return (type === "" || type === "submit") && !!info.inForm;
  return false;
}

/** run-code that resolves a click target and reports what the guard needs to classify it. */
export function buildSubmitProbeCode(target: string): string {
  const locator = /^(f\d+)?e\d+$/.test(target) ? `page.locator(${JSON.stringify(`aria-ref=${target}`)})` : `page.locator(${JSON.stringify(target)})`;
  return `async page => {
  const el = await ${locator}.elementHandle({ timeout: 5000 });
  if (!el) return JSON.stringify({ tag: null });
  try {
    return JSON.stringify(await el.evaluate(e => {
      const control = e.closest("button, input") || e;
      return { tag: control.tagName.toLowerCase(), type: control.type || null, inForm: !!control.form };
    }));
  } finally { await el.dispose().catch(() => {}); }
}`;
}

/** Inspect a click/dblclick target on the live session and decide whether the trial guard blocks it. */
export async function probeSubmitControl(opts: { socketRoot: string; session: string; cwd: string }, target: string): Promise<{ submits: boolean; info: SubmitProbe | null }> {
  const { isError, text } = await runCodeOnSession({ ...opts, code: buildSubmitProbeCode(target), json: true });
  if (isError) throw new Error("trial: could not inspect the click target");
  const info = extractRunResult(text) as SubmitProbe | null;
  if (!info?.tag) throw new Error("trial: could not identify the click target");
  return { submits: classifySubmitControl(info), info };
}
