import { afterAll, describe, test, expect } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { formatToken, newToken } from "./secret.ts";
import { rechCli, localDaemonBase, shareLinkParts, listenerNextSteps, unknownCommandHint, notConnectedMessage, chooseShareListener, matchProfileLoosely, preferManagementListener, promptChoice, type RechHandlers } from "./rechrome.ts";
import { applyIsolateArg, pickSessionName, rechSeparatorIndex as rechSep, isAudioInvocation, parseWakeArgs, transportUrl, wakeTab } from "./rechrome.ts";
import { isIsoSession } from "./serve.ts";

const cliHome = mkdtempSync(join(tmpdir(), "rech-cli-"));
afterAll(() => rmSync(cliHome, { recursive: true, force: true }));

function cliEnv(env: Record<string, string | undefined>) {
  const home = env.HOME ?? env.USERPROFILE ?? cliHome;
  return { ...process.env, HOME: home, USERPROFILE: home, RECH_NO_CLIENT_DAEMON: "1", ...env };
}

test("audio preserves explicit scoped transports and recognizes leading profile/session flags", async () => {
  expect(isAudioInvocation(["audio","status"])).toBe(true);
  expect(isAudioInvocation(["--profile","qa","--isolate=media","audio","status"])).toBe(true);
  expect(isAudioInvocation(["-s=media","audio","drain","--dir","./output"])).toBe(true);
  expect(isAudioInvocation(["--profile","audio","open","https://example.test"])).toBe(false);
  expect(isAudioInvocation(["pw","audio","status"])).toBe(true);
  expect(isAudioInvocation(["--profile","qa","pw","audio","status"])).toBe(true);
  expect(isAudioInvocation(["--","audio","status"])).toBe(true);
  const link="http://fixture-scoped-key@127.0.0.1:12345/";
  expect(await transportUrl(link,{preserveListener:true})).toBe(link);
});

async function run(argv: string[]) {
  const calls: [string, ...unknown[]][] = [];
  const record = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args]); };
  const handlers = Object.fromEntries(["serve", "status", "listListeners", "addListener", "removeListener", "listProfiles",
    "printProfileUri", "setup", "tray", "provisionProfile", "uninstall",
    "urlList", "shareProfiles", "removeProfile", "connect", "listenerPort", "allowListener", "denyListener", "rotateKey", "setListener",
    "shareNew", "shareList", "shareDevices", "shareEdit", "computerInvite", "computer", "session", "signalServe", "bridge", "ui"].map(n => [n, record(n)])) as unknown as RechHandlers;
  await rechCli(argv, handlers).exitProcess(false).parseAsync();
  return calls;
}

test("serve accepts foreground and managed daemon modes, rejecting unknown actions", async () => {
  expect(await run(["serve"])).toEqual([["serve"]]);
  expect(await run(["serve", "daemon"])).toEqual([["serve", "daemon"]]);
  await expect(run(["serve", "unknown"])).rejects.toThrow();
});

test("setup parses options in both --opt value and --opt=value forms, keeping numeric profiles as strings", async () => {
  expect(await run(["setup", "--profile", "18", "--listen=tailscale", "--prefix", "rechrome", "--port=13776", "--token", "t"]))
    .toEqual([["setup", { profile: "18", token: "t", listen: "tailscale", prefix: "rechrome", port: 13776, yes: false }]]);
  expect((await run(["setup", "--yes"]))[0][1]).toMatchObject({ yes: true });
  expect((await run(["setup", "-y"]))[0][1]).toMatchObject({ yes: true });
});

test("ui opens the settings window and has no browser-link option", async () => {
  expect(await run(["ui"])).toEqual([["ui"]]);
  await expect(run(["ui", "--print"])).rejects.toThrow(/Unknown argument/);
  await expect(run(["ui", "extra"])).rejects.toThrow(/Unknown argument/);
});

test("setup takes the profile as a positional too, and rejects two different ones", async () => {
  expect((await run(["setup", "me@example.com"]))[0][1]).toMatchObject({ profile: "me@example.com" });
  expect((await run(["setup", "Profile 5", "--yes"]))[0][1]).toMatchObject({ profile: "Profile 5", yes: true });
  expect((await run(["setup", "18"]))[0][1]).toMatchObject({ profile: "18" });
  expect((await run(["setup", "me@example.com", "--profile", "me@example.com"]))[0][1]).toMatchObject({ profile: "me@example.com" });
  await expect(run(["setup", "me@example.com", "--profile", "other@example.com"])).rejects.toThrow(/Two profiles given/);
  await expect(run(["setup", "a@example.com", "b@example.com"])).rejects.toThrow(/Unknown argument/);
});

test("setup takes the local daemon's scheme, port and key only from a loopback daemon URL", () => {
  const device = newToken("device");
  // A saved WebRTC device link is https, but it names the signal server, not this machine's daemon.
  expect(localDaemonBase(`https://signal.example.com/?profile=me%40example.com#${device}&via=webrtc`, false))
    .toEqual({ protocol: "http", port: 13775 });
  expect(localDaemonBase(`https://signal.example.com/#${device}&via=webrtc`, true)).toEqual({ protocol: "https", port: 13775 });
  // A share served from a loopback listener is still a share: its bearer is not the management key.
  expect(localDaemonBase(`http://127.0.0.1:13777/rechrome-all/#${device}`, false)).toEqual({ protocol: "http", port: 13775 });
  expect(localDaemonBase("https://fixture-key@remote.example.com/", false)).toEqual({ protocol: "http", port: 13775 });
  expect(localDaemonBase("not a url", false)).toEqual({ protocol: "http", port: 13775 });
  expect(localDaemonBase("http://fixture-key@127.0.0.1:14000/?profile=me%40example.com", false))
    .toEqual({ protocol: "http", port: 14000, key: "fixture-key" });
  expect(localDaemonBase("https://localhost:14001/#key=fixture-key", false)).toEqual({ protocol: "https", port: 14001, key: "fixture-key" });
  expect(localDaemonBase("http://fixture-key@[::1]:14002/", false)).toEqual({ protocol: "http", port: 14002, key: "fixture-key" });
});

test("setup falls back to RECH_TOKEN and rejects a flag without a value or an unknown flag", async () => {
  process.env.RECH_TOKEN = "env-token";
  try {
    expect((await run(["setup"]))[0][1]).toMatchObject({ token: "env-token" });
  } finally { delete process.env.RECH_TOKEN; }
  await expect(run(["setup", "--listen"])).rejects.toThrow();
  await expect(run(["setup", "--bogus"])).rejects.toThrow(/Unknown argument/);
});

test("profile lists by default and prints a URI with an optional listener", async () => {
  expect(await run(["profile"])).toEqual([["listProfiles"]]);
  expect(await run(["profiles", "ls"])).toEqual([["listProfiles"]]);
  expect(await run(["profile", "qa", "--print-uri", "--listener", "local"])).toEqual([["printProfileUri", "qa", "local"]]); // alias of url
  expect(await run(["profile", "--print-uri"])).toEqual([["printProfileUri", undefined, undefined]]);
  await expect(run(["profile", "qa"])).rejects.toThrow(/rech share "qa"/);
});

test("listener subcommands, with repeatable --profile", async () => {
  expect(await run(["listener"])).toEqual([["listListeners"]]);
  expect(await run(["listeners", "ls"])).toEqual([["listListeners"]]);
  expect(await run(["listener", "remove", "qa"])).toEqual([["removeListener", "qa"]]);
  expect(await run(["listener", "add", "qa", "--listen", "tailscale", "--profile", "a", "--profile", "b", "--port", "13776"]))
    .toEqual([["addListener", "qa", { listen: "tailscale", profile: ["a", "b"], port: 13776, prefix: undefined }]]);
  await expect(run(["listener", "add", "qa", "--listen", "lan"])).rejects.toThrow(/profile/);
});

test("tray and provision-profile", async () => {
  expect(await run(["tray"])).toEqual([["tray", undefined]]);
  expect(await run(["tray", "hide"])).toEqual([["tray", "hide"]]);
  await expect(run(["tray", "explode"])).rejects.toThrow();
  expect(await run(["provision-profile", "qa", "--experimental"])).toEqual([["provisionProfile", "qa", { headed: false, experimental: true }]]);
  await expect(run(["provision-profile"])).rejects.toThrow();
});

test("share prints, saves, or lists connection URLs; connect takes a shared URL", async () => {
  expect(await run(["share", "qa"])).toEqual([["printProfileUri", "qa", undefined, { local: undefined, save: undefined }]]);
  expect(await run(["share", "ls"])).toEqual([["shareList"]]);
  expect(await run(["share", "qa", "--listener", "share", "--local", "--save"])).toEqual([["printProfileUri", "qa", "share", { local: true, save: true }]]);
  expect(await run(["share"])).toEqual([["printProfileUri", undefined, undefined, { local: undefined, save: undefined }]]);
  expect(await run(["share", "list"])).toEqual([["shareList"]]);
  await expect(run(["url", "qa"])).rejects.toThrow(/Unknown argument|url/);
  expect(await run(["connect", "https://h.ts.net/rechrome/?profile=qa#key=k"])).toEqual([["connect", "https://h.ts.net/rechrome/?profile=qa#key=k"]]);
  await expect(run(["connect"])).rejects.toThrow();
  expect(await run(["connect", "--global", "u#key=k"])).toEqual([["connect", "u#key=k", { global: true, project: undefined }]]);
  expect(await run(["connect", "--project", "u#key=k"])).toEqual([["connect", "u#key=k", { global: undefined, project: true }]]);
  await expect(run(["connect", "--global", "--project", "u#key=k"])).rejects.toThrow();
});

test("share new/devices/approve/allow/deny/rotate/renew/revoke/rm route to share handlers", async () => {
  expect(await run(["share", "new", "a@x.com", "Profile 5", "--name", "alice", "--via", "webrtc", "--via", "lan", "--expires", "7d", "--devices", "2", "--approve", "--invite-ttl", "1h"]))
    .toEqual([["shareNew", ["a@x.com", "Profile 5"], { name: "alice", via: ["webrtc", "lan"], signal: undefined, expires: "7d", inviteTtl: "1h", devices: 2, approve: true, reusable: undefined }]]);
  expect(await run(["share", "new", "qa", "--signal", "https://sig.example/"]))
    .toEqual([["shareNew", ["qa"], { name: undefined, via: undefined, signal: "https://sig.example/", expires: undefined, inviteTtl: undefined, devices: undefined, approve: undefined, reusable: undefined }]]);
  expect(await run(["share", "devices", "alice"])).toEqual([["shareDevices", "alice", undefined]]);
  expect(await run(["share", "devices", "alice", "--rm", "abc"])).toEqual([["shareDevices", "alice", "abc"]]);
  expect(await run(["share", "approve", "alice"])).toEqual([["shareEdit", "approve", "alice", [], { expires: undefined }]]);
  expect(await run(["share", "allow", "alice", "b@x.com"])).toEqual([["shareEdit", "allow", "alice", ["b@x.com"], { expires: undefined }]]);
  expect(await run(["share", "renew", "alice", "--expires", "30d"])).toEqual([["shareEdit", "renew", "alice", [], { expires: "30d" }]]);
  for (const action of ["deny", "rotate", "revoke", "rm"]) expect((await run(["share", action, "alice"]))[0].slice(0, 3)).toEqual(["shareEdit", action, "alice"]);
  await expect(run(["share", "revoke"])).rejects.toThrow(/Which share/);
});

test("session, signal and the hidden bridge", async () => {
  expect(await run(["session"])).toEqual([["session", "ls", undefined]]);
  expect(await run(["sessions", "list"])).toEqual([["session", "ls", undefined]]);
  expect(await run(["session", "close", "login"])).toEqual([["session", "close", "login"]]);
  await expect(run(["session", "explode"])).rejects.toThrow();
  expect(await run(["signal"])).toEqual([["signalServe", { host: undefined, port: undefined }]]);
  expect(await run(["signal", "serve", "--host", "0.0.0.0", "--port", "9000"])).toEqual([["signalServe", { host: "0.0.0.0", port: 9000 }]]);
  expect(await run(["bridge"])).toEqual([["bridge"]]);
});

test("listener port, allow, deny, rotate-key and set", async () => {
  expect(await run(["listener", "port"])).toEqual([["listenerPort", undefined]]);
  expect(await run(["listener", "port", "share"])).toEqual([["listenerPort", "share"]]);
  expect(await run(["listener", "allow", "share", "a@x.com", "Profile 5"])).toEqual([["allowListener", "share", ["a@x.com", "Profile 5"]]]);
  expect(await run(["listener", "deny", "share", "a@x.com"])).toEqual([["denyListener", "share", ["a@x.com"]]]);
  await expect(run(["listener", "allow", "share"])).rejects.toThrow();
  expect(await run(["listener", "rotate-key", "share"])).toEqual([["rotateKey", "share"]]);
  expect(await run(["listener", "set", "share", "--public-url", "https://h.ts.net/rechrome/"])).toEqual([["setListener", "share", { publicUrl: "https://h.ts.net/rechrome/", clearPublicUrl: undefined }]]);
  expect(await run(["listener", "set", "share", "--clear-public-url"])).toEqual([["setListener", "share", { publicUrl: undefined, clearPublicUrl: true }]]);
  await expect(run(["listener", "set", "share"])).rejects.toThrow(/public-url/);
  expect(await run(["listener", "set", "share", "--uploads"])).toEqual([["setListener", "share", { publicUrl: undefined, clearPublicUrl: undefined, uploads: true }]]);
  expect(await run(["listener", "set", "share", "--no-uploads"])).toEqual([["setListener", "share", { publicUrl: undefined, clearPublicUrl: undefined, uploads: false }]]);
  expect(await run(["listener", "set", "share", "--upload-types", "image/*,application/pdf", "--upload-types", "text/csv", "--upload-max-bytes", "25m"]))
    .toEqual([["setListener", "share", { publicUrl: undefined, clearPublicUrl: undefined, uploadTypes: ["image/*", "application/pdf", "text/csv"], uploadMaxBytes: 25 * 1024 * 1024 }]]);
  expect(await run(["listener", "set", "share", "--upload-types", "default", "--upload-max-bytes", "none"]))
    .toEqual([["setListener", "share", { publicUrl: undefined, clearPublicUrl: undefined, uploadTypes: null, uploadMaxBytes: null }]]);
  await expect(run(["listener", "set", "share", "--upload-types", "csv"])).rejects.toThrow(/--upload-types/);
  await expect(run(["listener", "set", "share", "--upload-max-bytes", "lots"])).rejects.toThrow(/--upload-max-bytes/);
});

test("next steps are plain text with the port filled in, so any shell (cmd too) can paste them", () => {
  const steps = listenerNextSteps({ name: "share", host: "127.0.0.1", port: 13776, key: "k".repeat(24), profiles: ["qa"], prefix: "/rechrome/" }, "qa");
  expect(steps).toContain("  tailscale serve --bg --set-path=/rechrome 13776");
  expect(steps).toContain("  rech listener set share --public-url https://<your-host>/rechrome/");
  expect(steps).toContain('  rech share "qa"');
  expect(steps.join("\n")).not.toContain("$(");
  expect(listenerNextSteps({ name: "root", host: "127.0.0.1", port: 13777, key: "k".repeat(24), profiles: ["qa"], prefix: "/" })).toContain("  tailscale serve --bg 13777");
});

test("`pw` (or `--` after a rech flag) separates rech's flags from verbatim playwright args", async () => {
  const { rechSeparatorIndex } = await import("./rechrome.ts");
  expect(rechSeparatorIndex(["pw", "--version"])).toBe(0);
  expect(rechSeparatorIndex(["playwright", "status"])).toBe(0);
  expect(rechSeparatorIndex(["--isolate", "pw", "open"])).toBe(1);
  expect(rechSeparatorIndex(["--", "--version"])).toBe(0);
  expect(rechSeparatorIndex(["--profile", "qa", "--", "status"])).toBe(2);
  expect(rechSeparatorIndex(["--profile=qa", "--isolate", "--", "open"])).toBe(2);
  expect(rechSeparatorIndex(["open", "--", "x"])).toBe(-1);     // belongs to the playwright command
  expect(rechSeparatorIndex(["--version"])).toBe(-1);
});

test("rech --version prints rechrome's version without contacting the daemon", async () => {
  const proc = Bun.spawn([process.execPath, `${import.meta.dir}/rechrome.ts`, "--version"], {
    env: cliEnv({ RECHROME_URL: "http://unused-key-0123456789@127.0.0.1:1" }), stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(code).toBe(0);
  const { version } = await Bun.file(`${import.meta.dir}/package.json`).json();
  expect(stdout.trim()).toBe(version);
  expect(stderr).not.toContain("connecting to");
});

test("rech pw --version reaches playwright-cli, not rech", async () => {
  // A stub CLI stands in for playwright-cli behind a stub daemon /run that echoes the forwarded args.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/run") return Response.json({ status: 0, stdout: JSON.stringify((await req.json()).args) + "\n", stderr: "" });
    return new Response("rech server\n");
  } });
  try {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/rechrome.ts`, "pw", "--version"], {
      env: cliEnv({ RECHROME_URL: `http://127.0.0.1:${server.port}/#key=stub-key-0123456789` }), stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout.trim())).toEqual(["--version"]);
    expect(existsSync(join(cliHome, ".rechrome", "client-daemon.log"))).toBe(false);
  } finally { server.stop(true); }
});

test("a large reply reaches a pipe whole (the client waits for stdout before exiting)", async () => {
  const big = "x".repeat(2 * 1024 * 1024) + "\nend\n"; // far past a pipe's 64-128 KiB buffer
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/run") return Response.json({ status: 0, stdout: big, stderr: "" });
    return new Response("rech server\n");
  } });
  try {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/rechrome.ts`, "pw", "--version"], {
      env: cliEnv({ RECHROME_URL: `http://127.0.0.1:${server.port}/#key=stub-key-0123456789` }), stdout: "pipe", stderr: "pipe",
    });
    // Read slowly, like a consumer that is busy, so the pipe fills before the client is done.
    await Bun.sleep(500);
    const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect(code).toBe(0);
    expect(stdout.length).toBe(big.length);
  } finally { server.stop(true); }
});

test("a reader that stops early (| head) is not an error", async () => {
  const big = "x".repeat(2 * 1024 * 1024);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/run") return Response.json({ status: 0, stdout: big, stderr: "" });
    return new Response("rech server\n");
  } });
  try {
    const proc = Bun.spawn(["sh", "-c", `"$0" "$1" pw --version | head -c 5`, process.execPath, `${import.meta.dir}/rechrome.ts`], {
      env: cliEnv({ RECHROME_URL: `http://127.0.0.1:${server.port}/#key=stub-key-0123456789` }), stdout: "pipe", stderr: "pipe",
    });
    const [, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(stdout).toBe("xxxxx");
    expect(stderr).not.toContain("EPIPE");
  } finally { server.stop(true); }
});

test("a reader gone before a download says nothing; a download this machine cannot save is named", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/run") return Response.json({ status: 0, stdout: "saved\n", stderr: "", files: ["a.png"] });
    return new Response("PNG");
  } });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rech-download-")));
  try {
    const env = cliEnv({ RECH_IDENTITY: "cwd", RECHROME_URL: `http://127.0.0.1:${server.port}/#key=stub-key-0123456789` });
    // bun emits the failed write as an 'error' event too; nothing reports it while the download runs.
    const gone = Bun.spawn(["sh", "-c", `"$0" "$1" screenshot | true`, process.execPath, `${import.meta.dir}/rechrome.ts`], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
    const [, goneErr] = await Promise.all([gone.exited, new Response(gone.stderr).text()]);
    expect(goneErr).not.toContain("EPIPE");
    expect(goneErr).toContain(`[rech] downloaded: ${join(dir, ".rechrome", "output", "a.png")}`);
    rmSync(join(dir, ".rechrome", "output", "a.png"));
    mkdirSync(join(dir, ".rechrome", "output", "a.png"));
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/rechrome.ts`, "screenshot"], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(stderr).toContain(`[rech] cannot save ${join(dir, ".rechrome", "output", "a.png")}: EISDIR`);
  } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

// playwright-cli's reply to an unknown command: the error on stderr, its usage listing on stdout.
const playwrightUsage = `Unknown command: listner

Usage: playwright-cli <command> [args] [options]

Core:
  open [url]                  open the browser
  click <target> [button]     perform click on a web page
  screenshot [target]         screenshot of the current page or element
  tab-list                    list all tabs
`;

test("a typo'd command gets a rech hint with the nearest rech or browser command", () => {
  expect(unknownCommandHint(playwrightUsage)).toContain(`unknown command "listner". Did you mean "listener"?`);
  expect(unknownCommandHint(playwrightUsage.replace("listner", "screnshot"))).toContain(`Did you mean "screenshot"?`);
  expect(unknownCommandHint(playwrightUsage.replace("listner", "tab-lst"))).toContain(`Did you mean "tab-list"?`);
  const noGuess = unknownCommandHint(playwrightUsage.replace("listner", "frobnicate"))!;
  expect(noGuess).not.toContain("Did you mean");
  expect(noGuess).toContain("rech pw --help");
  expect(noGuess).not.toContain("Usage: playwright-cli");
  expect(unknownCommandHint("Error: page closed")).toBeNull();
});

test("an unconfigured client is told both ways to connect, without a help dump", () => {
  const message = notConnectedMessage();
  expect(message).toContain("rech setup");
  expect(message).toContain("rech connect");
  expect(message.split("\n")).toHaveLength(3);
});

async function runRech(args: string[], env: Record<string, string | undefined>, stdin?: string) {
  const proc = Bun.spawn([process.execPath, `${import.meta.dir}/rechrome.ts`, ...args], {
    cwd: "/", env: cliEnv(env), stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr };
}

test("wake accepts one URL and only an explicit --focus requests the foreground", () => {
  expect(parseWakeArgs(["wake", "EXAMPLE.org"])).toEqual({ url: "https://example.org/", focus: false });
  expect(parseWakeArgs(["wake", "--focus", "localhost:3000/a b"])).toEqual({ url: "http://localhost:3000/a%20b", focus: true });
  expect(parseWakeArgs(["wake", "about:blank", "--focus"])).toEqual({ url: "about:blank", focus: true });
  for (const invalid of [[], ["--focus"], ["a.test", "b.test"], ["--fg", "a.test"], ["javascript:alert(1)"], ["https://"]])
    expect(() => parseWakeArgs(["wake", ...invalid])).toThrow();
});

test("wake matches the whole URL, prefers the current copy and leaves crashed tabs alone", () => {
  const url = "https://example.org/a_(b)?q=1#top";
  const list = `### Result
- 0: [${url}](${url}2)
- 2: [Failed](${url}) [crashed]
- 4: [A [title]](${url})
- 5: (current) [B](${url})`;
  expect(wakeTab(list, url)).toBe(5);
  expect(wakeTab(list.replace("(current) ", ""), url)).toBe(4);
  expect(wakeTab(list, "https://example.org/a_(b)?q=1")).toBeUndefined();
  expect(wakeTab(list, "https://example.org/a_(b)?q=2#top")).toBeUndefined();
  expect(wakeTab("- 0: (current) [A](https://one.test/a](https://two.test/)\n- 1: [B](https://two.test/)", "https://two.test/")).toBe(1);
  expect(wakeTab("- 0: (current) [A](https://one.test/a](https://two.test/)", "https://one.test/a](https://two.test/")).toBeUndefined();
});

test("wake prints help offline and stops if it cannot inspect the session", async () => {
  const offline = { RECHROME_URL: "", HOME: "/nonexistent-home" };
  const help = await runRech(["-s=work", "wake", "--help"], offline);
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("wake [--focus] <url>");
  const calls: string[][] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== "/run") return new Response("rech server\n");
    const body = await req.json() as { args: string[] };
    calls.push(body.args);
    return Response.json({ status: 1, stdout: "", stderr: "Could not list tabs" });
  } });
  try {
    const env = { ...offline, RECHROME_URL: server.url.href };
    expect((await runRech(["wake", "--focus"], env)).code).toBe(2);
    const failed = await runRech(["-s=work", "wake", "--focus", "example.org"], env);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("Could not list tabs");
    expect(calls).toEqual([["-s=work", "tab-list"]]);
  } finally { server.stop(true); }
});

test("wake keeps the original profile if the fallback changes between requests", async () => {
  const home = mkdtempSync(join(cliHome, "wake-profile-"));
  mkdirSync(join(home, ".rechrome"));
  const received: unknown[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== "/run") return new Response("rech server\n");
    const { args, identity, env } = await req.json() as { args: string[]; identity: { profile?: string }; env: Record<string, string> };
    received.push([args[0], identity.profile, env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY]);
    return Response.json({ status: 0, stdout: args[0] === "tab-list" ? "No open tabs.\n" : "- 0: (current) [A](https://a.test/)\n", stderr: "" });
  } });
  try {
    const listener = { name: "local", host: "127.0.0.1", port: server.port, key: "test-wake-profile-key", profiles: "*" };
    writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));
    // Simulate the settings watcher at exactly the point where tab-list is answered.
    const change = join(home, "change.js");
    writeFileSync(change, `
      const original = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const response = await original(...args);
        if (response.url.endsWith("/run")) process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY = "changed";
        return response;
      };
    `);
    for (const profile of ["initial", undefined]) {
      received.length = 0;
      const env = cliEnv({ HOME: home, RECHROME_URL: server.url.href + "#key=" + listener.key, PLAYWRIGHT_MCP_PROFILE_DIRECTORY: profile });
      const proc = Bun.spawn([process.execPath, "--preload", change, join(import.meta.dir, "rechrome.ts"), "wake", "a.test"], { cwd: home, env, stdout: "ignore", stderr: "ignore" });
      expect(await proc.exited).toBe(0);
      expect(received).toEqual([["tab-list", profile, profile], ["tab-new", profile, profile]]);
    }
  } finally { server.stop(true); }
});

test("wake collects pending files and events before the next command, and reports a refused focus", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rech-wake-")));
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/files/")) { calls.push(path); return new Response("saved"); }
    if (path !== "/run") return new Response("rech server\n");
    const { args } = await req.json() as { args: string[] };
    const cmd = args[0]!;
    calls.push(args.join(" "));
    if (cmd === "focus") return Response.json({ status: 1, stdout: "", stderr: "Cannot focus this tab\n" });
    return Response.json({ status: 0, stdout: `### Result\n- 0: (current) [A](https://a.test/)\n### Events\n- Received ${cmd}.txt\n`, stderr: "", files: [cmd + ".txt"] });
  } });
  try {
    const env = cliEnv({ RECH_IDENTITY: "cwd", RECHROME_URL: server.url.href });
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/rechrome.ts`, "wake", "--focus", "a.test"], {
      cwd: dir, env, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(calls).toEqual(["tab-list", "/files/tab-list.txt", "tab-select 0", "/files/tab-select.txt", "focus 0"]);
    expect(code).toBe(1);
    expect(stderr).toContain("Cannot focus this tab");
    for (const name of ["tab-list.txt", "tab-select.txt"]) {
      expect(stdout).toContain("Received " + name);
      expect(readFileSync(join(dir, ".rechrome", "output", name), "utf8")).toBe("saved");
    }
  } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

test("connect routes stdin, file and environment through the CLI", async () => {
  const requests: string[] = [];
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests.push(new URL(request.url).pathname);
    return new Response("fixture", { status: 409 }); // finish at ping, before saving anything
  } });
  const home = mkdtempSync(join(tmpdir(), "rech-connect-cli-"));
  const url = (source: string) => `http://127.0.0.1:${host.port}/${source}/#key=fixture-connect-key`;
  const env = { HOME: home, RECHROME_URL: "", RECH_CONNECT_URL: url("env") };
  try {
    const file = join(home, "link.txt");
    writeFileSync(file, `# fixture comment\n${url("file")}\n`, { mode: 0o600 });
    for (const [args, source] of [
      [["-"], "stdin"], [["--global", "-"], "stdin"], [["-", "--project"], "stdin"],
      [["--file", file, "--project"], "file"],
      [["--from-env"], "env"], [[], "env"],
    ] as [string[], string][]) {
      const result = await runRech(["connect", ...args], env, url("stdin"));
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("409");
      expect(requests.splice(0)).toEqual([`/${source}/ping`]);
    }
    const empty = await runRech(["connect", "-"], env, "");
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("No link on stdin");
    const conflict = await runRech(["connect", "-", "--file", file], env, url("stdin"));
    expect(conflict.code).toBe(1);
    expect(requests).toEqual([]);
  } finally {
    host.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("remote commands do not depend on the local profile credential registry", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-remote-registry-"));
  mkdirSync(join(home, ".rechrome"));
  writeFileSync(join(home, ".rechrome", "profiles.yaml"), "invalid registry");
  writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [] }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { env: Record<string, string> };
    expect(body.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY).toBe("remote-profile");
    expect(body.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN).toBeUndefined();
    return Response.json({ status: 0, stdout: "remote browser reached\n", stderr: "" });
  } });
  try {
    const result = await runRech(["open", "https://example.com"], {
      HOME: home, USERPROFILE: home,
      RECHROME_URL: `http://127.0.0.1:${server.port}/?profile=remote-profile#key=test-remote-key`,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("remote browser reached");
  } finally { server.stop(true); rmSync(home, { recursive: true, force: true }); }
});

test("serve exits cleanly when another live server holds its port", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-port-conflict-"));
  mkdirSync(join(home, ".rechrome"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("alive") });
  const listener = { name: "local", host: "127.0.0.1", port: server.port, key: "test-port-conflict-key", profiles: "*" };
  writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));
  const savedConnection = 'RECHROME_URL="https://remote.invalid/#saved-device-link"\n';
  const connectionFile = join(home, ".rechrome", ".env.local");
  writeFileSync(connectionFile, savedConnection);
  try {
    const result = await runRech(["serve"], {
      HOME: home, USERPROFILE: home, RECH_TRAY: "0",
      RECHROME_URL: "",
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Port ${server.port} already has a live server`);
    expect(result.stderr).toContain("oxmgr stop rechrome");
    expect(result.stderr).not.toContain("syscall:");
    expect(result.stderr).not.toContain("webrtc: listening");
    expect(readFileSync(connectionFile, "utf8")).toBe(savedConnection);
    expect(await (await fetch(`http://127.0.0.1:${server.port}`)).text()).toBe("alive");
  } finally { server.stop(true); rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("serve daemon preserves the selected share while registering the local host", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-managed-share-"));
  const bin = join(home, "bin");
  mkdirSync(bin); mkdirSync(join(home, ".rechrome"));
  // Fake managers never start, stop, or inspect real processes.
  writeFileSync(join(bin, "oxmgr"), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.5.0; fi\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, "pm2"), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
  const listener = { name: "local", host: "127.0.0.1", port: 13775, key: "test-local-management-key", profiles: "*" };
  writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [listener] }));
  const saved = 'RECHROME_URL="https://remote.invalid/#saved-device-link"\n';
  // Both places a client link is saved: machine-wide, and ~/.env.local, which wins for every
  // project under HOME and which installing the daemon used to overwrite with its own URL.
  const paths = [join(home, ".rechrome", ".env.local"), join(home, ".env.local")];
  for (const path of paths) writeFileSync(path, saved);
  try {
    const result = await runRech(["serve", "daemon"], {
      HOME: home, USERPROFILE: home, PATH: bin, RECH_TRAY: "0", RECH_DAEMON_MANAGER: "oxmgr",
      RECHROME_URL: "https://remote.invalid/#saved-device-link",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Local daemon installed/started");
    for (const path of paths) expect(readFileSync(path, "utf8")).toBe(saved);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("rech --help is generated from the command tree and needs no daemon", async () => {
  const { code, stdout, stderr } = await runRech(["--help"], { RECHROME_URL: "http://unused-key-0123456789@127.0.0.1:1" });
  expect(code).toBe(0);
  for (const text of ["rech setup", "rech status", "rech share [profiles..]", "rech connect [url]", "rech listener", "Browser commands", "rech pw <args>", "RECHROME_URL"])
    expect(stdout).toContain(text);
  expect(stderr).not.toContain("connecting to");
});

test("a browser command with no RECHROME_URL prints the short connect hint and exits 1", async () => {
  const { code, stdout, stderr } = await runRech(["open", "https://example.com"], { RECHROME_URL: "", HOME: "/nonexistent-home" });
  expect(code).toBe(1);
  expect(stderr).toContain("rech connect");
  expect(stdout + stderr).not.toContain("Commands:");
});

test("a typo'd command through a daemon shows the rech hint, not playwright's usage", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname === "/run") {
      const [stderr, stdout] = playwrightUsage.split("\n\n", 2);
      return Response.json({ status: 1, stdout: playwrightUsage.slice(stderr.length + 2), stderr: stderr + "\n" });
    }
    return new Response("rech server\n");
  } });
  try {
    const { code, stdout, stderr } = await runRech(["listner", "ls"], { RECHROME_URL: `http://127.0.0.1:${server.port}/#key=stub-key-0123456789` });
    expect(code).toBe(1);
    expect(stderr).toContain(`Did you mean "listener"?`);
    expect(stdout + stderr).not.toContain("Usage: playwright-cli");
  } finally { server.stop(true); }
});

test.each([
  { stream: "stdout", args: ["--profile", "Profile 2", "-s=notes", "tab-list"], suggestion: 'rech --profile "Profile 2" -s=notes open <url>' },
  { stream: "stderr", args: ["tab-list"], suggestion: "rech open <url>" },
] as const)("a missing session on $stream suggests reopening the same session with rech", async ({ stream, args, suggestion }) => {
  const home = mkdtempSync(join(tmpdir(), "rech-missing-session-"));
  const diagnostic = stream === "stdout" ? "The browser" : "Browser";
  const message = `${diagnostic} 'internal-id' is not open, please run open first\n\n  playwright-cli -s=internal-id open [params]\n`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () =>
    Response.json({ status: 1, [stream]: message }) });
  try {
    const env = { HOME: home, USERPROFILE: home, RECHROME_URL: server.url.href };
    const { code, stdout, stderr } = await runRech([...args], env);
    expect(code).toBe(1);
    expect(stderr).toContain(suggestion);
    expect(stderr).toContain("chrome://extensions");
    expect(stdout + stderr).not.toContain("playwright-cli");
    expect(stdout + stderr).not.toContain("rech -s=internal-id");
    const raw = await runRech(["pw", "tab-list"], env);
    expect(raw[stream]).toContain(message);
  } finally { server.stop(true); rmSync(home, { recursive: true, force: true }); }
});

test("a non-daemon reply (e.g. a proxy 404 under the URL's path prefix) is reported, not JSON-parsed", async () => {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    seen.push(new URL(req.url).pathname);
    return new Response("404 page not found\n", { status: 404 });
  } });
  try {
    const { code, stderr } = await runRech(["pw", "--version"], { RECHROME_URL: `http://127.0.0.1:${server.port}/rechrome/?profile=p#key=stub-key-0123456789` });
    expect(code).toBe(1);
    expect(seen).toContain("/rechrome/run");
    expect(stderr).toContain("HTTP 404");
    expect(stderr).toContain("404 page not found");
    expect(stderr).not.toContain("JSON Parse error");
    expect(existsSync(join(cliHome, ".rechrome", "client-daemon.log"))).toBe(false);
  } finally { server.stop(true); }
});

test.each(["headers", "body"] as const)("status reports a reachable link when the auth probe times out waiting for %s", async (delay) => {
  const home = mkdtempSync(join(tmpdir(), "rech-status-probe-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname !== "/ping") return new Response(null, { status: 401 });
    if (delay === "headers") return new Promise<Response>(() => {});
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"ok":')); },
    }));
  } });
  try {
    mkdirSync(join(home, ".rechrome"));
    const local = { name: "local", host: "127.0.0.1", port: 1, key: "local-listener-for-test", profiles: "*" };
    writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [local] }));
    const { code, stdout } = await runRech(["status"], {
      HOME: home, USERPROFILE: home, PATH: home, RECHROME_URL: server.url.href,
    });
    expect(code).toBe(0);
    expect(stdout).toContain(`reachable  ${server.url.href}`);
    expect(stdout).toContain("HTTP 401");
    expect(stdout).toContain("auth probe timed out");
    expect(stdout).toContain("rech status");
    expect(stdout).not.toMatch(/fresh link|key rejected|stale:/);
  } finally { server.stop(true); rmSync(home, { recursive: true, force: true }); }
});

test("status on a daemon host without oxmgr or pm2 reports it instead of throwing", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-status-"));
  const emptyPath = join(home, "bin");
  mkdirSync(join(home, ".rechrome"), { recursive: true });
  mkdirSync(emptyPath);
  writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [{ name: "local", host: "127.0.0.1", port: 1, key: "k".repeat(20), profiles: "*" }] }));
  try {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/rechrome.ts`, "status"], {
      cwd: home, stdout: "pipe", stderr: "pipe",
      env: { HOME: home, USERPROFILE: home, RECH_NO_CLIENT_DAEMON: "1", PATH: emptyPath, SYSTEMROOT: process.env.SYSTEMROOT ?? "", RECHROME_URL: "http://k@127.0.0.1:1/" },
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(stderr).not.toContain("No daemon process manager found");
    expect(code).toBe(0);
    expect(stdout).toContain("daemon:   not installed (no oxmgr or pm2 on PATH)");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("-h shows a command's help, and a parse error shows it too, above the error", async () => {
  const env = { RECHROME_URL: "http://unused-key-0123456789@127.0.0.1:1" };
  const help = await runRech(["connect", "-h"], env);
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("rech connect [url]");
  expect(help.stdout).toContain("rech share");
  expect(help.stdout).toContain("rech1_");
  const missing = await runRech(["connect"], { RECHROME_URL: "", RECH_CONNECT_URL: "", HOME: "/nonexistent-home" });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("Which link?");
  expect(missing.stderr).toContain("rech connect --file");
  expect(missing.stderr).toContain("rech connect -");
  const nested = await runRech(["listener", "allow", "share"], env);
  expect(nested.code).toBe(1);
  expect(nested.stderr).toContain("rech listener allow <name> <profiles..>");
  expect(nested.stderr.indexOf("rech listener allow")).toBeLessThan(nested.stderr.lastIndexOf("rech:"));
});

const L = (name: string, profiles: string[] | "*", publicUrl?: string) =>
  ({ name, host: "127.0.0.1", port: 1, key: name.padEnd(16, "k"), profiles, prefix: "/", publicUrl });

test("share picks the scoped listener that allows the profile, never the management one", () => {
  const local = L("local", "*");
  expect(chooseShareListener("a@x", [local, L("share", ["a@x"])])).toBe("share");
  expect(chooseShareListener("a@x", [local, L("lan", ["a@x"]), L("proxy", ["a@x"], "https://h/")])).toBe("proxy");
  expect(() => chooseShareListener("a@x", [local, L("one", ["a@x"]), L("two", ["a@x"])])).toThrow(/several listeners \(one, two\)/);
  expect(() => chooseShareListener("a@x", [local, L("share", ["b@x"])])).toThrow(/rech listener allow share "a@x"/);
  expect(() => chooseShareListener("a@x", [local])).toThrow(/Share it:  rech share "a@x" --lan\|--tailscale\|--webrtc/);
});

test("a loose profile match (email name, or 3+ char prefix) is accepted only when unique", () => {
  const c = (label: string, fields: string[], localPart?: string) => ({ id: label, label, fields, localPart });
  const all = [c("work@example.com", ["work@example.com", "example.com", "Profile 2"], "work"), c("work2", ["work2", "Profile 5"]), c("work3", ["work3", "Profile 7"]), c("team-dev", ["team-dev", "Team Dev"])];
  expect(matchProfileLoosely("work", all)?.label).toBe("work@example.com");      // exact email name beats prefixes
  expect(matchProfileLoosely("team", all)?.label).toBe("team-dev");      // unique prefix
  expect(matchProfileLoosely("Team D", all)?.label).toBe("team-dev");    // case-insensitive
  expect(matchProfileLoosely("xample.com", all)).toBeNull();                      // no substring matching
  expect(matchProfileLoosely("exam", all)?.label).toBe("work@example.com");      // a name prefix is fine
  expect(matchProfileLoosely("h", all)).toBeNull();
  expect(matchProfileLoosely("te", all)).toBeNull();                          // prefixes need 3+ characters
  expect(() => matchProfileLoosely("wor", all)).toThrow(/several profiles: work@example.com, work2, work3/);
  expect(matchProfileLoosely("nobody", all)).toBeNull();
});

async function answer(input: string, defaultIndex = 0) {
  const { PassThrough } = await import("node:stream");
  const io = { input: new PassThrough(), output: new PassThrough() };
  let shown = "";
  io.output.on("data", chunk => { shown += chunk; });
  io.input.end(input);
  const value = await promptChoice("Share which profile?", [{ label: "a@x", value: "a" }, { label: "b@x", value: "b" }], defaultIndex, io);
  return { value, shown };
}

test("promptChoice: number, Enter for the default, re-ask on nonsense, q or EOF cancels", async () => {
  expect((await answer("2\n")).value).toBe("b");
  const byDefault = await answer("\n", 1);
  expect(byDefault.value).toBe("b");
  expect(byDefault.shown).toContain("2. b@x  (default)");
  const retried = await answer("9\nx\n1\n");
  expect(retried.value).toBe("a");
  expect(retried.shown).toContain("Enter a number from 1 to 2.");
  expect((await answer("q\n")).value).toBeNull();
  expect((await answer("")).value).toBeNull();
});

test("share with several profiles makes one link for exactly those", async () => {
  expect(await run(["share", "a@x", "b@x", "--listener", "team"])).toEqual([["shareProfiles", ["a@x", "b@x"], { listener: "team", local: undefined, save: undefined }]]);
  expect(await run(["share", "a@x"])).toEqual([["printProfileUri", "a@x", undefined, { local: undefined, save: undefined }]]);
  await expect(run(["share", "a@x", "b@x", "--all"])).rejects.toThrow(/not both/);
});

test("profile rm <name> removes a profile; flags pass through", async () => {
  expect(await run(["profile", "rm", "qa"])).toEqual([["removeProfile", "qa", { yes: undefined, close: undefined }]]);
  expect(await run(["profile", "remove", "qa", "--yes", "--close"])).toEqual([["removeProfile", "qa", { yes: true, close: true }]]);
  await expect(run(["profile", "rm"])).rejects.toThrow(/rech profile rm <name>/);
  await expect(run(["profile", "qa", "extra"])).rejects.toThrow(/rech profile rm/);
});

test("a new share link is named after its profile, not a hash", async () => {
  const { profileSlug, uniqueShareName } = await import("./rechrome.ts");
  expect(profileSlug("personal@example.com")).toBe("personal");
  expect(profileSlug("Jane.Doe@example.com")).toBe("jane-doe");
  expect(profileSlug("Profile 25")).toBe("profile-25");
  expect(profileSlug("@@@")).toBe("profile");
  const taken = [L("personal", ["a@x"]), { ...L("other", ["b@x"]), prefix: "/rechrome/personal-2/" }];
  expect(uniqueShareName("personal", taken)).toBe("personal-3");
  expect(uniqueShareName("work", taken)).toBe("work");
});

test("a new link never takes a reserved name or a mount a proxy already serves", async () => {
  const { uniqueShareName, serveMountsAndFunnel } = await import("./rechrome.ts");
  // share --all / share a b rewrite their listeners' allowlists; a one-profile link must not sit there.
  expect(uniqueShareName("share-all", [])).toBe("share-all-2");
  expect(uniqueShareName("local", [])).toBe("local-2");
  expect(uniqueShareName("share-abc123", [])).toBe("share-abc123-2");
  expect(uniqueShareName("personal", [], ["/rechrome/personal", "/webcode"])).toBe("personal-2");
  const status = {
    Web: { "node.ts.net:443": { Handlers: { "/webcode/": { Proxy: "http://127.0.0.1:4390/webcode/" }, "/rechrome/personal": { Proxy: "http://127.0.0.1:9/x" } } } },
    AllowFunnel: { "node.ts.net:443": true },
  };
  expect(serveMountsAndFunnel(status, "node.ts.net")).toEqual({ mounts: ["/webcode", "/rechrome/personal"], funnel: true });
  expect(serveMountsAndFunnel(status, "other.ts.net").funnel).toBe(false);
  expect(serveMountsAndFunnel({ ...status, AllowFunnel: { "node.ts.net:443": false } }, "node.ts.net").funnel).toBe(false);
  expect(serveMountsAndFunnel(null, "node.ts.net")).toEqual({ mounts: [], funnel: false });
});

// After a Chrome restart the first bridge can time out while a fresh one connects at once.
// The daemon answers an `open` without an address on a live session with its tabs. Only an address turns
// that into a `goto`: an option or the session's name is none.
test("open without an address on a live session shows its tabs, wherever its options are", async () => {
  const calls: string[][] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== "/run") return new Response("rech server\n");
    calls.push(((await req.json()) as { args: string[] }).args);
    return Response.json({ status: 0, stdout: "- 0: (current) [A](https://a.test/)\n", stderr: "", existingSession: true });
  } });
  try {
    for (const args of [["-s=lane", "open"], ["open", "-s=lane"], ["-s=lane", "--raw", "open"], ["open", "--raw"]]) {
      calls.length = 0;
      const { code, stdout } = await runRech(args, { RECHROME_URL: `http://127.0.0.1:${server.port}/#key=stub-key-0123456789`, HOME: "/nonexistent-home" });
      expect({ args, code, words: calls.map(call => call.filter(a => !a.startsWith("-"))) }).toEqual({ args, code: 0, words: [["open"]] });
      expect(stdout).toContain("https://a.test/");
    }
  } finally { server.stop(true); }
}, 30_000);

describe("open retries once when the extension bridge times out", () => {
  const timeout = "Extension connection timeout after 30000ms. Automatic recovery retry failed; reload the Playwright MCP Bridge extension at chrome://extensions and retry.\n";
  async function withDaemon(openResults: Array<{ status: number; stdout: string; stderr: string }>, body: (calls: string[][], url: string) => Promise<void>) {
    const calls: string[][] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      if (new URL(req.url).pathname !== "/run") return new Response("rech server\n");
      const { args } = await req.json() as { args: string[] };
      calls.push(args);
      if (args.includes("close")) return Response.json({ status: 0, stdout: "closed\n", stderr: "" });
      return Response.json(openResults.shift() ?? { status: 1, stdout: "", stderr: "unexpected\n" });
    } });
    try { await body(calls, `http://127.0.0.1:${server.port}/#key=stub-key-0123456789`); } finally { server.stop(true); }
  }

  test("wake answers from the listing when the requested tab is already current", async () => {
    const listing = "### Result\n- 0: (current) [A](https://a.test/)\n### Events\n- New console entries\n";
    await withDaemon([{ status: 0, stdout: listing, stderr: "" }], async (calls, url) => {
      const { code, stdout } = await runRech(["-s=work", "wake", "a.test"], { RECHROME_URL: url });
      expect(code).toBe(0);
      expect(stdout).toContain(listing.trim());
      expect(calls).toEqual([["-s=work", "tab-list"]]);
    });
  });

  test("wake never closes a session on a timeout, even when it had to start one", async () => {
    await withDaemon([
      { status: 1, stdout: "Browser 'work' is not open.\n", stderr: "" },
      { status: 1, stdout: "", stderr: timeout },
    ], async (calls, url) => {
      const { code } = await runRech(["-s=work", "wake", "a.test"], { RECHROME_URL: url });
      expect(code).toBe(1);
      expect(calls).toEqual([["-s=work", "tab-list"], ["-s=work", "open"]]);
    });
  });

  test("wake leaves a blank tab returned by an older daemon alone", async () => {
    await withDaemon([
      { status: 1, stdout: "Browser 'work' is not open.\n", stderr: "" },
      { status: 0, stdout: "### Browser work opened\n", stderr: "" },
      { status: 0, stdout: "- 0: (current) [](about:blank)\n", stderr: "" },
      { status: 0, stdout: "- 1: (current) [A](https://a.test/)\n", stderr: "" },
    ], async (calls, url) => {
      const { code } = await runRech(["wake", "a.test"], { RECHROME_URL: url });
      expect(code).toBe(0);
      expect(calls).toEqual([["tab-list"], ["open"], ["tab-list"], ["tab-new", "https://a.test/"]]);
    });
  });

  test("wake withholds focus if the tab at that number changes after the lookup", async () => {
    await withDaemon([
      { status: 0, stdout: "- 1: [A](https://a.test/)\n", stderr: "" },
      { status: 0, stdout: "- 1: (current) [B](https://b.test/)\n", stderr: "" },
    ], async (calls, url) => {
      const { code, stderr } = await runRech(["wake", "--focus", "a.test"], { RECHROME_URL: url });
      expect(code).toBe(1);
      expect(stderr).toContain("could not confirm");
      expect(calls).toEqual([["tab-list"], ["tab-select", "1"]]);
    });
  });

  test("a timed-out open closes the session and succeeds on the retry", async () => {
    await withDaemon([{ status: 1, stdout: "", stderr: timeout }, { status: 0, stdout: "### Browser opened\n", stderr: "" }], async (calls, url) => {
      const { code, stdout, stderr } = await runRech(["-s=lane", "open", "about:blank"], { RECHROME_URL: url, HOME: "/nonexistent-home" });
      expect(code).toBe(0);
      expect(stdout).toContain("Browser opened");
      expect(stderr).toContain("retrying once");
      expect(calls).toEqual([["-s=lane", "open", "about:blank"], ["-s=lane", "close"], ["-s=lane", "open", "about:blank"]]);
    });
  });

  test("--isolate keeps one throwaway session across the close and the retry", async () => {
    await withDaemon([{ status: 1, stdout: "", stderr: timeout }, { status: 0, stdout: "### Browser opened\n", stderr: "" }], async (calls, url) => {
      const { code } = await runRech(["--isolate", "open", "about:blank"], { RECHROME_URL: url, HOME: "/nonexistent-home" });
      expect(code).toBe(0);
      const sessions = calls.map(a => a.find(x => x.startsWith("-s=")));
      expect(sessions).toHaveLength(3);
      expect(sessions[0]).toMatch(/^-s=iso-[0-9a-f]+$/);
      expect(new Set(sessions).size).toBe(1);
    });
  });

  test("retries only once, then says how to recover", async () => {
    await withDaemon([{ status: 1, stdout: "", stderr: timeout }, { status: 1, stdout: "", stderr: timeout }], async (calls, url) => {
      const { code, stderr } = await runRech(["open", "about:blank"], { RECHROME_URL: url, HOME: "/nonexistent-home" });
      expect(code).toBe(1);
      expect(calls.filter(a => a.includes("open"))).toHaveLength(2);
      expect(stderr).toContain("also after an automatic retry");
      expect(stderr).toContain("rech setup");
    });
  });

  test("other open failures are not retried", async () => {
    await withDaemon([{ status: 1, stdout: "", stderr: "net::ERR_NAME_NOT_RESOLVED\n" }], async (calls, url) => {
      const { code } = await runRech(["open", "https://nope.invalid"], { RECHROME_URL: url, HOME: "/nonexistent-home" });
      expect(code).toBe(1);
      expect(calls).toHaveLength(1);
    });
  });
});

test("RECHROME_PROFILE selects remote profile; flag wins and blank preserves URL default", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-profile-env-"));
  const bodies: any[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname === "/run") {
      bodies.push(await req.json());
      return Response.json({ status: 0, stdout: "ok", stderr: "" });
    }
    return new Response("rech server\n");
  } });
  const env = { HOME: home, USERPROFILE: home, RECHROME_URL: `http://127.0.0.1:${server.port}/?profile=default#key=stub-key-0123456789`, PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "" };
  try {
    for (const [args, value, expected] of [
      [["open", "https://example.com"], "SymphR", "SymphR"],
      [["--profile", "flag", "open", "https://example.com"], "SymphR", "flag"],
      [["open", "https://example.com"], "  ", "default"],
      [["pw", "--profile", "forwarded"], "SymphR", "SymphR"],
    ] as [string[], string, string][]) {
      const result = await runRech(args, { ...env, RECHROME_PROFILE: value });
      expect(result.code).toBe(0);
      const body = bodies.at(-1);
      expect(body.identity.profile).toBe(expected);
      expect(body.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY).toBe(expected);
    }
    expect(bodies.at(-1).args).toEqual(["--profile", "forwarded"]);
  } finally { server.stop(true); rmSync(home, { recursive: true, force: true }); }
});

test("a URL for this machine's own scoped listener goes through the loopback management listener", () => {
  const config = { listeners: [
    { name: "local", host: "127.0.0.1", port: 13775, key: "management-key-0123", profiles: "*" as const },
    { name: "tail", host: "100.64.0.7", port: 13775, key: "scoped-key-0123456", profiles: ["you@x.com"] },
  ] };
  expect(preferManagementListener("http://scoped-key-0123456@100.64.0.7:13775/?profile=you%40x.com", config))
    .toBe("http://127.0.0.1:13775/?profile=you%40x.com#key=management-key-0123");
  expect(preferManagementListener("http://100.64.0.7:13775/#key=scoped-key-0123456&token=t", config))
    .toBe("http://127.0.0.1:13775/#key=management-key-0123&token=t");
  // Another machine's listener, a reverse proxy, HTTPS, or no listeners.json: untouched.
  for (const url of ["http://other-key-0123456@100.64.0.9:13775/", "http://scoped-key-0123456@tak.ts.net/", "https://scoped-key-0123456@100.64.0.7:13775/"])
    expect(preferManagementListener(url, config)).toBe(url);
  expect(preferManagementListener("http://scoped-key-0123456@100.64.0.7:13775/", null)).toBe("http://scoped-key-0123456@100.64.0.7:13775/");
});

describe("--isolate=<name>", () => {
  test("named: a persistent iso_<name> session, the same on every command", () => {
    expect(applyIsolateArg(["--isolate=login", "open", "about:blank"])).toEqual(["open", "about:blank", "-s=iso_login"]);
    expect(applyIsolateArg(["--isolated=login", "click", "e3"])).toEqual(["click", "e3", "-s=iso_login"]);
    expect(isIsoSession("a1b2c3d4-iso_login")).toBe(false); // not reaped on the idle TTL
    expect(isIsoSession("a1b2c3d4-iso_deadbeef")).toBe(false);
  });
  test("bare --isolate stays throwaway", () => {
    const a = applyIsolateArg(["--isolate", "open"]), b = applyIsolateArg(["--isolate", "open"]);
    expect(a[1]).toMatch(/^-s=iso-[0-9a-f]{16}$/);
    expect(a[1]).not.toBe(b[1]);
  });
  test("refuses bad names and a second -s", () => {
    expect(() => applyIsolateArg(["--isolate=", "open"])).toThrow("--isolate=<name>");
    expect(() => applyIsolateArg(["--isolate=a/b", "open"])).toThrow("--isolate=<name>");
    expect(() => applyIsolateArg(["--isolate=x", "-s=y", "open"])).toThrow("not both");
  });
  test("is a rech flag before pw", () => {
    expect(rechSep(["--isolate=login", "pw", "open"])).toBe(1);
  });
  test("session close takes the --isolate name", () => {
    expect(pickSessionName("login", ["iso_login"])).toBe("iso_login");
    expect(pickSessionName("login", ["login", "iso_login"])).toBe("login");
    expect(pickSessionName("other", ["iso_login"])).toBe("other");
  });
});

test("shareLinkParts: an invite's /share/ page is not part of the transport's address", () => {
  const invite = newToken("invite"), reusable = newToken("reusable"), device = newToken("device");
  const legacy = formatToken(new Uint8Array(16).fill(5));
  expect(shareLinkParts(`https://rechrome.pages.dev/share/#${invite}`)).toMatchObject({ token: invite, origin: "https://rechrome.pages.dev/" });
  expect(shareLinkParts(`http://100.64.0.1:13775/rechrome/x/share/#${reusable}`)?.origin).toBe("http://100.64.0.1:13775/rechrome/x/");
  // A listener whose own prefix ends in /share/: its new invite links carry a second share/.
  expect(shareLinkParts(`https://h.example/rechrome/share/share/#${invite}`)?.origin).toBe("https://h.example/rechrome/share/");
  // Links that never had the page segment keep their path: older invites and saved device links.
  expect(shareLinkParts(`https://h.example/rechrome/share/#${legacy}`)?.origin).toBe("https://h.example/rechrome/share/");
  expect(shareLinkParts(`https://h.example/rechrome/share/#${device}&via=webrtc`)).toMatchObject({ origin: "https://h.example/rechrome/share/", webrtc: true });
  expect(shareLinkParts(`https://rechrome.pages.dev/#${legacy}`)?.origin).toBe("https://rechrome.pages.dev/");
});

test("listener page eval can be enabled and disabled explicitly", async () => {
  for (const [flag, enabled] of [["--eval", true], ["--no-eval", false]] as const) {
    const calls = await run(["listener", "set", "qa", flag]);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("setListener");
    expect(calls[0][1]).toBe("qa");
    expect(calls[0][2]).toMatchObject({ evalCode: enabled });
  }
});

test("--on names a computer only in front of the command, in any order with --profile", async () => {
  const { extractOnArg, extractGlobalProfileArg, rechSeparatorIndex } = await import("./rechrome.ts");
  expect(extractOnArg(["--on", "desk", "open", "x"])).toEqual({ args: ["open", "x"], on: "desk" });
  expect(extractOnArg(["--isolate=a", "--on=here", "open"])).toEqual({ args: ["--isolate=a", "open"], on: "here" });
  expect(extractOnArg(["type", "--on", "desk"])).toEqual({ args: ["type", "--on", "desk"], on: undefined });
  for (const args of [["--on", "desk", "--profile", "qa", "open"], ["--profile", "qa", "--on", "desk", "open"]]) {
    const profile = extractGlobalProfileArg(args);
    expect(profile.selector).toBe("qa");
    expect(extractOnArg(profile.args)).toEqual({ args: ["open"], on: "desk" });
  }
  for (const wrong of [["--on"], ["--on="], ["--on", "--profile"], ["--on", "a b", "open"]]) expect(() => extractOnArg(wrong)).toThrow("--on");
  expect(rechSeparatorIndex(["--on", "desk", "pw", "open"])).toBe(2);
  expect(isAudioInvocation(["--on", "desk", "audio"])).toBe(true);
});

test("rech computer: its actions, and options that belong to another one are refused", async () => {
  for (const argv of [["computer"], ["computers"], ["computer", "ls"], ["computer", "list"]]) expect(await run(argv)).toMatchObject([["computer", "ls", undefined, {}]]);
  expect(await run(["computers", "--json"])).toMatchObject([["computer", "ls", undefined, { json: true }]]);
  expect(await run(["computer", "rm", "desk", "--close"])).toMatchObject([["computer", "rm", "desk", { close: true }]]);
  expect(await run(["computer", "set", "desk", "--name", "tower", "--profile", "you@example.com"])).toMatchObject([["computer", "set", "desk", { name: "tower", profiles: ["you@example.com"] }]]);
  expect(await run(["computer", "invite", "--name", "desk"])).toMatchObject([["computerInvite", { name: "desk" }]]);
  const { computerOptionProblem } = await import("./rechrome.ts");
  expect(computerOptionProblem("add", { which: "-", yes: true })).toBeUndefined();
  expect(computerOptionProblem("add", { close: true })).toContain("has no --close");
  expect(computerOptionProblem("rm", {})).toContain("Which computer?");
  expect(computerOptionProblem("invite", { which: "desk" })).toContain("--name desk");
});
