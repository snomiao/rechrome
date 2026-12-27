import { afterAll, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { PROTOCOL } from "./peer-version.ts";

// A real daemon of one rechrome version and CLIs of others, on one machine (one HOME), over its
// management listener: each side says its version (peer-version.ts), the CLI names a daemon of
// another version once with what to do, and an old peer on either side works as before.
const MODULES = (await readdir(import.meta.dir)).filter(f => /\.(ts|mjs)$|^desktop-apps\.json$/.test(f) && !/\.(test|spec)\.ts$/.test(f));
const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });
const reserve = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };

/** A copy of the package that says it is `version`. */
async function install(version: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `rech-v${version}-`));
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(dir, name));
  await mkdir(join(dir, "secret-rules"));
  await copyFile(join(import.meta.dir, "secret-rules", "gitleaks.toml"), join(dir, "secret-rules", "gitleaks.toml"));
  await symlink(join(import.meta.dir, "node_modules"), join(dir, "node_modules"), "junction");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "rechrome", version, type: "module" }));
  return dir;
}

test("a daemon and CLIs of other versions: each says its own, the CLI names the daemon once, old peers work as before", async () => {
  const daemonPkg = await install("1.60.0"), newer = await install("1.61.0"), same = await install("1.60.0");
  const home = await mkdtemp(join(tmpdir(), "rech-versions-home-"));
  const port = reserve();
  await mkdir(join(home, ".rechrome"), { recursive: true });
  await mkdir(join(home, "socks", "cli"), { recursive: true });
  await writeFile(join(home, "fake-cli.ts"), `
    const session = process.argv.find(a => a.startsWith('-s='))?.slice(3);
    require('fs').writeFileSync(require('path').join(process.env.PLAYWRIGHT_SOCKETS_DIR, 'cli', session + '.sock'), '');
    console.log('ran ' + process.argv.slice(2).filter(a => !a.startsWith('-s=')).join(' '));
  `);
  const entry = { profileDir: "QA", extensionId: "a".repeat(32), token: "token-QA" };
  await writeFile(join(home, ".rechrome", "profiles.json"), JSON.stringify({ qa: entry }));
  const mgmt = { name: "local", host: "127.0.0.1", port, key: "m".repeat(24), profiles: "*" };
  await writeFile(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [mgmt] }));
  const url = `http://127.0.0.1:${port}/?profile=qa#key=${mgmt.key}`;
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_MCP_") && k !== "RECHROME_URL"));
  const env = { ...baseEnv, HOME: home, USERPROFILE: home, RECH_NO_CLIENT_DAEMON: "1", PLAYWRIGHT_SOCKETS_DIR: join(home, "socks"), RECHROME_URL: url, PLAYWRIGHT_CLI: `${process.execPath} ${join(home, "fake-cli.ts")}` };
  const log = join(home, "daemon.log");
  const daemon = Bun.spawn([process.execPath, join(daemonPkg, "rechrome.ts"), "serve"], { cwd: home, env, stdin: "ignore", stdout: Bun.file(log), stderr: Bun.file(log) });
  cleanups.push(() => { daemon.kill(); });
  const auth = { Authorization: `Bearer ${mgmt.key}` };
  for (let i = 0; i < 100; i++) { if (await fetch(`http://127.0.0.1:${port}/ping`, { headers: auth }).then(r => r.ok).catch(() => false)) break; await Bun.sleep(100); }
  const rech = async (pkg: string, args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(pkg, "rechrome.ts"), ...args], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };

  // The daemon's health answer and every /run answer say which rechrome answered.
  expect(await (await fetch(`http://127.0.0.1:${port}/ping`, { headers: auth })).json()).toMatchObject({ ok: true, version: "1.60.0", protocol: PROTOCOL });

  // An old CLI (no version in its request) is served as before, and its session says nothing.
  const oldRun = await fetch(`http://127.0.0.1:${port}/run`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ args: ["tab-list", "-s=old"], identity: { key: "old-cli", label: "old cli", profile: "qa" } }) });
  expect(oldRun.status).toBe(200);
  expect(await oldRun.json()).toMatchObject({ status: 0, stdout: "ran tab-list\n", version: "1.60.0", protocol: PROTOCOL });

  // A CLI of the same version: nothing to say.
  const plain = await rech(same, ["tab-list"]);
  expect(plain.code).toBe(0);
  expect(plain.stdout).toBe("ran tab-list\n");
  expect(plain.stderr).not.toContain("rechrome 1.60");

  // A newer CLI (rechrome was updated; the daemon still runs what it started with): it says so
  // once, with the command that restarts the daemon, and remembers it.
  const first = await rech(newer, ["-s=new", "tab-list"]);
  expect(first.code).toBe(0);
  expect(first.stdout).toBe("ran tab-list\n");
  expect(first.stderr).toMatch(/\[rech\] this machine's rech daemon runs rechrome 1\.60\.0, older than this rech \(1\.61\.0\)\. Restart it to run the version installed here: (oxmgr|pm2) restart rechrome \(Chrome is not touched\)\.\n/);
  expect(first.stderr.match(/runs rechrome 1\.60\.0/g)).toHaveLength(1);
  expect(await readFile(join(home, ".rechrome", "version-notices.txt"), "utf8")).toBe(`127.0.0.1:${port} 1.60.0 1.61.0\n`);
  const again = await rech(newer, ["-s=new", "tab-list"]);
  expect(again.code).toBe(0);
  expect(again.stderr).not.toContain("runs rechrome 1.60.0");
  // The daemon's log says the same from its side, once.
  expect((await readFile(log, "utf8")).match(/a rech on this machine runs rechrome 1\.61\.0, newer than this daemon \(1\.60\.0\): restart the daemon to run the version installed here/g)).toHaveLength(1);

  // rech status shows both versions, and what to do.
  const status = await rech(newer, ["status"]);
  expect(status.stdout).toMatch(/^version:  ⚠ this machine's rech daemon runs rechrome 1\.60\.0, older than this rech \(1\.61\.0\)\./m);
  expect((await rech(same, ["status"])).stdout).toContain("version:  rechrome 1.60.0 (the daemon and this rech)");

  // The listings: each session's client, marked when older than the rech that lists them.
  const sessions = await rech(newer, ["session", "ls"]);
  expect(sessions.stdout).toMatch(/^SESSION\s+PROFILE\s+CLIENT\s+RECHROME\s+LAST USED\s+STATE$/m);
  expect(sessions.stdout).toMatch(/^new\s+qa\s+.*\s1\.61\.0\s/m);
  expect(sessions.stdout).toMatch(/^default\s+qa\s+.*\s1\.60\.0 \(older\)\s/m);
  expect(sessions.stdout).toMatch(/^old\s+qa\s+old cli\s+-\s/m);
  const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: auth })).json() as { version: string; protocol: number; sessions: { name: string; version?: string }[] };
  expect(state).toMatchObject({ version: "1.60.0", protocol: PROTOCOL });
  expect(Object.fromEntries(state.sessions.map(s => [s.name, s.version ?? null]))).toEqual({ new: "1.61.0", default: "1.60.0", old: null });
}, 90_000);

test("a new CLI against a daemon from before versions: no notice, and status says the daemon doesn't say", async () => {
  const pkg = await install("1.61.0");
  const home = await mkdtemp(join(tmpdir(), "rech-old-daemon-"));
  // What daemons before this answered: no version anywhere.
  const old = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/ping") return Response.json({ ok: true, bind: "127.0.0.1", listener: "remote", profiles: ["qa"], multiListener: true, consecutiveTimeouts: 0, degraded: false });
    if (path === "/run") return Response.json({ status: 0, stdout: `got ${JSON.stringify(await req.json())}\n`, stderr: "", files: [] });
    return new Response("rech server\n");
  } });
  cleanups.push(() => { old.stop(true); });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_MCP_"))), HOME: home, USERPROFILE: home, RECH_NO_CLIENT_DAEMON: "1", RECHROME_URL: `http://127.0.0.1:${old.port}/#key=remote-key-123` };
  const rech = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(pkg, "rechrome.ts"), ...args], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  const run = await rech(["snapshot"]);
  expect(run.code).toBe(0);
  // The request says which rech sent it; an old daemon ignores the fields.
  expect(run.stdout).toContain(`"version":"1.61.0","protocol":${PROTOCOL}`);
  expect(run.stderr).not.toContain("runs rechrome");
  const status = await rech(["status"]);
  expect(status.stdout).toContain("version:  this rech 1.61.0; the daemon doesn't say its version, so it is older than this rech");
}, 60_000);
