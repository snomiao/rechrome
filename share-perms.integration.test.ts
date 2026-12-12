import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, readdir, symlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { bearerOf } from "./secret.ts";

// Share permissions on the real daemon, over a LAN listener (no WebRTC needed): a share's
// devices run what the share grants, never what the listener happens to allow, and the
// host's `rech share perms` changes take effect without a restart. playwright-cli is a
// stand-in that reports the profile it was given.
const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "share-perms.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const reserve = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };

test("share permissions: no listener-flag inheritance, grants and narrowing take effect live, origins, audit", async () => {
  const root = await mkdtemp(join(tmpdir(), "rech-share-perms-"));
  const client = await mkdtemp(join(tmpdir(), "rech-share-perms-client-"));
  const mgmtPort = reserve(), lanPort = reserve();
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  await mkdir(join(root, "socks", "cli"), { recursive: true });
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "rechrome", version: "1.60.0", type: "module" }));
  await writeFile(join(root, "fake-cli.ts"), `
    const session = process.argv.find(a => a.startsWith('-s='))?.slice(3);
    require('fs').writeFileSync(require('path').join(process.env.PLAYWRIGHT_SOCKETS_DIR, 'cli', session + '.sock'), '');
    const go = process.argv.indexOf('goto');
    const url = go !== -1 ? process.argv[go + 1] : 'https://fixture.example/editor';
    console.log('### Page\\n- Page URL: ' + url);
    console.log('Profile: ' + process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY);
  `);
  const entry = (profileDir: string) => ({ profileDir, extensionId: "a".repeat(32), token: `token-${profileDir}` });
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ personal: entry("Personal") }));
  const mgmt = { name: "local", host: "127.0.0.1", port: mgmtPort, key: "m".repeat(24), profiles: "*" };
  const lan = { name: "lan1", host: "127.0.0.1", port: lanPort, key: "l".repeat(24), profiles: ["personal"], prefix: "/" };
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [mgmt, lan] }));

  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_MCP_") && k !== "RECHROME_URL"));
  const hostEnv = { ...baseEnv, HOME: root, USERPROFILE: root, RECH_ICE_SERVERS: "[]", PLAYWRIGHT_SOCKETS_DIR: join(root, "socks"), RECHROME_URL: `http://127.0.0.1:${mgmtPort}/#key=${mgmt.key}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}` };
  const daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env: hostEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => { daemon.kill(); });
  cleanups.push(async () => {
    const dir = join(client, ".rechrome", "bridges");
    for (const f of await readdir(dir).catch(() => [] as string[]))
      if (f.endsWith(".json")) { try { process.kill(JSON.parse(await readFile(join(dir, f), "utf8")).pid); } catch {} }
  });
  const rech = async (args: string[], env: Record<string, string | undefined>, cwd = root) => {
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...args], { cwd, env: { ...baseEnv, RECH_ICE_SERVERS: "[]", ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  for (let i = 0; i < 80; i++) { if (await fetch(`http://127.0.0.1:${mgmtPort}/ping`, { headers: { Authorization: `Bearer ${mgmt.key}` } }).then(r => r.ok).catch(() => false)) break; await Bun.sleep(100); }

  const made = await rech(["share", "new", "personal", "--name", "my-share", "--via", "lan1"], hostEnv);
  expect(made.code).toBe(0);
  expect(made.stdout).toContain("Permissions: interact");
  const link = made.stdout.match(/http:\/\/127\.0\.0\.1:\d+\/share\/#rech1_(?:invite|reusable)_[1-9A-HJ-NP-Za-km-z]{28}/)?.[0]!;
  expect(link).toContain(`:${lanPort}/`);
  await Bun.sleep(1200);
  expect((await rech(["connect", "--project", link], { HOME: client, USERPROFILE: client, RECHROME_URL: undefined }, client)).code).toBe(0);
  const saved = (await readFile(join(client, ".rechrome", ".env.local"), "utf8")).match(/RECHROME_URL="([^"]+)"/)![1];
  const device = bearerOf(new URL(saved).hash.slice(1).split("&")[0]);

  const runAs = async (bearer: string, args: string[], session = "perm-probe") => {
    const res = await fetch(`http://127.0.0.1:${lanPort}/run`, { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, body: JSON.stringify({ args: [`-s=${session}`, ...args], identity: { key: "perm-probe", label: "perm-probe", profile: "personal" }, env: {} }) });
    const body = await res.json().catch(() => ({})) as any;
    return { status: res.status, text: `${body.stdout ?? ""}${body.stderr ?? ""}${body.error ?? ""}` };
  };
  const ran = (r: { text: string }) => r.text.includes("Profile: Personal");
  const waitUntil = async (check: () => Promise<boolean>) => { for (let i = 0; i < 60 && !(await check()); i++) await Bun.sleep(150); expect(await check()).toBe(true); };

  // The default (interact) grant: look, navigate and type, but no eval.
  expect(ran(await runAs(device, ["snapshot"]))).toBe(true);
  expect(ran(await runAs(device, ["click", "e1"]))).toBe(true);

  // An eval-enabled listener: its own key may eval, the share's device still may not.
  expect((await rech(["listener", "set", "lan1", "--eval"], hostEnv)).code).toBe(0);
  await waitUntil(async () => ran(await runAs(lan.key, ["eval", "() => 1"])));
  const noEval = await runAs(device, ["eval", "() => 1"]);
  expect(noEval.status).toBe(403);
  expect(noEval.text).toContain('"eval" permission');
  expect(noEval.text).toContain("rech share perms my-share --allow eval");

  // The host grants eval to the share (timed): it works, and keeps working once the listener's eval is off.
  const granted = await rech(["share", "perms", "my-share", "--allow", "eval", "--perm-expires", "1h"], hostEnv);
  expect(granted.code).toBe(0);
  expect(granted.stderr).toContain('warning: "eval"');
  expect(granted.stdout).toMatch(/eval until \d{4}-/);
  await waitUntil(async () => ran(await runAs(device, ["eval", "() => 1"])));
  expect((await rech(["listener", "set", "lan1", "--no-eval"], hostEnv)).code).toBe(0);
  await waitUntil(async () => (await runAs(lan.key, ["eval", "() => 1"])).status === 403);
  expect(ran(await runAs(device, ["eval", "() => 1"]))).toBe(true);
  // Nothing beyond its permissions: no arbitrary code, no secrets.
  expect((await runAs(device, ["run-code", "async page => {}"])).status).toBe(403);
  expect((await runAs(device, ["read-cookie", "sid"])).text).toContain('"read-cookies" permission');

  // read-only: looking works, input is refused with the permission named.
  expect((await rech(["share", "perms", "my-share", "--perms", "read-only"], hostEnv)).code).toBe(0);
  await waitUntil(async () => (await runAs(device, ["click", "e1"])).status === 403);
  expect((await runAs(device, ["click", "e1"])).text).toContain('"input" permission');
  expect(ran(await runAs(device, ["snapshot"]))).toBe(true);
  expect((await rech(["share", "ls"], hostEnv)).stdout).toMatch(/my-share\s.*read-only/);

  // One device can be narrowed below its share.
  const shares = JSON.parse(await readFile(join(root, ".rechrome", "shares.json"), "utf8"));
  const deviceId = shares.shares.find((x: any) => x.label === "my-share").devices[0].id;
  expect((await rech(["share", "perms", "my-share", "--perms", "interact"], hostEnv)).code).toBe(0);
  await waitUntil(async () => ran(await runAs(device, ["click", "e1"])));
  expect((await rech(["share", "perms", "my-share", "--device", deviceId, "--deny", "input"], hostEnv)).code).toBe(0);
  await waitUntil(async () => (await runAs(device, ["click", "e1"])).status === 403);
  expect((await runAs(device, ["click", "e1"])).text).toContain(`--device ${deviceId}`);
  expect((await rech(["share", "perms", "my-share", "--device", deviceId, "--allow", "input"], hostEnv)).code).toBe(0);
  await waitUntil(async () => ran(await runAs(device, ["click", "e1"])));

  // An origin limit: navigation elsewhere is refused before it reaches the browser, and
  // output from a page that ended up elsewhere is withheld.
  expect((await rech(["share", "perms", "my-share", "--origin", "fixture.example"], hostEnv)).code).toBe(0);
  await waitUntil(async () => (await runAs(device, ["goto", "https://elsewhere.test/"])).status === 403);
  expect((await runAs(device, ["goto", "https://elsewhere.test/"])).text).toContain("fixture.example");
  expect(ran(await runAs(device, ["goto", "https://fixture.example/editor"]))).toBe(true);
  expect(ran(await runAs(device, ["click", "e1"]))).toBe(true);

  // Revoking a high-risk grant takes effect at once.
  expect((await rech(["share", "eval", "my-share", "off"], hostEnv)).code).toBe(0);
  await waitUntil(async () => (await runAs(device, ["eval", "() => 1"])).status === 403);

  // The audit log records each permission change.
  const audit = (await readFile(join(root, ".rechrome", "audit.jsonl"), "utf8")).split("\n").filter(Boolean).map(l => JSON.parse(l));
  expect(audit.filter((e: any) => e.share?.label === "my-share" && e.event === "permissions").length).toBeGreaterThanOrEqual(4);
  expect(audit.some((e: any) => e.share?.label === "my-share" && e.event === "device-permissions")).toBe(true);

  // The listener's own key is unaffected by any of it.
  expect((await runAs(lan.key, ["click", "e1"])).status).toBe(200);
}, 120_000);
