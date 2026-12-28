import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, readdir, rm, symlink, stat } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { bearerOf, newToken } from "./secret.ts";
import { startSignalRelay } from "./signal-relay.ts";
import { WebrtcClient } from "./webrtc.ts";
import { openAdmin, parseAdminBase, parseAdminLink, redeemAdmin } from "./admin-client.ts";

// The audit trail end to end, with the real CLI and daemon in a temp HOME: a share device drives
// the browser over a LAN listener and over WebRTC, some of it is refused, an invite is redeemed
// and reused, an admin key reads the trail and changes a share. Every step lands in
// ~/.rechrome/audit.jsonl (0600) and in GET /api/audit for the settings window and admin keys
// only, and no typed text, filled secret, token or key reaches the trail, the API or the log.
const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const reserve = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
process.env.RECH_ICE_SERVERS = "[]";
const relay = startSignalRelay({ port: 0 });
const signal = `http://127.0.0.1:${relay.port}/`;
const cleanups: Array<() => void | Promise<void>> = [() => relay.stop(true)];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

const TYPED = "hunter2-supersecret";
const TYPED2 = "typed-words-never-logged";
const SESSION_SHAPED_TEXT = "-s=typed-value";
const FAILED_TYPED = "failing-typed-value-77";
const FILLED = "fill-secret-value-9001";
const PAGE_SECRET = "s3ss10n-query-value";

test("audit trail: every share command, refusal and lifecycle step, served to admin access only, never a secret", async () => {
  const { RTCPeerConnection } = await import("node-datachannel/polyfill");
  const root = await mkdtemp(join(tmpdir(), "rech-audit-int-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const [mgmtPort, lanPort, adminPort] = [reserve(), reserve(), reserve()];
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  await mkdir(join(root, "socks", "cli"), { recursive: true });
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  // A stand-in playwright-cli that answers like the real one: it echoes the code it ran (typed
  // text included, as the real CLI does) and reports the page it is on.
  await writeFile(join(root, "fake-cli.ts"), `
    const args = process.argv.slice(2).filter(a => !a.startsWith('-s='));
    if (args[1] === 'e9') { console.error('### Error\\nError: element e9 not found while filling ' + JSON.stringify(args[2])); process.exit(1); }
    if (args[0] === 'tab-close') { console.log("The browser 'x' is not open, please run open first"); process.exit(1); }
    console.log('### Ran Playwright code\\n\`\`\`js\\nawait page.' + args[0] + '(' + JSON.stringify(args.slice(1)) + ');\\n\`\`\`\\n### Page\\n- Page URL: https://mail.example.com/inbox?session=${PAGE_SECRET}\\n- Page Title: Inbox');
  `);
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({
    "a@example.com": { profileDir: "Profile 1", extensionId: "a".repeat(32), token: "token-a" },
  }));
  const mgmt = { name: "local", host: "127.0.0.1", port: mgmtPort, key: "m".repeat(24), profiles: "*" };
  const lan = { name: "lan", host: "127.0.0.1", port: lanPort, key: "l".repeat(24), profiles: ["a@example.com"] };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [mgmt, lan], rtcListeners: [{ name: "rtc", kind: "webrtc", signal }] }));
  const device = newToken("device"), revoked = newToken("device"), invite = newToken("invite");
  await writeFile(join(root, ".rechrome", "shares.json"), JSON.stringify({ version: 1, shares: [
    { id: "s1", label: "alice", invite: newToken("invite"), profiles: ["a@example.com"], via: ["lan", "rtc"], createdAt: Date.now(), maxDevices: 1, approve: false,
      devices: [{ id: "d1", name: "laptop", token: device, addedAt: Date.now(), approved: true }] },
    { id: "s2", label: "bob", invite: newToken("invite"), profiles: ["a@example.com"], via: ["lan"], createdAt: Date.now(), maxDevices: 1, approve: false, revokedAt: Date.now(),
      devices: [{ id: "d2", name: "old-phone", token: revoked, addedAt: Date.now(), approved: true }] },
    { id: "s3", label: "carol", invite, profiles: ["a@example.com"], via: ["lan"], createdAt: Date.now(), maxDevices: 1, approve: true, devices: [] },
  ] }));
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_MCP_") && k !== "RECHROME_URL"));
  const env = { ...baseEnv, HOME: root, USERPROFILE: root, RECH_ICE_SERVERS: "[]", RECH_TRAY: "0", PLAYWRIGHT_SOCKETS_DIR: join(root, "socks"), RECHROME_URL: `http://127.0.0.1:${mgmtPort}/#key=${mgmt.key}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}` };
  const daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: Bun.file(join(root, "daemon.err")) });
  cleanups.push(async () => { if (process.env.RECH_TEST_DEBUG) console.error(await readFile(join(root, "daemon.err"), "utf8").catch(() => "")); });
  cleanups.push(async () => { daemon.kill(); await daemon.exited; });
  const rech = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  for (let i = 0; i < 80 && !(await fetch(`http://127.0.0.1:${mgmtPort}/ping`, { headers: { authorization: `Bearer ${mgmt.key}` } }).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);

  const run = async (token: string, args: string[], extra: Record<string, unknown> = {}) => {
    const res = await fetch(`http://127.0.0.1:${lanPort}/run`, {
      method: "POST", headers: { authorization: `Bearer ${bearerOf(token)}`, "content-type": "application/json" },
      body: JSON.stringify({ args, identity: { key: "wt-1", label: "repo#wt@main", profile: "a@example.com" }, env: {}, ...extra }),
    });
    return { status: res.status, body: await res.json() as any };
  };

  // --- what a share device does, over the LAN listener ----------------------------------------
  expect((await run(device, ["open", "https://mail.example.com/?code=oauth-code-123"])).body.status).toBe(0);
  expect((await run(device, ["fill", "e5", TYPED])).body.status).toBe(0);
  expect((await run(device, ["type", TYPED2])).body.status).toBe(0);
  expect((await run(device, ["fill", "e9", FAILED_TYPED])).body.status).toBe(1);
  expect((await run(device, ["type", "--", SESSION_SHAPED_TEXT])).body.status).toBe(0);
  // A failure the CLI reports on stdout still says why.
  expect((await run(device, ["tab-close"])).body.status).toBe(1);
  // Refused: eval is off on this listener, a revoked share's device, a key nobody knows.
  expect((await run(device, ["eval", "() => document.cookie"])).status).toBe(403);
  expect((await run(revoked, ["snapshot"])).status).toBe(403);
  // A flood of junk keys from one address is one entry (and a count), not a rotated-out history.
  for (let i = 0; i < 5; i++) expect((await fetch(`http://127.0.0.1:${lanPort}/run`, { method: "POST", headers: { authorization: "Bearer not-a-key-anyone-has" }, body: "{}" })).status).toBe(401);
  // A secret-handling command: an event with names only. (The stand-in has no live session, so it fails.)
  const filled = await run(device, ["fill-secret", "e7", "--allow-domain=mail.example.com"], { secret: FILLED });
  expect(filled.body.status).toBe(1);

  // --- over WebRTC ------------------------------------------------------------------------------
  let rtc: WebrtcClient | undefined;
  for (let i = 0; !rtc; i++) {
    const c = new WebrtcClient(device, signal);
    try { await c.connect(); rtc = c; }
    catch (error) { c.close(); if (i > 20) throw error; await Bun.sleep(250); }
  }
  const viaRtc = await rtc.request("POST", "/run", JSON.stringify({ args: ["click", "e3"], identity: { key: "wt-1", label: "repo#wt@main", profile: "a@example.com" }, env: {} }), "application/json");
  expect((await viaRtc.json() as any).status).toBe(0);
  // A share room never serves the audit trail (nor any of /api).
  expect((await rtc.request("GET", "/api/audit")).status).toBe(404);
  rtc.close();

  // --- an invite: redeemed once, then tried again ----------------------------------------------
  const redeem = () => fetch(`http://127.0.0.1:${lanPort}/redeem`, { method: "POST", headers: { authorization: `Bearer ${bearerOf(invite)}`, "content-type": "application/json" }, body: JSON.stringify({ name: "tablet" }) });
  const first = await redeem();
  expect(first.status).toBe(200);
  const carolDevice = await first.json() as any;
  expect((await redeem()).status).toBe(403);

  // --- who may read it ---------------------------------------------------------------------------
  // Share listeners never serve it: not to a device, not with the listener's own key.
  expect((await fetch(`http://127.0.0.1:${lanPort}/api/audit`, { headers: { authorization: `Bearer ${bearerOf(device)}` } })).status).toBe(404);
  expect((await fetch(`http://127.0.0.1:${lanPort}/api/audit`, { headers: { authorization: `Bearer ${lan.key}` } })).status).toBe(404);
  // The settings window (the local management key) does.
  const local = await fetch(`http://127.0.0.1:${mgmtPort}/api/audit?share=alice`, { headers: { authorization: `Bearer ${mgmt.key}` } });
  expect(local.status).toBe(200);
  expect((await local.json() as any).file).toBe("~/.rechrome/audit.jsonl");

  // An admin key does, over its own socket.
  const made = await rech(["admin", "link", "--port", String(adminPort)]);
  expect(made.code).toBe(0);
  const { base, token: adminInvite } = parseAdminLink(made.stdout.match(/https:\/\/rechrome\.pages\.dev\/admin\/#\S+/)![0])!;
  const page = "https://rechrome.pages.dev";
  const fromPage: typeof fetch = ((url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), origin: page } })) as typeof fetch;
  const admin = await redeemAdmin(parseAdminBase(base!)!, adminInvite!, "Test browser", { fetch: fromPage });
  const conn = openAdmin(parseAdminBase(base!)!, admin.token, { fetch: fromPage });

  const alice = await conn.request("GET", "audit?share=alice&kind=command");
  expect(alice.status).toBe(200);
  const cmds = alice.data.entries as any[];
  // Newest first.
  expect(cmds.map(e => e.cmd)).toEqual(["click", "fill-secret", "eval", "tab-close", "type", "fill", "type", "fill", "open"]);
  expect(cmds.find(e => e.cmd === "tab-close")).toMatchObject({ result: "error", reason: "The browser 'x' is not open, please run open first" });
  expect(cmds[0]).toMatchObject({ cmd: "click", transport: "webrtc", listener: "rtc", auth: "device", device: { id: "d1", name: "laptop" }, result: "ok" });
  const byCmd = (cmd: string, i = 0) => cmds.filter(e => e.cmd === cmd).reverse()[i];
  expect(byCmd("open")).toMatchObject({
    kind: "command", result: "ok", share: { id: "s1", label: "alice" }, device: { id: "d1", name: "laptop" }, auth: "device",
    listener: "lan", transport: "loopback", addr: "127.0.0.1", profile: "a@example.com", client: "repo#wt@main",
    args: ["https://mail.example.com/?code=…"], url: "https://mail.example.com/inbox?session=…",
  });
  expect(byCmd("open").session).toMatch(/^[0-9a-f]{8}$/);
  expect(byCmd("fill", 0)).toMatchObject({ args: ["e5", "[typed: 19 chars]"], result: "ok" });
  expect(byCmd("type")).toMatchObject({ args: ["[typed: 24 chars]"], result: "ok" });
  expect(byCmd("type", 1)).toMatchObject({ args: ["--", "[typed: 14 chars]"], result: "ok" });
  expect(byCmd("fill", 1)).toMatchObject({ args: ["e9", "[typed: 22 chars]"], result: "error" });
  expect(byCmd("fill", 1).reason).toContain("element e9 not found");
  expect(byCmd("eval")).toMatchObject({ result: "refused" });
  expect(byCmd("eval").reason).toContain("unavailable on profile-scoped listeners");
  expect(byCmd("fill-secret")).toMatchObject({ args: ["e7", "--allow-domain=mail.example.com"], secret: true, result: "error" });
  expect(cmds.every(e => typeof e.ms === "number")).toBe(true);

  // Filters: device, profile, results, other shares.
  expect((await conn.request("GET", "audit?device=d1&result=refused")).data.entries.map((e: any) => e.cmd)).toEqual(["eval"]);
  const bob = (await conn.request("GET", "audit?share=bob")).data.entries;
  expect(bob).toEqual([expect.objectContaining({ kind: "command", result: "refused", device: { id: "d2", name: "old-phone" } })]);
  expect(bob[0].reason).toContain("revoked");
  const everything = (await conn.request("GET", "audit?limit=1000")).data.entries as any[];
  expect(everything.filter(e => e.auth === "unknown")).toEqual([expect.objectContaining({ kind: "command", result: "refused", listener: "lan" })]);
  const carol = (await conn.request("GET", "audit?share=carol")).data.entries as any[];
  expect(carol.map(e => e.event)).toEqual(["invite-refused", "redeemed"]);
  expect(carol[1]).toMatchObject({ kind: "share", by: { kind: "invite" }, transport: "loopback", device: { id: carolDevice.device.id, name: "tablet" }, detail: "device added, waiting for approval" });
  expect(carol[0].reason).toContain("already used");
  // The admin link's own story: made in a terminal, opened by this browser.
  expect(everything.filter(e => e.kind === "admin").map(e => e.event)).toEqual(expect.arrayContaining(["link-created", "link-opened"]));

  // --- an admin key changes things: each change says which key ---------------------------------
  expect((await conn.request("POST", `shares/s3/devices/${carolDevice.device.id}/approve`, {})).status).toBe(200);
  expect((await conn.request("POST", "shares/s3/revoke", {})).status).toBe(200);
  expect((await conn.request("POST", "admin/grants", {})).status).toBe(403); // refused: only on the machine itself
  const afterAdmin = (await conn.request("GET", "audit?share=carol")).data.entries as any[];
  expect(afterAdmin.slice(0, 2).map(e => e.event)).toEqual(["revoked", "approved"]);
  expect(afterAdmin[0].by).toMatchObject({ kind: "admin", label: "admin", name: "Test browser" });
  const actions = (await conn.request("GET", "audit?kind=admin")).data.entries.filter((e: any) => e.event === "api");
  expect(actions.map((e: any) => [e.detail, e.result])).toEqual([
    ["POST /api/admin/grants", "refused"], ["POST /api/shares/s3/revoke", "ok"], [`POST /api/shares/s3/devices/${carolDevice.device.id}/approve`, "ok"],
  ]);
  expect(actions[0]).toMatchObject({ admin: { label: "admin", name: "Test browser" }, transport: "loopback", auth: "admin" });

  // An admin key still never drives a browser, and trying is on the record.
  const asAdmin = await fetch(`http://127.0.0.1:${lanPort}/run`, { method: "POST", headers: { authorization: `Bearer ${bearerOf(admin.token)}`, "content-type": "application/json" }, body: JSON.stringify({ args: ["tab-list"] }) });
  expect(asAdmin.status).toBe(403);
  const adminRun = (await conn.request("GET", "audit?kind=command&limit=1")).data.entries[0];
  expect(adminRun).toMatchObject({ auth: "admin", result: "refused", admin: { label: "admin" } });

  // Paging: since/before.
  const newest = everything[0].t;
  expect((await conn.request("GET", `audit?since=${newest + 60_000}`)).data.entries).toEqual([]);
  const older = (await conn.request("GET", `audit?before=${newest}&limit=2`)).data;
  expect(older.entries).toHaveLength(2);
  expect(older.more).toBe(true);
  conn.close();

  // --- the file, the API and the log never hold a secret --------------------------------------
  const file = join(root, ".rechrome", "audit.jsonl");
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const trail = await readFile(file, "utf8");
  const api = JSON.stringify(everything);
  const logs = (await Promise.all((await readdir(join(root, ".rechrome", "logs"))).map(f => readFile(join(root, ".rechrome", "logs", f), "utf8")))).join("\n");
  for (const secret of [TYPED, TYPED2, SESSION_SHAPED_TEXT, FAILED_TYPED, FILLED, PAGE_SECRET, "oauth-code-123", device, bearerOf(device), revoked, invite, bearerOf(invite), carolDevice.token, admin.token, adminInvite!, mgmt.key, lan.key]) {
    expect(trail).not.toContain(secret);
    expect(api).not.toContain(secret);
  }
  // The daemon's log is built on the same masking: no typed text there either.
  for (const secret of [TYPED, TYPED2, SESSION_SHAPED_TEXT, FAILED_TYPED, FILLED]) expect(logs).not.toContain(secret);
  expect(logs).toContain("run: rech fill e5 [typed: 19 chars] (session=");
}, 90_000);
