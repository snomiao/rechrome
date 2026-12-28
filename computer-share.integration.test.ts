// `rech computer invite` (computer-share.ts) with a real daemon and CLI in temporary HOMEs, over WebRTC. What needs a
// page is in session-tabs.browser.test.ts.
import { afterAll, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openAdmin, parseAdminBase, parseAdminLink, redeemAdmin } from "./admin-client.ts";
import { startSignalRelay } from "./signal-relay.ts";

const relay = startSignalRelay({ port: 0 });
const signal = `http://127.0.0.1:${relay.port}/`;
const cleanups: Array<() => unknown> = [() => relay.stop(true)];
afterAll(async () => { for (const c of cleanups.reverse()) { try { await c(); } catch {} } });

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const reserve = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
const LINK = /http:\/\/127\.0\.0\.1:\d+\/share\/#rech1_invite_[1-9A-HJ-NP-Za-km-z]{28}/;

test("rech computer invite: everything in its profiles, for one computer, and an admin key can only end it", async () => {
  const root = await mkdtemp(join(tmpdir(), "rech-computer-"));
  const desk = await mkdtemp(join(tmpdir(), "rech-computer-desk-")), lap = await mkdtemp(join(tmpdir(), "rech-computer-lap-"));
  cleanups.push(async () => { for (const dir of [root, desk, lap]) await rm(dir, { recursive: true, force: true }); });
  const [mgmtPort, adminPort, tailPort] = [reserve(), reserve(), reserve()];
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "rechrome", version: "1.60.0", type: "module" }));
  // Says what it was started with, and writes the file it is told to.
  await writeFile(join(root, "fake-cli.ts"), `
    const args = process.argv.slice(2).filter(a => !a.startsWith("-s="));
    const file = args.find(a => a.startsWith("--filename="))?.slice(11);
    if (file) { require("fs").writeFileSync(file, "of " + process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY); console.log("[Result](" + file + ")"); }
    console.log("ran " + JSON.stringify(args) + " in " + process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY);`);
  const entry = (profileDir: string) => ({ profileDir, extensionId: "a".repeat(32), token: `token-${profileDir}` });
  const registry = join(root, ".rechrome", "profiles.yaml"); // JSON is YAML
  await writeFile(registry, JSON.stringify({ "you@example.com": entry("One") }));
  const mgmt = { name: "local", host: "127.0.0.1", port: mgmtPort, key: "m".repeat(24), profiles: "*" };
  // Stands in for the tailnet. It opens a folder to guests.
  const tail = { name: "tailscale", host: "127.0.0.1", port: tailPort, key: "t".repeat(24), profiles: ["you@example.com"], uploads: { hostDirs: [root] } };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [mgmt, tail] }));
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH")));
  const common = { ...baseEnv, RECH_ICE_SERVERS: "[]", RECH_TRAY: "0", RECH_NO_CLIENT_DAEMON: "1" };
  const hostEnv = { ...common, HOME: root, USERPROFILE: root, RECH_SIGNAL: signal, PLAYWRIGHT_SOCKETS_DIR: join(root, "s"), RECHROME_URL: `http://127.0.0.1:${mgmtPort}/#key=${mgmt.key}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}` };
  const daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(async () => { daemon.kill(); await daemon.exited; });
  cleanups.push(async () => { // the bridges of the two other computers are processes of their own
    for (const home of [desk, lap]) for (const f of await readdir(join(home, ".rechrome", "bridges")).catch(() => [] as string[]))
      if (f.endsWith(".json")) { try { process.kill(JSON.parse(await readFile(join(home, ".rechrome", "bridges", f), "utf8")).pid); } catch {} }
  });
  const rech = async (home: string, args: string[], stdin?: string) => {
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...args], { cwd: home, env: home === root ? hostEnv : { ...common, HOME: home, USERPROFILE: home }, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr, all: stdout + stderr };
  };
  for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${mgmtPort}/ping`, { headers: { authorization: `Bearer ${mgmt.key}` } }).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);
  const shares = async () => JSON.parse(await readFile(join(root, ".rechrome", "shares.json"), "utf8")).shares as any[];

  // --- the invite: with one profile there is nothing to ask ----------------------------------
  const made = await rech(root, ["computer", "invite"]);
  expect(made.code).toBe(0);
  const link = made.stdout.match(LINK)?.[0]!;
  expect(made.stdout.slice(made.stdout.indexOf("Whoever"))).toBe(`Whoever has this link can do everything in this computer's Chrome profile you@example.com,
also on the websites where it is signed in. It works for one computer, within 1 hour.
End the access with: rech share revoke computer

  ${link}

On the other computer: rech computer add -     then paste the link
rech --on <name> open <url> there then opens in this Chrome profile. After rech computer on there, programs' new sessions can too.
Everything else opens in that computer's own Chrome.
If that computer has no rechrome daemon of its own: rech connect     then paste the link
All rech commands there then work in this Chrome profile.
`);
  const first = (await shares())[0];
  expect(first).toMatchObject({ label: "computer", computer: true, profiles: ["you@example.com"], maxDevices: 1, inviteTtlMs: 3_600_000 });
  expect(first.expiresAt).toBeUndefined();
  expect(first.runCode).toBeUndefined();

  // With several, it asks for one, and nothing is made.
  await writeFile(registry, JSON.stringify({ "you@example.com": entry("One"), "work@example.com": entry("Two") }));
  const which = await rech(root, ["computer", "invite"]);
  expect(which.code).toBe(1);
  expect(which.stderr).toContain("--profile <name>");
  expect(which.stderr).toContain("work@example.com");
  for (const wrong of [["computer", "add"], ["computer", "add", link], ["computer", "rm"], ["computer", "invite", "--yes"], ["computer", "invite", "--name", "Bad Name!", "--profile", "work@example.com"], ["computer", "invite", "--profile", "nobody@example.com"]])
    expect((await rech(root, wrong)).code).toBe(1);
  expect(await shares()).toHaveLength(1);

  // A second computer, with other rights. The first one's stay.
  const second = await rech(root, ["computer", "invite", "--name", "lap", "--profile", "work@example.com", "--run-code"]);
  expect(second.stdout).toContain("can also run any program on this one");
  expect(second.stdout).toContain("rech share revoke computer-lap");
  expect((await shares()).map(s => [s.label, s.profiles, !!s.runCode])).toEqual([["computer", ["you@example.com"], false], ["computer-lap", ["work@example.com"], true]]);
  expect((await rech(root, ["computer", "invite", "--name", "lap", "--profile", "work@example.com"])).stderr).toContain('"computer-lap" already');
  await Bun.sleep(1_500); // the daemon opens their rooms

  // --- the other computers, as the text says: the link is pasted, not typed as an argument -----
  for (const [home, l] of [[desk, link], [lap, second.stdout.match(LINK)![0]]] as const) {
    const connected = await rech(home, ["connect", "--project", "-"], `${l}\n`);
    expect(connected.all).toContain("Connected to share");
    expect(connected.code).toBe(0);
  }
  expect((await rech(lap, ["connect", "--project", "-"], link)).all).toContain("already used by a computer");
  expect((await rech(root, ["share", "rotate", "computer"])).stderr).toContain("rech computer invite");
  expect((await shares())[0].maxDevices).toBe(1);

  const listed = (await rech(root, ["share", "ls"])).stdout;
  expect(listed).toMatch(/computer +you@example\.com .* for a computer +active/);
  expect(listed).toMatch(/computer-lap +work@example\.com .* for a computer, with run-code +active/);

  // --- what they can do ----------------------------------------------------------------------
  for (const args of [["eval", "() => 1"], ["cookie-list", "--domain=a.test"], ["localstorage-get", "k"], ["drag", "e1", "e2"], ["--raw", "requests"]])
    expect((await rech(desk, args)).all).toContain("in One");
  expect((await rech(desk, ["pdf", "--filename=page.pdf"])).code).toBe(0);
  expect(await readFile(join(desk, ".rechrome", "output", "page.pdf"), "utf8")).toBe("of One");
  expect((await rech(lap, ["run-code", "async page => 1"])).stdout).toContain('ran ["run-code","async page => 1"] in Two');
  // Each has its own profile only.
  expect((await rech(desk, ["--profile", "work@example.com", "tab-list"])).code).not.toBe(0);
  expect((await rech(lap, ["--profile", "you@example.com", "tab-list"])).code).not.toBe(0);
  for (const [args, why] of [
    [["run-code", "async page => 1"], "--run-code"], [["state-save", "x.json"], "files of that computer"], [["close-all"], "reaches past"], [["show"], "only makes sense"],
    [["pdf", "--filename=../../x.pdf"], "plain name"], [["eval", "1", "--filename=.playwright/cli.config.json"], "plain name"], [["snapshot", "--filename=/etc/x.yml"], "plain name"],
    [["goto", "chrome-extension://abc/status.html"], "Only addresses"], [["goto", "file:///etc/passwd"], "Only addresses"],
    [["open", "--config=x.json"], "doesn't have these options"], [["brand-new"], "isn't possible"],
  ] as const) {
    const refused = await rech(desk, [...args]);
    expect(refused.code).not.toBe(0);
    expect(refused.all).toContain(why);
    expect(refused.all).not.toContain("ran [");
  }
  for (const address of ["chrome-extension://abc/status.html", "chrome://settings", "file:///etc/passwd", "view-source:https://a.test"])
    expect((await rech(lap, ["goto", address])).all).toContain("Only addresses");
  expect(existsSync(join(root, ".playwright"))).toBe(false);

  await writeFile(join(root, "a.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  const hostFile = await rech(desk, ["upload", "--host", join(root, "a.png")]);
  expect(hostFile.code).not.toBe(0);
  expect(hostFile.all).toContain("Without --host");

  // --- the hosted page's key: it can end the access, and nothing else --------------------------
  const { base, token } = parseAdminLink((await rech(root, ["admin", "link", "--port", String(adminPort)])).stdout.match(/https:\/\/rechrome\.pages\.dev\/admin\/#\S+/)![0])!;
  for (let i = 0; i < 50 && !(await fetch(`http://127.0.0.1:${adminPort}/api/state`).then(() => true).catch(() => false)); i++) await Bun.sleep(100);
  const at = parseAdminBase(base!)!, admin = openAdmin(at, (await redeemAdmin(at, token!, "Test browser")).token);
  const state = (await admin.request("GET", "state")).data as any;
  expect(state.shares.find((s: any) => s.label === "computer")).toMatchObject({ computer: true, runCode: false, exposure: { level: 5, label: "Everything this Chrome profile can do" } });
  expect(state.shares.find((s: any) => s.label === "computer-lap")).toMatchObject({ runCode: true, exposure: { level: 7, label: "Everything this Chrome profile can do, and everything on this computer" } });
  expect(JSON.stringify(state)).not.toContain("rech1_");
  const before = JSON.stringify(await shares(), (k, v) => k === "lastSeen" ? undefined : v);
  const { id, devices: [device] } = (await shares())[0];
  for (const [method, path, body] of [["GET", "links"], ["POST", "rotate", {}], ["POST", "renew", { expires: "never" }], ["PATCH", "", { profiles: ["work@example.com"] }], ["POST", `devices/${device.id}/approve`, {}]] as const) {
    const answer = await admin.request(method, `shares/${id}${path && `/${path}`}`, body);
    expect([path, answer.status]).toEqual([path, 403]);
    expect(JSON.stringify(answer.data)).not.toContain("rech1_");
  }
  for (const right of [{ computer: true }, { runCode: true }, { "run-code": true }]) {
    const local = (method: string, path: string, body: object) => fetch(`http://127.0.0.1:${mgmtPort}/api/${path}`, { method, headers: { authorization: `Bearer ${mgmt.key}`, "content-type": "application/json" }, body: JSON.stringify(body) }).then(r => r.status);
    expect((await admin.request("POST", "shares", { profiles: ["you@example.com"], via: ["webrtc-default"], ...right })).status).toBe(400);
    expect((await admin.request("PATCH", `shares/${id}`, right)).status).toBe(400);
    expect(await local("POST", "shares", { profiles: ["you@example.com"], via: ["webrtc-default"], ...right })).toBe(400);
    expect(await local("PATCH", `shares/${id}`, right)).toBe(400);
  }
  expect(JSON.stringify(await shares(), (k, v) => k === "lastSeen" ? undefined : v)).toBe(before);

  expect((await admin.request("POST", `shares/${id}/revoke`, {})).status).toBe(200);
  await Bun.sleep(1_200);
  const ended = await rech(desk, ["eval", "() => 1"]);
  expect(ended.code).not.toBe(0);
  expect(ended.all).not.toContain("ran [");
  expect((await rech(lap, ["eval", "() => 1"])).stdout).toContain("in Two"); // the other computer's stays
  const other = (await shares())[1];
  expect((await admin.request("DELETE", `shares/${other.id}/devices/${other.devices[0].id}`)).status).toBe(200);
  expect((await admin.request("DELETE", `shares/${id}`)).status).toBe(200);
  await Bun.sleep(1_200);
  expect((await rech(lap, ["eval", "() => 1"])).code).not.toBe(0);
  // Its computer is gone, and that is what it says, not "active" and not "no device yet".
  expect((await rech(root, ["share", "ls"])).stdout).toMatch(/0\/1 .* for a computer, with run-code +computer removed/);
  expect((await rech(root, ["share", "devices", "computer-lap"])).stdout).toContain('The computer of "computer-lap" was removed');

  // --- over the tailnet too: one invite, two ways ---------------------------------------------
  const both = await rech(root, ["computer", "invite", "--tailscale", "--profile", "you@example.com"]);
  expect(both.code).toBe(0);
  expect(both.stdout).toContain("paste one of the links");
  const [near, far] = both.stdout.match(new RegExp(LINK, "g"))!;
  expect(near).toStartWith(`http://127.0.0.1:${tailPort}/`);
  expect(far).toStartWith(signal);
  expect(near!.split("#")[1]).toBe(far!.split("#")[1]);
  await Bun.sleep(1_200);
  expect((await rech(desk, ["connect", "--project", "-"], near)).all).toContain("Connected to share");
  expect((await rech(desk, ["eval", "() => 1"])).stdout).toContain("in One");
  expect((await rech(lap, ["connect", "--project", "-"], far)).all).toContain("already used by a computer");

  // Renewing in the settings window, without saying how long: the access has no end, as before.
  const own = (await shares()).find(s => s.label === "computer");
  const renewed = await fetch(`http://127.0.0.1:${mgmtPort}/api/shares/${own.id}/renew`, { method: "POST", headers: { authorization: `Bearer ${mgmt.key}`, "content-type": "application/json" }, body: "{}" });
  expect(renewed.status).toBe(200);
  expect(((await renewed.json()) as any).share.expiresAt).toBeNull();

  // What an older rech leaves behind when it makes a new link for a used one: no share may be out of reach for it.
  await writeFile(join(root, ".rechrome", "shares.json"), JSON.stringify({ version: 1, shares: (await shares()).map(s => ({ ...s, maxDevices: 2 })) }));
  expect((await rech(root, ["share", "ls"])).stdout).toContain("computer-lap");
  expect((await rech(root, ["share", "revoke", "computer"])).code).toBe(0);
  await Bun.sleep(1_200);
  expect((await rech(desk, ["eval", "() => 1"])).all).toContain("revoked");
}, 180_000);
