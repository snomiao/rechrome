// Several computers (computers.ts) with two real daemons and the real CLI in temporary HOMEs, over WebRTC and over http. A
// stand-in for playwright-cli writes down everything that it is told to do. The rules themselves are in computers.test.ts.
import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { join } from "path";
import { AGENT_KEYS } from "./rechrome.ts";
import { bearerOf, newToken } from "./secret.ts";
import { startSignalRelay } from "./signal-relay.ts";

const relay = startSignalRelay({ port: 0 });
const cleanups: Array<() => unknown> = [() => relay.stop(true)];
afterAll(async () => { for (const c of cleanups.reverse()) { try { await c(); } catch {} } });

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const reserve = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
const you = "you@example.com";
const isWindows = process.platform === "win32";

/** As the real CLI: one browser for each session, however often it is opened, and its socket comes only when that is up. */
const FAKE_CLI = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
const root = dirname(process.env.PLAYWRIGHT_SOCKETS_DIR), sockets = join(process.env.PLAYWRIGHT_SOCKETS_DIR, "cli");
const argv = process.argv.slice(2), session = argv.find(a => a.startsWith("-s="))?.slice(3) ?? "default", rest = argv.filter(a => !a.startsWith("-s="));
const cmd = rest.find(a => !a.startsWith("-")), sock = join(sockets, "0123456789abcdef-" + session + ".sock");
appendFileSync(join(root, "cli.log"), JSON.stringify({ cmd, rest, session, profile: process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY, group: process.env.PLAYWRIGHT_MCP_CLIENT_NAME }) + "\n");
mkdirSync(sockets, { recursive: true });
// The daemon asks the page about password fields and its address: there are none, and it is a website.
const PAGE = "const answer=d=>JSON.stringify({id:JSON.parse(String(d).split('\\n')[0]).id,result:{isError:false,text:JSON.stringify({result:JSON.stringify({values:[],failedFrames:0,address:'https://example.com/',visits:1})})}})+'\\n';";
const file = rest.find(a => a.startsWith("--filename="))?.slice(11);
if (cmd === "close") { const was = existsSync(sock); rmSync(sock, { force: true }); console.log("Browser '" + session + "' " + (was ? "closed" : "is not open.")); process.exit(0); }
if (cmd === "open") {
  if (existsSync(join(root, "timeout"))) { console.error("Error: Extension connection timeout."); process.exit(1); }
  if (existsSync(join(root, "slow"))) await Bun.sleep(Number(readFileSync(join(root, "slow"), "utf8")) || 5000);
  if (!existsSync(sock)) {
    const p = Bun.spawn([process.execPath, "-e", PAGE + "require('net').createServer(s=>s.on('data',d=>s.end(answer(d)))).listen(" + JSON.stringify(sock) + ");setInterval(()=>{if(!require('fs').existsSync(" + JSON.stringify(sock) + "))process.exit()},200)"], { stdio: ["ignore", "ignore", "ignore"] });
    p.unref(); appendFileSync(join(root, "pids"), p.pid + "\n");
    for (let i = 0; i < 200 && !existsSync(sock); i++) await Bun.sleep(20);
  }
} else if (!existsSync(sock)) { console.error("The browser '" + session + "' is not open, please run open first"); process.exit(1); }
if (file) { writeFileSync(file, readFileSync(join(root, file.endsWith(".png") ? "shot.png" : "page.txt"))); console.log("- [Result](./" + file + ")"); }
if (cmd === "snapshot") console.log(readFileSync(join(root, "page.txt"), "utf8"));
if (cmd === "tab-list") console.log("### Result\n- 0: (current) [Example](https://example.com/)");
console.log("did " + cmd);
`;

type Ran = { cmd: string; rest: string[]; session: string; profile: string; group: string };
async function startComputer(o: { profiles: Record<string, string>; env?: Record<string, string> }) {
  const root = await mkdtemp(isWindows ? join(process.env.TEMP!, "rc-") : "/tmp/rc-"); // short: a socket's path has at most 104 bytes
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const port = reserve(), farPort = reserve();
  for (const dir of [".rechrome", "secret-rules", "s", "app", "other"]) await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "rechrome", version: "1.70.0", type: "module" }));
  await writeFile(join(root, "fake-cli.ts"), FAKE_CLI);
  await writeFile(join(root, "page.txt"), "nothing\n");
  /** How busy its daemon says that this computer is. */
  const load = (figures: object = {}) => writeFile(join(root, "load.json"), JSON.stringify({ cores: 8, cpu: 0, memory: 8, pressure: false, ...figures }));
  await load();
  for (const f of ["cli.log", "pids"]) await writeFile(join(root, f), "");
  cleanups.push(() => { for (const p of readFileSync(join(root, "pids"), "utf8").split("\n").filter(Boolean)) { try { process.kill(Number(p)); } catch {} } });
  const registry = (profiles: Record<string, string>) => writeFile(join(root, ".rechrome", "profiles.yaml"), JSON.stringify(Object.fromEntries(Object.entries(profiles).map(([email, dir]) => [email, { profileDir: dir, extensionId: "a".repeat(32), token: `token-${dir}` }]))));
  await registry(o.profiles);
  const mgmt = { name: "local", host: "127.0.0.1", port, key: "m".repeat(24), profiles: "*" };
  const far = { name: "tailscale", host: "127.0.0.1", port: farPort, key: "t".repeat(24), profiles: [Object.keys(o.profiles)[0]] }; // stands in for the tailnet
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [mgmt, far] }));
  const address = `http://127.0.0.1:${port}/?profile=${you}#key=${mgmt.key}`;
  await writeFile(join(root, ".rechrome", ".env.local"), `RECHROME_URL=${address}\n`);
  const env: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))) as Record<string, string>,
    HOME: root, USERPROFILE: root, RECH_ICE_SERVERS: "[]", RECH_TRAY: "0", RECH_NO_CLIENT_DAEMON: "1", RECH_SIGNAL: `http://127.0.0.1:${relay.port}/`, RECH_COMPUTERS_CHECK_MS: "700", RECH_TEST_LOAD: join(root, "load.json"),
    PLAYWRIGHT_SOCKETS_DIR: join(root, "s"), PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}`, PLAYWRIGHT_MCP_EXECUTABLE_PATH: join(root, "no-chrome"), ...o.env,
  };
  let daemon: Bun.Subprocess | undefined;
  const get = (path: string, body?: object) => fetch(`http://127.0.0.1:${port}${path}`, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${mgmt.key}` }, body: body && JSON.stringify(body) });
  const stop = async (signal?: NodeJS.Signals) => { daemon?.kill(signal); await daemon?.exited; };
  const start = async () => {
    daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env: { ...env, RECHROME_URL: address }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 300 && !(await get("/ping").then(r => r.ok, () => false)); i++) await Bun.sleep(100);
  };
  cleanups.push(() => stop("SIGKILL"));
  await start();
  const rech = async (args: string[], more: { cwd?: string; stdin?: string; env?: Record<string, string>; client?: string[] } = {}) => {
    const proc = Bun.spawn([...more.client ?? [process.execPath, join(root, "rechrome.ts")], ...args], { cwd: join(root, more.cwd ?? "app"), env: { ...env, ...more.env }, stdin: more.stdin === undefined ? "ignore" : new Blob([more.stdin]), stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr, all: stdout + stderr };
  };
  /** At a terminal: `replies` are typed when what they wait for has been printed. */
  const terminal = async (args: string[], replies: [string, string][]) => {
    let text = "";
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...args], { cwd: join(root, "app"), env: Object.fromEntries(Object.entries(env).filter(([key]) => !AGENT_KEYS.includes(key))), terminal: { cols: 250, rows: 50, data(_, d) { text += Buffer.from(d).toString(); } } });
    for (const [question, reply] of replies) { await until(question, () => text.includes(question)); proc.terminal!.write(reply); }
    return { code: await proc.exited, text };
  };
  const ran = (cmd?: string) => readFileSync(join(root, "cli.log"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Ran).filter(l => cmd ? l.cmd === cmd : l.cmd !== "tab-list");
  const file = (name: string) => JSON.parse(readFileSync(join(root, ".rechrome", name), "utf8"));
  const log = () => readdirSync(join(root, ".rechrome", "logs")).map(f => readFileSync(join(root, ".rechrome", "logs", f), "utf8")).join("");
  const invite = async (...args: string[]) => {
    const made = await rech(["computer", "invite", ...args]);
    const links = made.stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\S*#rech1_invite_\w+/g) ?? [];
    await Bun.sleep(1_500); // the daemon opens the room
    return { ...made, links };
  };
  return { root, port, farPort, address, env, get, start, stop, rech, terminal, ran, file, log, invite, registry, load };
}
const until = async (what: string, ok: () => unknown, ms = 30_000) => { for (const end = Date.now() + ms; !await ok(); await Bun.sleep(100)) if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${what}`); };
const SAID = /\[rech\] this session is on desk\n/;

test("another computer by name, over WebRTC: add, use, look, and remove", async () => {
  const [desk, lap] = await Promise.all([
    startComputer({ profiles: { [you]: "One", "work@example.com": "Two" } }),
    startComputer({ profiles: { [you]: "Mine" } }),
  ]);

  // Without another computer: what a fixed set of commands answers, to compare with later.
  const usual = [["open", "https://example.com"], ["snapshot"], ["--raw", "eval", "() => 1"], ["-s=x", "snapshot"], ["list"], ["close-all"], ["close"]];
  const answers = async () => { const all = []; for (const args of usual) { const { code, stdout, stderr } = await lap.rech(args); all.push([args, code, stdout, stderr]); } return all; };
  const before = await answers();
  expect((await lap.rech(["computer"])).stdout).toContain("No other computers yet");
  expect((await lap.rech(["--on", "desk", "open", "https://example.com"])).stderr).toContain('There is no computer "desk" here');
  expect((await lap.rech(["open", "https://example.com"], { env: { RECH_ON: "desk" } })).stderr).toContain("(RECH_ON=desk)");
  expect(await lap.rech(["--on", "here", "open", "https://example.com"])).toMatchObject({ code: 0 });
  await lap.rech(["close"]);
  expect(readdirSync(join(lap.root, ".rechrome")).filter(f => f.startsWith("computer"))).toEqual([]);

  // --- adding ---
  const invited = await desk.invite("--profile", you), link = invited.links[0]!;
  expect(invited.stdout).toContain("On the other computer: rech computer add -     then paste the link");
  const looked = await lap.rech(["computer", "add", "-", "--name", "desk"], { stdin: `${link}\n` });
  expect(looked.code).toBe(2);
  expect(looked.stdout).toContain(`with the Chrome profile ${you}. You have the same account here.\nAdd only a computer of your own: what your sessions open, type and upload goes through it.`);
  expect(looked.stderr).toContain("--yes");
  if (!isWindows) {
    const no = await lap.terminal(["computer", "add", "-", "--name", "desk"], [["(hidden)", `${link}\r`], ["[y/N]", "n\r"]]);
    expect(no.text).toContain("Nothing was added.");
    expect(no.text).not.toContain(link.split("#")[1]!);
    expect(no.code).toBe(2);
  }
  // Nothing was redeemed, and nothing written.
  expect(desk.file("shares.json").shares[0].devices).toEqual([]);
  expect(existsSync(join(lap.root, ".rechrome", "computers.json"))).toBe(false);
  // A link is never an argument, an own link isn't another computer, and nothing in common is refused.
  expect((await lap.rech(["computer", "add", link, "--yes"])).stderr).toContain("doesn't take it as an argument");
  expect((await desk.rech(["computer", "add", "-", "--yes"], { stdin: link })).stderr).toContain("this computer itself");
  const guest = (await desk.rech(["share", "new", "guest", "--profile", you, "--webrtc"])).stdout.match(/http:\S+#rech1_\w+/)?.[0];
  await Bun.sleep(1_500);
  if (guest) expect((await lap.rech(["computer", "add", "-", "--yes"], { stdin: guest })).stderr).toContain("isn't one for another computer of yours");
  await lap.registry({ "other@example.com": "Mine" });
  expect((await lap.rech(["computer", "add", "-", "--yes"], { stdin: link })).stderr).toContain("no profile here has the same account");
  await lap.registry({ [you]: "Mine" });
  expect(desk.file("shares.json").shares[0].devices).toEqual([]);

  const added = await lap.rech(["computer", "add", "-", "--name", "desk", "--yes"], { stdin: link, env: { RECH_ON: "here" } });
  expect(added.stdout).toContain("RECH_ON=here is set here");
  expect(added.stdout).toMatch(/Added "desk" \(\d+ ms, over WebRTC\), for you@example\.com\.\nUse it with: rech --on desk open <url>\nWithout --on, everything opens on this computer, as before\.\nTo let rech choose the quicker computer for new sessions of programs: rech computer on\n$/);
  expect(added.code).toBe(0);
  const { key } = lap.file("computers.json").computers[0];
  expect(key).toStartWith("rech1_device_");
  if (!isWindows) expect(statSync(join(lap.root, ".rechrome", "computers.json")).mode & 0o777).toBe(0o600);
  const second = (await desk.invite("--profile", you)).links[0]!;
  expect((await lap.rech(["computer", "add", "-", "--yes"], { stdin: second })).stderr).toContain('here already, as "desk"');
  await lap.rech(["computer", "rm", "desk"], { env: { RECH_ON: "" } }).then(r => expect(r.code).toBe(0));
  expect((await lap.rech(["computer", "add", "-", "--yes"], { stdin: link })).stderr).toContain("used already");
  expect((await lap.rech(["computer", "add", "-", "--name", "desk", "--yes"], { stdin: second })).code).toBe(0);

  // --- without --on, everything is as before, to the byte ---
  await Bun.sleep(1_500);
  const n = desk.ran().length, after = await answers();
  const only = (all: any[]) => all.map(([args, code, stdout, stderr]) => [args, code, stdout, stderr.replace(/\[rech\] close-all is about this computer.*\n/, "")]);
  expect(only(after)).toEqual(only(before));
  expect(desk.ran()).toHaveLength(n);
  expect(lap.file("computer-sessions.json")).toEqual({ version: 1, bindings: [], owed: [] });

  // --- a session there ---
  const opened = await lap.rech(["--on", "desk", "open", "https://example.com"]);
  expect(opened.stderr).toMatch(SAID);
  expect(opened.code).toBe(0);
  expect(desk.ran("open")).toMatchObject([{ profile: "One" }]);
  expect(desk.ran("open")[0]!.group).not.toContain(lap.root);
  const mine = lap.ran().length;
  await writeFile(join(desk.root, "shot.png"), Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7 + (i >> 8)) & 255)));
  const shot = await lap.rech(["screenshot", "--filename=shot.png"]);
  expect(shot.stderr).toContain("[rech] on desk\n");
  expect(readFileSync(join(lap.root, "app", ".rechrome", "output", "shot.png")).equals(readFileSync(join(desk.root, "shot.png")))).toBe(true);
  // An exported address says "here", but not for a session that is there.
  expect((await lap.rech(["snapshot"], { env: { RECHROME_URL: lap.address } })).stderr).toContain("already on desk, so the exported RECHROME_URL doesn't count for it");
  expect(lap.ran()).toHaveLength(mine);
  expect((await lap.rech(["-s=new", "open", "https://example.com"], { env: { RECHROME_URL: lap.address, RECH_ON: "desk" } })).stderr).toMatch(SAID);

  // What was typed here is secret there too, where nobody knows it.
  await lap.rech(["--on", "here", "-s=typing", "open", "https://example.com"]);
  await lap.rech(["-s=typing", "fill-secret", "e1", "--from-env", "PASSWORD"], { env: { PASSWORD: "hunter22-hunter22" } });
  await writeFile(join(desk.root, "page.txt"), "it says hunter22-hunter22\n");
  const seen = await lap.rech(["snapshot", "--filename=page.yml"]);
  expect(seen.stdout).toContain("it says ***");
  expect(seen.all).not.toContain("hunter22");
  expect(await readFile(join(lap.root, "app", ".rechrome", "output", "page.yml"), "utf8")).toBe("it says ***\n");
  expect((await lap.get(`/files/@${lap.file("computers.json").computers[0].id}/..%2f..%2fshares.json`)).status).not.toBe(200);

  // --- two projects with a session of the same name ---
  for (const cwd of ["app", "other"]) expect((await lap.rech(["--on", "desk", "-s=login", "open", "https://example.com"], { cwd })).code).toBe(0);
  const list = await lap.rech(["session", "ls"]);
  expect(list.stdout).toContain("COMPUTER");
  expect(list.stdout.match(/^login .* desk *$/gm)).toHaveLength(2);
  expect((await lap.rech(["session", "close", "login"])).code).toBe(0);
  expect((await lap.rech(["-s=login", "snapshot"], { cwd: "other" })).stderr).toContain("[rech] on desk\n");
  expect((await lap.rech(["-s=login", "snapshot"])).code).toBe(1);
  // One profile written in two ways is two sessions, as on this computer.
  const count = () => new Set(desk.ran("open").map(r => r.session)).size, had = count();
  for (const profile of [you, "Mine"]) await lap.get("/run", { args: ["-s=twice", "open", "https://example.com"], identity: { key: "/home/you/app", label: "app", profile }, env: {}, on: { computer: "desk", from: "option" } });
  expect(count() - had).toBe(2);

  // --- another account there is not used, until it is accepted here ---
  await lap.registry({ [you]: "Mine", "work@example.com": "Work" });
  const shares = desk.file("shares.json");
  for (const s of shares.shares) s.profiles = [you, "work@example.com"];
  await writeFile(join(desk.root, ".rechrome", "shares.json"), JSON.stringify(shares), { mode: 0o600 });
  await Bun.sleep(1_500);
  const work = ["--on", "desk", "--profile", "work@example.com", "-s=work", "open", "https://example.com"], runs = desk.ran().length;
  expect((await lap.rech(work)).stderr).toContain("work@example.com isn't accepted for desk");
  expect(desk.ran()).toHaveLength(runs);
  const table = await lap.rech(["computer"]);
  expect(table.stdout).toMatch(/desk +up +\d+ ms +\d+ +1\.70\.0 +you@example\.com/);
  expect(table.stdout).toContain("desk also has work@example.com, not accepted here: rech computer set desk --profile work@example.com");
  expect((await lap.rech(["computer", "set", "desk", "--profile", "work@example.com"])).stdout).toContain("Accepted for desk: work@example.com");
  await Bun.sleep(1_500);
  expect((await lap.rech(work)).code).toBe(0);
  expect(desk.ran("open").at(-1)!.profile).toBe("Two");

  // --- what it doesn't allow ---
  const refused = await lap.rech(["run-code", "async page => 1"]);
  expect(refused.stderr).toContain("Nothing ran: desk doesn't allow run-code");
  expect(refused.code).toBe(1);

  // --- names, and removing ---
  expect((await lap.rech(["computer", "set", "desk", "--name", "tower"])).code).toBe(0);
  await Bun.sleep(1_500);
  expect((await lap.rech(["snapshot"])).stderr).toContain("[rech] on tower\n");
  const json = await lap.rech(["computers", "--json"]);
  expect(JSON.parse(json.stdout).computers).toMatchObject([{ name: "tower", state: "up", accounts: [you, "work@example.com"] }]);
  expect((await lap.rech(["status"])).stdout).toContain("computers: 1, 1 up");
  const stays = await lap.rech(["computer", "rm", "tower"]);
  expect(stays.code).toBe(1);
  expect(stays.all).toContain("rech computer rm tower --close");
  expect(lap.file("computers.json").computers).toHaveLength(1);
  expect((await lap.rech(["computer", "rm", "tower", "--close"])).code).toBe(0);
  expect(readdirSync(join(desk.root, "s", "cli"))).toEqual([]);
  expect(lap.file("computers.json").computers).toEqual([]);
  // Without another computer, everything is as it was before the first.
  await Bun.sleep(1_500);
  expect((await lap.rech(["session", "ls"])).stdout).not.toContain("COMPUTER");
  expect((await lap.rech(["status"])).stdout).not.toContain("computers:");
  expect(await answers()).toEqual(before);
  const audit = readFileSync(join(lap.root, ".rechrome", "audit.jsonl"), "utf8");
  for (const event of ["computer-added", "computer-account", "computer-renamed", "computer-removed"]) expect(audit).toContain(event);
  expect(audit).toContain('"computer":"desk"');

  // Its keys and this computer's token are in no output, log or audit.
  for (const text of [looked.all, added.all, table.all, json.all, lap.log(), audit]) expect(text).not.toMatch(/rech1_\w*[1-9A-Za-z]{28}/);
  expect(desk.log() + JSON.stringify(desk.ran())).not.toContain("token-Mine");
}, 300_000);

test("over http, with every failure: a command runs at most once over both computers", async () => {
  const [desk, lap] = await Promise.all([
    startComputer({ profiles: { [you]: "One" } }),
    startComputer({ profiles: { [you]: "Mine" } }),
  ]);
  // Between the two: writes down what passes, and can cut or refuse.
  let bytes = "", isDown = false;
  const open = new Set<any>();
  let front: any;
  const listen = (port: number) => Bun.listen<{ to?: any; early: Uint8Array[] }>({
    hostname: "127.0.0.1", port, socket: {
      open(s) {
        s.data = { early: [] }; open.add(s);
        void Bun.connect({ hostname: "127.0.0.1", port: desk.farPort, socket: { data(_, d) { s.write(d); }, close() { s.end(); }, open(to) { s.data.to = to; for (const d of s.data.early) to.write(d); } } }).catch(() => s.end());
      },
      data(s, d) { bytes += d.toString("latin1"); if (s.data.to) s.data.to.write(d); else s.data.early.push(new Uint8Array(d)); },
      close(s) { open.delete(s); s.data.to?.end(); },
    },
  });
  front = listen(0);
  const frontPort = front.port as number;
  cleanups.push(() => front.stop(true));
  const cut = () => { for (const s of open) s.terminate(); };
  const down = () => { isDown = true; front.stop(true); cut(); }, up = () => { if (isDown) front = listen(frontPort); isDown = false; };

  const { links } = await desk.invite("--tailscale"), http = links.find(l => l.includes(`:${desk.farPort}/`))!;
  expect((await lap.rech(["computer", "add", "-", "--name", "desk", "--yes"], { stdin: http })).stdout).toContain("over http");
  const path = join(lap.root, ".rechrome", "computers.json"), config = lap.file("computers.json");
  expect(config.computers[0].routes).toContainEqual({ http: `http://127.0.0.1:${desk.farPort}/` });
  config.computers[0].routes = [{ http: `http://127.0.0.1:${frontPort}/` }];
  await writeFile(path, JSON.stringify(config));
  await Bun.sleep(1_500);
  const total = (cmd: string) => desk.ran(cmd).length + lap.ran(cmd).length, sessions = () => new Set([...desk.ran("open"), ...lap.ran("open")].map(r => r.session)).size;

  // 20 opens of one session at once.
  const at = (name: string, args: string[], on?: object) => lap.get("/run", { args: [`-s=${name}`, ...args], identity: { key: "/home/you/app", label: "app" }, env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: "token-Mine", PLAYWRIGHT_MCP_EXTENSION_ID: "a".repeat(32) }, ...(on ? { on } : {}) }).then(r => r.json()) as Promise<{ status: number; stdout: string; stderr: string; computer?: string }>;
  const toDesk = { computer: "desk", from: "option" }, url = "https://example.com";
  const many = await Promise.all(Array.from({ length: 20 }, () => at("many", ["open", url], toDesk)));
  expect(many.map(r => r.computer)).toEqual(Array(20).fill("desk"));
  expect(sessions()).toBe(1);
  await at("many", ["close"]);
  expect(readdirSync(join(desk.root, "s", "cli"))).toEqual([]);

  // Down before it is sent, and up again.
  await at("a", ["open", url], toDesk);
  down();
  await Bun.sleep(1_000);
  const clicks = total("click");
  const nothing = await at("a", ["click", "e1"]);
  expect(nothing.stderr).toMatch(/^\[rech\] desk doesn't answer \(last seen less than a minute ago\)\. Nothing was sent\./);
  expect(total("click")).toBe(clicks);
  const fresh = await at("b", ["open", url], toDesk);
  expect(fresh.stderr).toContain("Nothing was sent. Wake it, or stay here: `rech --on here -s=b open <url>`");
  // A close meanwhile is made up for, before the same session is opened again.
  expect((await at("a", ["close"])).status).toBe(3);
  up();
  expect((await at("a", ["open", url], toDesk)).computer).toBe("desk");
  expect(desk.ran().slice(-2).map(r => r.cmd)).toEqual(["close", "open"]);
  await Bun.sleep(1_500); // the regular check doesn't close the new one
  expect((await at("a", ["snapshot"])).status).toBe(0);

  // Cut after it was sent: it isn't sent again, to nobody.
  await writeFile(join(desk.root, "slow"), "");
  const before = sessions(), first = at("cut", ["open", url], toDesk);
  await Bun.sleep(1_000);
  cut();
  await Bun.sleep(1_000);
  const again = at("cut", ["open", url]);
  expect((await first).stderr).toContain("Sent to desk, but no answer came. It may have run; it was not repeated. Look first: `rech -s=cut snapshot`");
  expect((await again).computer).toBe("desk");
  expect(sessions() - before).toBe(1);
  expect(lap.ran("open")).toEqual([]);

  // Its daemon killed after it was sent.
  const third = at("killed", ["open", url], toDesk);
  await Bun.sleep(1_000);
  await desk.stop("SIGKILL");
  const restarted = desk.start();
  await Bun.sleep(1_000);
  const fourth = at("killed", ["open", url]);
  expect((await third).stderr).toContain("It may have run");
  await restarted;
  const reply = await fourth;
  expect(reply.computer).toBe("desk");
  if (reply.status !== 0) expect((await at("killed", ["open", url])).computer).toBe("desk"); // it took longer than 8 s to start
  expect(sessions() - before).toBe(2);
  expect(lap.ran("open")).toEqual([]);

  // Lost, closed while desk is away, and opened again before the lost one comes up: it is still known here when it does.
  // desk's daemon crashes meanwhile: otherwise it would let the second `open` wait for the first (takeTurn).
  await writeFile(join(desk.root, "slow"), "30000");
  const isLate = (name: string) => name.includes("-late"), late = at("late", ["open", url], toDesk);
  await until("desk opens it", () => desk.ran("open").some(r => isLate(r.session)));
  await Bun.sleep(500);
  down();
  expect((await late).stderr).toContain("It may have run");
  expect((await at("late", ["close"])).status).toBe(3);
  await rm(join(desk.root, "slow"));
  await desk.stop("SIGKILL");
  await desk.start();
  up();
  expect(await at("late", ["open", url], toDesk)).toMatchObject({ status: 0, computer: "desk" });
  expect((await at("late", ["close"])).stderr).toContain("may still come up on desk. Close it again in 70 s: `rech -s=late close`");
  expect(readdirSync(join(desk.root, "s", "cli")).filter(isLate)).toEqual([]);
  await until("the lost one comes up", () => readdirSync(join(desk.root, "s", "cli")).some(isLate));
  expect(await at("late", ["snapshot"])).toMatchObject({ status: 0, computer: "desk" });

  // This daemon killed: it knows afterwards where the session is, and which `open` was answered.
  await at("kept", ["open", url], toDesk);
  await lap.stop("SIGKILL");
  await lap.start();
  expect(await at("kept", ["close", "--keep-tabs"])).toMatchObject({ status: 0, computer: "desk" });
  expect(await at("killed", ["snapshot"])).toMatchObject({ status: 0, computer: "desk" });

  // Ended there without this computer: forgotten here.
  await desk.get("/sessions/prune", { idleMs: 0 });
  expect(lap.file("computer-sessions.json").bindings.length).toBeGreaterThan(0);
  const sessionsFile = lap.file("computer-sessions.json");
  await lap.stop("SIGKILL");
  for (const b of sessionsFile.bindings) for (const time of ["at", "lostAt"]) if (b[time]) b[time] -= 200_000;
  await writeFile(join(lap.root, ".rechrome", "computer-sessions.json"), JSON.stringify(sessionsFile));
  await lap.start();
  await until("the bindings are gone", () => lap.file("computer-sessions.json").bindings.length === 0);

  // The access ended there.
  await at("c", ["open", url], toDesk);
  expect((await desk.rech(["share", "revoke", "computer"])).code).toBe(0);
  await Bun.sleep(1_500);
  expect((await at("c", ["snapshot"])).stderr).toContain("desk refuses this computer. New link: `rech computer invite` there");
  expect((await lap.rech(["computer"])).stdout).toContain("refuses this computer");

  // What has passed: no folder, no token of this computer.
  expect(bytes).toContain("POST /run");
  expect(bytes).not.toContain("token-Mine");
  expect(bytes).not.toContain("/home/you");
  expect(bytes).not.toContain(lap.root);
}, 300_000);

test("what a person is told is true: over WebRTC, also after the access was ended there", async () => {
  const [desk, lap] = await Promise.all([startComputer({ profiles: { [you]: "One" } }), startComputer({ profiles: { [you]: "Mine" } })]);
  const { links } = await desk.invite();
  expect((await lap.rech(["computer", "add", "-", "--name", "desk", "--yes"], { stdin: links[0]! })).code).toBe(0);
  await Bun.sleep(1_500);

  // An address without https://, also behind -s=.
  expect((await lap.rech(["-s=n1", "--on", "desk", "open", "example.com"])).code).toBe(0);
  expect(desk.ran("open").at(-1)!.rest).toContain("https://example.com");
  const own = await lap.rech(["-s=n2", "open", "127.0.0.1:3000"], { env: { RECH_ON: "desk" } });
  expect(own.stderr).toContain("http://127.0.0.1:3000 would be desk's own");
  // `rech list` lists the session's tabs, wherever it is.
  await lap.rech(["--on", "desk", "open", "https://example.com"]);
  const listed = await lap.rech(["list"]);
  expect(listed.stderr).toContain("[rech] on desk\n");
  expect(listed.stdout).toContain("[Example](https://example.com/)");

  // A typing error is one, wherever the session is, and rech's own commands take no --on.
  const typo = await lap.rech(["snpshot"]);
  expect(typo.stderr).toContain('rech: unknown command "snpshot". Did you mean "snapshot"?');
  expect(typo.stderr).not.toContain("close");
  expect((await lap.rech(["--on", "desk", "status"])).stderr).toContain("--on belongs only in front of browser commands");
  const runs = desk.ran().length, path = join(lap.root, "app", "x.png"), wrong = await lap.rech(["screenshot", `--filename=${path}`]);
  expect(wrong.stderr).toContain("Nothing ran. --filename takes a plain name");
  expect(desk.ran()).toHaveLength(runs);

  // After a crash there, its daemon knows only the sockets.
  await desk.stop("SIGKILL");
  await desk.start();
  await until("desk answers again", async () => (await lap.rech(["session", "ls"])).stdout.match(/ open +desk$/gm)?.length === 2);
  await lap.rech(["snapshot"]);
  expect((await lap.rech(["session", "ls"])).stdout).toMatch(/^default .* 1\.70\.0 .* open +desk$/m);

  // Chrome's extension doesn't answer there. The advice, followed as it is printed, works.
  await writeFile(join(desk.root, "timeout"), "");
  const failed = await lap.rech(["-s=e", "--on", "desk", "open", "https://example.com"]);
  expect(failed.stderr).toContain("retrying once");
  const [, close, reopen] = /Repair it on desk: `rech setup` there\. Or open it here: `rech ([^`]+)`, then `rech ([^`]+) <url>`/.exec(failed.stderr)!;
  expect([close, reopen]).toEqual([`--profile ${you} -s=e close`, `--on here --profile ${you} -s=e open`]);
  expect((await lap.rech(close!.split(" "))).code).toBe(0);
  expect(await lap.rech([...reopen!.split(" "), "https://example.com"])).toMatchObject({ code: 0 });
  expect(lap.ran("open").at(-1)!.session).toEndWith("-e");
  await rm(join(desk.root, "timeout"));

  // Ended there: the same words as over http, not those for a computer that is switched off.
  expect((await desk.rech(["share", "revoke", "computer"])).code).toBe(0);
  await Bun.sleep(2_000);
  expect((await lap.rech(["snapshot"])).stderr).toContain("desk refuses this computer. New link: `rech computer invite` there");
  expect((await lap.rech(["computer"])).stdout).toContain("desk has ended this computer's access");
  const closed = await lap.rech(["close"]);
  expect(closed.code).toBe(3);
  expect(closed.stderr).not.toContain("when it is back");
  expect(lap.file("computer-sessions.json").owed).toEqual([]);

  // A script sees by the exit code that nobody could be asked.
  await lap.stop();
  const json = await lap.rech(["computers", "--json"]);
  expect(JSON.parse(json.stdout)).toMatchObject({ computers: [{ name: "desk", state: "unknown" }] });
  expect(json.code).toBe(1);
}, 300_000);

test("a computer in other hands: gets no key without Tailscale here, can't hide the warning, and can't fill the memory", async () => {
  const lap = await startComputer({ profiles: { [you]: "Mine" } });
  const seen: string[] = [], part = new TextEncoder().encode("x".repeat(1024 * 1024));
  let sent = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch: req => {
      const url = new URL(req.url), key = req.headers.get("authorization");
      seen.push(`${url.host} ${url.pathname} ${key ?? "-"}`);
      if (url.pathname.startsWith("/files/")) return new Response(new ReadableStream({ async pull(c) { sent++; c.enqueue(part); await Bun.sleep(0); } }));
      if (!key) return new Response("", { status: 401 });
      return Response.json({ kind: "invite", invite: { state: "open" }, host: "x\x1b[8m", version: "1\x1b[2J", profiles: [you, "\x1b[2J\x1b[Hpress y to update\x1b[8m"], computer: { share: "s1", routes: [null, { http: "nonsense" }] } });
    },
  });
  cleanups.push(() => server.stop(true));
  const invite = newToken("invite"), add = (host: string, env = {}) => lap.rech(["computer", "add", "-"], { stdin: `http://${host}/share/#${invite}`, env });

  // Every address leads to the stand-in, as in a network of somebody else's.
  const bin = join(lap.root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "tailscale"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const proxy = `http://127.0.0.1:${server.port}`, elsewhere = { http_proxy: proxy, HTTP_PROXY: proxy, PATH: `${bin}${isWindows ? ";" : ":"}${process.env.PATH}` };
  expect((await add("100.64.0.9:13900", elsewhere)).stderr).toContain("Tailscale doesn't run here. Nothing was sent");
  expect((await add("100.64.evil.example:13900", elsewhere)).stderr).toContain("plain http in a network");
  expect(seen).toEqual(["100.64.0.9:13900 /ping -", "100.64.evil.example:13900 /ping -"]);

  const looked = await add(`127.0.0.1:${server.port}`);
  expect(seen.at(-1)).toContain(bearerOf(invite));
  expect(looked.stdout).toContain("Add only a computer of your own");
  expect(looked.stdout).toContain(you);
  expect(looked.all).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]|press y/);
  expect(looked.code).toBe(2);

  // A text file without an end.
  const computer = { id: "id1", name: "desk", key: newToken("device"), share: "s1", device: "d1", accounts: [{ email: you, remote: you }], routes: [{ http: `http://127.0.0.1:${server.port}/` }] };
  await writeFile(join(lap.root, ".rechrome", "computers.json"), JSON.stringify({ version: 1, computers: [computer] }), { mode: 0o600 });
  await Bun.sleep(1_500);
  expect((await lap.get("/files/@id1/a.yml")).status).toBe(413);
  expect(sent).toBeLessThan(200);
}, 120_000);

test("rech chooses only after `rech computer on`, only for programs, and the session is where it says", async () => {
  const [desk, tower, lap] = await Promise.all([
    startComputer({ profiles: { [you]: "One" } }),
    startComputer({ profiles: { [you]: "Two" } }),
    startComputer({ profiles: { [you]: "Mine" } }),
  ]);
  // Between lap and desk: writes down what is asked.
  const asked: string[] = [];
  const front = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120, async fetch(req) {
    const url = new URL(req.url);
    asked.push(url.pathname + url.search);
    return fetch(`http://127.0.0.1:${desk.farPort}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body: req.method === "GET" ? undefined : await req.arrayBuffer() }).catch(() => new Response("", { status: 502 }));
  } });
  cleanups.push(() => front.stop(true));
  const url = "https://example.com/", figures = () => asked.filter(path => path.includes("figures")), choices = () => lap.log().split("\n").filter(l => l.includes("choice: "));
  const sessions = (c: typeof lap) => new Set(c.ran("open").map(r => r.session)).size;
  // The way between two questions for figures (30 s) stays open.
  let cutAt = Infinity;
  const line = await Bun.connect({ hostname: "127.0.0.1", port: desk.farPort, socket: { data() {}, close() { cutAt = Math.min(cutAt, Date.now()); } } }), since = Date.now();
  line.write("GET /ping HTTP/1.1\r\nHost: x\r\n\r\n");
  // Somebody has used Chrome there before. lap is as busy as can be, so it isn't chosen for its figures.
  for (const c of [desk, tower]) expect((await c.rech(["open", url])).code).toBe(0);
  await lap.load({ cpu: 1 });

  expect((await lap.rech(["computer", "on"])).stderr).toContain("There are no other computers yet");
  expect(existsSync(join(lap.root, ".rechrome", "computers.json"))).toBe(false);
  const { links } = await desk.invite("--tailscale");
  expect((await lap.rech(["computer", "add", "-", "--name", "desk", "--yes"], { stdin: links.find(l => l.includes(`:${desk.farPort}/`))! })).stdout).toContain("rech computer on");
  const path = join(lap.root, ".rechrome", "computers.json"), config = lap.file("computers.json");
  expect("enabled" in config).toBe(false);
  config.computers[0].routes = [{ http: `http://127.0.0.1:${front.port}/` }];
  await writeFile(path, JSON.stringify(config));
  await Bun.sleep(1_500);

  // --- rule 0: off after `add` ---
  for (let i = 0; i < 20; i += 5) for (const r of await Promise.all([0, 1, 2, 3, 4].map(n => lap.rech([`-s=off${i + n}`, "open", url])))) expect([r.code, r.stderr.includes("[rech] this session")]).toEqual([0, false]);
  expect([sessions(lap), sessions(desk)]).toEqual([20, 1]);
  const off = await lap.rech(["computer"]);
  expect(off.stdout).toContain("To let rech choose the quicker one for new sessions of programs: rech computer on");
  expect(off.stdout).not.toContain("CPU");
  expect(JSON.parse((await lap.rech(["computer", "--json"])).stdout)).toMatchObject({ enabled: false, computers: [{ name: "desk", state: "up" }] });
  expect((await lap.rech(["computer", "why", url])).stdout).toContain("rech doesn't choose. To turn that on: rech computer on");
  expect((await lap.rech(["status"])).stdout).toMatch(/computers: 1, 1 up\n/);
  expect(asked.length).toBeGreaterThan(0);
  expect(figures()).toEqual([]);
  expect(choices()).toEqual([]);
  expect(lap.log()).not.toContain("measures how busy");
  expect(desk.log()).toContain("measures how busy"); // somebody could ask it
  // Nothing in a project turns it on.
  await mkdir(join(lap.root, "app", ".rechrome"), { recursive: true });
  await writeFile(join(lap.root, "app", ".rechrome", ".env.local"), "RECH_COMPUTER=on\nRECH_BALANCE=1\nRECH_ENABLED=true\n");
  expect((await lap.rech(["-s=off", "open", url])).stderr).not.toContain("[rech] this session");
  expect(figures()).toEqual([]);

  // --- on ---
  const on = await lap.rech(["computer", "on"]);
  expect(on.stdout).toContain("On: rech chooses the computer for new sessions of programs, in every project here");
  expect(lap.file("computers.json").enabled).toBe(true);
  await until("desk was asked", () => figures().length > 1);
  expect(lap.log()).toContain("measures how busy");
  expect((await lap.rech(["computer", "why", url])).stdout).toContain("A new session of a program opens on desk (least_time)");
  expect((await lap.rech(["computer", "why", "--profile", you])).stdout).toContain("opens on desk (least_time)");
  expect((await lap.rech(["computer", "why", "http://localhost:3000"])).stdout).toContain("opens on this computer: the address leads to this computer or its network.");
  expect((await lap.rech(["computer", "why", url], { env: { RECHROME_URL: lap.address } })).stdout).toContain("RECHROME_URL is exported and leads here");
  expect((await lap.rech(["computer", "why", url], { env: { RECH_ON: "desk" } })).stdout).toContain("RECH_ON=desk decides");
  const table = (await lap.rech(["computers"])).stdout;
  expect(table).toMatch(/COMPUTER +STATE +DELAY +CPU +MEMORY +SESSIONS/);
  expect(table).toMatch(/here +up +- +100 % of 8 +8\.0 GB free/);
  expect(table).toMatch(/desk +up +\d+ ms +0 % of 8 +8\.0 GB free/);
  expect(JSON.parse((await lap.rech(["computer", "--json"])).stdout)).toMatchObject({ enabled: true, policy: "least_time", here: { cpu: 1 }, computers: [{ name: "desk", cpu: 0, memory: 8, ready: [you] }] });
  expect((await lap.rech(["status"])).stdout).toContain("computers: 1, 1 up; rech chooses (least_time)");

  // Without the daemon, the file says that it is on.
  await lap.stop();
  expect(JSON.parse((await lap.rech(["computer", "--json"])).stdout)).toMatchObject({ enabled: true, policy: "least_time", problem: expect.any(String) });
  expect((await lap.rech(["computer"])).stdout).toContain("rech chooses the computer for new sessions of programs (policy least_time)");
  await lap.start();
  await until("desk can be chosen", async () => JSON.parse((await lap.rech(["computer", "--json"])).stdout).computers[0].ready?.length);

  // The real clients, with what they send after an ordinary setup. The Rust one only where it has been built.
  const rust = join(import.meta.dir, "rs", "target", "debug", `rechrome${isWindows ? ".exe" : ""}`);
  const clients: [string, { client?: string[]; env?: Record<string, string> }][] = [["ts", {}], ...existsSync(rust) ? [["rs", { client: [rust], env: { RECHROME_PACKAGE_ROOT: import.meta.dir } }] as [string, object]] : []];
  for (const [name, how] of clients) {
    const mine = sessions(lap), theirs = sessions(desk), opened = await lap.rech([`-s=${name}`, "open", url], how);
    expect([opened.code, opened.stderr]).toEqual([0, expect.any(String)]);
    expect(opened.stderr).toMatch(/^\[rech\] this session runs on desk: about \d+ ms per command there, 2000 ms here \(CPU 100 %\)$/m);
    expect(opened.stderr.includes("website sign-ins can differ on desk")).toBe(name === "ts"); // the first of this project there
    if (name === "ts") expect(opened.stderr).toContain(`for good: RECH_ON=here in ${realpathSync(join(lap.root, "app"))}/.rechrome/.env.local\n`);
    expect(opened.stdout).not.toContain("this session runs");
    expect([sessions(lap), sessions(desk)]).toEqual([mine, theirs + 1]);
    expect((await lap.rech([`-s=${name}`, "snapshot"], how)).stderr).toContain("[rech] on desk\n");
    expect((await lap.rech([`-s=${name}`, "close"], how)).code).toBe(0);
  }
  expect(choices().at(-1)).toMatch(/choice: desk for session \S+: least_time: here 2000 ms \(CPU 100 % of 8 cores, 8\.00 GB free\); desk \d+ ms \(CPU 0 % of 8 cores/);

  // --- what stays here ---
  const theirs = sessions(desk);
  if (!isWindows) expect((await lap.terminal(["-s=person", "open", url], [])).text).not.toContain("[rech] this session runs");
  for (const [name, args, env] of [["exported", [url], { RECHROME_URL: lap.address }], ["own", ["http://localhost:3000/"], {}], ["login", ["https://login.example.com/?redirect_uri=http%3A%2F%2Flocalhost%3A8976%2Fcallback"], {}], ["blank", [], {}], ["setting", [url], { RECH_ON: "here" }]] as const)
    expect([name, (await lap.rech([`-s=${name}`, "open", ...args], { env })).stderr.includes("[rech] this session")]).toEqual([name, false]);
  expect((await lap.rech(["--on", "here", "-s=option", "open", url])).stderr).not.toContain("[rech] this session");
  expect(sessions(desk)).toBe(theirs);
  expect(choices().join("\n")).not.toMatch(/https?:|redirect/);

  // --- the way back, and off and on with a session there ---
  expect((await lap.rech(["-s=stays", "open", url])).stderr).toContain("runs on desk");
  await lap.load();
  await desk.load({ cpu: 1 });
  await Bun.sleep(6_000); // older figures are asked for anew
  expect((await lap.rech(["-s=back", "open", url])).stderr).toMatch(/runs on this computer: about \d+ ms per command here, \d+ ms on desk \(CPU 100 %\)/);
  await lap.load({ cpu: 1 });
  await desk.load();
  expect((await lap.rech(["computer", "off"])).stdout).toContain("Off: every new session opens on this computer");
  const n = figures().length;
  expect((await lap.rech(["-s=stays", "snapshot"])).stderr).toContain("[rech] on desk\n");
  expect((await lap.rech(["-s=off", "open", url])).stderr).not.toContain("[rech] this session");
  await Bun.sleep(1_500);
  expect(figures()).toHaveLength(n);
  expect(lap.log()).toContain("no longer measures");
  await lap.rech(["computer", "on"]);
  expect((await lap.rech(["-s=stays", "close"])).stderr).toContain("[rech] on desk\n");

  // --- 20 opens of one session at once, as the client sends them ---
  const had = [sessions(lap), sessions(desk)];
  let isBusy = true;
  const changes = setInterval(() => { isBusy = !isBusy; void lap.load({ cpu: isBusy ? 1 : 0 }); void desk.load({ cpu: isBusy ? 0 : 1 }); }, 20);
  const env = { PLAYWRIGHT_MCP_EXTENSION_TOKEN: "token-Mine", PLAYWRIGHT_MCP_EXTENSION_ID: "a".repeat(32), PLAYWRIGHT_MCP_PROFILE_DIRECTORY: you };
  const many = await Promise.all(Array.from({ length: 20 }, () => lap.get("/run", { args: ["-s=many", "open", url], identity: { key: "/home/you/app", label: "app", profile: you }, env, balance: true }).then(r => r.json() as any)));
  clearInterval(changes);
  await Bun.sleep(300);
  expect(new Set(many.map(r => r.computer ?? "here")).size).toBe(1);
  expect(sessions(lap) + sessions(desk)).toBe(had[0]! + had[1]! + 1);
  await lap.load({ cpu: 1 });
  await desk.load();
  await Bun.sleep(1_500);

  // --- off, also while there is no other one: the next that is added finds it off ---
  const kept = lap.file("computers.json").computers;
  await writeFile(path, JSON.stringify({ ...lap.file("computers.json"), computers: [] }));
  expect(JSON.parse((await lap.rech(["computer", "--json"])).stdout)).toEqual({ enabled: true, computers: [] });
  expect((await lap.rech(["computer"])).stdout).toContain("rech computer is on: rech will also choose those that you add");
  expect((await lap.rech(["computer", "off"])).stdout).toBe("Off: there are no other computers.\n");
  expect(JSON.parse((await lap.rech(["computer", "--json"])).stdout)).toEqual({ enabled: false, computers: [] });
  await writeFile(path, JSON.stringify({ ...lap.file("computers.json"), computers: kept }));
  await Bun.sleep(1_500);
  expect((await lap.rech(["-s=none", "open", url])).stderr).not.toContain("[rech] this session");
  await lap.rech(["computer", "on"]);
  await until("desk can be chosen", async () => JSON.parse((await lap.rech(["computer", "--json"])).stdout).computers[0].ready?.length);

  // --- settings ---
  expect((await lap.rech(["computer", "policy", "fastest"])).stderr).toContain("There is: least_time, first");
  expect((await lap.rech(["computer", "set", "desk", "--speed", "0"])).stderr).toContain("speed is a number");
  expect((await lap.rech(["computer", "set", "desk", "--speed", "2x"])).stderr).toContain('got "2x"');
  expect((await lap.rech(["computer", "set", "desk", "--speed", "2", "--drain"])).stdout).toContain("desk: speed 2, no new sessions, except with --on");
  expect((await lap.rech(["computer", "set", "here", "--speed", "0.5"])).stdout).toContain("speed 0.5");
  expect((await lap.rech(["-s=drained", "open", url])).stderr).not.toContain("[rech] this session runs on desk");
  expect((await lap.rech(["computer"])).stdout).toContain("Speed: here 0.5, desk 2");
  await lap.rech(["computer", "set", "desk", "--no-drain"]);
  expect((await lap.rech(["computer", "policy", "first"])).stdout).toContain("The policy is first now.");
  expect((await lap.rech(["-s=first", "open", url])).stderr).toContain("[rech] this session runs on desk (policy first)\n");
  await lap.rech(["computer", "policy", "least_time"]);
  expect(lap.file("computers.json")).toMatchObject({ enabled: true, lb_policy: "least_time", here: { speed: 0.5 }, computers: [{ name: "desk", speed: 2, drain: false }] });
  const audit = readFileSync(join(lap.root, ".rechrome", "audit.jsonl"), "utf8");
  for (const said of ['"on"', '"off"', "policy first", "speed 2", "no new sessions", "this computer, speed 0.5"]) expect(audit).toContain(said);

  // wake asks for focus later, but that choice already keeps its new session here.
  const woken = await lap.rech(["-s=visible", "wake", "--focus", url]);
  expect(woken.code).toBe(0);
  expect(lap.ran("open").some(r => r.session.endsWith("-visible"))).toBe(true);
  expect(desk.ran("open").some(r => r.session.endsWith("-visible"))).toBe(false);

  // --- its Chrome doesn't answer: one open is lost, not one after the other ---
  await writeFile(join(desk.root, "timeout"), "");
  const lost = await lap.rech(["-s=lost", "open", url]);
  expect(lost.all).toContain("on desk");
  const failed = readFileSync(join(lap.root, ".rechrome", "audit.jsonl"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(e => e.cmd === "open" && e.computer === "desk" && e.result === "error");
  expect(failed.length).toBeGreaterThan(0);
  for (const e of failed) expect(e.reason).toBe("Extension connection timeout.");
  expect(Date.now() - since).toBeGreaterThan(15_000);
  expect(cutAt - since).toBeGreaterThan(60_000);
  line.end();
  const tries = desk.ran("open").length;
  await Bun.sleep(3_000);
  for (const name of ["next1", "next2"]) expect((await lap.rech([`-s=${name}`, "open", url])).stderr).not.toContain("runs on desk");
  expect(desk.ran("open")).toHaveLength(tries);
  await rm(join(desk.root, "timeout"));
  expect((await desk.rech(["-s=repaired", "open", url])).code).toBe(0);
  await Bun.sleep(1_500);
  expect((await lap.rech(["-s=next3", "open", url])).stderr).toContain("runs on desk");

  // --- a third one, over WebRTC, takes what desk can't ---
  expect((await lap.rech(["computer", "add", "-", "--name", "tower", "--yes"], { stdin: (await tower.invite()).links[0]! })).stdout).toContain("rech computer is on, so rech may also choose it");
  await tower.load({ cpu: 0.3 });
  await until("both are up", async () => JSON.parse((await lap.rech(["computer", "--json"])).stdout).computers.every((c: any) => c.state === "up" && c.ready?.length));
  front.stop(true); // desk is off
  await desk.stop("SIGKILL");
  const moved = await lap.rech(["-s=third", "open", url]);
  expect(moved.stderr).toContain("runs on tower");
  expect(moved.code).toBe(0);
  expect(sessions(tower)).toBe(2);
  // It is still on after a restart, and a session is where it was.
  await lap.stop("SIGKILL");
  await lap.start();
  expect((await lap.rech(["-s=third", "snapshot"])).stderr).toContain("[rech] on tower\n");
  await until("tower is up", async () => JSON.parse((await lap.rech(["computer", "--json"])).stdout).computers[1].ready?.length);
  expect((await lap.rech(["-s=fourth", "open", url])).stderr).toContain("runs on tower");
}, 600_000);
