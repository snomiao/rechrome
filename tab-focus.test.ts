import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { createServer, type Server, type Socket } from "net";
import { join } from "path";
import { normalizeCommandArgs, unknownCommandHint } from "./rechrome.ts";
import {
  buildFocusTabCode,
  buildOpenBackgroundTabCode,
  buildRestoreBringToFrontCode,
  buildSuppressBringToFrontCode,
  extractBackgroundFlag,
  focusSessionTab,
  formatBackgroundOpenResult,
  formatFocusResult,
  openTabInBackground,
  parseBackgroundOpenResult,
  parseFocusArgs,
  parseFocusTabResult,
  parseTabSelectArgs,
  selectTabWithoutFocus,
} from "./session-tabs.ts";

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function runCode(code: string, page: any): Promise<any> {
  const fn = (0, eval)(`(${code})`);
  return JSON.parse(JSON.stringify(await fn(page)));
}

describe("CLI flag & argument parsing for open --bg, tab-select, focus", () => {
  test("normalizeCommandArgs treats --bg and --background as boolean flags on open and tab-new", () => {
    expect(normalizeCommandArgs(["open", "--bg", "example.com"])).toEqual(["open", "--bg", "https://example.com"]);
    expect(normalizeCommandArgs(["open", "--background", "localhost:3000"])).toEqual(["open", "--background", "http://localhost:3000"]);
    expect(normalizeCommandArgs(["tab-new", "--bg", "example.com"])).toEqual(["tab-new", "--bg", "https://example.com"]);
    expect(normalizeCommandArgs(["open", "--bg"])).toEqual(["open", "--bg"]);
  });

  test("extractBackgroundFlag strips --bg and --background before --", () => {
    expect(extractBackgroundFlag(["open", "--bg", "https://a.test"])).toEqual({ args: ["open", "https://a.test"], background: true });
    expect(extractBackgroundFlag(["open", "https://a.test", "--background"])).toEqual({ args: ["open", "https://a.test"], background: true });
    expect(extractBackgroundFlag(["open", "--bg"])).toEqual({ args: ["open"], background: true });
    expect(extractBackgroundFlag(["open", "https://a.test"])).toEqual({ args: ["open", "https://a.test"], background: false });
    expect(extractBackgroundFlag(["tab-new", "--background", "https://b.test"])).toEqual({ args: ["tab-new", "https://b.test"], background: true });
    expect(extractBackgroundFlag(["open", "--", "--bg"])).toEqual({ args: ["open", "--", "--bg"], background: false });
  });

  test("parseTabSelectArgs accepts non-negative integer indices and defers help/invalid forms", () => {
    expect(parseTabSelectArgs(["tab-select", "0"])).toEqual({ index: 0, json: false });
    expect(parseTabSelectArgs(["tab-select", "3", "--json"])).toEqual({ index: 3, json: true });
    expect(parseTabSelectArgs(["tab-select", "--help"])).toBeUndefined();
    expect(parseTabSelectArgs(["tab-select", "-h"])).toBeUndefined();
    expect(parseTabSelectArgs(["tab-select"])).toBeUndefined();
    expect(parseTabSelectArgs(["tab-select", "-1"])).toBeUndefined();
    expect(parseTabSelectArgs(["tab-select", "1.5"])).toBeUndefined();
    expect(parseTabSelectArgs(["tab-select", "abc"])).toBeUndefined();
    expect(parseTabSelectArgs(["tab-select", "0", "1"])).toBeUndefined();
  });

  test("parseFocusArgs accepts optional non-negative integer index and rejects bad args", () => {
    expect(parseFocusArgs(["focus"])).toEqual({ index: undefined });
    expect(parseFocusArgs(["focus", "0"])).toEqual({ index: 0 });
    expect(parseFocusArgs(["focus", "12"])).toEqual({ index: 12 });
    expect(() => parseFocusArgs(["focus", "-1"])).toThrow(/non-negative integer/);
    expect(() => parseFocusArgs(["focus", "1.5"])).toThrow(/non-negative integer/);
    expect(() => parseFocusArgs(["focus", "nope"])).toThrow(/non-negative integer/);
    expect(() => parseFocusArgs(["focus", "0", "1"])).toThrow(/unexpected argument/);
    expect(() => parseFocusArgs(["focus", "--bogus"])).toThrow(/unknown option/);
  });

  test("unknownCommandHint suggests focus on typo", () => {
    const hint = unknownCommandHint("Unknown command: focs\nUsage:\n  open\n");
    expect(hint).toContain('Did you mean "focus"?');
  });
});

describe("buildOpenBackgroundTabCode", () => {
  class FakePage {
    broughtToFront = 0;
    constructor(readonly ctx: FakeContext, readonly _url: string, readonly _title: string) {}
    context() { return this.ctx; }
    url() { return this._url; }
    async title() { return this._title; }
    waitForTimeout() { return Promise.resolve(); }
    async bringToFront() { this.broughtToFront++; }
  }

  class FakeContext {
    pagesList: FakePage[] = [];
    cdpCalls: Array<{ scope: "browser" | "page"; method: string; params?: any }> = [];
    detached = 0;
    browserContextId?: string;
    rejectContextId = false;
    hasBrowserCdp = true;

    pages() { return this.pagesList; }
    browser() {
      if (!this.hasBrowserCdp) return null;
      return {
        newBrowserCDPSession: async () => ({
          send: async (method: string, params?: any) => {
            this.cdpCalls.push({ scope: "browser", method, params });
            if (method === "Target.createTarget") {
              if (this.rejectContextId && params?.browserContextId) throw new Error("Failed to find browser context");
              const created = new FakePage(this, params.url, `Title ${params.url}`);
              this.pagesList.push(created);
              return { targetId: `tid-${this.pagesList.length}` };
            }
            return {};
          },
          detach: async () => { this.detached++; },
        }),
      };
    }
    async newCDPSession(_page: FakePage) {
      return {
        send: async (method: string, params?: any) => {
          this.cdpCalls.push({ scope: "page", method, params });
          if (method === "Target.getTargetInfo") {
            return { targetInfo: this.browserContextId ? { browserContextId: this.browserContextId } : {} };
          }
          if (method === "Target.createTarget") {
            const created = new FakePage(this, params.url, `Title ${params.url}`);
            this.pagesList.push(created);
            return { targetId: `tid-page-${this.pagesList.length}` };
          }
          return {};
        },
        detach: async () => { this.detached++; },
      };
    }
  }

  test("opens a background tab via browser CDP Target.createTarget({ url, background: true }) without focusing", async () => {
    const ctx = new FakeContext();
    const first = new FakePage(ctx, "https://a.test", "A");
    ctx.pagesList.push(first);

    const res = await runCode(buildOpenBackgroundTabCode("https://bg.test"), first);
    expect(res.targetId).toBe("tid-2");
    expect(res.index).toBe(1);
    expect(res.url).toBe("https://bg.test");
    expect(res.tabs).toEqual([
      { index: 0, current: true, url: "https://a.test", title: "A" },
      { index: 1, current: false, url: "https://bg.test", title: "Title https://bg.test" },
    ]);
    expect(ctx.cdpCalls.filter(c => c.method === "Target.createTarget")).toEqual([
      { scope: "browser", method: "Target.createTarget", params: { url: "https://bg.test", background: true } },
    ]);
    expect(first.broughtToFront).toBe(0);
    expect(ctx.pagesList[1]!.broughtToFront).toBe(0);
    expect(ctx.detached).toBe(2); // pageCdp + browserCdp
  });

  test("forwards browserContextId and retries without it if rejected", async () => {
    const ctx = new FakeContext();
    ctx.browserContextId = "ctx-123";
    ctx.rejectContextId = true;
    const first = new FakePage(ctx, "https://a.test", "A");
    ctx.pagesList.push(first);

    const res = await runCode(buildOpenBackgroundTabCode("https://bg.test"), first);
    expect(res.index).toBe(1);
    expect(ctx.cdpCalls.filter(c => c.method === "Target.createTarget")).toEqual([
      { scope: "browser", method: "Target.createTarget", params: { url: "https://bg.test", background: true, browserContextId: "ctx-123" } },
      { scope: "browser", method: "Target.createTarget", params: { url: "https://bg.test", background: true } },
    ]);
  });

  test("falls back to page CDP session when browser.newBrowserCDPSession is unavailable", async () => {
    const ctx = new FakeContext();
    ctx.hasBrowserCdp = false;
    const first = new FakePage(ctx, "https://a.test", "A");
    ctx.pagesList.push(first);

    const res = await runCode(buildOpenBackgroundTabCode("https://fallback.test"), first);
    expect(res.targetId).toBe("tid-page-2");
    expect(res.index).toBe(1);
    expect(ctx.cdpCalls.filter(c => c.method === "Target.createTarget")).toEqual([
      { scope: "page", method: "Target.createTarget", params: { url: "https://fallback.test", background: true } },
    ]);
  });
});

describe("bringToFront suppression, restoration, and explicit focus code", () => {
  class ProtoPage {
    focused = 0;
    constructor(readonly pagesRef: ProtoPage[], readonly _url: string, readonly _title: string) {}
    context() { return { pages: () => this.pagesRef }; }
    url() { return this._url; }
    async title() { return this._title; }
    async bringToFront() { this.focused++; }
  }

  test("suppresses prototype bringToFront during tab-select and restores cleanly", async () => {
    const pages: ProtoPage[] = [];
    pages.push(new ProtoPage(pages, "https://a.test", "A"));
    pages.push(new ProtoPage(pages, "https://b.test", "B"));

    await runCode(buildSuppressBringToFrontCode(), pages[0]!);
    await pages[1]!.bringToFront();
    expect(pages[1]!.focused).toBe(0);

    await runCode(buildRestoreBringToFrontCode(), pages[0]!);
    expect(Object.prototype.hasOwnProperty.call(pages[1]!, "bringToFront")).toBe(false);
    await pages[1]!.bringToFront();
    expect(pages[1]!.focused).toBe(1);
  });

  test("suppresses own-property bringToFront and restores it without deleting", async () => {
    let focused = 0;
    const pages: any[] = [];
    const plain = {
      context: () => ({ pages: () => pages }),
      url: () => "https://plain.test",
      title: async () => "Plain",
      bringToFront: async () => { focused++; },
    };
    pages.push(plain);

    await runCode(buildSuppressBringToFrontCode(), plain);
    await plain.bringToFront();
    expect(focused).toBe(0);

    await runCode(buildRestoreBringToFrontCode(), plain);
    await plain.bringToFront();
    expect(focused).toBe(1);
  });

  test("buildFocusTabCode invokes the real bringToFront even if suppression marker is still attached", async () => {
    const pages: ProtoPage[] = [];
    pages.push(new ProtoPage(pages, "https://a.test", "A"));
    pages.push(new ProtoPage(pages, "https://b.test", "B"));

    await runCode(buildSuppressBringToFrontCode(), pages[0]!);
    const res = await runCode(buildFocusTabCode(), pages[1]!);
    expect(pages[1]!.focused).toBe(1);
    expect(res).toEqual({ index: 1, url: "https://b.test", title: "B" });
  });

  test("result parsers and formatters", () => {
    const bg = parseBackgroundOpenResult(JSON.stringify({
      result: JSON.stringify({
        targetId: "t1",
        index: 1,
        url: "https://b.test",
        tabs: [
          { index: 0, current: true, url: "https://a.test", title: "A" },
          { index: 1, current: false, url: "https://b.test", title: "B" },
        ],
      }),
    }));
    expect(bg?.index).toBe(1);
    expect(formatBackgroundOpenResult(bg!)).toBe(
      "Opened background tab 1: https://b.test\n### Open tabs\n- 0: (current) [A](https://a.test)\n- 1: [B](https://b.test)\n",
    );

    const foc = parseFocusTabResult(JSON.stringify({
      result: JSON.stringify({ index: 2, url: "https://c.test", title: "C" }),
    }));
    expect(foc).toEqual({ index: 2, url: "https://c.test", title: "C" });
    expect(formatFocusResult(foc!)).toBe("Focused tab 2: [C](https://c.test)\n");
  });
});

describe("socket helpers: openTabInBackground, selectTabWithoutFocus, focusSessionTab", () => {
  test("selectTabWithoutFocus suppresses bringToFront around tab-select and restores even on out-of-range error", async () => {
    const root = mkdtempSync("/tmp/tf-");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const cliDir = join(root, "cli");
    mkdirSync(cliDir, { recursive: true });
    const sockPath = join(cliDir, "1111222233334444-a1b2c3d4.sock");

    const brought: number[] = [];
    const pages: any[] = [];
    const makePage = (idx: number, url: string) => ({
      context: () => ({
        pages: () => pages,
        browser: () => ({
          newBrowserCDPSession: async () => ({
            send: async (method: string, params?: any) => {
              if (method === "Target.createTarget" && params?.background === true) {
                pages.push(makePage(pages.length, params.url));
                return { targetId: `bg-${pages.length}` };
              }
              throw new Error(`unexpected CDP ${method}`);
            },
            detach: async () => {},
          }),
        }),
        newCDPSession: async () => ({ send: async () => ({ targetInfo: {} }), detach: async () => {} }),
      }),
      url: () => url,
      title: async () => `Tab ${idx}`,
      waitForTimeout: () => Promise.resolve(),
      bringToFront: async () => { brought.push(idx); },
    });
    pages.push(makePage(0, "https://zero.test"));
    pages.push(makePage(1, "https://one.test"));
    let current = 0;

    const server: Server = createServer((s: Socket) => {
      let buf = "";
      s.on("data", async chunk => {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const msg = JSON.parse(buf.slice(0, nl));
        const [cmd, arg] = msg.params.args._ as [string, string];
        const reply = (result: any) => s.end(JSON.stringify({ id: msg.id, result }) + "\n");
        if (cmd === "run-code") {
          try {
            const out = await runCode(arg, pages[current]!);
            reply({ isError: false, text: JSON.stringify({ result: JSON.stringify(out) }) });
          } catch (e: any) {
            reply({ isError: true, text: String(e?.message ?? e) });
          }
          return;
        }
        if (cmd === "tab-select") {
          const idx = Number(arg);
          const tab = pages[idx];
          if (!tab) return reply({ isError: true, text: `### Error\nError: Tab ${idx} not found` });
          // Mirrors Playwright MCP Context.selectTab(): calls tab.page.bringToFront() before setting _currentTab!
          await tab.bringToFront();
          current = idx;
          const md = ["### Open tabs", ...pages.map((p, i) => `- ${i}: ${i === current ? "(current) " : ""}[Tab ${i}](${p.url()})`)].join("\n");
          return reply({ isError: false, text: md });
        }
        reply({ isError: true, text: `unknown ${cmd}` });
      });
    });
    await new Promise<void>(r => server.listen(sockPath, r));
    cleanups.push(() => server.close());

    const target = { socketRoot: cliDir, session: "a1b2c3d4", cwd: root };

    // 1. tab-select switches active page WITHOUT calling bringToFront
    const sel = await selectTabWithoutFocus({ ...target, index: 1 });
    expect(sel.ended).toBe(false);
    if (!sel.ended) {
      expect(sel.isError).toBe(false);
      expect(sel.text).toContain("- 1: (current)");
    }
    expect(current).toBe(1);
    expect(brought).toEqual([]);

    // 2. out-of-range tab-select returns error AND still restores bringToFront on all tabs
    const bad = await selectTabWithoutFocus({ ...target, index: 9 });
    expect(bad.ended).toBe(false);
    if (!bad.ended) expect(bad.isError).toBe(true);
    expect(brought).toEqual([]);

    // 3. openTabInBackground creates tab 2 via Target.createTarget({ url, background: true }) without switching current or focusing
    const bg = await openTabInBackground({ ...target, url: "https://two.test" });
    expect(bg.ended).toBe(false);
    if (!bg.ended && !bg.isError) {
      expect(bg.index).toBe(2);
      expect(bg.url).toBe("https://two.test");
    }
    expect(current).toBe(1);
    expect(brought).toEqual([]);

    // 4. focusSessionTab (no index) calls bringToFront on current tab (1)
    const f1 = await focusSessionTab(target);
    expect(f1.ended).toBe(false);
    if (!f1.ended && !f1.isError) {
      expect(f1.index).toBe(1);
      expect(f1.url).toBe("https://one.test");
    }
    expect(brought).toEqual([1]);

    // 5. focusSessionTab (index 2) switches to tab 2 AND calls bringToFront ONCE on tab 2
    const f2 = await focusSessionTab({ ...target, index: 2 });
    expect(f2.ended).toBe(false);
    if (!f2.ended && !f2.isError) {
      expect(f2.index).toBe(2);
      expect(f2.url).toBe("https://two.test");
    }
    expect(current).toBe(2);
    expect(brought).toEqual([1, 2]);
  });
});

// ---------- full daemon + CLI end-to-end integration ----------

const MODULES = [
  "rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts",
  "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts",
  "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts",
  "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts",
  "client-daemon.ts", "session-tabs.ts", "record.ts", "scoped-upload.ts", "editor-input.ts",
  "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts",
  "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml",
];

const FAKE_CLI = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
const argv = process.argv.slice(2);
const session = (argv.find(a => a.startsWith("-s=")) ?? "-s=default").slice(3);
const [cmd, ...params] = argv.filter(a => !a.startsWith("-s="));
const root = dirname(process.env.PLAYWRIGHT_SOCKETS_DIR);
const sockDir = join(process.env.PLAYWRIGHT_SOCKETS_DIR, "cli");
mkdirSync(sockDir, { recursive: true });
const sock = join(sockDir, "0123456789abcdef-" + session + ".sock");
const stateFile = join(root, "state", session + ".json");
appendFileSync(join(root, "cli.log"), JSON.stringify({
  cmd, params, session, bgEnv: process.env.PLAYWRIGHT_MCP_BACKGROUND ?? null,
}) + "\n");
let st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null;
const save = () => writeFileSync(stateFile, JSON.stringify(st));
const out = s => process.stdout.write(s + "\n");
const list = () => "### Open tabs\n" + st.tabs.map((t, i) => "- " + i + ": " + (i === st.current ? "(current) " : "") + "[" + t.url + "](" + t.url + ")").join("\n");
if (cmd === "close") {
  if (!st) { out("Browser '" + session + "' is not open."); process.exit(0); }
  rmSync(stateFile, { force: true }); rmSync(sock, { force: true });
  out("Browser '" + session + "' closed\n"); process.exit(0);
}
if (cmd === "open" && !st) {
  st = { tabs: [{ url: params[0] ?? "about:blank" }], current: 0 }; save();
  const browser = Bun.spawn([process.execPath, join(root, "fake-browser.ts"), sock, stateFile, join(root, "browser.log"), session], { stdio: ["ignore", "ignore", "ignore"] });
  browser.unref();
  appendFileSync(join(root, "pids"), browser.pid + "\n");
  for (let i = 0; i < 200 && !existsSync(sock); i++) Bun.sleepSync(20);
  out("### Browser " + session + " opened"); out(list()); process.exit(0);
}
if (!st) { process.stderr.write("The browser '" + session + "' is not open, please run open first\n"); process.exit(1); }
if (cmd === "open" || cmd === "goto") st.tabs[st.current].url = params[0];
else if (cmd === "tab-new") { st.tabs.push({ url: params[0] ?? "about:blank" }); st.current = st.tabs.length - 1; }
else if (cmd !== "tab-list") { out("### Error\nError: unknown command " + cmd); process.exit(0); }
save(); out(list());
`;

const FAKE_BROWSER = String.raw`
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "fs";
const [sock, stateFile, logFile, session] = process.argv.slice(2);
const log = e => appendFileSync(logFile, JSON.stringify({ session, ...e }) + "\n");
const load = () => JSON.parse(readFileSync(stateFile, "utf8"));
const save = st => writeFileSync(stateFile, JSON.stringify(st));
setInterval(() => { if (!existsSync(stateFile)) { rmSync(sock, { force: true }); process.exit(0); } }, 100);

class Page {
  constructor(ctx, tab) { this.ctx = ctx; this.tab = tab; }
  context() { return this.ctx; }
  url() { return this.tab.url; }
  async title() { return this.tab.url; }
  waitForTimeout(ms) { return Bun.sleep(Math.min(ms, 10)); }
  async bringToFront() { log({ event: "bringToFront", url: this.tab.url }); }
}

const st0 = load();
const ctx = {
  _pages: [],
  pages() { return this._pages; },
  browser() {
    return {
      newBrowserCDPSession: async () => ({
        send: async (method, params) => {
          log({ event: "cdp", method, params });
          if (method === "Target.createTarget") {
            const tab = { url: params.url };
            const p = new Page(ctx, tab);
            ctx._pages.push(p);
            const cur = load();
            cur.tabs.push(tab);
            save(cur);
            return { targetId: "tid-" + ctx._pages.length };
          }
          return {};
        },
        detach: async () => {},
      }),
    };
  },
  async newCDPSession() {
    return { send: async () => ({ targetInfo: {} }), detach: async () => {} };
  },
};
for (const tab of st0.tabs) ctx._pages.push(new Page(ctx, tab));
let current = st0.current;

Bun.listen({ unix: sock, socket: { async data(s, d) {
  const msg = JSON.parse(String(d).split("\n")[0]);
  const [cmd, arg] = msg.params.args._;
  const reply = result => { s.write(JSON.stringify({ id: msg.id, result }) + "\n"); s.end(); };
  if (cmd === "run-code") {
    try {
      const out = await (0, eval)("(" + arg + ")")(ctx._pages[current]);
      return reply({ isError: false, text: JSON.stringify({ result: JSON.stringify(out) }) });
    } catch (e) {
      return reply({ isError: true, text: String(e?.message ?? e) });
    }
  }
  if (cmd === "tab-select") {
    const idx = Number(arg);
    const target = ctx._pages[idx];
    if (!target) return reply({ isError: true, text: "### Error\nError: Tab " + idx + " not found" });
    // Exact mirror of Playwright MCP Context.selectTab(): calls target.bringToFront()
    await target.bringToFront();
    current = idx;
    const st = load(); st.current = current; save(st);
    const md = "### Open tabs\n" + ctx._pages.map((p, i) => "- " + i + ": " + (i === current ? "(current) " : "") + "[" + p.url() + "](" + p.url() + ")").join("\n");
    return reply({ isError: false, text: md });
  }
  reply({ isError: true, text: "unknown " + cmd });
} } });
`;

test("end-to-end: open --bg, non-focus-stealing tab-select, and explicit focus through real daemon + CLI", async () => {
  const root = await mkdtemp("/tmp/rtab-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reserve.port!;
  reserve.stop(true);

  for (const dir of [".rechrome", "secret-rules", "state", "s"]) await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "fake-cli.ts"), FAKE_CLI);
  await writeFile(join(root, "fake-browser.ts"), FAKE_BROWSER);
  for (const f of ["pids", "cli.log", "browser.log"]) await writeFile(join(root, f), "");
  cleanups.push(async () => {
    for (const p of (await readFile(join(root, "pids"), "utf8")).split("\n").filter(Boolean)) {
      try { process.kill(Number(p)); } catch {}
    }
  });
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "token-QA" } }));
  const listener = { name: "qa", host: "127.0.0.1", port, key: "k".repeat(24), profiles: ["qa"] };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));

  const hostEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))),
    HOME: root,
    USERPROFILE: root,
    PLAYWRIGHT_SOCKETS_DIR: join(root, "s"),
    PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}`,
    RECHROME_URL: `http://${listener.key}@127.0.0.1:${port}/?profile=qa`,
    RECH_NO_CLIENT_DAEMON: "1",
  };
  const daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => daemon.kill());
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/ping`, { headers: { Authorization: `Bearer ${listener.key}` } }).then(r => r.ok).catch(() => false)) break;
    await Bun.sleep(100);
  }

  const rech = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "--profile", "qa", ...args], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  const readLog = (f: string) => readFileSync(join(root, f), "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));

  // 1. Cold-start `open --bg` strips `--bg` from playwright-cli argv and passes PLAYWRIGHT_MCP_BACKGROUND=1
  const r0 = await rech("open", "--bg", "a.test");
  expect(r0.code).toBe(0);
  const openEntry = readLog("cli.log").find((e: any) => e.cmd === "open");
  expect(openEntry.params).toEqual(["https://a.test"]);
  expect(openEntry.bgEnv).toBe("1");

  // 2. Existing-session `open --bg` opens a background tab via CDP Target.createTarget({ url, background: true })
  const r1 = await rech("open", "--bg", "b.test");
  expect(r1.code).toBe(0);
  expect(r1.stdout).toContain("Opened background tab 1: https://b.test");
  expect(r1.stdout).toContain("- 0: (current) [https://a.test](https://a.test)");
  expect(r1.stdout).toContain("- 1: [https://b.test](https://b.test)");

  // 3. Existing-session `open --background` and `tab-new --bg` also open background tabs via CDP
  const r2 = await rech("open", "--background", "https://c.test");
  expect(r2.code).toBe(0);
  expect(r2.stdout).toContain("Opened background tab 2: https://c.test");

  const r3 = await rech("tab-new", "--bg", "d.test");
  expect(r3.code).toBe(0);
  expect(r3.stdout).toContain("Opened background tab 3: https://d.test");

  // 4. `tab-select 1` switches active tab WITHOUT calling bringToFront()!
  const r4 = await rech("tab-select", "1");
  expect(r4.code).toBe(0);
  expect(r4.stdout).toContain("- 1: (current) [https://b.test](https://b.test)");

  // Verify ZERO bringToFront events occurred across all background opens and tab-select!
  const eventsBeforeFocus = readLog("browser.log");
  expect(eventsBeforeFocus.filter((e: any) => e.event === "bringToFront")).toEqual([]);
  expect(eventsBeforeFocus.filter((e: any) => e.event === "cdp" && e.method === "Target.createTarget")).toEqual([
    expect.objectContaining({ params: { url: "https://b.test", background: true } }),
    expect.objectContaining({ params: { url: "https://c.test", background: true } }),
    expect.objectContaining({ params: { url: "https://d.test", background: true } }),
  ]);

  // 5. `focus` (no arg) brings current tab (tab 1: https://b.test) to foreground
  const r5 = await rech("focus");
  expect(r5.code).toBe(0);
  expect(r5.stdout).toContain("Focused tab 1: [https://b.test](https://b.test)");

  // 6. `focus 2` selects tab 2 AND brings it to foreground ONCE
  const r6 = await rech("focus", "2");
  expect(r6.code).toBe(0);
  expect(r6.stdout).toContain("Focused tab 2: [https://c.test](https://c.test)");

  const focusEvents = readLog("browser.log").filter((e: any) => e.event === "bringToFront");
  expect(focusEvents.map((e: any) => e.url)).toEqual(["https://b.test", "https://c.test"]);

  // 7. `focus --help` works even without RECHROME_URL; invalid `focus -1` fails cleanly
  const helpProc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "focus", "--help"], {
    cwd: root,
    env: { ...hostEnv, RECHROME_URL: "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await helpProc.exited).toBe(0);
  expect(await new Response(helpProc.stdout).text()).toContain("Usage: rech focus [index]");

  const badFocus = await rech("focus", "-1");
  expect(badFocus.code).toBe(2);
  expect(badFocus.stderr).toContain("non-negative integer");

  // 8. Non-existent tab index returns an error without focusing anything
  const missingFocus = await rech("focus", "99");
  expect(missingFocus.code).toBe(1);
  expect(missingFocus.stderr).toContain("Tab 99 not found");
  expect(readLog("browser.log").filter((e: any) => e.event === "bringToFront").length).toBe(2);
});
