import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { createServer, type Server, type Socket } from "net";
import { tmpdir } from "os";
import { join } from "path";
import {
  buildCloseTabsCode, closeSessionTabs, describeCloseTabs, envDurationMs, extensionSessionId, extensionSessionParam, idleSessions, isPersonsPage, isRechSession, keepLastTab,
  keepSessionTabs, leftoverTabs, onlyBlankTabs, parseCloseTabsResult, parseDurationMs, sessionDisplayName, sessionOfSocket, tabPolicy, tabsLeft, watchSession,
  type CloseTabsOptions, type SessionEnd,
} from "./session-tabs.ts";
import { liveRechSessions, sessionTtlMs } from "./serve.ts";

// ---------- a stand-in for the pages a cliDaemon's run-code sees ----------

type Tab = { url: string; visible?: boolean; close?: "ok" | "hang" | "throw"; evaluated?: number };
class MockPage {
  closed = false;
  constructor(readonly browser: MockBrowser, readonly tab: Tab) {}
  context() { return { pages: () => this.browser.pages.filter(p => !p.closed) }; }
  isClosed() { return this.closed; }
  url() { return this.tab.url; }
  async evaluate(fn: () => unknown) {
    this.tab.evaluated = (this.tab.evaluated ?? 0) + 1;
    expect(String(fn)).toContain("visibilityState");
    return this.tab.visible ? "visible" : "hidden";
  }
  // The daemon's timers, 100x faster so the timeout paths run in milliseconds.
  waitForTimeout(ms: number) { return new Promise<void>(r => setTimeout(r, ms / 100)); }
  async goto(url: string) { this.tab.url = url; }
  async close() {
    if (this.tab.close === "hang") return new Promise<void>(() => {});
    if (this.tab.close === "throw") throw new Error("Target closed");
    this.closed = true;
    this.browser.closedUrls.push(this.tab.url);
  }
}
class MockBrowser {
  pages: MockPage[];
  closedUrls: string[] = [];
  constructor(tabs: Tab[]) { this.pages = tabs.map(t => new MockPage(this, t)); }
  open() { return this.pages.filter(p => !p.closed).map(p => p.tab.url); }
}
/** Run the run-code the way cliDaemon does: compile the function, call it with the current page. */
async function runCode(code: string, page: MockPage): Promise<any> {
  const fn = (0, eval)(`(${code})`);
  return JSON.parse(JSON.stringify(await fn(page)));
}

describe("buildCloseTabsCode", () => {
  test("closes every tab but the one it runs on, which the caller closes last", async () => {
    const b = new MockBrowser([{ url: "https://a.test" }, { url: "https://b.test" }, { url: "https://c.test" }]);
    const r = await runCode(buildCloseTabsCode(), b.pages[1]!);
    expect(r).toEqual({ total: 3, closed: 2, failed: 0, visible: 0, current: "close" });
    expect(b.open()).toEqual(["https://b.test"]);
  });

  test("an explicit close never asks what is on screen", async () => {
    const tabs: Tab[] = [{ url: "https://a.test", visible: true }, { url: "https://b.test" }];
    const b = new MockBrowser(tabs);
    const r = await runCode(buildCloseTabsCode(), b.pages[1]!);
    expect(r.closed).toBe(1);
    expect(tabs.every(t => !t.evaluated)).toBe(true);
  });

  test("an idle reap leaves a tab the user is looking at", async () => {
    const b = new MockBrowser([{ url: "https://seen.test", visible: true }, { url: "https://a.test" }, { url: "https://cur.test" }]);
    const r = await runCode(buildCloseTabsCode({ skipVisible: true }), b.pages[2]!);
    expect(r).toEqual({ total: 3, closed: 1, failed: 0, visible: 1, current: "close" });
    expect(b.open()).toEqual(["https://seen.test", "https://cur.test"]);
    const b2 = new MockBrowser([{ url: "https://a.test" }, { url: "https://cur.test", visible: true }]);
    expect((await runCode(buildCloseTabsCode({ skipVisible: true }), b2.pages[1]!)).current).toBe("visible");
  });

  test("keepLast blanks the last tab instead of leaving none", async () => {
    const b = new MockBrowser([{ url: "https://a.test" }, { url: "https://cur.test" }]);
    const r = await runCode(buildCloseTabsCode({ keepLast: true }), b.pages[1]!);
    expect(r).toEqual({ total: 2, closed: 1, failed: 0, visible: 0, current: "blank" });
    expect(b.open()).toEqual(["about:blank"]);
  });

  test("keepLast closes the current tab too when another tab stays open anyway", async () => {
    const b = new MockBrowser([{ url: "https://seen.test", visible: true }, { url: "https://cur.test" }]);
    const r = await runCode(buildCloseTabsCode({ keepLast: true, skipVisible: true }), b.pages[1]!);
    expect(r.current).toBe("close");
    expect(r.visible).toBe(1);
  });

  test("a tab that hangs or throws on close is counted, and doesn't stall the run", async () => {
    const b = new MockBrowser([{ url: "https://hang.test", close: "hang" }, { url: "https://err.test", close: "throw" }, { url: "https://a.test" }, { url: "https://cur.test" }]);
    const started = Date.now();
    const r = await runCode(buildCloseTabsCode(), b.pages[3]!);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r).toEqual({ total: 4, closed: 1, failed: 2, visible: 0, current: "close" });
  });

  test("keepLast doesn't blank when a tab failed to close (it is still open)", async () => {
    const b = new MockBrowser([{ url: "https://hang.test", close: "hang" }, { url: "https://cur.test" }]);
    expect((await runCode(buildCloseTabsCode({ keepLast: true }), b.pages[1]!)).current).toBe("close");
  });

  test("the options are data, not code", () => {
    const code = buildCloseTabsCode({ keepLast: true, skipVisible: false, ...({ evil: "\"});process.exit()//" } as CloseTabsOptions) });
    expect(code).toContain('const opts = {"keepLast":true,"skipVisible":false};');
    expect(code).not.toContain("process.exit");
  });
});

describe("parseCloseTabsResult", () => {
  const r = { total: 2, closed: 1, failed: 0, visible: 0, current: "close" };
  test("reads the run-code reply in each shape the cliDaemon sends", () => {
    expect(parseCloseTabsResult(JSON.stringify({ result: JSON.stringify(r) }))).toEqual(r as any);
    expect(parseCloseTabsResult(JSON.stringify({ result: JSON.stringify(JSON.stringify(r)) }))).toEqual(r as any);
    expect(parseCloseTabsResult(`### Result\n${JSON.stringify(r)}\n### Ran Playwright code`)).toEqual(r as any);
  });
  test("refuses what isn't a report", () => {
    expect(parseCloseTabsResult("### Error\nError: boom")).toBeUndefined();
    expect(parseCloseTabsResult(JSON.stringify({ result: "not json" }))).toBeUndefined();
    expect(parseCloseTabsResult(JSON.stringify({ result: JSON.stringify({ total: -1, closed: "x", current: "rm -rf" }) })))
      .toEqual({ total: 0, closed: 0, failed: 0, visible: 0, current: "close" });
  });
});

// ---------- closeSessionTabs against a fake cliDaemon socket ----------

let root = "";
let daemonDir = "";
const savedDaemonDir = process.env.PLAYWRIGHT_DAEMON_SESSION_DIR;
const servers: Server[] = [];
beforeAll(() => {
  // Short: unix socket paths must fit macOS's 104 bytes.
  root = mkdtempSync(join(tmpdir(), "rst-"));
  daemonDir = join(root, "daemon");
  mkdirSync(daemonDir);
  // Never look at the real CLI's session files.
  process.env.PLAYWRIGHT_DAEMON_SESSION_DIR = daemonDir;
});
afterAll(() => {
  for (const s of servers) s.close();
  if (savedDaemonDir === undefined) delete process.env.PLAYWRIGHT_DAEMON_SESSION_DIR;
  else process.env.PLAYWRIGHT_DAEMON_SESSION_DIR = savedDaemonDir;
  rmSync(root, { recursive: true, force: true });
});

type Seen = { args: string[]; cwd?: string; json?: boolean };
/**
 * A cliDaemon for one session: newline-delimited JSON over a unix socket. run-code runs the code
 * against MockPages; tab-close closes the current one, and once no tab is left the daemon hangs
 * up without answering, as the real one exits when its last tab goes. It knows no other method, like
 * the CLIs before #184, unless `opts.methods` has it.
 */
async function fakeDaemon(session: string, tabs: Tab[], opts: { hang?: boolean; error?: string; methods?: Record<string, (params: any, sock: Socket) => unknown> } = {}) {
  const browser = new MockBrowser(tabs);
  const seen: Seen[] = [];
  let current = browser.pages.at(-1)!;
  const path = join(root, `0123456789abcdef-${session}.sock`);
  const server = createServer((sock: Socket) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", async d => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const msg = JSON.parse(buf.slice(0, nl));
      if (msg.method !== "run") {
        const method = opts.methods?.[msg.method];
        if (opts.hang) return;
        try {
          if (!method) throw new Error(`Unknown method: ${msg.method}`);
          return sock.write(`${JSON.stringify({ id: msg.id, result: await method(msg.params, sock) })}\n`);
        } catch (e) { return sock.write(`${JSON.stringify({ id: msg.id, error: (e as Error).message })}\n`); }
      }
      seen.push({ args: msg.params.args._, cwd: msg.params.cwd, json: msg.params.json });
      if (opts.hang) return;
      const reply = (result: unknown) => sock.end(`${JSON.stringify({ id: msg.id, result })}\n`);
      if (opts.error) return reply({ isError: true, text: opts.error });
      const [cmd, code] = msg.params.args._;
      if (cmd === "run-code") {
        const result = await runCode(code, current);
        return reply({ isError: false, text: JSON.stringify({ result: JSON.stringify(result) }) });
      }
      if (cmd === "tab-close") {
        await current.close();
        const left = browser.pages.filter(p => !p.closed);
        if (!left.length) { server.close(); return sock.destroy(); }
        current = left[0]!;
        return reply({ isError: false, text: "### Result\n- 0: (current)" });
      }
      reply({ isError: true, text: `unknown ${cmd}` });
    });
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(path, r));
  return { browser, seen, path };
}

describe("closeSessionTabs", () => {
  const target = (session: string) => ({ socketRoot: root, session, cwd: "/work" });

  test("closes the others, then the current one with tab-close; the session ends", async () => {
    const d = await fakeDaemon("a1b2c3d4-two", [{ url: "https://a.test" }, { url: "https://b.test" }]);
    const r = await closeSessionTabs(target("a1b2c3d4-two"));
    expect(r).toEqual({ total: 2, closed: 2, failed: 0, visible: 0, blanked: false, ended: true });
    expect(d.seen.map(s => s.args[0])).toEqual(["run-code", "tab-close"]);
    expect(d.seen[0]).toMatchObject({ cwd: "/work", json: true });
    expect(d.browser.open()).toEqual([]);
  });

  test("keepLast keeps the one tab on about:blank and sends no tab-close", async () => {
    const d = await fakeDaemon("a1b2c3d4-keep", [{ url: "https://a.test" }, { url: "https://b.test" }]);
    const r = await closeSessionTabs({ ...target("a1b2c3d4-keep"), keepLast: true });
    expect(r).toMatchObject({ total: 2, closed: 1, blanked: true, ended: false });
    expect(d.seen.map(s => s.args[0])).toEqual(["run-code"]);
    expect(d.browser.open()).toEqual(["about:blank"]);
  });

  test("a reap leaves the tab on screen and says so", async () => {
    const d = await fakeDaemon("a1b2c3d4-seen", [{ url: "https://a.test" }, { url: "https://cur.test", visible: true }]);
    const r = await closeSessionTabs({ ...target("a1b2c3d4-seen"), skipVisible: true });
    expect(r).toMatchObject({ closed: 1, visible: 1, ended: false });
    expect(d.seen.map(s => s.args[0])).toEqual(["run-code"]);
    expect(describeCloseTabs(r)).toBe("closed 1 tab, left 1 tab the user is looking at");
  });

  test("only this session's socket: another session's (or a sub-session's) is never used", async () => {
    const other = await fakeDaemon("a1b2c3d4-x-a1b2c3d4", [{ url: "https://other.test" }]);
    const r = await closeSessionTabs(target("a1b2c3d4"));
    expect(r).toEqual({ total: 0, closed: 0, failed: 0, visible: 0, blanked: false, ended: true });
    expect(other.seen).toEqual([]);
  });

  test("no live browser: nothing to close, no error (also a stale socket file)", async () => {
    expect((await closeSessionTabs(target("a1b2c3d4-none"))).ended).toBe(true);
    writeFileSync(join(root, "0123456789abcdef-a1b2c3d4-stale.sock"), "");
    expect((await closeSessionTabs(target("a1b2c3d4-stale"))).ended).toBe(true);
  });

  test("a session that doesn't answer is an error, within the timeout", async () => {
    await fakeDaemon("a1b2c3d4-hung", [{ url: "https://a.test" }], { hang: true });
    const started = Date.now();
    await expect(closeSessionTabs({ ...target("a1b2c3d4-hung"), timeoutMs: 300 })).rejects.toThrow("timeout");
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test("a run-code error is reported with its first line", async () => {
    await fakeDaemon("a1b2c3d4-err", [{ url: "https://a.test" }], { error: "### Error\nError: page crashed\nmore" });
    await expect(closeSessionTabs(target("a1b2c3d4-err"))).rejects.toThrow("could not close this session's tabs: ### Error");
    // As the CLI answers with `json: true`: this showed only "{".
    await fakeDaemon("a1b2c3d4-err2", [{ url: "https://a.test" }], { error: JSON.stringify({ isError: true, error: "Error: a dialog is open\nmore" }, null, 2) });
    await expect(closeSessionTabs(target("a1b2c3d4-err2"))).rejects.toThrow("could not close this session's tabs: Error: a dialog is open");
  });

  test("an extension that closes tabs itself is asked first, and its report counts", async () => {
    const asked: unknown[] = [];
    const answer = (report: object) => ({ endTabs: (params: unknown) => { asked.push(params); return { total: 0, closed: 0, failed: 0, visible: 0, blanked: false, yours: 0, kept: 0, ...report }; } });
    const all = await fakeDaemon("a1b2c3d4-ext1", [{ url: "https://a.test" }], { methods: answer({ total: 2, closed: 2 }) });
    expect(await closeSessionTabs({ ...target("a1b2c3d4-ext1"), policy: "all" })).toMatchObject({ total: 2, closed: 2, ended: true });
    expect(asked).toEqual([{ policy: "all", skipVisible: false }]);
    expect(all.seen).toEqual([]);                                     // nothing over the page any more

    await fakeDaemon("a1b2c3d4-ext2", [], { methods: answer({ total: 2, closed: 1, failed: 1, yours: 1 }) });
    const some = await closeSessionTabs({ ...target("a1b2c3d4-ext2"), skipVisible: true });
    expect(some).toMatchObject({ closed: 1, ended: false });
    expect(describeCloseTabs(some)).toBe("closed 1 tab, 1 tab did not close, left 1 tab open that the user added");
    expect(tabsLeft(some)).toBe(1);                                   // the user's own tab is not one left behind
    expect(asked[1]).toMatchObject({ skipVisible: true });
  });

  test("an extension that can't do it, under a CLI that can ask: the old way", async () => {
    const d = await fakeDaemon("a1b2c3d4-oldext", [{ url: "https://a.test" }, { url: "https://b.test" }], { methods: { endTabs: () => { throw new Error("This extension does not close tabs itself"); } } });
    expect(await closeSessionTabs(target("a1b2c3d4-oldext"))).toMatchObject({ closed: 2, ended: true });
    expect(d.seen.map(s => s.args[0])).toEqual(["run-code", "tab-close"]);
  });

  test("keepSessionTabs tells the extension; an older one leaves the tabs open anyway", async () => {
    const asked: unknown[] = [];
    await fakeDaemon("a1b2c3d4-kt1", [], { methods: { endTabs: p => { asked.push(p); return {}; } } });
    await keepSessionTabs(target("a1b2c3d4-kt1"));
    expect(asked).toEqual([{ keep: true }]);
    await fakeDaemon("a1b2c3d4-kt2", []);
    await keepSessionTabs(target("a1b2c3d4-kt2"));
    await keepSessionTabs(target("a1b2c3d4-gone"));
    await fakeDaemon("a1b2c3d4-kt3", [], { methods: { endTabs: () => { throw new Error("The extension is not connected"); } } });
    await expect(keepSessionTabs(target("a1b2c3d4-kt3"))).rejects.toThrow("not connected");
  });
});

// ---------- why a session ended ----------

describe("watchSession", () => {
  const watchFor = async (session: string) => {
    let done!: (end: SessionEnd) => void;
    const ended = new Promise<SessionEnd>(r => { done = r; });
    return { watch: await watchSession({ socketRoot: root, session }, done), ended };
  };

  test("the session's process says why, and what the extension does with its tabs", async () => {
    let sock!: Socket;
    await fakeDaemon("a1b2c3d4-w1", [], { methods: { watch: (_, s) => { sock = s; return { pid: 1, extension: { version: "0.2.4", graceMs: 120_000, tookBack: 2 } }; } } });
    const { watch, ended } = await watchFor("a1b2c3d4-w1");
    expect(watch).toMatchObject({ graceMs: 120_000, tookBack: 2 });
    sock.end(`${JSON.stringify({ method: "ended", params: { cause: "tab-closed", detail: "its last tab was closed in Chrome" } })}\n`);
    expect(await ended).toEqual({ cause: "tab-closed", detail: "its last tab was closed in Chrome" });
    // A reason only a newer one knows is not "killed".
    await fakeDaemon("a1b2c3d4-w5", [], { methods: { watch: (_, s) => { sock = s; return { pid: 1 }; } } });
    const newer = await watchFor("a1b2c3d4-w5");
    sock.end(`${JSON.stringify({ method: "ended", params: { cause: "hibernated", detail: "it sleeps" } })}\n`);
    expect(await newer.ended).toEqual({ cause: "unknown", detail: "it sleeps" });
  });

  test("a connection that ends without a word: the process was killed", async () => {
    let sock!: Socket;
    await fakeDaemon("a1b2c3d4-w2", [], { methods: { watch: (_, s) => { sock = s; return { pid: 1 }; } } });
    const { watch, ended } = await watchFor("a1b2c3d4-w2");
    expect(watch?.graceMs).toBeUndefined();
    sock.destroy();
    expect((await ended).cause).toBe("process-gone");
  });

  test("an older session process can't say", async () => {
    let sock!: Socket;
    await fakeDaemon("a1b2c3d4-w3", [], { methods: { watch: (_, s) => { sock = s; throw new Error("Unknown method: watch"); } } });
    const { watch, ended } = await watchFor("a1b2c3d4-w3");
    expect(watch?.tookBack).toBe(0);
    sock.destroy();
    expect((await ended).cause).toBe("unknown");
  });

  test("no session, or one that is no longer watched: nothing is reported", async () => {
    expect((await watchFor("a1b2c3d4-none")).watch).toBeUndefined();
    let sock!: Socket;
    await fakeDaemon("a1b2c3d4-w4", [], { methods: { watch: (_, s) => { sock = s; return { pid: 1 }; } } });
    const { watch, ended } = await watchFor("a1b2c3d4-w4");
    watch!.stop();
    await new Promise(r => sock.once("close", r));
    expect(await Promise.race([ended, Bun.sleep(100).then(() => "nothing")])).toBe("nothing");
  });
});

describe("what the extension is told about a session", () => {
  const o = { socketRoot: "/tmp/pw-1/cli", session: "a1b2c3d4-work", policy: "auto" as const, graceMs: 120_000 };
  test("an id that stays the same, differs per session and daemon, and says nothing about them", () => {
    const param = extensionSessionParam(o)!;
    expect(JSON.parse(param)).toEqual({ session: extensionSessionId(o.socketRoot, o.session), graceMs: 120_000, policy: "auto" });
    expect(JSON.parse(param).session).toMatch(/^[0-9a-f]{20}$/);
    expect(extensionSessionParam(o)).toBe(param);
    expect(param).not.toContain("a1b2c3d4");
    expect(param).not.toContain("work");
    expect(extensionSessionParam({ ...o, session: "a1b2c3d4" })).not.toBe(param);
    expect(extensionSessionParam({ ...o, socketRoot: "/tmp/pw-2/cli" })).not.toBe(param);
  });
  test("nothing when its tabs are to stay open", () => {
    expect(extensionSessionParam({ ...o, policy: "off" })).toBeUndefined();
    expect(extensionSessionParam({ ...o, graceMs: 0 })).toBeUndefined();
  });
  test("its project, unless its tabs are to stay open", () => {
    const project = { key: "0123456789abcdef0123", name: "repo" };
    expect(JSON.parse(extensionSessionParam({ ...o, project })!)).toEqual({ ...JSON.parse(extensionSessionParam(o)!), project });
    expect(extensionSessionParam({ ...o, project, policy: "off", background: true })).toBe('{"background":true}');
    expect(extensionSessionParam({ ...o, project, graceMs: 0, background: true })).toBe('{"background":true}');
  });
});

// ---------- tabs left behind ----------

describe("leftoverTabs", () => {
  const token = "secret-token-of-the-extension";
  const tab = { id: 7, url: "https://a.test/", title: "A", inUse: false };
  /** The extension's side: opens the relay address in its connect page's URL. */
  const extension = (init: object, onCommand: (m: any, ws: WebSocket) => void, urls: URL[] = []) => (page: string) => {
    const url = new URL(page); urls.push(url);
    const ws = new WebSocket(url.searchParams.get("mcpRelayUrl")!);
    ws.onopen = () => {
      if (!("leftovers" in init)) ws.send(JSON.stringify({ method: "chrome.tabs.onCreated", params: [{ id: 99 }] }));
      ws.send(JSON.stringify({ method: "extension.initialized", params: "leftovers" in init ? [init] : [] }));
    };
    ws.onmessage = e => onCommand(JSON.parse(String(e.data)), ws);
  };

  test("asks the extension over its own connect page, and has it close what was picked", async () => {
    const urls: URL[] = [], commands: any[] = [];
    const openPage = extension({ version: "0.2.4", leftovers: true }, (m, ws) => { commands.push(m); ws.send(JSON.stringify({ id: m.id, result: { tabs: [tab] } })); }, urls);
    expect(await leftoverTabs({ extensionId: "a".repeat(32), token, openPage })).toEqual({ tabs: [tab] });
    expect(urls[0]!.href).toStartWith(`chrome-extension://${"a".repeat(32)}/connect.html?`);
    expect(JSON.parse(urls[0]!.searchParams.get("rech")!)).toEqual({ task: "leftovers" });
    expect(new URL(urls[0]!.searchParams.get("mcpRelayUrl")!).hostname).toBe("127.0.0.1");
    await leftoverTabs({ extensionId: "a".repeat(32), token, openPage, close: [7] });
    expect(commands.map(c => [c.method, c.params])).toEqual([["rechrome.leftovers", [{}]], ["rechrome.leftovers", [{ close: [7] }]]]);
  });

  test("an older extension would start a session: its page is closed, and the answer says what to do", async () => {
    const commands: any[] = [];
    const asked = leftoverTabs({ extensionId: "a".repeat(32), token, openPage: extension({}, m => commands.push(m)) });
    await expect(asked).rejects.toThrow(/Run `rech setup` .* reload it at chrome:\/\/extensions/);
    expect(commands).toEqual([{ id: 2, method: "chrome.tabs.remove", params: [99] }]);
  });

  test("no answer, or an error, never shows the token", async () => {
    const silent = await leftoverTabs({ extensionId: "a".repeat(32), token, openPage: () => {}, timeoutMs: 100 }).catch(e => String(e));
    expect(silent).toContain("did not answer");
    const failing = await leftoverTabs({ extensionId: "a".repeat(32), token, openPage: extension({ leftovers: true }, (m, ws) => ws.send(JSON.stringify({ id: m.id, error: "no such tab" }))) }).catch(e => String(e));
    expect(failing).toContain("no such tab");
    expect(silent + failing).not.toContain(token);
  });

  // Every secret here is made up, and holds the word "synthetic" so that one check finds them all.
  test("addresses and titles come without their secrets", async () => {
    const connect = `chrome-extension://${"a".repeat(32)}/connect.html?mcpRelayUrl=ws%3A%2F%2F127.0.0.1%3A1%2Fsynthetic&token=${token}`;
    const answer = [
      { url: connect, title: connect },
      { url: "https://user:synthetic-pw@a.test/cb?code=synthetic-code&page=2#access_token=synthetic-token", title: "Signing in" },
      { url: "http://a.test/cb?synthetic words", title: "a.test/cb?synthetic words" },          // Chrome's title for a page without one
      { url: "https://a.test/", title: "Go to https://b.test/r?key=synthetic-key now" },
      { url: "data:text/html,<p>synthetic", title: "data:text/html,<p>synthetic" },
      { url: `https://a.test/${token}`, title: `the token is ${token}` },
      { url: "https://a.test/about", title: "About: us", extra: "synthetic" },
      { url: "https://a.test/cart.do;jsessionid=synthetic?item=5", title: "Cart" },
      { url: "view-source:https://user:synthetic@a.test/x", title: "view-source:https://user:synthetic@a.test/x" },
      { url: "https://a.test/confirm?synthetic0123456==", title: "a.test/confirm?synthetic0123456==" },
      // Chrome's titles for pages without one: a file, a host and a path in another script.
      { url: "file:///tmp/my%20page.html#synthetic", title: "my page.html#synthetic" },
      { url: "file:///tmp/page.html?code=synthetic%20two", title: "page.html?code=synthetic two" },
      { url: "http://xn--bcher-kva.example/cb?synthetic", title: "bücher.example/cb?synthetic" },
      { url: "http://a.test/%D7%A9%D7%9C?synthetic", title: "\u202aa.test/של?synthetic\u202c" },
      // Titles that only look like an address.
      { url: "https://kb.test/about", title: "About:config - Knowledge Base" },
      { url: "https://a.test/tickets#1", title: "Ticket #1" },
      { url: "https://a.test/q", title: "What does i&1==0 mean?" },
    ].map((t, i) => ({ id: i, inUse: false, ...t }));
    const found = await leftoverTabs({ extensionId: "a".repeat(32), token, openPage: extension({ leftovers: true }, (m, ws) => ws.send(JSON.stringify({ id: m.id, result: { tabs: answer } }))) });
    expect(JSON.stringify(found)).not.toMatch(/synthetic/);
    expect(JSON.stringify(found)).not.toContain(token);
    expect(found.tabs.map(t => [t.url, t.title])).toEqual([
      [`chrome-extension://${"a".repeat(32)}/connect.html`, ""],
      ["https://…@a.test/cb?code=…&page=…#…", "Signing in"],
      ["http://a.test/cb?…", ""],
      ["https://a.test/", "Go to https://b.test/r?key=… now"],
      ["data:text/html,…", ""],
      ["https://a.test/[redacted:extension-token]", "the token is [redacted:extension-token]"],
      ["https://a.test/about", "About: us"],
      ["https://a.test/cart.do;jsessionid=…?item=…", "Cart"],
      ["view-source:https://…@a.test/x", ""],
      ["https://a.test/confirm?…", ""],
      ["file:///tmp/my%20page.html#…", ""], ["file:///tmp/page.html?code=…", ""],
      ["http://xn--bcher-kva.example/cb?…", ""], ["http://a.test/%D7%A9%D7%9C?…", ""],
      ["https://kb.test/about", "About:config - Knowledge Base"],
      ["https://a.test/tickets#…", "Ticket #1"],
      ["https://a.test/q", "What does i&1==0 mean?"],
    ]);
  });

  test("errors come without them too, from the extension and from opening the page", async () => {
    const failing = await leftoverTabs({ extensionId: "a".repeat(32), token, openPage: extension({ leftovers: true }, (m, ws) => ws.send(JSON.stringify({ id: m.id, error: `Cannot access "https://a.test/?code=synthetic" with ${token}` }))) }).catch(e => String(e));
    expect(failing).toBe('Error: Cannot access "https://a.test/?code=…" with [redacted:extension-token]');
    const unopened = await leftoverTabs({ extensionId: "a".repeat(32), token, openPage: page => { throw new Error(`cannot open ${page}`); } }).catch(e => String(e));
    expect(unopened).toContain("cannot open chrome-extension://");
    expect(unopened).not.toContain(token);
  });

  test("an extension that is still at work has longer than one that doesn't answer, and is not called missing", async () => {
    const slow = (ms: number) => extension({ leftovers: true }, (m, ws) => setTimeout(() => ws.send(JSON.stringify({ id: m.id, result: { tabs: [tab] } })), ms));
    expect(await leftoverTabs({ extensionId: "a".repeat(32), token, openPage: slow(600), timeoutMs: 300 })).toEqual({ tabs: [tab] });
    await expect(leftoverTabs({ extensionId: "a".repeat(32), token, openPage: slow(600), close: "all", answerMs: 100 })).rejects.toThrow("not done yet. It may still be closing tabs");
  });

  test("the extension's time starts when its page is open: Chrome may take longer than that to open it", async () => {
    const answers = extension({ leftovers: true }, (m, ws) => ws.send(JSON.stringify({ id: m.id, result: { tabs: [tab] } })));
    const openPage = async (page: string) => { await Bun.sleep(400); answers(page); };
    expect(await leftoverTabs({ extensionId: "a".repeat(32), token, openPage, timeoutMs: 200 })).toEqual({ tabs: [tab] });
    // Over the link, the extension may have answered before that. Then it has its longer time already.
    const early = extension({ leftovers: true }, (m, ws) => setTimeout(() => ws.send(JSON.stringify({ id: m.id, result: { tabs: [tab] } })), 600));
    expect(await leftoverTabs({ extensionId: "a".repeat(32), token, openPage: async page => { early(page); await Bun.sleep(200); }, timeoutMs: 200 })).toEqual({ tabs: [tab] });
  });

  test("a Chrome that quits while the page still opens is an error like any other", async () => {
    const unhandled: unknown[] = [];
    const note = (error: unknown) => { unhandled.push(error); };
    process.on("unhandledRejection", note);
    try {
      const openPage = async (page: string) => {
        const ws = new WebSocket(new URL(page).searchParams.get("mcpRelayUrl")!);
        await new Promise(resolve => { ws.onopen = resolve; });
        ws.close();
        await Bun.sleep(200);
      };
      await expect(leftoverTabs({ extensionId: "a".repeat(32), token, openPage })).rejects.toThrow("the extension closed the connection");
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", note); }
  });
});

// ---------- which sessions, and when ----------

describe("session names and liveness", () => {
  test("a socket's session, with or without the workspace hash", () => {
    expect(sessionOfSocket("8896818306889f2c-a1b2c3d4-iso_login.sock")).toBe("a1b2c3d4-iso_login");
    expect(sessionOfSocket("8896818306889f2c-a1b2c3d4.sock")).toBe("a1b2c3d4");
    expect(sessionOfSocket("a1b2c3d4-x.sock")).toBe("a1b2c3d4-x");
    expect(sessionOfSocket("a1b2c3d4-x.session")).toBeUndefined();
  });
  test("only names rech makes count", () => {
    expect(isRechSession("a1b2c3d4")).toBe(true);
    expect(isRechSession("a1b2c3d4-iso-0123456789abcdef")).toBe(true);
    expect(isRechSession("a1b2c3d4-iso_login")).toBe(true);
    expect(isRechSession("default")).toBe(false);          // someone's own playwright-cli
    expect(isRechSession("my-session")).toBe(false);
    expect(isRechSession("a1b2c3d4-../x")).toBe(false);
    expect(sessionDisplayName("a1b2c3d4")).toBe("default");
    expect(sessionDisplayName("a1b2c3d4-iso_login")).toBe("iso_login");
  });
  test("liveRechSessions reads sockets, and session files on Windows", () => {
    const dir = mkdtempSync(join(root, "live-"));
    for (const f of ["8896818306889f2c-a1b2c3d4.sock", "8896818306889f2c-a1b2c3d4-iso_x.sock", "8896818306889f2c-default.sock", "a1b2c3d4-old.sock", "notes.txt"])
      writeFileSync(join(dir, f), "");
    expect([...liveRechSessions(dir, { platform: "darwin" })].sort()).toEqual(["a1b2c3d4", "a1b2c3d4-iso_x", "a1b2c3d4-old"]);
    const sessions = join(dir, "daemon", "8896818306889f2c");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "e5f6a7b8-pipe.session"), "{}");
    writeFileSync(join(sessions, "default.session"), "{}");
    const env = { PLAYWRIGHT_DAEMON_SESSION_DIR: join(dir, "daemon") };
    expect(liveRechSessions(join(dir, "none"), { platform: "win32", env })).toEqual(new Set(["e5f6a7b8-pipe"]));
    expect(liveRechSessions(join(dir, "none"), { platform: "linux", env })).toEqual(new Set());
  });
});

describe("idle reaping", () => {
  test("TTLs: bare --isolate after 15 minutes; everything else only when the daemon opts in", () => {
    expect(sessionTtlMs("a1b2c3d4-iso-0123456789abcdef")).toBe(15 * 60_000);
    expect(sessionTtlMs("a1b2c3d4-iso_login", { iso: 1, other: 0 })).toBe(0);
    expect(sessionTtlMs("a1b2c3d4", { iso: 1, other: 0 })).toBe(0);
    expect(sessionTtlMs("a1b2c3d4-work", { iso: 1, other: 86_400_000 })).toBe(86_400_000);
  });
  test("picks sessions past their TTL, oldest first, never a busy one or one with no TTL", () => {
    const now = 1_000_000;
    const activity = new Map([["a-iso-1", now - 5_000], ["a-iso-2", now - 9_000], ["a-iso-3", now - 1_000], ["a-busy-iso-4", now - 9_000], ["a-named", now - 99_000]]);
    const ttl = (s: string) => (s.includes("iso") ? 2_000 : 0);
    expect(idleSessions(activity, now, ttl, s => s.includes("busy"))).toEqual(["a-iso-2", "a-iso-1"]);
  });
  test("durations from the environment", () => {
    expect(envDurationMs(undefined, 5)).toBe(5);
    expect(envDurationMs("", 5)).toBe(5);
    expect(envDurationMs("900000", 5)).toBe(900_000);
    expect(envDurationMs("0", 5)).toBe(0);
    expect(envDurationMs("off", 5)).toBe(0);
    expect(envDurationMs("24h", 5)).toBe(86_400_000);
    expect(envDurationMs("90s", 5)).toBe(90_000);
    expect(envDurationMs("soon", 5)).toBe(5);
    expect(parseDurationMs("15m")).toBe(900_000);
    expect(parseDurationMs("2d")).toBe(172_800_000);
    expect(parseDurationMs("0")).toBe(0);
    expect(() => parseDurationMs("1 week")).toThrow("Durations look like");
  });
});

describe("the last tab", () => {
  test("RECH_CLOSE_TABS", () => {
    expect(tabPolicy(undefined)).toBe("auto");
    expect(tabPolicy("ALL")).toBe("all");
    expect(tabPolicy("keep-last")).toBe("keep-last");
    expect(tabPolicy("off")).toBe("off");
    expect(tabPolicy("yes please")).toBe("auto");
  });
  test("auto: macOS closes it (Chrome runs on with no window); elsewhere it stays unless another session holds Chrome open", () => {
    expect(keepLastTab({ policy: "auto", platform: "darwin", otherLiveOnSameBrowser: false })).toBe(false);
    expect(keepLastTab({ policy: "auto", platform: "win32", otherLiveOnSameBrowser: false })).toBe(true);
    expect(keepLastTab({ policy: "auto", platform: "linux", otherLiveOnSameBrowser: false })).toBe(true);
    expect(keepLastTab({ policy: "auto", platform: "win32", otherLiveOnSameBrowser: true })).toBe(false);
    expect(keepLastTab({ policy: "all", platform: "win32", otherLiveOnSameBrowser: false })).toBe(false);
    expect(keepLastTab({ policy: "keep-last", platform: "darwin", otherLiveOnSameBrowser: true })).toBe(true);
  });
  test("what the CLI and the log say", () => {
    expect(describeCloseTabs({ total: 3, closed: 3, failed: 0, visible: 0, blanked: false, ended: true })).toBe("closed 3 tabs");
    expect(describeCloseTabs({ total: 2, closed: 1, failed: 0, visible: 0, blanked: true, ended: false })).toBe("closed 1 tab, kept the last one on about:blank");
    expect(describeCloseTabs({ total: 2, closed: 0, failed: 2, visible: 0, blanked: false, ended: false })).toBe("closed 0 tabs, 2 tabs did not close");
  });
});

test("a failed open leaves only blank tabs, unless something had loaded", () => {
  const ext = `chrome-extension://${"m".repeat(32)}`;
  for (const url of ["about:blank", "about:blank#blocked", "", "chrome-error://chromewebdata/", `${ext}/connect.html?token=x`, `${ext}/session.html?opened=1`]) expect(onlyBlankTabs(`### Result\n- 0: (current) [](${url})\n`)).toBe(true);
  expect(onlyBlankTabs("- 0: (current) [](about:blank)\n- 1: [Shop](https://example.com/)\n")).toBe(false);
  expect(onlyBlankTabs("- 0: (current) [](https://example.com/slow)")).toBe(false);
  expect(onlyBlankTabs(`- 0: (current) [Status](${ext}/status.html)`)).toBe(false);
  expect(onlyBlankTabs("The browser 'x' is not open")).toBe(false);
});

test("the extension's pages are for persons, but for those where a session starts", () => {
  const page = (path: string) => `chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/${path}`;
  for (const path of ["status.html", "status.html?setup=1.x", "%73tatus.html", "connect.htmlx", "manifest.json"]) expect(isPersonsPage(page(path))).toBe(true);
  for (const address of [page("connect.html?token=x"), page("connect.html"), page("session.html#x"), "https://example.com/?next=chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/status.html", "about:blank", ""]) expect(isPersonsPage(address)).toBe(false);
});
