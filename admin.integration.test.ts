import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm, symlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { bearerOf, newToken } from "./secret.ts";
import { startSignalRelay } from "./signal-relay.ts";
import { WebrtcClient } from "./webrtc.ts";
import { openAdmin, parseAdminBase, parseAdminLink, redeemAdmin } from "./admin-client.ts";

// The hosted settings page's way in, end to end with the real CLI and daemon in a temp HOME: an
// admin link is made, redeemed once over HTTP and once over WebRTC, drives the management API,
// and stays strictly apart from profile access (shares, listeners, /run) in both directions.
const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const reserve = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
process.env.RECH_ICE_SERVERS = "[]";
const relay = startSignalRelay({ port: 0 });
const signal = `http://127.0.0.1:${relay.port}/`;
const cleanups: Array<() => void | Promise<void>> = [() => relay.stop(true)];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

test("admin links: single use, own sockets and rooms, the management API only, never a profile session", async () => {
  const { RTCPeerConnection } = await import("node-datachannel/polyfill");
  const root = await mkdtemp(join(tmpdir(), "rech-admin-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const [mgmtPort, lanPort, adminPort] = [reserve(), reserve(), reserve()];
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "fake-cli.ts"), `console.log('ran ' + process.argv.slice(2).filter(a => !a.startsWith('-s=')).join(' ') + ' as ' + process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY);`);
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({
    "a@example.com": { profileDir: "Profile 1", extensionId: "a".repeat(32), token: "token-a" },
  }));
  const mgmt = { name: "local", host: "127.0.0.1", port: mgmtPort, key: "m".repeat(24), profiles: "*" };
  const lan = { name: "lan", host: "127.0.0.1", port: lanPort, key: "l".repeat(24), profiles: ["a@example.com"] };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [mgmt, lan] }));
  const device = newToken("device");
  await writeFile(join(root, ".rechrome", "shares.json"), JSON.stringify({ version: 1, shares: [
    { id: "s1", label: "alice", invite: newToken("invite"), profiles: ["a@example.com"], via: ["lan"], createdAt: Date.now(), maxDevices: 1, approve: false,
      devices: [{ id: "d1", name: "laptop", token: device, addedAt: Date.now(), approved: true }] },
  ] }));
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_MCP_") && k !== "RECHROME_URL"));
  const env = { ...baseEnv, HOME: root, USERPROFILE: root, RECH_ICE_SERVERS: "[]", RECH_TRAY: "0", RECHROME_URL: `http://127.0.0.1:${mgmtPort}/#key=${mgmt.key}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}` };
  const daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  cleanups.push(async () => { daemon.kill(); await daemon.exited; });
  const rech = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  for (let i = 0; i < 80 && !(await fetch(`http://127.0.0.1:${mgmtPort}/ping`, { headers: { authorization: `Bearer ${mgmt.key}` } }).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);

  // --- a link, over a loopback HTTP socket of its own ----------------------------------------
  const made = await rech(["admin", "link", "--port", String(adminPort)]);
  expect(made.code).toBe(0);
  const link = made.stdout.match(/https:\/\/rechrome\.pages\.dev\/admin\/#\S+/)?.[0]!;
  const { base, token: invite } = parseAdminLink(link)!;
  expect(base).toBe(`http://127.0.0.1:${adminPort}/api/`);
  expect(invite).toStartWith("rech1_admin_");
  expect(made.stdout).toContain("Whole computer");
  expect(made.stdout).not.toContain("nothing answers"); // the daemon picked it up and serves it
  expect(JSON.parse(await readFile(join(root, ".rechrome", "listeners.json"), "utf8")).listeners).toHaveLength(2); // no listener was made
  const api = `http://127.0.0.1:${adminPort}`;
  const page = "https://rechrome.pages.dev";

  // The socket serves the settings API and nothing else, and only to admin keys.
  expect((await fetch(`${api}/ping`)).status).toBe(404);
  expect((await fetch(`${api}/run`, { method: "POST", headers: { authorization: `Bearer ${bearerOf(invite!)}` }, body: "{}" })).status).toBe(404);
  expect((await fetch(`${api}/api/state`)).status).toBe(401);
  expect((await fetch(`${api}/api/state`, { headers: { authorization: `Bearer ${mgmt.key}` } })).status).toBe(401); // the local key is not an admin key
  expect((await fetch(`${api}/api/state`, { headers: { authorization: `Bearer ${bearerOf(device)}` } })).status).toBe(401); // nor is a share device
  // The link's invite opens nothing until it is traded for a browser key.
  const inviteState = await fetch(`${api}/api/state`, { headers: { authorization: `Bearer ${bearerOf(invite!)}` } });
  expect(inviteState.status).toBe(403);
  // CORS: the hosted page (with Chrome's private-network preflight), and no other site.
  const preflight = await fetch(`${api}/api/state`, { method: "OPTIONS", headers: { origin: page, "access-control-request-method": "GET", "access-control-request-headers": "authorization", "access-control-request-private-network": "true" } });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe(page);
  expect(preflight.headers.get("access-control-allow-private-network")).toBe("true");
  expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
  expect((await fetch(`${api}/api/state`, { method: "OPTIONS", headers: { origin: "https://evil.example" } })).status).toBe(403);
  expect((await fetch(`${api}/api/state`, { headers: { origin: "https://evil.example", authorization: `Bearer ${bearerOf(invite!)}` } })).status).toBe(403);

  // Redeem once (as the page does, from its origin); the second use says the link was used.
  const fromPage: typeof fetch = ((url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), origin: page } })) as typeof fetch;
  const redeemed = await redeemAdmin(parseAdminBase(base!)!, invite!, "Test browser", { fetch: fromPage });
  expect(redeemed.token).toStartWith("rech1_admin_");
  expect(redeemed.label).toBe("admin");
  expect(redeemed.machine).toMatch(/^[\w-]{12}$/); // a random id, so the page tells machines apart by more than a name
  await expect(redeemAdmin(parseAdminBase(base!)!, invite!, "Someone else")).rejects.toThrow(/already used \(by Test browser\)/);

  const conn = openAdmin(parseAdminBase(base!)!, redeemed.token, { fetch: fromPage });
  const state = await conn.request("GET", "state");
  expect(state.status).toBe(200);
  expect(state.data.caller).toBe("admin");
  expect(state.data.machine).toBe(redeemed.machine);
  expect(state.data.profiles.map((p: any) => p.key)).toEqual(["a@example.com"]);
  expect(state.data.admin.grants).toEqual([expect.objectContaining({ label: "admin", status: "in use", self: true, browser: expect.objectContaining({ name: "Test browser" }) })]);
  expect(state.data.admin.transports[0]).toMatchObject({ kind: "http", base });
  const stateText = JSON.stringify(state.data);
  for (const secret of [invite!, redeemed.token, mgmt.key, lan.key, device]) expect(stateText).not.toContain(secret);
  // It may mint profile access (a share), but not more admin access.
  const share = await conn.request("POST", "shares", { profiles: ["a@example.com"], via: ["lan"], label: "bob" });
  expect(share.status).toBe(200);
  expect(share.data.links[0].link).toContain("#rech1_invite_");
  expect((await conn.request("POST", "admin/grants", {})).status).toBe(403);
  // It grants profile access but never drives a browser itself, not even through the API.
  const control = await conn.request("POST", "control", { profile: "a@example.com", command: "tab-list" });
  expect(control.status).toBe(403);
  expect(control.data.error).toContain("never drives a browser");

  // ...and never opens a browser session itself, on any listener.
  const asAdmin = { authorization: `Bearer ${bearerOf(redeemed.token)}`, "content-type": "application/json" };
  for (const port of [mgmtPort, lanPort]) {
    const run = await fetch(`http://127.0.0.1:${port}/run`, { method: "POST", headers: asAdmin, body: JSON.stringify({ args: ["tab-list"] }) });
    expect(run.status).toBe(403);
    expect((await run.json()).error).toContain("management key");
    expect((await fetch(`http://127.0.0.1:${port}/ping`, { headers: asAdmin })).status).toBe(403);
  }
  expect((await fetch(`http://127.0.0.1:${mgmtPort}/api/state`, { headers: asAdmin })).status).toBe(403);
  // A share device never reaches the API, on its listener or the management one.
  expect((await fetch(`http://127.0.0.1:${lanPort}/api/state`, { headers: { authorization: `Bearer ${bearerOf(device)}` } })).status).toBeGreaterThanOrEqual(403);
  expect((await fetch(`http://127.0.0.1:${mgmtPort}/api/state`, { headers: { authorization: `Bearer ${bearerOf(device)}` } })).status).toBeGreaterThanOrEqual(403);
  // rech connect refuses an admin link outright.
  const connect = await rech(["connect", link]);
  expect(connect.code).toBe(1);
  expect(connect.stderr).toContain("admin link");

  // --- a second link, over WebRTC (no open port) ----------------------------------------------
  const rtcMade = await rech(["admin", "link", "--webrtc", signal, "--name", "phone"]);
  expect(rtcMade.code).toBe(0);
  const rtcLink = [...rtcMade.stdout.matchAll(/https:\/\/rechrome\.pages\.dev\/admin\/#\S+/g)].map(m => parseAdminLink(m[0])!).find(l => l.base?.startsWith("webrtc"))!;
  expect(rtcLink.base).toBe(`webrtc:${signal}`);
  const rtcBase = parseAdminBase(rtcLink.base!)!;
  // The daemon opens the invite's room within a second or so of the link being made.
  let phone: Awaited<ReturnType<typeof redeemAdmin>> | undefined;
  for (let i = 0; !phone; i++) {
    try { phone = await redeemAdmin(rtcBase, rtcLink.token!, "Phone", { RTCPeerConnection }); }
    catch (error) { if (i > 20 || !/Nobody is answering/.test(String(error))) throw error; await Bun.sleep(250); }
  }
  await Bun.sleep(300);
  const rtc = openAdmin(rtcBase, phone.token, { RTCPeerConnection });
  const rtcState = await rtc.request("GET", "state");
  expect(rtcState.status).toBe(200);
  expect(rtcState.data.admin.grants.find((g: any) => g.self)?.label).toBe("phone");
  expect((await rtc.request("GET", "nope")).status).toBe(404);
  rtc.close();
  // The admin room answers the API only: /run, /ping and /files are not there.
  const raw = new WebrtcClient(phone.token, signal);
  await raw.connect();
  for (const [method, path] of [["POST", "/run"], ["GET", "/ping"], ["GET", "/files/x"]] as const)
    expect((await raw.request(method, path, method === "POST" ? JSON.stringify({ args: ["tab-list"] }) : undefined, "application/json")).status).toBe(404);
  raw.close();

  // --- list, revoke ---------------------------------------------------------------------------
  const ls = await rech(["admin", "ls"]);
  expect(ls.stdout).toMatch(/admin\s+in use\s+Test browser/);
  expect(ls.stdout).toMatch(/phone\s+in use\s+Phone/);
  expect(ls.stdout).not.toContain("rech1_");
  expect((await rech(["admin", "revoke", "admin"])).stdout).toContain("Revoked");
  await Bun.sleep(1500);
  expect((await conn.request("GET", "state")).status).toBe(403);
  const saved = JSON.parse(await readFile(join(root, ".rechrome", "admin.json"), "utf8"));
  expect(saved.grants.find((g: any) => g.label === "admin").revokedAt).toBeGreaterThan(0);
  // The other link keeps working; removing the HTTP transport closes its socket.
  expect((await rech(["admin", "rm", "admin-local"])).code).toBe(0);
  await Bun.sleep(1500);
  expect(await fetch(`${api}/api/state`).then(() => "open", () => "closed")).toBe("closed");
  const again = openAdmin(rtcBase, phone.token, { RTCPeerConnection });
  expect((await again.request("GET", "state")).status).toBe(200);
  again.close();
}, 90_000);
