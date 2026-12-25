// #183 and #184 in a real browser: the real extension, relay, vendored CLI and daemon, in a throwaway
// headless Chromium (its own profile and a copy of the extension; never the user's Chrome). The
// relay "launches Chrome" through a stand-in executable that opens the connect page in that
// headless browser, and the test counts the browser's tabs over CDP.
//
// Opt in:  RECH_TEST_TAB_LEAK=1 bun test ./session-tabs.browser.test.ts
//          Only with RECH_TEST_HEADED=1 as well do those run that need a Chrome with windows, on the screen.
// Needs:   vendor/ (bun install) and Playwright's Chromium (bunx playwright install chromium).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, rmSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "fs/promises";
import { spawn } from "child_process";
import { randomBytes } from "crypto";
import { join } from "path";
import { ExtensionLinks } from "./extension-link.ts";
import { provisionExtensionToken } from "./rechrome.ts";
import { extensionSessionId } from "./session-tabs.ts";

const REPO = import.meta.dir;
const CLI = join(REPO, "vendor/playwright-cli/playwright-cli.js");
const PW = join(REPO, "vendor/playwright-cli/node_modules/playwright-core");
const EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm"; // fixed by extension/manifest.json "key"
const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "extension-link.ts", "extension-update.ts", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const enabled = process.env.RECH_TEST_TAB_LEAK === "1" && existsSync(CLI) && existsSync(PW);
const cleanups: Array<() => unknown> = [];
afterAll(async () => { for (const c of cleanups.reverse()) { try { await c(); } catch {} } });

type Target = { id: string; type: string; url: string; webSocketDebuggerUrl: string };

/** One CDP command to a target, straight to the browser: what the user, or a crash, would do there. */
async function cdp(target: { webSocketDebuggerUrl: string }, method: string, params: object = {}): Promise<any> {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
      ws.onmessage = e => { const m = JSON.parse(String(e.data)); if (m.id === 1) m.error ? reject(new Error(m.error.message)) : resolve(m.result); };
      ws.onclose = () => resolve(undefined); // the target went away, as asked
      ws.onerror = () => reject(new Error(`no connection to ${target.webSocketDebuggerUrl}`));
    });
  } finally { ws.close(); }
}

/** Newer versions (159) forget an extension at the next start that came over the debugging port, unlike one loaded by hand. */
function willForget(profile: string): boolean {
  const INSTALLED_VIA_CDP = 1 << 15;
  return ["Preferences", "Secure Preferences"].some(file => {
    try { return !!(JSON.parse(readFileSync(join(profile, file), "utf8")).extensions.settings[EXTENSION_ID].creation_flags & INSTALLED_VIA_CDP); } catch { return false; }
  });
}

/**
 * `before`: the same browser, started again: with the tabs that it had, or with another `profile`, which has none.
 * `headed`: with windows. Only then a second start of Chrome reaches the browser that is running.
 */
async function startBrowser(root: string, before?: { token: string }, { profile = "qa", headed = false, dist = join(root, "extension") } = {}) {
  const { chromium } = await import(PW);
  const bin: string = chromium.executablePath();
  if (!existsSync(bin)) throw new Error(`no Chromium at ${bin}: bunx playwright install chromium`);
  if (!before) cpSync(join(REPO, "extension"), dist, { recursive: true }); // a disposable copy
  const userDataDir = join(root, "ud");
  const token = before?.token ?? randomBytes(32).toString("base64url");
  if (!before) await provisionExtensionToken({ userDataDir, profileDir: "qa", dist, token });
  rmSync(join(userDataDir, "DevToolsActivePort"), { force: true }); // the provisioning browser's
  const command = [bin, `--user-data-dir=${userDataDir}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--use-mock-keychain",
    ...(headed ? [] : ["--headless=new"]), ...(process.platform === "linux" ? ["--no-sandbox"] : [])];
  const proc = spawn(bin, [
    ...command.slice(1), `--profile-directory=${profile}`,
    "--enable-unsafe-extension-debugging", "--remote-debugging-pipe", "--disable-field-trial-config", "--remote-debugging-port=0",
    ...(before && willForget(join(userDataDir, "qa")) ? [`--load-extension=${dist}`] : []),
    before && profile === "qa" ? "--restore-last-session" : "about:blank#unrelated",
  ], { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  // Its own process group: the cleanup can only ever reach this browser.
  cleanups.push(() => { try { process.kill(-proc.pid!, "SIGKILL"); } catch {} });
  const tell = (method: string, params: object = {}) => (proc.stdio[3] as any).write(`${JSON.stringify({ id: 1, method, params })}\0`);
  // Like "Load unpacked": one loaded with --load-extension does not come back from a reload.
  if (!before) tell("Extensions.loadUnpacked", { path: dist });
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = Number(readFileSync(join(userDataDir, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch {}
    if (!port) await Bun.sleep(100);
  }
  if (!port) throw new Error("Chromium did not start");
  const targets = async (): Promise<Target[]> => (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Promise<Target[]>;
  /** One for each profile that has the extension and is open. */
  const workers = async () => (await targets()).filter(t => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
  const worker = async () => (await workers())[0];
  /** What an expression gives there, all in one list. */
  const ask = async (expression: string): Promise<unknown[]> => (await Promise.all((await workers()).map(async worker =>
    (await cdp(worker, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.value))).flat();
  for (let i = 0; i < 100 && profile === "qa" && !await worker(); i++) await Bun.sleep(100);
  const open = async (url: string) => (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json() as Promise<Target>;
  /** Changes a setting on one of Chrome's own pages. `expression` is true once it is done. */
  const set = async (page: string, expression: string) => {
    const settings = await open(page);
    let done = false;
    for (let i = 0; i < 50 && !done; i++) {
      done = (await cdp(settings, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.value === true;
      if (!done) await Bun.sleep(100);
    }
    await fetch(`http://127.0.0.1:${port}/json/close/${settings.id}`);
    if (!done) throw new Error(`${page} didn't take a setting`);
  };
  // As for anyone who loaded it by hand. Without it, newer versions (159) turn the extension off when it reloads.
  if (profile === "qa") await set("chrome://extensions/", "globalThis.chrome?.developerPrivate?.updateProfileConfiguration({ inDeveloperMode: true }).then(() => true)");
  // Installing it opens its status page.
  for (const t of await targets()) if (t.url.endsWith("/status.html")) await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
  const page = async (url: string) => (await targets()).find(t => t.type === "page" && t.url === url);
  const show = async (t: Target) => { await fetch(`http://127.0.0.1:${port}/json/activate/${t.id}`); };
  const pages = async () => (await targets()).filter(t => t.type === "page").map(t => t.url).sort();
  /** As its user quits it. */
  const quit = async () => { const gone = new Promise(resolve => proc.once("exit", resolve)); tell("Browser.close"); await gone; };
  return { command: headed ? command : undefined, userDataDir, token, port, pages, open, page, show, set, worker, ask, quit };
}

// The connect page is started from the command line. A Chrome with windows then names the tab in front as its opener,
// /json/new doesn't. So the extension's worker hears it from here.
async function namesTheTabInFront(worker: Target) {
  const { result } = await cdp(worker, "Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `(async () => {
    const event = chrome.tabs.onCreated, add = event.addListener.bind(event), remove = event.removeListener.bind(event), wrapped = new Map();
    let [{ id: front }] = await chrome.tabs.query({ active: true });
    chrome.tabs.onActivated.addListener(({ tabId }) => front = tabId);
    event.addListener = listener => {
      wrapped.set(listener, tab => listener({ ...tab, openerTabId: tab.openerTabId ?? front }));
      add(wrapped.get(listener));
    };
    event.removeListener = listener => remove(wrapped.get(listener) ?? listener);
    return true;
  })()` });
  expect(result?.value).toBe(true);
}

/** `home`: where rechrome is. */
async function startHost(root: string, browser: Awaited<ReturnType<typeof startBrowser>>, env: Record<string, string>, profiles: "*" | string[] = ["qa"], home = root) {
  // The relay launches "Chrome" with the connect page as its last argument: open it in the headless browser. One with
  // windows is really started once more.
  await writeFile(join(root, "fake-chrome.ts"), `
    import { appendFileSync, readFileSync } from "fs";
    import { join } from "path";
    const args = process.argv.slice(2);
    const userDataDir = args.find(a => a.startsWith("--user-data-dir="))!.slice(16);
    const real = ${JSON.stringify(browser.command ?? null)};
    // --no-startup-window: the profile is to be loaded, and here it always is. Chrome shows nothing then.
    const shows = !args.at(-1)!.startsWith("--");
    if (shows) appendFileSync(${JSON.stringify(join(root, "launches.log"))}, String(Date.now()) + "\\n");
    if (real) await Bun.spawn([...real, ...args.filter(arg => !real.includes(arg))], { stdio: ["ignore", "ignore", "ignore"] }).exited;
    if (real || !shows) process.exit();
    const port = readFileSync(join(userDataDir, "DevToolsActivePort"), "utf8").split("\\n")[0];
    await fetch("http://127.0.0.1:" + port + "/json/new?" + encodeURIComponent(args.at(-1)!), { method: "PUT" });
  `);
  await writeFile(join(root, "fake-chrome"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(root, "fake-chrome.ts"))} "$@"\n`);
  chmodSync(join(root, "fake-chrome"), 0o755);
  await writeFile(join(root, "cli.sh"), `#!/bin/sh\nPLAYWRIGHT_MCP_EXECUTABLE_PATH=${JSON.stringify(join(root, "fake-chrome"))} exec node ${JSON.stringify(CLI)} "$@"\n`);
  for (const dir of [".rechrome", "secret-rules", "s"]) await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  await mkdir(join(home, "secret-rules"), { recursive: true });
  for (const name of MODULES) await copyFile(join(REPO, name), join(home, name));
  if (home !== root) await copyFile(join(REPO, "package.json"), join(home, "package.json"));
  await symlink(join(REPO, "node_modules"), join(home, "node_modules"), "junction");
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "qa", extensionId: EXTENSION_ID, token: browser.token, userDataDir: browser.userDataDir } }));
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reserve.port!;
  reserve.stop(true);
  const listener = { name: "qa", host: "127.0.0.1", port, key: "k".repeat(24), profiles };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));
  const hostEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))),
    HOME: root, USERPROFILE: root, PLAYWRIGHT_SOCKETS_DIR: join(root, "s"),
    PLAYWRIGHT_CLI: `/bin/sh ${join(root, "cli.sh")}`,
    RECHROME_URL: `http://${listener.key}@127.0.0.1:${port}/?profile=qa`,
    PWMCP_TEST_CONNECTION_TIMEOUT: "20000",
    PLAYWRIGHT_MCP_EXECUTABLE_PATH: join(root, "fake-chrome"), // `session leftovers` opens the extension's page from the daemon
    RECH_NO_CLIENT_DAEMON: "1", // no background client helper left behind
    ...env,
  };
  let daemon: Bun.Subprocess | undefined;
  const stop = async () => { daemon?.kill(); await daemon?.exited; };
  const restart = async () => {
    await stop();
    daemon = Bun.spawn([process.execPath, join(home, "rechrome.ts"), "serve"], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/ping`, { headers: { Authorization: `Bearer ${listener.key}` } }).then(r => r.ok).catch(() => false)) break;
      await Bun.sleep(100);
    }
  };
  cleanups.push(() => daemon?.kill());
  await restart();
  const run = async (...args: string[]) => {
    const profile = ["session", "status"].includes(args[0]!) ? [] : ["--profile", "qa"];
    const proc = Bun.spawn([process.execPath, join(home, "rechrome.ts"), ...profile, ...args], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const pid = Number(/opened with pid (\d+)/.exec(stdout)?.[1]);
    if (pid) cleanups.push(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
    return { code, stdout, stderr, pid };
  };
  const rech = async (...args: string[]) => {
    const { code, stdout, stderr } = await run(...args);
    if (code !== 0) throw new Error(`rech ${args.join(" ")} failed (${code}):\n${stdout}\n${stderr}`);
    return stdout;
  };
  const daemonLog = () => readdirSync(join(root, ".rechrome", "logs")).map(f => readFileSync(join(root, ".rechrome", "logs", f), "utf8")).join("");
  /** Opens a session whose process then dies, as in a crash. */
  const openAndLose = async (session: string, url: string) => { const { pid } = await run(`-s=${session}`, "open", url); process.kill(pid, "SIGKILL"); };
  /** How often Chrome was started with an address, which puts it in front of whatever the user is doing. */
  const launches = () => existsSync(join(root, "launches.log")) ? readFileSync(join(root, "launches.log"), "utf8").trim().split("\n").length : 0;
  return { rech, run, openAndLose, daemonLog, restart, stop, launches };
}

let explain: () => Promise<string> = async () => "";
async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200)) if (await ok()) return;
  throw new Error(`timed out waiting for: ${what}\n${await explain()}`);
}

const site = () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => new Response(`<title>${new URL(req.url).pathname}</title><button style="position:fixed;left:0;top:0;width:99px;height:99px" onclick="window.open('/popup')">open</button><input>`, { headers: { "Content-Type": "text/html" } }) });
  cleanups.push(() => server.stop(true));
  return (path: string) => `http://127.0.0.1:${server.port}${path}`;
};

test.skipIf(!enabled)("a real session's tabs close with it, and nothing else does", async () => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const url = site();
  const browser = await startBrowser(root);
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all", RECH_ISOLATE_TTL_MS: "4000", RECH_REAP_INTERVAL_MS: "500" });
  explain = async () => `tabs: ${JSON.stringify(await browser.pages())}\n${h.daemonLog().split("\n").filter(l => /close|reap|prune|session/.test(l)).slice(-25).join("\n")}`;
  const unrelated = await browser.open(url("/users-own-tab"));
  // Whatever the browser has open now stands for the user's own tabs.
  const before = await browser.pages();
  expect(before).toContain(url("/users-own-tab"));

  // Two sessions, two tabs each.
  await h.rech("-s=one", "open", url("/one-a"));
  await h.rech("-s=one", "tab-new", url("/one-b"));
  await h.rech("-s=two", "open", url("/two-a"));
  await h.rech("-s=two", "tab-new", url("/two-b"));
  await until("all four session tabs", async () => (await browser.pages()).length === before.length + 4);

  // rech close: session one's tabs are gone; session two's and the user's are untouched.
  const closed = await h.rech("-s=one", "close");
  expect(closed).toContain("[rech] closed 2 tabs");
  await until("session one's tabs closed", async () => !(await browser.pages()).some(u => u.includes("/one-")));
  expect(await browser.pages()).toEqual([...before, url("/two-a"), url("/two-b")].sort());
  // Session two still works.
  expect(await h.rech("-s=two", "tab-list")).toContain("/two-b");

  // The reaper: an idle bare --isolate session goes with its tab. The user turned to that one (headless
  // windows are always visible), so the reap waits; once they switch to another tab in that window, it goes.
  await h.rech("--isolate", "open", url("/iso"));
  await until("the isolated session's tab", async () => (await browser.pages()).includes(url("/iso")));
  await browser.show((await browser.page(url("/iso")))!);
  await until("the reap is put off while its tab is on screen", () => h.daemonLog().includes("for now (closed 0 tabs, left 1 tab the user is looking at)"));
  expect(await browser.pages()).toContain(url("/iso"));
  await browser.show((await browser.page(url("/users-own-tab")))!);
  await until("the reaped session's tab closed", async () => !(await browser.pages()).includes(url("/iso")));
  // `session prune` closes one in front of the user regardless: they asked.
  await browser.show((await browser.page(url("/two-b")))!);
  const pruned = await h.rech("session", "prune", "--idle", "0");
  expect(pruned).toContain("Closed 1 session and their tabs.");
  await until("pruned sessions' tabs closed", async () => (await browser.pages()).length === before.length);
  expect(await browser.pages()).toEqual(before);
  // The user's own tab was never touched, and the browser is still up.
  expect((await (await fetch(`http://127.0.0.1:${browser.port}/json/version`)).json() as { Browser: string }).Browser).toContain("Chrome");
  expect((await browser.pages())).toContain(unrelated.url);
}, 240_000);

test.skipIf(!enabled)("keep-last leaves one blank tab of the session; --keep-tabs leaves them all", async () => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const url = site();
  const browser = await startBrowser(root);
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "keep-last" });
  const before = await browser.pages();

  await h.rech("-s=k", "open", url("/k-a"));
  await h.rech("-s=k", "tab-new", url("/k-b"));
  await until("both tabs", async () => (await browser.pages()).length === before.length + 2);
  expect(await h.rech("-s=k", "close")).toContain("[rech] closed 1 tab, kept the last one on about:blank");
  await until("one blank tab left", async () => JSON.stringify(await browser.pages()) === JSON.stringify([...before, "about:blank"].sort()));

  await h.rech("-s=t", "open", url("/t-a"));
  await h.rech("-s=t", "close", "--keep-tabs");
  await Bun.sleep(1_000);
  expect(await browser.pages()).toContain(url("/t-a"));
}, 240_000);

test.skipIf(!enabled)("a lost session: its tabs wait, go back to it or close, and the user's stay (#184)", async () => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const url = site();
  const browser = await startBrowser(root);
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all", RECH_TAB_GRACE: "15000" }, "*"); // long enough to open again on a busy computer
  explain = async () => `tabs: ${JSON.stringify(await browser.pages())}\n${h.daemonLog().split("\n").filter(l => /session|close/.test(l)).slice(-25).join("\n")}`;
  await browser.open(url("/users-own-tab"));
  const before = await browser.pages();
  const usersTabInFront = async () => browser.show((await browser.page(url("/users-own-tab")))!);
  const only = (what: string, ...open: string[]) => until(what, async () => JSON.stringify(await browser.pages()) === JSON.stringify([...before, ...open.map(url)].sort()), 60_000);

  // Opened again in time, the session has its tab back, on the page it was on.
  await h.openAndLose("a", url("/a"));
  const tab = (await browser.page(url("/a")))!;
  const back = await h.run("-s=a", "open");
  expect(back.stderr).toContain("it has its tab back");
  await Bun.sleep(16_000);
  expect((await browser.page(url("/a")))?.id).toBe(tab.id);

  // What its pages open goes with it, also with the user on another tab. A tab the user opens with a
  // click in its page does not.
  await usersTabInFront();
  await h.rech("-s=a", "eval", "() => { window.open('/by-script'); }");
  await h.rech("-s=a", "tab-new", url("/second"));
  await Bun.sleep(7_000);                                             // long after the last command
  const clicked = (await browser.page(url("/a")))!;
  await browser.show(clicked);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp(clicked, "Input.dispatchMouseEvent", { type, x: 20, y: 20, button: "left", clickCount: 1 });
  await only("the user's popup", "/a", "/by-script", "/popup", "/second");
  await cdp((await browser.worker())!, "Runtime.evaluate", { expression: "setTimeout(() => chrome.runtime.reload(), 50)" });
  await usersTabInFront();
  await only("the tabs of a session lost to a reload of the extension closed", "/popup");
  await until("the log says why", () => /session \S+-a ended: extension-gone/.test(h.daemonLog()));

  // Several at once. One the user is looking at waits until they leave it.
  for (const name of ["b", "c", "d"]) await h.openAndLose(name, url(`/${name}`));
  await browser.show((await browser.page(url("/d")))!);
  await until("the two in the background closed", async () => !(await browser.pages()).some(u => /\/[bc]$/.test(u)), 60_000);
  await Bun.sleep(1_500);
  expect(await browser.pages()).toContain(url("/d"));
  await usersTabInFront();
  await only("the last one closed, once nobody looks at it", "/popup");
}, 240_000);

test.skipIf(!enabled)("no connect page stays, whoever is in front and however often a session is lost (#184)", async () => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const url = site();
  const browser = await startBrowser(root);
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all", RECH_TAB_GRACE: "30000" });
  await namesTheTabInFront((await browser.worker())!);
  explain = async () => `tabs: ${JSON.stringify((await browser.pages()).map(u => u.replace(/\?.*/, "")))}\n${h.daemonLog().split("\n").filter(l => /session|close/.test(l)).slice(-25).join("\n")}`;
  await browser.open(url("/users-own-tab"));
  // Every page counts, also those of the extension. Their addresses hold the token: never print them.
  const open = async () => (await browser.pages()).map(u => u.replace(/\?.*/, ""));
  const before = await open();
  const only = (what: string, ...paths: string[]) => until(what, async () => JSON.stringify(await open()) === JSON.stringify([...before, ...paths.map(url)].sort()));

  const pids = new Map<string, number>();
  const start = async (name: string) => {
    const { code, pid } = await h.run(`-s=${name}`, "open", url(`/${name}`));
    expect({ name, code, started: pid > 0 }).toEqual({ name, code: 0, started: true });
    pids.set(name, pid);
  };
  await start("a");
  // Session a is in front while b opens: b's connect page is not a's.
  await browser.show((await browser.page(url("/a")))!);
  await start("b");
  await only("one tab each", "/a", "/b");
  const ids = async () => [(await browser.page(url("/a")))?.id, (await browser.page(url("/b")))?.id];
  const first = await ids();
  for (const time of ["first", "second"]) {
    for (const pid of pids.values()) process.kill(pid, "SIGKILL");
    await until(`the ${time} loss`, () => h.daemonLog().split("ended: process-gone").length - 1 === (time === "first" ? 2 : 4));
    // Both at once: neither may take or close the page the other one connects through.
    await Promise.all([start("a"), start("b")]);
    await only(`one tab each after the ${time} loss`, "/a", "/b");
    expect(await ids()).toEqual(first);
    for (const name of ["a", "b"]) {
      const tabs = (await h.rech(`-s=${name}`, "tab-list")).split("\n").filter(line => /^- \d+:/.test(line));
      expect(tabs.map(line => line.includes(url(`/${name}`)))).toEqual([true]);
    }
  }
  await h.rech("-s=a", "close");
  await only("the tab of the other session", "/b");
  await h.rech("-s=b", "close");
  await only("nothing left");
}, 240_000);

test.skipIf(!enabled)("tabs left behind are found and closed, and only rech's (#184)", async () => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const url = site();
  const browser = await startBrowser(root);
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all", RECH_TAB_GRACE: "0" }, "*"); // nothing closes lost tabs, as before #184
  await h.openAndLose("a", url("/a"));
  await h.openAndLose("b", url("/b"));
  await until("the losses", () => h.daemonLog().split("ended: process-gone").length === 3);
  const closed = await h.run("-s=a", "close");
  expect(closed.code).toBe(3);                                        // the tab is still open, and close says so
  await h.rech("-s=live", "open", url("/live"));
  await browser.show(await browser.open(url("/users-own-tab")));
  const list = JSON.parse(await h.rech("session", "leftovers", "--profile", "qa", "--json"));
  expect(list.tabs.map((t: { url: string }) => t.url).sort()).toEqual([url("/a"), url("/b")]);
  expect(await browser.pages()).toContain(url("/a"));                 // only listed
  expect((await h.run("session", "leftovers", "--close", "--profile", "qa")).code).toBe(0);
  const open = await browser.pages();
  expect(open).not.toContain(url("/a"));
  expect(open).not.toContain(url("/b"));
  expect(open).toContain(url("/live"));
  expect(open).toContain(url("/users-own-tab"));
  expect(await h.rech("-s=live", "tab-list")).toContain("/live");
}, 240_000);

/** A browser whose extension has its link to the daemon: from the first session, which starts Chrome. */
async function startLinked(env: Record<string, string> = {}, { headed = false, isInstalled = false } = {}) {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const url = site();
  const browser = await startBrowser(root, undefined, { headed, ...(isInstalled ? { dist: join(root, ".rechrome", "extension") } : {}) });
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all", ...env }, "*", isInstalled ? join(root, "node_modules", "rechrome") : root);
  const explainWith = (by: { pages: () => Promise<string[]> }) => { explain = async () => `tabs: ${JSON.stringify(await by.pages())}\n${h.daemonLog().split("\n").filter(l => /link|session/.test(l)).slice(-25).join("\n")}`; };
  explainWith(browser);
  const before = await browser.pages();
  const ups = () => h.daemonLog().split(" is up (extension ").length - 1;
  const linked = (times: number) => until(`link number ${times}`, () => ups() >= times);
  const only = (what: string, ...open: string[]) => until(what, async () => JSON.stringify(await browser.pages()) === JSON.stringify([...before, ...open.map(url)].sort()));
  await h.rech("-s=first", "open", url("/first"));
  // On a busy computer it takes two starts: the relay tries again after 12 seconds.
  const started = h.launches();
  expect(started).toBeGreaterThan(0);
  await linked(1);
  return { ...h, root, url, browser, ups, linked, only, started, explainWith };
}

test.skipIf(!enabled)("only the first session starts Chrome, the others open over the link to the daemon (#186)", async () => {
  const h = await startLinked({ RECH_TAB_GRACE: "600000" });         // nothing here closes because its time is up
  expect(await h.rech("status")).toMatch(/link: +qa \(extension [\d.]+\)/);

  // Several at once. Each has its own tab, and there is no page left of how they connected.
  await Promise.all(["a", "b", "c"].map(name => h.rech(`-s=${name}`, "open", h.url(`/${name}`))));
  await h.only("a tab each", "/first", "/a", "/b", "/c");
  expect(await h.rech("-s=b", "eval", "() => location.pathname")).toContain("/b");
  await h.rech("-s=b", "close");
  await h.only("one closed", "/first", "/a", "/c");

  // A session that was lost gets its tab back this way too.
  await h.openAndLose("lost", h.url("/lost"));
  const tab = (await h.browser.page(h.url("/lost")))!;
  expect((await h.run("-s=lost", "open")).stderr).toContain("it has its tab back");
  expect((await h.browser.page(h.url("/lost")))?.id).toBe(tab.id);
  const leftovers = async () => JSON.parse(await h.rech("session", "leftovers", "--profile", "qa", "--json")).tabs as { id: number }[];
  expect(await leftovers()).toEqual([]);

  // A lost one's tab is the last of the profile. It goes after the answer: Chrome would unload the extension with it.
  await h.openAndLose("last", h.url("/last"));
  await until("the loss", async () => (await leftovers()).length === 1);
  const [{ id }] = await leftovers() as [{ id: number }];
  await h.browser.ask(`chrome.tabs.query({}).then(tabs => chrome.tabs.remove(tabs.filter(tab => tab.id !== ${id}).map(tab => tab.id)))`);
  expect((await h.run("session", "leftovers", String(id), "--close", "--profile", "qa")).code).toBe(0);
  await until("the last tab is gone", async () => !(await h.browser.pages()).length);
  expect(h.launches()).toBe(h.started);
}, 240_000);

test.skipIf(!enabled)("over the link, the extension reloads itself for a newer version, and the session keeps its tabs (#186)", async () => {
  const h = await startLinked(), token = h.browser.token;
  await h.rech("-s=first", "tab-new", h.url("/second"));
  // In the daemon's place, with its port and its keys.
  await h.stop();
  const links = new ExtensionLinks({ file: join(h.root, ".rechrome", "extension-link.json"), tokens: async () => [token], log: () => {} });
  cleanups.push(() => links.stop());
  links.start();
  await until("the link to this test", () => !!links.status(token));
  const { version } = links.status(token)!, newer = "9.9.9";
  expect(await links.reload(token, newer)).toBe(`Version ${version} is in the folder`);
  // As an update leaves it there, the manifest last.
  for (const file of ["lib/background.mjs", "manifest.json"]) {
    const path = join(h.root, "extension", file), text = readFileSync(path, "utf8");
    expect(text).toContain(`"${version}"`);
    await writeFile(path, text.replaceAll(`"${version}"`, `"${newer}"`));
  }
  // The session goes on after that, but the extension only knows it from the daemon.
  expect(await links.reload(token, newer)).toBe("Another client is connected");
  const session = /\(session=([0-9a-f]+-first)\)/.exec(h.daemonLog())![1]!;
  expect(await links.reload(token, newer, [extensionSessionId(join(h.root, "s", "cli"), session)])).toBeUndefined();
  expect(links.status(token)).toMatchObject({ version: newer, manifest: newer });
  links.stop();
  await h.restart();
  await h.linked(2);
  expect((await h.run("-s=first", "open")).stderr).toContain("it has its 2 tabs back");
  await h.only("both tabs", "/first", "/second");
  expect(h.launches()).toBe(h.started);
}, 240_000);

test.skipIf(!enabled)("after an update the daemon has the extension reload itself, and its sessions go on where they were", async () => {
  // Installed, as by `bun add -g rechrome`, and run by a process manager. In CI and tests, updates are off by default.
  const h = await startLinked({ RECH_SERVE_MANAGED: "1", RECH_EXTENSION_POLL_MS: "500", RECH_EXTENSION_IDLE_MS: "100", npm_config_registry: "http://127.0.0.1:9/", NODE_ENV: "", CI: "", GITHUB_ACTIONS: "" }, { isInstalled: true });
  const eval_ = (session: string, code: string) => h.run(`-s=${session}`, "eval", code);
  await h.rech("-s=first", "tab-new", h.url("/second"));
  await h.rech("-s=first", "tab-new", h.url("/third"));
  await h.rech("-s=first", "tab-select", "1"); // neither the first one nor the one that was used last
  await h.rech("-s=first", "eval", "() => { document.body.dataset.note = 'half filled' }");
  const tabNumbers = async () => (await h.rech("-s=first", "tab-list")).split("\n").filter(line => /^- \d+:/.test(line));
  const numbers = await tabNumbers();
  expect(numbers.map(line => [/\/\w+/.exec(line)?.[0], line.includes("(current)")])).toEqual([["/first", false], ["/second", true], ["/third", false]]);
  await h.rech("-s=refs", "open", h.url("/refs"));
  const ref = /button "open" \[ref=(e\d+)\]/.exec(await h.rech("-s=refs", "snapshot"))![1]!;
  await h.rech("-s=routes", "open", h.url("/routes"));
  await h.rech("-s=routes", "route", "**/pay", "--status=418");
  const tabs = await h.browser.pages(), launches = h.launches();

  // The update brings a newer extension.
  const shipped = join(h.root, "node_modules", "rechrome", "extension"), { version } = JSON.parse(readFileSync(join(REPO, "extension", "manifest.json"), "utf8"));
  cpSync(join(REPO, "extension"), join(h.root, "newer"), { recursive: true });
  for (const file of ["lib/background.mjs", "manifest.json"]) {
    const path = join(h.root, "newer", file), text = readFileSync(path, "utf8");
    expect(text).toContain(`"${version}"`);
    await writeFile(path, text.replaceAll(`"${version}"`, `"9.9.9"`));
  }
  await rename(join(h.root, "newer"), shipped);
  await until("the extension reloads", () => h.daemonLog().includes("extension: reloading it in profile qa"));

  // A command that comes right then waits, finds its page as it was, and says once what is new.
  const next = await eval_("first", "() => location.pathname + ' ' + document.body.dataset.note");
  expect([next.code, next.stdout, next.stderr]).toEqual([0, expect.stringContaining("/second half filled"), expect.stringContaining("this session was opened again at ")]);
  await until("all sessions are open again", () => h.daemonLog().includes("version 9.9.9 is running in profile qa. 3 sessions are open again"));
  expect((await eval_("first", "() => 1")).stderr).not.toContain("opened again");
  expect(await tabNumbers()).toEqual(numbers);
  expect(h.launches()).toBe(launches); // Chrome didn't come to the front
  // A ref from before means nothing any more, instead of another element. The button would open a popup.
  for (const says of ["the refs of its snapshots. The command was not run. Take a new snapshot, then repeat it.", `Ref ${ref} not found in the current page snapshot.`]) {
    const clicked = await h.run("-s=refs", "click", ref);
    expect([clicked.code, clicked.stdout + clicked.stderr]).toEqual([1, expect.stringContaining(says)]);
  }
  // What another one relied on is gone. Nothing happens before it knows.
  const told = await eval_("routes", "() => { document.body.dataset.note = 'done' }");
  expect([told.code, told.stderr]).toEqual([1, expect.stringContaining("not what else it had before: routes.")]);
  expect((await eval_("routes", "() => String(document.body.dataset.note)")).stdout).toContain("undefined");
  expect(await h.browser.pages()).toEqual(tabs);

  expect(await h.rech("status")).toContain("qa (extension 9.9.9)");
  expect(JSON.parse(readFileSync(join(h.root, ".rechrome", "extension-previous", "manifest.json"), "utf8")).version).toBe(version);
}, 240_000);

test.skipIf(!enabled)("the link to the daemon comes back after a restart of either (#186)", async () => {
  const h = await startLinked();
  await h.restart();
  await h.rech("-s=a", "open", h.url("/a"));
  expect(await h.rech("-s=first", "eval", "() => location.pathname")).toContain("/first");

  const ups = h.ups();
  await cdp((await h.browser.worker())!, "Runtime.evaluate", { expression: "setTimeout(() => chrome.runtime.reload(), 50)" });
  await h.linked(ups + 1);
  await h.rech("-s=b", "open", h.url("/b"));
  expect(await h.browser.pages()).toContain(h.url("/b"));
  expect(h.launches()).toBe(h.started);
}, 240_000);

test.skipIf(!enabled)("after a restart of Chrome, the link is back, and its sessions' tabs are left behind (#186)", async () => {
  const h = await startLinked();                                      // this one came through the connect page
  await h.browser.open(h.url("/users-own-tab"));                      // loaded by the time Chrome quits, or it wouldn't come back
  await h.rech("-s=linked", "open", h.url("/linked"));
  await h.browser.quit();
  const browser = await startBrowser(h.root, h.browser);
  h.explainWith(browser);
  await until("the tabs that Chrome brings back", async () => (await browser.pages()).filter(u => u.startsWith(h.url("/"))).length === 3);
  await h.linked(2);
  const list = JSON.parse(await h.rech("session", "leftovers", "--profile", "qa", "--json"));
  expect(list.tabs.map((t: { url: string }) => t.url).sort()).toEqual([h.url("/first"), h.url("/linked")]);
  expect(h.launches()).toBe(h.started);
}, 240_000);

// Chrome brings pinned tabs back only in its own start, and forgets them when a window closes that came without them.
// A headless Chrome can't be started a second time. On Linux, `xvfb-run -a` keeps the windows off the screen.
for (const [atStart, setting] of [["a new tab", 5], ["what was open last time", 1]] as const) {
  test.skipIf(!enabled || process.env.RECH_TEST_HEADED !== "1")(`the user's pinned tabs outlive a session in their profile that isn't open and starts with ${atStart} (#186)`, async () => {
    const h = await startLinked({}, { headed: true }), pinned = JSON.stringify([h.url("/pinned")]);
    const isPinned = async (browser: typeof h.browser) => JSON.stringify(await browser.ask("chrome.tabs.query({ pinned: true }).then(tabs => tabs.map(tab => tab.url))")) === pinned;
    await h.browser.set("chrome://settings/onStartup", `globalThis.chrome?.settingsPrivate && new Promise(done => chrome.settingsPrivate.setPref("session.restore_on_startup", ${setting}, "", done))`);
    await h.browser.open(h.url("/pinned"));
    await until("the user's tab", async () => (await h.browser.pages()).includes(h.url("/pinned")));
    await h.browser.ask(`chrome.tabs.query({ url: ${JSON.stringify(h.url("/pinned"))} }).then(([tab]) => chrome.tabs.update(tab.id, { pinned: true }))`);
    expect(await isPinned(h.browser)).toBe(true);
    await h.rech("-s=first", "close");
    await h.browser.quit();

    // The user has another profile open.
    const browser = await startBrowser(h.root, h.browser, { profile: "other", headed: true });
    h.explainWith(browser);
    expect(await browser.pages()).not.toContain(h.url("/pinned"));
    await h.rech("-s=second", "open", h.url("/second"));
    expect(await h.rech("-s=second", "eval", "() => location.pathname")).toContain("/second");
    await until("the pinned tab", () => isPinned(browser));
    // If the profile goes on with what was open, it does so in any first window, and Chrome needn't come to the front.
    expect(h.launches() > h.started).toBe(setting !== 1);
  }, 240_000);
}

// Chrome unloads a profile with its last window, and the extension with it. A headless one doesn't.
test.skipIf(!enabled || process.env.RECH_TEST_HEADED !== "1")("a session that has the only window of its profile says at its end that its tab is closed (#186)", async () => {
  const h = await startLinked({}, { headed: true });
  await h.rech("-s=first", "close");
  await h.browser.quit();
  // The user has another profile open.
  const browser = await startBrowser(h.root, h.browser, { profile: "other", headed: true });
  h.explainWith(browser);
  await h.rech("-s=second", "open", h.url("/second"));
  // Chrome asks before it leaves a page with unsaved input, and the session is no longer there to answer by then.
  await h.rech("-s=second", "eval", "() => { onbeforeunload = e => e.preventDefault(); }");
  await h.rech("-s=second", "press", "a");
  expect(await h.rech("-s=second", "close")).toContain("closed 1 tab");
  await until("the tab is gone", async () => !(await browser.pages()).includes(h.url("/second")));
  // Otherwise the daemon would count on the session to come back.
  expect(h.daemonLog()).toMatch(/session \S+-second ended: command: /);
}, 240_000);

test.skipIf(!enabled)("measure: an update with many sessions", async () => {
  try { await measure(); } catch (error) { console.log((await explain()).slice(-9000)); throw error; }
}, 600_000);
async function measure() {
  const h = await startLinked({ RECH_SERVE_MANAGED: "1", RECH_EXTENSION_POLL_MS: "500", RECH_EXTENSION_IDLE_MS: "100", npm_config_registry: "http://127.0.0.1:9/", NODE_ENV: "", CI: "", GITHUB_ACTIONS: "" }, { isInstalled: true });
  const N = Number(process.env.SESSIONS ?? 14);
  explain = async () => h.daemonLog();
  let t = Date.now();
  for (let i = 0; i < N; i += 4) await Promise.all(Array.from({ length: Math.min(4, N - i) }, async (_, j) => {
    await h.rech(`-s=s${i + j}`, "open", h.url(`/s${i + j}`));
    await h.rech(`-s=s${i + j}`, "tab-new", h.url(`/s${i + j}b`));
  }));
  console.log(`opened ${N} sessions in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  const tabs = await h.browser.pages();
  const shipped = join(h.root, "node_modules", "rechrome", "extension"), { version } = JSON.parse(readFileSync(join(REPO, "extension", "manifest.json"), "utf8"));
  cpSync(join(REPO, "extension"), join(h.root, "newer"), { recursive: true });
  for (const file of ["lib/background.mjs", "manifest.json"]) {
    const path = join(h.root, "newer", file), text = readFileSync(path, "utf8");
    await writeFile(path, text.replaceAll(`"${version}"`, `"9.9.9"`));
  }
  await rename(join(h.root, "newer"), shipped);
  await until("the extension reloads", () => h.daemonLog().includes("extension: reloading it in profile qa"), 120_000);
  t = Date.now();
  const first = h.run("-s=s7", "eval", "() => location.pathname").then(r => console.log(`a waiting command: ${((Date.now() - t) / 1000).toFixed(1)} s, exit ${r.code} ${r.stdout.trim().slice(0, 80)}`));
  await until("all are open again", () => / (is|are) open again/.test(h.daemonLog()), 240_000);
  console.log(`open again after ${((Date.now() - t) / 1000).toFixed(1)} s`);
  await first;
  console.log(h.daemonLog().split("\n").filter(l => /extension: |relink|link /.test(l)).slice(-12).join("\n"));
  await Bun.sleep(3000);
  expect(await h.browser.pages()).toEqual(tabs);
}
