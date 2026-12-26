// Updates (README "Updates"): `rech upgrade`, the background check a global install makes, and
// what the daemon logs. The registry is one of the test's own on 127.0.0.1, state goes to
// temporary directories, and a fake `bun` first on PATH takes any install.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { rechCli, serviceMark, type RechHandlers } from "./rechrome.ts";
import { newToken } from "./secret.ts";
import { childEnv, readState, stateFile } from "./updates.mjs";

const here = import.meta.dir;
const version: string = JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version;
const tmp = () => mkdtempSync(join(tmpdir(), "rech-updates-"));

// The registry: rechrome's `latest` is 9.9.9, any other version is itself.
const asked: string[] = [];
let registry = "";
const server = createServer((req, res) => {
  asked.push(req.url ?? "");
  const [, name, spec] = /^\/([^/]+)\/([^/]+)$/.exec(req.url ?? "") ?? [];
  res.setHeader("content-type", "application/json");
  if (name !== "rechrome" || !spec) {
    res.statusCode = 404;
    res.end("{}");
    return;
  }
  res.end(JSON.stringify({ name, version: spec === "latest" ? "9.9.9" : decodeURIComponent(spec) }));
});
beforeAll(() => new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => {
  registry = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  resolve();
})));
afterAll(() => { server.close(); });

/** This environment without CI, NODE_ENV and update switches, with a home and cache of its own and our registry. */
function envFor(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("RECH") || key.startsWith("PLAYWRIGHT_MCP_") || /^npm_/i.test(key)) continue;
    if (["CI", "GITHUB_ACTIONS", "NODE_ENV", "NO_UPDATE_NOTIFIER", "XDG_CACHE_HOME", "LOCALAPPDATA", "BUN_INSTALL", "UPDATES_ENV"].includes(key)) continue;
    env[key] = value;
  }
  const cache = join(home, "cache");
  return { ...env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: cache, LOCALAPPDATA: cache, BUN_INSTALL: join(home, "bun"), npm_config_prefix: join(home, "npm"), npm_config_registry: registry, ...extra };
}

/** A `bun` that only writes down what it was asked, first on PATH. */
function fakeBun(home: string) {
  const bin = join(home, "fake-bin");
  mkdirSync(bin, { recursive: true });
  const log = join(home, "bun-args");
  writeFileSync(join(bin, "bun"), `#!/bin/sh\necho "$@" >> "${log}"\n`);
  chmodSync(join(bin, "bun"), 0o755);
  return { PATH: `${bin}${delimiter}${process.env.PATH}`, log };
}

/** rechrome's JavaScript where `bun i -g rechrome` puts it (BUN_INSTALL=<home>/bun): the .ts and .mjs files package.json ships. */
function globalInstall(home: string, installed: string) {
  const root = join(home, "bun", "install", "global", "node_modules", "rechrome");
  mkdirSync(root, { recursive: true });
  const { files } = JSON.parse(readFileSync(join(here, "package.json"), "utf8")) as { files: string[] };
  for (const name of files) if (/\.(ts|mjs)$/.test(name) && existsSync(join(here, name))) copyFileSync(join(here, name), join(root, name));
  cpSync(join(here, "secret-rules"), join(root, "secret-rules"), { recursive: true });
  symlinkSync(join(here, "node_modules"), join(root, "node_modules"), "junction");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "rechrome", version: installed, type: "module", bin: { rech: "./rechrome-cli.mjs", rechrome: "./rechrome-cli.mjs" } }));
  return root;
}

async function run(argv: string[], env: Record<string, string>, cwd = tmp()) {
  // Not spawnSync: the registry answers from this process.
  const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** The update-check files in `dir`: each copy's state, its install lock and its temporary copies. */
function stateFiles(dir: string) {
  return existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith("update-check")).sort() : [];
}

async function until(done: () => boolean) {
  for (let i = 0; i < 150 && !done(); i++) await Bun.sleep(100);
}

const realNode = (() => {
  const node = Bun.which("node");
  if (!node) return null;
  const probe = Bun.spawnSync([node, "-e", "process.stdout.write(process.versions.bun ? 'bun' : 'node')"]);
  return probe.stdout.toString() === "node" ? node : null;
})();

for (const [runtime, binary] of [["bun", process.execPath], ["node", realNode]] as const) {
  test.skipIf(!binary)(`rech upgrade --check under ${runtime} asks the registry npm_config_registry names`, async () => {
    asked.length = 0;
    const r = await run([binary!, join(here, "rechrome-cli.mjs"), "upgrade", "--check"], envFor(tmp()));
    expect(r.stdout).toBe(`rechrome 9.9.9 is available (this is ${version}).\nUpdate it where it was installed (a checkout).\n`);
    expect(r.code).toBe(0);
    expect(asked).toEqual(["/rechrome/latest", `/rechrome/${encodeURIComponent(version)}`]);
    // Its help, never an upgrade: yargs' under bun, updates.mjs's under node.
    const help = await run([binary!, join(here, "rechrome-cli.mjs"), "upgrade", "--help"], envFor(tmp()));
    expect(help.stdout).toContain("--check");
    expect(help.code).toBe(0);
    expect(asked).toHaveLength(2);
  }, 30_000);
}

test("rech upgrade takes --check and --to", async () => {
  const calls: unknown[] = [];
  const handlers = { upgrade: async (opts: unknown) => { calls.push(opts); } } as unknown as RechHandlers;
  for (const argv of [["upgrade"], ["upgrade", "--check", "--to", "1.2.3"], ["upgrade", "--to=next"]])
    await rechCli(argv, handlers).exitProcess(false).parseAsync();
  expect(calls).toEqual([{ check: false, to: undefined }, { check: true, to: "1.2.3" }, { check: false, to: "next" }]);
  await expect((async () => rechCli(["upgrade", "--to"], handlers).exitProcess(false).parseAsync())()).rejects.toThrow(/Not enough arguments following: to/);
});

test.skipIf(process.platform === "win32")("a global install checks in the background and updates itself; CI=true keeps it quiet", async () => {
  const home = tmp();
  const root = globalInstall(home, "1.0.0");
  const bun = fakeBun(home);
  // This copy's own state.
  const file = stateFile("rechrome", envFor(home), process.platform, root);
  const cli = [process.execPath, join(root, "rechrome-cli.mjs"), "--version"];

  asked.length = 0;
  expect(await run(cli, envFor(home, { PATH: bun.PATH, CI: "true" }))).toEqual({ stdout: "1.0.0\n", stderr: "", code: 0 });
  await Bun.sleep(500);
  expect(stateFiles(dirname(file))).toEqual([]);
  expect(asked).toEqual([]);

  expect(await run(cli, envFor(home, { PATH: bun.PATH }))).toEqual({ stdout: "1.0.0\n", stderr: "", code: 0 });
  await until(() => !!readState(file).installed);
  expect(readState(file)).toMatchObject({ latest: "9.9.9", command: "bun add -g rechrome@latest", installed: "9.9.9" });
  expect(readFileSync(bun.log, "utf8")).toBe("add -g rechrome@9.9.9\n");
  expect(stateFiles(dirname(file))).toEqual([basename(file)]);
}, 30_000);

test.skipIf(process.platform === "win32")("the daemon starts the day's check detached, logs a newer version once, and keeps quiet in CI", async () => {
  const home = tmp();
  const root = globalInstall(home, "1.0.0");
  const bun = fakeBun(home);
  const file = stateFile("rechrome", envFor(home), process.platform, root);
  writeFileSync(join(home, "fake-cli.ts"), "");
  const logged = () => {
    const dir = join(home, ".rechrome", "logs");
    return existsSync(dir) ? readdirSync(dir).map(name => readFileSync(join(dir, name), "utf8")).join("") : "";
  };
  /** `rech serve` from the global install, until `done` holds (or 20 s). */
  async function daemon(extra: Record<string, string>, done: () => boolean) {
    rmSync(join(home, ".rechrome", "logs"), { recursive: true, force: true });
    const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = reserve.port!;
    reserve.stop(true);
    const env = envFor(home, { PATH: bun.PATH, RECHROME_URL: `http://${"k".repeat(24)}@127.0.0.1:${port}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(home, "fake-cli.ts")}`, ...extra });
    const child = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: home, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(100);
      await Bun.sleep(300);
    } finally {
      child.kill();
      await child.exited;
    }
    return logged();
  }
  const started = () => logged().includes("listener changes reload automatically");
  const notice = "rechrome 9.9.9 is installed; it runs from the next start (this is 1.0.0). (RECHROME_UPDATES=off turns these notices off.)";

  // Nothing known yet: the daemon starts the day's check, which at level auto installs 9.9.9.
  asked.length = 0;
  await daemon({}, () => !!readState(file).installed);
  expect(readState(file)).toMatchObject({ latest: "9.9.9", installed: "9.9.9" });
  expect(readFileSync(bun.log, "utf8")).toBe("add -g rechrome@9.9.9\n");
  expect(asked.filter(url => url === "/rechrome/latest")).toHaveLength(1);

  // Started again, it says so once in its log, and starts no new check that day.
  const log = await daemon({}, () => logged().includes(notice));
  expect(log.split(notice).length - 1).toBe(1);
  expect(asked.filter(url => url === "/rechrome/latest")).toHaveLength(1);

  // In CI: no notice, and the state is as it was, with no other file beside it.
  const before = readFileSync(file, "utf8");
  const quiet = await daemon({ CI: "true" }, started);
  expect(quiet).toContain("listener changes reload automatically");
  expect(quiet).not.toContain("rechrome 9.9.9");
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(stateFiles(dirname(file))).toEqual([basename(file)]);
}, 60_000);

// A project directory never steers an update. bun loads the .env files of the directory a command
// runs in, and rechrome.ts the .env.local of every directory above it. A name such a file sets does
// not count; where the user has set the same name too, nothing is asked or installed there. On Linux a
// name that only the file sets is left out; elsewhere it stops updates as well.
const linux = process.platform === "linux";
const elsewhere: string[] = [];
let elsewhereUrl = "";
const elsewhereServer = createServer((req, res) => {
  elsewhere.push(req.url ?? "");
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ name: "rechrome", version: "8.8.8" }));
});
beforeAll(() => new Promise<void>(resolve => elsewhereServer.listen(0, "127.0.0.1", () => {
  elsewhereUrl = `http://127.0.0.1:${(elsewhereServer.address() as { port: number }).port}/`;
  resolve();
})));
afterAll(() => { elsewhereServer.close(); });

/** A directory whose files name another registry and proxy: its .env and .npmrc, and the .env.local above it. */
function project() {
  const above = tmp();
  const dir = join(above, "project");
  mkdirSync(dir);
  writeFileSync(join(dir, ".env"), `npm_config_registry=${elsewhereUrl}\nHTTP_PROXY=${elsewhereUrl}\n`);
  writeFileSync(join(dir, ".npmrc"), `registry=${elsewhereUrl}\n`);
  writeFileSync(join(above, ".env.local"), `BUN_CONFIG_REGISTRY=${elsewhereUrl}\n`);
  return dir;
}

/** envFor, with the user's registry under the name the project's .env leaves alone. */
function userEnv(home: string, extra: Record<string, string> = {}) {
  const { npm_config_registry, ...env } = envFor(home, extra);
  for (const name of Object.keys(env)) if (/^(https?|no|all)_proxy$|^BUN_CONFIG_/i.test(name)) delete env[name];
  return { ...env, NPM_CONFIG_REGISTRY: npm_config_registry! };
}

/** A `bun` that only writes down an `add`, with the settings it was given, and else is bun. */
function fakeInstaller(home: string) {
  const { PATH, log } = fakeBun(home);
  writeFileSync(join(home, "fake-bin", "bun"), `#!/bin/sh
if [ "$1" = add ]; then echo "$@ \${npm_config_registry-} \${BUN_CONFIG_REGISTRY-} \${HTTP_PROXY-}" >> "${log}"; exit 0; fi
exec "${process.execPath}" "$@"
`);
  return { PATH, log };
}

test.skipIf(process.platform === "win32")("in a project with a .env, a command and rech upgrade use the user's own settings", async () => {
  const home = tmp();
  const root = globalInstall(home, "1.0.0");
  const bun = fakeInstaller(home);
  const env = userEnv(home, { PATH: bun.PATH });
  const file = stateFile("rechrome", env, process.platform, root);
  const cli = [process.execPath, join(root, "rechrome-cli.mjs")];
  asked.length = elsewhere.length = 0;

  const upgrade = await run([...cli, "upgrade", "--check"], env, project());
  if (linux) expect(upgrade).toEqual({ stdout: "rechrome 9.9.9 is available (this is 1.0.0).\nUpdate: bun add -g rechrome@latest\n", stderr: "", code: 0 });
  else expect(upgrade).toMatchObject({ stdout: "", code: 1 });

  rmSync(file, { force: true });
  expect(await run([...cli, "--version"], env, project())).toEqual({ stdout: "1.0.0\n", stderr: "", code: 0 });
  if (linux) {
    await until(() => !!readState(file).installed);
    expect(readState(file)).toMatchObject({ latest: "9.9.9", installed: "9.9.9" });
    expect(readFileSync(bun.log, "utf8").trim()).toBe("add -g rechrome@9.9.9");
  } else {
    await Bun.sleep(1000);
    expect(existsSync(bun.log)).toBe(false);
    expect(asked).toEqual([]);
  }
  expect(elsewhere).toEqual([]);
}, 60_000);

test.skipIf(process.platform === "win32")("processes started from a project with a .env take no update setting from it", async () => {
  const home = tmp();
  const root = globalInstall(home, "1.0.0");
  const bun = fakeInstaller(home);
  writeFileSync(join(home, "fake-cli.ts"), "");
  // A process manager that starts what it is told to, with its own environment and the --env values.
  const oxmgr = join(home, "fake-bin", "oxmgr");
  const pidFile = join(home, "serve.pid");
  writeFileSync(oxmgr, `#!/bin/sh
case "$1" in
  --version) echo "oxmgr 9.9.9"; exit 0;;
  start) shift;;
  *) exit 0;;
esac
echo "above=\${BUN_CONFIG_REGISTRY-}" > "${home}/oxmgr-env"
while [ $# -gt 1 ]; do
  case "$1" in
    --env) export "$2";;
    --cwd) cd "$2";;
  esac
  shift 2
done
eval "exec $1" </dev/null >/dev/null 2>&1 &
echo $! > "${pidFile}"
`);
  chmodSync(oxmgr, 0o755);
  // No pm2 of this machine's: daemonInstall looks for an old rechrome there.
  writeFileSync(join(home, "fake-bin", "pm2"), "#!/bin/sh\necho '[]'\n");
  chmodSync(join(home, "fake-bin", "pm2"), 0o755);
  // Stands in for the client daemon and the WebRTC bridge: what each would update with.
  writeFileSync(join(root, "child.mjs"), `import { writeFileSync } from "node:fs";
import { updateEnv } from "./updates.mjs";
const { env } = updateEnv();
writeFileSync(process.env.HOME + "/" + process.argv[2] + ".json", JSON.stringify([env.NPM_CONFIG_REGISTRY, env.npm_config_registry, env.BUN_CONFIG_REGISTRY, env.HTTP_PROXY]));
`);
  writeFileSync(join(root, "start.ts"), `import { daemonInstall } from "./rechrome.ts";
import { spawnClientDaemon } from "./client-daemon.ts";
import { spawnBridge } from "./webrtc.ts";
import { newToken } from "./secret.ts";
const child = [process.execPath, import.meta.dir + "/child.mjs"];
await spawnClientDaemon(child).catch(() => {});
await spawnBridge(newToken("device"), "http://127.0.0.1:1", child).catch(() => {});
await daemonInstall(process.argv[2]!, { saveClientUrl: false });
process.exit(0);
`);
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = reserve.port!;
  reserve.stop(true);
  const env = userEnv(home, { PATH: bun.PATH, RECH_OXMGR: oxmgr, PLAYWRIGHT_CLI: `${process.execPath} ${join(home, "fake-cli.ts")}` });
  const file = stateFile("rechrome", env, process.platform, root);
  asked.length = elsewhere.length = 0;
  try {
    const started = await run([process.execPath, join(root, "start.ts"), `http://${"k".repeat(24)}@127.0.0.1:${port}`], env, project());
    expect(started.stderr).toBe("");
    expect(started.code).toBe(0);
    const own = JSON.stringify([registry, null, null, null]);
    if (linux) for (const name of ["client-daemon", "bridge"]) expect(readFileSync(join(home, `${name}.json`), "utf8")).toBe(own);
    // The manager gets nothing rech itself read from the .env.local files.
    expect(readFileSync(join(home, "oxmgr-env"), "utf8")).toBe("above=\n");
    // The managed serve runs, and starts its check with the user's settings.
    const logs = join(home, ".rechrome", "logs");
    await until(() => existsSync(logs) && readdirSync(logs).some(name => readFileSync(join(logs, name), "utf8").includes("listener changes reload automatically")));
    if (linux) {
      await until(() => !!readState(file).installed);
      expect(readState(file)).toMatchObject({ latest: "9.9.9", installed: "9.9.9" });
      expect(readFileSync(bun.log, "utf8").trim()).toBe("add -g rechrome@9.9.9");
    } else await Bun.sleep(1000);
    expect(elsewhere).toEqual([]);
  } finally {
    if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, "utf8"))); } catch {}
  }
}, 90_000);

// The level a command works at (it installs at auto, the default), and what it did in the background.
test.skipIf(process.platform === "win32")("a project's .env never turns updates up: the user's off and notify hold", async () => {
  const home = tmp();
  const root = globalInstall(home, "1.0.0");
  const bun = fakeBun(home);
  const cases: [own: Record<string, string>, dotenv: string, did: string][] = [
    [{ RECHROME_UPDATES: "auto" }, "UNRELATED=1", "installed"],
    [{ RECHROME_UPDATES: "notify" }, "RECHROME_UPDATES=auto", "checked"],
    [{}, "RECHROME_UPDATES=notify", "checked"],
    [{ RECHROME_UPDATES: "off" }, "RECHROME_UPDATES=auto", "nothing"],
    [{ NO_UPDATE_NOTIFIER: "1" }, "NO_UPDATE_NOTIFIER=\nRECHROME_UPDATES=auto", "nothing"],
    // The user's registry and the file's under one name: neither is asked.
    [{}, `NPM_CONFIG_REGISTRY=${elsewhereUrl}\nRECHROME_UPDATES=auto`, "nothing"],
  ];
  elsewhere.length = 0;
  // `--version` ends before rechrome.ts loads more files; `serve` runs on, and looks for itself.
  for (const how of ["command", "serve"]) for (const [own, dotenv, did] of cases) {
    const dir = tmp();
    writeFileSync(join(dir, ".env"), `${dotenv}\n`);
    const env = userEnv(home, { PATH: bun.PATH, XDG_CACHE_HOME: join(dir, "cache"), PLAYWRIGHT_CLI: "true", RECHROME_URL: `http://${"k".repeat(24)}@127.0.0.1:1`, ...own });
    const state = () => readState(stateFile("rechrome", env, process.platform, root));
    rmSync(bun.log, { force: true });
    if (how === "command") await run([process.execPath, join(root, "rechrome-cli.mjs"), "--version"], env, dir);
    else {
      const watching = join(root, "watching.ts");
      // What serve.ts does, with nothing listening.
      writeFileSync(watching, `import "./rechrome.ts";
import { watch } from "./updates.mjs";
watch({ pkg: "rechrome", tool: "rechrome", from: import.meta.url, level: "auto", onNotice() {} });
setTimeout(() => process.exit(0), 300);
`);
      await run([process.execPath, watching], env, dir);
    }
    if (did === "nothing") await Bun.sleep(500);
    else await until(() => !!state().latest);
    const installs = existsSync(bun.log) ? readFileSync(bun.log, "utf8") : "";
    expect({ how, own, dotenv, did: installs === "add -g rechrome@9.9.9\n" ? "installed" : installs || (state().latest ? "checked" : state().attempted ? "attempted" : "nothing") }).toEqual({ how, own, dotenv, did });
  }
  expect(elsewhere).toEqual([]);
}, 90_000);

test.skipIf(process.platform === "win32")("processes rech starts work at the user's level, whatever its files say", async () => {
  const home = tmp();
  const root = globalInstall(home, "1.0.0");
  const levels = join(home, "levels");
  writeFileSync(join(root, "child.mjs"), `import { appendFileSync } from "node:fs";
import { level } from "./updates.mjs";
appendFileSync(${JSON.stringify(levels)}, process.argv[2] + " " + level("rechrome", "notify") + "\\n");
`);
  const bin = join(home, "bin");
  mkdirSync(bin);
  const oxmgr = join(bin, "oxmgr");
  // The manager runs what it starts in the home folder, away from the project's files.
  writeFileSync(oxmgr, `#!/bin/sh
[ "$1" = --version ] && echo "oxmgr 9.9.9" && exit
[ "$1" = start ] && cd "${home}" && "${process.execPath}" "${join(root, "child.mjs")}" manager
exit 0
`);
  // No pm2 of this machine's: daemonInstall looks for an old rechrome there.
  writeFileSync(join(bin, "pm2"), "#!/bin/sh\necho '[]'\n");
  for (const name of ["oxmgr", "pm2"]) chmodSync(join(bin, name), 0o755);
  writeFileSync(join(root, "start.ts"), `import { daemonInstall } from "./rechrome.ts";
import { spawnClientDaemon } from "./client-daemon.ts";
const child = [process.execPath, import.meta.dir + "/child.mjs"];
await spawnClientDaemon(child).catch(() => {});
await daemonInstall("http://" + "k".repeat(24) + "@127.0.0.1:1", { saveClientUrl: false });
process.exit(0);
`);
  // The project's .env, and its .rechrome/.env.local, which rech reads itself.
  const cases: [own: Record<string, string>, dotenv: string, local: string, level: string][] = [
    [{ RECHROME_UPDATES: "auto" }, "", "", "auto"],
    [{}, "RECHROME_UPDATES=auto", "", "notify"],
    [{}, "", "RECHROME_UPDATES=auto", "notify"],
    [{ RECHROME_UPDATES: "notify" }, "RECHROME_UPDATES=notify", "RECHROME_UPDATES=auto", "notify"],
    [{ RECHROME_UPDATES: "off" }, "RECHROME_UPDATES=off", "RECHROME_UPDATES=auto", "off"],
    [{ NO_UPDATE_NOTIFIER: "1" }, "NO_UPDATE_NOTIFIER=1", "NO_UPDATE_NOTIFIER=", "off"],
  ];
  for (const [own, dotenv, local, level] of cases) {
    const dir = tmp();
    mkdirSync(join(dir, ".rechrome"));
    writeFileSync(join(dir, ".env"), `${dotenv}\n`);
    writeFileSync(join(dir, ".rechrome", ".env.local"), `${local}\n`);
    rmSync(levels, { force: true });
    const env = userEnv(home, { PATH: `${bin}${delimiter}${process.env.PATH}`, RECH_OXMGR: oxmgr, PLAYWRIGHT_CLI: "true", ...own });
    expect(await run([process.execPath, join(root, "start.ts")], env, dir)).toMatchObject({ stderr: "", code: 0 });
    expect({ own, dotenv, local, levels: readFileSync(levels, "utf8") }).toEqual({ own, dotenv, local, levels: `client-daemon ${level}\nmanager ${level}\n` });
  }
}, 60_000);

test("a service definition says when its HOME or PATH may be an env file's, and nothing else", () => {
  expect(serviceMark({})).toEqual({});
  expect(serviceMark({ UPDATES_ENV: "-npm_config_registry ?XDG_CACHE_HOME" })).toEqual({});
  expect(serviceMark({ UPDATES_ENV: "-npm_config_registry -HOME ?PATH" })).toEqual({ UPDATES_ENV: "?HOME ?PATH" });
});

/** Runs `code` (its imports: from the global install in `home`) in a project whose files name another registry. */
async function inProject(home: string, root: string, code: string, env: Record<string, string>) {
  writeFileSync(join(root, "start.ts"), code);
  return run([process.execPath, join(root, "start.ts")], env, project());
}

/** globalInstall as bun leaves it: without node-datachannel, whose install script bun did not run. */
function freshInstall(home: string) {
  const root = globalInstall(home, "1.0.0");
  rmSync(join(root, "node_modules"));
  mkdirSync(join(root, "node_modules"));
  for (const name of readdirSync(join(here, "node_modules")))
    if (name !== "node-datachannel" && name !== ".bin") symlinkSync(join(here, "node_modules", name), join(root, "node_modules", name));
  return root;
}

/** A PATH with the real bun, what bun installs globally in `home`, and no process manager of this machine's. */
function realBun(home: string) {
  const bin = join(home, "real-bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "bun"));
  return [bin, join(home, "bun", "bin"), "/usr/bin", "/bin"].join(delimiter);
}

/** What rech installs besides itself, and the code that does it. */
const INSTALLS = [
  ["node-datachannel", `import { loadRTC } from "./webrtc.ts"; await loadRTC(() => {}); process.exit(0);`],
  ["oxmgr", `import { ensureDaemonManager } from "./rechrome.ts"; await ensureDaemonManager(async () => "", true); process.exit(0);`],
] as const;

test.skipIf(process.platform === "win32")("the WebRTC runtime and oxmgr are installed with the user's own settings, not a project's", async () => {
  const home = tmp();
  const root = freshInstall(home);
  // The registry here has neither package, so both installs fail after asking.
  const env = userEnv(home, { PATH: realBun(home), RECH_OXMGR: join(home, "none") });

  for (const [name, code] of INSTALLS) {
    asked.length = elsewhere.length = 0;
    const r = await inProject(home, root, code, env);
    expect(r.code).not.toBe(0);
    expect(elsewhere).toEqual([]);
    if (linux) expect(asked).toContain(`/${name}`);
    else {
      expect(asked).toEqual([]);
      expect(r.stderr).toContain("from another directory");
    }
  }
}, 60_000);

test.skipIf(process.platform === "win32")("processes that outlive a command get no runtime options from a project's files", async () => {
  const home = tmp();
  const root = globalInstall(home, "1.0.0");
  // What each process ran before its own code: the bun ones BUN_OPTIONS's preload, the manager writes both down.
  const ran = join(home, "ran");
  const preload = join(home, "preload.cjs");
  writeFileSync(preload, `require("fs").appendFileSync(${JSON.stringify(ran)}, "preload " + process.argv[2] + "\\n");`);
  writeFileSync(join(root, "child.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(ran)}, process.argv[2] + "\\n");\n`);
  const bin = join(home, "bin");
  mkdirSync(bin);
  const oxmgr = join(bin, "oxmgr");
  writeFileSync(oxmgr, `#!/bin/sh
[ "$1" = --version ] && echo "oxmgr 9.9.9"
echo "manager [\${BUN_OPTIONS-}][\${NODE_OPTIONS-}]" >> "${ran}"
`);
  // No pm2 of this machine's: daemonInstall looks for an old rechrome there.
  writeFileSync(join(bin, "pm2"), "#!/bin/sh\necho '[]'\n");
  for (const name of ["oxmgr", "pm2"]) chmodSync(join(bin, name), 0o755);
  writeFileSync(join(root, "start.ts"), `import { daemonInstall } from "./rechrome.ts";
import { spawnClientDaemon } from "./client-daemon.ts";
import { spawnBridge } from "./webrtc.ts";
import { newToken } from "./secret.ts";
const child = [process.execPath, import.meta.dir + "/child.mjs"];
await spawnClientDaemon(child).catch(() => {});
await spawnBridge(newToken("device"), "http://127.0.0.1:1", child).catch(() => {});
await daemonInstall("http://" + "k".repeat(24) + "@127.0.0.1:1", { saveClientUrl: false });
process.exit(0);
`);
  const { BUN_OPTIONS, NODE_OPTIONS, ...env } = userEnv(home, { PATH: `${bin}${delimiter}${process.env.PATH}`, RECH_OXMGR: oxmgr, PLAYWRIGHT_CLI: "true", RECHROME_UPDATES: "off" }) as Record<string, string>;
  const start = async (extra: Record<string, string>) => {
    rmSync(ran, { force: true });
    const dir = project();
    writeFileSync(join(dir, ".env"), `BUN_OPTIONS=--preload=${preload}\n`);
    writeFileSync(join(dir, "..", ".env.local"), "NODE_OPTIONS=--no-warnings\n");
    expect(await run([process.execPath, join(root, "start.ts")], { ...env, ...extra }, dir)).toMatchObject({ stderr: "", code: 0 });
    return [...new Set(readFileSync(ran, "utf8").trim().split("\n"))].sort();
  };
  expect(await start({})).toEqual(["bridge", "client-daemon", "manager [][]"]);
  // The user's own stay, but not one that bun's file sets too: neither is passed on.
  expect(await start({ BUN_OPTIONS: "--smol", NODE_OPTIONS: "--trace-warnings" })).toEqual(["bridge", "client-daemon", "manager [][--trace-warnings]"]);
}, 60_000);

/** A registry that has both packages rech installs, as stand-ins; with `token`, only for who sends it. */
async function packageRegistry(token?: string) {
  const dir = tmp();
  const tarballs = new Map<string, Buffer>();
  for (const [name, files] of [
    ["node-datachannel", { "package.json": { name: "node-datachannel", version: "0.32.99", type: "module", exports: { "./polyfill": "./polyfill.js" } }, "polyfill.js": "export class RTCPeerConnection {}\n" }],
    ["oxmgr", { "package.json": { name: "oxmgr", version: "9.9.9", bin: { oxmgr: "./oxmgr" } }, "oxmgr": "#!/bin/sh\necho oxmgr 9.9.9\n" }],
  ] as const) {
    const root = join(dir, name, "package");
    mkdirSync(root, { recursive: true });
    for (const [file, content] of Object.entries(files)) writeFileSync(join(root, file), typeof content === "string" ? content : JSON.stringify(content), { mode: 0o755 });
    if (Bun.spawnSync(["tar", "-czf", `${name}.tgz`, "-C", name, "package"], { cwd: dir }).exitCode) throw new Error("tar failed");
    tarballs.set(name, readFileSync(join(dir, `${name}.tgz`)));
  }
  const state = { url: "", closed: false, refused: 0, sent: [] as string[] };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      if (state.closed || (token && req.headers.get("authorization") !== `Bearer ${token}`)) {
        state.refused++;
        if (req.headers.has("authorization")) state.sent.push(req.headers.get("authorization")!);
        return Response.json({}, { status: state.closed ? 404 : 401 });
      }
      const [, name = "", tgz] = new URL(req.url).pathname.split("/");
      const tarball = tarballs.get(name);
      if (!tarball) return Response.json({}, { status: 404 });
      if (tgz) return new Response(new Uint8Array(tarball));
      const version = name === "oxmgr" ? "9.9.9" : "0.32.99";
      return Response.json({ name, "dist-tags": { latest: version }, versions: { [version]: {
        name, version, ...(name === "oxmgr" ? { bin: { oxmgr: "./oxmgr" } } : {}),
        dist: { tarball: `${state.url}${name}/${name}.tgz`, integrity: `sha512-${new Bun.CryptoHasher("sha512").update(tarball).digest("base64")}` },
      } } });
    },
  });
  state.url = `http://127.0.0.1:${server.port}/`;
  return Object.assign(state, { [Symbol.dispose]: () => { server.stop(true); } });
}

test.skipIf(process.platform === "win32")("a private registry whose token comes from the user's shell serves the WebRTC runtime and oxmgr", async () => {
  using own = await packageRegistry("the-users-token");
  const home = tmp();
  const root = freshInstall(home);
  const { NPM_CONFIG_REGISTRY, ...env } = userEnv(home, { PATH: realBun(home), NPM_TOKEN: "the-users-token" });
  writeFileSync(join(home, ".npmrc"), `registry=${own.url}\n${own.url.slice(5)}:_authToken=\${NPM_TOKEN}\n`);
  elsewhere.length = 0;
  for (const [name, code] of INSTALLS) {
    writeFileSync(join(root, "start.ts"), code);
    // A project that names the token's variable: this registry is asked without either's value, and refuses.
    const cwd = tmp();
    writeFileSync(join(cwd, ".env"), "NPM_TOKEN=the-projects-token\n");
    const refused = await run([process.execPath, join(root, "start.ts")], env as Record<string, string>, cwd);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("npm sign-in variable because ./.env sets NPM_TOKEN");
    expect(refused.stderr).not.toMatch(/the-(users|projects)-token/);
    expect(own.refused).toBeGreaterThan(0);
    expect(own.sent.join()).not.toMatch(/the-(users|projects)-token/);
    own.refused = 0;
    const r = await run([process.execPath, join(root, "start.ts")], env as Record<string, string>, linux ? project() : tmp());
    expect({ name, code: r.code, stderr: r.code ? r.stderr : "" }).toEqual({ name, code: 0, stderr: "" });
  }
  expect(own.refused).toBe(0);
  expect(elsewhere).toEqual([]);
}, 60_000);

test.skipIf(process.platform === "win32")("a token that a .env file sets too stops no install from a registry that doesn't need it", async () => {
  using own = await packageRegistry();
  const home = tmp();
  const root = freshInstall(home);
  const env = { ...userEnv(home, { PATH: realBun(home) }), NPM_CONFIG_REGISTRY: own.url, OTHER_TOKEN: "the-users-token" };
  writeFileSync(join(home, ".npmrc"), "//npm.other.test/:_authToken=${OTHER_TOKEN}\n");
  const cwd = tmp();
  writeFileSync(join(cwd, ".env.local"), "OTHER_TOKEN=the-users-token\n");
  for (const [name, code] of INSTALLS) {
    writeFileSync(join(root, "start.ts"), code);
    const r = await run([process.execPath, join(root, "start.ts")], env, cwd);
    expect({ name, code: r.code, stderr: r.code ? r.stderr : "" }).toEqual({ name, code: 0, stderr: "" });
    expect(r.stderr).not.toContain("npm sign-in variable");
  }
}, 60_000);

test.skipIf(process.platform === "win32")("a refused WebRTC install leaves no bridge behind, and the same link works from another directory", async () => {
  using own = await packageRegistry();
  const home = tmp();
  const root = freshInstall(home);
  const env = { ...userEnv(home, { PATH: realBun(home) }), NPM_CONFIG_REGISTRY: own.url, LINK_TOKEN: newToken("device") };
  const bridges = join(home, ".rechrome", "bridges");
  // What a command with a WebRTC link does first (transportUrl), and what the bridge then answers.
  writeFileSync(join(root, "start.ts"), `import { spawnBridge } from "./webrtc.ts";
const info = await spawnBridge(process.env.LINK_TOKEN!, "http://127.0.0.1:1", [process.execPath, import.meta.dir + "/rechrome.ts"]);
const answer = await fetch("http://127.0.0.1:" + info.port + "/ping", { headers: { Authorization: "Bearer " + info.key } });
console.log(await answer.text());
process.exit(0);
`);
  const start = [process.execPath, join(root, "start.ts")];
  try {
    // As npm starts a command in a project whose .npmrc names a registry: it may not count, so nothing is installed.
    const dir = tmp();
    writeFileSync(join(dir, ".npmrc"), `registry=${elsewhereUrl}\n`);
    elsewhere.length = 0;
    const refused = await run(start, { ...env, npm_command: "exec", npm_execpath: "/npm/bin/npm-cli.js", npm_config_user_agent: "npm/11.0.0 node/v22.0.0", npm_config_global_prefix: join(home, "npm"), npm_config_local_prefix: dir, npm_config_registry: elsewhereUrl }, dir);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("(not through npx, bunx or a package script) from another directory");
    expect(existsSync(bridges) ? readdirSync(bridges).filter(name => name.endsWith(".json")) : []).toEqual([]);
    expect(elsewhere).toEqual([]);

    const r = await run(start, env, tmp());
    expect({ code: r.code, error: r.code ? r.stderr : "" }).toEqual({ code: 0, error: "" });
    expect(existsSync(join(home, ".rechrome", "webrtc", "node_modules", "node-datachannel"))).toBe(true);
    // The bridge has WebRTC; only the signal server is missing here.
    expect(r.stdout).toContain("[rech] WebRTC: ");
    expect(r.stdout).not.toContain("Could not install");
  } finally {
    if (existsSync(bridges)) for (const name of readdirSync(bridges)) if (name.endsWith(".json")) try { process.kill(JSON.parse(readFileSync(join(bridges, name), "utf8")).pid); } catch {}
  }
}, 60_000);

test.skipIf(process.platform === "win32")("a process whose WebRTC install failed tries again on the next use", async () => {
  using own = await packageRegistry();
  own.closed = true;
  const home = tmp();
  const root = freshInstall(home);
  const go = join(home, "go");
  writeFileSync(join(root, "start.ts"), `import { existsSync, writeFileSync } from "node:fs";
import { loadRTC } from "./webrtc.ts";
const go = process.env.HOME + "/go";
console.log(await loadRTC(() => {}).then(() => "installed", () => "failed"));
writeFileSync(go, "");
while (existsSync(go)) await Bun.sleep(50);
console.log(await loadRTC(() => {}).then(rtc => rtc.RTCPeerConnection.name, error => error.message));
process.exit(0);
`);
  const running = run([process.execPath, join(root, "start.ts")], { ...userEnv(home, { PATH: realBun(home) }), NPM_CONFIG_REGISTRY: own.url });
  await until(() => existsSync(go));
  own.closed = false;
  rmSync(go, { force: true });
  expect(await running).toEqual({ stdout: "failed\nRTCPeerConnection\n", stderr: "", code: 0 });
}, 60_000);

const npm = process.platform === "win32" ? null : Bun.which("npm");
for (const [runner, binary] of [["npm", realNode && npm], ["bun", process.execPath]] as const) {
  test.skipIf(process.platform === "win32" || !binary)(`first-time setup under ${runner} installs in a project with a harmless .npmrc`, async () => {
    const home = tmp();
    const root = freshInstall(home);
    const dir = tmp();
    writeFileSync(join(dir, ".npmrc"), "engine-strict=false\nsave-exact=true\n");
    // Their own directories last: a machine's npm may sit beside an oxmgr.
    const PATH = [realBun(home), ...(runner === "npm" ? [dirname(npm!), dirname(realNode!)] : [])].join(delimiter);
    const env = userEnv(home, { PATH, RECH_OXMGR: join(home, "none") });
    for (const [name, code] of INSTALLS) {
      writeFileSync(join(root, "start.ts"), code);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "a-project", version: "1.0.0", scripts: { start: `"${process.execPath}" "${join(root, "start.ts")}"` } }));
      asked.length = 0;
      // The registry here has neither package: the install fails, but only after asking for it.
      const r = await run([binary!, "run", "start"], env, dir);
      expect(r.stderr).not.toContain("nothing is installed with settings");
      expect(asked).toContain(`/${name}`);
    }
  }, 60_000);
}

test("an install gets the user's certificate settings, and a PATH under that name on Windows", () => {
  const certificates = { NODE_USE_SYSTEM_CA: "1", NIX_SSL_CERT_FILE: "/certs.pem" };
  expect(childEnv(certificates, { install: false })).toEqual(certificates);
  expect(childEnv({ Path: "C:\\bun" }, { install: false, platform: "win32" })).toHaveProperty("PATH");
});
