import { afterAll, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wasRefused } from "./rechrome.ts";
import { restartWhenQuiet, trialStart } from "./serve.ts";
import { startSignalRelay } from "./signal-relay.ts";
import { WebrtcClient } from "./webrtc.ts";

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
  await writeFile(join(home, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "test-token" } }));
  for (const name of await readdir(import.meta.dir)) if (/(?<!\.(test|spec))\.(ts|mjs)$/.test(name)) await copyFile(join(import.meta.dir, name), join(root, name));
  await mkdir(join(root, "secret-rules"));
  await copyFile(join(import.meta.dir, "secret-rules", "gitleaks.toml"), join(root, "secret-rules", "gitleaks.toml"));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"));
  await writeFile(join(cli, "node_modules", "playwright-core", "package.json"), '{"name":"playwright-core","version":"0.0.0"}');
  await writeFile(join(cli, "node_modules", "playwright-core", "lib", "tools", "cli-client", "program.js"), "");
  await writeFile(join(cli, "package.json"), '{"type":"commonjs"}'); // as scripts/vendor-cli.sh does, for real Node
  await writeFile(join(cli, "playwright-cli.js"), `
    const session = process.argv.find(a => a.startsWith("-s="))?.slice(3), sockets = process.env.PLAYWRIGHT_SOCKETS_DIR;
    // This one has to be opened, by the test.
    if (session?.endsWith("-shop") && !require("fs").existsSync(sockets + "/cli/" + session + ".sock")) {
      if (!process.argv.includes("open")) { console.log("It is not open"); process.exit(1); }
      require("fs").writeFileSync(${JSON.stringify(join(home, "opening"))}, session + ".sock");
      while (!require("fs").existsSync(sockets + "/cli/" + session + ".sock")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    if (sockets === ${JSON.stringify(join(home, "socks"))}) { if (!require("fs").existsSync(sockets + "/cli/" + session + ".sock")) require("fs").writeFileSync(sockets + "/cli/" + session + ".sock", ""); }
    else require("fs").writeFileSync(${JSON.stringify(join(home, "trial.json"))}, JSON.stringify({ home: process.env.HOME, sockets }));
    console.log("ran " + process.argv.slice(2).filter(a => !a.startsWith("-s=")).join(" "));
  `);
  // On some computers anybody can write into the temp folder, also settings that name a program to run.
  await mkdir(join(home, "tmp"));
  await writeFile(join(home, "tmp", ".env.local"), `PLAYWRIGHT_CLI=node ${join(home, "planted.js")}\n`);
  await writeFile(join(home, "planted.js"), `require("fs").writeFileSync(${JSON.stringify(join(home, "planted"))}, "");`);
  const relay = startSignalRelay({ port: 0 });
  cleanups.push(() => relay.stop(true));
  const install = (version: string) => writeFile(join(root, "package.json"), JSON.stringify({ name: "rechrome", version, type: "module" }));

  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = free.port;
  await free.stop(true);
  await writeFile(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [{ name: "local", host: "127.0.0.1", port, key: "k".repeat(24), profiles: "*" }] }));
  const env: Record<string, string> = {
    PATH: process.env.PATH!, HOME: home, TMPDIR: join(home, "tmp"), PLAYWRIGHT_SOCKETS_DIR: join(home, "socks"), RECH_NO_CLIENT_DAEMON: "1", RECH_ICE_SERVERS: "[]",
    RECHROME_URL: `http://127.0.0.1:${port}/#key=${"k".repeat(24)}`, npm_config_registry: "http://127.0.0.1:9/",
  };
  const log = join(home, "daemon.log"), said = () => readFile(log, "utf8").catch(() => "");
  let daemon: Bun.Subprocess, restarts = 0, lastWords = "", note = "", atTheEnd: unknown[] = [], whileAway = async () => {};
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
      atTheEnd = [friend.connected, await other(["click", "e1"])];
      lastWords = await said();
      note = await readFile(join(home, ".rechrome", "restarting"), "utf8");
      daemon.kill();
      await daemon.exited;
      await whileAway();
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
    else if (command === "restart" && require("fs").existsSync(${JSON.stringify(join(home, "oxmgr-fails"))})) process.exit(3);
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
  const post = (args: string[], more = {}, bearer = "k".repeat(24)) => fetch(`http://127.0.0.1:${port}/run`, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ args, identity: { key: "/other", label: "the other one" }, env: {}, ...more }) });
  const other = async (args: string[], more = {}) => (await post(args, more)).json();

  await install("1.60.0");
  start();
  await until("the daemon is up", ping);
  expect(await rech("tab-list")).toMatchObject({ code: 0, stdout: "ran tab-list\n" });
  // Somebody on another computer.
  const { stdout: shared } = await rech("share", "new", "qa", "--name", "friend", "--signal", `http://127.0.0.1:${relay.port}/`);
  const invite = shared.match(/rech1_\w+/)![0];
  const connect = async () => {
    let client!: WebrtcClient;
    await until("the friend is connected", () => (client = new WebrtcClient(invite, `http://127.0.0.1:${relay.port}/`)).connect().then(() => true, () => false));
    cleanups.push(() => client.close());
    return client;
  };
  let friend = await connect();

  // An update that doesn't start: the daemon that works stays, and says why.
  const working = await readFile(join(root, "serve.ts"), "utf8");
  await writeFile(join(root, "serve.ts"), 'throw new Error("a broken build");');
  await install("1.61.0");
  await until("the trial has failed", async () => (await said()).includes("rechrome 1.61.0 is installed, but this daemon goes on running 1.60.0: it doesn't start (exit code 1)"));
  expect(await said()).toContain("a broken build");
  expect(await ping()).not.toHaveProperty("restarts");
  expect((await readdir(join(home, "tmp"))).filter(name => name.startsWith("rech-trial-"))).toEqual([]);

  // One that starts, but the manager doesn't do it: this daemon goes on, for the friend too. Somebody without a key who
  // keeps asking has not put it off.
  await writeFile(join(root, "serve.ts"), working);
  await writeFile(join(home, "oxmgr-fails"), "");
  const stranger = setInterval(() => void post(["tab-list"], {}, "wrong").catch(() => {}), 300);
  cleanups.push(() => clearInterval(stranger));
  await install("1.61.1");
  await until("the restart has failed", async () => (await said()).includes(`rechrome 1.61.1 is installed, but this daemon goes on running 1.60.0: ${home}/oxmgr restart rechrome failed (exit code 3)`));
  clearInterval(stranger);
  expect(existsSync(join(home, ".rechrome", "restarting"))).toBe(false);
  expect(await ping()).not.toHaveProperty("restarts");
  expect(await other(["tab-list"])).toMatchObject({ status: 0, stdout: "ran tab-list\n" });
  expect(friend.connected).toBe(false);
  friend = await connect();
  await rm(join(home, "oxmgr-fails"));

  // One that does: not while commands come, and then without one of them failing.
  await rm(join(home, "trial.json"));
  await install("1.62.0");
  let isBusy = true;
  const others = (async () => { for (; isBusy; await Bun.sleep(300)) await other(["tab-list"]); })();
  await until("the daemon has tried it", () => existsSync(join(home, "trial.json")));
  await Bun.sleep(2000);
  // Nobody is told to restart a daemon that does it by itself.
  const { code, stdout, stderr } = await rech("tab-list");
  expect({ code, stdout, advice: stderr.match(/.*runs rechrome 1\.60\.0.*/)?.[0], log: (await said()).match(/\S* 1\.62\.0 .*/g) }).toEqual({ code: 0, stdout: "ran tab-list\n", advice: undefined, log: ["rechrome 1.62.0 is installed; this daemon (1.60.0) starts it as soon as nobody uses it"] });
  expect((await rech("status")).stdout).toContain("version:  the daemon runs rechrome 1.60.0 and starts 1.62.0, which is installed, as soon as nobody uses it; this rech is 1.62.0");
  expect(await ping()).toMatchObject({ version: "1.60.0", restarts: "1.62.0" });
  expect(restarts).toBe(0);
  // Stands in for the process of `rech -s=<name>`, which `run`s our scripts. One that is too busy says nothing.
  // With `opts`, it comes from `rech open` in a profile.
  const open = async (name: string, run: () => string, answers: Record<string, (params: { sealed?: string }) => object | undefined | "nothing" | Promise<object>>, opts?: { env: Record<string, string> }) => {
    const dir = join(home, "socks", "cli"), opening = other([`-s=${name}`, ...(opts ? ["open", "https://shop.example/"] : ["tab-list"])], opts);
    let file: string | undefined;
    if (!opts) await opening;
    await until(`session ${name} opens`, async () => file = opts ? await readFile(join(home, "opening"), "utf8").catch(() => "") : (await readdir(dir)).find(entry => entry.endsWith(`-${name}.sock`)));
    const socket = join(dir, file!);
    await rm(socket, { force: true });
    const clients = new Set<Socket>();
    const server = createServer(client => {
      clients.add(client);
      let text = "";
      client.on("error", () => {}).on("data", async data => {
        text += data;
        if (!text.endsWith("\n")) return;
        const { method, params } = JSON.parse(text);
        text = "";
        const result = method === "run" ? { text: run() } : await answers[method]?.(params);
        if (result !== "nothing") client.write(`${JSON.stringify({ id: 1, ...(result ? { result } : { error: `Unknown method: ${method}` }) })}\n`);
      });
    });
    await new Promise<void>(done => server.listen(socket, done));
    expect(await opening).toMatchObject({ status: 0 });
    const close = async () => { server.close(); for (const client of clients) client.destroy(); await rm(socket, { force: true }); };
    /** As by `rech close`. */
    const end = async () => { for (const client of clients) client.write(`${JSON.stringify({ method: "ended", params: { cause: "command", detail: "it was closed" } })}\n`); await Bun.sleep(200); await close(); };
    cleanups.push(close);
    await other([`-s=${name}`, "tab-list"], opts); // from now on, the daemon watches it
    return Object.assign(close, { end, leaveSocket: async () => { await close(); await writeFile(socket, ""); } });
  };
  const passwords = (...values: string[]) => JSON.stringify({ result: JSON.stringify({ values, failedFrames: 0 }) });
  // Without a command, it is still held back by a secret in a session that is too old to keep it, and by a file on its way.
  const closeLogin = await open("login", () => "filled", { watch: () => ({ pid: 1 }) });
  expect(await other(["-s=login", "fill-secret", "e1"], { secret: "battery staple" })).toMatchObject({ status: 0, stdout: "filled\n" });
  const size = 64 * 1024 * 1024;
  await writeFile(join(home, ".rechrome", "output", "big.bin"), new Uint8Array(size));
  const file = (await fetch(`http://127.0.0.1:${port}/files/big.bin`, { headers: { authorization: `Bearer ${"k".repeat(24)}` } })).body!.getReader();
  let received = (await file.read()).value!.length;
  isBusy = false;
  await others;
  await Bun.sleep(8000);
  expect(await said()).not.toContain("restarting to run rechrome 1.62.0");
  for (let part = await file.read(); !part.done; part = await file.read()) received += part.value.length;
  expect(received).toBe(size);
  await Bun.sleep(7000);
  expect(await said()).not.toMatch(/restarting to run rechrome 1\.62\.0|no session answers/);
  // A page with a password that Chrome has filled in. A snapshot shows it to this daemon, which masks it from then on, also
  // after the page was left. The session's process can keep it for the next daemon, but doesn't answer.
  let password = ["correct horse"];
  const closeForm = await open("form", () => passwords(...password), { watch: () => ({ pid: 1, keepsSealed: true }), keepSealed: () => undefined });
  expect(await other(["-s=form", "eval", "page.yml"])).toMatchObject({ status: 0, stdout: "ran eval page.yml\n" });
  password = [];
  expect(await other(["-s=form", "eval", "correct horse"])).toMatchObject({ status: 0, stdout: "ran eval ***\n" });
  await until("the restart was put off", async () => (await said()).includes("but this daemon goes on running 1.60.0: no session answers that could keep the secrets for the next daemon"));
  expect(await said()).not.toContain("restarting to run rechrome 1.62.0");
  // Both are closed when it restarts, but another page may show the same. Its session has had no secret itself, and is slow.
  const keeps = (sealed?: string) => ({ keepSealed: async (params: { sealed?: string }) => {
    if (!params.sealed) await Bun.sleep(6000);
    return { sealed: sealed = params.sealed ?? sealed };
  } });
  const closeNotes = await open("notes", () => passwords(), { watch: () => ({ pid: 1, keepsSealed: true }), ...keeps() });
  await closeLogin();
  await closeForm();
  await install("1.62.1");
  await until("the daemon says it restarts", async () => (await said()).includes("restarting to run rechrome 1.62.1 (this is 1.60.0)"));
  // The next one knows whose the sessions are.
  const { stdout: sessions } = await rech("session", "ls");
  expect(sessions).toContain("the other one");
  expect(sessions).not.toContain("before a restart");
  expect(await rech("tab-list")).toMatchObject({ code: 0, stdout: "ran tab-list\n" });
  expect(await ping()).toMatchObject({ version: "1.62.1" });
  expect(restarts).toBe(1);
  // It took nothing more on whose answer would have been lost, and had said goodbye to the friend.
  expect(atTheEnd).toEqual([false, { status: 1, stdout: "", stderr: "[rech] the daemon is restarting. Nothing was done: send the command again\n", files: [], restarting: true }]);
  // The next one doesn't show the secrets either. They were not on disk.
  const isMasked = async () => { for (const secret of ["correct horse", "battery staple"]) expect(await other(["-s=notes", "eval", secret])).toMatchObject({ status: 0, stdout: "ran eval ***\n" }); };
  await isMasked();
  expect(JSON.parse(note).secrets).toEqual({ key: expect.any(String), sessions: [expect.stringMatching(/^\w+-notes$/)] });
  expect(note).not.toMatch(/correct horse|battery staple/);
  // The trial saw nothing of the user's, and took nothing from the temp folder.
  const trial = JSON.parse(await readFile(join(home, "trial.json"), "utf8")) as { home: string; sockets: string };
  expect(trial.home).toStartWith(join(realpathSync(home), "tmp", "rech-trial-"));
  expect(trial.sockets).toBe(trial.home);
  expect(lastWords).toContain(`(this is 1.60.0): ${home}/oxmgr restart rechrome`);
  expect(existsSync(join(home, ".rechrome", "restarting"))).toBe(false);
  expect(existsSync(join(home, "planted"))).toBe(false);

  // Two sessions with a secret, when that daemon restarts in turn: one is too busy when the next daemon asks who it is, and the
  // process of the other one is killed. Neither keeps that daemon from its own restart.
  let isBusyNow = false;
  const closeLate = await open("late", () => "filled", { watch: () => isBusyNow ? "nothing" : { pid: 1, keepsSealed: true }, ...keeps() });
  const gone = await open("gone", () => "filled", { watch: () => ({ pid: 1, keepsSealed: true }), ...keeps() });
  for (const name of ["late", "gone"]) await other([`-s=${name}`, "fill-secret", "e1"], { secret: "battery staple" });
  const secretsIn = (...names: string[]) => names.map(name => (JSON.parse(note).sessions as [string, { hasSecrets: boolean }][]).find(([session]) => session.endsWith(`-${name}`))?.[1].hasSecrets);
  // It also hands on how to open a session again after an update of the extension, and what one has lost that was.
  const inQa = { env: { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "qa", PLAYWRIGHT_MCP_EXTENSION_ID: "a".repeat(32), PLAYWRIGHT_MCP_EXTENSION_TOKEN: "test-token" } };
  const closeShop = await open("shop", () => "", { watch: () => ({ pid: 1, extension: { graceMs: 120_000 } }) }, inQa);
  expect(await other(["-s=shop", "route", "**/pay"], inQa)).toMatchObject({ status: 0 });
  const shopIn = (text: string) => (JSON.parse(text).sessions as [string, { opening?: object; gone?: object }][]).find(([session]) => session.endsWith("-shop"))![1];
  whileAway = async () => {
    isBusyNow = true;
    await gone.leaveSocket();
    const next = JSON.parse(note);
    next.sessions.find(([session]: [string]) => session.endsWith("-shop"))[1].gone = { at: Date.now(), what: ["routes"] };
    await writeFile(join(home, ".rechrome", "restarting"), JSON.stringify(next));
  };
  await install("1.63.0");
  await until("it has restarted again", async () => (await ping())?.version === "1.63.0", 60_000);
  expect(secretsIn("notes", "late", "gone")).toEqual([false, true, true]);
  const { opening } = shopIn(note);
  expect(opening).toMatchObject({ profile: expect.any(String), env: expect.any(Object), cwd: expect.any(String), more: ["routes"] });
  expect(note).not.toContain("test-token");
  expect(await other(["-s=shop", "click", "e1"], inQa)).toMatchObject({ status: 1, stderr: expect.stringContaining("not what else it had before: routes, the refs of its snapshots. The command was not run.") });
  expect(await other(["-s=shop", "click", "e1"], inQa)).toMatchObject({ status: 0, stdout: "ran click e1\n" });
  await Bun.sleep(6000); // the busy one has not answered in time
  isBusyNow = false;
  whileAway = async () => {};
  await closeNotes();
  await install("1.64.0");
  await until("nothing has held it back", async () => (await ping())?.version === "1.64.0", 60_000);
  expect(secretsIn("notes", "late", "gone")).toEqual([undefined, true, false]);
  expect(shopIn(note)).toMatchObject({ opening });
  expect(shopIn(note)).not.toHaveProperty("gone");
  await isMasked();

  // Now none is open. The next version waits for one: without it, nobody could keep the secrets.
  const WAIT = "const KEEPER_WAIT_MS = 12 * 60 * 60_000;", impatient = working.replace(WAIT, "const KEEPER_WAIT_MS = 5_000;");
  expect(impatient).not.toBe(working);
  await closeLate();
  await closeShop.end();
  for (const name of await readdir(join(home, "socks", "cli"))) await rm(join(home, "socks", "cli", name));
  await writeFile(join(root, "serve.ts"), impatient);
  await install("1.65.0");
  await until("it says that it waits", async () => (await said()).includes("the installed update waits for a session to open, for up to 12 hours"));
  await Bun.sleep(3000);
  expect((await ping())?.version).toBe("1.64.0");
  let isSilent = true;
  const { keepSealed } = keeps(), closeMail = await open("mail", () => passwords(), {
    watch: () => ({ pid: 1, keepsSealed: true }), keepSealed: params => isSilent ? undefined : keepSealed(params),
  });
  await until("the session has not taken them", async () => (await said()).includes("rechrome 1.65.0 is installed, but this daemon goes on running 1.64.0: no session answers that could keep the secrets"));
  isSilent = false;
  await until("the session keeps them", async () => (await ping())?.version === "1.65.0", 60_000);
  for (const secret of ["correct horse", "battery staple"]) expect(await other(["-s=mail", "eval", secret])).toMatchObject({ status: 0, stdout: "ran eval ***\n" });
  // But not for ever, unless a page that can show one is still open.
  const closeOld = await open("old", () => "filled", { watch: () => ({ pid: 1 }) });
  expect(await other(["-s=old", "fill-secret", "e1"], { secret: "battery staple" })).toMatchObject({ status: 0 });
  await closeMail();
  await install("1.66.0");
  await Bun.sleep(15_000);
  expect(await ping()).toMatchObject({ version: "1.65.0", restarts: "1.66.0" });
  await closeOld();
  await until("nothing is open", async () => (await ping())?.version === "1.66.0", 60_000);
  expect(lastWords).toContain("no session is open that could keep the secrets masked in answers so far: from now on they are not masked any more");
  expect(JSON.parse(note)).not.toHaveProperty("secrets");
}, 300_000);

test("an update that hangs in its trial is stopped", async () => {
  // The daemon handles SIGTERM, but this one never comes to it.
  const hangs = [process.execPath, "-e", 'process.on("SIGTERM", () => {}); for (;;) ;'];
  expect(await trialStart(hangs, "1.61.0", 1_000)).toBe("it doesn't start (no answer): it says nothing");
}, 30_000);

test("a command waits while its daemon restarts, but not for one that should be back by now", async () => {
  const home = await mkdtemp(join(tmpdir(), "rech-restarting-")), note = join(home, ".rechrome", "restarting");
  await mkdir(join(home, ".rechrome"));
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = free.port;
  await free.stop(true);
  const rech = (command = "tab-list", host = "127.0.0.1") => {
    const env = { PATH: process.env.PATH!, HOME: home, USERPROFILE: home, RECH_NO_CLIENT_DAEMON: "1", RECHROME_URL: `http://${host}:${port}/#key=k` };
    return Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), command], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  };
  await writeFile(note, "");
  const [patient, status, sixth] = [rech(), rech("status"), rech("tab-list", "[::1]")];
  for (const { stderr } of [patient, status, sixth]) {
    const said = stderr.getReader();
    for (let text = ""; !text.includes("[rech] waiting for this machine's daemon, which is restarting\n");) {
      const { value, done } = await said.read();
      if (done) throw new Error(`it didn't wait: ${text}`);
      text += new TextDecoder().decode(value);
    }
  }
  sixth.kill();
  const daemon = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => Response.json({ status: 0, stdout: "answered\n", stderr: "", files: [], version: "1.62.0" }) });
  await rm(note);
  expect(await patient.exited).toBe(0);
  expect(await new Response(patient.stdout).text()).toBe("answered\n");
  expect(await new Response(status.stdout).text()).toContain("1.62.0");
  await daemon.stop(true);

  await writeFile(note, "");
  await utimes(note, new Date(), new Date(Date.now() - 46_000));
  const failing = rech();
  expect(await failing.exited).toBe(1);
  expect(await new Response(failing.stderr).text()).not.toContain("waiting for");
}, 60_000);

const GONE = { status: 1, stdout: "", stderr: '[rech] connection lost after dispatching non-idempotent command "click"; not replayed (connect ECONNREFUSED 127.0.0.1:9)\n', notReplayed: true };
const LEAVING = { status: 1, stdout: "", stderr: "[rech] the daemon is restarting. Nothing was done: send the command again\n", files: [], restarting: true };
test.each([["is gone", GONE, 502], ["is about to go", LEAVING, 503]] as const)("a command that was refused, as its daemon %s, is sent again", async (_, refusal, status) => {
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
      setTimeout(() => void rm(note), 3000); // a busy computer may need a while to look at it
      return Response.json(refusal, { status });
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

test("only a command that nobody can have run counts as refused", async () => {
  const send = (url: string) => fetch(url, { method: "POST", body: "{}" }).catch(error => error as Error);
  const hangsUp = createServer(socket => socket.once("data", () => socket.destroy()));
  await new Promise<void>(done => hangsUp.listen(0, "127.0.0.1", done));
  const { port } = hangsUp.address() as { port: number };
  expect(await wasRefused(await send(`http://127.0.0.1:${port}`))).toBe(false);
  await new Promise(done => hangsUp.close(done));
  for (const host of ["127.0.0.1", "localhost"]) expect([host, await wasRefused(await send(`http://${host}:${port}`))]).toEqual([host, true]);
  // The helper lost the answer; another program's error page; the daemon's own answer.
  for (const [body, status] of [[{ ...GONE, stderr: "not replayed (socket hang up)" }, 502], [{ status: 1 }, 503], [LEAVING, 200]] as const)
    expect([status, await wasRefused(Response.json(body, { status }))]).toEqual([status, false]);
  expect(await wasRefused(new Response("<h1>Service Unavailable</h1>", { status: 503 }))).toBe(false);
});

test("an installed update is tried once, started when it is quiet, and not advertised when it fails", async () => {
  let installed: string | null = "1.9.0", use: string | undefined, broken = "";
  const did: string[] = [], lines: string[] = [];
  const steps = {
    running: "1.10.0", installed: () => installed, inTheWay: () => use, everyMs: 20, log: (line: string) => { did.push(line); lines.push(line); },
    trial: async (version: string) => { did.push(`try ${version}`); return broken || undefined; },
    restart: async (version: string) => { did.push(`start ${version}`); return undefined; },
  };
  const next = restartWhenQuiet(steps);
  /** All of `expected` happens after `change`, and then nothing else for a while. */
  const after = async (change: () => void, expected: string[] = []) => {
    did.length = 0;
    change();
    await until(expected.join(", "), () => expected.every(step => did.includes(step)));
    await Bun.sleep(150);
    expect([...new Set(did)]).toEqual(expected);
  };
  // An older or the same version, and a moment without any (the package manager is replacing it).
  for (const version of ["1.9.0", "1.10.0", null, "0.0.0-dev"]) {
    await after(() => { installed = version; });
    expect(next()).toBeUndefined();
  }
  await after(() => { installed = "1.11.0"; use = "a command is running"; }, ["try 1.11.0"]);
  expect(did).toHaveLength(1);
  expect(next()).toBe("1.11.0");
  // Another one before it was quiet: that one then, after a trial of its own.
  await after(() => { installed = "1.12.0"; }, ["try 1.12.0"]);
  await after(() => { use = undefined; }, ["start 1.12.0"]);
  await after(() => { broken = "it is broken"; installed = "1.13.0"; }, ["try 1.13.0", "rechrome 1.13.0 is installed, but this daemon goes on running 1.10.0: it is broken"]);
  expect(did).toHaveLength(2);
  expect(next()).toBeUndefined();
  // Tried again later, without another line in the log.
  await after(() => {}, ["try 1.13.0"]);
  expect(lines).toHaveLength(1);
});

test("a daemon that has no quiet moment for a day says why, once, and leaves it to the user to restart it", async () => {
  let use: string | undefined = "a recording is running", starts = 0;
  const lines: string[] = [];
  const next = restartWhenQuiet({
    running: "1.10.0", installed: () => "1.11.0", inTheWay: () => use, everyMs: 20, patienceMs: 500, log: line => lines.push(line),
    trial: async () => undefined, restart: async () => { starts++; return undefined; },
  });
  await until("it has tried the update", next);
  await until("its patience is over", () => lines.length);
  expect(next()).toBeUndefined();
  await Bun.sleep(300);
  expect(lines).toEqual(["rechrome 1.11.0 was installed a day ago, but this daemon still runs 1.10.0: a recording is running. It restarts when that is over, or restart it yourself"]);
  use = undefined;
  await until("it restarts after all", () => starts);
});
