import { afterAll, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restartWhenQuiet } from "./serve.ts";

const cleanups: Array<() => unknown> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });
const until = async (what: string, ok: () => unknown, ms = 30_000) => {
  for (const end = Date.now() + ms; !await ok(); await Bun.sleep(50)) if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${what}`);
};

// The daemon takes up an installed update by itself (serve.ts restartWhenQuiet). This test is its process manager, and
// the update is a changed package on disk, as `bun add -g rechrome@…` leaves it.
test.skipIf(process.platform === "win32")("a daemon restarts into an installed update once nobody uses it, and not into a broken one", async () => {
  const home = await mkdtemp(join(tmpdir(), "rech-self-restart-"));
  const root = join(home, "node_modules", "rechrome");
  const cli = join(root, "vendor", "playwright-cli");
  await mkdir(join(cli, "node_modules", "playwright-core", "lib", "tools", "cli-client"), { recursive: true });
  await mkdir(join(home, "socks", "cli"), { recursive: true });
  await mkdir(join(home, ".rechrome"));
  for (const name of await readdir(import.meta.dir)) if (/(?<!\.(test|spec))\.(ts|mjs)$/.test(name)) await copyFile(join(import.meta.dir, name), join(root, name));
  await mkdir(join(root, "secret-rules"));
  await copyFile(join(import.meta.dir, "secret-rules", "gitleaks.toml"), join(root, "secret-rules", "gitleaks.toml"));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"));
  await writeFile(join(cli, "node_modules", "playwright-core", "package.json"), '{"name":"playwright-core","version":"0.0.0"}');
  await writeFile(join(cli, "node_modules", "playwright-core", "lib", "tools", "cli-client", "program.js"), "");
  await writeFile(join(cli, "package.json"), '{"type":"commonjs"}'); // as scripts/vendor-cli.sh does, for real Node
  await writeFile(join(cli, "playwright-cli.js"), `
    const session = process.argv.find(a => a.startsWith("-s="))?.slice(3), sockets = process.env.PLAYWRIGHT_SOCKETS_DIR;
    if (sockets === ${JSON.stringify(join(home, "socks"))}) require("fs").writeFileSync(sockets + "/cli/" + session + ".sock", "");
    else require("fs").writeFileSync(${JSON.stringify(join(home, "trial.json"))}, JSON.stringify({ home: process.env.HOME, sockets }));
    console.log("ran " + process.argv.slice(2).filter(a => !a.startsWith("-s=")).join(" "));
  `);
  const install = (version: string) => writeFile(join(root, "package.json"), JSON.stringify({ name: "rechrome", version, type: "module" }));

  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = free.port;
  await free.stop(true);
  const env: Record<string, string> = {
    PATH: process.env.PATH!, HOME: home, TMPDIR: home, PLAYWRIGHT_SOCKETS_DIR: join(home, "socks"), RECH_NO_CLIENT_DAEMON: "1",
    RECHROME_URL: `http://127.0.0.1:${port}/#key=${"k".repeat(24)}`, npm_config_registry: "http://127.0.0.1:9/",
  };
  const log = join(home, "daemon.log"), said = () => readFile(log, "utf8").catch(() => "");
  let daemon: Bun.Subprocess, restarts = 0, lastWords = "";
  const start = () => {
    daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], {
      cwd: home, stdin: "ignore", stdout: Bun.file(`${log}.${restarts}`), stderr: Bun.file(log),
      env: { ...env, RECH_SERVE_MANAGED: "1", RECH_OXMGR: join(home, "oxmgr"), RECH_RESTART_POLL_MS: "200" },
    });
  };
  cleanups.push(() => daemon.kill());
  const manager = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/list") return new Response(`| 60 | other | running | single | 1 |\n| 61 | rechrome | running | single | ${daemon.pid} |`);
      lastWords = await said();
      daemon.kill();
      await daemon.exited;
      await Bun.sleep(1000);
      restarts++;
      start();
      return new Response("restarted");
    },
  });
  cleanups.push(() => manager.stop(true));
  await writeFile(join(home, "oxmgr"), `#!${process.execPath}
    const [command, name] = process.argv.slice(2);
    if (command === "--version") console.log("oxmgr 0.5.0");
    else if (command === "list" || (command === "restart" && name === "rechrome")) console.log(await (await fetch("http://127.0.0.1:${manager.port}/" + command)).text());
    else process.exit(1);
  `);
  await chmod(join(home, "oxmgr"), 0o755);

  const ping = () => fetch(`http://127.0.0.1:${port}/ping`, { headers: { authorization: `Bearer ${"k".repeat(24)}` } }).then(r => r.json() as Promise<{ version: string; restarts?: string }>).catch(() => undefined);
  const rech = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...args], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };

  await install("1.60.0");
  start();
  await until("the daemon is up", ping);
  expect(await rech("tab-list")).toMatchObject({ code: 0, stdout: "ran tab-list\n" });

  // An update that doesn't start: the daemon that works stays, and says why.
  const working = await readFile(join(root, "serve.ts"), "utf8");
  await writeFile(join(root, "serve.ts"), 'throw new Error("a broken build");');
  await install("1.61.0");
  await until("the trial has failed", async () => (await said()).includes("rechrome 1.61.0 is installed, but this daemon goes on running 1.60.0: it doesn't start (exit code 1)"));
  expect(await said()).toContain("a broken build");
  expect(await ping()).not.toHaveProperty("restarts");
  expect((await readdir(home)).filter(name => name.startsWith("rech-trial-"))).toEqual([]);

  // One that does: not while commands come, and then without one of them failing.
  await writeFile(join(root, "serve.ts"), working);
  await install("1.62.0");
  let isBusy = true;
  const other = async (args: string[], more = {}) => (await fetch(`http://127.0.0.1:${port}/run`, { method: "POST", headers: { authorization: `Bearer ${"k".repeat(24)}` }, body: JSON.stringify({ args, identity: { key: "/other", label: "the other one" }, env: {}, ...more }) })).json();
  const others = (async () => { for (; isBusy; await Bun.sleep(300)) await other(["tab-list"]); })();
  await until("the daemon has tried it", () => existsSync(join(home, "trial.json")));
  await Bun.sleep(2000);
  // Nobody is told to restart a daemon that does it by itself.
  const { code, stdout, stderr } = await rech("tab-list");
  expect({ code, stdout, advice: stderr.match(/.*runs rechrome 1\.60\.0.*/)?.[0], log: (await said()).match(/\S* 1\.62\.0 .*/g) }).toEqual({ code: 0, stdout: "ran tab-list\n", advice: undefined, log: ["rechrome 1.62.0 is installed; this daemon (1.60.0) starts it as soon as nobody uses it"] });
  expect((await rech("status")).stdout).toContain("version:  the daemon runs rechrome 1.60.0 and starts 1.62.0, which is installed, as soon as nobody uses it; this rech is 1.62.0");
  expect(await ping()).toMatchObject({ version: "1.60.0", restarts: "1.62.0" });
  expect(restarts).toBe(0);
  // Without a command, it is still held back by a secret that was typed in a session, which only this daemon knows to
  // mask, and by a file on its way.
  await other(["-s=login", "tab-list"]);
  const socket = join(home, "socks", "cli", (await readdir(join(home, "socks", "cli"))).find(name => name.endsWith("-login.sock"))!);
  await rm(socket);
  const session = createServer(client => client.on("data", asked => client.write(`${JSON.stringify(String(asked).includes('"run"') ? { result: { text: "filled" } } : { error: "?" })}\n`)));
  await new Promise<void>(done => session.listen(socket, done));
  cleanups.push(() => session.close());
  expect(await other(["-s=login", "fill-secret", "e1"], { secret: "correct horse" })).toMatchObject({ status: 0, stdout: "filled\n" });
  const size = 64 * 1024 * 1024;
  await writeFile(join(home, ".rechrome", "output", "big.bin"), new Uint8Array(size));
  const file = (await fetch(`http://127.0.0.1:${port}/files/big.bin`, { headers: { authorization: `Bearer ${"k".repeat(24)}` } })).body!.getReader();
  let received = (await file.read()).value!.length;
  isBusy = false;
  await others;
  await Bun.sleep(8000);
  expect(await said()).not.toContain("restarting to run");
  for (let part = await file.read(); !part.done; part = await file.read()) received += part.value.length;
  expect(received).toBe(size);
  await Bun.sleep(7000);
  expect(await said()).not.toContain("restarting to run");
  session.close();
  await rm(socket, { force: true });
  await until("the daemon says it restarts", async () => (await said()).includes("restarting to run rechrome 1.62.0 (this is 1.60.0)"));
  // The next one knows whose the sessions are.
  const { stdout: sessions } = await rech("session", "ls");
  expect(sessions).toContain("the other one");
  expect(sessions).not.toContain("before a restart");
  expect(await rech("tab-list")).toMatchObject({ code: 0, stdout: "ran tab-list\n" });
  expect(await ping()).toMatchObject({ version: "1.62.0" });
  expect(restarts).toBe(1);
  // The trial saw nothing of the user's.
  const trial = JSON.parse(await readFile(join(home, "trial.json"), "utf8")) as { home: string; sockets: string };
  expect(trial.home).toStartWith(join(realpathSync(home), "rech-trial-"));
  expect(trial.sockets).toBe(trial.home);
  expect(lastWords).toContain(`(this is 1.60.0): ${home}/oxmgr restart rechrome`);
  expect(existsSync(join(home, ".rechrome", "restarting"))).toBe(false);
}, 120_000);

test("a command waits while its daemon restarts, but not for one that should be back by now", async () => {
  const home = await mkdtemp(join(tmpdir(), "rech-restarting-")), note = join(home, ".rechrome", "restarting");
  await mkdir(join(home, ".rechrome"));
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = free.port;
  await free.stop(true);
  const rech = () => {
    const env = { PATH: process.env.PATH!, HOME: home, USERPROFILE: home, RECH_NO_CLIENT_DAEMON: "1", RECHROME_URL: `http://127.0.0.1:${port}/#key=k` };
    return Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "tab-list"], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  };
  await writeFile(note, "");
  const patient = rech();
  const said = patient.stderr.getReader();
  for (let text = ""; !text.includes("[rech] waiting for this machine's daemon, which is restarting\n");) {
    const { value, done } = await said.read();
    if (done) throw new Error(`it didn't wait: ${text}`);
    text += new TextDecoder().decode(value);
  }
  const daemon = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => Response.json({ status: 0, stdout: "answered\n", stderr: "", files: [] }) });
  await rm(note);
  expect(await patient.exited).toBe(0);
  expect(await new Response(patient.stdout).text()).toBe("answered\n");
  await daemon.stop(true);

  await writeFile(note, "");
  await utimes(note, new Date(), new Date(Date.now() - 46_000));
  const failing = rech();
  expect(await failing.exited).toBe(1);
  expect(await new Response(failing.stderr).text()).not.toContain("waiting for");
}, 60_000);

test("a command that was refused, because its daemon had just begun to restart, is sent again", async () => {
  const home = await mkdtemp(join(tmpdir(), "rech-refused-")), note = join(home, ".rechrome", "restarting");
  await mkdir(join(home, ".rechrome"));
  // Stands in for the helper that every command goes through (client-daemon.ts): it knows when the daemon goes away.
  const forwarded: string[] = [];
  const helper = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/__client_daemon") return Response.json({ ok: true, pid: process.pid });
      forwarded.push(JSON.parse((await req.json() as { body: string }).body).args.join(" "));
      if (forwarded.length > 1) return Response.json({ status: 0, stdout: "answered\n", stderr: "", files: [] });
      await writeFile(note, "");
      setTimeout(() => void rm(note), 500);
      return Response.json({ status: 1, stdout: "", stderr: '[rech] connection lost after dispatching non-idempotent command "click"; not replayed (connect ECONNREFUSED 127.0.0.1:9)\n', notReplayed: true }, { status: 502 });
    },
  });
  cleanups.push(() => helper.stop(true));
  await writeFile(join(home, ".rechrome", "client-daemon.json"), JSON.stringify({ pid: process.pid, key: "h", port: helper.port }));
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "click", "e1"], {
    cwd: home, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    env: { PATH: process.env.PATH!, HOME: home, USERPROFILE: home, RECHROME_URL: "http://127.0.0.1:9/#key=k" },
  });
  expect(await new Response(proc.stdout).text()).toBe("answered\n");
  expect(await proc.exited).toBe(0);
  expect(forwarded).toEqual(["click e1", "click e1"]);
}, 30_000);

test("an installed update is tried once, started when it is quiet, and not advertised when it fails", async () => {
  let installed: string | null = "1.9.0", quiet = false, broken = "";
  const did: string[] = [];
  const next = restartWhenQuiet({
    running: "1.10.0", installed: () => installed, isQuiet: () => quiet, everyMs: 20, log: line => did.push(line),
    trial: async version => { did.push(`try ${version}`); return broken || undefined; },
    restart: async version => { did.push(`start ${version}`); return undefined; },
  });
  const after = async (change: () => void, ms = 150) => { did.length = 0; change(); await Bun.sleep(ms); return [...new Set(did)]; };
  // An older or the same version, and a moment without any (the package manager is replacing it).
  for (const version of ["1.9.0", "1.10.0", null, "0.0.0-dev"]) {
    expect(await after(() => { installed = version; quiet = true; })).toEqual([]);
    expect(next()).toBeUndefined();
  }
  expect(await after(() => { installed = "1.11.0"; quiet = false; })).toEqual(["try 1.11.0"]);
  expect(did).toHaveLength(1);
  expect(next()).toBe("1.11.0");
  // Another one before it was quiet: that one then, after a trial of its own.
  expect(await after(() => { installed = "1.12.0"; })).toEqual(["try 1.12.0"]);
  expect((await after(() => { quiet = true; }))[0]).toBe("start 1.12.0");
  expect(await after(() => { broken = "it is broken"; installed = "1.13.0"; })).toEqual(["try 1.13.0", "rechrome 1.13.0 is installed, but this daemon goes on running 1.10.0: it is broken"]);
  expect(did).toHaveLength(2);
  expect(next()).toBeUndefined();
  // Tried again later, without another line in the log.
  expect(await after(() => {}, 1500)).toEqual(["try 1.13.0"]);
});
