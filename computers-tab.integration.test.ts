// The Computers tab's API (manage-api.ts) with two real daemons in temporary HOMEs: as the settings window, and with an admin
// key over http and over WebRTC. What the tab shows is in computers-tab.test.ts, the rules are in computers.test.ts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "fs";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "fs/promises";
import { join } from "path";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { openAdmin, parseAdminBase, parseAdminLink, redeemAdmin, type AdminConnection } from "./admin-client.ts";
import { startSignalRelay } from "./signal-relay.ts";

const relay = startSignalRelay({ port: 0 }), signal = `http://127.0.0.1:${relay.port}/`;
const cleanups: Array<() => unknown> = [() => relay.stop(true)];
afterAll(async () => { for (const c of cleanups.reverse()) { try { await c(); } catch {} } });

const MODULES = ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"];
const reserve = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
const you = "you@example.com", work = "work@example.com", isWindows = process.platform === "win32";
const until = async (what: string, ok: () => unknown, ms = 60_000) => { for (const end = Date.now() + ms; !await ok(); await Bun.sleep(200)) if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${what}`); };

/** A session is open while its file is there. */
const FAKE_CLI = String.raw`
import { appendFileSync, existsSync, mkdirSync, rmSync } from "fs";
import { dirname, join } from "path";
const sockets = join(process.env.PLAYWRIGHT_SOCKETS_DIR, "cli"), argv = process.argv.slice(2), session = argv.find(a => a.startsWith("-s="))?.slice(3) ?? "default";
const rest = argv.filter(a => !a.startsWith("-s=")), cmd = rest.find(a => !a.startsWith("-")), sock = join(sockets, "0123456789abcdef-" + session + ".sock"), root = dirname(process.env.PLAYWRIGHT_SOCKETS_DIR);
mkdirSync(sockets, { recursive: true });
appendFileSync(join(root, "cli.log"), cmd + "\n");
const PAGE = "const answer=d=>JSON.stringify({id:JSON.parse(String(d).split('\\n')[0]).id,result:{isError:false,text:JSON.stringify({result:JSON.stringify({values:[],failedFrames:0,address:'https://example.com/',visits:1})})}})+'\\n';";
if (cmd === "close") rmSync(sock, { force: true });
if (cmd === "open" && !existsSync(sock)) {
  const p = Bun.spawn([process.execPath, "-e", PAGE + "require('net').createServer(s=>s.on('data',d=>s.end(answer(d)))).listen(" + JSON.stringify(sock) + ");setInterval(()=>{if(!require('fs').existsSync(" + JSON.stringify(sock) + "))process.exit()},200)"], { stdio: ["ignore", "ignore", "ignore"] });
  p.unref(); appendFileSync(join(root, "pids"), p.pid + "\n");
  for (let i = 0; i < 200 && !existsSync(sock); i++) await Bun.sleep(20);
}
if (cmd !== "close" && !existsSync(sock)) { console.error("The browser '" + session + "' is not open, please run open first"); process.exit(1); }
if (cmd === "tab-list") console.log("### Result\n- 0: (current) [Example](https://example.com/)");
console.log("did " + cmd);
`;

async function startComputer(profiles: Record<string, string>) {
  const root = await mkdtemp(isWindows ? join(process.env.TEMP!, "rt-") : "/tmp/rt-"); // short: a socket's path has at most 104 bytes
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const port = reserve(), adminPort = reserve(), key = "m".repeat(24);
  for (const dir of [".rechrome", "secret-rules", "s", "app"]) await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  for (const name of MODULES) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "rechrome", version: "1.70.0", type: "module" }));
  await writeFile(join(root, "fake-cli.ts"), FAKE_CLI);
  await writeFile(join(root, "load.json"), JSON.stringify({ cores: 8, cpu: 0, memory: 8, pressure: false }));
  for (const f of ["pids", "cli.log"]) await writeFile(join(root, f), "");
  cleanups.push(() => { for (const p of readFileSync(join(root, "pids"), "utf8").split("\n").filter(Boolean)) { try { process.kill(Number(p)); } catch {} } });
  const registry = (all: Record<string, string>) => writeFile(join(root, ".rechrome", "profiles.yaml"), JSON.stringify(Object.fromEntries(Object.entries(all).map(([email, dir]) => [email, { profileDir: dir, extensionId: "a".repeat(32), token: `token-${dir}` }]))));
  await registry(profiles);
  await writeFile(join(root, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [{ name: "local", host: "127.0.0.1", port, key, profiles: "*" }] }));
  const env: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_") && !k.startsWith("RECH"))) as Record<string, string>,
    HOME: root, USERPROFILE: root, RECH_ICE_SERVERS: "[]", RECH_TRAY: "0", RECH_NO_CLIENT_DAEMON: "1", RECH_SIGNAL: signal, RECH_COMPUTERS_CHECK_MS: "700", RECH_TEST_LOAD: join(root, "load.json"),
    PLAYWRIGHT_SOCKETS_DIR: join(root, "s"), PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}`, PLAYWRIGHT_MCP_EXECUTABLE_PATH: join(root, "no-chrome"), RECHROME_URL: `http://127.0.0.1:${port}/?profile=${you}#key=${key}`,
  };
  let daemon: Bun.Subprocess | undefined;
  const stop = async () => { daemon?.kill("SIGKILL"); await daemon?.exited; };
  const start = async () => {
    daemon = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until("the daemon", () => fetch(`http://127.0.0.1:${port}/ping`, { headers: { Authorization: `Bearer ${key}` } }).then(r => r.ok, () => false));
  };
  /** As a computer that sleeps: the connection stays, and nobody answers. */
  const pause = (on: boolean) => daemon!.kill(on ? "SIGSTOP" : "SIGCONT");
  cleanups.push(stop);
  await start();
  const rech = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), ...args], { cwd: join(root, "app"), env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
  /** As the settings window. */
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, { method, headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    return { status: res.status, data: await res.json() as any };
  };
  const text = (...name: string[]) => { const path = join(root, ".rechrome", ...name); return existsSync(path) ? readFileSync(path, "utf8") : undefined; };
  const others = async () => (await api("GET", "state")).data.computers;
  /** Everything it has written that isn't meant to hold keys. */
  const traces = () => readdirSync(join(root, ".rechrome"), { recursive: true }).map(String).filter(f => /log|audit/.test(f)).map(f => { try { return readFileSync(join(root, ".rechrome", f), "utf8"); } catch { return ""; } }).join("\n");
  const did = (cmd: string) => readFileSync(join(root, "cli.log"), "utf8").split("\n").filter(l => l === cmd).length;
  return { root, adminPort, start, stop, pause, rech, api, text, others, traces, registry, file: () => JSON.parse(text("computers.json")!), opened: () => did("open"), closed: () => did("close") };
}

let desk: Awaited<ReturnType<typeof startComputer>>, lap: typeof desk;
const admins: Record<string, AdminConnection> = {};
/** Every way to call the API, without what only the window may do. */
const keys = () => Object.entries(admins);

beforeAll(async () => {
  [desk, lap] = await Promise.all([startComputer({ [you]: "One", [work]: "Two" }), startComputer({ [you]: "Mine" })]);
  for (const [name, args] of [["http", ["--port", String(lap.adminPort)]], ["webrtc", ["--webrtc", signal]]] as const) {
    const made = await lap.rech("admin", "link", ...args, "--name", name);
    const link = [...made.stdout.matchAll(/https:\/\/rechrome\.pages\.dev\/admin\/#\S+/g)].map(m => parseAdminLink(m[0])!).find(l => l.base!.startsWith(name === "http" ? "http" : "webrtc"))!, base = parseAdminBase(link.base!)!;
    let got: Awaited<ReturnType<typeof redeemAdmin>> | undefined;
    await until(`the admin key over ${name}`, async () => { try { got = await redeemAdmin(base, link.token!, name, { RTCPeerConnection }); return true; } catch { return false; } });
    admins[name] = openAdmin(base, got!.token, { RTCPeerConnection });
    await until(`${name} answers`, () => admins[name]!.request("GET", "state").then(r => r.status === 200, () => false));
  }
  cleanups.push(() => { for (const a of Object.values(admins)) a.close(); });
}, 240_000);

const invite = async (body: object) => {
  const made = await desk.api("POST", "computers/invite", body);
  expect(made.status).toBe(200);
  await Bun.sleep(1_500); // the daemon opens the room
  return made.data as { share: any; links: { link: string }[] };
};
const add = async (link: string, name: string) => {
  const look = await lap.api("POST", "computers/look", { link, name });
  expect(look).toMatchObject({ status: 200 });
  const { host, profiles, accounts } = look.data.look;
  return await lap.api("POST", "computers", { link, name, seen: { host, profiles, accounts } });
};

test("without another computer: null, nothing is written, and nothing can be turned on", async () => {
  expect(await lap.others()).toBeNull();
  for (const [, admin] of keys()) expect((await admin.request("GET", "state")).data).toMatchObject({ computers: null, can: { computers: false } });
  expect((await lap.api("GET", "state")).data.can.computers).toBe(true);
  for (const body of [{ enabled: true }, { policy: "first" }, { speed: 2 }, { fine: { lb_retries: 1 } }]) {
    const no = await lap.api("PATCH", "computers", body);
    expect(no.status).toBe(400);
    expect(no.data.error).toContain("There are no other computers yet");
  }
  expect((await lap.api("PATCH", "computers", { enabled: false })).status).toBe(200);
  expect((await lap.api("GET", "computers/choice")).data.lines.join()).toContain("there are no others");
  expect(lap.text("computers.json")).toBeUndefined();
}, 60_000);

let id = "", secret = "";
test("a link made here is added there after a look and a yes, and choosing stays off", async () => {
  for (const [body, why] of [[{ profiles: [] }, "at least one"], [{ profiles: ["nobody@example.com"] }, "nobody@example.com"], [{ profiles: ["constructor"] }, "constructor"], [{ profiles: ["__proto__"] }, "__proto__"], [{ profiles: [you], runCode: "yes" }, "true or false"], [{ profiles: [you], via: ["lan"] }, "Unknown: via"], [{ profiles: [you], name: "../x" }, "Computer names use"]] as const) {
    const no = await desk.api("POST", "computers/invite", body);
    expect(no.status).toBe(400);
    expect(no.data.error).toContain(why);
  }
  const { share, links } = await invite({ profiles: [you, work], name: "lap" }), link = links[0]!.link;
  secret = link.split("#")[1]!;
  expect(share).toMatchObject({ label: "computer-lap", computer: true, runCode: false, profiles: [you, work] });
  expect(JSON.stringify((await desk.api("GET", "state")).data)).not.toContain(secret);

  const look = await lap.api("POST", "computers/look", { link, name: "desk" });
  expect(look.data.look).toMatchObject({ name: "desk", profiles: [you, work], accounts: [you], runCode: false });
  expect(JSON.stringify(look.data)).not.toContain("rech1_");
  expect(lap.text("computers.json")).toBeUndefined();
  // Without what was seen, or with something else: no.
  const { host } = look.data.look;
  for (const seen of [undefined, null, "x", { host, profiles: [you], accounts: [you] }, { host, profiles: [you, work], accounts: [you, work] }, { host: "other", profiles: [you, work], accounts: [you] }])
    expect((await lap.api("POST", "computers", { link, name: "desk", seen })).status).toBe(409);
  for (const body of [{}, { link: 5 }, { link: "x".repeat(100_000) }, { link: "https://example.com/" }, { link, name: "a/b" }, { link, name: {} }]) {
    const no = await lap.api("POST", "computers/look", body);
    expect(no.status).toBe(400);
    expect(no.data.error).not.toContain("rech1_i");
  }
  expect(lap.text("computers.json")).toBeUndefined();

  const added = await add(link, "desk");
  expect(added.status).toBe(200);
  expect(added.data.added).toMatchObject({ name: "desk", accounts: [you] });
  id = added.data.added.id;
  expect(lap.file().enabled).toBeUndefined();
  expect(await lap.others()).toMatchObject({ enabled: false, computers: [{ id, name: "desk", accounts: [{ email: you }] }] });
  expect((await lap.api("POST", "computers/look", { link })).status).toBe(400); // used, and here already
}, 120_000);

test("an admin key changes nothing about computers, over either transport", async () => {
  const before = { file: lap.text("computers.json"), shares: lap.text("shares.json") };
  const routes: [string, string, object?][] = [
    ["PATCH", "computers", { enabled: true }], ["PATCH", "computers", { enabled: false }], ["PATCH", "computers", { policy: "first" }], ["PATCH", "computers", { speed: 2 }], ["PATCH", "computers", { fine: { lb_retries: 0 } }],
    ["PATCH", `computers/${id}`, { drain: true }], ["PATCH", `computers/${id}`, { speed: 100 }], ["PATCH", `computers/${id}`, { name: "x" }], ["PATCH", `computers/${id}`, { accept: [you] }],
    ["DELETE", `computers/${id}`], ["DELETE", `computers/${id}?anyway`], ["DELETE", `computers/${id}?close`],
    ["POST", "computers", { link: "x", seen: {} }], ["POST", "computers/look", { link: "x" }], ["POST", "computers/invite", { profiles: [you] }],
  ];
  expect(keys().map(([name]) => name)).toEqual(["http", "webrtc"]);
  for (const [name, admin] of keys()) for (const [method, path, body] of routes) {
    const no = await admin.request(method, path, body);
    expect([name, method, path, no.status]).toEqual([name, method, path, 403]);
    expect(no.data.error).toContain("only on the machine itself");
  }
  expect({ file: lap.text("computers.json"), shares: lap.text("shares.json") }).toEqual(before);
  // It may look.
  for (const [, admin] of keys()) {
    expect((await admin.request("POST", `computers/${id}/check`, {})).status).toBe(200);
    expect((await admin.request("GET", "computers/choice?url=https://example.com/")).data.lines.join()).toContain("rech doesn't choose");
    expect((await admin.request("GET", "state")).data.computers.computers[0]).toMatchObject({ id, state: "up" });
  }
}, 60_000);

test("a check finds out how it is, and what isn't accepted yet is offered until somebody accepts it", async () => {
  expect((await lap.api("POST", `computers/${id}/check`)).status).toBe(200);
  const c = (await lap.others()).computers[0];
  expect(c).toMatchObject({ state: "up", version: "1.70.0", notAccepted: [], drain: false, speed: 1 });
  expect(c.ms).toBeGreaterThan(0);
  expect(c.cpu).toBeUndefined(); // off: nobody measures
  await lap.registry({ [you]: "Mine", [work]: "Work" });
  expect((await lap.others()).computers[0].notAccepted).toEqual([work]);
  expect((await lap.api("PATCH", `computers/${id}`, { accept: ["nobody@example.com"] })).status).toBe(400);
  expect((await lap.api("PATCH", `computers/${id}`, { accept: [work] })).status).toBe(200);
  expect(lap.file().computers[0].accounts).toEqual([{ email: you, remote: you }, { email: work, remote: work }]);
  expect((await lap.others()).computers[0].notAccepted).toEqual([]);
}, 60_000);

test("a change touches only what it names, and refuses what makes no sense", async () => {
  const before = lap.file();
  for (const [body, why] of [
    [{}, "Nothing to change"], [{ key: "x" }, "Unknown: key"], [{ speed: "fast" }, "speed is a number"], [{ speed: null }, "speed is a number"], [{ speed: 1e9 }, "speed is a number"], [{ drain: "yes" }, "true or false"],
    [{ name: "here" }, ""], [{ name: "__proto__" }, ""], [{ name: 5 }, ""], [{ accept: "x" }, ""], [{ accept: ["__proto__"] }, ""],
  ] as [object, string][]) {
    const no = await lap.api("PATCH", `computers/${id}`, body);
    expect([body, no.status]).toEqual([body, 400]);
    expect(no.data.error).toContain(why);
  }
  for (const [body, why] of [
    [{}, "Nothing to change"], [{ enabled: "true" }, "true or false"], [{ enabled: 1 }, "true or false"], [{ policy: "best" }, "there is no policy"], [{ policy: null }, "there is no policy"], [{ fine: { version: 9 } }, "no setting"],
    [{ fine: { constructor: 1 } }, "no setting"], [{ fine: { health_interval: "soon" } }, "health_interval"], [{ fine: { lb_retries: -1 } }, "lb_retries"], [{ fine: [] }, "fine"], [{ fine: { lb_retries: {} } }, "fine"], [{ computers: [] }, "Unknown: computers"],
  ] as [object, string][]) {
    const no = await lap.api("PATCH", "computers", body);
    expect([body, no.status]).toEqual([body, 400]);
    expect(no.data.error).toContain(why);
  }
  for (const wrong of ["nope", "..%2F..%2Fx", "__proto__", "constructor", "a%2Fb"]) for (const [method, body] of [["PATCH", { speed: 2 }], ["DELETE", undefined]] as const)
    expect([wrong, (await lap.api(method, `computers/${wrong}`, body)).status]).toEqual([wrong, 404]);
  expect(lap.file()).toEqual(before);

  // Several at once, and the command line at the same time: none undoes another.
  const [a, b, c, cli] = await Promise.all([
    lap.api("PATCH", `computers/${id}`, { speed: 2 }), lap.api("PATCH", `computers/${id}`, { drain: true }), lap.api("PATCH", "computers", { fine: { dial_timeout: "4s", lb_retries: 1 } }), lap.rech("computer", "set", "here", "--speed", "3"),
  ]);
  expect([a.status, b.status, c.status, cli.code]).toEqual([200, 200, 200, 0]);
  expect(lap.file()).toEqual({ ...before, here: { speed: 3 }, dial_timeout: "4s", lb_retries: 1, computers: [{ ...before.computers[0], speed: 2, drain: true }] });
  await until("the daemon has seen what the command line wrote", async () => (await lap.others()).here.speed === 3);
  expect((await lap.others())).toMatchObject({ enabled: false, here: { speed: 3 }, fine: { dial_timeout: { value: "4s", usual: "3s" }, lb_retries: { value: 1, usual: 2 } }, computers: [{ speed: 2, drain: true }] });
  expect((await lap.api("PATCH", "computers", { fine: { dial_timeout: null, lb_retries: null }, speed: 1 })).status).toBe(200);
  expect((await lap.api("PATCH", `computers/${id}`, { name: "Tower", drain: false, speed: 1 })).status).toBe(200);
  expect(lap.file().computers[0].name).toBe("tower");
  expect(lap.file()).not.toHaveProperty("dial_timeout");
  expect(lap.file().enabled).toBeUndefined();
}, 90_000);

test("only turning it on turns it on: then there are figures, and it says where a session would go", async () => {
  expect((await lap.api("PATCH", "computers", { policy: "least_time" })).status).toBe(200);
  expect((await lap.others()).enabled).toBe(false);
  expect((await lap.api("PATCH", "computers", { enabled: true })).status).toBe(200);
  expect(lap.file().enabled).toBe(true);
  await lap.api("POST", `computers/${id}/check`);
  expect(await lap.others()).toMatchObject({ enabled: true, here: { cores: 8 }, computers: [{ state: "up", cores: 8, memory: 8 }] });
  const choice = async (query: string) => await lap.api("GET", `computers/choice?${new URLSearchParams(query)}`);
  expect((await choice(`url=https://example.com/&profile=${you}`)).data.lines.join("\n")).toContain("tower");
  expect((await choice("url=http://localhost:3000/")).data.lines.join("\n")).toContain("on this computer");
  expect((await choice("url=--config=x")).status).toBe(400);
  expect(desk.opened() + lap.opened()).toBe(0); // nothing was opened by looking
  expect((await lap.api("PATCH", "computers", { enabled: false })).status).toBe(200);
}, 60_000);

test("a session that was here before is another row than the one there, and each closes only its own", async () => {
  for (const args of [["open", "https://example.com/"], ["close"], ["--on", "tower", "open", "https://example.com/"]]) expect((await lap.rech(...args)).code).toBe(0);
  const here = async () => (await lap.api("GET", "state")).data.sessions as any[], there = (await lap.others()).sessions;
  expect((await here()).map(s => s.id)).toContain(there[0].id);
  const at = `sessions/${encodeURIComponent(there[0].id)}`;
  expect((await lap.api("DELETE", at)).status).toBe(200);
  expect((await here()).map(s => s.id)).not.toContain(there[0].id);
  expect((await lap.others()).sessions).toEqual(there);
  expect((await lap.api("DELETE", at)).status).toBe(404); // it is only there now
  expect((await lap.api("DELETE", `${at}?computer=${id}`)).status).toBe(200);
  expect((await lap.others()).sessions).toEqual([]);
}, 90_000);

test("a session there is listed and can be closed, and a computer with one isn't removed by accident", async () => {
  expect((await lap.rech("--on", "tower", "open", "https://example.com/a-secret-page")).code).toBe(0);
  const { sessions, computers } = await lap.others();
  expect(JSON.stringify(sessions)).not.toContain("a-secret-page");
  expect(sessions).toMatchObject([{ computer: "tower", profile: you, name: "default" }]);
  expect(computers[0].sessions).toBe(1);
  const no = await lap.api("DELETE", `computers/${id}`);
  expect(no.data.left).toMatchObject({ kind: "open", next: "close", open: [{ profile: you }] });
  expect(lap.file().computers).toHaveLength(1);
  const at = `sessions/${encodeURIComponent(sessions[0].id)}`;
  expect((await lap.api("DELETE", `${at}?computer=nope`)).status).toBe(404);
  expect((await lap.api("DELETE", `${at}?computer=${id}`))).toMatchObject({ status: 200, data: { closed: sessions[0].id } });
  expect((await lap.others()).sessions).toEqual([]);
  expect((await lap.api("DELETE", "sessions/nope")).status).toBe(404);

  // Its name is changed in the file, and at once, before the daemon has looked at it again, it is removed.
  expect((await lap.rech("--on", "tower", "open", "https://example.com/")).code).toBe(0);
  const file = lap.file(), closed = desk.closed();
  await writeFile(join(lap.root, ".rechrome", "computers.json"), JSON.stringify({ ...file, computers: [{ ...file.computers[0], name: "attic" }] }));
  expect((await lap.api("DELETE", `computers/${id}?close`)).data).toEqual({ removed: "attic" });
  expect(desk.closed()).toBe(closed + 1);
  expect(await lap.others()).toBeNull();
  expect((await lap.api("DELETE", `computers/${id}`)).status).toBe(404);
}, 90_000);

test("one that is away or refuses is shown so, and is removed only when that is said", async () => {
  const { share, links } = await invite({ profiles: [you] });
  const c = (await add(links[0]!.link, "desk")).data.added;
  if (!isWindows) { // it goes to sleep with the connection open: the first check says so already
    await lap.api("POST", `computers/${c.id}/check`);
    expect((await lap.others()).computers[0].state).toBe("up");
    desk.pause(true);
    try {
      await lap.api("POST", `computers/${c.id}/check`);
      expect((await lap.others()).computers[0].state).toBe("down");
    } finally { desk.pause(false); }
    await until("it is up again", async () => { await lap.api("POST", `computers/${c.id}/check`); return (await lap.others()).computers[0].state === "up"; });
  }
  await desk.api("POST", `shares/${share.id}/revoke`, {});
  const look = async () => { await lap.api("POST", `computers/${c.id}/check`); return (await lap.others()).computers[0]; };
  await until("it refuses or is gone", async () => ["refused", "down"].includes((await look()).state));
  await desk.stop();
  const began = Date.now();
  expect((await look()).state).not.toBe("up");
  expect((await lap.api("GET", "state")).status).toBe(200);
  expect(Date.now() - began).toBeLessThan(30_000);
  const no = await lap.api("DELETE", `computers/${c.id}`);
  expect(no.data.left).toMatchObject({ kind: "unknown", next: "anyway" });
  expect((await lap.api("DELETE", `computers/${c.id}?anyway`)).data).toEqual({ removed: "desk" });
  await desk.start();
}, 120_000);

test("removing the last one turns choosing off, in the window and in a terminal, so that adding one never turns it on", async () => {
  for (const remove of [(id: string) => lap.api("DELETE", `computers/${id}?anyway`), () => lap.rech("computer", "rm", "desk", "--yes")]) {
    const c = (await add((await invite({ profiles: [you] })).links[0]!.link, "desk")).data.added;
    expect((await lap.others()).enabled).toBe(false);
    expect((await lap.api("PATCH", "computers", { enabled: true })).status).toBe(200);
    await remove(c.id);
    expect(lap.file()).toMatchObject({ enabled: false, computers: [] });
    await until("nothing is left", async () => await lap.others() === null);
  }
}, 120_000);

test("a file that can't be used is said, and nothing writes over it", async () => {
  const good = lap.text("computers.json")!, path = join(lap.root, ".rechrome", "computers.json");
  for (const text of ["{ not json", JSON.stringify({ version: 99, computers: [] }), JSON.stringify({ version: 1, computers: "x" })]) {
    await writeFile(path, text);
    await until("it is said", async () => (await lap.others())?.problem);
    for (const [method, route, body] of [["PATCH", "computers", { enabled: true }], ["PATCH", "computers", { enabled: false }], ["DELETE", "computers/x", undefined], ["PATCH", "computers/x", { speed: 2 }]] as const) expect((await lap.api(method, route, body)).status).toBe(400);
    expect(lap.text("computers.json")).toBe(text);
  }
  await writeFile(path, JSON.stringify({ ...JSON.parse(good), enabled: true })); // left on, with none
  await until("it is good again", async () => { const o = await lap.others(); return o?.enabled && !o.problem; });
  expect(await lap.others()).toEqual({ enabled: true, computers: [], sessions: [] });
  expect((await lap.api("PATCH", "computers", { enabled: false })).status).toBe(200);
  expect(await lap.others()).toBeNull();
}, 90_000);

test("no key or link is in the state, the logs or the audit trail, no page address in the state, and the trail says what was done", async () => {
  for (const at of [desk, lap]) {
    const state = JSON.stringify((await at.api("GET", "state")).data), all = state + at.traces();
    expect(all).not.toContain(secret);
    expect(all).not.toMatch(/rech1_(invite|device)_/);
    expect(state).not.toContain("a-secret-page");
  }
  const rows = lap.traces();
  for (const event of ["computer-added", "computer-account", "computer-changed", "computer-renamed", "computer-choice", "computer-removed"]) expect(rows).toContain(event);
}, 30_000);
