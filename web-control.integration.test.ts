// End to end: the share page (public/share/) in a real headless Chromium, against a real daemon
// and the real CLI. The page redeems an invite over WebRTC (loopback ICE), drives the shared
// profile through /run as its own device, comes back after a reload, waits for approval when the
// share asks for it, and loses access when the share is revoked. playwright-cli is a stand-in that
// prints what the real one prints; the page's own CSP (public/_headers) is served as in production.
import { afterAll, expect, test } from "bun:test";
import { existsSync, readdirSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { startSignalRelay } from "./signal-relay.ts";

const PW = join(import.meta.dir, "vendor/playwright-cli/node_modules/playwright-core");
const browsersDir = process.env.PLAYWRIGHT_BROWSERS_PATH || (process.platform === "darwin" ? join(homedir(), "Library/Caches/ms-playwright") : join(homedir(), ".cache/ms-playwright"));
const hasBrowser = existsSync(PW) && existsSync(browsersDir) && readdirSync(browsersDir).some(d => d.startsWith("chromium"));

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const cleanups: Array<() => unknown> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

/** The CSP and other headers public/_headers gives /share/*, as Cloudflare Pages serves them. */
async function shareHeaders(): Promise<Record<string, string>> {
  const lines = (await readFile(join(import.meta.dir, "public/_headers"), "utf8")).split("\n");
  const out: Record<string, string> = {};
  let inBlock = false;
  for (const line of lines) {
    if (/^\S/.test(line) && !line.startsWith("#")) inBlock = line.trim() === "/share/*";
    else if (inBlock && /^\s+\S+:/.test(line)) { const i = line.indexOf(":"); out[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  }
  return out;
}

// A stand-in for playwright-cli: one tab list per session, the real CLI's output shapes, a real PNG.
const FAKE_CLI = String.raw`
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
const session = (argv.find(a => a.startsWith('-s=')) || '-s=default').slice(3);
const [cmd, ...params] = argv.filter(a => !a.startsWith('-'));
const sockDir = path.join(process.env.PLAYWRIGHT_SOCKETS_DIR, 'cli');
const sock = path.join(sockDir, session + '.sock');
// The daemon passes the CLI only its own variables: everything else is found next to the sockets dir.
const root = path.dirname(process.env.PLAYWRIGHT_SOCKETS_DIR);
const stateFile = path.join(root, 'state', session + '.json');
fs.appendFileSync(path.join(root, 'cli.log'), JSON.stringify({ cmd, params, profile: process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY, session }) + '\n');
let st = null; try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
const save = () => fs.writeFileSync(stateFile, JSON.stringify(st));
const out = s => process.stdout.write(s + '\n');
const cur = () => st.tabs[st.current];
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.random().toString(36).slice(2, 6);
const yaml = () => ['- generic [active] [ref=e1]:', '  - heading "' + cur().title + '" [level=1] [ref=e2]', '  - textbox "Search" [ref=e3]', '  - button "Go" [ref=e4]', '  - checkbox "Agree" [ref=e5]'].join('\n');
const page = () => '### Page\n- Page URL: ' + cur().url + '\n- Page Title: ' + cur().title;
const tabs = h => h + '\n' + st.tabs.map((t, i) => '- ' + i + ': ' + (i === st.current ? '(current) ' : '') + '[' + t.title + '](' + t.url + ')').join('\n');
const snapFile = () => { fs.mkdirSync('.playwright-cli', { recursive: true }); const f = '.playwright-cli/page-' + stamp() + '.yml'; fs.writeFileSync(f, yaml()); return '### Snapshot\n- [Snapshot](' + f + ')'; };
const code = c => '### Ran Playwright code\n' + '\x60\x60\x60js\n' + c + '\n\x60\x60\x60';
const titleOf = url => url === 'about:blank' ? '' : 'Fake ' + new URL(url).host;
if (cmd !== 'open' && !st) { process.stderr.write("Browser '" + session + "' is not open.\n"); process.exit(1); }
const refOk = r => /^e[1-5]$/.test(r || '');
switch (cmd) {
  case 'open': case 'goto': {
    const url = params[0] || 'about:blank';
    if (!st) {
      st = { tabs: [{ url, title: titleOf(url) }], current: 0 };
      // The session's browser socket, which the daemon asks for password values before it passes a snapshot on.
      const helper = Bun.spawn([process.execPath, path.join(root, 'fake-helper.ts'), sock], { stdio: ['ignore', 'ignore', 'ignore'] });
      helper.unref();
      fs.appendFileSync(path.join(root, 'pids'), helper.pid + '\n');
      for (let i = 0; i < 100 && !fs.existsSync(sock); i++) Bun.sleepSync(20);
      out('### Browser ' + session + ' opened with pid ' + process.pid + '.');
    } else st.tabs[st.current] = { url, title: titleOf(url) };
    save(); out(code("await page.goto('" + url + "');") + '\n' + page() + '\n' + snapFile()); break;
  }
  case 'snapshot': out(page() + '\n### Snapshot\n\x60\x60\x60yaml\n' + yaml() + '\n\x60\x60\x60'); break;
  case 'screenshot': {
    fs.mkdirSync('.playwright-cli', { recursive: true });
    const f = '.playwright-cli/page-' + stamp() + '.png';
    fs.writeFileSync(f, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    out('### Result\n- [Screenshot of viewport](' + f + ')\n' + code('await page.screenshot();')); break;
  }
  case 'click': case 'dblclick': case 'hover': case 'check': case 'uncheck':
    if (!refOk(params[0])) { out('### Error\nError: Ref ' + params[0] + ' not found in the current page snapshot. Try capturing new snapshot.'); break; }
    if (cmd === 'click' && params[0] === 'e4') { cur().title = 'Clicked'; save(); }
    out(code('await page.' + cmd + '();') + '\n' + page() + '\n' + snapFile()); break;
  case 'fill': out(code("await page.fill('" + params[1] + "');")); break;
  case 'type': case 'press': out(code('await page.keyboard.' + cmd + "('" + params[0] + "');")); break;
  case 'go-back': case 'go-forward': case 'reload': out(code('await page.' + cmd + '();') + '\n' + page() + '\n' + snapFile()); break;
  case 'tab-list': out(tabs('### Result')); break;
  case 'tab-new': st.tabs.push({ url: params[0] || 'about:blank', title: titleOf(params[0] || 'about:blank') }); st.current = st.tabs.length - 1; save(); out(tabs('### Result') + '\n' + page() + '\n' + snapFile()); break;
  case 'tab-select': st.current = Number(params[0]); save(); out(tabs('### Result') + '\n' + page() + '\n' + snapFile()); break;
  case 'tab-close': st.tabs.splice(Number(params[0] ?? st.current), 1); st.current = Math.max(0, Math.min(st.current, st.tabs.length - 1)); save(); out(tabs('### Result')); break;
  case 'dialog-accept': case 'dialog-dismiss': out('### Error\nError: The tool "browser_handle_dialog" can only be used when there is related modal state present.'); break;
  case 'console': out('### Result\nTotal messages: 0 (Errors: 0, Warnings: 0)'); break;
  case 'close': fs.rmSync(stateFile, { force: true }); fs.rmSync(sock, { force: true }); out("Browser '" + session + "' closed"); break;
  default: out('### Error\nError: unknown command ' + cmd);
}
`;
// Answers the daemon the way a live session's cliDaemon does: no password fields (its scan), and a website in the tab (computer-share.ts).
const FAKE_HELPER = `
const path = process.argv[2];
try { require("fs").unlinkSync(path); } catch {}
const text = JSON.stringify({ result: JSON.stringify({ values: [], failedFrames: 0, address: "https://example.com", visits: 0 }) });
Bun.listen({ unix: path, socket: { data(s) { s.write(JSON.stringify({ id: 1, result: { isError: false, text } }) + "\\n"); } } });
setTimeout(() => process.exit(0), 240_000);
`;

test.skipIf(!hasBrowser)("the share page redeems an invite over WebRTC and drives the profile as its own device", async () => {
  const headers = await shareHeaders();
  expect(headers["Content-Security-Policy"]).toContain("script-src 'self'");
  const pub = join(import.meta.dir, "public");
  const relay = startSignalRelay({
    port: 0,
    fallback: req => {
      const path = new URL(req.url).pathname;
      const file = path === "/share/" ? "share/index.html" : path.startsWith("/share/") ? path.slice(1) : null;
      if (!file || file.includes("..")) return new Response("not found", { status: 404 });
      const type = file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".css") ? "text/css" : "text/javascript";
      return new Response(Bun.file(join(pub, file)), { headers: { "content-type": type, ...headers } });
    },
  });
  cleanups.push(() => relay.stop(true));
  const signal = `http://127.0.0.1:${relay.port}/`;

  // Short paths: the fake session sockets must fit macOS's 104-byte limit.
  const root = await mkdtemp(join(tmpdir(), "rwc-"));
  const reserve = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
  const mgmtPort = reserve();
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  await mkdir(join(root, "s", "cli"), { recursive: true });
  await mkdir(join(root, "state"));
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "fake-cli.js"), FAKE_CLI);
  await writeFile(join(root, "fake-helper.ts"), FAKE_HELPER);
  const pids = join(root, "pids"), cliLog = join(root, "cli.log");
  await writeFile(pids, ""); await writeFile(cliLog, "");
  cleanups.push(async () => { for (const p of (await readFile(pids, "utf8")).split("\n").filter(Boolean)) { try { process.kill(Number(p)); } catch {} } });
  const entry = { profileDir: "QA", extensionId: "a".repeat(32), token: "token-QA" };
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ qa: entry }));
  const mgmt = { name: "local", host: "127.0.0.1", port: mgmtPort, key: "m".repeat(24), profiles: "*" };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [mgmt] }));

  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_MCP_") && k !== "RECHROME_URL"));
  const hostEnv = {
    ...baseEnv, HOME: root, USERPROFILE: root, RECH_ICE_SERVERS: "[]", PLAYWRIGHT_SOCKETS_DIR: join(root, "s"),
    RECHROME_URL: `http://127.0.0.1:${mgmtPort}/#key=${mgmt.key}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.js")}`,
  };
  const serve = () => Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  let daemon = serve();
  cleanups.push(() => daemon.kill());
  const rech = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...args], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  for (let i = 0; i < 80; i++) { if (await fetch(`http://127.0.0.1:${mgmtPort}/ping`, { headers: { Authorization: `Bearer ${mgmt.key}` } }).then(r => r.ok).catch(() => false)) break; await Bun.sleep(100); }
  const linkOf = (out: string) => out.match(/http:\/\/127\.0\.0\.1:\d+\/share\/#rech1_invite_[1-9A-HJ-NP-Za-km-z]{28}/)?.[0]!;
  const made = await rech(["share", "new", "qa", "--name", "agent", "--signal", signal]);
  expect(made.code).toBe(0);
  const link = linkOf(made.stdout);
  expect(link).toBeTruthy();
  await Bun.sleep(1500); // the daemon opens the share's room

  const { chromium } = await import(PW);
  const browser = await chromium.launch({ headless: true });
  cleanups.push(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const cspErrors: string[] = [];
  page.on("console", (m: any) => { if (/Content Security Policy|Refused to/i.test(m.text())) cspErrors.push(m.text()); });
  const text = (sel: string) => page.locator(sel).innerText();
  const waitText = (sel: string, re: RegExp, timeout = 30_000) => page.waitForFunction(([s, src]: [string, string]) => new RegExp(src).test(document.querySelector(s)?.textContent ?? ""), [sel, re.source], { timeout });

  // --- the link explains itself, then Connect redeems it ------------------------------------
  await page.goto(link);
  await page.locator("#connect").waitFor({ state: "visible", timeout: 30_000 });
  expect(await text("#about")).toContain('This link controls the Chrome profile qa on the computer');
  expect(await text("#about")).toContain('shared as "agent"');
  expect(await text("#host-status")).toContain("Invite: open, 0 of 1 device joined");
  expect(await page.inputValue("#device-name")).toMatch(/^web: /);
  expect(await text("#howto-text")).toContain('Press "Connect"');
  await page.fill("#device-name", "web: test agent");
  await page.click("#connect");
  await waitText("#conn", /^Connected \(end-to-end/);
  expect(await page.evaluate(() => location.hash)).toBe("");               // the invite left the address bar
  expect(await page.evaluate(() => sessionStorage.getItem("rech-share-devices"))).toContain("rech1_device_");
  expect(await page.evaluate(() => localStorage.getItem("rech-share-devices"))).toBeNull();
  expect(await text("#f-share")).toBe("agent");
  expect(await text("#f-device")).toContain("web: test agent");
  const shares = JSON.parse(await readFile(join(root, ".rechrome", "shares.json"), "utf8"));
  const device = shares.shares.find((s: any) => s.label === "agent").devices[0];
  expect(device.name).toBe("web: test agent");                            // what the host lists (and audits) it as

  // --- drive it: open, elements, click, screenshot --------------------------------------------
  await page.fill("#address", "example.com");
  await page.click("#open");
  await waitText("#busy", /^Ready\. Last: open https:\/\/example\.com/);
  expect(await text("#page-url")).toBe("https://example.com");
  expect(await text("#page-title")).toBe("Fake example.com");
  expect(await text("#result")).toContain("$ open https://example.com\nOK");
  await page.locator("#shot").waitFor({ state: "visible" });
  expect(await page.$eval("#shot", (img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1);
  expect(await text("#elements")).toContain("Go");
  await page.getByRole("button", { name: 'Click e4 (button "Go")' }).click();
  await waitText("#busy", /^Ready\. Last: click e4/);
  expect(await text("#page-title")).toBe("Clicked");
  await page.fill("#text", "hello world");
  await page.getByRole("button", { name: /^Fill e3 / }).click();
  await waitText("#busy", /^Ready\. Last: fill e3 hello world/);
  await page.fill("#command", 'fill e3 "two words"');
  await page.click("#run");
  await waitText("#busy", /^Ready\. Last: fill e3 two words/);
  await page.fill("#command", "click e99");
  await page.click("#run");
  await waitText("#busy", /^Ready\. Last: click e99/);
  expect(await text("#result")).toContain("Error: Ref e99 not found");
  await page.fill("#command", "eval 1+1");                                  // not a page command: never sent
  await page.click("#run");
  expect(await text("#result")).toContain('"eval" isn\'t available here');
  await page.click("#tab-new");
  await waitText("#busy", /^Ready\. Last: tab-new/);
  expect(await text("#tabs")).toContain("1: (current) Fake example.com");
  await page.getByRole("button", { name: "Close tab 1" }).click();
  await waitText("#busy", /^Ready\. Last: tab-close 1/);
  await page.getByRole("button", { name: "Press Enter" }).click();
  await waitText("#busy", /^Ready\. Last: press Enter/);
  await page.click("#dialog-accept");
  await waitText("#busy", /^Ready\. Last: dialog-accept/);
  expect(await text("#result")).toContain("Error: The tool");
  expect(await text("#snapshot-text")).toContain('button "Go" [ref=e4]');

  // Everything ran as this device, on the shared profile, in the device's own session.
  const ran = (await readFile(cliLog, "utf8")).trim().split("\n").map(l => JSON.parse(l));
  // (The daemon's own liveness probe before an open is a tab-list with no profile.)
  const mine = ran.filter(r => r.profile !== undefined);
  expect(ran.filter(r => r.profile === undefined).every(r => r.cmd === "tab-list")).toBe(true);
  expect(new Set(mine.map(r => r.profile))).toEqual(new Set(["QA"]));
  expect(new Set(ran.map(r => r.session)).size).toBe(1);
  expect(mine.map(r => [r.cmd, ...r.params].join(" "))).toEqual(expect.arrayContaining(["open https://example.com", "click e4", "fill e3 hello world", "fill e3 two words", "click e99", "press Enter"]));
  expect(ran.some(r => r.cmd === "eval")).toBe(false);
  const sessions = await rech(["session", "ls"]);
  expect(sessions.stdout).toContain("agent/web: test agent");

  // --- a reload carries on as the same device; the used link, elsewhere, says it's used -------
  await page.reload();
  await waitText("#conn", /^Connected \(end-to-end/);
  await waitText("#busy", /^Ready/);
  expect(await text("#f-device")).toContain("web: test agent");
  expect(JSON.parse(await readFile(join(root, ".rechrome", "shares.json"), "utf8")).shares[0].devices).toHaveLength(1);
  const other = await (await browser.newContext()).newPage();
  await other.goto(link);
  await other.waitForFunction(() => /already used/.test(document.getElementById("host-status")?.textContent ?? ""), null, { timeout: 30_000 });
  expect(await other.locator("#connect-box").isHidden()).toBe(true);
  // A new tab has its own sessionStorage: there the used link is just used.
  const tab2 = await context.newPage();
  await tab2.goto(link);
  await tab2.waitForFunction(() => /already used/.test(document.getElementById("host-status")?.textContent ?? ""), null, { timeout: 30_000 });
  await tab2.close();

  // --- Remember this browser moves the credential to localStorage; Forget removes it ---------
  await page.check("#remember");
  expect(await page.evaluate(() => localStorage.getItem("rech-share-devices"))).toContain("rech1_device_");
  expect(await page.evaluate(() => sessionStorage.getItem("rech-share-devices"))).toBeNull();
  // Remembered, the same browser opening the used link again resumes its device instead.
  const again = await context.newPage();
  await again.goto(link);
  await again.waitForFunction(() => /^Connected/.test(document.getElementById("conn")?.textContent ?? ""), null, { timeout: 30_000 });
  expect(await again.evaluate(() => location.hash)).toBe("");
  expect(await again.locator("#f-device").innerText()).toContain("web: test agent");
  await again.close();

  // --- the daemon is started anew: the page says why it waits, and comes back by itself --------
  daemon.kill();
  await daemon.exited;
  expect(daemon.signalCode).toBe("SIGTERM");
  await waitText("#busy", /^Nobody is answering this link.* Trying again…$/, 10_000); // the daemon has said goodbye
  daemon = serve();
  await waitText("#busy", /^Reconnected\. Ready\.$/, 60_000);
  expect(await text("#conn")).toMatch(/^Connected \(end-to-end/);
  await page.click("#tab-new");
  await waitText("#busy", /^Ready\. Last: tab-new/);

  // --- a share that wants approval: the page waits for it -------------------------------------
  const gated = await rech(["share", "new", "qa", "--name", "gated", "--approve", "--signal", signal]);
  const gatedLink = linkOf(gated.stdout);
  await Bun.sleep(1500);
  const gp = await (await browser.newContext()).newPage();
  await gp.goto(gatedLink);
  await gp.locator("#connect").waitFor({ state: "visible", timeout: 30_000 });
  await gp.click("#connect");
  await gp.waitForFunction(() => /Waiting for the host to approve/.test(document.getElementById("busy")?.textContent ?? ""), null, { timeout: 30_000 });
  const pendingId = JSON.parse(await readFile(join(root, ".rechrome", "shares.json"), "utf8")).shares.find((s: any) => s.label === "gated").devices[0].id;
  expect(await gp.locator("#busy").innerText()).toContain(`rech share approve gated ${pendingId}`);
  expect((await rech(["share", "approve", "gated", pendingId])).code).toBe(0);
  await gp.waitForFunction(() => /^Ready/.test(document.getElementById("busy")?.textContent ?? ""), null, { timeout: 30_000 });
  expect(await gp.locator("#f-device").innerText()).not.toContain("waiting");

  // --- revoke: the page loses its connection and says so --------------------------------------
  expect((await rech(["share", "revoke", "agent"])).code).toBe(0);
  await waitText("#conn", /^(Connection lost|Not connected)/);
  await waitText("#busy", /revoked/);
  await page.fill("#address", "https://example.org");
  await page.click("#open");
  expect(await text("#result")).toContain("not connected");
  expect((await readFile(cliLog, "utf8"))).not.toContain("example.org");

  // Forget: gone from this browser.
  await page.click("#forget");
  await page.click("#forget-yes");
  expect(await page.evaluate(() => localStorage.getItem("rech-share-devices"))).toBeNull();
  expect(cspErrors).toEqual([]);
}, 240_000);
