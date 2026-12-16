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
