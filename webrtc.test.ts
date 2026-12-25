import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { startSignalRelay } from "./signal-relay.ts";
import { newToken, roomAuthOf, roomOf } from "./secret.ts";
import { WebrtcClient, WebrtcHost, liveBridge, runBridge, signalSocketUrl, spawnBridge } from "./webrtc.ts";
import { PROTOCOL, UPGRADE_REQUIRED } from "./peer-version.ts";
import { writeFileSync } from "fs";

// Loopback only: no STUN round trips in tests.
process.env.RECH_ICE_SERVERS = "[]";
const relay = startSignalRelay({ port: 0 });
const signal = `http://127.0.0.1:${relay.port}/`;
const quiet = () => {};
afterAll(() => relay.stop(true));

function hostFor(token: string, handler: (req: Request, token: string) => Promise<Response>) {
  const host = new WebrtcHost(handler, quiet);
  host.sync([{ token, signal, label: "test" }]);
  return host;
}
const echo = async (req: Request, token: string) => {
  const url = new URL(req.url);
  if (url.pathname === "/big") return new Response(new Uint8Array(200_000).map((_, i) => i % 251), { headers: { "content-type": "application/octet-stream" } });
  return Response.json({ method: req.method, path: url.pathname + url.search, body: req.method === "POST" ? await req.text() : null, token });
};
const settle = (ms = 300) => new Promise(r => setTimeout(r, ms));

test("relay answers the /ping probe that tells it apart from a daemon", async () => {
  expect(await (await fetch(`${signal}ping`)).json()).toEqual({ "rech-signal": 1 });
  expect(signalSocketUrl("https://x.example/sig/", "Room123abc")).toBe("wss://x.example/sig/Room123abc");
});

test("a client reaches the host's handler end to end, both directions encrypted", async () => {
  const token = newToken();
  const host = hostFor(token, echo);
  await settle();
  const client = new WebrtcClient(token, signal, quiet);
  await client.connect();
  const res = await client.request("POST", "/run?x=1", '{"args":["tab-list"]}', "application/json");
  expect(res.status).toBe(200);
  // The host learns which credential the request came over, without the client sending it.
  expect(await res.json()).toEqual({ method: "POST", path: "/run?x=1", body: '{"args":["tab-list"]}', token });
  const big = new Uint8Array(await (await client.request("GET", "/big")).arrayBuffer());
  expect(big.length).toBe(200_000);
  expect(big[1000]).toBe(1000 % 251);
  client.close(); host.stop();
}, 30_000);

test("a client with a different secret can't even enter the room", async () => {
  const token = newToken();
  const host = hostFor(token, echo);
  await settle();
  // Same room id, wrong auth: the relay refuses before any WebRTC happens.
  const ws = new WebSocket(signalSocketUrl(signal, roomOf(token)), ["rech-signal-1"]);
  const closed = new Promise<number>(r => { ws.onclose = e => r(e.code); });
  ws.onopen = () => ws.send(JSON.stringify({ type: "hello", role: "client", auth: roomAuthOf(newToken()) }));
  expect(await closed).toBe(1008);
  host.stop();
}, 15_000);

test("connecting to a room with no host fails fast with a clear reason", async () => {
  const client = new WebrtcClient(newToken(), signal, quiet);
  await expect(client.connect()).rejects.toThrow(/nobody is answering this link/);
}, 15_000);

test("the loopback bridge carries plain HTTP and needs its own key", async () => {
  const token = newToken();
  const host = hostFor(token, echo);
  await settle();
  const dir = mkdtempSync(join(tmpdir(), "rech-bridge-"));
  const { info, stop } = await runBridge(token, signal, { dir });
  expect(await liveBridge(token, dir)).toMatchObject({ port: info.port });
  expect((await fetch(`http://127.0.0.1:${info.port}/ping`)).status).toBe(401);
  const res = await fetch(`http://127.0.0.1:${info.port}/ping`, { headers: { Authorization: `Bearer ${info.key}` } });
  expect(await res.json()).toMatchObject({ path: "/ping", token });
  stop(); host.stop();
  expect(await liveBridge(token, dir)).toBeNull();
}, 30_000);

test("a host that drops is reconnected to by the bridge on the next request", async () => {
  const token = newToken();
  let host = hostFor(token, echo);
  await settle();
  const dir = mkdtempSync(join(tmpdir(), "rech-bridge-"));
  const { info, stop } = await runBridge(token, signal, { dir });
  const call = () => fetch(`http://127.0.0.1:${info.port}/ping`, { headers: { Authorization: `Bearer ${info.key}` } });
  expect((await call()).status).toBe(200);
  host.stop();
  await settle(500);
  host = hostFor(token, echo);
  await settle();
  expect((await call()).status).toBe(200);
  stop(); host.stop();
}, 45_000);

test("a file is read only as fast as the peer takes it", async () => {
  // It counts as fetched once it was read to its end, and is deleted soon after.
  const read: number[] = [], kinds: string[] = [];
  let next = Promise.withResolvers<void>();
  const body = new ReadableStream({ pull(c) { read.push(read.length); if (read.length > 20) c.close(); else c.enqueue(new Uint8Array(1000)); } });
  const host = new WebrtcHost(async () => new Response(body), quiet);
  const channel = { sendFrame: (frame: { t: string }) => { kinds.push(frame.t); return next.promise; } };
  const done = (host as any).onFrame(channel, "token", new Map(), { t: "req", id: "1", method: "GET", path: "/files/clip.mp4" });
  for (let sent = 1; sent <= 5; sent++) {
    await settle(20);
    expect(kinds).toHaveLength(sent); // it waits for this one
    expect(read.length).toBeLessThanOrEqual(sent + 2);
    const taken = next;
    next = Promise.withResolvers<void>();
    taken.resolve();
  }
  next.resolve();
  await done;
  expect([kinds[0], kinds.filter(kind => kind === "data").length, kinds.at(-1)]).toEqual(["res", 20, "end"]);
  expect(host.answering).toBe(0);
});

// ---- versions (peer-version.ts) ------------------------------------------------------------------

const v = (version: string) => ({ version, protocol: PROTOCOL });

test("versions ride the hello and the confirm frame; an old peer on either side connects as before", async () => {
  const token = newToken();
  const logs: string[] = [];
  const host = new WebrtcHost(echo, m => logs.push(m), v("1.60.0"));
  host.sync([{ token, signal, label: "versions" }]);
  await settle();
  // A new client learns the host's version; the host names the client's.
  const fresh = new WebrtcClient(token, signal, quiet, v("1.61.0"));
  await fresh.connect();
  expect(fresh.peer).toEqual(v("1.60.0"));
  expect((await fresh.request("GET", "/ping")).status).toBe(200);
  await settle(100);
  expect(logs.some(l => /peer \S+ connected \(rechrome 1\.61\.0\)$/.test(l))).toBe(true);
  fresh.close();
  // A client from before versions: connects and is served the same.
  const old = new WebrtcClient(token, signal, quiet);
  await old.connect();
  expect(old.peer).toEqual(v("1.60.0"));
  expect(await (await old.request("GET", "/ping")).json()).toMatchObject({ path: "/ping" });
  await settle(100);
  expect(logs.filter(l => /peer \S+ connected$/.test(l))).toHaveLength(1);
  old.close(); host.stop();

  // A host from before versions: a new client connects, and knows nothing of its version.
  const token2 = newToken();
  const oldHost = hostFor(token2, echo);
  await settle();
  const client = new WebrtcClient(token2, signal, quiet, v("1.61.0"));
  await client.connect();
  expect(client.peer).toEqual({});
  expect((await client.request("GET", "/ping")).status).toBe(200);
  client.close(); oldHost.stop();
}, 45_000);

test("a relay's minimum version: unset admits everyone; set, it refuses an older rechrome and a silent one with how to update", async () => {
  const strict = startSignalRelay({ port: 0, minVersion: "1.60.0" });
  const strictSignal = `http://127.0.0.1:${strict.port}/`;
  try {
    const token = newToken();
    const hello = (extra: object) => new Promise<{ code?: number; reason?: string; welcome?: boolean }>(resolve => {
      const ws = new WebSocket(signalSocketUrl(strictSignal, roomOf(token)), ["rech-signal-1"]);
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", role: "host", auth: roomAuthOf(token), ...extra }));
      ws.onmessage = e => { if (JSON.parse(String(e.data)).type === "welcome") { resolve({ welcome: true }); ws.close(); } };
      ws.onclose = e => resolve({ code: e.code, reason: e.reason });
    });
    expect(await hello({})).toEqual({ code: UPGRADE_REQUIRED, reason: "this signal server needs rechrome 1.60.0 or newer; update it: rech upgrade" });
    expect(await hello(v("1.59.9"))).toEqual({ code: UPGRADE_REQUIRED, reason: "rechrome 1.59.9 is older than this signal server allows (1.60.0); update it: rech upgrade" });
    expect(await hello(v("1.60.0"))).toEqual({ welcome: true });
    expect(await hello({ protocol: PROTOCOL, page: "share" })).toEqual({ welcome: true });
    expect(await hello(v("0.0.0-semantically-released"))).toEqual({ welcome: true });

    // What a refused daemon and a refused CLI say.
    const logs: string[] = [];
    const oldHost = new WebrtcHost(echo, m => logs.push(m), v("1.59.0"));
    oldHost.sync([{ token, signal: strictSignal, label: "strict" }]);
    await settle(500);
    expect(logs).toContain("webrtc strict: the signal server refused this daemon: rechrome 1.59.0 is older than this signal server allows (1.60.0); update it: rech upgrade. Once rechrome is updated, restart the daemon.");
    oldHost.stop();
    const host = new WebrtcHost(echo, quiet, v("1.60.0"));
    host.sync([{ token, signal: strictSignal, label: "strict" }]);
    await settle();
    await expect(new WebrtcClient(token, strictSignal, quiet, v("1.59.0")).connect()).rejects.toThrow("the signal server refused this rech (rechrome 1.59.0 is older than this signal server allows (1.60.0); update it: rech upgrade)");
    const client = new WebrtcClient(token, strictSignal, quiet, v("1.60.1"));
    await client.connect();
    expect((await client.request("GET", "/ping")).status).toBe(200);
    client.close(); host.stop();
  } finally { strict.stop(true); }

  // The default relay (no minimum) admits a hello that says nothing, as before.
  const token = newToken();
  const host = hostFor(token, echo);
  await settle();
  const client = new WebrtcClient(token, signal, quiet);
  await client.connect();
  client.close(); host.stop();
}, 45_000);

test("a bridge says its version; one on another protocol is left to idle out and a new one takes its file", async () => {
  const token = newToken();
  const host = hostFor(token, echo);
  await settle();
  const dir = mkdtempSync(join(tmpdir(), "rech-bridge-version-"));
  // A bridge from before bridges said their version is used as always (nothing is spawned).
  const old = await runBridge(token, signal, { dir });
  expect((await liveBridge(token, dir))?.peer).toEqual({});
  expect((await spawnBridge(token, signal, [process.execPath, "-e", "process.exit(3)"], dir)).pid).toBe(process.pid);
  old.stop();
  const other = await runBridge(token, signal, { dir, me: { version: "9.0.0", protocol: PROTOCOL + 1 } });
  expect((await liveBridge(token, dir))?.peer).toEqual({ version: "9.0.0", protocol: PROTOCOL + 1 });
  // The entry spawnBridge starts (`<entry> bridge`): a bridge of this protocol, in this test's folder.
  const script = join(dir, "bridge-entry.ts");
  writeFileSync(script, `import { runBridge } from ${JSON.stringify(join(import.meta.dir, "webrtc.ts"))};
await runBridge(process.env.RECH_BRIDGE_TOKEN!, process.env.RECH_BRIDGE_SIGNAL!, { dir: ${JSON.stringify(dir)}, me: { version: "1.60.0", protocol: ${PROTOCOL} } });
`);
  const info = await spawnBridge(token, signal, [process.execPath, script], dir);
  expect(info.pid).not.toBe(other.info.pid);
  expect((await liveBridge(token, dir))?.peer).toEqual(v("1.60.0"));
  // The other bridge still answers its own port until it idles out; nothing uses it.
  expect((await fetch(`http://127.0.0.1:${other.info.port}/__bridge`)).ok).toBe(true);
  const res = await fetch(`http://127.0.0.1:${info.port}/ping`, { headers: { Authorization: `Bearer ${info.key}` } });
  expect(res.status).toBe(200);
  process.kill(info.pid);
  other.stop(); host.stop();
}, 45_000);
