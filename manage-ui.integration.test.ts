import { expect, test } from "bun:test";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm, symlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { newToken } from "./secret.ts";

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];

test("the settings API: management listener only, CRUD on shares and transports, remote control, no browser page", async () => {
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

    // The command line and the settings switch the same uploads, with the limits either of them set.
    const cli = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "listener", "set", "lan", ...args], { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      return `${await new Response(proc.stdout).text()}${await new Response(proc.stderr).text()}`;
    };
    expect((await call("PATCH", "listeners/lan", { uploadLimits: { maxBytes: "2m" } })).status).toBe(200);
    expect(await cli("--no-uploads")).toContain("uploads off");
    expect((await (await call("PATCH", "listeners/lan", { uploads: true })).json()).listener.uploadLimits.maxBytes).toBe(2097152);
    expect((await call("PATCH", "listeners/lan", { uploads: false })).status).toBe(200);
    expect(await cli("--uploads")).toContain("up to 2097152 bytes each");

    // Another machine's link, saved by a real `rech connect`: a listener's for one project, an invite for all of them.
    const project = join(root, "project");
    await mkdir(project);
    const { links } = await (await call("GET", "listeners/lan/links")).json();
    const one = await (await call("POST", "connect", { link: links[0].link, folder: project })).json();
    expect(one.text).toContain("Connected to");
    expect(one.text).not.toContain(lan.key);
    expect(await readFile(join(project, ".rechrome", ".env.local"), "utf8")).toContain(lan.key);
    const invite = await (await call("POST", "shares", { profiles: ["a@example.com"], via: ["lan"], label: "carol" })).json();
    const all = await (await call("POST", "connect", { link: invite.links[0].link })).json();
    expect(all.text).toContain('Connected to share "carol"');
    expect(all.text).not.toContain("shell"); // the daemon's own address isn't taken for one exported there
    expect(await readFile(join(root, ".rechrome", ".env.local"), "utf8")).toContain("rech1_device_");
    const used = await call("POST", "connect", { link: invite.links[0].link });
    expect(used.status).toBe(400);
    expect((await used.json()).error).toContain("already used");

    // No page for browsers: the settings window (ui/src-tauri) holds the key, never a browser tab.
    for (const path of ["/ui/", "/ui", "/ui/index.html"]) expect((await fetch(`${base}${path}`)).status).toBe(404);
  } finally {
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
