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
  options?: { value: string; label: string; selected: boolean }[];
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

export const FORMS_USAGE = `Usage: rech forms

Read-only. Prints JSON describing every <form> on the current page and the form
controls that belong to no form (under "standalone"):

  - each field: tag, type, name, id, label, placeholder, required, disabled,
    autocomplete, the current value's LENGTH only (never the value), select
    options, a role, and a "selector" you can pass straight to fill / fill-secret
    / click. When the field also appears in the page's accessibility snapshot, its
    aria "ref" (the eNN id 'rech snapshot' shows) is filled in too.
  - each form's submit controls, each flagged whether a click would submit.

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

/** Normalize an accessible name for comparison: collapse whitespace, lowercase. */
const normName = (s: string | null | undefined): string => (s || "").replace(/\s+/g, " ").trim().toLowerCase();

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
    var labelFor = function (el) {
      var label = "";
      try { if (el.id) { var l = document.querySelector("label[for=" + JSON.stringify(el.id) + "]"); if (l) label = l.textContent; } } catch (e) {}
      if (!label) { var wrap = el.closest ? el.closest("label") : null; if (wrap) label = wrap.textContent; }
      if (!label && el.getAttribute) label = el.getAttribute("aria-label") || "";
      if (!label && el.getAttribute && el.getAttribute("aria-labelledby")) {
        label = el.getAttribute("aria-labelledby").split(/\s+/).map(function (id) { var n = document.getElementById(id); return n ? n.textContent : ""; }).join(" ");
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
      if (tag === "select" && el.options) info.options = Array.prototype.slice.call(el.options, 0, MAX_OPTIONS).map(function (o) { return { value: o.value, label: clip(o.textContent), selected: !!o.selected }; });
      if (t === "checkbox" || t === "radio") info.checked = !!el.checked;
      return info;
    };
    var describeSubmit = function (el) {
      return { tag: el.tagName.toLowerCase(), type: attr(el, "type"), label: clip(el.value || el.textContent || attr(el, "aria-label") || "") || null, submits: isSubmit(el), selector: uniqueSelector(el), ref: null };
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
    var seenField = new Set(), seenSubmit = new Set();
    var forms = Array.prototype.map.call(document.forms, function (form, index) {
      var controls = Array.prototype.slice.call(form.elements);
      var fields = [], submits = [];
      controls.forEach(function (el) {
        if (isFieldTag(el)) { seenField.add(el); fields.push(describeField(el)); }
        else if (isSubmitTag(el)) { seenSubmit.add(el); submits.push(describeSubmit(el)); }
      });
      return { index: index, id: form.id || null, name: attr(form, "name"), action: form.getAttribute ? form.getAttribute("action") : null, method: (attr(form, "method") || "get").toLowerCase(), fields: fields, submits: submits };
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
  return JSON.stringify({ ariaYaml, forms: report });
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
  if (isError) throw new Error((text.match(/[^\n]*(?:refused|Error)[^\n]*/)?.[0] || text.trim().split("\n")[0] || "forms: could not read the page").slice(0, 300));
  const o = extractRunResult(text);
  if (!o || typeof o !== "object" || !Array.isArray(o.forms?.forms)) throw new Error("forms: the page returned no form data");
  const report: FormsReport = { forms: o.forms.forms, standalone: Array.isArray(o.forms.standalone) ? o.forms.standalone : [] };
  attachAriaRefs(report, parseAriaRefs(typeof o.ariaYaml === "string" ? o.ariaYaml : ""));
  return report;
}

// ---------------- trial (per-session submit guard) ----------------

export type TrialAction = "on" | "off" | "status";

export const TRIAL_USAGE = `Usage: rech [--isolate=<name>] trial <on|off|status> [--offline]

--offline (alias --block-network) is the stronger mode: load the page first, then
'trial on --offline' holds the browser context offline and confirms it before the
session is armed. While on, EVERY request fails at the network layer — navigations
(link clicks, location changes), iframe loads, fetch, XHR, sendBeacon, WebSocket
and form submits — so nothing leaves. Navigation commands are refused; fill/select/
type stay usable (and are refused until isolation is confirmed). 'trial off'
restores the network.

Without --offline it is the lighter form-submit guard:

Toggle a per-session "trial" guard, for crawling and filling forms without
submitting them by accident. While it is on, this session refuses the actions that
can submit a form:
  - click / dblclick on a submit control (a submit button, input[type=submit|image])
  - press Enter (or Return) — it submits a single-field form
  - the --submit flag of 'type' and 'fill-secret' (it presses Enter)
It also arms an in-page blocker, so page JS calling form.submit()/requestSubmit()
(e.g. from a custom button or a change handler) and native submits are neutralized
too. It cannot stop a handler that sends a raw fetch()/XHR — that is not a form
submission; keep production trial-filling off where that is a concern.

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

export type TrialState = { offline: boolean };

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
        ? "trial: ON + network isolation — the page is held offline; navigations, fetch/XHR/sendBeacon/WebSocket, iframe loads and form submits are blocked. fill/select/type stay usable. `trial off` restores the network."
        : "trial: ON — this session will refuse clicks on submit controls, Enter, and --submit until `trial off`",
      offline,
    };
  }
  if (action === "off") { sessions.delete(session); return { message: "trial: OFF — form submission and the network are allowed again in this session", offline: false }; }
  const st = sessions.get(session);
  return { message: st ? (st.offline ? "trial: ON (network isolation)" : "trial: ON") : "trial: OFF", offline: !!st?.offline };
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
    return { kind: "allow" };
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
      window.__rechTrialGuardInstalled = true;
      window.addEventListener("submit", function (e) { if (window.__rechTrialSubmitGuard) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
      var P = HTMLFormElement.prototype;
      var origSubmit = P.submit, origRequest = P.requestSubmit;
      P.submit = function () { if (window.__rechTrialSubmitGuard) return; return origSubmit.apply(this, arguments); };
      if (origRequest) P.requestSubmit = function () { if (window.__rechTrialSubmitGuard) return; return origRequest.apply(this, arguments); };
    }
    return true;
  } catch (e) { return false; }
}`;

/** run-code that (re)installs the submit-blocker on every frame of the session's page. */
export function buildTrialBlockerInstallCode(): string {
  return `async page => {
  for (const f of page.frames()) { try { await f.evaluate(${TRIAL_BLOCKER_FN}); } catch (e) {} }
  return "ok";
}`;
}

/** run-code that disarms the submit-blocker (flips the live flag off) on every frame. */
export function buildTrialBlockerUninstallCode(): string {
  return `async page => {
  for (const f of page.frames()) { try { await f.evaluate(() => { window.__rechTrialSubmitGuard = false; return true; }); } catch (e) {} }
  return "ok";
}`;
}

/** Best-effort: arm the submit-blocker on the session's page before an action runs. */
export async function installTrialBlocker(opts: { socketRoot: string; session: string; cwd: string }): Promise<void> {
  try { await runCodeOnSession({ ...opts, code: buildTrialBlockerInstallCode(), json: true, timeoutMs: 10_000 }); } catch { /* no page yet / can't reach: nothing to submit */ }
}

/** Best-effort: disarm the submit-blocker when trial is turned off. */
export async function uninstallTrialBlocker(opts: { socketRoot: string; session: string; cwd: string }): Promise<void> {
  try { await runCodeOnSession({ ...opts, code: buildTrialBlockerUninstallCode(), json: true, timeoutMs: 10_000 }); } catch { /* best-effort */ }
}

// ---------------- trial --offline (network isolation) ----------------
//
// The stronger mode holds the browser context offline (Playwright setOffline → CDP network-offline),
// which fails EVERY request at the network layer regardless of page JS: navigations (link clicks,
// location changes), iframe loads, fetch, XHR, sendBeacon, WebSocket and form submits. The daemon
// turns it on only AFTER a page is loaded and CONFIRMS it (a probe fetch must reject) before the
// session is marked isolated; input stays refused until that confirmation holds.

// Navigation commands refused while network isolation is on (you load the page first, then isolate).
export const NAVIGATION_COMMANDS = new Set(["open", "goto", "reload", "go-back", "go-forward", "tab-new"]);

/**
 * `--offline` holds the whole browser CONTEXT offline, so it must only ever run in a DEDICATED
 * browser the daemon launches itself (a managed / provisioned profile) — never when the session
 * drives the user's shared real Chrome via the extension, where it would take their other tabs
 * offline too.
 *
 * The reliable signal is `loadExtension`: the daemon only sets it for a managed launch (it re-adds
 * --load-extension and forces a fresh Chromium with its own user-data-dir). The user's real Chrome
 * already has the extension installed, so its profiles never carry loadExtension — and note that a
 * real-Chrome profile's user-data-dir IS set (to the real Chrome dir), so user-data-dir alone does
 * NOT distinguish the two. A set loadExtension means a separate browser process this session owns,
 * so the offline switch cannot reach the user's Chrome.
 */
export function offlineContextAllowed(env: Record<string, string | undefined>): boolean {
  return !!env.PLAYWRIGHT_MCP_LOAD_EXTENSION && env.PLAYWRIGHT_MCP_LOAD_EXTENSION.trim() !== "";
}

/**
 * run-code: isolate the page from the network two ways, then confirm by proving a fetch now rejects.
 *  - context.setOffline(true): CDP network-offline — reliably kills WebSocket and existing-frame traffic.
 *  - page.route("**\/*", abort): intercepts every HTTP(S) request from the page AND its subframes,
 *    which also stops a dynamically-added iframe's load that setOffline alone can miss.
 * Both are re-applied idempotently (unroute first), so re-confirming before each input is safe.
 */
export function buildOfflineEnableCode(): string {
  return `async page => {
  await page.context().setOffline(true);
  try { await page.unroute("**/*"); } catch (e) {}
  await page.route("**/*", route => { try { route.abort(); } catch (e) {} });
  let confirmed = false;
  try { confirmed = await page.evaluate(() => fetch("/__rech_offline_probe__", { cache: "no-store" }).then(() => false, () => true)); } catch (e) { confirmed = false; }
  return JSON.stringify({ confirmed });
}`;
}

/** run-code: restore the page/context network (remove the route, go back online). */
export function buildOfflineDisableCode(): string {
  return `async page => { try { await page.unroute("**/*"); } catch (e) {} await page.context().setOffline(false); return "ok"; }`;
}

/** Enable network isolation on the session and confirm it (a fetch must reject). Returns confirmed. */
export async function enableOffline(opts: { socketRoot: string; session: string; cwd: string }): Promise<boolean> {
  const { isError, text } = await runCodeOnSession({ ...opts, code: buildOfflineEnableCode(), json: true, timeoutMs: 15_000 });
  if (isError) return false;
  const o = extractRunResult(text);
  return !!(o && o.confirmed === true);
}

/** Restore the session's network when trial is turned off (best-effort). */
export async function disableOffline(opts: { socketRoot: string; session: string; cwd: string }): Promise<void> {
  try { await runCodeOnSession({ ...opts, code: buildOfflineDisableCode(), json: true, timeoutMs: 10_000 }); } catch { /* best-effort */ }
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
      const form = e.form || (e.closest ? e.closest("form") : null);
      return { tag: e.tagName ? e.tagName.toLowerCase() : null, type: (e.getAttribute && e.getAttribute("type")) || null, inForm: !!form };
    }));
  } finally { await el.dispose().catch(() => {}); }
}`;
}

/** Inspect a click/dblclick target on the live session and decide whether the trial guard blocks it. */
export async function probeSubmitControl(opts: { socketRoot: string; session: string; cwd: string }, target: string): Promise<{ submits: boolean; info: SubmitProbe | null }> {
  const { isError, text } = await runCodeOnSession({ ...opts, code: buildSubmitProbeCode(target), json: true });
  if (isError) return { submits: false, info: null }; // can't resolve the target: let the click itself fail
  const info = extractRunResult(text) as SubmitProbe | null;
  return { submits: classifySubmitControl(info), info };
}
