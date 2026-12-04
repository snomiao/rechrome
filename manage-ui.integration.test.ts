import { expect, test } from "bun:test";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm, symlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { newToken } from "./secret.ts";

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "record.ts", "scoped-upload.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "secret-rules/gitleaks.toml"];

test("the share web UI and its API: management listener only, CRUD on shares and transports, remote control", async () => {
  const root = await mkdtemp(join(tmpdir(), "rech-manage-ui-"));
  const free = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") }); const p = s.port!; s.stop(true); return p; };
  const [mgmtPort, lanPort] = [free(), free()];
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  // A fake browser CLI: a screenshot is a file the daemon hands back, nothing is opened.
  await writeFile(join(root, "fake-cli.ts"), `
    import { mkdirSync, writeFileSync } from 'fs';
    if (process.argv.includes('screenshot')) {
      mkdirSync('.playwright-cli', { recursive: true });
      writeFileSync('.playwright-cli/shot.png', Buffer.from('89504e470d0a1a0a', 'hex'));
      console.log('- [Screenshot](.playwright-cli/shot.png)');
    } else console.log('ran ' + process.argv.slice(2).filter(a => !a.startsWith('-s=')).join(' ') + ' as ' + process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY);
  `);
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({
    "a@example.com": { profileDir: "Profile 1", extensionId: "a".repeat(32), token: "token-a" },
    "b@example.com": { profileDir: "Profile 2", extensionId: "a".repeat(32), token: "token-b" },
  }));
  const management = { name: "local", host: "127.0.0.1", port: mgmtPort, key: "m".repeat(24), profiles: "*" };
  const lan = { name: "lan", host: "127.0.0.1", port: lanPort, key: "l".repeat(24), profiles: ["a@example.com"] };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [management, lan] }));
  const device = newToken("device");
  await writeFile(join(root, ".rechrome", "shares.json"), JSON.stringify({ version: 1, shares: [
    { id: "s1", label: "old", invite: newToken("invite"), profiles: ["a@example.com"], via: ["lan"], createdAt: Date.now(), maxDevices: 1, approve: true,
      devices: [{ id: "d1", name: "laptop", token: device, addedAt: Date.now(), approved: false }] },
  ] }));
  const child = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], {
    cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, RECHROME_URL: `http://${management.key}@127.0.0.1:${mgmtPort}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}`, RECH_TRAY: "0" },
    stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const base = `http://127.0.0.1:${mgmtPort}`;
  const call = (method: string, path: string, body?: unknown, key = management.key, port = mgmtPort) => fetch(`http://127.0.0.1:${port}/api/${path}`, {
    method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    for (let i = 0; i < 70 && !(await fetch(`${base}/ping`, { headers: { authorization: `Bearer ${management.key}` } }).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);

    // Who may use it: the management key on the management listener, nobody else.
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    expect((await call("GET", "state", undefined, "wrong")).status).toBe(401);
    expect((await call("GET", "state", undefined, lan.key, lanPort)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${lanPort}/ui/`)).status).toBe(404);
    const { bearerOf } = await import("./secret.ts");
    expect((await call("GET", "state", undefined, bearerOf(device))).status).toBeGreaterThanOrEqual(403);

    const state = await (await call("GET", "state")).json();
    expect(state.profiles.map((p: any) => p.key).sort()).toEqual(["a@example.com", "b@example.com"]);
    expect(state.listeners.find((l: any) => l.name === "local").exposure.label).toBe("Whole computer");
    expect(state.shares[0]).toMatchObject({ label: "old", status: "1 waiting for approval" });
    expect(JSON.stringify(state)).not.toContain(lan.key); // listener keys never reach the page
    expect(JSON.stringify(state)).not.toContain(device);

    // Shares: create (the invite comes back once, as links), approve, revoke.
    const created = await (await call("POST", "shares", { profiles: ["a@example.com"], via: ["lan"], label: "bob" })).json();
    expect(created.share).toMatchObject({ label: "bob", status: "invite open", exposure: { level: 3 } });
    expect(created.links[0].link).toContain(`127.0.0.1:${lanPort}/share/#rech1_invite_`);
    expect((await call("POST", "shares", { profiles: ["nobody@example.com"], via: ["lan"] })).status).toBe(400);
    expect((await call("POST", "shares", { profiles: ["a@example.com"], via: ["local"] })).status).toBe(400);
    expect((await (await call("POST", "shares/s1/devices/d1/approve", {})).json()).share.devices[0].approved).toBe(true);
    expect((await (await call("POST", `shares/${created.share.id}/revoke`, {})).json()).share.status).toBe("revoked");
    const saved = JSON.parse(await readFile(join(root, ".rechrome", "shares.json"), "utf8"));
    expect(saved.shares.find((s: any) => s.label === "bob").revokedAt).toBeGreaterThan(0);

    // Transports: a flag raises the exposure label of the listener and of the shares that use it.
    const patched = await (await call("PATCH", "listeners/lan", { eval: true })).json();
    expect(patched.listener.exposure.level).toBe(4);
    expect((await (await call("GET", "state")).json()).shares.find((s: any) => s.label === "old").exposure.level).toBe(4);
    expect((await call("PATCH", "listeners/local", { eval: true })).status).toBe(400);
    expect((await call("DELETE", "listeners/lan")).status).toBe(409); // a share still uses it
    // Unregistering a profile a live share includes is refused.
    expect((await call("DELETE", "profiles/a@example.com")).status).toBe(409);

    // Remote control: the daemon fills in the profile's own token; the page never sees it.
    const shot = await (await call("POST", "control", { profile: "b@example.com", command: "screenshot" })).json();
    expect(shot.status).toBe(0);
    expect(shot.image).toStartWith("data:image/png;base64,");
    const ran = await (await call("POST", "control", { profile: "b@example.com", command: "tab-list" })).json();
    expect(ran.stdout).toContain("as Profile 2");
    expect(JSON.stringify(ran)).not.toContain("token-b");
    expect((await call("POST", "control", { profile: "b@example.com", command: "run-code", args: ["async p => 1"] })).status).toBe(400);
    expect((await call("GET", "state")).ok).toBe(true);
    const sessions = (await (await call("GET", "state")).json()).sessions;
    expect(sessions.some((s: any) => s.name === "ui" && s.profile === "b@example.com")).toBe(true);

    // The built pages: a clear message without ui/dist, then served with a strict CSP.
    const missing = await fetch(`${base}/ui/`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("bun run ui:build");
    await mkdir(join(root, "ui", "dist", "assets"), { recursive: true });
    await writeFile(join(root, "ui", "dist", "index.html"), "<!doctype html><title>rech</title>");
    const page = await fetch(`${base}/ui/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect((await fetch(`${base}/ui/%2e%2e%2f%2e%2e%2f.rechrome%2flisteners.json`)).status).toBe(403);
    expect((await fetch(`${base}/ui`, { redirect: "manual" })).status).toBe(308);
  } finally {
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
