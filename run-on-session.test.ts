// The daemon sends commands to a session's process itself instead of starting the CLI for each (runOnSession in
// serve.ts). Both must send the same request, print the same and exit the same. Needs vendor/ (bun install).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { loadReadCommand, runOnSession } from "./serve.ts";

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const CLI = join(import.meta.dir, "vendor", "playwright-cli", "playwright-cli.js");
const read = loadReadCommand(CLI)!;
const { commands } = JSON.parse(readFileSync(join(dirname(CLI), "node_modules", "playwright-core", "lib", "tools", "cli-client", "help.json"), "utf8")) as { commands: Record<string, { args: string[]; flags: Record<string, string> }> };

let root: string;
const servers: Server[] = [];
const savedDir = process.env.PLAYWRIGHT_DAEMON_SESSION_DIR;
type Answer = (params: any) => object | undefined;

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
  const self = { answer: (() => ({ result: { text: "### Result\ndone", isError: false } })) as Answer };
  const server = createServer(socket => {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", chunk => {
      text += chunk;
      if (!text.endsWith("\n")) return;
      const { id, method, params } = JSON.parse(text);
      if (method !== "run") return void socket.write(`${JSON.stringify({ id, error: `Error: Unknown method: ${method}` })}\n`);
      sent.push(params);
      const reply = self.answer(params);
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
      const result = await runOnSession(args, name, root, timeoutMs, read);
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

test("a mistake, another session and a closed one are left to the CLI, and nothing is sent", async () => {
  const lane = await session("0123abcd-left");
  for (const line of [["evil"], ["click", "--bogus"], ["click", "a", "b", "c", "d"], ["type", "x", "--submit=yes"], ["eval", "1", "--help"], ["eval", "1", "-s=other"], []])
    expect([line, await lane.daemon([...line, lane.s])]).toEqual([line, undefined]);
  expect(await lane.daemon(["eval", "1"])).toBeUndefined();
  expect(await runOnSession(["eval", "1", "-s=gone"], "gone", root, 1_000, read)).toBeUndefined();
  expect(lane.sent).toEqual([]);
  expect(loadReadCommand("/usr/bin/playwright-cli-multi-tab")).toBeUndefined();
});

test("a command is never sent twice: when no answer comes in time, that is the result", async () => {
  const lane = await session("0123abcd-late");
  lane.answer = () => { Bun.sleepSync(300); return text("too late"); };
  expect(await lane.daemon(["click", "e1", lane.s], 200)).toMatchObject({ status: 1, stdout: "", stderr: "Command timed out after 0.2s\n", timedOut: true });
  expect(lane.sent).toHaveLength(1);
});

test("a daemon answers for an open session without starting the CLI: result, failure, masking, the open check", async () => {
  const home = join(root, "h"), sockets = join(home, "s"), started = join(home, "started.log");
  for (const dir of [".rechrome", "secret-rules", "s", "cli", "d/0123456789abcdef"]) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
  for (const name of MODULES) copyFileSync(join(import.meta.dir, name), join(home, name));
  symlinkSync(join(import.meta.dir, "node_modules"), join(home, "node_modules"), "junction");
  // The CLI, but it says that it was started.
  symlinkSync(join(dirname(CLI), "node_modules"), join(home, "cli", "node_modules"), "junction");
  writeFileSync(join(home, "cli", "playwright-cli.js"), `require("fs").appendFileSync(${JSON.stringify(started)}, process.argv.slice(2).join(" ") + "\\n");\nrequire(${JSON.stringify(CLI)});\n`);
  writeFileSync(started, "");
  writeFileSync(join(home, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "test-token" } }));
  const key = "r".repeat(24);
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = reserve.port!;
  reserve.stop(true);
  const daemon = Bun.spawn([process.execPath, join(home, "rechrome.ts"), "serve"], {
    // The developer's own settings (.env.local, loaded by other test files) must not leak in.
    cwd: home, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))), HOME: home, USERPROFILE: home, PLAYWRIGHT_SOCKETS_DIR: sockets, PLAYWRIGHT_DAEMON_SESSION_DIR: join(home, "d"), PLAYWRIGHT_CLI: `node ${join(home, "cli", "playwright-cli.js")}`, RECHROME_URL: `http://${key}@127.0.0.1:${port}/` },
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
  });
  const run = async (...args: string[]) => (await fetch(`http://127.0.0.1:${port}/run`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ identity: { key: "/worktree", profile: "qa" }, args, env: { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "qa", PLAYWRIGHT_MCP_EXTENSION_ID: "a".repeat(32), PLAYWRIGHT_MCP_EXTENSION_TOKEN: "test-token" } }) })).json() as Promise<{ status: number; stdout: string; stderr: string; existingSession?: boolean }>;
  try {
    for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/ping`, { headers: { Authorization: `Bearer ${key}` } }).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);
    // Not open yet: the CLI says so.
    const closed = await run("-s=x", "tab-list");
    expect(closed.status).toBe(1);
    const name = closed.stderr.concat(closed.stdout).match(/browser '([0-9a-f]{8}-x)' is not open/)![1]!;
    expect(readFileSync(started, "utf8")).toBe(`tab-list -s=${name}\n`);
    writeFileSync(started, "");

    const lane = await session(name);
    copyFileSync(join(root, "d", "0123456789abcdef", `${name}.session`), join(home, "d", "0123456789abcdef", `${name}.session`));
    lane.answer = ({ args }) => {
      const [command, value] = args._;
      if (command === "tab-list") return text("### Result\n- 0: (current) [Title](https://a.test/)");
      if (command === "run-code" && !String(value).includes("boom")) return text(JSON.stringify({ result: JSON.stringify({ values: ["hunter2-secret"], failedFrames: 0 }) })); // the scan for password fields
      if (command === "run-code") return text("### Error\nError: boom", true);
      if (command === "snapshot") return text("### Snapshot\n```yaml\n- textbox \"Password\" [ref=e1]: hunter2-secret\n```");
      return text("### Result\n42");
    };
    expect(await run("-s=x", "eval", "() => 42", "--wait=none")).toMatchObject({ status: 0, stdout: "### Result\n42\n", stderr: "" });
    expect(lane.sent.at(-1)).toMatchObject({ args: { _: ["eval", "() => 42"], wait: "none" }, raw: false, json: false });
    expect(await run("-s=x", "run-code", "async page => { throw new Error('boom') }")).toMatchObject({ status: 1, stdout: "### Error\nError: boom\n" });
    const shown = await run("-s=x", "snapshot");
    expect(shown.status).toBe(0);
    expect(shown.stdout).toContain("Password");
    expect(shown.stdout).not.toContain("hunter2");
    // `open` without an address on an open session lists its tabs.
    expect(await run("-s=x", "open")).toMatchObject({ status: 0, existingSession: true, stdout: "### Result\n- 0: (current) [Title](https://a.test/)\n" });
    expect(readFileSync(started, "utf8")).toBe("");
    // What the CLI has to explain, it still explains.
    const wrong = await run("-s=x", "click", "e1", "--bogus");
    expect(wrong.status).toBe(1);
    expect(wrong.stderr + wrong.stdout).toContain("--bogus");
    expect(readFileSync(started, "utf8")).toBe(`click e1 --bogus -s=${name}\n`);
  } finally {
    daemon.kill();
    await daemon.exited;
  }
}, 60_000);
