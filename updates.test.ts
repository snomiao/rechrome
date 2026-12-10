// Updates (README "Updates"): `rech upgrade`, the background check a global install makes, and
// what the daemon logs. The registry is one of the test's own on 127.0.0.1, state goes to
// temporary directories, and a fake `bun` first on PATH takes any install.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { rechCli, type RechHandlers } from "./rechrome.ts";
import { pollUpdates } from "./serve.ts";
import { readState, stateFile, writeState } from "./updates.mjs";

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
    if (value === undefined || key.startsWith("RECH") || key.startsWith("PLAYWRIGHT_MCP_") || /^(npm|NPM)_CONFIG_/i.test(key)) continue;
    if (["CI", "GITHUB_ACTIONS", "NODE_ENV", "NO_UPDATE_NOTIFIER", "XDG_CACHE_HOME", "LOCALAPPDATA", "BUN_INSTALL"].includes(key)) continue;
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

async function run(argv: string[], env: Record<string, string>) {
  // Not spawnSync: the registry answers from this process.
  const proc = Bun.spawn(argv, { cwd: tmp(), env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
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
  const file = stateFile("rechrome", envFor(home));
  const cli = [process.execPath, join(root, "rechrome-cli.mjs"), "--version"];

  asked.length = 0;
  expect(await run(cli, envFor(home, { PATH: bun.PATH, CI: "true" }))).toEqual({ stdout: "1.0.0\n", stderr: "", code: 0 });
  await Bun.sleep(500);
  expect(existsSync(file)).toBe(false);
  expect(asked).toEqual([]);

  expect(await run(cli, envFor(home, { PATH: bun.PATH }))).toEqual({ stdout: "1.0.0\n", stderr: "", code: 0 });
  await until(() => !!readState(file).installed);
  expect(readState(file)).toMatchObject({ latest: "9.9.9", command: "bun add -g rechrome@latest", installed: "9.9.9" });
  expect(readFileSync(bun.log, "utf8")).toBe("add -g rechrome@9.9.9\n");
}, 30_000);

test.skipIf(process.platform === "win32")("the daemon starts the day's check when one is due, and says what it found", async () => {
  const home = tmp();
  const root = join(home, "bun", "install", "global", "node_modules", "rechrome");
  mkdirSync(root, { recursive: true });
  copyFileSync(join(here, "updates.mjs"), join(root, "updates.mjs"));
  const setVersion = (v: string) => writeFileSync(join(root, "package.json"), JSON.stringify({ name: "rechrome", version: v, bin: { rech: "./rechrome-cli.mjs" } }));
  setVersion("1.0.0");
  const env = envFor(home, { PATH: fakeBun(home).PATH, RECHROME_UPDATES: "notify" });
  const file = stateFile("rechrome", env);
  const tail = "\n(RECHROME_UPDATES=off turns these notices off.)";

  asked.length = 0;
  expect(pollUpdates(root, "1.0.0", env)).toBeNull(); // nothing known yet; the check starts
  await until(() => !!readState(file).checked);
  expect(asked).toContain("/rechrome/latest");
  expect(pollUpdates(root, "1.0.0", env)).toBe(`rechrome 9.9.9 is available (this is 1.0.0). Update: bun add -g rechrome@latest${tail}`);
  // The package was updated under the running daemon: it says so, and goes on running 1.0.0.
  setVersion("9.9.9");
  expect(pollUpdates(root, "1.0.0", env)).toBe(`rechrome 9.9.9 is installed; it runs from the next start (this is 1.0.0).${tail}`);
  expect(asked.filter(url => url === "/rechrome/latest")).toHaveLength(1); // one check a day

  expect(pollUpdates(root, "1.0.0", { ...env, RECHROME_UPDATES: "off" })).toBeNull();
  expect(pollUpdates(root, "1.0.0", { ...env, CI: "true" })).toBeNull();
  const checkout = envFor(tmp());
  writeState(stateFile("rechrome", checkout), { checked: String(Date.now()), latest: "9.9.9", command: "bun add -g rechrome@latest" });
  expect(pollUpdates(here, version, checkout)).toBeNull();
}, 30_000);
