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
//
// Since #184 the extension does this itself where it can (its ownedTabs.ts): it knows which tabs the
// session opened and which the user added, and closes pages that hang or ask "leave site?". It also
// closes the tabs of a session that got lost, when no socket is left to ask. The way above remains
// for sessions whose CLI or extension is older.

import { createHash } from "crypto";
import { connect } from "net";
import { maskAddresses, maskUrl, scrub } from "./audit.ts";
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
  /** RECH_CLOSE_TABS, for an extension that applies it itself: it sees Chrome's other tabs. */
  policy?: TabPolicy;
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
  /** Tabs in the session's group that the user opened: left open (only an extension that tells them apart). */
  yours?: number;
};

/** `rech close` when a tab it should have closed is still open. "Nothing to close" is 0. */
export const TABS_LEFT_EXIT = 3;
/** Tabs of the session that are still open although they should be closed. */
export const tabsLeft = (r: CloseTabsReport): number => r.failed + r.visible;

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

/** The first line of a failed command's answer, which is JSON when it was asked for with `json: true`. */
function errorLine(text: string): string {
  try { const { error } = JSON.parse(text); if (typeof error === "string") text = error; } catch {}
  return text.trim().split("\n")[0]!;
}

export type SessionTarget = { socketRoot: string; session: string; cwd: string };

/**
 * One CLI command on the session's live cliDaemon. `ended` when there is no live browser: no
 * socket, only stale ones, or the daemon hung up mid-command (closing a session's last tab ends
 * it before it answers). A timeout is an error: the session is there but not answering.
 */
export async function runOnSession(target: SessionTarget, args: string[], opts: { json?: boolean; timeoutMs?: number } = {}): Promise<{ ended: true } | { ended: false; isError: boolean; text: string }> {
  const answer = await callSession(target, "run", { args: { _: args }, cwd: target.cwd, ...(opts.json ? { json: true } : {}) }, opts.timeoutMs);
  if (answer.ended) return answer;
  const { error, result: r } = answer.reply;
  if (error) return { ended: false, isError: true, text: error };
  return { ended: false, isError: !!r?.isError, text: typeof r === "string" ? r : typeof r?.text === "string" ? r.text : "" };
}

/** One message to the session's live cliDaemon, whatever it answers. */
export async function callSession(target: SessionTarget, method: string, params: unknown, timeoutMs?: number): Promise<{ ended: true } | { ended: false; reply: { result?: any; error?: string } }> {
  const candidates = [...new Set([...sessionSocketCandidates(target.socketRoot, target.session), ...daemonSessionSockets(target.session)])];
  let failure: unknown;
  for (const path of candidates) {
    let reply: { result?: any; error?: string };
    try {
      reply = await socketRequest(path, method, params, timeoutMs);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK") continue; // stale: try the next one
      if (e instanceof Error && e.message === "cliDaemon closed the connection") return { ended: true };
      failure = e;
      continue;
    }
    return { ended: false, reply };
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
  const direct = await callSession(target, "endTabs", { policy: target.policy, skipVisible: !!target.skipVisible }, timeoutMs);
  if (direct.ended) return { ...report, ended: true };
  if (!direct.reply.error) {
    const { total, closed, failed, visible, blanked, yours } = direct.reply.result;
    return { total, closed, failed, visible, blanked, yours, ended: closed === total && !yours };
  }
  // An older CLI ("Unknown method") or extension: from here, over the session's own commands.
  const first = await runOnSession(target, ["run-code", buildCloseTabsCode(target)], { json: true, timeoutMs });
  if (first.ended) return { ...report, ended: true };
  if (first.isError) throw new Error(`could not close this session's tabs: ${errorLine(first.text)}`);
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

/** `rech close --keep-tabs`: the extension is not to close them later either. */
export async function keepSessionTabs(target: SessionTarget): Promise<void> {
  const answer = await callSession(target, "endTabs", { keep: true }, 10_000);
  // Older: it leaves them open anyway.
  if (!answer.ended && answer.reply.error && !/unknown method|does not close tabs/i.test(answer.reply.error)) throw new Error(answer.reply.error);
}

/** "closed 3 tabs", "closed 1 tab, kept 1 on about:blank", for log lines and the CLI. */
export function describeCloseTabs(r: CloseTabsReport): string {
  const tabs = (n: number) => `${n} tab${n === 1 ? "" : "s"}`;
  const parts = [`closed ${tabs(r.closed)}`];
  if (r.blanked) parts.push("kept the last one on about:blank");
  if (r.visible) parts.push(`left ${tabs(r.visible)} the user is looking at`);
  if (r.failed) parts.push(`${tabs(r.failed)} did not close`);
  if (r.yours) parts.push(`left ${tabs(r.yours)} open that the user added`);
  return parts.join(", ");
}

// ---------- lost sessions: what the extension is told, and why a session ended (#184) ----------

/** How long the tabs of a lost session wait for it to come back before the extension closes them. */
export const TAB_GRACE_DEFAULT_MS = 2 * 60_000;

/**
 * What the extension knows a session by. It is the same each time this daemon opens the session, so
 * the session can take its tabs back, and the id says nothing about it: it ends up in Chrome's history.
 */
export function extensionSessionId(socketRoot: string, session: string): string {
  return createHash("sha256").update(`${socketRoot}\0${session}`).digest("hex").slice(0, 20);
}

/**
 * What the extension needs to know about a session, in the address of its connect page. Without an
 * id, its tabs are to stay open (RECH_CLOSE_TABS=off, RECH_TAB_GRACE=0): the extension then keeps no
 * list. `fresh`: the session was closed after it got lost, so it does not get the tabs back that still
 * wait to be closed. `background`: the user keeps the tab they have in front. `project`: its sessions
 * share a tab group (projectOf() in serve.ts). Its key says nothing either, but its name can be read there.
 */
export function extensionSessionParam(o: { socketRoot: string; session: string; policy: TabPolicy; graceMs: number; fresh?: boolean; background?: boolean; project?: { key: string; name: string } }): string | undefined {
  const listed = o.policy !== "off" && o.graceMs > 0;
  if (!listed && !o.background) return undefined;
  return JSON.stringify({ ...(listed ? { session: extensionSessionId(o.socketRoot, o.session), graceMs: o.graceMs, policy: o.policy, ...(o.fresh ? { fresh: true } : {}), ...(o.project ? { project: o.project } : {}) } : {}), ...(o.background ? { background: true } : {}) });
}

export type SessionEnd = {
  /**
   *   command         `close`, a command that closed the last tab, or an `open` that took over
   *   tab-closed      its last tab was closed, or taken out of the group, in Chrome
   *   disconnected    the user disconnected it on the extension's page, and keeps its tabs
   *   extension-gone  the extension was reloaded or turned off, its worker stopped, or debugging was
   *                   cancelled in Chrome
   *   relay-lost      the connection to Chrome broke, as when Chrome quits
   *   process-gone    the session's process was killed or crashed
   *   unknown         a session process too old to say, or with a reason this daemon does not know
   */
  cause: "command" | "tab-closed" | "disconnected" | "extension-gone" | "relay-lost" | "process-gone" | "unknown";
  detail: string;
};
export type SessionWatch = {
  /** Set when the extension closes this session's tabs by itself, this long after it got lost. */
  graceMs?: number;
  /** Tabs this session took back from an earlier connection that got lost. */
  tookBack: number;
  /** Its process can keep secrets for the daemon after this one (fill-secret.ts `keptInSession`). */
  keepsSealed: boolean;
  /** It drives tabs of the user's Chrome, over the extension. */
  inExtension: boolean;
  /** How often it has gone on after that. */
  timesBack: number;
  /** Over which link it does, where it asks for that, and what the extension knows it by. Undefined when it would end instead. */
  comesBack?: { link: string; session: string; opener: string };
  stop(): void;
};

const END_CAUSES = new Set(["command", "tab-closed", "disconnected", "extension-gone", "relay-lost"]);

/**
 * Stays connected to the session's process, which says why the session ends right before it does.
 * A connection that closes without that word means the process itself is gone. Undefined when the
 * session is not running.
 */
export async function watchSession(target: Omit<SessionTarget, "cwd">, onEnd: (end: SessionEnd) => void, onBack?: (awayMs: number) => void): Promise<SessionWatch | undefined> {
  for (const path of new Set([...sessionSocketCandidates(target.socketRoot, target.session), ...daemonSessionSockets(target.session)])) {
    const watch = await watchSocket(path, onEnd, onBack);
    if (watch) return watch;
  }
  return undefined;
}

function watchSocket(path: string, onEnd: (end: SessionEnd) => void, onBack?: (awayMs: number) => void): Promise<SessionWatch | undefined> {
  return new Promise(resolve => {
    const sock = connect(path);
    let buf = "", answered = false, stopped = false, old = false, awaySince = 0;
    let watch: SessionWatch | undefined;
    let end: SessionEnd | undefined;
    const stop = () => { stopped = true; sock.destroy(); };
    const answer = () => { clearTimeout(timer); if (!answered) { answered = true; resolve(watch); } };
    const timer = setTimeout(() => { stop(); answer(); }, 5_000);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify({ id: 1, method: "watch", params: {} })}\n`));
    sock.on("data", d => {
      buf += d;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        let message: any;
        try { message = JSON.parse(buf.slice(0, nl)); } catch {}
        buf = buf.slice(nl + 1);
        if (message?.id === 1) {
          old = !!message.error;
          const { extension, keepsSealed, comesBack } = message.result ?? {}, { graceMs, tookBack } = extension ?? {};
          awaySince = Date.now();
          watch = {
            ...(typeof graceMs === "number" ? { graceMs } : {}), tookBack: Number(tookBack) || 0, keepsSealed: keepsSealed === true,
            inExtension: !!extension, timesBack: 0, ...(comesBack ? { comesBack } : {}), stop,
          };
          answer();
        } else if (message?.method === "away" && watch) {
          awaySince = Date.now();
        } else if (message?.method === "back" && watch) {
          watch.timesBack++;
          onBack?.(Date.now() - awaySince);
        } else if (message?.method === "ended") {
          const { cause, detail } = message.params ?? {};
          end = { cause: END_CAUSES.has(cause) ? cause : "unknown", detail: String(detail).slice(0, 200) };
        }
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => {
      if (!answered) return answer();
      if (!stopped) onEnd(end ?? (old ? { cause: "unknown", detail: "its process is from an older rechrome and does not say why" } : { cause: "process-gone", detail: "its process was killed or crashed" }));
    });
  });
}

// ---------- while the extension is reloaded (extension-update.ts) ----------

/** What a session says before a reload (`Hold` in the fork's extensionAway.ts). `inUse` ends by itself, `wouldLose` was set up to stay. */
export type Hold = { isHeld: boolean; inUse: string[]; wouldLose: string[] };

/** Has the session's commands wait until the extension was reloaded, for `ms` at most, unless something speaks against it. */
export async function holdSession(target: Omit<SessionTarget, "cwd">, ms: number, evenIfLost: boolean): Promise<Hold> {
  const answer = await callSession({ ...target, cwd: "" }, "holdForReload", { ms, evenIfLost }, 10_000);
  if (answer.ended) throw new Error("the session has ended");
  const { isHeld, inUse, wouldLose } = answer.reply.result ?? {}, listed = (items: unknown) => Array.isArray(items) ? items.map(String) : [];
  return { isHeld: isHeld === true, inUse: listed(inUse), wouldLose: listed(wouldLose) };
}

export async function releaseSession(target: Omit<SessionTarget, "cwd">): Promise<void> {
  await callSession({ ...target, cwd: "" }, "release", {}, 5_000);
}

// ---------- in front of the user (`rech focus`, `--fg`) ----------

export const FOCUS_USAGE = `Usage: rech focus [index]
  Brings this session's tab to the front in Chrome: its current one, or the one at <index> (see rech tab-list).
  Programs otherwise work in the background: what they open, select or click never comes to the front by itself.`;

/** The tab named in `focus [index]`, undefined for the current one. */
export function parseFocusArgs(args: readonly string[]): number | undefined {
  const rest = args.slice(1);
  if (rest.length > 1 || rest.some(a => !/^\d{1,4}$/.test(a))) throw new Error("focus takes at most one argument, the number of a tab");
  return rest.length ? Number(rest[0]) : undefined;
}

/**
 * Brings a tab of the session to the front. The daemon starts every session in the background
 * (PLAYWRIGHT_MCP_BACKGROUND), where nothing the session does shows a tab to the user, so this is
 * the only way. Throws with the reason when it can't.
 */
export async function focusSession(target: SessionTarget & { index?: number }): Promise<{ ended: true } | { ended: false; index?: number; url: string }> {
  const answer = await callSession(target, "focus", { index: target.index }, 15_000);
  if (answer.ended) return answer;
  if (!answer.reply.error) return { ended: false, index: answer.reply.result?.index, url: String(answer.reply.result?.url ?? "") };
  if (!/^Unknown method/i.test(answer.reply.error)) throw new Error(errorLine(answer.reply.error));
  // A session from before this daemon was updated: there both of these come to the front.
  if (target.index !== undefined) {
    const selected = await runOnSession(target, ["tab-select", String(target.index)], { json: true, timeoutMs: 15_000 });
    if (selected.ended) return selected;
    if (selected.isError) throw new Error(errorLine(selected.text));
  }
  const shown = await runOnSession(target, ["run-code", "async page => { await page.bringToFront(); return page.url(); }"], { json: true, timeoutMs: 15_000 });
  if (shown.ended) return shown;
  if (shown.isError) throw new Error(errorLine(shown.text));
  let url: unknown;
  try { url = JSON.parse(shown.text).result; url = JSON.parse(String(url)); } catch { /* as it is */ }
  return { ended: false, index: target.index, url: typeof url === "string" ? url : "" };
}

// ---------- the extension's own page ----------

/** What a session may still do while its tab is on the extension's status page: look which tabs it has, go to another page, and end. */
const LEAVES_PAGE = new Set(["open", "goto", "tab-new", "tab-list", "tab-select", "tab-close", "go-back", "go-forward", "focus", "close", "--help"]);
export const EXTENSION_PAGE_REFUSED = "This is the extension's own page. Only a person can use it. Go to another page, or close this tab.";

/** Whether an address is a page of an extension that has its token. A session's own tabs start at the other two. */
export function isPersonsPage(address: string): boolean {
  return /^chrome-extension:\/\/[a-p]{32}\/(?!(connect|session)\.html(?:[?#]|$))/.test(address);
}

/**
 * Whether a command would use the extension's status page, which somebody may have opened in the session's tab. It shows the token, and
 * has the button that gives it to setup. Newer extensions refuse that themselves; an older one doesn't, and it is still running right
 * after an update. A session that doesn't answer has no page to use, and the command itself says so.
 */
export async function usesPersonsPage(target: SessionTarget, args: readonly string[]): Promise<boolean> {
  if (LEAVES_PAGE.has(args[0]!) || (args[0] === "record" && args[1] === "stop")) return false;
  const answer = await callSession(target, "run", { args: { _: ["run-code", "async page => page.url()"] }, cwd: target.cwd, json: true, aside: true, wait: "none" }, 5_000).catch(() => undefined);
  if (!answer || answer.ended) return false;
  let url: unknown;
  try { url = JSON.parse(answer.reply.result.text).result; url = JSON.parse(String(url)); } catch { /* as it is */ }
  return typeof url === "string" && isPersonsPage(url);
}

// ---------- tabs left behind (`rech session leftovers`) ----------

/** `closed` is set when they were to be closed. */
export type LeftoverTab = { id: number; url: string; title: string; openedAt?: number; lastUsedAt?: number; inUse: boolean; closesAt?: number; closed?: boolean };
export type Leftovers = { tabs: LeftoverTab[]; report?: { total: number; closed: number; failed: number; visible: number; blanked: boolean } };

/** An extension's own pages by their path only: the connect page's address holds the extension's token. */
const stripExtensionPages = (s: string) => s.replace(/(\bchrome-extension:\/\/[^\s?#"<>]*)[?#][^\s"<>]*/gi, "$1");
const shownText = (s: string, mask: (s: string) => string) => scrub(maskAddresses(stripExtensionPages(s)), mask);

/** Chrome's title for an untitled `file:` page, or a host in another script: it ends with the address's own query. */
function endsAsAddress(title: string, url: string): boolean {
  const plain = (s: string) => { const t = s.replace(/[\u202a-\u202e]/g, ""); try { return decodeURI(t); } catch { return t; } };
  const [, path, tail] = /^([^?#]*)([?#][\s\S]+)$/.exec(url) ?? [];
  if (!tail || !plain(title).endsWith(plain(tail))) return false;
  const before = plain(title).slice(0, -plain(tail).length), name = plain(path!).split("/").at(-1);
  return !/\s/.test(before) || !!name && before.endsWith(name); // not "Ticket #1" at /tickets#1
}

/**
 * A tab as it may be shown: known fields only, the address without its parameter values, and no title
 * that is just the address again (Chrome's title for a page without one).
 */
function shownTab(tab: LeftoverTab, mask: (s: string) => string): LeftoverTab {
  const raw = String(tab.url ?? ""), title = String(tab.title ?? "");
  const url = raw.startsWith("data:") ? raw.replace(/,.*/s, ",…") : maskUrl(stripExtensionPages(raw));
  let host = "";
  try { host = new URL(raw).host; } catch { /* no address yet */ }
  const scheme = /^(?:data|blob|about|view-source):/i.exec(raw)?.[0].toLowerCase();
  const isAddress = /^[a-z][a-z0-9+.-]*:\/\//i.test(title) || !!scheme && title.toLowerCase().startsWith(scheme)
    || !!host && title.startsWith(host) && /^(?:$|[/?#])/.test(title.slice(host.length))
    || endsAsAddress(title, raw);
  return {
    id: Number(tab.id), url: scrub(url, mask), title: isAddress ? "" : shownText(title, mask),
    openedAt: tab.openedAt, lastUsedAt: tab.lastUsedAt, inUse: !!tab.inUse, closesAt: tab.closesAt, closed: tab.closed,
  };
}

/**
 * Asks the extension for the tabs rech provably opened that belong to no session, and has it close
 * them (`close`: tab ids, or "all" but one the user has in front or in DevTools). No session is
 * needed: this listens on a loopback port and opens the extension's connect page, which connects
 * back the way it does for a session. Neither the answer nor an error holds a secret.
 */
export async function leftoverTabs(o: { extensionId: string; token: string; openPage: (url: string) => void | Promise<void>; close?: "all" | number[]; timeoutMs?: number; answerMs?: number }): Promise<Leftovers> {
  const mask = (s: string) => o.token ? s.replaceAll(o.token, "[redacted:extension-token]") : s;
  const path = `/extension/${crypto.randomUUID()}`;
  let settle!: { resolve: (value: Leftovers) => void; reject: (error: Error) => void };
  const done = new Promise<Leftovers>((resolve, reject) => { settle = { resolve, reject }; });
  done.catch(() => {}); // Chrome may quit while the page still opens
  const tooOld = () => settle.reject(new Error("the extension in this Chrome profile is too old to list them. Run `rech setup` for this profile, which copies the new extension, reload it at chrome://extensions (even if it shows the new version there), then try again"));
  let ownTab: number | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (req, s) => new URL(req.url).pathname === path && s.upgrade(req) ? undefined : new Response(null, { status: 404 }),
    websocket: {
      message(ws, data) {
        let m: any;
        try { m = JSON.parse(String(data)); } catch { return; }
        if (m.method === "chrome.tabs.onCreated") ownTab = m.params?.[0]?.id; // an older extension offers its page as a tab
        else if (m.method === "extension.initialized") {
          if (m.params?.[0]?.leftovers) {
            ws.send(JSON.stringify({ id: 1, method: "rechrome.leftovers", params: [{ close: o.close }] }));
            // It looks at every tab in the profile, and closes them one by one. (serve drops a request after 150 s.)
            clearTimeout(timer);
            timer = setTimeout(() => settle.reject(new Error(`the extension is not done yet${o.close ? ". It may still be closing tabs" : ""}: list them again in a while`)), o.answerMs ?? 140_000);
          } else { if (ownTab !== undefined) ws.send(JSON.stringify({ id: 2, method: "chrome.tabs.remove", params: [ownTab] })); setTimeout(tooOld, 300); }
        } else if (m.id === 1) m.error ? settle.reject(new Error(m.error)) : settle.resolve(m.result);
      },
      close() { settle.reject(new Error("the extension closed the connection")); },
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = new URL(`chrome-extension://${o.extensionId}/connect.html`);
    url.searchParams.set("mcpRelayUrl", `ws://127.0.0.1:${server.port}${path}`);
    url.searchParams.set("client", JSON.stringify({ name: "rech" }));
    url.searchParams.set("protocolVersion", "2");
    url.searchParams.set("attempt", crypto.randomUUID());
    url.searchParams.set("expires", String(Date.now() + 30_000));
    url.searchParams.set("rech", JSON.stringify({ task: "leftovers" }));
    url.searchParams.set("token", o.token);
    await o.openPage(url.href);
    timer ??= setTimeout(() => settle.reject(new Error("the extension did not answer. Is it installed and turned on in this Chrome profile?")), o.timeoutMs ?? 30_000);
    const { tabs, report } = await done;
    return { tabs: tabs.map(tab => shownTab(tab, mask)), report };
  } catch (error) {
    throw new Error(shownText(error instanceof Error ? error.message : String(error), mask));
  } finally {
    clearTimeout(timer);
    server.stop(true); // the extension closes its page when the connection ends
  }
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

/** Whether a `tab-list` shows tabs, and none of them has a page: only blank ones, the extension's own, or Chrome's "can't be reached". */
export function onlyBlankTabs(list: string): boolean {
  const tabs = list.split("\n").filter(line => /^- \d+: /.test(line));
  return !!tabs.length && tabs.every(line => /\]\((?:|:|about:blank(?:#.*)?|chrome-error:.*|chrome-extension:\/\/[a-p]{32}\/(?:connect|session)\.html.*)\)$/.test(line));
}
