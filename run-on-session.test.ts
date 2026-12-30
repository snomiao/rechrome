// The daemon sends commands to a session's process itself instead of starting the CLI for each (runOnSession in
// serve.ts). Both must send the same request, print the same and exit the same. Needs vendor/ (bun install).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { pointerWire } from "./editor-input.ts";
import { TimeoutStreak, commandTime, loadReadCommand, runOnSession } from "./serve.ts";

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const CLI = join(import.meta.dir, "vendor", "playwright-cli", "playwright-cli.js");
const read = loadReadCommand(CLI)!;
const { commands } = JSON.parse(readFileSync(join(dirname(CLI), "node_modules", "playwright-core", "lib", "tools", "cli-client", "help.json"), "utf8")) as { commands: Record<string, { args: string[]; flags: Record<string, string> }> };

let root: string;
const servers: Server[] = [];
const savedDir = process.env.PLAYWRIGHT_DAEMON_SESSION_DIR;
type Answer = (params: any) => object | undefined | Promise<object | undefined>;

beforeAll(() => {
  root = realpathSync(mkdtempSync("/tmp/ros-")); // short: a socket's path has to fit 104 bytes on macOS
  mkdirSync(join(root, ".playwright")); // the CLI finds a session through the workspace, the nearest folder with this
  mkdirSync(join(root, "d", "0123456789abcdef"), { recursive: true });
  process.env.PLAYWRIGHT_DAEMON_SESSION_DIR = join(root, "d");
});
afterAll(() => {
  for (const server of servers) server.close();
  if (savedDir === undefined) delete process.env.PLAYWRIGHT_DAEMON_SESSION_DIR; else process.env.PLAYWRIGHT_DAEMON_SESSION_DIR = savedDir;
  rmSync(root, { recursive: true, force: true });
});

/** A stand-in for a session's process: keeps what it is sent, and hangs up when `answer` has nothing. */
async function session(name: string) {
  const socketPath = join(root, `${name}.sock`), sent: any[] = [];
  const self = { answer: (() => ({ result: { text: "### Result\ndone", isError: false } })) as Answer, own: new Set<string>(), downloaded: [] as { name: string; path: string }[] };
  const server = createServer(socket => {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", async chunk => {
      text += chunk;
      if (!text.endsWith("\n")) return;
      const { id, method, params } = JSON.parse(text);
      if (method === "run") sent.push(params);
      const reply: any = method === "run" ? await self.answer(params) : method === "wrote" ? { result: params.files.filter((f: string) => self.own.has(f)) }
        : method === "takeDownloaded" ? { result: self.downloaded.splice(0) } : { error: `Unknown method: ${method}` };
      if (params.handsOver && self.downloaded.length) reply.result.downloaded = self.downloaded.splice(0);
      if (reply) socket.write(`${JSON.stringify({ id, ...reply })}\n`); else socket.end();
    });
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(socketPath, done));
  writeFileSync(join(root, "d", "0123456789abcdef", `${name}.session`), JSON.stringify({ name, version: "0.0.0", timestamp: 1, socketPath, workspaceDir: root, cli: {}, browser: { browserName: "chromium", launchOptions: {} } }));
  return Object.assign(self, {
    sent, s: `-s=${name}`,
    async cli(args: string[]) {
      sent.length = 0;
      const proc = Bun.spawn(["node", CLI, ...args], { cwd: root, env: { PATH: process.env.PATH, HOME: root, PLAYWRIGHT_DAEMON_SESSION_DIR: join(root, "d"), PLAYWRIGHT_SOCKETS_DIR: join(root, "s") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { status, stdout, stderr, sent: [...sent] };
    },
    async daemon(args: string[], timeoutMs = 5_000) {
      sent.length = 0;
      const result = await runOnSession(args, name, root, timeoutMs, { read });
      return result && { ...result, sent: [...sent] };
    },
  });
}

/** Each item in one of 8 lanes, so that the CLI's starts overlap. */
async function inLanes<T>(prefix: string, items: T[], run: (s: Awaited<ReturnType<typeof session>>, item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const lane = await session(`0123abcd-${prefix}${i}`);
    for (let item; (item = queue.shift()) !== undefined;) await run(lane, item);
  }));
}

// These end browsers, open or install one: not from a test. They must be left to the CLI like its other own commands.
const NOT_RUN = new Set(["open", "attach", "install", "install-browser", "kill-all", "close-all", "delete-data", "show"]);

test("every command either goes to the session as the CLI sends it, or is left to the CLI", async () => {
  let direct = 0;
  await inLanes("all", Object.entries(commands), async (lane, [name, { args, flags }]) => {
    const line = [name, ...args.map((_, i) => `value ${i}`), ...Object.entries(flags).map(([flag, type]) => type === "boolean" ? `--${flag}` : `--${flag}=x`), lane.s];
    const mine = await lane.daemon(line);
    if (mine) direct++;
    if (NOT_RUN.has(name)) return expect([name, mine]).toEqual([name, undefined]);
    const theirs = await lane.cli(line);
    expect([name, mine]).toEqual([name, theirs.sent.length ? theirs : undefined]);
  });
  expect(direct).toBeGreaterThan(60);
}, 120_000);

const text = (text: string, isError = false) => ({ result: { text, isError } });
const CASES: [string, string[], Answer?][] = [
  ["raw", ["--raw", "eval", "() => 1"]],
  ["json after the command", ["eval", "() => 1", "--json"]],
  ["literal text", ["type", "--", "--submit"]],
  ["negated option", ["type", "text", "--no-submit"]],
  ["an option twice", ["drop", "e1", "--data=a=1", "--data=b=2"]],
  ["an empty value", ["fill", "e1", ""]],
  ["-s beside --session", ["eval", "1", "--session=other"]],
  ["text that isn't ASCII", ["type", "über 日本語 😀"], () => text("### Result\nüber 日本語 😀\n\"x\"")],
  ["a big answer", ["snapshot"], () => text("x".repeat(3_000_000))],
  ["an empty answer", ["eval", "1", "--raw"], () => text("")],
  ["the page's error", ["run-code", "async page => { throw new Error('boom') }"], () => text("### Error\nError: boom", true)],
  ["the page's error as JSON", ["--json", "run-code", "x"], () => text("{\n  \"isError\": true,\n  \"error\": \"boom\"\n}", true)],
  ["the session refuses the command", ["mousemove", "a", "b"], () => ({ error: "error: 'x' argument: expected number" })],
  ["the session hangs up", ["click", "e1"], () => undefined],
];
test("options, literal text and failures come out as from the CLI", async () => {
  await inLanes("case", CASES, async (lane, [what, line, answer]) => {
    if (answer) lane.answer = answer; else lane.answer = () => text("### Result\ndone");
    const theirs = await lane.cli([lane.s, ...line]);
    expect([what, theirs.sent.length]).toEqual([what, 1]);
    expect([what, await lane.daemon([lane.s, ...line])]).toEqual([what, theirs]);
  });
}, 60_000);

test("wake asks for the ready document on just its own tab-new request", async () => {
  const name = "0123abcd-wake", lane = await session(name);
  const line = ["tab-new", "https://example.org/", lane.s];
  await runOnSession(line, name, root, 1_000, { read, wake: true });
  await runOnSession(line, name, root, 1_000, { read });
  expect(lane.sent[0]).toEqual({ ...lane.sent[1], wake: true });
  expect(lane.sent[1]).not.toHaveProperty("wake");
});

test("a mistake, another session and a closed one are left to the CLI, and nothing is sent", async () => {
  const lane = await session("0123abcd-left");
  for (const line of [["evil"], ["click", "--bogus"], ["click", "a", "b", "c", "d"], ["type", "x", "--submit=yes"], ["eval", "1", "--help"], ["eval", "1", "-s=other"], []])
    expect([line, await lane.daemon([...line, lane.s])]).toEqual([line, undefined]);
  expect(await lane.daemon(["eval", "1"])).toBeUndefined();
  expect(await runOnSession(["eval", "1", "-s=gone"], "gone", root, 1_000, { read })).toBeUndefined();
  expect(lane.sent).toEqual([]);
  expect(loadReadCommand("/usr/bin/playwright-cli-multi-tab")).toBeUndefined();
});

test("a command is never sent twice: when no answer comes in time, that is the result", async () => {
  const lane = await session("0123abcd-late");
  lane.answer = () => { Bun.sleepSync(300); return text("too late"); };
  expect(await lane.daemon(["click", "e1", lane.s], 200)).toMatchObject({ status: 1, stdout: "", stderr: "Command timed out after 0.2s\n", timedOut: true });
  expect(lane.sent).toHaveLength(1);
});

/** A real daemon in a home of its own, whose CLI notes every start. */
async function startDaemon(name: string, settings: Record<string, string> = {}) {
  const home = join(root, name), started = join(home, "started.log");
  for (const dir of [".rechrome", "secret-rules", "s", "cli", "d/0123456789abcdef"]) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
  for (const file of MODULES) copyFileSync(join(import.meta.dir, file), join(home, file));
  symlinkSync(join(import.meta.dir, "node_modules"), join(home, "node_modules"), "junction");
  symlinkSync(join(dirname(CLI), "node_modules"), join(home, "cli", "node_modules"), "junction");
  writeFileSync(join(home, "cli", "playwright-cli.js"), `require("fs").appendFileSync(${JSON.stringify(started)}, process.argv.slice(2).join(" ") + "\\n");\nrequire(${JSON.stringify(CLI)});\n`);
  writeFileSync(started, "");
  writeFileSync(join(home, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "test-token" } }));
  const key = "r".repeat(24), headers = { Authorization: `Bearer ${key}` };
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), base = `http://127.0.0.1:${reserve.port}`;
  const env = { HOME: home, USERPROFILE: home, PLAYWRIGHT_SOCKETS_DIR: join(home, "s"), PLAYWRIGHT_DAEMON_SESSION_DIR: join(home, "d"), PLAYWRIGHT_CLI: `node ${join(home, "cli", "playwright-cli.js")}`, RECHROME_URL: base.replace("//", `//${key}@`) + "/" };
  reserve.stop(true);
  const proc = Bun.spawn([process.execPath, join(home, "rechrome.ts"), "serve"], {
    // The developer's own settings (.env.local, loaded by other test files) must not leak in.
    cwd: home, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))), ...env, ...settings }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
  });
  for (let i = 0; i < 100 && !(await fetch(`${base}/ping`, { headers }).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);
  const run = async (...args: string[]) => (await fetch(`${base}/run`, { method: "POST", headers, body: JSON.stringify({ identity: { key: "/worktree", profile: "qa" }, args, env: { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "qa", PLAYWRIGHT_MCP_EXTENSION_ID: "a".repeat(32), PLAYWRIGHT_MCP_EXTENSION_TOKEN: "test-token" } }) })).json() as Promise<{ status: number; stdout: string; stderr: string; files: string[]; existingSession?: boolean }>;
  const fetchFile = (file: string) => fetch(`${base}/files/${file}`, { headers });
  return {
    run, proc, fetchFile,
    get: async (file: string) => (await fetchFile(file)).text(),
    startsOfCli: () => { const text = readFileSync(started, "utf8"); writeFileSync(started, ""); return text; },
    /** Opens a stand-in for the browser of `rech -s=<name>`, known to this daemon. */
    async open(name: string) {
      const { stdout, stderr } = await run(`-s=${name}`, "tab-list"); // not open yet: the CLI says so, with the daemon's name for it
      const full = `${stdout}${stderr}`.match(/browser '([0-9a-f]{8}-\w+)' is not open/)![1]!;
      const lane = await session(full);
      copyFileSync(join(root, "d", "0123456789abcdef", `${full}.session`), join(home, "d", "0123456789abcdef", `${full}.session`));
      return lane;
    },
    [Symbol.asyncDispose]: async () => { proc.kill(); await proc.exited; },
  };
}

const NO_PASSWORDS = text(JSON.stringify({ result: JSON.stringify({ values: [], failedFrames: 0 }) }));

test("commands that time out side by side count as one timeout, not as a session or daemon that hangs", () => {
  const sideBySide = new TimeoutStreak();
  expect([[0, 60], [1, 61], [2, 62], [59, 119]].map(([from, to]) => sideBySide.add(from!, to))).toEqual([1, 1, 1, 1]);
  const inTurn = new TimeoutStreak();
  expect([[0, 60], [60, 120], [125, 185]].map(([from, to]) => inTurn.add(from!, to))).toEqual([1, 2, 3]);
});

test("a command that had to wait first still ends before the client gives up (70 s)", () => {
  expect([0, 5_000, 20_000, 40_000, 65_000].map(commandTime)).toEqual([60_000, 60_000, 46_000, 26_000, 15_000]);
});

test("a daemon answers for an open session without starting the CLI: result, failure, masking, the open check", async () => {
  await using daemon = await startDaemon("h");
  const { run } = daemon;
  const lane = await daemon.open("x");
  const name = lane.s.slice(3);
  expect(daemon.startsOfCli()).toBe(`tab-list -s=${name}\n`);
  lane.answer = ({ args }) => {
    const [command, value] = args._;
    if (command === "tab-list") return text("### Result\n- 0: (current) [Title](https://a.test/)");
    if (command === "run-code" && !String(value).includes("boom")) return text(JSON.stringify({ result: JSON.stringify({ values: ["hunter2-secret"], failedFrames: 0 }) })); // the scan for password fields
    if (command === "run-code") return text("### Error\nError: boom", true);
    if (command === "snapshot") return text("### Snapshot\n```yaml\n- textbox \"Password\" [ref=e1]: hunter2-secret\n```");
    return text("### Result\n42");
  };
  expect(await run("-s=x", "eval", "() => 42", "--wait=none")).toMatchObject({ status: 0, stdout: "### Result\n42\n", stderr: "" });
  // Not as an option: a session from before it had this one would refuse the command.
  expect(lane.sent.at(-1)).toMatchObject({ args: { _: ["eval", "() => 42"] }, wait: "none", raw: false, json: false });
  expect(lane.sent.at(-1).args).not.toHaveProperty("wait");
  expect(await run("-s=x", "run-code", "async page => { throw new Error('boom') }")).toMatchObject({ status: 1, stdout: "### Error\nError: boom\n" });
  lane.sent.length = 0;
  const shown = await run("-s=x", "snapshot");
  expect(shown.status).toBe(0);
  expect(shown.stdout).toContain("Password");
  expect(shown.stdout).not.toContain("hunter2");
  // The scan only reads: it doesn't wait for the page to settle.
  expect(lane.sent.map(p => [p.args._[0], p.wait])).toEqual([["snapshot", undefined], ["run-code", "none"]]);
  // Also where the page comes without a snapshot's heading; and nothing comes when the fields can't be read.
  const withFields = lane.answer;
  const line = '- textbox "Word" [ref=e1]: hunter3-secret';
  let values: string[] | undefined = ["hunter3-secret"];
  lane.answer = ({ args, json }) => args._[0] === "run-code" ? values ? text(JSON.stringify({ result: JSON.stringify({ values, failedFrames: 0 }) })) : text("### Error\nno", true)
    : text(args._[0] === "find" ? `### Result\nFound 1 match for "Word":\n\n${line}` : json ? JSON.stringify({ snapshot: line }) : line);
  for (const fails of [false, true]) {
    if (fails) values = undefined;
    for (const args of [["find", "Word"], ["--raw", "snapshot"], ["snapshot", "--json"]]) {
      const answer = await run("-s=x", ...args);
      expect([args, answer.stdout.includes("hunter3"), answer.stdout.includes("withheld"), answer.stdout.includes("Word")]).toEqual([args, false, fails, !fails]);
    }
  }
  // Why a command failed is always said.
  lane.answer = ({ args }) => args._[0] === "run-code" ? text("### Error\nno", true) : text("### Error\nNo match", true);
  expect((await run("-s=x", "find", "Word")).stdout).toContain("No match");
  lane.answer = withFields;
  // `open` without an address on an open session lists its tabs. It is open, too, when it reports a script's late failure.
  expect(await run("-s=x", "open")).toMatchObject({ status: 0, existingSession: true, stdout: "### Result\n- 0: (current) [Title](https://a.test/)\n" });
  const answer = lane.answer;
  lane.answer = params => params.args._[0] === "tab-list" ? text("### Error\nTypeError: too late\n### Result\n- 0: (current) [Title](https://a.test/)", true) : answer(params);
  expect(await run("-s=x", "open")).toMatchObject({ existingSession: true });
  // A tab may still be where it started.
  lane.answer = () => text("### Result\n- 0: (current) [](chrome-extension://abc/connect.html?token=test-token&client=x)");
  expect((await run("-s=x", "tab-list")).stdout).toContain("connect.html?token=***&client=x");
  const opened = await run("-s=x", "open");
  expect(opened.existingSession).toBe(true);
  expect(opened.stdout).toContain("connect.html?token=***&client=x");
  lane.answer = answer;
  expect(daemon.startsOfCli()).toBe("");
  // What the CLI has to explain, it still explains.
  const wrong = await run("-s=x", "click", "e1", "--bogus");
  expect(wrong.status).toBe(1);
  expect(wrong.stderr + wrong.stdout).toContain("--bogus");
  expect(daemon.startsOfCli()).toBe(`click e1 --bogus -s=${name}\n`);
}, 60_000);

test("a page's download is still there for a second try, when the first one broke off", async () => {
  await using daemon = await startDaemon("g");
  const lane = await daemon.open("download"), body = "download\n".repeat(3_000_000);
  lane.answer = ({ args, cwd }) => {
    if (args._[0] !== "click") return NO_PASSWORDS;
    mkdirSync(join(cwd, ".playwright-cli"), { recursive: true });
    writeFileSync(join(cwd, ".playwright-cli", "big.bin"), body);
    return text('### Result\nclicked\n### Events\n- Downloaded file big.bin to ".playwright-cli/big.bin"');
  };
  const { files } = await daemon.run("-s=download", "click", "e1");
  expect(files).toEqual([".playwright-cli/big.bin"]);
  const partly = (await daemon.fetchFile(files[0]!)).body!.getReader();
  expect((await partly.read()).value!.length).toBeLessThan(body.length);
  await partly.cancel();
  await Bun.sleep(300);
  // Also after a whole one: the daemon can't see what became of the last part.
  for (const _ of [1, 2]) expect((await daemon.get(files[0]!)) === body).toBe(true);
}, 60_000);

test("a download is handed over once, and a newer one of the same name is not lost", async () => {
  const keptFor = 1500;
  await using daemon = await startDaemon("n", { RECH_DOWNLOAD_FETCHED_MS: String(keptFor) });
  const lane = await daemon.open("names");
  let isSlow = false;
  lane.answer = async ({ args, cwd }) => {
    const [command, body] = args._;
    if (command === "run-code") return NO_PASSWORDS;
    if (command === "eval") return text("### Result\n1\n### Events\n- Downloading file report.pdf ...");
    mkdirSync(join(cwd, ".playwright-cli"), { recursive: true });
    writeFileSync(join(cwd, ".playwright-cli", "report.pdf"), body);
    if (isSlow) await Bun.sleep(keptFor + 1000);
    return text('### Result\nclicked\n### Events\n- Downloading file report.pdf ...\n- Downloaded file report.pdf to ".playwright-cli/report.pdf"');
  };
  const january = await daemon.run("-s=names", "click", "January");
  expect(january.files).toEqual([".playwright-cli/report.pdf"]); // named twice, listed once
  expect(await daemon.get(january.files[0]!)).toBe("January");
  // The next one is still running: its name is mentioned, and the file is the old one.
  expect((await daemon.run("-s=names", "eval", "1")).files).toEqual([]);
  // It is there when the time of the first one is over.
  isSlow = true;
  const february = await daemon.run("-s=names", "click", "February");
  expect(february.files).toEqual([".playwright-cli/report.pdf"]);
  expect(await daemon.get(february.files[0]!)).toBe("February");
}, 60_000);

test("a file that arrives when nobody asks comes with the next command, whatever it is (#200)", async () => {
  await using daemon = await startDaemon("l");
  const lane = await daemon.open("late"), folder = join(root, "l", ".rechrome", "output", ".playwright-cli");
  mkdirSync(folder, { recursive: true });
  const arrive = (name: string) => {
    const path = join(folder, name), anHourAgo = Date.now() / 1000 - 3600;
    writeFileSync(path, `from ${name}`);
    utimesSync(path, anHourAgo, anHourAgo);
    return { name, path };
  };
  let says = "### Result\n2";
  lane.answer = ({ args }) => args._[0] === "run-code" ? NO_PASSWORDS : text(says);
  lane.downloaded = [arrive("slow.csv")];
  const { stdout, files } = await daemon.run("-s=late", "--raw", "eval", "1 + 1");
  expect([stdout, files]).toEqual(["### Result\n2\n", [".playwright-cli/slow.csv"]]);
  expect(await daemon.get(files[0]!)).toBe("from slow.csv");
  expect((await daemon.run("-s=late", "eval", "1 + 1")).files).toEqual([]);
  // What rech asks the session for itself leaves the news to the next command: the search for passwords, the check before `open`.
  lane.sent.length = 0;
  says = "### Snapshot\n```yaml\n- button\n```";
  await daemon.run("-s=late", "snapshot");
  await daemon.run("-s=late", "open", "https://a.test/");
  expect(lane.sent.map(({ args, aside, handsOver }) => [args._[0], aside, handsOver])).toEqual([
    ["snapshot", undefined, true], ["run-code", true, undefined],
    ["tab-list", true, undefined], ["goto", undefined, true], ["run-code", true, undefined]]);
  // A session from before this only has the text, and a page may have written that: an old file stays where it is.
  arrive("old.csv");
  says = '### Events\n- Downloaded file old.csv to ".playwright-cli/old.csv"';
  expect((await daemon.run("-s=late", "eval", "1")).files).toEqual([]);
  // Nothing from outside of the session's folder.
  writeFileSync(join(root, "l", "private.txt"), "private");
  symlinkSync(join(root, "l", "private.txt"), join(folder, "link.csv"));
  lane.downloaded = [{ name: "a.txt", path: join(root, "l", "private.txt") }, { name: "link.csv", path: join(folder, "link.csv") }, { name: "gone.csv", path: join(folder, "gone.csv") }];
  expect((await daemon.run("-s=late", "eval", "1")).files).toEqual([]);
  expect(readFileSync(join(root, "l", "private.txt"), "utf8")).toBe("private");
  // The last chance.
  lane.downloaded = [arrive("last.csv")];
  const closed = await daemon.run("-s=late", "close");
  expect(closed.files).toEqual([".playwright-cli/last.csv"]);
  expect(await daemon.get(closed.files[0]!)).toBe("from last.csv");
}, 60_000);

test("a newer download of a fetched name is looked at for secrets, and none outlives its time or the daemon", async () => {
  const secret = "hunter2-secret";
  await using daemon = await startDaemon("o", { RECH_DOWNLOAD_PICKUP_MS: "1500" });
  const lane = await daemon.open("exports");
  let folder = "";
  lane.answer = ({ args, cwd }) => {
    const [command, name, body] = args._;
    if (command === "run-code") return text(JSON.stringify({ result: JSON.stringify({ values: [secret], failedFrames: 0 }) }));
    if (command === "snapshot") return text("### Snapshot\n```yaml\n- textbox [ref=e1]\n```");
    folder = join(cwd, ".playwright-cli");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, String(name)), String(body));
    return text(`### Events\n- Downloaded file ${name} to ".playwright-cli/${name}"`);
  };
  const download = async (name: string, body: string) => (await daemon.run("-s=exports", "fill", name, body)).files[0]!;
  await daemon.run("-s=exports", "snapshot"); // from now on, the daemon knows the secret

  const data = await download("data.json", "first");
  expect(await daemon.get(data)).toBe("first");
  writeFileSync(join(folder, "data.json"), `{"key":"${secret}"}`); // one that was still on its way when its command returned
  expect(await daemon.get(data)).toBe('{"key":"***"}');

  // Nobody fetches this one. It was changed on disk after it had come.
  await download("keys.json", `{"key":"${secret}"}`);
  expect(readFileSync(join(folder, "keys.json"), "utf8")).toBe('{"key":"***"}');
  for (const end = Date.now() + 10_000; existsSync(join(folder, "keys.json")); await Bun.sleep(100)) expect(Date.now()).toBeLessThan(end);

  expect(await daemon.get(await download("last.json", "x"))).toBe("x");
  expect(existsSync(join(folder, "last.json"))).toBe(true); // for a client that has to ask again
  if (process.platform === "win32") return;
  daemon.proc.kill();
  await daemon.proc.exited;
  expect(existsSync(join(folder, "last.json"))).toBe(false);
  expect(daemon.proc.signalCode).toBe("SIGTERM");
}, 60_000);

test("what is recorded or captured in a session doesn't hold up the snapshots of its other commands", async () => {
  await using daemon = await startDaemon("r");
  const lane = await daemon.open("filmed"), captures = Promise.withResolvers<object>();
  let n = 0, isCapturing = Promise.withResolvers<void>();
  lane.answer = ({ args, cwd }) => {
    if (args._[0] === "run-code") {
      if (!/__rechRecord|page\.on\("response"/.test(String(args._[1]))) return NO_PASSWORDS;
      isCapturing.resolve();
      return captures.promise;
    }
    const file = `.playwright-cli/page-${++n}.yml`;
    mkdirSync(join(cwd, ".playwright-cli"), { recursive: true });
    writeFileSync(join(cwd, file), `- heading "Page ${n}"\n`);
    return text(`### Snapshot\n- [Snapshot](${file})`);
  };
  const running: Promise<unknown>[] = [];
  for (const command of [["record", "--seconds", "30", "--format", "mjpeg"], ["read-headers", "--allow-domain=a.test", "--seconds=30"]]) {
    isCapturing = Promise.withResolvers<void>();
    running.push(daemon.run("-s=filmed", ...command));
    await isCapturing.promise;
    const { files } = await daemon.run("-s=filmed", "click", "e1");
    expect(files).toEqual([`.playwright-cli/page-${n}.yml`]);
    expect(await Promise.race([daemon.get(files[0]!), Bun.sleep(10_000).then(() => "it waits")])).toBe(`- heading "Page ${n}"\n`);
  }
  captures.resolve({ error: "the test is over" });
  await Promise.all(running);
}, 60_000);

test("a snapshot file comes at once while other sessions work, unless one of them may have written it", async () => {
  await using daemon = await startDaemon("f");
  const [mine, other] = [await daemon.open("mine"), await daemon.open("other")];
  let folder = "";
  const write = (cwd: string, file: string, body: string) => { folder = join(cwd, ".playwright-cli"); mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, file), body); };
  let n = 0;
  mine.answer = ({ args, cwd }) => {
    if (args._[0] === "run-code") return NO_PASSWORDS;
    if (args._[0] === "eval") return text(`### Result\n${args._[1]}`);
    const file = `page-${++n}.yml`;
    write(cwd, file, `- heading "Page ${n}"\n`);
    if (args._[0] === "goto") mine.own.add(join(folder, file)); // else as an older session, which can't say that it is its own
    return text(`### Page\n- Page URL: https://a.test/\n### Snapshot\n- [Snapshot](.playwright-cli/${file})`);
  };
  // A command of the other session that takes as long as the test wants.
  const busy = () => { const done = Promise.withResolvers<object>(); other.answer = () => done.promise; const reply = daemon.run("-s=other", "eval", "() => 1"); return async () => { done.resolve(text("### Result\n1")); await reply; }; };
  const timed = async (file: string) => { const t = Date.now(); return { text: await daemon.get(file), ms: Date.now() - t }; };
  const soon = (get: Promise<unknown>) => Promise.race([get.then(() => true), Bun.sleep(700).then(() => false)]);

  const endFirst = busy();
  await Bun.sleep(200);
  const own = await daemon.run("-s=mine", "goto", "https://a.test");
  expect(own.files).toEqual([".playwright-cli/page-1.yml"]);
  const got = await timed(own.files[0]!);
  expect(got.text).toBe('- heading "Page 1"\n');
  expect(got.ms).toBeLessThan(5_000); // the other one is still at it
  // Somebody writes into it after its check: it waits.
  writeFileSync(join(folder, "page-1.yml"), "- textbox: not checked yet\n");
  expect(await soon(daemon.get(own.files[0]!))).toBe(false);

  // An answer names a file from before its command, which looks for passwords only in what it wrote itself.
  const late = join(folder, "page-late.yml");
  writeFileSync(late, "- textbox: not checked yet\n");
  utimesSync(late, new Date(Date.now() - 5_000), new Date(Date.now() - 5_000));
  mine.own.add(late);
  const named = await daemon.run("-s=mine", "eval", ".playwright-cli/page-late.yml");
  expect(named.files).toEqual([".playwright-cli/page-late.yml"]);
  expect(await soon(daemon.get(named.files[0]!))).toBe(false);

  // Not known to be its own: it waits for the command in flight, past Bun's limit of 10 s for a silent request, but
  // not for one that starts later, unless that one writes into it.
  const [two, three] = [await daemon.run("-s=mine", "reload"), await daemon.run("-s=mine", "reload")];
  const waiting = daemon.get(two.files[0]!), rewritten = daemon.get(three.files[0]!);
  // By the time a later request is answered, the daemon has seen these.
  const seen = async () => { for (let i = 0; i < 3; i++) await daemon.get("none.yml"); };
  await seen();
  const endSecond = busy();
  await seen();
  writeFileSync(join(folder, "page-3.yml"), "- textbox: not checked yet\n");
  await Bun.sleep(12_000);
  expect(await soon(waiting)).toBe(false);
  await endFirst();
  expect(await waiting).toBe('- heading "Page 2"\n');
  expect(await soon(rewritten)).toBe(false);
  await endSecond();
  expect(await rewritten).toContain("textbox");
}, 60_000);

test("a number below 0 reaches the session as a number, by both ways", async () => {
  const mine = await session("0123abcd-wheel");
  for (const [args, params] of [[["mousewheel", "0", "-300"], ["0", "-300"]], [["mousewheel", "-50", "12.5"], ["-50", "12.5"]], [["mousemove", "10", "-5"], ["10", "-5"]], [["mousewheel", "--raw", "0", "-300"], ["0", "-300"]]] as const) {
    const wire = pointerWire(args, true)!;
    expect((await mine.cli([mine.s, ...wire])).sent.map(p => p.args._.map(String))).toEqual([[args[0], ...params]]);
    expect((await mine.daemon([mine.s, ...wire]))!.sent.map((p: any) => p.args._.map(String))).toEqual([[args[0], ...params]]);
  }
  // Without the `--` too, since Playwright 1.67. Before, the CLI took it for an option.
  expect((await mine.cli([mine.s, "mousewheel", "0", "-300"])).sent.map(p => p.args._.map(String))).toEqual([["mousewheel", "0", "-300"]]);
});
