// #183 end to end through a real daemon and the real `rech` client: ending a session closes the
// tabs it drives. playwright-cli is a stand-in whose "browser" (the session's cliDaemon socket)
// runs the daemon's actual close-tabs run-code against stand-in tabs kept in a state file, and
// hangs up when its last tab closes, as the real one does. With `modern` the pair stands for a CLI
// and an extension from #184 on: it closes tabs itself, says why a session ends, and a session that
// opens again takes back the tabs a killed browser process left.
import { afterAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { basename, dirname, join } from "path";
import { createShare, redeemInvite, writeShares, type ShareConfig } from "./shares.ts";
import { bearerOf } from "./secret.ts";

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const cleanups: Array<() => unknown> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

const FAKE_CLI = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
const argv = process.argv.slice(2);
if (argv.includes("--help")) { process.stdout.write("Usage: playwright-cli\n"); process.exit(0); }
// Like the real CLI: "-s a" with a space is a session option too, and two of them make one odd name.
const spaced = argv.indexOf("-s"), own = (argv.find(a => a.startsWith("-s=")) ?? "-s=default").slice(3);
const session = spaced < 0 ? own : argv[spaced + 1] + "," + own;
// Like the real CLI, it takes options before the command too.
const rest = argv.filter((a, i) => !a.startsWith("-s=") && (spaced < 0 || (i !== spaced && i !== spaced + 1)));
const at = rest.findIndex(a => !a.startsWith("-"));
const cmd = rest[at], params = rest.filter((_, i) => i !== at);
const operand = params.find(a => !a.startsWith("-"));
const root = dirname(process.env.PLAYWRIGHT_SOCKETS_DIR);
const sockDir = join(process.env.PLAYWRIGHT_SOCKETS_DIR, "cli");
mkdirSync(sockDir, { recursive: true });
// As the real CLI names it: <workspace hash>-<session>.sock
const sock = join(sockDir, "0123456789abcdef-" + session + ".sock");
const stateFile = join(root, "state", session + ".json");
const modern = existsSync(join(root, "modern"));
const extension = process.env.PLAYWRIGHT_MCP_EXTENSION_SESSION;
appendFileSync(join(root, "cli.log"), JSON.stringify({ t: Date.now(), cmd, params, session, extension, background: process.env.PLAYWRIGHT_MCP_BACKGROUND }) + "\n");
let st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null;
const save = () => writeFileSync(stateFile, JSON.stringify(st));
const out = s => process.stdout.write(s + "\n");
const list = () => st.tabs.map((t, i) => "- " + i + ": " + (i === st.current ? "(current) " : "") + "[" + t.url + "](" + t.url + ")").join("\n");
const json = params.includes("--json");
const alive = () => { try { process.kill(st.pid, 0); return true; } catch { return false; } };
let tookBack = 0;
if (cmd === "open" && operand?.includes("no-answer")) { out("### Error\nError: Extension connection timeout"); process.exit(1); }
const silent = join(root, "no-answers"), left = existsSync(silent) ? Number(readFileSync(silent, "utf8")) : 0; // so many times, the extension does not answer
if (cmd === "open" && left > 0) { writeFileSync(silent, String(left - 1)); process.stderr.write("Error: Extension connection timeout\n"); process.exit(1); }
if (st?.pid && !alive()) { if (cmd === "open" && !JSON.parse(extension ?? "{}").fresh) tookBack = st.tabs.length; else st = null; rmSync(sock, { force: true }); }
if (cmd === "close" && params.some(p => p !== "--raw" && p !== "--json")) { out("Unknown option"); process.exit(1); }
if (cmd === "tab-list" && existsSync(join(root, "slow"))) Bun.sleepSync(7_000);
if (cmd === "close") {
  if (!st) { out(json ? JSON.stringify({ session, status: "not-open" }) : "Browser '" + session + "' is not open."); process.exit(0); }
  rmSync(stateFile, { force: true }); rmSync(sock, { force: true });
  out(json ? JSON.stringify({ session, status: "closed" }) : "Browser '" + session + "' closed\n"); process.exit(0);
}
if (cmd === "open" && (!st || tookBack)) {
  if (!tookBack) { st = { tabs: [{ url: operand ?? "about:blank" }], current: 0 }; save(); }
  else if (!process.env.PLAYWRIGHT_MCP_EXTENSION_RESUME) { st.tabs[st.current].url = operand; save(); }
  const browser = Bun.spawn([process.execPath, join(root, "fake-browser.ts"), sock, stateFile, join(root, "browser.log"), session, String(modern), String(tookBack)], { stdio: ["ignore", "ignore", "ignore"] });
  browser.unref();
  appendFileSync(join(root, "pids"), browser.pid + "\n");
  if (modern) { st.pid = browser.pid; save(); }
  for (let i = 0; i < 200 && !existsSync(sock); i++) Bun.sleepSync(20);
  if (operand?.includes("late")) { process.stderr.write("The browser '" + session + "' is not open, please run open first\n"); process.exit(1); } // it runs, but the command failed
  out("### Browser " + session + " opened"); out(list()); process.exit(0);
}
if (!st) { process.stderr.write("The browser '" + session + "' is not open, please run open first\n"); process.exit(1); }
if (cmd === "open" || cmd === "goto") st.tabs[st.current].url = operand;
else if (cmd === "type" || cmd === "eval") {}
else if (cmd === "click") st.tabs[st.current].url = operand; // a link to there
else if (cmd === "snapshot") {
  // Takes a while, and shows the tab that is current by then.
  const wait = f => { for (let i = 0; i < 500 && !existsSync(join(root, f)); i++) Bun.sleepSync(20); };
  wait("snapshot-goes-on");
  st = JSON.parse(readFileSync(stateFile, "utf8")); out("### Result\n" + list());
  writeFileSync(join(root, "snapshot-taken"), "");
  wait("snapshot-ends"); process.exit(0);
}
else if (cmd === "tab-new") { st.tabs.push({ url: operand ?? "about:blank" }); st.current = st.tabs.length - 1; }
else if (cmd === "tab-select") st.current = Number(operand);
else if (cmd !== "tab-list") { out("### Error\nError: unknown command " + cmd); process.exit(0); }
save(); out("### Result\n" + list());
`;

// The session's browser: answers on its cliDaemon socket until its state file goes.
const FAKE_BROWSER = String.raw`
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
const [sock, stateFile, logFile, session, modern, tookBack] = process.argv.slice(2);
const log = e => appendFileSync(logFile, JSON.stringify({ t: Date.now(), session, ...e }) + "\n");
const load = () => JSON.parse(readFileSync(stateFile, "utf8"));
const save = st => writeFileSync(stateFile, JSON.stringify(st));
setInterval(() => { if (!existsSync(stateFile)) { rmSync(sock, { force: true }); process.exit(0); } }, 100);
class Page {
  constructor(tabs, tab) { this.tabs = tabs; this.tab = tab; this.closed = false; }
  context() { return { pages: () => this.tabs.filter(p => !p.closed) }; }
  isClosed() { return this.closed; }
  url() { return this.tab.url; }
  async evaluate() { if (this.tab.url.includes("slow")) await Bun.sleep(3500); return this.tab.url.includes("visible") ? "visible" : "hidden"; }
  waitForTimeout(ms) { return Bun.sleep(ms); }
  async goto(url) { this.tab.url = url; }
  async close() { if (this.tab.url.includes("slow")) await Bun.sleep(3500); this.closed = true; }
}
// From #184 on: whoever watches is told why the session ends.
const watchers = new Set();
const extension = process.env.PLAYWRIGHT_MCP_EXTENSION_SESSION ? JSON.parse(process.env.PLAYWRIGHT_MCP_EXTENSION_SESSION) : undefined;
const endSession = (cause, detail) => {
  if (!existsSync(join(dirname(stateFile), "..", "says-nothing"))) for (const w of watchers) w.end(JSON.stringify({ method: "ended", params: { cause, detail } }) + "\n");
  rmSync(stateFile, { force: true }); rmSync(sock, { force: true }); setTimeout(() => process.exit(0), 100);
};
const methods = {
  focus: ({ index }) => {
    log({ cmd: "focus", index });
    const st = load();
    if (index !== undefined && !st.tabs[index]) throw new Error("Tab " + index + " not found");
    st.current = index ?? st.current; save(st);
    return { index: st.current, url: st.tabs[st.current].url };
  },
  watch: (_, s) => { watchers.add(s); return { pid: process.pid, ...(extension ? { extension: { version: "0.2.4", graceMs: extension.graceMs, tookBack: Number(tookBack) } } : {}) }; },
  endTabs: ({ keep, skipVisible }) => {
    log({ cmd: "end-tabs", opts: { keep: !!keep, skipVisible: !!skipVisible } });
    if (!extension) throw new Error("This extension does not close tabs itself");
    const st = load(), report = { total: 0, closed: 0, failed: 0, visible: 0, blanked: false, yours: 0, kept: 0 };
    if (keep) return { ...report, total: st.tabs.length, kept: st.tabs.length };
    st.tabs = st.tabs.filter(t => {
      if (t.url.includes("users-own")) { report.yours++; return true; }
      report.total++;
      if (t.url.includes("stuck")) { report.failed++; return true; }
      report.closed++; return false;
    });
    st.current = 0;
    if (st.tabs.length) save(st); else setTimeout(() => endSession("command", "its last tab was closed by command"), 20);
    return report;
  },
};
Bun.listen({ unix: sock, socket: { async data(s, d) {
  const msg = JSON.parse(String(d).split("\n")[0]);
  if (msg.method !== "run") {
    try {
      if (modern !== "true" || !methods[msg.method]) throw new Error("Unknown method: " + msg.method);
      s.write(JSON.stringify({ id: msg.id, result: methods[msg.method](msg.params, s) }) + "\n");
    } catch (e) { s.write(JSON.stringify({ id: msg.id, error: e.message }) + "\n"); }
    return;
  }
  const [cmd, code] = msg.params.args._;
  const reply = result => { s.write(JSON.stringify({ id: msg.id, result }) + "\n"); s.end(); };
  if (cmd === "run-code" && code.includes('const opts = {"keepLast"')) {
    const opts = JSON.parse(code.match(/const opts = (\{[^}]*\});/)[1]);
    log({ cmd: "close-tabs", opts });
    const st = load();
    const pages = []; for (const tab of st.tabs) pages.push(new Page(pages, tab));
    const current = pages[st.current];
    const result = await (0, eval)("(" + code + ")")(current);
    const left = pages.filter(p => !p.closed);
    save({ tabs: left.map(p => p.tab), current: Math.max(0, left.indexOf(current)) });
    log({ cmd: "close-tabs-done", result });
    return reply({ isError: false, text: JSON.stringify({ result: JSON.stringify(result) }) });
  }
  if (cmd === "tab-select" || cmd === "run-code" && code.includes("page.bringToFront()")) {
    log({ cmd: cmd === "run-code" ? "bring-to-front" : cmd, index: code });
    return reply({ isError: false, text: cmd === "run-code" ? JSON.stringify({ result: JSON.stringify(load().tabs[load().current].url) }) : "### Result" });
  }
  // A share's command asks which page the tab shows (computer-share.ts).
  if (cmd === "run-code" && code.includes("rechrome.otherPages")) return reply({ isError: false, text: JSON.stringify({ result: JSON.stringify({ address: load().tabs[load().current]?.url ?? "about:blank", visits: 0 }) }) });
  // The daemon's password scan before it passes a snapshot on: no password fields here.
  if (cmd === "run-code") return reply({ isError: false, text: JSON.stringify({ result: JSON.stringify({ values: [], failedFrames: 0 }) }) });
  if (cmd === "tab-close") {
    log({ cmd: "tab-close" });
    const st = load();
    st.tabs.splice(st.current, 1);
    // The last tab gone: the real cliDaemon exits before it answers.
    if (!st.tabs.length) { rmSync(stateFile, { force: true }); rmSync(sock, { force: true }); s.end(); setTimeout(() => process.exit(0), 50); return; }
    st.current = 0; save(st);
    return reply({ isError: false, text: "### Result" });
  }
  reply({ isError: true, text: "unknown " + cmd });
} } });
`;

type Line = { t: number; session: string; cmd: string; params?: string[]; extension?: string; background?: string; index?: number | string; opts?: { keepLast?: boolean; keep?: boolean; skipVisible: boolean }; result?: any };

async function startHost(env: Record<string, string>, opts: { modern?: boolean; profiles?: string[] | "*"; rights?: object } = {}) {
  // Short: unix socket paths must fit macOS's 104 bytes.
  const root = await mkdtemp("/tmp/rst-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reserve.port!;
  reserve.stop(true);
  for (const dir of [".rechrome", "secret-rules", "state", "s"]) await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "fake-cli.ts"), FAKE_CLI);
  await writeFile(join(root, "fake-browser.ts"), FAKE_BROWSER);
  for (const f of ["pids", "cli.log", "browser.log", ...(opts.modern ? ["modern"] : [])]) await writeFile(join(root, f), "");
  cleanups.push(async () => { for (const p of (await readFile(join(root, "pids"), "utf8")).split("\n").filter(Boolean)) { try { process.kill(Number(p)); } catch {} } });
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "token-QA" } }));
  const listener = { name: "qa", host: "127.0.0.1", port, key: "k".repeat(24), profiles: opts.profiles ?? ["qa"], ...opts.rights };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));
  const hostEnv = {
    // The developer's .env.local (loaded into this test process by other test files) must not leak in.
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))),
    HOME: root, USERPROFILE: root, PLAYWRIGHT_SOCKETS_DIR: join(root, "s"),
    PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}`,
    RECHROME_URL: `http://${listener.key}@127.0.0.1:${port}/?profile=qa`,
    RECH_REAP_INTERVAL_MS: "300",
    RECH_NO_CLIENT_DAEMON: "1", // no background client helper left behind
    PLAYWRIGHT_MCP_EXECUTABLE_PATH: join(root, "no-chrome"), // whatever goes wrong here, never the user's Chrome
    ...env,
  };
  const daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => daemon.kill());
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/ping`, { headers: { Authorization: `Bearer ${listener.key}` } }).then(r => r.ok).catch(() => false)) break;
    await Bun.sleep(100);
  }
  const rech = async (...args: string[]) => {
    // rech's own commands (session ..., serve) take no --profile: the link names the profile.
    const profile = ["session", "serve"].includes(args[0]!) ? [] : ["--profile", "qa"];
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...profile, ...args], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  const lines = (f: string): Line[] => readFileSync(join(root, f), "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
  const cli = () => lines("cli.log");
  const browser = () => lines("browser.log");
  const daemonLog = () => readdirSync(join(root, ".rechrome", "logs")).map(f => readFileSync(join(root, ".rechrome", "logs", f), "utf8")).join("");
  /** The daemon's name for the session the last command ran in. */
  const lastSession = () => cli().filter(l => l.cmd !== "tab-list").at(-1)!.session;
  const tabsOf = (session: string): string[] | undefined => { try { return JSON.parse(readFileSync(join(root, "state", `${session}.json`), "utf8")).tabs.map((t: { url: string }) => t.url); } catch { return undefined; } };
  const until = async (what: string, ok: () => boolean, ms = 10_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (ok()) return;
    throw new Error(`timed out waiting for: ${what}\n${daemonLog().split("\n").slice(-15).join("\n")}`);
  };
  /** Kill a session's browser process, as a crash would: its tabs stay. */
  const kill = (session: string) => process.kill(JSON.parse(readFileSync(join(root, "state", `${session}.json`), "utf8")).pid, "SIGKILL");
  const audit = () => readFileSync(join(root, ".rechrome", "audit.jsonl"), "utf8");
  const api = async (path: string, body: object, bearer = listener.key) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) })).text();
  return { root, api, rech, cli, browser, daemonLog, lastSession, tabsOf, until, kill, audit };
}

test("ending a session closes its tabs: rech close, --keep-tabs, the idle reaper, and session prune", async () => {
  const h = await startHost({ RECH_CLOSE_TABS: "all", RECH_ISOLATE_TTL_MS: "1500" });

  // --- rech close: every tab of the session, then the CLI's close ---------------------------------
  expect((await h.rech("open", "https://a.test")).code).toBe(0);
  const main = h.lastSession();
  expect((await h.rech("tab-new", "https://b.test")).code).toBe(0);
  expect(h.tabsOf(main)).toEqual(["https://a.test", "https://b.test"]);
  const closed = await h.rech("close");
  expect(closed.code).toBe(0);
  expect(closed.stdout).toContain(`Browser '${main}' closed`);   // not "is not open": its last tab ended it
  expect(closed.stdout).toContain("[rech] closed 2 tabs");
  expect(h.tabsOf(main)).toBeUndefined();
  const mine = h.browser().filter(l => l.session === main);
  expect(mine.map(l => l.cmd)).toEqual(["close-tabs", "close-tabs-done", "tab-close"]);
  expect(mine[0]!.opts).toEqual({ keepLast: false, skipVisible: false });
  const cliClose = h.cli().find(l => l.session === main && l.cmd === "close")!;
  expect(cliClose.t).toBeGreaterThanOrEqual(mine.at(-1)!.t);        // the tabs went first

  // --- --keep-tabs leaves them, and never reaches the CLI ------------------------------------------
  await h.rech("-s=keeper", "open", "https://k.test");
  const keeper = h.lastSession();
  const kept = await h.rech("-s=keeper", "close", "--keep-tabs");
  expect(kept.code).toBe(0);
  expect(h.browser().some(l => l.session === keeper)).toBe(false);
  expect(h.cli().find(l => l.session === keeper && l.cmd === "close")!.params).toEqual([]);

  // --- the reaper: a bare --isolate session idle past its TTL goes, with its tab -------------------
  await h.rech("--isolate", "open", "https://iso.test");
  const iso = h.lastSession();
  expect(iso).toMatch(/-iso-[0-9a-f]{16}$/);
  // A session the user is looking at is left alone (and said so once).
  await h.rech("--isolate", "open", "https://visible.test");
  const seen = h.lastSession();
  // A named session is kept until closed: the daemon didn't opt in to reaping those.
  await h.rech("-s=persist", "open", "https://p.test");
  const persist = h.lastSession();
  await h.until("the idle isolated session is reaped", () => h.cli().some(l => l.session === iso && l.cmd === "close"));
  expect(h.browser().find(l => l.session === iso && l.cmd === "close-tabs")!.opts).toEqual({ keepLast: false, skipVisible: true });
  expect(h.tabsOf(iso)).toBeUndefined();
  await h.until("the on-screen session is put off", () => h.daemonLog().includes(`keeping session ${seen} for now`));
  await Bun.sleep(1_500); // a few more reaper rounds
  expect(h.tabsOf(seen)).toEqual(["https://visible.test"]);
  expect(h.cli().some(l => l.session === seen && l.cmd === "close")).toBe(false);
  expect(h.daemonLog().split(`keeping session ${seen} for now`).length - 1).toBe(1);
  expect(h.browser().some(l => l.session === persist)).toBe(false);
  expect(h.tabsOf(persist)).toEqual(["https://p.test"]);

  // --- session ls says which are open (the socket names carry a workspace hash) --------------------
  const ls = await h.rech("session", "ls");
  expect(ls.stdout).toMatch(/persist\s.*\sopen/);
  expect(ls.stdout).toMatch(/iso-[0-9a-f]{16}\s.*\sclosed/);

  // --- rech session prune: --dry-run lists, then it closes them with their tabs --------------------
  const dry = await h.rech("session", "prune", "--idle", "0", "--dry-run");
  expect(dry.code).toBe(0);
  expect(dry.stdout).toContain("persist");
  expect(dry.stdout).toContain("Would close 2 sessions");
  expect(h.tabsOf(persist)).toEqual(["https://p.test"]);
  const pruned = await h.rech("session", "prune", "--idle", "0");
  expect(pruned.stdout).toContain("Closed 2 sessions and their tabs.");
  expect(h.tabsOf(persist)).toBeUndefined();
  expect(h.tabsOf(seen)).toBeUndefined();                             // an explicit prune closes what's on screen too
  expect((await h.rech("session", "prune")).stdout).toContain("No open sessions unused for 1h or more.");
  expect((await h.rech("session", "prune", "--idle", "soon")).stderr).toContain("Durations look like");
}, 90_000);

test("keep-last keeps one tab on about:blank; a command waits while its session is being reaped", async () => {
  // Without a time limit: on a busy computer the session would be reaped between these commands.
  const unlimited = await startHost({ RECH_CLOSE_TABS: "keep-last" });
  const two = (await unlimited.rech("-s=two", "open", "https://x.test"), unlimited.lastSession());
  await unlimited.rech("-s=two", "tab-new", "https://y.test");
  const closed = await unlimited.rech("-s=two", "close");
  expect(closed.stdout).toContain("[rech] closed 1 tab, kept the last one on about:blank");
  expect(unlimited.browser().find(l => l.session === two && l.cmd === "close-tabs")!.opts).toEqual({ keepLast: true, skipVisible: false });
  expect(unlimited.browser().some(l => l.session === two && l.cmd === "tab-close")).toBe(false);

  const h = await startHost({ RECH_CLOSE_TABS: "keep-last", RECH_SESSION_TTL: "5000" });

  // A named session, reaped here (RECH_SESSION_TTL): its other tab closes slowly, and a command
  // that comes in meanwhile waits for the reap instead of racing it.
  await h.rech("-s=slow", "open", "https://slow.test");
  const slow = h.lastSession();
  await h.rech("-s=slow", "tab-new", "https://cur.test");
  await h.until("the reap starts", () => h.browser().some(l => l.session === slow && l.cmd === "close-tabs"));
  const during = await h.rech("-s=slow", "tab-list");
  const done = h.browser().find(l => l.session === slow && l.cmd === "close-tabs-done")!;
  expect(done.result).toMatchObject({ closed: 1, current: "blank" });
  const listed = h.cli().filter(l => l.session === slow && l.cmd === "tab-list").at(-1)!;
  expect(listed.t).toBeGreaterThanOrEqual(done.t);
  expect(h.daemonLog()).toContain(`session ${slow} is being closed; the command waits for that`);
  // Kept (not closed) since its last tab stays: the session lives on, on about:blank.
  expect(during.stdout).toContain("about:blank");
  expect(h.daemonLog()).toContain(`keeping session ${slow} for now (closed 1 tab, kept the last one on about:blank)`);

  // `session prune` during an idle reap that will be put off (the tab is on screen): it waits for
  // the reap, then closes the session anyway, rather than taking the reap's "not now" as done.
  await h.rech("-s=watch", "open", "https://visible-slow.test");
  const watch = h.lastSession();
  await h.until("the reap of the on-screen session starts", () => h.browser().some(l => l.session === watch && l.cmd === "close-tabs"));
  const pruned = await h.rech("session", "prune", "--idle", "0");
  expect(pruned.stdout).toContain("watch");
  expect(h.tabsOf(watch)).toBeUndefined();
  const attempts = h.browser().filter(l => l.session === watch && l.cmd === "close-tabs").map(l => l.opts!.skipVisible);
  expect(attempts.slice(0, -1)).toContain(true); // on a busy computer the reaper tries more than once meanwhile
  expect(attempts.slice(0, -1)).not.toContain(false);
  expect(attempts.at(-1)).toBe(false);
}, 60_000);

test("a client that comes back while its session is being reaped gets a fresh session, which is reaped in turn", async () => {
  const h = await startHost({ RECH_CLOSE_TABS: "all", RECH_SESSION_TTL: "5000" });
  await h.rech("-s=again", "open", "https://slow.test");               // its close takes 1.5 s
  const again = h.lastSession();
  await h.rech("-s=again", "tab-new", "https://cur.test");
  await h.until("the reap starts", () => h.browser().some(l => l.session === again && l.cmd === "close-tabs"));
  // Comes back mid-reap: waits for the reap to end the session, then opens a new one.
  const back = await h.rech("-s=again", "open", "https://second.test");
  expect(back.code).toBe(0);
  const closes = () => h.cli().filter(l => l.session === again && l.cmd === "close");
  const reopened = h.cli().filter(l => l.session === again && l.cmd === "open").at(-1)!;
  expect(reopened.t).toBeGreaterThanOrEqual(closes()[0]!.t);
  expect(h.tabsOf(again)).toEqual(["https://second.test"]);
  // The new session is still tracked: idle again, it goes too.
  await h.until("the new session is reaped", () => closes().length === 2 && !h.tabsOf(again));
}, 60_000);

test("options in front of the command change nothing: close closes, open reuses, typed text stays out of the logs (#184)", async () => {
  const h = await startHost({ RECH_CLOSE_TABS: "all" }, { profiles: "*" }); // a shared link takes no options of the CLI
  // The CLI takes `--raw close`, but the daemon did not recognize it: it ended the session, left the
  // tab open and said ok.
  expect((await h.rech("--raw", "open", "https://a.test")).code).toBe(0);
  const main = h.lastSession();
  await h.rech("--raw", "open", "https://b.test");
  expect(h.tabsOf(main)).toEqual(["https://b.test"]);                 // in the same tab
  await h.rech("--raw", "type", "do-not-log-this");
  const closed = await h.rech("--raw", "close");
  expect(closed.code).toBe(0);
  expect(closed.stdout).toContain("[rech] closed 1 tab");
  expect(h.tabsOf(main)).toBeUndefined();
  expect(h.browser().filter(l => l.session === main).map(l => l.cmd)).toEqual(["close-tabs", "close-tabs-done", "tab-close"]);
  expect(h.audit()).toContain('"type"');
  expect(h.audit() + h.daemonLog()).not.toContain("do-not-log-this");
}, 60_000);

test("the computer's own link: a number below 0 reaches the CLI behind a --, also with --raw or --json", async () => {
  const h = await startHost({}, { profiles: "*" });
  await h.rech("open", "https://a.test");
  for (const [args, params] of [
    [["mousewheel", "0", "-300"], ["--", "0", "-300"]],
    [["mousemove", "-5", "10"], ["--", "-5", "10"]],
    [["mousewheel", "0", "300"], ["0", "300"]],
    [["--raw", "mousewheel", "0", "-300"], ["--raw", "--", "0", "-300"]],
    [["mousewheel", "0", "-300", "--json"], ["--json", "--", "0", "-300"]],
    [["mousewheel", "--raw", "--", "0", "-300"], ["--raw", "--", "0", "-300"]],
    // Not what these two take: as written, and the CLI explains it.
    [["mousewheel", "--", "0", "1", "--raw"], ["--", "0", "1", "--raw"]],
    [["mousewheel", "0", "-300", "--bogus"], ["0", "-300", "--bogus"]],
  ] as const) {
    await h.rech(...args);
    const { cmd, params: got } = h.cli().at(-1)!;
    expect([args, cmd, got]).toEqual([args, args.find(a => a.startsWith("mouse")), params]);
  }
}, 60_000);

test("a live session that answers slowly is not started again by `open` (#184)", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  await h.rech("-s=busy", "open", "https://a.test");
  const busy = h.lastSession();
  await writeFile(join(h.root, "slow"), "");
  expect((await h.rech("-s=busy", "open", "https://b.test")).code).toBe(0);
  expect(h.cli().filter(l => l.session === busy && l.cmd !== "tab-list").map(l => l.cmd)).toEqual(["open", "goto"]);
}, 60_000);

test("options in front of the command: when it isn't certain what is meant, no tab closes (#184)", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  await h.rech("open", "https://default.test");
  const main = h.lastSession(), open = () => h.tabsOf(main);
  // "-s a" with a space is not rech's: it closed the default session's tabs and said it had closed "a".
  for (const line of [["-s", "a", "close"], ["close", "-s", "a"]]) {
    const other = await h.rech(...line);
    expect(other.stderr).toContain("write -s=<name>");
    expect(other.stdout).not.toContain("closed");
  }
  // Nor does an `open` with a name rech can't read take over the default session's tab.
  const before = h.cli().length;
  for (const line of [["-s", "a", "open", "https://a.test"], ["open", "--session=a", "https://a.test"], ["-s=v1.2", "open", "https://a.test"], ["-s=", "open", "https://a.test"], ["close", "-s=v1.2"], ["--session=a", "close"], ["-s", "a", "tab-list"]]) {
    const refused = await h.rech(...line);
    expect([refused.code, refused.stderr.includes("Nothing was done.")]).toEqual([1, true]);
  }
  expect(h.cli().length).toBe(before);
  expect(open()).toEqual(["https://default.test"]);
  for (const line of [["--raw", "--help", "close"], ["pw", "--help", "close"], ["pw", "close", "--help"]]) expect((await h.rech(...line)).stdout).toContain("Usage");
  await h.api("/run", { args: ["close", "--submit", "type"] });          // as an older client would send it
  await h.rech("close", "--all");
  // An option of another `session` action is refused, not ignored.
  for (const line of [["prune", "--idle", "0", "--profile", "other"], ["leftovers", "--close", "--dry-run"], ["close", "x", "--profile", "other"]]) {
    const refused = await h.rech("session", ...line);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("Nothing was done.");
  }
  await h.rech("--submit", "type", "close");
  expect(h.cli().at(-1)!.cmd).toBe("type");
  expect(open()).toEqual(["https://default.test"]);
  expect(h.browser().filter(l => l.cmd === "end-tabs")).toEqual([]);

  // Everything behind "--" is the address; options that only start a browser don't stop the page from opening.
  expect((await h.rech("open", "--", "https://second.test")).code).toBe(0);
  expect(open()).toEqual(["https://second.test"]);
  const headed = await h.rech("--headed", "--browser", "chrome", "open", "https://third.test");
  expect(headed.code).toBe(0);
  expect(headed.stderr).toContain("--headed, --browser changed nothing");
  expect(open()).toEqual(["https://third.test"]);
  expect(h.cli().at(-1)!).toMatchObject({ cmd: "goto", params: ["https://third.test"] });

  // What stands in the command's place is not shown unless it is a command.
  await h.rech("--headless", "open", "https://bob:PW-SECRET@a.test/cb?code=CODE-SECRET#id=ID-SECRET");
  await h.rech("--unknown", "type", "typed SECRET words");
  const shown = h.daemonLog() + h.audit();
  expect(shown).toContain("https://…@a.test/cb?code=…");
  expect(shown).not.toContain("SECRET");
}, 90_000);

// After a close, the session's process says the first. When it is gone before that arrives, the daemon says the second.
const BY_COMMAND = /^: command: (its last tab was closed|closed) by command\n/;

test("with an extension that closes tabs itself: what close says, and why sessions end (#184)", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });

  // --- closed by command ------------------------------------------------------------------------
  await h.rech("-s=one", "open", "https://a.test");
  const one = h.lastSession();
  await h.rech("-s=one", "tab-new", "https://users-own.test/x");
  await h.rech("-s=one", "tab-new", "https://b.test");
  const closed = await h.rech("-s=one", "close");
  expect(closed.code).toBe(0);
  expect(closed.stdout).toContain("[rech] closed 2 tabs, left 1 tab open that the user added");
  expect(h.browser().filter(l => l.session === one).map(l => l.cmd)).toEqual(["end-tabs"]); // not over the page any more
  await h.rech("-s=done", "open", "https://a.test");
  const done = h.lastSession();
  await h.rech("-s=done", "close");
  await h.until("the log says it was a command", () => BY_COMMAND.test(h.daemonLog().split(`session ${done} ended`)[1] ?? ""));

  // --- a tab stays behind: exit 3, on stderr too, and in the JSON --------------------------------
  await h.rech("-s=stuck", "open", "https://stuck.test");
  const stuck = await h.rech("-s=stuck", "close");
  expect(stuck.code).toBe(3);
  expect(stuck.stderr).toContain("[rech] closed 0 tabs, 1 tab did not close");
  await h.rech("-s=stuck2", "open", "https://stuck.test");
  await h.rech("-s=stuck2", "tab-new", "https://a.test");
  const asJson = await h.rech("-s=stuck2", "--json", "close");
  expect(asJson.code).toBe(3);
  expect(JSON.parse(asJson.stdout)).toMatchObject({ status: "closed", tabs: { closed: 1, left: 1 } });

  // --- nothing to close stays 0: scripts close before they open ----------------------------------
  const nothing = await h.rech("-s=never", "close");
  expect([nothing.code, nothing.stderr.includes("[rech] this session")]).toEqual([0, false]);

  // --- the session's process is killed: the log says so, and so does the next command ------------
  await h.rech("-s=lost", "open", "https://kept.test");
  const lost = h.lastSession();
  h.kill(lost);
  await h.until("the log says the process is gone", () => h.daemonLog().includes(`session ${lost} ended: process-gone: its process was killed or crashed; the extension closes its tabs in 120s unless it comes back`));
  const next = await h.rech("-s=lost", "tab-list");
  expect(next.code).not.toBe(0);
  expect(next.stderr).toMatch(/\[rech\] this session ended at \d\d:\d\d:\d\d: its process was killed or crashed/);

  // --- opened again without an address, it has its tab back, where it was ------------------------
  const back = await h.rech("-s=lost", "open");
  expect(back.code).toBe(0);
  expect(back.stderr).toMatch(/\[rech\] this session was lost at \S+ \(its process was killed or crashed\); it has its tab back/);
  expect(h.tabsOf(lost)).toEqual(["https://kept.test"]);
  // The extension knows the session by the same id each time, and by no name but its project's, here the folder's.
  const ids = h.cli().filter(l => l.session === lost && l.cmd === "open").map(l => JSON.parse(l.extension!));
  const project = { key: expect.stringMatching(/^[0-9a-f]{20}$/), name: basename(h.root) };
  expect(ids[0]).toEqual({ session: expect.stringMatching(/^[0-9a-f]{20}$/), graceMs: 120_000, policy: "auto", project, background: true });
  expect(ids[1]).toEqual(ids[0]);
  const other = JSON.parse(h.cli().find(l => l.session === one && l.cmd === "open")!.extension!);
  expect(other.session).not.toBe(ids[0].session);
  expect(other.project).toEqual(ids[0].project);

  // --- lost again, and closed: the extension will do it ------------------------------------------
  h.kill(lost);
  await h.until("the second loss", () => h.daemonLog().split(`session ${lost} ended: process-gone`).length === 3);
  const late = await h.rech("-s=lost", "close");
  expect(late.code).toBe(0);
  expect(late.stderr).toMatch(/this session was lost at \S+ \(its process was killed or crashed\)\. The extension, unless it was turned off, closes its tabs at \d\d:\d\d:\d\d/);

  // --- after that, an open starts clean, and only that one ----------------------------------------
  const clean = await h.rech("-s=lost", "open", "https://new.test");
  expect(clean.stderr).not.toContain("back");
  expect(h.tabsOf(lost)).toEqual(["https://new.test"]);
  h.kill(lost);
  await h.until("the third loss", () => h.daemonLog().split(`session ${lost} ended: process-gone`).length === 4);

  // --- --keep-tabs can't reach the extension any more, and says so ---------------------------------
  const keep = await h.rech("-s=lost", "close", "--keep-tabs");
  expect(keep.code).toBe(3);
  expect(keep.stderr).toMatch(/this session was lost at \S+ .*can't be told to keep its tabs: it closes them at \d\d:\d\d:\d\d.*"closing" tab group/);
  const again = await h.rech("-s=lost", "open");
  expect(again.stderr).toContain("it has its tab back");
  expect(h.tabsOf(lost)).toEqual(["https://new.test"]);
  const fresh = h.cli().filter(l => l.session === lost && l.cmd === "open").map(l => !!JSON.parse(l.extension!).fresh);
  expect(fresh).toEqual([false, false, true, false]);
}, 120_000);

test("a guest's sessions are never in the owner's project, whatever the guest says that it works on", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  const config: ShareConfig = { version: 1, shares: [] };
  const share = createShare(config, { label: "alice", profiles: ["qa"], via: ["qa"], maxDevices: 2 });
  const guests = ["laptop", "phone"].map(name => bearerOf(redeemInvite(config, share.id, name).token));
  await writeShares(config, join(h.root, ".rechrome", "shares.json"));
  const env = { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "QA", PLAYWRIGHT_MCP_EXTENSION_ID: "a".repeat(32), PLAYWRIGHT_MCP_EXTENSION_TOKEN: "token-QA" }; // as a client on this computer sends it
  const run = async (identity: object, bearer?: string) => JSON.parse(await h.api("/run", { args: ["open", "https://a.test"], env, identity: { profile: "qa", ...identity } }, bearer));
  const repo = (folder: string) => ({ key: `worktree:/ws/${folder}`, label: `github.com/o/repo#${folder}@${folder}` });
  // The daemon looks for new shares every second.
  await Bun.sleep(1_500);
  for (const bearer of [undefined, ...guests]) for (const folder of ["main", "fix"]) expect(await run(repo(folder), bearer)).toMatchObject({ status: 0 });
  const opened = h.cli().filter(l => l.cmd === "open"), projects = opened.map(l => JSON.parse(l.extension!).project);
  expect(new Set(opened.map(l => l.session)).size).toBe(6);
  expect(projects.map(project => project.name)).toEqual(["repo", "repo", "alice", "alice", "alice", "alice"]);
  // The worktrees of a repository are together, and each guest is on its own.
  expect(projects.map(project => projects.findIndex(({ key }) => key === project.key))).toEqual([0, 0, 2, 2, 4, 4]);
}, 60_000);

test.each(["a guest's share", "a listener's own link"])("%s only uses websites, also where a session's tab starts", async who => {
  const isShare = who === "a guest's share";
  const h = await startHost({ RECH_CLOSE_TABS: "all" }, { profiles: isShare ? "*" : ["qa"], rights: { eval: true, readSecrets: true, readHeaders: true } });
  let bearer: string | undefined; // the listener's key
  if (isShare) {
    const config: ShareConfig = { version: 1, shares: [] };
    bearer = bearerOf(redeemInvite(config, createShare(config, { label: "guest", profiles: ["qa"], via: ["qa"] }).id, "desk").token);
    await writeShares(config, join(h.root, ".rechrome", "shares.json"));
    await Bun.sleep(1_500); // the daemon looks for new shares every second
  }
  const run = async (args: string[]) => JSON.parse(await h.api("/run", { args, identity: { key: "/w", profile: "qa" } }, bearer)) as { status: number; stdout: string; stderr: string; files: string[]; secretOut?: string; existingSession?: boolean };
  const extension = `chrome-extension://${"a".repeat(32)}`, ran = () => h.cli().filter(l => l.cmd !== "tab-list").length;
  const moveTo = async (session: string, url: string) => {
    const file = join(h.root, "state", `${session}.json`);
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), tabs: [{ url }], current: 0 }));
  };

  expect((await run(["open"])).status).toBe(0);
  const session = h.lastSession();
  expect(await run(["eval", "() => 1"])).toMatchObject({ status: 0, stdout: expect.stringContaining("about:blank") });
  for (const page of ["session.html", "connect.html?token=token-QA", "status.html"]) {
    await moveTo(session, `${extension}/${page}`);
    const before = ran();
    for (const args of [["eval", "() => 1"], ["read-storage", "local", "k", `--allow-domain=${"a".repeat(32)}`], ["read-secret", "e1", `--allow-domain=${"a".repeat(32)}`], ["read-headers", "--allow-domain=a.test", "--seconds=1"],
      ["snapshot"], ["screenshot"], ["console"], ["click", "https://a.test"], ["type", "a"], ["paste", "a"], ["mousewheel", "0", "-300"], ["mousemove", "10", "20"], ["reload"], ["network", "start"], ["record", "--seconds=1"]])
      expect({ args, ...await run(args) }).toMatchObject({ args, status: 1, stdout: "", stderr: `[rech] The tab shows ${extension}/${page.split("?")[0]}. Shares only use websites. Go to one, or close this tab.\n`, files: [] });
    expect(ran()).toBe(before);
    // Which tabs there are, and going elsewhere.
    const { status, stdout } = await run(["tab-list"]);
    expect([status, stdout.includes(`${extension}/${page.split("?")[0]}`), stdout.includes("token-QA")]).toEqual([0, true, false]);
    expect(await run(["open"])).toMatchObject({ status: 0, existingSession: true });
    expect((await run([page === "session.html" ? "open" : "goto", "https://a.test"])).status).toBe(0);
    expect((await run(["eval", "() => 1"])).status).toBe(0);
  }
  // A command that leads there.
  expect(await run(["click", `${extension}/session.html`])).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("its answer isn't shown") });
  expect(await run(["tab-new", "https://b.test"])).toMatchObject({ status: 0, stdout: expect.stringContaining("https://b.test") });
  expect((await run(["close"])).status).toBe(0);
  expect(h.tabsOf(session)).toBeUndefined();

  // This computer's own link isn't held back.
  if (!isShare) return;
  await h.rech("open", "https://a.test");
  await moveTo(h.lastSession(), `${extension}/session.html`);
  expect(await h.rech("eval", "() => 1")).toMatchObject({ code: 0, stdout: expect.stringContaining("session.html") });
}, 120_000);

test("a share's command stays on the tab it was asked for while others change it", async () => {
  const h = await startHost({ RECH_CLOSE_TABS: "all" });
  const run = async (...args: string[]) => JSON.parse(await h.api("/run", { args, identity: { key: "/w", profile: "qa" } })) as { status: number; stdout: string; stderr: string };
  const start = `chrome-extension://${"a".repeat(32)}/session.html`, selected = () => h.cli().filter(l => l.cmd === "tab-select").length;
  expect((await run("open", "https://a.test")).status).toBe(0);
  const file = join(h.root, "state", `${h.lastSession()}.json`);
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), tabs: [{ url: "https://a.test" }, { url: start }], current: 0 }));

  const snapshot = run("snapshot");
  await h.until("the snapshot has begun", () => h.cli().some(l => l.cmd === "snapshot"));
  const there = run("tab-select", "1");
  for (let i = 0; i < 20 && !(selected() && JSON.parse(readFileSync(file, "utf8")).current === 1); i++) await Bun.sleep(100);
  await writeFile(join(h.root, "snapshot-goes-on"), "");
  await h.until("the snapshot is taken", () => existsSync(join(h.root, "snapshot-taken")));
  const early = selected(), back = there.then(() => run("tab-select", "0"));
  if (early) await back;
  await writeFile(join(h.root, "snapshot-ends"), "");
  expect(await snapshot).toMatchObject({ status: 0, stdout: expect.stringContaining("(current) [https://a.test]") });
  expect(early).toBe(0);
  expect(await there).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("its answer isn't shown") });
  expect((await back).status).toBe(0);
  expect((await run("close")).status).toBe(0);
}, 60_000);

test("a session the daemon ends itself: the next command hears the real reason (#184)", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  await h.rech("-s=idle", "open", "https://a.test");
  const idle = h.lastSession();
  await h.rech("session", "prune", "--idle", "0");
  await h.until("the end", () => h.daemonLog().includes(`session ${idle} ended`));
  const next = await h.rech("-s=idle", "tab-list");
  expect(next.stderr).toMatch(/this session ended at \S+: closed by rechrome: rech session prune/);
  // Not the reason for a later end.
  await h.rech("-s=idle", "open", "https://a.test");
  await h.rech("-s=idle", "close");
  await h.until("the second end", () => h.daemonLog().split(`session ${idle} ended`).length === 3);
  expect(h.daemonLog().split(`session ${idle} ended`)[2]).toMatch(BY_COMMAND);
}, 60_000);

test("a session's process that is stopped before it can say why was not killed or crashed (#184)", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  await writeFile(join(h.root, "says-nothing"), "");
  await h.rech("-s=quiet", "open", "https://a.test");
  const quiet = h.lastSession();
  const ends = () => h.daemonLog().split(`session ${quiet} ended: `).slice(1).map(l => l.split("\n")[0]);
  await h.rech("session", "prune", "--idle", "0");
  await h.until("the end", () => ends().length === 1);
  await h.rech("-s=quiet", "open", "https://a.test");
  await h.rech("-s=quiet", "close");
  await h.until("the second end", () => ends().length === 2);
  // Its tabs did not close: they are the extension's to close, and the reason is still the real one.
  await h.rech("-s=quiet", "open", "https://stuck.test");
  await h.rech("session", "prune", "--idle", "0");
  await h.until("the third end", () => ends().length === 3);
  expect(ends()).toEqual([
    "command: closed by rechrome: rech session prune",
    "command: closed by command",
    "process-gone: closed by rechrome: rech session prune; the extension closes its tabs in 120s unless it comes back",
  ]);
  // One that is killed while nobody closes it is still reported as such.
  await h.rech("-s=quiet", "open", "https://a.test");
  h.kill(quiet);
  await h.until("the loss", () => ends().length === 4);
  expect(ends()[3]).toStartWith("process-gone: its process was killed or crashed");
}, 60_000);

test("a lost session: which close means that its old tabs are not wanted back (#184)", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  const lose = async (name: string, url = "https://form.test") => {
    await h.rech(`-s=${name}`, "open", url);
    const session = h.lastSession(), ends = h.daemonLog().split(`session ${session} ended: process-gone`).length;
    h.kill(session);
    await h.until("the loss", () => h.daemonLog().split(`session ${session} ended: process-gone`).length > ends);
    return session;
  };
  // The client's own `close`, when the extension did not answer its first `open`, is not somebody's.
  const retried = await lose("retried");
  await writeFile(join(h.root, "no-answers"), "1");
  const retry = await h.rech("-s=retried", "open");
  expect(retry.stderr).toContain("retrying once with a fresh connection");
  expect(retry.stderr).toContain("it has its tab back");
  expect(h.tabsOf(retried)).toEqual(["https://form.test"]);

  // Nor when the second try gets no answer either, and the user reloads the extension and opens again.
  const twice = await lose("twice");
  await writeFile(join(h.root, "no-answers"), "2");
  const failed = await h.rech("-s=twice", "open");
  expect([failed.code === 0, failed.stderr.includes("retrying once")]).toEqual([false, true]);
  await Bun.sleep(300);
  expect((await h.rech("-s=twice", "open")).stderr).toContain("it has its tab back");
  expect(h.tabsOf(twice)).toEqual(["https://form.test"]);

  // `session prune` is, like `close`.
  const pruned = await lose("pruned");
  await h.rech("session", "prune", "--idle", "0");
  expect((await h.rech("-s=pruned", "open", "https://new.test")).stderr).not.toContain("back");
  expect(h.tabsOf(pruned)).toEqual(["https://new.test"]);

  // --keep-tabs after a `close`: they are wanted after all, and the open it recommends gives them back.
  const kept = await lose("kept");
  expect((await h.rech("-s=kept", "close")).code).toBe(0);
  expect((await h.rech("-s=kept", "close", "--keep-tabs")).code).toBe(3);
  expect((await h.rech("-s=kept", "open")).stderr).toContain("it has its tab back");
  expect(h.tabsOf(kept)).toEqual(["https://form.test"]);

  // It runs again, although the `open` failed: what is known about the loss no longer counts.
  const runs = await lose("runs");
  expect((await h.rech("-s=runs", "open", "https://late.test")).code).not.toBe(0);
  const told = await h.rech("-s=runs", "close", "--keep-tabs");
  expect([told.code, told.stderr.includes("was lost")]).toEqual([0, false]);
  expect(h.browser().filter(l => l.session === runs).at(-1)!.opts).toMatchObject({ keep: true });
}, 90_000);

test("detach leaves the session's tabs to the user (#184)", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  await h.rech("-s=left", "open", "https://a.test");
  const asked = () => h.browser().filter(l => l.session === h.lastSession()).map(l => l.opts);
  for (const [i, line] of [["detach"], ["--raw", "detach"]].entries()) {
    await h.rech("-s=left", ...line);
    expect(asked()).toEqual(Array(i + 1).fill({ keep: true, skipVisible: false }));
  }
  // This one only prints something, so nothing changes.
  await h.rech("-s=left", "detach", "--help");
  expect(asked().length).toBe(2);
}, 60_000);

test("--keep-tabs when a lost session's time is up: its tab may still be open, and will close (#184)", async () => {
  const h = await startHost({ RECH_TAB_GRACE: "1000" }, { modern: true, profiles: "*" });
  await h.rech("-s=a", "open", "https://a.test");
  const a = h.lastSession();
  h.kill(a);
  await h.until("the loss", () => h.daemonLog().includes(`session ${a} ended: process-gone`));
  await Bun.sleep(1_100);
  const late = await h.rech("-s=a", "close", "--keep-tabs");
  expect(late.code).toBe(0);
  expect(late.stderr).toMatch(/this session was lost at \S+ .*One that is still open closes once nobody looks at it/);
}, 60_000);

test("tabs that are to stay open: the extension is told, or keeps no list at all (#184)", async () => {
  const h = await startHost({}, { modern: true });
  await h.rech("-s=keep", "open", "https://a.test");
  const keep = h.lastSession();
  expect((await h.rech("-s=keep", "close", "--keep-tabs")).code).toBe(0);
  expect(h.browser().filter(l => l.session === keep).map(l => l.opts)).toEqual([{ keep: true, skipVisible: false }]);
  expect(h.cli().find(l => l.session === keep && l.cmd === "close")!.params).toEqual([]);

  // The tabs left behind can be any client's: a shared link does not get to see or close them.
  const leftovers = await h.rech("session", "leftovers");
  expect(leftovers.code).not.toBe(0);
  expect(leftovers.stderr).toContain("Only this computer's own link can look for tabs left behind.");

  // Without the list, a lost session's tabs stay, and close says that it can't tell they are gone.
  const off = await startHost({ RECH_TAB_GRACE: "0" }, { modern: true, profiles: "*" });
  await off.rech("-s=a", "open", "https://a.test");
  const a = off.lastSession();
  // Only that it works in the background, but not which session it is.
  expect(off.cli().find(l => l.session === a && l.cmd === "open")!.extension).toBe('{"background":true}');
  off.kill(a);
  await off.until("the loss", () => off.daemonLog().includes(`session ${a} ended: process-gone`));
  const closed = await off.rech("-s=a", "close");
  expect(closed.code).toBe(3);
  expect(closed.stderr).toContain("its tabs may still be open: RECH_TAB_GRACE is 0. Close them in Chrome.");
  expect(closed.stderr).not.toContain("to open the session");         // the hint for a session that is not open
  // Still true the next time, and after an open that failed.
  expect((await off.rech("-s=a", "close")).code).toBe(3);
  expect((await off.rech("-s=a", "open", "https://no-answer.test")).code).not.toBe(0);
  expect((await off.rech("-s=a", "close")).code).toBe(3);
}, 60_000);

// A stand-in for Chrome that is given the extension's connect page and answers as the extension would.
const FAKE_CHROME = String.raw`#!/usr/bin/env bun
import { readFileSync } from "fs";
const page = new URL(process.argv.at(-1));
const answer = JSON.parse(readFileSync(import.meta.dir + "/answer.json", "utf8").replaceAll("CONNECT_PAGE", page.href));
const ws = new WebSocket(page.searchParams.get("mcpRelayUrl"));
ws.onopen = () => ws.send(JSON.stringify({ method: "extension.initialized", params: [{ version: "0.2.4", leftovers: true }] }));
ws.onmessage = e => {
  const { id, params: [{ close }] } = JSON.parse(e.data);
  const tabs = answer.tabs?.map(t => close ? { ...t, closed: !t.inUse } : t);
  ws.send(JSON.stringify({ id, ...(answer.error ? { error: answer.error } : { result: { tabs, ...(close ? { report: { total: tabs.length, closed: 1, failed: 0, visible: 1, blanked: false } } : {}) } }) }));
};
ws.onclose = () => process.exit(0);
setTimeout(() => process.exit(1), 20_000);
`;

test("tabs left behind: neither the API nor the CLI shows what their addresses and titles hold (#184)", async () => {
  const bin = await mkdtemp("/tmp/rst-");
  cleanups.push(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, "chrome.ts"), FAKE_CHROME, { mode: 0o755 });
  const h = await startHost({ PLAYWRIGHT_MCP_EXECUTABLE_PATH: join(bin, "chrome.ts"), PATH: `${dirname(process.execPath)}:${process.env.PATH}` }, { profiles: "*" });
  const secrets = /synthetic|token-QA|mcpRelayUrl/;
  const answer = (a: object) => writeFile(join(bin, "answer.json"), JSON.stringify(a));
  await answer({ tabs: [
    { id: 11, url: "CONNECT_PAGE", title: "CONNECT_PAGE", inUse: true },
    { id: 12, url: "https://a.test/cb?code=synthetic-code#access_token=synthetic-token", title: "See https://b.test/?key=synthetic-key", inUse: false },
  ] });
  const shown = [
    { id: 11, url: `chrome-extension://${"a".repeat(32)}/connect.html`, title: "" },
    { id: 12, url: "https://a.test/cb?code=…#…", title: "See https://b.test/?key=…" },
  ];

  const listed = await h.api("/sessions/leftovers", { profile: "qa" });
  expect(listed).not.toMatch(secrets);
  expect(JSON.parse(listed)).toMatchObject({ profile: "qa", tabs: shown });
  const json = await h.rech("session", "leftovers", "--json");
  expect(json.code).toBe(0);
  expect(JSON.parse(json.stdout)).toMatchObject({ profile: "qa", tabs: shown, closed: 0, left: 2 });
  const table = await h.rech("session", "leftovers");
  expect(table.stdout).toContain("https://a.test/cb?code=…#…");
  const closed = await h.rech("session", "leftovers", "--close");
  expect(closed.code).toBe(3);
  expect(closed.stdout).toContain("Closed 1 of 2. Somebody may be using the rest. To close them too: rech session leftovers 11 --close");

  // One that its session may still take back is listed as such, and is not in what "close them all" is about.
  await answer({ tabs: [{ id: 13, url: "https://c.test/", title: "C", inUse: false, closesAt: Date.now() + 60_000 }] });
  const waiting = await h.rech("session", "leftovers");
  expect(waiting.stdout).toMatch(/Still waiting for their session, and closed without it by \d\d:\d\d:\d\d: 13\./);
  expect(waiting.stdout).not.toContain("Close them all");
  await answer({ tabs: [] });
  expect((await h.rech("session", "leftovers", "--close")).stdout).toContain("No tabs left behind by rech in qa, or only some that still wait for their session.");

  await answer({ error: 'Cannot access "CONNECT_PAGE" or https://a.test/?code=synthetic-code' });
  const refused = await h.api("/sessions/leftovers", { profile: "qa" });
  expect(JSON.parse(refused).stderr).toContain("Cannot access");
  const failed = await h.rech("session", "leftovers", "--json");
  expect(failed.code).not.toBe(0);
  expect(failed.stderr).toContain("Cannot access");
  for (const out of [json, table, closed, failed]) expect(out.stdout + out.stderr).not.toMatch(secrets);
  expect(refused + h.daemonLog()).not.toMatch(secrets);
}, 60_000);

// ---------- in the background, unless somebody asks (#186) ----------

test("wake reuses an exact URL in this session and only --focus shows it", async () => {
  const h = await startHost({ RECH_BACKGROUND: "0" }, { modern: true });
  const wake = (...args: string[]) => h.rech("--isolate=work", "wake", ...args);
  const first = "https://a.test/", second = "https://a.test/?n=2#here";
  expect(await wake("a.test")).toMatchObject({ code: 0 });
  const session = h.lastSession();
  expect(h.tabsOf(session)).toEqual([first]);
  expect(h.cli().find(l => l.cmd === "open")!.params).toEqual([first]);
  expect(JSON.parse(h.cli().find(l => l.cmd === "open")!.extension!)).toMatchObject({ background: true });
  expect((await h.rech("-s=other", "open", second, "--bg")).code).toBe(0);
  const other = h.lastSession();
  expect((await wake(second)).code).toBe(0);
  expect(h.tabsOf(session)).toEqual([first, second]);
  expect((await wake(first)).code).toBe(0);
  expect(h.cli().at(-1)).toMatchObject({ cmd: "tab-select", params: ["0"], session });
  const shown = () => h.browser().filter(l => l.cmd === "focus");
  expect(shown()).toHaveLength(0);
  expect((await wake("--focus", second)).code).toBe(0);
  expect(h.cli().at(-1)).toMatchObject({ cmd: "tab-select", params: ["1"], session });
  expect(shown()).toHaveLength(1);
  expect(shown()[0]!.index).toBe(1);
  expect(h.tabsOf(session)).toEqual([first, second]);
  expect(h.tabsOf(other)).toEqual([second]);
  expect(h.cli().some(l => l.cmd === "goto")).toBe(false);
  expect((await wake("--focus", "https://third.test/")).code).toBe(0);
  expect(shown().at(-1)!.index).toBe(2);
  expect((await h.rech("-s=fresh", "wake", "--focus", "fresh.test")).code).toBe(0);
  expect(shown().at(-1)!.index).toBe(0);
}, 30_000);

test("wake applies normal URL restrictions and never replaces a session opened during lookup", async () => {
  const h = await startHost({}, { modern: true });
  const run = async (args: string[], initialUrl?: string) => JSON.parse(await h.api("/run", {
    args, initialUrl, identity: { key: "/project", profile: "qa" },
  }));
  expect((await run(["open"], "file:///private.txt")).status).toBe(1);
  expect((await run(["open"], "javascript:alert(1)")).status).toBe(1);
  expect((await run(["close"], "https://example.com/")).status).toBe(1);
  expect(h.cli()).toHaveLength(0);
  expect((await run(["open", "https://first.test/"])).status).toBe(0);
  const session = h.lastSession();
  const other = await run(["open"], "https://second.test/");
  expect(other).toMatchObject({ status: 0, existingSession: true });
  expect(other.startedAtUrl).toBeUndefined();
  expect(h.tabsOf(session)).toEqual(["https://first.test/"]);
}, 30_000);

test("two concurrent local wake calls start only one browser process", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  const wake = () => h.rech("-s=together", "wake", "https://same.test/");
  const results = await Promise.all([wake(), wake()]);
  expect(results.map(r => r.code)).toEqual([0, 0]);
  expect(h.cli().filter(l => l.cmd === "open")).toHaveLength(1);
  expect(h.tabsOf(h.lastSession())).toEqual(["https://same.test/"]);
}, 30_000);

test("wake resumes lost tabs without navigating any of them", async () => {
  const h = await startHost({}, { modern: true, profiles: "*" });
  const first = "https://first.test/", second = "https://second.test/";
  await h.rech("-s=work", "open", first);
  const session = h.lastSession();
  await h.rech("-s=work", "tab-new", second);
  h.kill(session);
  await h.until("the session is lost", () => h.daemonLog().includes(`session ${session} ended: process-gone`));
  const back = await h.rech("-s=work", "wake", first);
  expect(back.code).toBe(0);
  expect(back.stderr).toContain("2 tabs back");
  expect(h.tabsOf(session)).toEqual([first, second]);
  expect(h.cli().at(-1)).toMatchObject({ cmd: "tab-select", params: ["0"], session });
  expect(h.cli().some(l => l.cmd === "goto")).toBe(false);
}, 30_000);

test("a program's session stays in the background, and --fg or focus puts a tab in front", async () => {
  const h = await startHost({}, { modern: true });
  const opened = () => h.cli().filter(l => l.cmd !== "tab-list").at(-1)!;
  const shown = () => h.browser().filter(l => l.cmd === "focus").map(l => l.index ?? "current");
  // Most of it straight to the daemon, as a client sends it.
  const run = async (args: string[], more: object = {}) => JSON.parse(await h.api("/run", { args, identity: { key: "client", label: "client", profile: "qa" }, ...more }));

  // Nobody asked: the extension is told so, and the session's process never shows a tab by itself.
  expect((await h.rech("open", "https://a.test")).code).toBe(0);
  expect(JSON.parse(opened().extension!)).toMatchObject({ background: true });
  expect(opened().background).toBe("1");
  // Asked for: after the command, and the CLI never sees the flag. The second tab is in front now.
  expect(await h.rech("tab-new", "--fg", "https://b.test")).toMatchObject({ code: 0, stderr: expect.not.stringContaining("could not bring") });
  expect(opened().params).toEqual(["https://b.test"]);
  expect(shown()).toEqual(["current"]);
  expect((await h.rech("focus", "0")).stdout).toBe("[rech] tab 0 is in front now: https://a.test\n");
  expect(await h.rech("focus", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("Usage: rech focus [index]") });
  expect(shown()).toEqual(["current", 0]);

  // A client that knows none of this works in the background, whatever flag it passes on.
  await run(["open", "https://a.test"]);
  expect(JSON.parse(opened().extension!)).toMatchObject({ background: true });
  for (const args of [["tab-new", "https://b.test"], ["tab-select", "0"], ["open", "https://c.test"], ["goto", "--bg", "https://d.test"]]) expect(await run(args)).toMatchObject({ status: 0 });
  expect(h.tabsOf(h.lastSession())).toEqual(["https://d.test", "https://b.test"]);
  expect(shown()).toHaveLength(2);
  for (const args of [["tab-select", "1", "--foreground"], ["open", "--fg", "https://f.test"], ["--fg", "goto", "https://g.test"]]) {
    expect(await run(args)).toMatchObject({ status: 0, stderr: expect.not.stringContaining("could not bring") });
    expect(opened().params!.join(" ")).not.toMatch(/--f/);
  }
  // The client says that a person at the terminal asked. An explicit flag counts more.
  await run(["tab-new", "https://k.test"], { foreground: true });
  await run(["tab-new", "--bg", "https://l.test"], { foreground: true });
  expect(shown()).toEqual(["current", 0, "current", "current", "current", "current"]);
  expect(await run(["focus"])).toMatchObject({ status: 0, stdout: "[rech] tab 3 is in front now: https://l.test\n" });
  expect(await run(["focus", "9"])).toMatchObject({ status: 1, stderr: expect.stringContaining("Tab 9 not found") });
  expect(await run(["-s=none", "focus"])).toMatchObject({ status: 1, stderr: expect.stringContaining("is not open") });

  // A new session that is asked for in front: the extension does it, while it connects.
  const before = shown().length;
  await run(["-s=seen", "open", "--fg", "https://h.test"]);
  expect(opened().params).toEqual(["https://h.test"]);
  expect(opened().extension).not.toContain("background");
  expect(shown()).toHaveLength(before);
}, 90_000);

test("the extension hears about the background also when tabs stay open, and an older session's process can show its tab too", async () => {
  const h = await startHost({ RECH_CLOSE_TABS: "off" });
  const run = async (args: string[]) => JSON.parse(await h.api("/run", { args, identity: { key: "client", label: "client", profile: "qa" } }));
  await run(["open", "https://a.test"]);
  expect(h.cli().find(l => l.cmd === "open")!.extension).toBe('{"background":true}');
  await run(["tab-new", "https://b.test"]);
  expect(await run(["focus", "1"])).toMatchObject({ stdout: "[rech] tab 1 is in front now: https://b.test\n" });
  expect(h.browser().map(l => [l.cmd, l.index])).toEqual([["tab-select", "1"], ["bring-to-front", expect.stringContaining("bringToFront")]]);
  await run(["-s=seen", "open", "--fg", "https://c.test"]);
  expect(h.cli().filter(l => l.cmd === "open").at(-1)!.extension).toBeUndefined();
}, 60_000);

test("a second daemon that finds the port taken leaves the extensions' links to the first one", async () => {
  const h = await startHost({});
  const file = join(h.root, ".rechrome", "extension-link.json"), before = readFileSync(file, "utf8");
  const { port } = JSON.parse(before);
  expect((await fetch(`http://127.0.0.1:${port}/open`, { method: "POST" })).status).toBe(403); // it listens there
  expect((await h.rech("serve")).code).not.toBe(0);
  // The extensions know this one address.
  expect(readFileSync(file, "utf8")).toBe(before);
}, 30_000);
