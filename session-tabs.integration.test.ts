// #183 end to end through a real daemon and the real `rech` client: ending a session closes the
// tabs it drives. playwright-cli is a stand-in whose "browser" (the session's cliDaemon socket)
// runs the daemon's actual close-tabs run-code against stand-in tabs kept in a state file, and
// hangs up when its last tab closes, as the real one does.
import { afterAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { join } from "path";

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const cleanups: Array<() => unknown> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

const FAKE_CLI = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
const argv = process.argv.slice(2);
const session = (argv.find(a => a.startsWith("-s=")) ?? "-s=default").slice(3);
const [cmd, ...params] = argv.filter(a => !a.startsWith("-s="));
const root = dirname(process.env.PLAYWRIGHT_SOCKETS_DIR);
const sockDir = join(process.env.PLAYWRIGHT_SOCKETS_DIR, "cli");
mkdirSync(sockDir, { recursive: true });
// As the real CLI names it: <workspace hash>-<session>.sock
const sock = join(sockDir, "0123456789abcdef-" + session + ".sock");
const stateFile = join(root, "state", session + ".json");
appendFileSync(join(root, "cli.log"), JSON.stringify({ t: Date.now(), cmd, params, session }) + "\n");
let st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null;
const save = () => writeFileSync(stateFile, JSON.stringify(st));
const out = s => process.stdout.write(s + "\n");
const list = () => st.tabs.map((t, i) => "- " + i + ": " + (i === st.current ? "(current) " : "") + "[" + t.url + "](" + t.url + ")").join("\n");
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
save(); out("### Result\n" + list());
`;

// The session's browser: answers on its cliDaemon socket until its state file goes.
const FAKE_BROWSER = String.raw`
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "fs";
const [sock, stateFile, logFile, session] = process.argv.slice(2);
const log = e => appendFileSync(logFile, JSON.stringify({ t: Date.now(), session, ...e }) + "\n");
const load = () => JSON.parse(readFileSync(stateFile, "utf8"));
const save = st => writeFileSync(stateFile, JSON.stringify(st));
setInterval(() => { if (!existsSync(stateFile)) { rmSync(sock, { force: true }); process.exit(0); } }, 100);
class Page {
  constructor(tabs, tab) { this.tabs = tabs; this.tab = tab; this.closed = false; }
  context() { return { pages: () => this.tabs.filter(p => !p.closed) }; }
  isClosed() { return this.closed; }
  url() { return this.tab.url; }
  async evaluate() { if (this.tab.url.includes("slow")) await Bun.sleep(1500); return this.tab.url.includes("visible") ? "visible" : "hidden"; }
  waitForTimeout(ms) { return Bun.sleep(ms); }
  async goto(url) { this.tab.url = url; }
  async close() { if (this.tab.url.includes("slow")) await Bun.sleep(1500); this.closed = true; }
}
Bun.listen({ unix: sock, socket: { async data(s, d) {
  const msg = JSON.parse(String(d).split("\n")[0]);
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

type Line = { t: number; session: string; cmd: string; params?: string[]; opts?: { keepLast: boolean; skipVisible: boolean }; result?: any };

async function startHost(env: Record<string, string>) {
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
  for (const f of ["pids", "cli.log", "browser.log"]) await writeFile(join(root, f), "");
  cleanups.push(async () => { for (const p of (await readFile(join(root, "pids"), "utf8")).split("\n").filter(Boolean)) { try { process.kill(Number(p)); } catch {} } });
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "token-QA" } }));
  const listener = { name: "qa", host: "127.0.0.1", port, key: "k".repeat(24), profiles: ["qa"] };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));
  const hostEnv = {
    // The developer's .env.local (loaded into this test process by other test files) must not leak in.
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))),
    HOME: root, USERPROFILE: root, PLAYWRIGHT_SOCKETS_DIR: join(root, "s"),
    PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}`,
    RECHROME_URL: `http://${listener.key}@127.0.0.1:${port}/?profile=qa`,
    RECH_REAP_INTERVAL_MS: "300",
    RECH_NO_CLIENT_DAEMON: "1", // no background client helper left behind
    ...env,
  };
  const daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => daemon.kill());
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/ping`, { headers: { Authorization: `Bearer ${listener.key}` } }).then(r => r.ok).catch(() => false)) break;
    await Bun.sleep(100);
  }
  const rech = async (...args: string[]) => {
    // rech's own commands (session ...) take no --profile: the link names the profile.
    const profile = args[0] === "session" ? [] : ["--profile", "qa"];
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
  return { rech, cli, browser, daemonLog, lastSession, tabsOf, until };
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
  const h = await startHost({ RECH_CLOSE_TABS: "keep-last", RECH_SESSION_TTL: "1500" });

  const two = (await h.rech("-s=two", "open", "https://x.test"), h.lastSession());
  await h.rech("-s=two", "tab-new", "https://y.test");
  const closed = await h.rech("-s=two", "close");
  expect(closed.stdout).toContain("[rech] closed 1 tab, kept the last one on about:blank");
  expect(h.browser().find(l => l.session === two && l.cmd === "close-tabs")!.opts).toEqual({ keepLast: true, skipVisible: false });
  expect(h.browser().some(l => l.session === two && l.cmd === "tab-close")).toBe(false);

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
  expect(h.browser().filter(l => l.session === watch && l.cmd === "close-tabs").map(l => l.opts!.skipVisible)).toEqual([true, false]);
}, 60_000);

test("a client that comes back while its session is being reaped gets a fresh session, which is reaped in turn", async () => {
  const h = await startHost({ RECH_CLOSE_TABS: "all", RECH_SESSION_TTL: "1500" });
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
  await h.until("the new session is reaped", () => closes().length === 2);
  expect(h.tabsOf(again)).toBeUndefined();
}, 60_000);
