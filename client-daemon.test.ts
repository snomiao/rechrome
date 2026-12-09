import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import net from "net";
import {
  isIdempotentCommand,
  runClientDaemon,
  forwardViaClientDaemon,
  PersistentTransportPool,
} from "./client-daemon.ts";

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
