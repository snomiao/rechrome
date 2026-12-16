// #183 in a real browser: the real extension, relay, vendored CLI and daemon, in a throwaway
// headless Chromium (its own profile and a copy of the extension; never the user's Chrome, never
// a window on screen). The relay "launches Chrome" through a stand-in executable that opens the
// connect page in that headless browser, and the test counts the browser's tabs over CDP.
//
// Opt in:  RECH_TEST_TAB_LEAK=1 bun test ./session-tabs.browser.test.ts
// Needs:   vendor/ (bun install) and Playwright's Chromium (bunx playwright install chromium).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, rmSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { spawn } from "child_process";
import { randomBytes } from "crypto";
import { join } from "path";
import { provisionExtensionToken } from "./rechrome.ts";

const REPO = import.meta.dir;
const CLI = join(REPO, "vendor/playwright-cli/playwright-cli.js");
const PW = join(REPO, "vendor/playwright-cli/node_modules/playwright-core");
const EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm"; // fixed by extension/manifest.json "key"
const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const enabled = process.env.RECH_TEST_TAB_LEAK === "1" && existsSync(CLI) && existsSync(PW);
const cleanups: Array<() => unknown> = [];
afterAll(async () => { for (const c of cleanups.reverse()) { try { await c(); } catch {} } });

type Target = { id: string; type: string; url: string };

async function startBrowser(root: string) {
  const { chromium } = await import(PW);
  const bin: string = chromium.executablePath();
  if (!existsSync(bin)) throw new Error(`no Chromium at ${bin}: bunx playwright install chromium`);
  const dist = join(root, "extension");
  cpSync(join(REPO, "extension"), dist, { recursive: true }); // a disposable copy
  const userDataDir = join(root, "ud");
  const token = randomBytes(32).toString("base64url");
  await provisionExtensionToken({ userDataDir, profileDir: "qa", dist, token });
  rmSync(join(userDataDir, "DevToolsActivePort"), { force: true }); // the provisioning browser's
  const proc = spawn(bin, [
    `--user-data-dir=${userDataDir}`, "--profile-directory=qa",
    `--load-extension=${dist}`, `--disable-extensions-except=${dist}`, "--disable-features=DisableLoadExtensionCommandLineSwitch",
    "--headless=new", "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
    "--password-store=basic", "--use-mock-keychain", ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    "about:blank#unrelated",
  ], { detached: true, stdio: "ignore" });
  // Its own process group: the cleanup can only ever reach this browser.
  cleanups.push(() => { try { process.kill(-proc.pid!, "SIGKILL"); } catch {} });
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = Number(readFileSync(join(userDataDir, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch {}
    if (!port) await Bun.sleep(100);
  }
  if (!port) throw new Error("headless Chromium did not start");
  const targets = async (): Promise<Target[]> => (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Promise<Target[]>;
  for (let i = 0; i < 100; i++) {
    if ((await targets()).some(t => t.url.startsWith(`chrome-extension://${EXTENSION_ID}/`))) break;
    await Bun.sleep(100);
  }
  const pages = async () => (await targets()).filter(t => t.type === "page").map(t => t.url).sort();
  const open = async (url: string) => (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json() as Promise<Target>;
  return { userDataDir, token, port, pages, open };
}

async function startHost(root: string, browser: Awaited<ReturnType<typeof startBrowser>>, env: Record<string, string>) {
  // The relay launches "Chrome" with the connect page as its last argument: open it in the headless browser.
  await writeFile(join(root, "fake-chrome.ts"), `
    import { appendFileSync, readFileSync } from "fs";
    import { join } from "path";
    const args = process.argv.slice(2);
    const userDataDir = args.find(a => a.startsWith("--user-data-dir="))!.slice(16);
    const port = readFileSync(join(userDataDir, "DevToolsActivePort"), "utf8").split("\\n")[0];
    appendFileSync(${JSON.stringify(join(root, "launches.log"))}, String(Date.now()) + "\\n");
    await fetch("http://127.0.0.1:" + port + "/json/new?" + encodeURIComponent(args.at(-1)!), { method: "PUT" });
  `);
  await writeFile(join(root, "fake-chrome"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(root, "fake-chrome.ts"))} "$@"\n`);
  chmodSync(join(root, "fake-chrome"), 0o755);
  await writeFile(join(root, "cli.sh"), `#!/bin/sh\nPLAYWRIGHT_MCP_EXECUTABLE_PATH=${JSON.stringify(join(root, "fake-chrome"))} exec node ${JSON.stringify(CLI)} "$@"\n`);
  for (const dir of [".rechrome", "secret-rules", "s"]) await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  for (const name of MODULES) await copyFile(join(REPO, name), join(root, name));
  await symlink(join(REPO, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "qa", extensionId: EXTENSION_ID, token: browser.token, userDataDir: browser.userDataDir } }));
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reserve.port!;
  reserve.stop(true);
  const listener = { name: "qa", host: "127.0.0.1", port, key: "k".repeat(24), profiles: ["qa"] };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));
  const hostEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))),
    HOME: root, USERPROFILE: root, PLAYWRIGHT_SOCKETS_DIR: join(root, "s"),
    PLAYWRIGHT_CLI: `/bin/sh ${join(root, "cli.sh")}`,
    RECHROME_URL: `http://${listener.key}@127.0.0.1:${port}/?profile=qa`,
    PWMCP_TEST_CONNECTION_TIMEOUT: "20000",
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
    const profile = args[0] === "session" ? [] : ["--profile", "qa"];
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...profile, ...args], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(`rech ${args.join(" ")} failed (${code}):\n${stdout}\n${stderr}`);
    return stdout;
  };
  const daemonLog = () => readdirSync(join(root, ".rechrome", "logs")).map(f => readFileSync(join(root, ".rechrome", "logs", f), "utf8")).join("");
  return { rech, daemonLog };
}

let explain: () => Promise<string> = async () => "";
async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200)) if (await ok()) return;
  throw new Error(`timed out waiting for: ${what}\n${await explain()}`);
}

const site = () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => new Response(`<title>${new URL(req.url).pathname}</title><h1>${new URL(req.url).pathname}</h1>`, { headers: { "Content-Type": "text/html" } }) });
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

  // The reaper: an idle bare --isolate session goes with its tab. Its tab is on screen (headless
  // windows are always visible), so the reap waits; once the user switches to another tab in
  // that window, it goes.
  await h.rech("--isolate", "open", url("/iso"));
  await until("the isolated session's tab", async () => (await browser.pages()).includes(url("/iso")));
  await until("the reap is put off while its tab is on screen", () => h.daemonLog().includes("for now (closed 0 tabs, left 1 tab the user is looking at)"));
  expect(await browser.pages()).toContain(url("/iso"));
  // `session prune` closes it regardless: the user asked.
  const pruned = await h.rech("session", "prune", "--idle", "0");
  expect(pruned).toContain("Closed 2 sessions and their tabs.");       // the isolated one and session two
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
