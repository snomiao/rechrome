import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import net from "net";
import {
  isIdempotentCommand,
  runClientDaemon,
  forwardViaClientDaemon,
  liveClientDaemon,
  spawnClientDaemon,
  ClientDaemonMismatch,
  PersistentTransportPool,
} from "./client-daemon.ts";
import { PROTOCOL } from "./peer-version.ts";

test("isIdempotentCommand classifies read-only vs mutating commands strictly", () => {
  expect(isIdempotentCommand(["tab-list"])).toBe(true);
  expect(isIdempotentCommand(["-s=abc", "snapshot"])).toBe(true);
  expect(isIdempotentCommand(["network", "dump", "--json"])).toBe(true);
  expect(isIdempotentCommand(["console"])).toBe(true);
  expect(isIdempotentCommand(["console", "--clear"])).toBe(false);

  for (const args of [
    ["open", "https://example.com"],
    ["goto", "https://example.com"],
    ["click", "e1"],
    ["fill", "e1", "hello"],
    ["fill-secret", "e1", "--from-env=PW"],
    ["eval", "() => document.title"],
    ["run-code", "async p => p.url()"],
    ["network", "start"],
    ["network", "stop"],
    ["upload"],
    ["close"],
  ]) {
    expect(isIdempotentCommand(args)).toBe(false);
  }
});

test("PersistentTransportPool reuses connections, preserves profile headers, and NEVER replays non-idempotent commands on disconnect", async () => {
  let clickCount = 0;
  let readCount = 0;
  const seenAuths: string[] = [];

  const server = net.createServer((socket) => {
    socket.once("data", (buf) => {
      const reqText = buf.toString("utf8");
      const authMatch = reqText.match(/authorization:\s*([^\r\n]+)/i);
      if (authMatch) seenAuths.push(authMatch[1]!.trim());
      if (reqText.includes('"click"')) {
        clickCount++;
        // Simulate abrupt mid-flight disconnect after request dispatch!
        socket.destroy();
        return;
      }
      if (reqText.includes('"tab-list"')) {
        readCount++;
        if (readCount === 1) {
          socket.destroy();
          return;
        }
        const body = JSON.stringify({ status: 0, stdout: "ok\n", stderr: "", files: [] });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;

  const pool = new PersistentTransportPool();
  try {
    // Non-idempotent command: dropped mid-flight -> MUST NOT replay
    const mutRes = await pool.forward({
      url: `http://127.0.0.1:${port}/run`,
      method: "POST",
      headers: { Authorization: "Bearer profile-A-token", "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["click", "e1"] }),
      args: ["click", "e1"],
    });
    expect(clickCount).toBe(1);
    expect(mutRes.status).toBe(502);
    expect(JSON.parse(mutRes.body).notReplayed).toBe(true);

    // Idempotent command: dropped once -> safely retried once with its own profile auth header
    const readRes = await pool.forward({
      url: `http://127.0.0.1:${port}/run`,
      method: "POST",
      headers: { Authorization: "Bearer profile-B-token", "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["tab-list"] }),
      args: ["tab-list"],
    });
    expect(readCount).toBe(2);
    expect(readRes.status).toBe(200);
    expect(JSON.parse(readRes.body).stdout).toBe("ok\n");
    expect(seenAuths).toEqual(["Bearer profile-A-token", "Bearer profile-B-token", "Bearer profile-B-token"]);
  } finally {
    pool.closeAll();
    server.close();
  }
});

test("a refused connection is named as one, also for an address that stands for two, like localhost", async () => {
  // Then the error has no text of its own, only a code. The client sends such a command again when its daemon restarts.
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((r) => server.close(r));
  const pool = new PersistentTransportPool();
  try {
    for (const host of ["127.0.0.1", "localhost"]) {
      const args = ["click", "e1"];
      const { status, body } = await pool.forward({ url: `http://${host}:${port}/run`, method: "POST", headers: {}, body: JSON.stringify({ args }), args });
      expect([host, status, body.includes("ECONNREFUSED")]).toEqual([host, 502, true]);
    }
  } finally {
    pool.closeAll();
  }
});

test("runClientDaemon forwards over Unix socket and isolates auth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rech-cd-test-"));
  const targetServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      return Response.json({
        status: 0,
        stdout: req.headers.get("authorization") || "",
        stderr: "",
        files: [],
      });
    },
  });
  const daemon = await runClientDaemon({ dir });
  try {
    const res = await forwardViaClientDaemon(daemon.info, {
      url: `http://127.0.0.1:${targetServer.port}/run`,
      method: "POST",
      headers: { Authorization: "Bearer secret-p1", "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["tab-list"] }),
      args: ["tab-list"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stdout: string };
    expect(body.stdout).toBe("Bearer secret-p1");
  } finally {
    daemon.stop();
    targetServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the client daemon says its version; one on another protocol is not used, one that doesn't say still is", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rech-cd-version-"));
  const infoPath = join(dir, "client-daemon.json");
  // Nothing spawns here: a live daemon is found first, or refused.
  const noSpawn = [process.execPath, "-e", "process.exit(3)"];
  try {
    const current = await runClientDaemon({ dir, me: { version: "1.60.0", protocol: PROTOCOL } });
    expect((await liveClientDaemon(infoPath))?.peer).toEqual({ version: "1.60.0", protocol: PROTOCOL });
    expect((await spawnClientDaemon(noSpawn, infoPath)).pid).toBe(current.info.pid);
    current.stop();

    // From before client daemons said their version: used as always.
    const old = await runClientDaemon({ dir });
    expect((await liveClientDaemon(infoPath))?.peer).toEqual({});
    expect((await spawnClientDaemon(noSpawn, infoPath)).key).toBe(old.info.key);
    old.stop();

    // Another rech's, speaking another protocol: the caller sends directly instead.
    const other = await runClientDaemon({ dir, me: { version: "9.0.0", protocol: PROTOCOL + 1 } });
    const refused = await spawnClientDaemon(noSpawn, infoPath).catch(e => e);
    expect(refused).toBeInstanceOf(ClientDaemonMismatch);
    expect(refused.peer).toEqual({ version: "9.0.0", protocol: PROTOCOL + 1 });
    other.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
