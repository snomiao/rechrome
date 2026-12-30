// #183 and #184 in a real browser: the real extension, relay, vendored CLI and daemon, in a throwaway
// headless Chromium (its own profile and a copy of the extension; never the user's Chrome). The
// relay "launches Chrome" through a stand-in executable that opens the connect page in that
// headless browser, and the test counts the browser's tabs over CDP.
//
// Opt in:  RECH_TEST_TAB_LEAK=1 bun test ./session-tabs.browser.test.ts
//          Only with RECH_TEST_HEADED=1 as well do those run that need a Chrome with windows, on the screen.
//          RECH_TEST_CHROME=<path>: with another Chrome for Testing, such as the newest, which most people have.
//          RECH_TEST_TAB_LEAK=1 RECH_BENCH_WAKE=1 bun test ./session-tabs.browser.test.ts -t "wake benchmark"
// Needs:   vendor/ (bun install) and Playwright's Chromium (bunx playwright install chromium).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "fs/promises";
import { spawn } from "child_process";
import { randomBytes } from "crypto";
import { basename, join } from "path";
import { ExtensionLinks } from "./extension-link.ts";
import { startSignalRelay } from "./signal-relay.ts";
import { bearerOf } from "./secret.ts";
import { createShare, redeemInvite, type ShareConfig } from "./shares.ts";
import { provisionExtensionToken } from "./rechrome.ts";
import { extensionSessionId } from "./session-tabs.ts";
import { createHandover, type Handover } from "./token-handover.ts";

const REPO = import.meta.dir;
const CLI = join(REPO, "vendor/playwright-cli/playwright-cli.js");
const PW = join(REPO, "vendor/playwright-cli/node_modules/playwright-core");
const EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm"; // fixed by extension/manifest.json "key"
const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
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
 * `change`: what is different about its extension. `headed`: with windows. Only then a second start of Chrome reaches the browser that is running.
 */
async function startBrowser(root: string, before?: { token: string }, { profile = "qa", headed = false, dist = join(root, "extension"), change = () => {}, args = [] }: { args?: string[]; profile?: string; headed?: boolean; dist?: string; change?: (dist: string) => void } = {}) {
  const { chromium } = await import(PW);
  const bin: string = process.env.RECH_TEST_CHROME || chromium.executablePath();
  if (!existsSync(bin)) throw new Error(`no Chromium at ${bin}: bunx playwright install chromium`);
  if (!before) { cpSync(join(REPO, "extension"), dist, { recursive: true }); change(dist); } // a disposable copy
  const userDataDir = join(root, "ud");
  const token = before?.token ?? randomBytes(32).toString("base64url");
  if (!before) {
    // By the same browser: Playwright's may be newer. After such a step back, the extension came back late from a reload, or never.
    await provisionExtensionToken({ userDataDir, profileDir: "qa", dist, token, chromeBin: bin });
    // What its pages download is not for the folder of whoever runs this test.
    const file = join(userDataDir, "qa", "Preferences"), preferences = JSON.parse(readFileSync(file, "utf8"));
    preferences.download = { ...preferences.download, default_directory: join(root, "downloads") };
    await writeFile(file, JSON.stringify(preferences));
  }
  rmSync(join(userDataDir, "DevToolsActivePort"), { force: true }); // the provisioning browser's
  const command = [bin, `--user-data-dir=${userDataDir}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--use-mock-keychain",
    ...(headed ? [] : ["--headless=new"]), ...(process.platform === "linux" ? ["--no-sandbox"] : [])];
  const proc = spawn(bin, [
    ...command.slice(1), `--profile-directory=${profile}`,
    "--enable-unsafe-extension-debugging", "--remote-debugging-pipe", "--disable-field-trial-config", "--remote-debugging-port=0", ...args,
    ...(before && willForget(join(userDataDir, "qa")) ? [`--load-extension=${dist}`] : []),
    before && profile === "qa" ? "--restore-last-session" : "about:blank#unrelated",
  ], { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  // Its own process group: the cleanup can only ever reach this browser.
  cleanups.push(() => { try { process.kill(-proc.pid!, "SIGKILL"); } catch {} });
  const tell = (method: string, params: object = {}) => (proc.stdio[3] as any).write(`${JSON.stringify({ id: 1, method, params })}\0`);
  // Like "Load unpacked": one loaded with --load-extension does not come back from a reload.
  if (!before) tell("Extensions.loadUnpacked", { path: dist });
  let port = 0;
  for (let i = 0; i < 300 && !port; i++) {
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
  /** Waits for the page, too. Before it is there, the tab's next address would take its place in the history. */
  const load = async (url: string) => {
    const target = await open(url);
    await until(`the page at ${url}`, async () => (await cdp(target, "Runtime.evaluate", { expression: "document.readyState + ' ' + location.href" })).result?.value === `complete ${url}`);
    return target;
  };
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
  return { command: headed ? command : undefined, userDataDir, token, port, pages, open, load, page, show, set, worker, ask, quit };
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

/** `home`: where rechrome is. `name`: under which the browser's profile is registered. */
async function startHost(root: string, browser: Pick<Awaited<ReturnType<typeof startBrowser>>, "command" | "token"> & { userDataDir?: string }, env: Record<string, string>, profiles: "*" | string[] = ["qa"], home = root, name = "qa") {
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
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ [name]: { profileDir: "qa", extensionId: EXTENSION_ID, token: browser.token, userDataDir: browser.userDataDir } }));
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reserve.port!;
  reserve.stop(true);
  const listener = { name: "qa", host: "127.0.0.1", port, key: "k".repeat(24), profiles };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));
  const hostEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))),
    HOME: root, USERPROFILE: root, PLAYWRIGHT_SOCKETS_DIR: join(root, "s"),
    PLAYWRIGHT_CLI: `/bin/sh ${join(root, "cli.sh")}`,
    RECHROME_URL: `http://${listener.key}@127.0.0.1:${port}/?profile=${name}`,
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
    const profile = ["session", "status", "computer"].includes(args[0]!) ? [] : ["--profile", name];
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
  return { rech, run, openAndLose, daemonLog, restart, stop, launches, env: hostEnv, port, key: listener.key };
}

let explain: () => Promise<string> = async () => "";
async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200)) if (await ok()) return;
  throw new Error(`timed out waiting for: ${what}\n${await explain()}`);
}

const site = () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => req.url.endsWith("/nothing") ? new Response(null, { status: 204 }) : new Response(`<title>${new URL(req.url).pathname}</title><button style="position:fixed;left:0;top:0;width:99px;height:99px" onclick="window.open('/popup')">open</button><input>`, { headers: { "Content-Type": "text/html" } }) });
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
  explain = async () => `tabs: ${JSON.stringify(await browser.pages())}`;

  await h.rech("-s=k", "open", url("/k-a"));
  await h.rech("-s=k", "tab-new", url("/k-b"));
  await until("both tabs", async () => (await browser.pages()).length === before.length + 2);
  expect(await h.rech("-s=k", "close")).toContain("[rech] closed 1 tab, kept the last one on about:blank");
  await until("one blank tab left", async () => JSON.stringify(await browser.pages()) === JSON.stringify([...before, "about:blank"].sort()));
  // It belongs to nobody. Chrome would close one of the extension's with the extension.
  expect((await cdp((await browser.page("about:blank"))!, "Runtime.evaluate", { expression: "self.origin" })).result.value).toBe("null");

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

  // Several at once. One the user is looking at waits until they leave it. Nobody looks when nobody is at the computer, which
  // may well be so while this runs.
  await cdp((await browser.worker())!, "Runtime.evaluate", { expression: "chrome.idle.queryState = async () => 'active'" });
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

/** The tab groups in Chrome, with the paths of their tabs. */
const groupsIn = async (browser: Awaited<ReturnType<typeof startBrowser>>) => await browser.ask(`chrome.tabGroups.query({}).then(groups => Promise.all(groups.map(async ({ id, title }) =>
  ({ title, tabs: (await chrome.tabs.query({ groupId: id })).map(tab => new URL(tab.url).pathname).sort() }))).then(groups => groups.sort((a, b) => a.title < b.title ? -1 : 1)))`) as { title: string; tabs: string[] }[];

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

  // One of its tabs hangs and one is asleep. It goes on without them, and they close.
  const { pid } = await h.run("-s=stuck", "open", h.url("/works"));
  for (const path of ["/asleep", "/hangs"]) await h.rech("-s=stuck", "tab-new", h.url(path));
  await h.rech("-s=stuck", "eval", "() => { setTimeout(() => { for (;;); }, 1_000); }", "--wait", "none");
  await Bun.sleep(1_500);
  process.kill(pid!, "SIGKILL");
  await until("the loss", async () => (await leftovers()).length === 3);
  await h.browser.ask(`chrome.tabs.query({ url: "${h.url("/asleep")}" }).then(([tab]) => chrome.tabs.discard(tab.id)).then(() => [])`);
  expect((await h.run("-s=stuck", "open")).stderr).toContain("it has its tab back");
  expect(await h.rech("-s=stuck", "eval", "() => location.pathname")).toContain("/works");
  await until("the others are closed", async () => !(await h.browser.pages()).some(page => /\/(asleep|hangs)$/.test(page)), 90_000);
  await h.rech("-s=stuck", "close");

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
  // It came back over the link to this test.
  const tabs = await h.rech("-s=first", "tab-list");
  for (const path of ["/first", "/second"]) expect(tabs).toContain(`](${h.url(path)})`);
  await h.only("both tabs", "/first", "/second");
  expect(h.launches()).toBe(h.started);
}, 240_000);

test.skipIf(!enabled)("a session goes on where it was when somebody reloads the extension (#186)", async () => {
  const h = await startLinked(), run = (session: string, ...args: string[]) => h.run(`-s=${session}`, ...args);
  const show = async (session: string, ...args: string[]) => { const r = await run(session, ...args); if (process.env.SHOW) console.log(`$ ${session} ${args.join(" ")} -> ${r.code}\n${r.stdout}${r.stderr}`); return r; };
  const reload = async () => {
    const ups = h.ups();
    await cdp((await h.browser.worker())!, "Runtime.evaluate", { expression: "setTimeout(() => chrome.runtime.reload(), 50)" });
    await until("the old worker is gone", () => h.daemonLog().split(" is gone").length > ups);
    return () => h.linked(ups + 1);
  };
  await h.rech("-s=first", "tab-new", h.url("/second"));
  await h.rech("-s=first", "tab-new", h.url("/third"));
  await h.rech("-s=first", "tab-select", "1"); // neither the first one nor the one that was used last
  await h.rech("-s=first", "resize", "700", "500");
  await h.rech("-s=first", "run-code", "async page => { await page.addInitScript(() => { window.times = (window.times ?? 0) + 1; }); await page.reload(); }");
  await h.rech("-s=first", "eval", "() => { document.body.dataset.note = 'half filled'; console.log('said before'); }");
  await h.rech("-s=first", "route", "**/pay", "--status=201");
  await h.rech("-s=first", "run-code", `async page => {
    await page.setExtraHTTPHeaders({ 'x-note': 'yes' });
    await page.emulateMedia({ colorScheme: 'dark' });
    page.setDefaultTimeout(1234);
    await page.mouse.move(33, 44);
    await page.evaluate(() => void setTimeout(() => { throw new Error('went wrong before'); }));
  }`);
  const refOf = async (session: string) => /button "open" \[ref=((?:f\d+)?e\d+)\]/.exec((await show(session, "snapshot")).stdout)![1]!;
  const ref = await refOf("first"), tabs = (await show("first", "tab-list")).stdout, console_ = (await show("first", "console")).stdout;
  await h.rech("-s=other", "open", h.url("/other"));
  const pages = await h.browser.pages();

  // The next command waits until the extension is there, and finds everything as it was.
  const back = await reload();
  const next = await show("first", "eval", "async () => [location.pathname, document.body.dataset.note, innerWidth, (await fetch('/pay')).status, window.times].join()");
  expect([next.code, next.stdout]).toEqual([0, expect.stringContaining("/second,half filled,700,201,1")]);
  expect((await show("first", "tab-list")).stdout).toBe(tabs);
  expect((await show("first", "console")).stdout).toBe(console_);
  expect(console_).toContain("went wrong before");
  const kept = await show("first", "run-code", `async page => {
    const request = page.waitForRequest('**/asked');
    await page.evaluate(() => { fetch('/asked'); addEventListener('wheel', e => window.wheel = e.clientX + ',' + e.clientY); });
    const header = (await (await request).allHeaders())['x-note'];
    await page.mouse.wheel(0, 1);
    await page.waitForFunction(() => window.wheel);
    const error = await page.click('#missing').catch(e => e.message);
    return [header, await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches + '|' + window.wheel), /1234ms/.test(error)].join('|');
  }`);
  expect(kept.stdout).toContain("yes|true|33,44|true");
  expect(await h.browser.pages()).toEqual(pages);
  expect(await h.rech("-s=other", "eval", "() => location.pathname")).toContain("/other");
  await back();
  // A ref from before doesn't name another element now.
  expect(await show("first", "click", ref)).toMatchObject({ code: 1, stdout: expect.stringContaining(`Ref ${ref} not found`) });
  const numberOf = (ref: string) => Number(ref.split("e")[1]);
  expect(numberOf(await refOf("first"))).toBeGreaterThan(numberOf(ref));
  // Its scripts for every new page haven't run twice in this one, and run in the next.
  await h.rech("-s=first", "reload");
  expect((await show("first", "eval", "() => [document.body.dataset.note, window.times].join()")).stdout).toContain('",1"');

  // What a script has set on the page is gone. Nothing happens before whoever relies on it knows.
  await h.rech("-s=other", "run-code", "async page => { await page.route('**/pay', route => route.abort()); }");
  await reload();
  const refused = await show("other", "eval", "() => { document.body.dataset.note = 'done'; }");
  expect(refused).toMatchObject({ code: 1, stdout: expect.stringContaining("this is gone: page.route()") });
  await Bun.sleep(5_500);
  expect((await show("other", "eval", "() => String(document.body.dataset.note)")).stdout).toContain("undefined");
  expect((await show("first", "eval", "() => location.pathname")).code).toBe(0);

  // One that is just running fails, and says that it may have done something.
  const running = show("other", "run-code", "async page => { await page.evaluate(() => { document.body.dataset.note = 'half done'; document.title = 'running'; }); await page.waitForTimeout(20_000); }");
  await until("it is running", async () => (await h.browser.ask("chrome.tabs.query({ title: 'running' })")).length > 0);
  await reload();
  expect(await running).toMatchObject({ code: 1, stdout: expect.stringContaining("The extension was reloaded while this command ran") });
  expect((await show("other", "eval", "() => document.body.dataset.note")).stdout).toContain("half done");

  expect(h.daemonLog()).not.toMatch(/session \S+ ended/);
  expect(await h.browser.pages()).toEqual(pages);
  expect(h.launches()).toBe(h.started);
  await h.rech("-s=other", "close");
  await h.rech("-s=first", "close");
  await until("their tabs are closed", async () => !(await h.browser.pages()).some(page => page.startsWith(h.url("/"))));
}, 240_000);

test.skipIf(!enabled)("after an update the extension reloads itself once no session would lose anything (#186)", async () => {
  // Installed, as by `bun add -g rechrome`, and run by a process manager. In CI and tests, updates are off by default.
  const h = await startLinked({ RECH_SERVE_MANAGED: "1", RECH_EXTENSION_POLL_MS: "500", RECH_EXTENSION_IDLE_MS: "100", npm_config_registry: "http://127.0.0.1:9/", NODE_ENV: "", CI: "", GITHUB_ACTIONS: "" }, { isInstalled: true });
  const eval_ = async (session: string, code: string) => (await h.rech(`-s=${session}`, "eval", code)).trim();
  await h.rech("-s=first", "tab-new", h.url("/second"));
  await h.rech("-s=first", "eval", "() => { document.body.dataset.note = 'half filled' }");
  await h.rech("-s=empty", "open");
  await h.rech("-s=routes", "open", h.url("/routes"));
  await h.rech("-s=routes", "run-code", "async page => { await page.route('**/pay', route => route.fulfill({ status: 201 })) }");
  const tabs = await h.browser.pages(), launches = h.launches(), pays = "async () => (await fetch('/pay')).status";
  expect(await eval_("routes", pays)).toContain("201");
  // The daemon looks for it there, and Chrome takes up to 10 s to write a setting down.
  await until("Chrome has noted Developer mode", () => ["Preferences", "Secure Preferences"].some(name => {
    try { return JSON.parse(readFileSync(join(h.browser.userDataDir, "qa", name), "utf8")).extensions?.ui?.developer_mode; } catch { return false; }
  }));

  // The update brings a newer extension.
  const shipped = join(h.root, "node_modules", "rechrome", "extension"), { version } = JSON.parse(readFileSync(join(REPO, "extension", "manifest.json"), "utf8"));
  cpSync(join(REPO, "extension"), join(h.root, "newer"), { recursive: true });
  for (const file of ["lib/background.mjs", "manifest.json"]) {
    const path = join(h.root, "newer", file), text = readFileSync(path, "utf8");
    expect(text).toContain(`"${version}"`);
    await writeFile(path, text.replaceAll(`"${version}"`, `"9.9.9"`));
  }
  await rename(join(h.root, "newer"), shipped);

  // What a script has set on its page would be gone.
  await until("a session keeps it waiting", () => h.daemonLog().includes("would lose page.route()"));
  expect(await h.rech("status")).toMatch(/qa \(extension [\d.]+, 9\.9\.9 follows: session \S+ would lose page\.route\(\)\. It comes once/);
  expect(await eval_("routes", pays)).toContain("201");
  expect(await eval_("first", "() => location.pathname + ' ' + document.body.dataset.note")).toContain("/second half filled");
  expect(h.ups()).toBe(1);
  await h.rech("-s=routes", "close");
  await h.restart(); // looks again at once, and has to find out by itself which sessions there are

  await until("the extension reloads", () => h.daemonLog().includes("profile qa runs version 9.9.9 now"));
  expect(h.daemonLog()).toContain(`extension: profile qa runs version 9.9.9 now (it was ${version}), and its 2 sessions went on\n`);
  expect(await eval_("first", "() => location.pathname + ' ' + document.body.dataset.note")).toContain("/second half filled");
  expect(await eval_("empty", "() => location.href")).toContain("about:blank");
  expect(await h.browser.pages()).toEqual(tabs.filter(tab => tab !== h.url("/routes")));
  expect(h.launches()).toBe(launches); // Chrome didn't come to the front
  expect(h.daemonLog()).not.toMatch(/session \S+ ended: (?!command)/);
  expect(await h.rech("status")).toContain("qa (extension 9.9.9)");
  expect(JSON.parse(readFileSync(join(h.root, ".rechrome", "extension-previous", "manifest.json"), "utf8")).version).toBe(version);
}, 300_000);

test.skipIf(!enabled)("a file that a page downloads reaches the client, however it comes (#200)", async () => {
  const root = await mkdtemp("/tmp/rsdl-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const csv = (name: string, body: string | ReadableStream) => new Response(body, { headers: { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename="${name}"` } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/moved") return Response.redirect("/redirected.csv", 302);
    if (pathname === "/slowtab.csv") await Bun.sleep(1_500); // the debugger is there before the answer
    if (pathname === "/busytab.csv") await Bun.sleep(500); // and here, the page that opened the tab still keeps it from saying anything
    if (/^\/slow(-first)?\.csv/.test(pathname)) return csv(pathname.slice(1), new ReadableStream({ async start(c) { c.enqueue("from "); await Bun.sleep(4_000); c.enqueue(pathname); c.close(); } }));
    if (pathname === "/endless.csv") return csv("endless.csv", new ReadableStream({ async pull(c) { c.enqueue(new Uint8Array(9)); await Bun.sleep(100); } }));
    if (pathname.endsWith(".csv")) return csv(pathname.slice(1), `from ${pathname}`);
    return new Response(`<title>downloads</title>
      <a id=link href="/link.csv">1</a> <a id=redirected href="/moved">2</a> <a id=blob download="blob.csv">3</a> <a id=data download="data.csv" href="data:text/csv,from /data.csv">4</a>
      <form method=post action="/form.csv"><button id=form>5</button></form>
      <a id=tab target=_blank href="/tab.csv">6</a> <a id=slowtab target=_blank href="/slowtab.csv">7</a> <a id=slow href="/slow.csv">8</a> <a id=endless href="/endless.csv">9</a> <button id=busytab>10</button>
      <script>
        document.getElementById("blob").href = URL.createObjectURL(new Blob(["from /blob.csv"]));
        document.getElementById("busytab").onclick = () => { open("/busytab.csv"); for (const end = Date.now() + 1_500; Date.now() < end;); };
      </script>`, { headers: { "Content-Type": "text/html" } });
  } });
  cleanups.push(() => server.stop(true));
  const browser = await startBrowser(root);
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all" });
  explain = async () => h.daemonLog().split("\n").filter(l => /download/i.test(l)).slice(-25).join("\n");
  await h.rech("open", `http://127.0.0.1:${server.port}/`);
  const received = (name: string) => { try { return readFileSync(join(root, ".rechrome", "output", name), "utf8"); } catch {} };
  let said = "";
  const run = async (...args: string[]) => { const { stdout, stderr } = await h.run(...args); said = stdout + stderr; if (process.env.SHOW) console.log(`$ rech ${args.join(" ")}\n${said}`); };
  for (const [name, ...command] of [
    ...["link", "redirected", "blob", "data", "form", "tab", "slowtab", "busytab", "slow"].map(id => [id, "click", `#${id}`]),
    ["gone-to", "goto", `http://127.0.0.1:${server.port}/gone-to.csv`],
  ] as [string, ...string[]][]) {
    await run(...command);
    // A slow one comes with a later command.
    await until(`${name}.csv`, async () => received(`${name}.csv`) !== undefined || (await run("snapshot"), false));
    expect(received(`${name}.csv`)).toBe(`from /${name}.csv`);
    // The user's own copy stays.
    expect(readFileSync(join(root, "downloads", `${name}.csv`), "utf8")).toBe(`from /${name}.csv`);
  }
  // The first address of a session. The tab doesn't stay at the extension's page until then.
  await h.run("-s=first", "open", `http://127.0.0.1:${server.port}/slow-first.csv`);
  expect(await h.rech("-s=first", "tab-list")).toContain("(about:blank)");
  await until("slow-first.csv", async () => received("slow-first.csv") !== undefined || (await h.run("-s=first", "snapshot"), false));
  expect(received("slow-first.csv")).toBe("from /slow-first.csv");
  // One that comes to nothing says why.
  await run("click", "#endless");
  await browser.ask("chrome.downloads.search({ state: 'in_progress' }).then(list => Promise.all(list.map(({ id }) => chrome.downloads.cancel(id))))");
  await until("the reason why there is no file", async () => said.includes("The download of endless.csv has failed: it was canceled in Chrome") || (await run("snapshot"), false));
  await h.rech("close");
}, 240_000);

test.skipIf(!enabled)("a blank page belongs to nobody, and the session sees nothing of the way there", async () => {
  const h = await startLinked();
  const [a, b] = ["a", "b"].map(site => (path: string) => h.url(path).replace("127.0.0.1", `${site}.localhost`)) as [typeof h.url, typeof h.url];
  const script = async (code: string, session = "first") => {
    const { code: exit, stdout, stderr } = await h.run(`-s=${session}`, "run-code", `async page => {
      const owner = frame => frame.evaluate(() => self.origin);
      const blank = async frame => { await frame.goto('about:blank'); return frame.url() + ' of ' + await owner(frame); };
      const popup = async (opener, url) => {
        const [popup] = await Promise.all([page.context().waitForEvent('page'), opener.evaluate(url => void window.open(url), url)]);
        await popup.waitForLoadState();
        return popup;
      };
      ${code}
    }`);
    if (exit) throw new Error(stdout + stderr);
    return JSON.parse(/### Result\n(.*)/.exec(stdout)![1]!);
  };
  const BLANK = "about:blank of null";

  // A new session, also when Chrome shows no page for its first address.
  await h.rech("-s=empty", "open");
  expect(await script("return [await owner(page), await owner(await page.context().newPage())]", "empty")).toEqual(["null", "null"]);
  expect(await h.run("-s=nothing", "open", h.url("/nothing"))).toMatchObject({ code: 1, stdout: expect.stringContaining(`net::ERR_ABORTED at ${h.url("/nothing")}`) });
  expect(await h.run("-s=refused", "open", "file:///")).toMatchObject({ code: 1, stdout: expect.stringContaining(`Access to "file:" protocol is blocked`) });
  expect(await h.run("-s=version", "open", "about:version")).toMatchObject({ code: 1, stdout: expect.stringContaining("only about:blank works") });
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  cleanups.push(() => silent.stop(true));
  expect(await h.run("-s=silent", "open", `http://127.0.0.1:${silent.port}/`, "--timeout", "2000")).toMatchObject({ code: 1, stdout: expect.stringContaining("Timeout 2000ms exceeded") });
  for (const session of ["nothing", "refused", "version", "silent"]) expect(await script("return page.url() + ' of ' + await owner(page)", session)).toBe(BLANK);
  // Below, the user drags tabs into the group of `first`. They only go to a session that is alone there. (An idle blank one may be closed by now.)
  for (const session of ["empty", "nothing", "refused", "version", "silent"]) await h.run(`-s=${session}`, "close");
  await until("the first session is alone in the group", async () => JSON.stringify(await groupsIn(h.browser)) === JSON.stringify([{ title: "first", tabs: ["/first"] }]));

  // One that listens to everything, catches requests and has a script for every new page. Going back brings the same page.
  expect(await script(`
    await page.goto('${a("/first")}');
    const heard = [], hear = (event, what) => page.on(event, x => heard.push(event + ' ' + what(x)));
    hear('request', r => r.url()); hear('requestfailed', r => r.url()); hear('framenavigated', f => f.url()); hear('console', m => m.text()); hear('pageerror', String);
    await page.addInitScript(() => { console.log('in ' + location.href); if (location.href !== 'about:blank') throw new Error(location.href); });
    await page.route('**', route => route.continue());
    const response = await page.goto('about:blank');
    await page.waitForTimeout(500);
    const all = heard.sort().join(), owners = [await owner(page)];
    await page.goto('${b("/second")}');
    await page.goBack();
    return [response, all, ...owners, page.url() + ' of ' + await owner(page)];
  `)).toEqual([null, "console in about:blank,framenavigated about:blank", "null", BLANK]);

  // Links in what a script puts there work, and relative ones stay relative.
  expect(await script(`
    await page.goto('about:blank');
    await page.setContent('<a href="other.html">other</a><p style="height: 3000px">What it says</p>');
    return page.evaluate(() => { for (const url of ['#/route', 'about:blank']) history.replaceState(null, '', url); return [document.baseURI, document.links[0].getAttribute('href'), document.links[0].href]; });
  `)).toEqual(["about:blank", "other.html", expect.not.stringContaining("chrome-error")]);

  // A script of an extension in such a page leaves it as it is. Ours looks there whether somebody has typed something.
  await cdp((await h.browser.worker())!, "Runtime.evaluate", { awaitPromise: true, expression: `(async () => {
    for (const { id, url } of await chrome.tabs.query({})) if (/^about:blank/.test(url)) await chrome.scripting.executeScript({ target: { tabId: id }, func: () => { document.body.dataset.seen = "yes"; } }).catch(() => {});
  })()` });
  await Bun.sleep(1_000);
  expect(await script("return page.evaluate(() => [document.body.dataset.seen, document.querySelector('p')?.textContent])")).toEqual(["yes", "What it says"]);

  // Chrome crashes on a blank page in the place of one that has an opener or a parent, unless it belongs to that one. So a popup
  // lets go of its opener, which may be at another site by then, and a frame stays where it is.
  expect(await script(`
    await page.goto('${a("/first")}');
    const popups = [await popup(page, '${a("/same-site")}'), await popup(page, '${b("/other-site")}'), await popup(page, '${a("/left")}')];
    const seen = [await blank(popups[0]), await blank(popups[1])];
    await page.goto('${b("/second")}');
    seen.push(await blank(popups[2]), await blank(await popup(popups[1], '${a("/popup-of-a-popup")}')));
    for (const page of popups) await page.goto('${b("/goes-on")}');
    for (const other of page.context().pages().slice(1)) await other.close();
    return seen;
  `)).toEqual([BLANK, BLANK, BLANK, BLANK]);
  for (const site of [a, b]) {
    expect(await script(`
      await page.goto('${a("/first")}');
      await page.evaluate(src => new Promise(done => { const frame = document.createElement('iframe'); frame.onload = done; frame.src = src; document.body.append(frame); }), '${site("/frame")}');
      const frame = page.frames()[1], error = await frame.goto('about:blank').catch(error => error.message.split('\\n')[0]), before = frame.url();
      await Promise.all([frame.waitForURL('about:blank'), page.evaluate(() => { document.querySelector('iframe').src = 'about:blank'; })]);
      return [error, before, await owner(frame)];
    `)).toEqual([expect.stringContaining("An extension can't send a frame to about:blank. The page around it can"), site("/frame"), a("")]);
  }

  // Windows that are gone again before anybody had a look at them.
  await script("for (let i = 0; i < 10; i++) await page.evaluate(() => window.open('').close()); return true;");
  expect((await h.rech("-s=first", "tab-list")).match(/^- \d+:/gm)).toHaveLength(1);

  // The extension itself has sent the tab there: one of the session's, one that the user has gone on from, and one that is still
  // there when it comes to the session. The new page is in the old one's place: going back doesn't bring that again.
  const inWorker = async (code: string) => cdp((await h.browser.worker())!, "Runtime.evaluate", { awaitPromise: true, expression: `(async () => {
    const find = async path => (await chrome.tabs.query({})).find(tab => tab.url.endsWith(path));
    const empty = async path => { const { id } = await find(path); await chrome.tabs.update(id, { url: "about:blank" }); while ((await chrome.tabs.get(id)).url !== "about:blank") await new Promise(done => setTimeout(done, 20)); return id; };
    ${code}
  })()` });
  const users = await Promise.all([h.browser.load(h.url("/left")), h.browser.load(h.url("/given"))]);
  await inWorker(`await empty("/left")`);
  await cdp(users[0]!, "Page.navigate", { url: h.url("/later") });
  await until("the user's next page", async () => (await h.browser.pages()).includes(h.url("/later")));
  await inWorker(`const { groupId } = await find("/first"), tabIds = [(await find("/later")).id, await empty("/given")]; await chrome.tabs.group({ tabIds, groupId }); await empty("/first");`);
  await until("the session has the tabs", async () => (await script("return page.context().pages().length")) === 3);
  expect(await script(`
    const pages = page.context().pages();
    await pages.find(page => page.url().endsWith('/later')).goBack({ waitUntil: 'commit' });
    return Promise.all(pages.map(async page => page.url() + ' of ' + await owner(page)));
  `)).toEqual([BLANK, BLANK, BLANK]);
  for (const [i, path] of ["/left", "/given"].entries())
    expect((await cdp(users[i]!, "Page.getNavigationHistory")).entries.map((entry: { url: string }) => entry.url).slice(0, 2)).toEqual([h.url(path), "about:blank"]);

  // Chrome crashes when an extension sends a tab to the first, and with the second, the extension is locked out of the tab.
  for (const address of ["about:version", "about:blank#x"]) {
    expect(await h.run("-s=first", "goto", address)).toMatchObject({ code: 1, stdout: expect.stringContaining(`An extension can't open ${address}`) });
    expect(await h.rech("-s=first", "eval", "() => location.href")).toContain("about:blank");
  }
}, 240_000);

// Chrome keeps the page that a tab leaves, and brings it back as it was. In the browsers that Playwright starts itself it doesn't.
test.skipIf(!enabled)("going back and forward: the page is as it was left, with all its frames, and the session goes on with it", async () => {
  const h = await startLinked();
  const run = (...args: string[]) => h.rech("-s=first", ...args);
  const at = (path: string) => expect.stringContaining(`- Page URL: ${h.url(path)}\n`);
  // The tab started at a page of the extension, whose address has the token in it. That is nothing to go back to.
  expect(await run("go-back")).toEqual(at("/first"));

  // It has a page of another site in it, and that has one more.
  const [inside, innermost] = ["/inside", "/innermost"].map(path => h.url(path).replace("127.0.0.1", "localhost"));
  await run("run-code", `async page => {
    const embed = (frame, src) => frame.evaluate(src => new Promise(done => { const frame = document.createElement('iframe'); frame.onload = done; frame.src = src; document.body.append(frame); }), src);
    await embed(page, "${inside}");
    await embed(page.frames()[1], "${innermost}");
  }`);
  await run("goto", h.url("/second"));
  for (const [command, path] of [["go-back", "/first"], ["go-forward", "/second"], ["go-back", "/first"]] as const)
    expect(await run(command)).toEqual(at(path));
  const fields = [...(await run("snapshot")).matchAll(/textbox \[ref=(\w+)\]/g)].map(([, ref]) => ref!);
  expect(new Set(fields).size).toBe(3);
  for (const [i, ref] of fields.entries()) await run("fill", ref, `text ${i}`);
  expect(await run("run-code", "async page => Promise.all(page.frames().map(frame => frame.evaluate(() => location.pathname + ' ' + document.querySelector('input').value)))"))
    .toContain('["/first text 0","/inside text 1","/innermost text 2"]');

  // A page that the user left before the tab came to the session.
  const users = await h.browser.load(h.url("/before"));
  await cdp(users, "Page.navigate", { url: h.url("/later") });
  await until("the user's next page", async () => (await h.browser.pages()).includes(h.url("/later")));
  await cdp((await h.browser.worker())!, "Runtime.evaluate", { awaitPromise: true, expression: `chrome.tabs.query({}).then(tabs => {
    const find = path => tabs.find(tab => tab.url.endsWith(path));
    return chrome.tabs.group({ tabIds: [find("/later").id], groupId: find("/first").groupId });
  })` });
  await until("the session has the tab", async () => (await run("tab-list")).includes("/later"));
  await run("tab-select", "1");
  expect(await run("go-back")).toEqual(at("/before"));
  expect(await run("snapshot")).toContain("textbox [ref=");
  expect(await run("eval", "() => document.title")).toContain('"/before"');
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
    // An extension knows the tab's address a moment later than the debugging port.
    const pin = `chrome.tabs.query({ url: ${JSON.stringify(h.url("/pinned"))} }).then(tabs => Promise.all(tabs.map(tab => chrome.tabs.update(tab.id, { pinned: true }))))`;
    await until("the user's tab, pinned", async () => { await h.browser.ask(pin); return await isPinned(h.browser); });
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

// Both sides as they are shipped: setup's is here, and the page's is built from the fork.
test.skipIf(!enabled)("Allow in the extension's page gives setup the token of the profile, and both show the same code", async () => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const browser = await startBrowser(root), codes: string[] = [], addresses: (string | undefined)[] = [];
  let handover: Handover;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => handover.handle(request) });
  cleanups.push(() => server.stop(true));
  // Names that setup has to clean before the page takes them.
  handover = createHandover({ port: server.port!, computer: "computer\u200b-a ", profile: "Profil\u0000e  2 ✓ 職", onCode: code => codes.push(code), onNewAddress: address => addresses.push(address) });
  const ask = async (page: Target, expression: string) => (await cdp(page, "Runtime.evaluate", { expression, returnByValue: true })).result?.value;
  const text = (page: Target) => ask(page, "document.querySelector('.setup-card')?.innerText ?? ''") as Promise<string>;
  const shows = (page: Target, what: string) => until(`"${what}" in the page`, async () => (await text(page)).includes(what));

  const first = await browser.open(handover.address!);
  await until("the code", () => codes.length === 1);
  await shows(first, codes[0]!);
  // Another page ends it, and goes on at the new address.
  const other = await browser.open(await ask(first, "location.href"));
  await shows(other, "isn't waiting any more");
  expect(addresses).toEqual([handover.address]);

  const page = await browser.open(handover.address!);
  await browser.show(page);
  await until("the new code", () => codes.length === 2);
  await shows(page, codes[1]!);
  expect(await text(page)).toContain("computer-a");
  expect(await text(page)).toContain("Profile 2 ✓ 職");
  await until("Allow", () => ask(page, "!document.querySelector('.setup-allow').disabled"));
  await ask(page, "document.querySelector('.setup-allow').click()"); // not a person
  expect(handover.take()).toBeUndefined();
  const { x, y } = await ask(page, "(({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 }))(document.querySelector('.setup-allow').getBoundingClientRect())");
  for (const type of ["mousePressed", "mouseReleased"]) await cdp(page, "Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  await shows(page, "Setup has it");
  expect(handover.take()).toBe(browser.token);
}, 120_000);

// Setup asks people to open this address, and the tab in front may be a session's.
test.skipIf(!enabled).each(["the extension", "the daemon, in front of an older extension"])("a session can't press Allow or read the token when its tab is on setup's page: %s refuses it", async who => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const isOld = who !== "the extension", url = site();
  const browser = await startBrowser(root, undefined, { change: dist => {
    if (!isOld) return;
    const file = join(dist, "lib/background.mjs"), worker = readFileSync(file, "utf8"), old = worker.replace("!CLIENT_PAGES.includes(", "false && !CLIENT_PAGES.includes(");
    if (old === worker) throw new Error("the worker's check has another form now");
    writeFileSync(file, old);
  } });
  // The management key isn't stopped by the daemon, so there only the extension is left.
  const h = await startHost(root, browser, {}, isOld ? ["qa"] : "*"), codes: string[] = [];
  explain = async () => h.daemonLog().slice(-3000);
  let handover: Handover;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => handover.handle(request) });
  cleanups.push(() => server.stop(true));
  handover = createHandover({ port: server.port!, computer: "computer-a", profile: "qa", onCode: code => codes.push(code), onNewAddress: () => {} });
  await browser.open(url("/users-own-tab"));
  await h.rech("-s=other", "open", url("/web"));

  const mine = (await browser.page(url("/web")))!, ask = async (expression: string) => (await cdp(mine, "Runtime.evaluate", { expression, returnByValue: true })).result?.value;
  await cdp(mine, "Page.navigate", { url: handover.address! });
  await until("Allow", () => ask("document.querySelector('.setup-allow')?.disabled === false"));
  expect(codes).toHaveLength(1);
  const before = (await browser.pages()).length;
  for (const command of [["snapshot"], ["screenshot"], ["click", "text=Allow"], ["press", "Tab"], ["press", "Enter"], ["type", "x"], ["reload"], ["record", "--seconds", "1"]]) {
        const { code, stdout, stderr } = await h.run("-s=other", ...command), said = stdout + stderr;
    expect({ command, code }).toEqual({ command, code: 1 });
    if (isOld) expect(said).toMatch(/status\.html\. Shares only use websites/);
    else if (command[0] !== "record") expect(said).toContain("Only a person can use it"); // else "nothing was captured"
    expect(said).not.toContain(codes[0]!);
    expect(said).not.toContain(browser.token);
  }
  expect(handover.take()).toBeUndefined();
  expect(codes).toHaveLength(1); // not even loaded again
  expect(await ask("document.querySelector('.setup-card').innerText")).toContain(codes[0]!);
  // The session isn't stuck there.
  expect(await h.rech("-s=other", "tab-list")).toContain("status.html");
  await h.rech("-s=other", "goto", url("/web"));
  expect(await h.rech("-s=other", "snapshot")).toContain("/web");
  expect((await browser.pages()).length).toBe(before);
  await cdp(mine, "Page.navigate", { url: handover.address! });
  await until("the page again", async () => String(await ask("location.href")).includes("status.html"));
  await h.rech("-s=other", "close");
  await until("the tab to close", async () => (await browser.pages()).length === before - 1);
}, 240_000);

test.skipIf(!enabled)("a tab group has the name of its only session or of the project, and a failed open leaves no blank tab", async () => {
  const h = await startLinked({ RECH_BLANK_TAB_MS: "6000" });
  await h.rech("--isolate=check-the-prices", "open", h.url("/named"));
  const titles = () => h.browser.ask("chrome.tabGroups.query({}).then(groups => groups.map(group => group.title))");
  await until("the group's name", async () => JSON.stringify(await titles()) === JSON.stringify([`${basename(h.root)} (2)`]));
  await h.only("two tabs", "/first", "/named");

  const failed = await h.run("--isolate=nobody-there", "open", "http://127.0.0.1:1/");
  expect(failed.code).not.toBe(0);
  expect(failed.stderr).toContain("the session and its blank tab are closed");
  await h.only("no blank tab", "/first", "/named");
  // A page that is only slow may still come, and a download is on its way: those sessions stay, and the slow one only while somebody uses it.
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  cleanups.push(() => silent.stop(true));
  expect((await h.run("--isolate=download", "open", h.url("/nothing"))).code).not.toBe(0);
  expect((await h.run("--isolate=slow", "open", `http://127.0.0.1:${silent.port}/`, "--timeout", "1000")).code).not.toBe(0);
  const open = async () => (await h.rech("session", "ls")).split("\n").filter(line => /\bopen\b/.test(line)).join("\n");
  expect(await open()).toContain("slow");
  await until("the slow one is gone", async () => !(await open()).includes("slow"));
  expect(await open()).toContain("download");
  await h.rech("--isolate=download", "close");
  // One that is open already keeps what it shows.
  expect((await h.run("--isolate=check-the-prices", "open", "http://127.0.0.1:1/")).code).not.toBe(0);
  expect(await h.rech("session", "ls")).toContain("check-the-prices");
  await h.rech("-s=first", "close");
  await until("the name of the one that is left", async () => JSON.stringify(await titles()) === JSON.stringify(["check-the-prices"]));
}, 120_000);

// ---------- one tab group per project ----------

test.skipIf(!enabled)("two sessions in one tab group: whatever a page opens goes to its own session, also from behind", async () => {
  const h = await startLinked({ RECH_TAB_GRACE: "600000" }), project = `${basename(h.root)} (2)`;
  await h.rech("-s=second", "open", h.url("/second"));
  await until("one group", async () => JSON.stringify(await groupsIn(h.browser)) === JSON.stringify([{ title: project, tabs: ["/first", "/second"] }]));
  // Chrome names the tab in front as the opener.
  await h.browser.show((await h.browser.page(h.url("/first")))!);
  const tabs = async (session: string) => (await h.rech(`-s=${session}`, "tab-list")).split("\n").filter(line => /^- \d+:/.test(line));
  const ways: [what: string, code: string][] = [
    ["/link", "const a = document.createElement('a'); a.target = '_blank'; a.href = '/link'; document.body.append(a); a.click();"],
    ["/noopener", "const a = document.createElement('a'); a.target = '_blank'; a.rel = 'noopener'; a.href = '/noopener'; document.body.append(a); a.click();"],
    ["/script", "window.open('/script');"],
    ["filled by a script", "window.open('').document.title = 'filled by a script';"],
    ["/sized", "window.open('/sized', '', 'width=300,height=200');"],
  ];
  for (const [i, [what, code]] of ways.entries()) {
    await h.rech("-s=second", "eval", `() => { ${code} }`);
    await until(`the tab ${what}`, async () => { const open = await tabs("second"); return open.length === i + 2 && open.join().includes(what); });
    expect(await tabs("first")).toEqual([expect.stringContaining(h.url("/first"))]);
  }
  // No other group came of it. Only a window of its own has none.
  expect(await groupsIn(h.browser)).toEqual([{ title: project, tabs: expect.arrayContaining(["/first", "/link", "/noopener", "/script", "/second"]) }]);

  await h.rech("-s=first", "close");
  await until("only the first one's tab is closed", async () => !(await h.browser.pages()).includes(h.url("/first")));
  expect(await tabs("second")).toHaveLength(ways.length + 1);
  await until("the name of the one that is left", async () => (await groupsIn(h.browser))[0]?.title === "second");
  await h.rech("-s=second", "close");
  await h.only("none of theirs is left");
}, 240_000);

// Which window has the focus, a headless Chrome doesn't tell: it says so of all of them.
test.skipIf(!enabled)("one of two sessions in a tab group is lost and comes back: the other goes on, and the user's tab stays in front", async () => {
  const h = await startLinked({ RECH_TAB_GRACE: "600000" }), project = `${basename(h.root)} (2)`;
  const groups = (what: string, ...expected: { title: string; tabs: string[] }[]) => until(what, async () => JSON.stringify(await groupsIn(h.browser)) === JSON.stringify(expected));
  const inFront = async () => await h.browser.ask("chrome.tabs.query({ active: true }).then(tabs => tabs.map(tab => tab.url))");
  await h.browser.show(await h.browser.load(h.url("/users-own-tab")));
  await until("the user's tab in front", async () => JSON.stringify(await inFront()) === JSON.stringify([h.url("/users-own-tab")]));
  await h.browser.ask("(globalThis.shown = [], chrome.tabs.onActivated.addListener(({ tabId }) => shown.push(tabId)), [])");

  let { pid } = await h.run("-s=second", "open", h.url("/second"));
  await groups("both in one group", { title: project, tabs: ["/first", "/second"] });
  const tab = (await h.browser.page(h.url("/second")))!;
  for (const collapsed of [false, true]) {
    await h.browser.ask(`chrome.tabGroups.query({}).then(([{ id }]) => chrome.tabGroups.update(id, { collapsed: ${collapsed} })).then(() => [])`);
    process.kill(pid, "SIGKILL");
    await groups("the lost one's tab waits by itself", { title: "closing", tabs: ["/second"] }, { title: "first", tabs: ["/first"] });
    expect(await h.rech("-s=first", "tab-list")).not.toContain("/second");
    const [back, ...answers] = await Promise.all([h.run("-s=second", "open"), ...Array.from({ length: 5 }, (_, i) => Bun.sleep(i * 300).then(() => h.rech("-s=first", "eval", "() => location.pathname")))]);
    expect(back.stderr).toContain("it has its tab back");
    for (const answer of answers) expect(answer).toContain("/first");
    pid = back.pid;
    await groups("both in one group again", { title: project, tabs: ["/first", "/second"] });
    expect((await h.browser.page(h.url("/second")))?.id).toBe(tab.id);
    expect(await h.rech("-s=second", "eval", "() => location.pathname")).toContain("/second");
  }
  expect(await h.browser.ask("shown")).toEqual([]);
  expect(await inFront()).toEqual([h.url("/users-own-tab")]);

  // Somebody who asks for it sees the tab, also when the group is collapsed.
  await h.browser.ask("chrome.tabGroups.query({}).then(([{ id }]) => chrome.tabGroups.update(id, { collapsed: true })).then(() => [])");
  await h.rech("-s=second", "tab-new", h.url("/shown"), "--fg");
  await until("the new tab in front", async () => JSON.stringify(await inFront()) === JSON.stringify([h.url("/shown")]));
  expect(h.launches()).toBe(h.started);
}, 240_000);

// A local page with a usable document and a stalled image. Include the real
// client process and the downloaded snapshot in each time, but keep browser
// installation, fixture setup and the independent paint check outside it.
test.skipIf(!enabled || process.env.RECH_BENCH_WAKE !== "1")("wake benchmark", async () => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const browser = await startBrowser(root);
  // Keep the CLI as the last argument so serve can send commands directly
  // to a live session, just as it does with the installed package.
  const launcher = join(root, "bench.sh");
  await writeFile(launcher, `PLAYWRIGHT_MCP_EXECUTABLE_PATH=${JSON.stringify(join(root, "fake-chrome"))} exec node "$@"\n`);
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all", PLAYWRIGHT_CLI: `/bin/sh ${launcher} "${CLI}"` }, "*");
  // DevTools can start listening before Chrome has a working renderer.
  // No Rechrome connection or session has been made at this point.
  await until("the test browser's initial page", async () => {
    const [url] = await browser.pages();
    const initial = url && await browser.page(url);
    return !!initial && (await cdp(initial, "Runtime.evaluate", { expression: "document.readyState" }))?.result.value === "complete";
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, async fetch(req) {
    if (req.url.endsWith(".png")) {
      await new Promise<void>(resolve => req.signal.addEventListener("abort", () => resolve(), { once: true }));
      return new Response(null, { status: 404 });
    }
    return new Response('<title>Benchmark</title><h1>Ready</h1><img src="slow.png">', { headers: { "Content-Type": "text/html" } });
  } });
  cleanups.push(() => server.stop(true));
  const measure = async (name: string, kind: string, path: string) => {
    const url = new URL(path, server.url).href;
    const start = Date.now();
    const { code, stdout, stderr } = await h.run(`-s=${name}`, "wake", url);
    const elapsed = Date.now() - start;
    if (code !== 0) throw new Error(`${kind} exited ${code} after ${elapsed} ms`);
    expect(stdout).toContain(url);
    const files = [...stderr.matchAll(/^\[rech\] downloaded: (.*\.yml)$/gm)];
    expect(files).toHaveLength(kind === "reuse" ? 0 : 1);
    if (kind === "reuse") {
      console.log(`${kind} CLI ${elapsed} ms`);
      return;
    }
    const snapshot = await readFile(join(root, ".rechrome", "output", basename(files[0]![1]!)), "utf8");
    expect(snapshot).toContain('heading "Ready"');
    const target = await browser.page(url);
    const { result } = await cdp(target!, "Runtime.evaluate", { expression: `(() => {
      const paint = performance.getEntriesByName("first-contentful-paint")[0];
      return paint ? Math.round(performance.timeOrigin + paint.startTime - ${start}) : null;
    })()` });
    const paint = result.value === null ? "unreported" : `${result.value} ms`;
    console.log(`${kind} CLI ${elapsed} ms, first contentful paint ${paint}`);
  };
  await measure("first", "first connection", "/first");
  for (const name of ["one", "two", "three"]) {
    await measure(name, "new session", `/${name}`);
    await measure(name, "new tab", `/${name}-tab`);
    await measure(name, "reuse", `/${name}-tab`);
    await h.rech(`-s=${name}`, "close");
  }
  await h.rech("-s=first", "close");
}, 180_000);

test.skipIf(!enabled)("wake keeps a personal tab in a shared group untouched, even at the same URL", async () => {
  const h = await startLinked();
  // A tab put into a group with two sessions stays personal. In a solo group Chrome's
  // extension treats the drag as an explicit handoff to that session.
  await h.rech("-s=second", "wake", h.url("/second"));
  await until("one shared group", async () => (await groupsIn(h.browser))[0]?.tabs.join() === "/first,/second");
  const address = h.url("/same?q=1#part");
  const personal = await h.browser.load(address);
  await h.browser.show(personal);
  await h.browser.ask(`chrome.tabs.query({}).then(tabs => chrome.tabs.group({
    tabIds: [tabs.find(t => t.url.includes("/same?")).id], groupId: tabs.find(t => t.url.endsWith("/first")).groupId
  }))`);
  await until("the personal tab in the group", async () => (await groupsIn(h.browser))[0]?.tabs.includes("/same") === true);
  const active = async () => (await h.browser.ask("chrome.tabs.query({active:true}).then(tabs => tabs.map(t => ({ id: t.id, url: t.url })))"))[0] as { id: number; url: string };
  const before = await active();
  expect(before.url).toBe(address);
  const copies = async () => (await h.browser.pages()).filter(u => u === address).length;
  await h.rech("-s=first", "wake", address);
  await until("a separate tab for this session", async () => await copies() === 2);
  expect(await active()).toEqual(before);
  await h.rech("-s=first", "eval", "() => { window.stillHere = 42 }");
  await h.rech("-s=first", "wake", h.url("/first"));
  expect(await active()).toEqual(before);
  await h.rech("-s=first", "wake", "--focus", address);
  await until("the session's own matching tab in front", async () => {
    const tab = await active();
    return tab.id !== before.id && tab.url === address;
  });
  expect(await h.rech("-s=first", "eval", "() => window.stillHere")).toContain("42");
  expect(await copies()).toBe(2);
  await h.rech("-s=first", "close");
  await until("the personal tab remains", async () => await copies() === 1);
  expect((await h.browser.page(address))?.id).toBe(personal.id);

  // Deliberately hand a different tab to the one remaining session.
  await until("the second session alone", async () => (await groupsIn(h.browser))[0]?.title === "second");
  const given = await h.browser.load(h.url("/given"));
  await h.browser.ask(`chrome.tabs.query({}).then(tabs => chrome.tabs.group({
    tabIds: [tabs.find(t => t.url.endsWith("/given")).id], groupId: tabs.find(t => t.url.endsWith("/second")).groupId
  }))`);
  await until("the second session has the given tab", async () => (await h.rech("-s=second", "tab-list")).includes(h.url("/given")));
  await h.rech("-s=second", "wake", h.url("/given"));
  expect((await h.browser.pages()).filter(u => u === h.url("/given"))).toHaveLength(1);
  expect((await h.browser.page(h.url("/given")))?.id).toBe(given.id);
  expect(await h.rech("-s=second", "eval", "() => location.pathname")).toContain("/given");
}, 180_000);

test.skipIf(!enabled)("a tab of the user's in the group of two sessions stays the user's, also after a reload of the extension", async () => {
  const h = await startLinked({ RECH_TAB_GRACE: "600000" });
  await h.rech("-s=second", "open", h.url("/second"));
  await until("one group", async () => (await groupsIn(h.browser)).length === 1);
  await h.browser.load(h.url("/users-own-tab"));
  await h.browser.ask(`chrome.tabs.query({}).then(tabs => {
    const find = path => tabs.find(tab => tab.url.endsWith(path));
    return chrome.tabs.group({ tabIds: [find("/users-own-tab").id], groupId: find("/first").groupId });
  })`);
  await until("the user's tab in the group", async () => (await groupsIn(h.browser))[0]!.tabs.includes("/users-own-tab"));
  const eachHasItsOwn = async (...sessions: string[]) => {
    for (const session of sessions)
      expect((await h.rech(`-s=${session}`, "tab-list")).split("\n").filter(line => /^- \d+:/.test(line))).toEqual([expect.stringContaining(h.url(`/${session}`))]);
  };
  await Bun.sleep(1_000);
  await eachHasItsOwn("first", "second");
  // Nor when it goes to another page there.
  await cdp((await h.browser.page(h.url("/users-own-tab")))!, "Page.navigate", { url: h.url("/users-next-page") });
  await until("the user's next page", async () => (await h.browser.pages()).includes(h.url("/users-next-page")));
  await Bun.sleep(1_000);
  await eachHasItsOwn("first", "second");

  const ups = h.ups();
  await cdp((await h.browser.worker())!, "Runtime.evaluate", { expression: "setTimeout(() => chrome.runtime.reload(), 50)" });
  await h.linked(ups + 1);
  await eachHasItsOwn("first", "second");
  await h.rech("-s=first", "close");
  await h.only("only its own tab is closed", "/second", "/users-next-page");
  await eachHasItsOwn("second");
  await h.rech("-s=second", "close");
  await h.only("the user's tab stays", "/users-next-page");
  await until("no group is left", async () => !(await groupsIn(h.browser)).length);
}, 240_000);

/** Sends commands as the device of a share, or with the key of a listener. No answer may hold the extension's token. */
const clientOf = (root: string, browser: { token: string }) => (holder: { token: string } | { key: string }) => {
  const base = `http://127.0.0.1:${JSON.parse(readFileSync(join(root, ".rechrome", "listeners.json"), "utf8")).listeners[0].port}`;
  const headers = { Authorization: `Bearer ${"key" in holder ? holder.key : bearerOf(holder.token)}`, "Content-Type": "application/json" };
  const run = async (...args: string[]) => {
    const answer = await (await fetch(`${base}/run`, { method: "POST", headers, body: JSON.stringify({ identity: { key: "/w", profile: "qa" }, args }) })).json() as { status: number; stdout: string; stderr: string; files?: string[]; secretOut?: string; existingSession?: boolean };
    const pid = Number(/opened with pid (\d+)/.exec(answer.stdout)?.[1]);
    if (pid) cleanups.push(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
    expect(JSON.stringify(answer)).not.toContain(browser.token);
    return answer;
  };
  return Object.assign(run, { file: (name: string) => fetch(`${base}/files/${name}`, { headers }) });
};

test.skipIf(!enabled)("a computer share works on websites only, also when the tab goes back to the extension's page", async () => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const url = site();
  const browser = await startBrowser(root);
  const shares: ShareConfig = { version: 1, shares: [] };
  const [desk, lap] = [false, true].map(runCode => {
    const share = createShare(shares, { label: runCode ? "computer-2" : "computer", profiles: ["qa"], via: ["qa"], computer: true, runCode });
    return redeemInvite(shares, share.id, "desk");
  });
  await mkdir(join(root, ".rechrome"), { recursive: true });
  await writeFile(join(root, ".rechrome", "shares.json"), JSON.stringify(shares));
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all" });
  const as = clientOf(root, browser);
  const mine = as(desk!), code = as(lap!);
  const extensionPage = `chrome-extension://${EXTENSION_ID}/`; // connect.html for the first session in the profile, session.html after that
  const fine = async (...args: string[]) => { const answer = await mine(...args); expect(answer).toMatchObject({ status: 0 }); return answer; };
  /** `history.back()` from the session's first page leads to where its tab started. */
  const goBack = async () => {
    await mine("eval", "() => { setTimeout(() => history.back(), 50); return 1; }", "--wait=none");
    await until("the extension's page", async () => (await mine("tab-list")).stdout.includes(extensionPage));
  };

  // On a website, everything works, with files that come to this computer only.
  await fine("open", url("/a"));
  const evaluated = await fine("eval", "() => document.title + location.pathname");
  expect(evaluated.stdout).toContain('"/a/a"');
  expect(evaluated.stdout).not.toContain("not a website"); // the guard isn't echoed
  await fine("localstorage-set", "k", "v");
  expect((await fine("localstorage-list")).stdout).toContain("k=v");
  expect(await mine("read-storage", "local", "k", "--allow-domain=127.0.0.1")).toMatchObject({ status: 0, secretOut: "v" });
  await fine("cookie-list");
  expect((await fine("requests", "--static")).stdout).toContain(url("/a"));
  const pdf = (await fine("pdf", "--filename=page.pdf")).files!.find(f => f.endsWith("/page.pdf"))!;
  expect((await (await mine.file(pdf)).text()).slice(0, 5)).toBe("%PDF-");
  expect((await code.file(pdf)).status).toBe(403); // another computer's
  await fine("eval", "() => alert(1)");
  await fine("dialog-accept");

  // On the extension's page: nothing but going away. Its storage has the token.
  await goBack();
  for (const args of [["eval", "() => localStorage['auth-token'].split('').join(' ')"], ["localstorage-list"], ["localstorage-get", "auth-token"], ["localstorage-set", "auth-token", "x"], ["read-storage", "local", "auth-token", `--allow-domain=${EXTENSION_ID}`],
    ["sessionstorage-list"], ["snapshot"], ["screenshot"], ["pdf"], ["requests"], ["cookie-list"], ["press", "a"], ["type", "a"], ["paste", "a"], ["network", "start"], ["record", "--seconds=1"]]) {
    const refused = await mine(...args);
    expect([args[0], refused.status, refused.stderr]).toEqual([args[0], 1, expect.stringMatching(/The tab shows chrome-extension:\S+\/connect\.html\. Shares only use websites/)]);
    expect([refused.stdout, refused.files ?? [], refused.secretOut]).toEqual(["", [], undefined]);
  }
  const reloaded = await mine("reload");
  expect([reloaded.status, reloaded.files]).toEqual([1, []]);
  expect(reloaded.stdout).toMatch(/^(### Error\n[^\n]*\n)?$/); // on a busy computer, why the reload failed; nothing of the page
  await fine("goto", url("/b"));
  expect((await fine("eval", "() => document.title")).stdout).toContain('"/b"');

  // A command that leads there: it ran, but shows nothing of that page.
  await fine("close");
  await fine("open", url("/a"));
  await fine("eval", "() => { document.body.innerHTML = '<button id=back onclick=\"history.back()\">back</button>'; }");
  const clicked = await mine("click", "#back");
  expect([clicked.status, clicked.stdout, clicked.files]).toEqual([1, "", []]);
  expect(clicked.stderr).toContain("its answer isn't shown");
  // A recording ends there, and isn't handed over.
  await fine("close");
  await fine("open", url("/a"));
  const recorded = mine("record", "--seconds=5", "--format=mjpeg");
  await Bun.sleep(1_000);
  await goBack();
  await fine("goto", url("/d"));
  const film = await recorded;
  expect([film.status, film.stdout, film.files]).toEqual([1, "", []]);
  expect(film.stderr).toContain("its answer isn't shown");
  // The same when the session is on a website again by the time a command ends.
  await fine("close");
  await fine("open", url("/a"));
  await fine("tab-new", url("/c"));
  const slow = mine("eval", "() => new Promise(done => setTimeout(() => done('slow'), 6000))");
  await Bun.sleep(1_000);
  await fine("tab-select", "0");
  await goBack();
  await fine("goto", url("/d"));
  const late = await slow;
  expect([late.status, late.stdout]).toEqual([1, ""]);
  expect(late.stderr).toContain("was on another page than a website meanwhile");

  // Other addresses don't open, with --run-code neither.
  for (const run of [mine, code]) for (const address of [`chrome-extension://${EXTENSION_ID}/status.html`, "chrome://version", "file:///etc/hosts", `view-source:${url("/a")}`])
    expect((await run("goto", address)).stderr).toContain("Only addresses with http://");
  expect((await mine("run-code", "async page => 1")).stderr).toContain("--run-code");
  expect(await mine("goto", "http://127.0.0.1:1/")).toMatchObject({ status: 1, stdout: expect.stringContaining("ERR_UNSAFE_PORT") });

  // An answer made up with `route` reaches websites, but not the scripts of the extension's page, which run as the extension.
  expect((await code("open", url("/a"))).status).toBe(0);
  expect((await code("route", "**", "--body=document.title='routed'", "--content-type=text/javascript")).status).toBe(0);
  expect((await code("eval", "() => fetch('/x').then(answer => answer.text())")).stdout).toContain("document.title='routed'");
  expect((await code("route", "**/x/*.js", "--body=second")).status).toBe(0);
  expect((await code("eval", "() => fetch('/x/y/../a.js').then(answer => answer.text())")).stdout).toContain("second");
  const looked = await code("run-code", `async page => { await page.goto('${extensionPage}connect.html'); await page.waitForTimeout(500); return [page.url(), await page.title()]; }`);
  expect(looked.stdout).toContain(`${extensionPage}connect.html`);
  expect(looked.stdout).not.toContain('routed"');
  expect((await code("eval", "() => 1")).stderr).toContain("The tab shows");
  expect((await code("goto", url("/a"))).status).toBe(0);
  expect((await code("unroute", "**")).stdout).toContain("Removed 1 route");
  await mine("close");
  await code("close");
}, 240_000);

test.skipIf(!enabled).each(["a guest's share", "a listener's own link"])("%s works on websites only, from the first command on", async who => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const url = site(), files = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("a,b\n", { headers: { "Content-Type": "text/csv", "Content-Disposition": "attachment; filename=list.csv" } }) });
  cleanups.push(() => files.stop(true));
  const browser = await startBrowser(root), shares: ShareConfig = { version: 1, shares: [] };
  const device = redeemInvite(shares, createShare(shares, { label: "guest", profiles: ["qa"], via: ["qa"] }).id, "desk");
  await mkdir(join(root, ".rechrome"), { recursive: true });
  await writeFile(join(root, ".rechrome", "shares.json"), JSON.stringify(shares));
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all" });
  explain = async () => h.daemonLog().slice(-3000);
  const file = join(root, ".rechrome", "listeners.json"), config = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(config.listeners[0], { eval: true, readSecrets: true, readHeaders: true });
  await writeFile(file, JSON.stringify(config));
  await h.restart();
  const guest = clientOf(root, browser)(who === "a guest's share" ? device : config.listeners[0]);
  const fine = async (...args: string[]) => { const answer = await guest(...args); expect({ args, ...answer }).toMatchObject({ status: 0 }); return answer; };
  const toItsStart = async () => {
    await guest("eval", "() => { setTimeout(() => history.go(1 - history.length), 50); return 1; }");
    await until("the extension's page", async () => (await guest("tab-list")).stdout.includes(`chrome-extension://${EXTENSION_ID}/`));
  };
  const refusesAll = async () => {
    for (const args of [["eval", "() => 1"], ["eval", "() => localStorage.length"], ["read-storage", "local", "auth-token", `--allow-domain=${EXTENSION_ID}`], ["snapshot"], ["screenshot"], ["console"], ["click", "body"], ["press", "a"],
      ["type", "a"], ["paste", "a"], ["reload"], ["resize", "800", "600"], ["network", "start"], ["record", "--seconds=1"]]) {
      const { status, stdout, stderr, files = [], secretOut } = await guest(...args);
      expect({ args, status, stdout, stderr, files, secretOut }).toEqual({ args, status: 1, stdout: "", stderr: expect.stringMatching(/The tab shows chrome-extension:\S+\/(connect|session)\.html\. Shares only use websites/), files: [], secretOut: undefined });
    }
  };

  // First commands: a download, a page that doesn't come, a list of tabs.
  const list = (await fine("open", `http://127.0.0.1:${files.port}/`)).files!.find(f => f.endsWith("/list.csv"))!;
  expect(await (await guest.file(list)).text()).toBe("a,b\n");
  await fine("close");
  expect(await guest("open", url("/nothing"))).toMatchObject({ status: 1, stdout: expect.stringContaining("ERR_ABORTED") });
  await fine("tab-list");
  await fine("open", url("/a"));
  expect((await fine("eval", "() => document.title")).stdout).toContain('"/a"');
  await fine("eval", "() => localStorage.setItem('k', 'v')");
  expect(await guest("read-storage", "local", "k", "--allow-domain=127.0.0.1")).toMatchObject({ status: 0, secretOut: "v" });
  await toItsStart();
  await refusesAll();
  expect(await guest("open")).toMatchObject({ status: 0, existingSession: true });
  await fine("tab-new", url("/b"));
  expect((await fine("snapshot")).stdout).toContain("/b");
  expect((await guest("tab-select", "0")).stdout).toBe("");
  // Side by side with changes of tab, a command is on a website or refused.
  const times = async (what: () => Promise<unknown>) => { for (let i = 0; i < 4; i++) await what(); };
  await Promise.all([
    times(async () => { await guest("tab-select", "1"); await guest("tab-select", "0"); }),
    times(async () => expect((await guest("read-storage", "local", "auth-token", `--allow-domain=${EXTENSION_ID}`)).secretOut).toBeUndefined()),
    times(async () => { const { status, stdout } = await guest("snapshot"); expect({ status, stdout }).toEqual(status ? { status: 1, stdout: "" } : { status: 0, stdout: expect.stringContaining("/b") }); }),
  ]);
  await fine("goto", url("/c"));
  expect((await fine("eval", "() => document.title")).stdout).toContain('"/c"');
  await fine("close");

  // The same without an address.
  await fine("open");
  expect((await fine("eval", "() => self.origin")).stdout).toContain('"null"');
  await fine("snapshot");
  await toItsStart();
  await refusesAll();
  await fine("goto", url("/d"));

  // What a website shows without an address of its own is still the website's, and so is Chrome's page for one that doesn't answer.
  await guest("eval", "() => { location.href = URL.createObjectURL(new Blob(['<title>made here</title>'], { type: 'text/html' })); }");
  await until("the page made by a website", async () => (await guest("tab-list")).stdout.includes("(blob:http"));
  expect((await fine("eval", "() => document.title")).stdout).toContain("made here");
  const nobody = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), gone = `http://127.0.0.1:${nobody.port}/`;
  nobody.stop(true);
  expect((await guest("goto", gone)).stdout).toContain("ERR_CONNECTION_REFUSED");
  await fine("snapshot");
  await fine("goto", url("/e"));
  await fine("close");
}, 240_000);

test.skipIf(!enabled).each(["a guest's share", "a listener's own link"])("%s scrolls and moves the pointer in its own tab, also by numbers below 0", async who => {
  const root = await mkdtemp("/tmp/rstb-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // `ready`: Chrome may drop what comes before a page's first frame.
  const large = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(`<!doctype html><body style="margin:0;width:5000px;height:5000px">
    <div style="position:fixed;left:50px;top:50px;width:300px;height:200px;background:silver" onmousemove="pointer = [event.clientX, event.clientY]"></div>
    <script>var pointer = null, ready = false; requestAnimationFrame(() => requestAnimationFrame(() => ready = true));</script>`, { headers: { "Content-Type": "text/html" } }) });
  cleanups.push(() => large.stop(true));
  const url = (path: string) => `http://127.0.0.1:${large.port}${path}`;
  const browser = await startBrowser(root), shares: ShareConfig = { version: 1, shares: [] };
  const device = redeemInvite(shares, createShare(shares, { label: "guest", profiles: ["qa"], via: ["qa"] }).id, "desk");
  await mkdir(join(root, ".rechrome"), { recursive: true });
  await writeFile(join(root, ".rechrome", "shares.json"), JSON.stringify(shares));
  const h = await startHost(root, browser, { RECH_CLOSE_TABS: "all" });
  explain = async () => h.daemonLog().slice(-3000);
  const guest = clientOf(root, browser)(who === "a guest's share" ? device : { key: h.key });
  const fine = async (...args: string[]) => expect({ args, ...await guest(...args) }).toMatchObject({ args, status: 0 });
  // Neither may use `eval` here, so the test itself looks into the pages.
  const state = async (page: Target) => JSON.parse((await cdp(page, "Runtime.evaluate", { expression: "JSON.stringify({ ready, x: Math.round(scrollX), y: Math.round(scrollY), pointer })" })).result.value) as { ready: boolean; x: number; y: number; pointer: number[] | null };

  const users = await browser.load(url("/users"));
  await fine("open", url("/mine"));
  const mine = (await browser.page(url("/mine")))!;
  await until("the first frame", async () => (await state(mine)).ready);
  for (const [dx, dy, x, y] of [[0, 600, 0, 600], [0, -200, 0, 400], [500, 0, 500, 400], [-300, 0, 200, 400], [-50, -100, 150, 300]] as const) {
    await fine("mousewheel", String(dx), String(dy));
    let now = await state(mine);
    await until(`mousewheel ${dx} ${dy} to scroll to ${x}, ${y}`, async () => { now = await state(mine); return now.x === x && now.y === y; })
      .catch(error => { throw new Error(`the page is at ${now.x}, ${now.y}: ${error.message}`); });
  }
  await fine("mousemove", "200", "150");
  await until("the pointer over the element", async () => (await state(mine)).pointer?.join() === "200,150");
  expect(await state(mine)).toMatchObject({ x: 150, y: 300 });
  expect(await state(users)).toMatchObject({ x: 0, y: 0, pointer: null });
  await fine("close");
  await until("the session's tab is gone", async () => !await browser.page(url("/mine")));
  expect(await browser.page(url("/users"))).toBeDefined();
}, 120_000);

test.skipIf(!enabled)("a session on another computer of yours: by name, then because rech chose it", async () => {
  const [deskRoot, lapRoot] = await Promise.all([1, 2].map(() => mkdtemp("/tmp/rtl-"))) as [string, string];
  cleanups.push(() => Promise.all([deskRoot, lapRoot].map(root => rm(root, { recursive: true, force: true }))));
  const relay = startSignalRelay({ port: 0 }), page = site(), you = "you@example.com";
  cleanups.push(() => relay.stop(true));
  // 127.0.0.1 always means the computer where it is typed, so the pages need a name.
  const address = (path: string) => page(path).replace("127.0.0.1", "pages.example");
  const browser = await startBrowser(deskRoot, undefined, { args: ["--host-resolver-rules=MAP pages.example 127.0.0.1"] });
  const env = (root: string) => ({ RECH_SIGNAL: `http://127.0.0.1:${relay.port}/`, RECH_ICE_SERVERS: "[]", RECH_CLOSE_TABS: "all", RECH_TEST_LOAD: join(root, "load.json") });
  const load = (root: string, cpu: number) => writeFile(join(root, "load.json"), JSON.stringify({ cores: 8, cpu, memory: 8, pressure: false }));
  await load(deskRoot, 0);
  await load(lapRoot, 1);
  const desk = await startHost(deskRoot, browser, env(deskRoot), "*", deskRoot, you);
  // This one has no Chrome: whatever opened here would fail.
  const lap = await startHost(lapRoot, { command: undefined, token: "lap-token" }, env(lapRoot), "*", lapRoot, you);
  explain = async () => `desk:\n${desk.daemonLog()}\nlap:\n${lap.daemonLog()}`;
  // As after setup: the address is in the file, not exported.
  const { RECHROME_URL, ...rest } = lap.env, app = join(lapRoot, "app");
  await writeFile(join(lapRoot, ".rechrome", ".env.local"), `RECHROME_URL=${RECHROME_URL}\n`);
  await mkdir(app);
  const rech = async (args: string[], stdin = "") => {
    const proc = Bun.spawn([process.execPath, join(lapRoot, "rechrome.ts"), ...args], { cwd: app, env: rest, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(`rech ${args.join(" ")} failed (${code}):\n${stdout}\n${stderr}\n${await explain()}`);
    return { stdout, stderr };
  };

  const link = (await desk.rech("computer", "invite")).match(/http:\S+#rech1_invite_\w+/)![0];
  await Bun.sleep(1_500); // the daemon opens the room
  expect((await rech(["computer", "add", "-", "--name", "desk", "--yes"], link)).stdout).toContain('Added "desk"');
  await Bun.sleep(1_500);

  const before = await browser.pages();
  expect((await rech(["--on", "desk", "open", address("/one")])).stderr).toContain("[rech] this session is on desk");
  expect(await browser.pages()).toContain(address("/one"));
  const seen = await rech(["snapshot"]);
  expect(seen.stderr).toContain("[rech] on desk");
  expect(seen.stdout).toContain("button");
  await rech(["screenshot", "--filename=shot.png"]);
  const shot = readFileSync(join(app, ".rechrome", "output", "shot.png"));
  expect(shot.subarray(1, 4).toString()).toBe("PNG");
  expect(shot.length).toBeGreaterThan(1_000);
  await rech(["close"]);
  await until("the tab is gone", async () => (await browser.pages()).join() === before.join());

  await rech(["computer", "on"]);
  await until("desk can be chosen", async () => JSON.parse((await rech(["computer", "--json"])).stdout).computers[0].ready?.length === 1);
  expect((await rech(["open", address("/two")])).stderr).toContain("[rech] this session runs on desk: about");
  expect(await browser.pages()).toContain(address("/two"));
  expect((await rech(["eval", "() => location.pathname"])).stdout).toContain("/two");
  await rech(["close"]);
  await until("the second tab is gone", async () => (await browser.pages()).join() === before.join());
}, 240_000);
