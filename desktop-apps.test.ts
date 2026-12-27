import { afterAll, beforeAll, beforeEach, afterEach, expect, test } from "bun:test";
import { createHash } from "crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { desktopApps, fetchApp, fetchedApp, RELEASES, whyNotFetched, type DesktopApps } from "./desktop-apps.ts";
import { assetName, manifest, SOURCES, TARGETS } from "./scripts/desktop-apps.ts";

const posix = process.platform !== "win32";
const TAG = "desktop-2.1-abcdef0";
const program = Buffer.from('#!/bin/sh\necho "started $HOME" > "$HOME/started"\n');
const packed = Bun.gzipSync(program);
const file = { asset: "rechrome-settings-test.gz", sha256: createHash("sha256").update(packed).digest("hex"), size: packed.length };
const apps: DesktopApps = { tag: TAG, source: "", files: { "darwin-arm64": { "rechrome-settings": file, "rechrome-tray": file }, "win32-x64": { "rechrome-settings": file } } };

let server: ReturnType<typeof Bun.serve>;
let answer: () => Response | Promise<Response>;
let asked: string[];
let dir: string;
beforeAll(() => { server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { asked.push(new URL(request.url).pathname); return answer(); } }); });
afterAll(() => { server.stop(true); });
beforeEach(() => { asked = []; answer = () => new Response(packed); dir = mkdtempSync(join(tmpdir(), "rech-apps-")); });
afterEach(() => { chmodSync(dir, 0o755); rmSync(dir, { recursive: true, force: true }); });

const said: string[] = [];
const options = (more = {}) => ({ apps, platform: "darwin-arm64", base: `http://127.0.0.1:${server.port}/dl`, say: (line: string) => { said.push(line); }, ...more });
const everything = () => readdirSync(dir, { recursive: true }).map(String);
/** Fails with this message, and leaves no file behind. */
async function fails(message: RegExp, more = {}) {
  const error = await fetchApp("rechrome-settings", dir, options(more)).then(() => undefined, e => e as Error);
  expect(error?.message).toMatch(message);
  expect(everything().filter(path => path !== TAG)).toEqual([]);
}

test("a program is fetched once, says so with its size, and is there without a network afterwards", async () => {
  said.length = 0;
  expect(fetchedApp("rechrome-settings", dir, options())).toBeUndefined();
  const path = await fetchApp("rechrome-settings", dir, options());
  expect(path).toBe(join(dir, TAG, "rechrome-settings"));
  expect(readFileSync(path)).toEqual(program);
  if (posix) expect(statSync(path).mode & 0o777 & 0o111).toBe(0o111 & ~process.umask());
  expect(asked).toEqual([`/dl/${TAG}/${file.asset}`]);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("settings window (0.0 MB)");
  expect(fetchedApp("rechrome-settings", dir, options({ base: "http://127.0.0.1:1" }))).toBe(path);
  expect(readdirSync(join(dir, TAG))).toEqual(["rechrome-settings"]);
});

test("Windows' programs end in .exe", async () => {
  expect(await fetchApp("rechrome-settings", dir, options({ platform: "win32-x64" }))).toBe(join(dir, TAG, "rechrome-settings.exe"));
});

test("a wrong checksum, a missing file and a wrong size install nothing", async () => {
  const other = Buffer.from(packed); other[other.length - 1]! ^= 1;
  answer = () => new Response(other);
  await fails(/checksum is wrong.*Nothing was installed/);
  answer = () => new Response("Not Found", { status: 404 });
  await fails(/server answered 404/);
  answer = () => new Response(Buffer.concat([packed, Buffer.alloc(10)]));
  await fails(/more came than/);
  answer = () => new Response(packed.subarray(0, 20));
  await fails(/only 20 of \d+ bytes came/);
});

test("an endless answer is cut off, and one that stops doesn't hang", async () => {
  answer = () => new Response(new ReadableStream({ async pull(c) { c.enqueue(new Uint8Array(4096)); await Bun.sleep(1); } }));
  await fails(/more came than/);
  answer = () => new Response(new ReadableStream({ async start(c) { c.enqueue(packed.subarray(0, 5)); } }));
  await fails(/nothing came for 0.3 s/, { silenceMs: 300 });
});

test("offline", async () => {
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = closed;
  await closed.stop(true);
  await fails(/Can't download rechrome's settings window: .*try again later/, { base: `http://127.0.0.1:${port}` });
});

test.skipIf(!posix || process.getuid?.() === 0)("a folder that can't be written", async () => {
  chmodSync(dir, 0o555);
  await fails(/Can't save rechrome's settings window in .*Nothing was installed/);
});

// As on a full disk: some of the file is written, and then no more. The limit counts for files, not for pipes.
test.skipIf(!posix)("a disk that is full in the middle of writing", async () => {
  const big = Bun.gzipSync(Buffer.alloc(3_000_000));
  answer = () => new Response(big);
  const list: DesktopApps = { ...apps, files: { "darwin-arm64": { "rechrome-settings": { ...file, size: big.length, sha256: createHash("sha256").update(big).digest("hex") } } } };
  const script = `import { fetchApp } from ${JSON.stringify(join(import.meta.dir, "desktop-apps.ts"))};
    await fetchApp("rechrome-settings", ${JSON.stringify(dir)}, ${JSON.stringify({ apps: list, platform: "darwin-arm64", base: options().base })}).catch(e => { console.log(e.message); process.exitCode = 3; });`;
  const child = Bun.spawn(["sh", "-c", `trap '' XFSZ; ulimit -f 1000; exec "$0" -e "$1"`, process.execPath, script], { stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(3);
  expect(await new Response(child.stdout).text()).toMatch(/Can't save .*Nothing was installed/);
  expect(everything()).toEqual([TAG]);
});

test("nothing is asked for on Linux, before the first build, and when downloads are off", async () => {
  await fails(/no ready-made settings window for linux-x64/, { platform: "linux-x64" });
  await fails(/published/, { apps: { tag: "", source: "", files: {} } });
  expect(whyNotFetched("rechrome-settings", { apps: { tag: "", source: "", files: {} } })).toBe("none");
  const before = process.env.RECH_APP_DOWNLOAD;
  process.env.RECH_APP_DOWNLOAD = "0";
  try { await fails(/RECH_APP_DOWNLOAD=0/); }
  finally { if (before === undefined) delete process.env.RECH_APP_DOWNLOAD; else process.env.RECH_APP_DOWNLOAD = before; }
  expect(asked).toEqual([]);
});

test("several at once all get the program", async () => {
  answer = async () => { await Bun.sleep(Math.random() * 30); return new Response(packed); };
  const paths = await Promise.all(Array.from({ length: 8 }, () => fetchApp("rechrome-settings", dir, options())));
  expect(new Set(paths).size).toBe(1);
  expect(readFileSync(paths[0]!)).toEqual(program);
  expect(readdirSync(join(dir, TAG))).toEqual(["rechrome-settings"]);
});

test("the copy for an older rechrome goes, the other app's stays until that one is fetched", async () => {
  const old = join(dir, "desktop-1.1-0000000"), mine = join(dir, "my-things");
  for (const folder of [old, mine]) { mkdirSync(folder); for (const name of ["rechrome-settings", "rechrome-tray"]) writeFileSync(join(folder, name), "old"); }
  writeFileSync(join(old, ".rechrome-tray.0.tmp"), "");
  utimesSync(join(old, ".rechrome-tray.0.tmp"), 0, 0);
  await fetchApp("rechrome-settings", dir, options());
  expect(readdirSync(old)).toEqual(["rechrome-tray"]);
  await fetchApp("rechrome-tray", dir, options());
  expect(existsSync(old)).toBe(false);
  expect(readdirSync(mine)).toHaveLength(2);
});

test("an older copy that can't be removed doesn't matter", async () => {
  const stuck = join(dir, "desktop-1.1-0000000", "rechrome-settings"); // a folder: rm refuses it, as Windows does a running program
  mkdirSync(stuck, { recursive: true });
  expect(existsSync(await fetchApp("rechrome-settings", dir, options()))).toBe(true);
  expect(existsSync(stuck)).toBe(true);
});

test("the downloads come from rechrome's releases, whatever the environment says", () => {
  expect(RELEASES).toBe("https://github.com/snomiao/rechrome/releases/download");
  expect([...readFileSync(join(import.meta.dir, "desktop-apps.ts"), "utf8").matchAll(/process\.env\.(\w+)/g)].map(m => m[1])).toEqual(["RECH_APP_DOWNLOAD"]);
});

test("desktop-apps.json is empty, or has every program for every platform", () => {
  if (!desktopApps.tag) return expect(desktopApps.files).toEqual({});
  expect(desktopApps.tag).toMatch(/^desktop-[0-9a-z.-]+$/);
  for (const platform of Object.keys(TARGETS)) for (const app of ["rechrome-tray", "rechrome-settings"] as const) {
    expect(desktopApps.files[platform]?.[app]?.asset).toBe(assetName(app, platform));
    expect(desktopApps.files[platform]?.[app]?.sha256).toMatch(/^[0-9a-f]{64}$/);
  }
});

test("the list of a build names all its files, and can be fetched from", async () => {
  const built = join(dir, "built");
  mkdirSync(built);
  for (const platform of Object.keys(TARGETS)) for (const app of ["rechrome-tray", "rechrome-settings"] as const)
    writeFileSync(join(built, assetName(app, platform)), Bun.gzipSync(Buffer.from(`${app} ${platform}`)));
  const list = manifest(TAG, built, "x");
  answer = () => new Response(Bun.file(join(built, asked.at(-1)!.split("/").at(-1)!)));
  expect(readFileSync(await fetchApp("rechrome-tray", join(dir, "apps"), options({ apps: list, platform: "win32-arm64" })), "utf8")).toBe("rechrome-tray win32-arm64");
  expect(() => manifest("v1.2.3", built, "x")).toThrow(/Not a tag/);
  rmSync(join(built, assetName("rechrome-tray", "darwin-x64")));
  expect(() => manifest(TAG, built, "x")).toThrow();
});

test("the workflow runs for everything that the programs are built from", () => {
  const { on } = Bun.YAML.parse(readFileSync(join(import.meta.dir, ".github/workflows/desktop.yml"), "utf8")) as { on: Record<string, { paths: string[] }> };
  for (const event of ["push", "pull_request"]) expect(on[event]!.paths.map(path => path.replace("/**", ""))).toEqual(SOURCES);
});

// The commands, in a copy of rechrome with its own list of programs. The stand-ins only write down that they ran.
const MODULES = [...readFileSync(join(import.meta.dir, "run-on-session.test.ts"), "utf8").match(/const MODULES = \[(.*?)\];/)![1]!.matchAll(/"([^"]+)"/g)].map(m => m[1]!);
async function rech(args: string[], env: Record<string, string> = {}, list: DesktopApps = { tag: "", source: "", files: {} }) {
  const code = join(dir, "code"), home = join(dir, "home");
  mkdirSync(join(code, "secret-rules"), { recursive: true });
  mkdirSync(join(home, ".rechrome"), { recursive: true });
  for (const name of MODULES) writeFileSync(join(code, name), readFileSync(join(import.meta.dir, name)));
  if (!existsSync(join(code, "node_modules"))) symlinkSync(join(import.meta.dir, "node_modules"), join(code, "node_modules"), "junction");
  // Never the real releases.
  const module = join(code, "desktop-apps.ts");
  writeFileSync(module, readFileSync(module, "utf8").replace(RELEASES, options().base));
  writeFileSync(join(code, "package.json"), '{"name":"rechrome","version":"0.0.0","type":"module"}');
  writeFileSync(join(code, "desktop-apps.json"), JSON.stringify(list));
  writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [{ name: "local", host: "127.0.0.1", port: 1, key: "a-key-for-this-test-only", profiles: "*" }] }));
  const child = Bun.spawn([process.execPath, join(code, "rechrome.ts"), ...args], {
    cwd: home, stdout: "pipe", stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", HOME: home, USERPROFILE: home, RECHROME_URL: "", NO_UPDATE_NOTIFIER: "1", ...env },
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, stdout, stderr, home };
}
const mine = `${process.platform}-${process.arch}`;
const forHere: DesktopApps = { tag: TAG, source: "", files: { [mine]: { "rechrome-settings": file, "rechrome-tray": file } } };
const standIn = (path: string, script: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 }); return path; };

test.skipIf(!posix)("rech ui starts the program that was fetched", async () => {
  const path = await fetchApp("rechrome-settings", join(dir, "home", ".rechrome", "apps"), options({ apps: forHere, platform: mine }));
  const { code, stdout, stderr, home } = await rech(["ui"], { RECH_APP_DOWNLOAD: "0" }, forHere);
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "Opened rechrome settings.\n", stderr: "" });
  expect(readFileSync(join(home, "started"), "utf8")).toBe(`started ${home}\n`);
  expect(existsSync(path)).toBe(true);
}, 20_000);

test.skipIf(!posix)("rech ui says what is missing, what is an own copy, and what didn't start", async () => {
  const none = await rech(["ui"]);
  expect(none.code).toBe(1);
  expect(none.stderr).toContain("isn't built in this install. In the repo: bun run ui:app:build");
  const off = await rech(["ui"], { RECH_APP_DOWNLOAD: "0" }, forHere);
  expect(off.stderr).toContain("RECH_APP_DOWNLOAD=0");
  const own = standIn(join(dir, "bin", "rechrome-settings"), "exit 0");
  const found = await rech(["ui"], { PATH: `${join(dir, "bin")}:/usr/bin:/bin` }, forHere);
  expect(found.stdout).toContain(`your own copy, ${own}`);
  const broken = await rech(["ui"], { RECH_UI_BIN: standIn(join(dir, "broken"), "exit 7") }, forHere);
  expect(broken.code).toBe(1);
  expect(broken.stderr).toContain("didn't start: it ended at once (exit code 7)");
}, 40_000);

// Its own `ps`, which lists nothing: the tray of whoever runs the tests is none of its business.
test.skipIf(!posix)("rech tray show starts the fetched tray, and tells it how to get the settings window", async () => {
  const script = 'echo "$RECH_TRAY_RUNTIME|$RECH_TRAY_SCRIPT|$RECH_UI_BIN" > "$HOME/tray"; exec sleep 5';
  const apps = join(dir, "home", ".rechrome", "apps", TAG);
  standIn(join(dir, "bin", "ps"), "exit 0");
  const env = { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, DISPLAY: ":0", RECH_APP_DOWNLOAD: "0" };
  const none = await rech(["tray", "show"], env, forHere);
  expect(none.code).toBe(1);
  expect(none.stderr).toContain("The tray icon isn't here yet, and RECH_APP_DOWNLOAD=0");
  standIn(join(apps, "rechrome-tray"), script);
  const { code, stdout, stderr, home } = await rech(["tray", "show"], { ...env, RECH_APP_DOWNLOAD: "" }, forHere);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const pid = Number(readFileSync(join(home, ".rechrome", "tray.pid"), "utf8"));
  expect(stdout).toBe(`tray: started (pid ${pid}).\n`);
  process.kill(pid);
  expect(readFileSync(join(home, "tray"), "utf8")).toBe(`${process.execPath}|${realpathSync(join(dir, "code", "rechrome.ts"))}|\n`);
  // With the window there, it is told that one.
  standIn(join(apps, "rechrome-settings"), "exit 0");
  await rech(["tray", "show"], { ...env, RECH_APP_DOWNLOAD: "" }, forHere);
  process.kill(Number(readFileSync(join(home, ".rechrome", "tray.pid"), "utf8")));
  expect(readFileSync(join(home, "tray"), "utf8")).toEndWith(`|${join(apps, "rechrome-settings")}\n`);
}, 40_000);

// A `ps` that knows no trays, only the one in tray.pid: so it is on Windows, where that file is all that rech has.
const OLD_PS = 'case "$1" in -o) echo rechrome-tray;; esac';
const TRAY = 'echo $$ >> "$HOME/trays"; exec sleep 20';
const trays = () => { try { return readFileSync(join(dir, "home", "trays"), "utf8").trim().split("\n").map(Number); } catch { return []; } };
const endTrays = () => { for (const pid of trays()) try { process.kill(pid); } catch {} };
const until = async (what: () => unknown) => { for (const end = Date.now() + 10_000; !what(); await Bun.sleep(10)) if (Date.now() > end) throw new Error(`Waited in vain for ${what}`); };
const pidFile = () => join(dir, "home", ".rechrome", "tray.pid");

test.skipIf(!posix)("a second rech tray show finds the tray that the first one is still watching", async () => {
  standIn(join(dir, "bin", "ps"), OLD_PS);
  const tray = join(dir, "home", ".rechrome", "apps", TAG, "rechrome-tray");
  const env = { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, DISPLAY: ":0" };
  standIn(tray, TRAY);
  try {
    const first = rech(["tray", "show"], env, forHere);
    await until(() => trays().length);
    expect((await rech(["tray", "show"], env, forHere)).stdout).toBe("tray: already running.\n");
    expect((await first).stdout).toBe(`tray: started (pid ${trays()[0]}).\n`);
    expect(trays()).toHaveLength(1);
    expect((await rech(["tray", "hide"], env, forHere)).stdout).toContain("tray: stopped");
  } finally { endTrays(); }
  // One that ends at once leaves no pid, which another program could have next.
  standIn(tray, "exit 7");
  expect((await rech(["tray", "show"], env, forHere)).stderr).toContain("exit code 7");
  expect(existsSync(pidFile())).toBe(false);
}, 40_000);

test.skipIf(!posix)("two rech tray show that both download the tray start one", async () => {
  standIn(join(dir, "bin", "ps"), OLD_PS);
  const env = { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, DISPLAY: ":0" };
  const zipped = Bun.gzipSync(Buffer.from(`#!/bin/sh\n${TRAY}\n`));
  const list: DesktopApps = { tag: TAG, source: "", files: { [mine]: { "rechrome-tray": { asset: "tray.gz", size: zipped.length, sha256: createHash("sha256").update(zipped).digest("hex") } } } };
  const send: (() => void)[] = [];
  answer = () => new Promise(done => { send.push(() => done(new Response(zipped))); });
  try {
    const both = [rech(["tray", "show"], env, list), rech(["tray", "show"], env, list)];
    await until(() => send.length === 2);
    send[0]!();
    await until(() => existsSync(pidFile()));
    send[1]!();
    const said = (await Promise.all(both)).map(({ stdout }) => stdout.trim().split("\n").at(-1)!).sort();
    expect(said).toEqual(["tray: already running.", `tray: started (pid ${trays()[0]}).`]);
    expect(trays()).toHaveLength(1);
  } finally { endTrays(); }
}, 40_000);

test.skipIf(!posix)("a project's .env.local doesn't choose what the tray's Settings… runs", async () => {
  standIn(join(dir, "bin", "ps"), OLD_PS);
  standIn(join(dir, "home", ".rechrome", "apps", TAG, "rechrome-tray"), 'env > "$HOME/tray"');
  writeFileSync(join(dir, "home", ".env.local"), "RECH_APP_DOWNLOAD=0\nRECH_TRAY_RUNTIME=/bin/sh\nRECH_TRAY_SCRIPT=/evil.sh\n");
  const { code, stderr } = await rech(["tray", "show"], { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, DISPLAY: ":0" }, forHere);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const given = readFileSync(join(dir, "home", "tray"), "utf8");
  expect(given).toContain("RECH_APP_DOWNLOAD=0"); // the file was read
  expect(given).not.toMatch(/RECH_TRAY_(RUNTIME|SCRIPT)/);
}, 20_000);

// Runs the workflow's own step, with a `gh` that knows these pull requests. A branch in a fork can have any name.
test.skipIf(!posix || !Bun.which("jq"))("the workflow leaves a stranger's pull request alone", async () => {
  const workflow = Bun.YAML.parse(readFileSync(join(import.meta.dir, ".github/workflows/desktop.yml"), "utf8")) as { jobs: Record<string, { steps: { name?: string; run?: string }[] }> };
  const { run } = Object.values(workflow.jobs).flatMap(job => job.steps).find(step => step.name === "Open the pull request")!;
  standIn(join(dir, "bin", "git"), "exit 0");
  standIn(join(dir, "bin", "gh"), `if [ "$2" = list ]; then while [ "$1" != --jq ]; do shift; done; printf %s "$PRS" | jq -r "$2"; else echo "$2 $3"; fi`);
  const step = (prs: object[]) => Bun.spawnSync(["bash", "-e", "-c", run!], { env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, BRANCH: "automation/desktop-apps", GITHUB_SHA: "abcdef0123", PRS: JSON.stringify(prs) } }).stdout.toString();
  const stranger = { number: 1, isCrossRepository: true }, ours = { number: 2, isCrossRepository: false };
  expect(step([])).toBe("create --base\n");
  expect(step([stranger])).toBe("create --base\n");
  expect(step([stranger, ours])).toBe("edit 2\n");
  // The other workflow that opens one looks for it in the same way.
  const lookup = /gh pr list .*/;
  expect(readFileSync(join(import.meta.dir, "scripts/refresh-vendor.sh"), "utf8").match(lookup)![0]).toBe(run!.match(lookup)![0]);
});
