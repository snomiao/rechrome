// A command runs once or not at all, whatever breaks off between the client, its helper (client-daemon.ts) and the
// daemon. The real client and helper run in a temporary HOME; a stand-in for the daemon counts what it was sent.
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "fs/promises";
import net from "net";
import { tmpdir } from "os";
import { join } from "path";
import tls from "tls";
import { PersistentTransportPool, mayHaveRun, neverSent, runClientDaemon, sendViaClientDaemon } from "./client-daemon.ts";
import { newToken } from "./secret.ts";
import { startSignalRelay } from "./signal-relay.ts";
import { WebrtcHost, runBridge } from "./webrtc.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const DONE = { status: 0, stdout: "done\n", stderr: "", files: [] };

/** The stand-in daemon, and the client in a HOME of its own. */
async function setUp(answer: (args: string[], home: string) => Promise<Response> | Response) {
  const home = await mkdtemp(join(tmpdir(), "rech-sent-")), ran: string[] = [];
  await mkdir(join(home, ".rechrome"));
  const daemon = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(req) {
      const { args } = await req.json() as { args: string[] };
      ran.push(args.join(" "));
      return answer(args, home);
    },
  });
  const helper = async () => JSON.parse(await readFile(join(home, ".rechrome", "client-daemon.json"), "utf8")) as { pid: number };
  cleanups.push(() => rm(home, { recursive: true, force: true }), () => daemon.stop(true), async () => {
    const { pid } = await helper().catch(() => ({ pid: 0 }));
    if (pid && pid !== process.pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone already */ }
  });
  const rech = async (args: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), ...args], {
      cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH!, HOME: home, USERPROFILE: home, RECHROME_URL: `http://127.0.0.1:${daemon.port}/#key=k`, ...env },
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { status: await proc.exited, stdout, stderr };
  };
  return { home, ran, helper, rech };
}

test("the helper is killed while the daemon runs a command: it isn't sent a second time", async () => {
  const { ran, rech, helper } = await setUp(async args => {
    if (args[0] === "click" && ran.length === 1) {
      process.kill((await helper()).pid, "SIGKILL");
      await Bun.sleep(300);
    }
    return Response.json(DONE);
  });
  const { status, stdout, stderr } = await rech(["click", "e1"]);
  expect(ran).toEqual(["click e1"]);
  expect([status, stdout]).toEqual([1, ""]);
  expect(stderr).toContain("It may have run");
  // The next one gets a helper of its own.
  expect(await rech(["click", "e2"])).toMatchObject({ status: 0, stdout: "done\n" });
  expect(ran).toEqual(["click e1", "click e2"]);
}, 40_000);

test.each([["click e1", 1], ["tab-list", 2]])("the connection to the daemon breaks off after %s was sent: the daemon gets it %d time(s)", async (command, times) => {
  // Without the helper too: that is how a command goes when the helper doesn't start.
  for (const env of [{}, { RECH_NO_CLIENT_DAEMON: "1" }] as Record<string, string>[]) {
    let got = 0;
    const port = await listen(socket => socket.once("data", () => { got++; socket.destroy(); }));
    const { rech } = await setUp(() => Response.json(DONE));
    const { status, stderr } = await rech(command.split(" "), { ...env, RECHROME_URL: `http://127.0.0.1:${port}/#key=k` });
    expect([got, status]).toEqual([env.RECH_NO_CLIENT_DAEMON ? 1 : times, 1]);
    expect(stderr).toMatch(/may have run/);
  }
}, 40_000);

test.each(["127.0.0.1:9", "255.255.255.255:81"])("nobody listens at %s: the command wasn't sent, and nothing says that it may have run", async host => {
  const { rech } = await setUp(() => Response.json(DONE));
  for (const env of [{}, { RECH_NO_CLIENT_DAEMON: "1" }] as Record<string, string>[]) {
    const { status, stderr } = await rech(["click", "e1"], { ...env, RECHROME_URL: `http://${host}/#key=k` });
    expect(status).toBe(1);
    if (host === "127.0.0.1:9") expect(stderr).toContain("ECONNREFUSED");
    expect(stderr).not.toMatch(/may have run/i);
  }
}, 40_000);

/** A TCP server on a free port. */
async function listen(onSocket: (socket: net.Socket) => void): Promise<number> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => { sockets.add(socket); socket.on("error", () => {}); onSocket(socket); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return (server.address() as net.AddressInfo).port;
}

/** Connecting fails at once: TCP has no broadcast. 0.0.0.1 only does so on macOS; Linux waits for an answer. */
const NO_ROUTE = "http://255.255.255.255:81/run";

const click = { args: ["click", "e1"], body: '{"args":["click","e1"]}' };
function newPool(dialMs?: number) {
  const pool = new PersistentTransportPool(undefined, undefined, dialMs);
  cleanups.push(() => pool.closeAll());
  const send = async (url: string, more: object = {}) => {
    const { status, body } = await pool.forward({ url, ...click, ...more });
    return { http: status, ...JSON.parse(body) as { notSent?: boolean; notReplayed?: boolean; stderr: string; stdout: string } };
  };
  return { pool, send };
}

test("the helper says whether a command was sent, wherever the connection ends", async () => {
  const { send } = newPool();
  const head = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n";
  const sent: [string, (socket: net.Socket, request: number) => void][] = [
    ["as soon as it stands", socket => socket.destroy()],
    ["once the command is there", socket => socket.once("data", () => socket.destroy())],
    ["in the middle of the answer", socket => socket.once("data", () => { socket.write(`${head}{"st`); setTimeout(() => socket.destroy(), 50); })],
    ["never: no answer comes", () => {}],
    ["never: the answer stops", socket => socket.once("data", () => socket.write(`${head}{"st`))],
  ];
  for (const [when, onSocket] of sent) {
    let connections = 0;
    const port = await listen(socket => { connections++; onSocket(socket, connections); });
    const answer = await send(`http://127.0.0.1:${port}/run`, { timeoutMs: 600 });
    expect([when, connections, answer.http, answer.notReplayed, answer.notSent]).toEqual([when, 1, 502, true, undefined]);
    expect(answer.stderr).toContain("It may have run");
  }
  // On a connection that has served a command already.
  let got = 0;
  const port = await listen(socket => { let on = 0; socket.on("data", () => { got++; if (++on === 1) socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"); else socket.destroy(); }); });
  expect(await send(`http://127.0.0.1:${port}/run`)).toMatchObject({ http: 200 });
  expect(await send(`http://127.0.0.1:${port}/run`)).toMatchObject({ http: 502, notReplayed: true });
  expect(got).toBe(2);
}, 20_000);

test("the helper says that nothing was sent when no connection stood", async () => {
  const { send } = newPool(400);
  const nothing = async (url: string) => {
    const answer = await send(url);
    expect([url, answer.http, answer.notSent, answer.notReplayed]).toEqual([url, 502, true, undefined]);
    return answer.stderr;
  };
  expect(await nothing("http://127.0.0.1:9/run")).toContain("ECONNREFUSED"); // older clients look for it
  await nothing("http://nothing.invalid/run");
  await nothing(NO_ROUTE); // fails at once, before anybody can wait for it
  // Over TLS, a connection stands only when the certificate was accepted. This one never answers, so the dial timer ends it.
  let got = "";
  const mute = await listen(socket => socket.on("data", data => { got += data.toString("latin1"); }));
  expect(await nothing(`https://127.0.0.1:${mute}/run`)).toContain("no connection within 0.4 s");
  expect(got).not.toContain("click");
}, 20_000);

test("a slow command isn't taken for a slow connection, nor one that waits for a free connection", async () => {
  const { send } = newPool(150);
  let ran = 0;
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { ran++; await Bun.sleep(400); return Response.json(DONE); } });
  cleanups.push(() => daemon.stop(true));
  // One more than the helper's 16 connections.
  const answers = await Promise.all(Array.from({ length: 17 }, () => send(`http://127.0.0.1:${daemon.port}/run`)));
  expect(answers.map(a => a.http)).toEqual(Array(17).fill(200));
  expect(ran).toBe(17);
}, 20_000);

test("a helper that got the command always counts as having sent it on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rech-helper-")), infoPath = join(dir, "client-daemon.json");
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const noSpawn = [process.execPath, "-e", "process.exit(3)"];
  const send = () => sendViaClientDaemon(noSpawn, { url: "http://127.0.0.1:9/run", ...click, timeoutMs: -4_500 }, infoPath);
  // It never answers (the client waits 5 s longer than the helper), hangs up, or stops in its answer.
  for (const reply of ["", "hang up", "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"]) {
    let got = 0;
    const port = await listen(socket => socket.once("data", data => {
      const health = JSON.stringify({ ok: true, pid: process.pid });
      if (data.toString().startsWith("GET /__client_daemon")) return void socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${health.length}\r\nConnection: close\r\n\r\n${health}`);
      got++;
      if (reply) { if (reply !== "hang up") socket.write(reply); setTimeout(() => socket.destroy(), 50); }
    }));
    await Bun.write(infoPath, JSON.stringify({ pid: process.pid, key: "h", port }));
    const answer = await send();
    expect([reply, got, answer?.status, (await answer?.json())?.notReplayed]).toEqual([reply, 1, 502, true]);
  }
  // None, and it doesn't start: the caller may send it.
  await rm(infoPath);
  expect(await send()).toBeUndefined();
}, 20_000);

test("a helper that is still waiting for an answer isn't idle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rech-busy-"));
  let ran = 0, stopped = false;
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { ran++; await Bun.sleep(500); return Response.json(DONE); } });
  const helper = await runClientDaemon({ dir, idleMs: 50, idleCheckMs: 20, onStop: () => { stopped = true; } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }), () => daemon.stop(true), () => helper.stop());
  const answer = await sendViaClientDaemon([], { url: `http://127.0.0.1:${daemon.port}/run`, ...click }, join(dir, "client-daemon.json"));
  expect([ran, answer?.status]).toEqual([1, 200]);
  for (let i = 0; i < 100 && !stopped; i++) await Bun.sleep(20);
  expect(stopped).toBe(true);
}, 20_000);

test("over WebRTC: sent only once the connection stands, for the helper and the bridge", async () => {
  process.env.RECH_ICE_SERVERS = "[]"; // loopback only
  const relay = startSignalRelay({ port: 0 }), signal = `http://127.0.0.1:${relay.port}/`, token = newToken();
  const dir = await mkdtemp(join(tmpdir(), "rech-rtc-"));
  const bridge = await runBridge(token, signal, { dir });
  cleanups.push(() => rm(dir, { recursive: true, force: true }), () => relay.stop(true), () => bridge.stop());
  const { send } = newPool();
  const both = [
    () => send("http://127.0.0.1:9/run", { webrtc: { token, signal, path: "/run" } }),
    async () => {
      const res = await fetch(`http://127.0.0.1:${bridge.info.port}/run`, { method: "POST", headers: { Authorization: `Bearer ${bridge.info.key}` }, body: click.body });
      return { http: res.status, ...await res.json() as object };
    },
  ];
  for (const go of both) {
    const answer = await go();
    expect(answer).toMatchObject({ http: 502, notSent: true });
    expect(answer).not.toHaveProperty("notReplayed");
  }
  // The host goes away while it runs the command.
  for (const go of both) {
    let ran = 0;
    const host = new WebrtcHost(async () => { ran++; setTimeout(() => host.stop(), 50); return new Promise<Response>(() => {}); }, () => {});
    host.sync([{ token, signal, label: "test" }]);
    await Bun.sleep(300);
    const answer = await go();
    expect([ran, answer]).toMatchObject([1, { http: 502, notReplayed: true }]);
    expect(answer).not.toHaveProperty("notSent");
  }
}, 50_000);

/** A key and a certificate for a server of a test. */
async function selfSigned() {
  const dir = await mkdtemp(join(tmpdir(), "rech-cert-")), [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await Bun.$`openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -keyout ${key} -out ${cert}`.quiet();
  return { key: await readFile(key), cert: await readFile(cert) };
}

test("only a failure that is known to come before the request counts as never sent", async () => {
  const failure = (url: string) => fetch(url, { method: "POST", body: "{}", signal: AbortSignal.timeout(300) }).then(() => undefined, error => error);
  expect(neverSent(await failure("http://127.0.0.1:9/"))).toBe(true);
  expect(neverSent(await failure("http://nothing.invalid/"))).toBe(true);
  expect(neverSent(await failure(NO_ROUTE))).toBe(true);
  expect(neverSent({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" })).toBe(true);
  expect(neverSent(await failure(`http://127.0.0.1:${await listen(() => {})}/`))).toBe(false);
  expect(neverSent(await failure(`http://127.0.0.1:${await listen(socket => socket.destroy())}/`))).toBe(false);
  expect(neverSent(new Error("whatever"))).toBe(false);
  // bun has one code for a failed handshake and for TLS that breaks when the request is there already.
  let got = 0, toClient: net.Socket | undefined;
  const secure = tls.createServer(await selfSigned(), socket => {
    socket.on("error", () => {});
    socket.once("data", () => { got++; toClient?.end("this is not TLS"); });
  });
  await new Promise<void>(done => secure.listen(0, "127.0.0.1", done));
  cleanups.push(() => secure.close());
  const between = await listen(socket => {
    toClient = socket;
    const on = net.connect((secure.address() as net.AddressInfo).port, "127.0.0.1").on("error", () => {});
    socket.pipe(on);
    on.pipe(socket);
    socket.on("close", () => on.destroy());
  });
  const broken = await fetch(`https://127.0.0.1:${between}/`, { method: "POST", body: "{}", tls: { rejectUnauthorized: false }, signal: AbortSignal.timeout(5_000) }).then(() => undefined, error => error);
  expect([got, broken?.code, neverSent(broken)]).toEqual([1, "EPROTO", false]);
  // The clients act on these words in an answer.
  expect(mayHaveRun(["open"], "cut").stderr).not.toMatch(/ECONNREFUSED|Extension connection timeout/);
});
