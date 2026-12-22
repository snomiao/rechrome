// Closing the tabs a browser session drives, and reaping idle sessions (issue #183).
//
// In extension mode a session drives tabs in the user's own Chrome, in its own tab group. Ending
// the session (`rech close`, `rech session close`, the idle reaper, a revoked share) only drops the
// relay connection: the extension then ungroups those tabs and leaves them open, each with its
// renderer, and nothing owns them any more. Over days of automated runs they pile up.
//
// So before a session ends, the daemon closes the tabs it drives, over the session's live socket:
// first every other tab with page.close() (Target.closeTarget, chrome.tabs.remove in the
// extension), then the current one with the CLI's own tab-close. Closing the last tab ends the
// session (the extension disconnects once it has no tab left), so it goes last. A session only
// sees the tabs in its own group, never the user's other tabs.

import { daemonSessionSockets, sessionSocketCandidates, socketRequest } from "./fill-secret.ts";

/**
 * RECH_CLOSE_TABS: what ending a session does to its tabs.
 *   auto (default)  close them all; off macOS keep the last one (blanked) when no other session
 *                   on the same Chrome holds a window open, since there closing Chrome's last
 *                   window quits it
 *   all             always close them all
 *   keep-last       always keep the last one, blanked
 *   off             leave them open (the behavior before #183)
 */
export type TabPolicy = "auto" | "all" | "keep-last" | "off";

export function tabPolicy(value: string | undefined = process.env.RECH_CLOSE_TABS): TabPolicy {
  const v = value?.trim().toLowerCase();
  return v === "all" || v === "keep-last" || v === "off" ? v : "auto";
}

/**
 * Whether to keep the session's last tab open. A session can't see the user's other tabs, so it
 * can't tell whether its tabs are all that's left in Chrome. On macOS that doesn't matter: Chrome
 * keeps running with no window. On Windows and Linux closing the last window quits Chrome, so the
 * last tab stays (on about:blank) unless another live session on the same Chrome holds a window.
 */
export function keepLastTab(o: { policy: TabPolicy; platform: string; otherLiveOnSameBrowser: boolean }): boolean {
  if (o.policy === "keep-last") return true;
  if (o.policy === "all" || o.policy === "off") return false;
  return o.platform !== "darwin" && !o.otherLiveOnSameBrowser;
}

export type CloseTabsOptions = {
  /** Keep the current tab (navigated to about:blank) when it would be the session's last. */
  keepLast?: boolean;
  /** For idle reaping: leave a tab the user is looking at (document.visibilityState "visible"). */
  skipVisible?: boolean;
};

/** What the run-code below reports; `current` is what to do with the tab it ran on. */
export type CloseTabsResult = { total: number; closed: number; failed: number; visible: number; current: "close" | "visible" | "blank" };

export type CloseTabsReport = {
  /** Tabs the session had. */
  total: number;
  closed: number;
  /** Tabs that didn't close in time (a hung page). */
  failed: number;
  /** Tabs left open because the user is looking at them (skipVisible). */
  visible: number;
  /** The last tab was kept, on about:blank (keepLast). */
  blanked: boolean;
  /** The session is gone: no live browser, or its last tab closed. */
  ended: boolean;
};

/**
 * The run-code function: close every tab of the session except the one it runs on, and say what
 * to do with that one. Runs in the cliDaemon's vm, which has `page` and no timers: page.waitForTimeout
 * bounds each step, and always resolves, so a hung page can't stall the run or leave an unhandled
 * rejection behind in the daemon.
 */
export function buildCloseTabsCode(opts: CloseTabsOptions = {}): string {
  const o = JSON.stringify({ keepLast: !!opts.keepLast, skipVisible: !!opts.skipVisible });
  return `async page => {
  const opts = ${o};
  const TIMEOUT = {};
  const within = (promise, ms) => Promise.race([promise, page.waitForTimeout(ms).then(() => TIMEOUT, () => TIMEOUT)]);
  const isVisible = async p => {
    if (!opts.skipVisible) return false;
    try { return (await within(p.evaluate(() => document.visibilityState), 2000)) === "visible"; } catch { return false; }
  };
  const pages = page.context().pages();
  let closed = 0, failed = 0, visible = 0;
  for (const p of pages) {
    if (p === page || p.isClosed()) continue;
    if (await isVisible(p)) { visible++; continue; }
    try { if ((await within(p.close(), 5000)) === TIMEOUT) failed++; else closed++; } catch { failed++; }
  }
  let current = "close";
  if (await isVisible(page)) current = "visible";
  else if (opts.keepLast && visible + failed === 0) {
    current = "blank";
    if (page.url() !== "about:blank") { try { await within(page.goto("about:blank"), 10000); } catch {} }
  }
  return { total: pages.length, closed, failed, visible, current };
}`;
}

/** The run-code reply, as the cliDaemon sends it with `json: true` (the result may be JSON in JSON). */
export function parseCloseTabsResult(text: string): CloseTabsResult | undefined {
  let out: any = text;
  try { const parsed = JSON.parse(text); out = parsed && typeof parsed === "object" && "result" in parsed ? parsed.result : parsed; }
  catch { out = text.match(/### Result\n([^\n]*)/)?.[1]; }
  for (let i = 0; i < 3 && typeof out === "string"; i++) { try { out = JSON.parse(out); } catch { return undefined; } }
  if (!out || typeof out !== "object") return undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const current = out.current === "visible" || out.current === "blank" ? out.current : "close";
  return { total: n(out.total), closed: n(out.closed), failed: n(out.failed), visible: n(out.visible), current };
}

type SessionTarget = { socketRoot: string; session: string; cwd: string };

/**
 * One CLI command on the session's live cliDaemon. `ended` when there is no live browser: no
 * socket, only stale ones, or the daemon hung up mid-command (closing a session's last tab ends
 * it before it answers). A timeout is an error: the session is there but not answering.
 */
export async function runOnSession(target: SessionTarget, args: string[], opts: { json?: boolean; timeoutMs?: number } = {}): Promise<{ ended: true } | { ended: false; isError: boolean; text: string }> {
  const candidates = [...new Set([...sessionSocketCandidates(target.socketRoot, target.session), ...daemonSessionSockets(target.session)])];
  let failure: unknown;
  for (const path of candidates) {
    let reply: { result?: any; error?: string };
    try {
      reply = await socketRequest(path, "run", { args: { _: args }, cwd: target.cwd, ...(opts.json ? { json: true } : {}) }, opts.timeoutMs);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK") continue; // stale: try the next one
      if (e instanceof Error && e.message === "cliDaemon closed the connection") return { ended: true };
      failure = e;
      continue;
    }
    if (reply.error) return { ended: false, isError: true, text: reply.error };
    const r = reply.result;
    return { ended: false, isError: !!r?.isError, text: typeof r === "string" ? r : typeof r?.text === "string" ? r.text : "" };
  }
  if (failure) throw failure instanceof Error ? failure : new Error(String(failure));
  return { ended: true };
}

/**
 * Close the tabs this session drives (see the top of this file). Never throws for a session
 * that is already gone; throws when the session is there but doesn't answer, so the caller can
 * say its tabs may be left open.
 */
export async function closeSessionTabs(target: SessionTarget & CloseTabsOptions & { timeoutMs?: number }): Promise<CloseTabsReport> {
  const report: CloseTabsReport = { total: 0, closed: 0, failed: 0, visible: 0, blanked: false, ended: false };
  const timeoutMs = target.timeoutMs ?? 30_000;
  const first = await runOnSession(target, ["run-code", buildCloseTabsCode(target)], { json: true, timeoutMs });
  if (first.ended) return { ...report, ended: true };
  if (first.isError) throw new Error(`could not close this session's tabs: ${first.text.trim().split("\n")[0]}`);
  const r = parseCloseTabsResult(first.text);
  if (!r) throw new Error("could not close this session's tabs: the session gave no answer");
  Object.assign(report, { total: r.total, closed: r.closed, failed: r.failed, visible: r.visible });
  if (r.current === "visible") return { ...report, visible: report.visible + 1 };
  if (r.current === "blank") return { ...report, blanked: true };
  // The tab it ran on: the CLI's tab-close, which leaves the session's bookkeeping right and,
  // unlike a run-code that closes its own page, doesn't need to answer from a closed tab.
  const last = await runOnSession(target, ["tab-close"], { timeoutMs });
  if (last.ended || !last.isError) report.closed++;
  else report.failed++;
  report.ended = last.ended || report.closed === report.total;
  return report;
}

/** "closed 3 tabs", "closed 1 tab, kept 1 on about:blank", for log lines and the CLI. */
export function describeCloseTabs(r: CloseTabsReport): string {
  const tabs = (n: number) => `${n} tab${n === 1 ? "" : "s"}`;
  const parts = [`closed ${tabs(r.closed)}`];
  if (r.blanked) parts.push("kept the last one on about:blank");
  if (r.visible) parts.push(`left ${tabs(r.visible)} the user is looking at`);
  if (r.failed) parts.push(`${tabs(r.failed)} did not close`);
  return parts.join(", ");
}

// ---------- which sessions are rech's, and live ----------

/**
 * The session a cliDaemon socket belongs to: `<16-hex workspace hash>-<session>.sock`, or an
 * older CLI's `<session>.sock`. (A rech session id starts with 8 hex digits and a dash or ends,
 * so a 16-hex-digit prefix can only be the workspace hash.)
 */
export function sessionOfSocket(name: string): string | undefined {
  if (!name.endsWith(".sock")) return undefined;
  const base = name.slice(0, -5);
  const hashed = /^[0-9a-f]{16}-(.+)$/.exec(base);
  return hashed ? hashed[1] : base || undefined;
}

/** A session the daemon made: `<8-hex client id>` or `<8-hex client id>-<name>`. The sockets
 * directory is shared with any other playwright-cli use on the machine; those are never touched. */
export function isRechSession(session: string): boolean {
  return /^[0-9a-f]{8}(?:-[A-Za-z0-9_-]{1,64})?$/.test(session);
}

/** The name a client gave the session (`-s=<name>`), or "default". */
export function sessionDisplayName(session: string): string {
  const i = session.indexOf("-");
  return i < 0 ? "default" : session.slice(i + 1);
}

// ---------- idle TTLs ----------

/**
 * A TTL from the environment: milliseconds, or a duration like 90s, 15m, 24h, 2d. 0, "off" or
 * "never" turn reaping off. Anything else falls back to the default.
 */
export function envDurationMs(value: string | undefined, fallback: number): number {
  const t = value?.trim().toLowerCase();
  if (!t) return fallback;
  if (t === "off" || t === "never" || t === "none") return 0;
  if (/^\d+$/.test(t)) return Number(t);
  try { return parseDurationMs(t); } catch { return fallback; }
}

/** "90s", "15m", "1h", "2d", or "0". Throws on anything else. */
export function parseDurationMs(text: string): number {
  const t = text.trim().toLowerCase();
  if (t === "0") return 0;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|min|h|d)$/.exec(t);
  if (!m) throw new Error(`Durations look like 90s, 15m, 1h or 2d (got "${text}")`);
  return Math.round(Number(m[1]) * { s: 1_000, m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s"]);
}

/** Bare `--isolate` sessions are throwaway: closed after 15 idle minutes (RECH_ISOLATE_TTL_MS). */
export const ISO_SESSION_TTL_DEFAULT_MS = 15 * 60_000;
/**
 * Every other session (default, -s=<name>, --isolate=<name>) is kept until closed, as documented:
 * reaping it is opt-in (RECH_SESSION_TTL=24h on the daemon). `rech session prune` closes idle ones.
 */
export const SESSION_TTL_DEFAULT_MS = 0;

/**
 * Sessions idle past their TTL, oldest first. `ttlOf` returns 0 for "never"; `busy` skips a
 * session with a command or a recording running.
 */
export function idleSessions(activity: ReadonlyMap<string, number>, now: number, ttlOf: (session: string) => number, busy: (session: string) => boolean = () => false): string[] {
  return [...activity]
    .filter(([session, last]) => { const ttl = ttlOf(session); return ttl > 0 && now - last >= ttl && !busy(session); })
    .sort((a, b) => a[1] - b[1])
    .map(([session]) => session);
}

// ---------- non-focus-stealing tab control (open --bg, tab-select, focus) ----------

export const FOCUS_USAGE = `Usage: rech focus [index]
  Bring the current tab (or the tab at <index>, 0-based) to the foreground via bringToFront().
  When <index> is given, Playwright's active target tab also switches to <index>.`;

/**
 * Strip `--bg` / `--background` from `open` or `tab-new` args (stopping at `--`).
 * Keeps all other flags and positionals intact so downstream CLIs never see unknown flags.
 */
export function extractBackgroundFlag(args: readonly string[]): { args: string[]; background: boolean } {
  const out: string[] = [];
  let background = false;
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") literal = true;
    if (!literal && i > 0 && (a === "--bg" || a === "--background")) {
      background = true;
      continue;
    }
    out.push(a);
  }
  return { args: out, background };
}

/**
 * Parse `tab-select <index> [--json]` when invoked with a concrete tab index.
 * Returns undefined for `--help` or malformed invocations so playwright-cli handles usage/errors.
 */
export function parseTabSelectArgs(args: readonly string[]): { index: number; json: boolean } | undefined {
  if (args[0] !== "tab-select") return undefined;
  let indexStr: string | undefined;
  let json = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") return undefined;
    if (a === "--json") { json = true; continue; }
    if (a.startsWith("-")) return undefined;
    if (indexStr !== undefined) return undefined;
    indexStr = a;
  }
  if (!indexStr || !/^\d+$/.test(indexStr)) return undefined;
  const index = Number(indexStr);
  if (!Number.isSafeInteger(index)) return undefined;
  return { index, json };
}

/** Parse `focus [index]`. Throws a usage error on unknown flags or invalid indices. */
export function parseFocusArgs(args: readonly string[]): { index?: number } {
  if (args[0] !== "focus") throw new Error("Expected focus");
  let index: number | undefined;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (/^-\d+$/.test(a)) throw new Error(`focus: tab index must be a non-negative integer (got "${a}")`);
    if (a.startsWith("-")) throw new Error(`focus: unknown option "${a}"`);
    if (index !== undefined) throw new Error(`focus: unexpected argument "${a}"`);
    if (!/^\d+$/.test(a)) throw new Error(`focus: tab index must be a non-negative integer (got "${a}")`);
    const parsed = Number(a);
    if (!Number.isSafeInteger(parsed)) throw new Error(`focus: tab index out of range (got "${a}")`);
    index = parsed;
  }
  return { index };
}

export type TabSummary = { index: number; current: boolean; url: string; title: string };

export type BackgroundOpenResult = {
  targetId: string | null;
  index: number;
  url: string;
  tabs: TabSummary[];
};

export type FocusTabResult = {
  index: number;
  url: string;
  title: string;
};

/** Unwrap the JSON payload returned by cliDaemon's `run-code --json`. */
function unwrapRunCodeJson(text: string): unknown {
  let out: unknown = text;
  try {
    const parsed = JSON.parse(text);
    out = parsed && typeof parsed === "object" && "result" in parsed ? (parsed as { result: unknown }).result : parsed;
  } catch {
    out = text.match(/### Result\n([^\n]*)/)?.[1];
  }
  for (let i = 0; i < 3 && typeof out === "string"; i++) {
    try { out = JSON.parse(out); } catch { return undefined; }
  }
  return out;
}

/**
 * Run-code snippet that opens a new tab in the background via CDP
 * `Target.createTarget({ url, background: true })` without activating it or changing
 * Playwright's currently selected tab. Uses `browser.newBrowserCDPSession()` with a
 * fallback to `context.newCDPSession(page)`.
 */
export function buildOpenBackgroundTabCode(url: string): string {
  const targetUrl = JSON.stringify(url || "about:blank");
  return `async page => {
  const url = ${targetUrl};
  const ctx = page.context();
  const before = new Set(ctx.pages());
  let browserContextId;
  try {
    const pageCdp = await ctx.newCDPSession(page);
    try {
      const info = await pageCdp.send("Target.getTargetInfo");
      if (info && info.targetInfo && typeof info.targetInfo.browserContextId === "string" && info.targetInfo.browserContextId) {
        browserContextId = info.targetInfo.browserContextId;
      }
    } finally {
      await pageCdp.detach().catch(() => {});
    }
  } catch {}
  const browser = typeof ctx.browser === "function" ? ctx.browser() : null;
  const cdp = browser && typeof browser.newBrowserCDPSession === "function"
    ? await browser.newBrowserCDPSession()
    : await ctx.newCDPSession(page);
  let targetId = null;
  try {
    const params = browserContextId ? { url, background: true, browserContextId } : { url, background: true };
    let res;
    try {
      res = await cdp.send("Target.createTarget", params);
    } catch (err) {
      if (!browserContextId) throw err;
      res = await cdp.send("Target.createTarget", { url, background: true });
    }
    targetId = res && typeof res.targetId === "string" ? res.targetId : null;
  } finally {
    await cdp.detach().catch(() => {});
  }
  let created = null;
  for (let i = 0; i < 40; i++) {
    const pages = ctx.pages();
    created = pages.find(p => !before.has(p)) || null;
    if (created) break;
    await page.waitForTimeout(50);
  }
  const pages = ctx.pages();
  const index = created ? pages.indexOf(created) : Math.max(0, pages.length - 1);
  const tabs = await Promise.all(pages.map(async (p, i) => ({
    index: i,
    current: p === page,
    url: p.url(),
    title: await p.title().catch(() => ""),
  })));
  return { targetId, index, url: created ? created.url() : url, tabs };
}`;
}

export function parseBackgroundOpenResult(text: string): BackgroundOpenResult | undefined {
  const out = unwrapRunCodeJson(text);
  if (!out || typeof out !== "object") return undefined;
  const o = out as Record<string, unknown>;
  const index = typeof o.index === "number" && Number.isFinite(o.index) && o.index >= 0 ? o.index : 0;
  const url = typeof o.url === "string" ? o.url : "about:blank";
  const targetId = typeof o.targetId === "string" ? o.targetId : null;
  const rawTabs = Array.isArray(o.tabs) ? o.tabs : [];
  const tabs: TabSummary[] = rawTabs.flatMap((t, i) => {
    if (!t || typeof t !== "object") return [];
    const r = t as Record<string, unknown>;
    return [{
      index: typeof r.index === "number" && Number.isFinite(r.index) ? r.index : i,
      current: Boolean(r.current),
      url: typeof r.url === "string" ? r.url : "",
      title: typeof r.title === "string" ? r.title : "",
    }];
  });
  return { targetId, index, url, tabs };
}

export function formatTabsMarkdown(tabs: readonly TabSummary[]): string {
  const lines = ["### Open tabs"];
  for (const t of tabs) {
    const cur = t.current ? "(current) " : "";
    const label = t.title || t.url || "about:blank";
    lines.push(`- ${t.index}: ${cur}[${label}](${t.url})`);
  }
  return lines.join("\n");
}

export function formatBackgroundOpenResult(res: BackgroundOpenResult): string {
  const header = `Opened background tab ${res.index}: ${res.url}`;
  return res.tabs.length ? `${header}\n${formatTabsMarkdown(res.tabs)}\n` : `${header}\n`;
}

/**
 * Temporarily suppresses `page.bringToFront()` on every page in the context so that
 * Playwright MCP's `Context.selectTab()` updates `_currentTab` without sending
 * `Page.bringToFront` / `Target.activateTarget` and stealing OS/Chrome focus.
 */
export function buildSuppressBringToFrontCode(): string {
  return `async page => {
  const KEY = "__rechOrigBringToFront";
  const OWN = "__rechBringToFrontOwn";
  const pages = page.context().pages();
  for (const p of pages) {
    if (!p[KEY]) {
      p[OWN] = Object.prototype.hasOwnProperty.call(p, "bringToFront");
      p[KEY] = p.bringToFront;
    }
    p.bringToFront = async function() {};
  }
  return { suppressed: pages.length };
}`;
}

/** Restores `page.bringToFront()` on every page patched by `buildSuppressBringToFrontCode`. */
export function buildRestoreBringToFrontCode(): string {
  return `async page => {
  const KEY = "__rechOrigBringToFront";
  const OWN = "__rechBringToFrontOwn";
  let restored = 0;
  for (const p of page.context().pages()) {
    if (p[KEY]) {
      if (p[OWN]) p.bringToFront = p[KEY];
      else delete p.bringToFront;
      delete p[KEY];
      delete p[OWN];
      restored++;
    }
  }
  return { restored };
}`;
}

/**
 * Explicitly calls the real `page.bringToFront()` on the currently selected tab
 * (restoring first if a prior suppression marker is somehow still attached).
 */
export function buildFocusTabCode(): string {
  return `async page => {
  const KEY = "__rechOrigBringToFront";
  const OWN = "__rechBringToFrontOwn";
  if (page[KEY]) {
    if (page[OWN]) page.bringToFront = page[KEY];
    else delete page.bringToFront;
    delete page[KEY];
    delete page[OWN];
  }
  await page.bringToFront();
  const pages = page.context().pages();
  const index = Math.max(0, pages.indexOf(page));
  return { index, url: page.url(), title: await page.title().catch(() => "") };
}`;
}

export function parseFocusTabResult(text: string): FocusTabResult | undefined {
  const out = unwrapRunCodeJson(text);
  if (!out || typeof out !== "object") return undefined;
  const o = out as Record<string, unknown>;
  const index = typeof o.index === "number" && Number.isFinite(o.index) && o.index >= 0 ? o.index : 0;
  const url = typeof o.url === "string" ? o.url : "";
  const title = typeof o.title === "string" ? o.title : "";
  return { index, url, title };
}

export function formatFocusResult(res: FocusTabResult): string {
  const label = res.title || res.url || "about:blank";
  return `Focused tab ${res.index}: [${label}](${res.url})\n`;
}

/** Open a URL in a new background tab inside a live session without stealing focus. */
export async function openTabInBackground(
  target: SessionTarget & { url: string; timeoutMs?: number },
): Promise<{ ended: true } | { ended: false; isError: true; text: string } | ({ ended: false; isError: false } & BackgroundOpenResult)> {
  const timeoutMs = target.timeoutMs ?? 30_000;
  const res = await runOnSession(target, ["run-code", buildOpenBackgroundTabCode(target.url)], { json: true, timeoutMs });
  if (res.ended) return { ended: true };
  if (res.isError) return { ended: false, isError: true, text: res.text.trim() || "failed to open background tab" };
  const parsed = parseBackgroundOpenResult(res.text);
  if (!parsed) return { ended: false, isError: true, text: "the session gave no answer" };
  return { ended: false, isError: false, ...parsed };
}

/**
 * Switch Playwright's active target page to `index` without calling `page.bringToFront()`
 * or `Target.activateTarget`, so OS/Chrome focus is never stolen.
 */
export async function selectTabWithoutFocus(
  target: SessionTarget & { index: number; json?: boolean; timeoutMs?: number },
): Promise<{ ended: true } | { ended: false; isError: boolean; text: string }> {
  const timeoutMs = target.timeoutMs ?? 30_000;
  const suppress = await runOnSession(target, ["run-code", buildSuppressBringToFrontCode()], { json: true, timeoutMs });
  if (suppress.ended) return { ended: true };
  if (suppress.isError) return { ended: false, isError: true, text: suppress.text };
  try {
    return await runOnSession(target, ["tab-select", String(target.index)], { json: target.json, timeoutMs });
  } finally {
    await runOnSession(target, ["run-code", buildRestoreBringToFrontCode()], { json: true, timeoutMs: 5_000 }).catch(() => {});
  }
}

/**
 * Explicitly bring the current tab (or tab at `index`, selecting it first) to the foreground
 * via `page.bringToFront()`.
 */
export async function focusSessionTab(
  target: SessionTarget & { index?: number; timeoutMs?: number },
): Promise<{ ended: true } | { ended: false; isError: true; text: string } | ({ ended: false; isError: false } & FocusTabResult)> {
  const timeoutMs = target.timeoutMs ?? 30_000;
  if (target.index !== undefined) {
    const sel = await selectTabWithoutFocus({ ...target, index: target.index, timeoutMs });
    if (sel.ended) return { ended: true };
    if (sel.isError) return { ended: false, isError: true, text: sel.text.trim() || `Tab ${target.index} not found` };
  }
  const res = await runOnSession(target, ["run-code", buildFocusTabCode()], { json: true, timeoutMs });
  if (res.ended) return { ended: true };
  if (res.isError) return { ended: false, isError: true, text: res.text.trim() || "failed to focus tab" };
  const parsed = parseFocusTabResult(res.text);
  if (!parsed) return { ended: false, isError: true, text: "the session gave no answer" };
  return { ended: false, isError: false, ...parsed };
}
