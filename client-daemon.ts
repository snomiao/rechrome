import { createHash, randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import http from "http";
import https from "https";
import { homedir } from "os";
import { join } from "path";
import { roomOf } from "./secret.ts";
import { WebrtcClient } from "./webrtc.ts";
import { PROTOCOL, peerVersionOf, type PeerVersion } from "./peer-version.ts";
import { ownOptions } from "./daemon-manager.ts";

export const CLIENT_DAEMON_DIR = join(homedir(), ".rechrome");
export const CLIENT_DAEMON_SOCK = join(CLIENT_DAEMON_DIR, "client-daemon.sock");
export const CLIENT_DAEMON_INFO = join(CLIENT_DAEMON_DIR, "client-daemon.json");
const CLIENT_DAEMON_IDLE_MS = Number(process.env.RECH_CLIENT_DAEMON_IDLE_MS) || 15 * 60_000;

export type ClientDaemonInfo = {
  pid: number;
  key: string;
  socket?: string;
  port?: number;
};

export type ClientDaemonRunRequest = {
  url: string; // full service URL (e.g. https://host/rechrome/run or webrtc target)
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  args?: string[];
  webrtc?: { token: string; signal: string; path: string };
  timeoutMs?: number;
};

/** A name whose addresses all refused (`localhost`) gives an error without a message: its code says it. */
const messageOf = (err: unknown): string => err instanceof Error ? err.message || (err as NodeJS.ErrnoException).code || err.name : String(err);

const IDEMPOTENT_COMMANDS = new Set([
  "ping",
  "status",
  "tab-list",
  "snapshot",
  "url",
  "title",
]);

/**
 * True only for strictly read-only commands that are safe to retry if a persistent
 * connection drops mid-flight. Mutating or side-effecting commands MUST NOT be replayed
 * on disconnect.
 */
export function isIdempotentCommand(args: string[] | undefined): boolean {
  if (!args || args.length === 0) return false;
  const positional = args.filter((a) => !a.startsWith("-s="));
  const cmd = positional[0];
  if (!cmd) return false;
  if (IDEMPOTENT_COMMANDS.has(cmd)) return true;
  if (cmd === "session" && (positional[1] === "ls" || positional[1] === "list" || !positional[1])) return true;
  if (cmd === "console" && !positional.includes("--clear")) return true;
  if (cmd === "network" && positional[1] === "dump") return true;
  return false;
}

export function commandNameForError(args: string[] | undefined): string {
  if (!args || !args.length) return "request";
  const positional = args.filter((a) => !a.startsWith("-s="));
  if (positional[0] === "network" && positional[1]) return `network ${positional[1]}`;
  return positional[0] || "request";
}

type HttpPoolEntry = {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
};

type RtcPoolEntry = {
  client: WebrtcClient;
  connecting: Promise<void> | null;
  lastUsed: number;
};

export class PersistentTransportPool {
  private httpAgents = new Map<string, HttpPoolEntry>();
  private rtcClients = new Map<string, RtcPoolEntry>();

  /** `me`: this rech's version and protocol, for the WebRTC hellos it makes. */
  constructor(private log: (m: string) => void = () => {}, private me: PeerVersion = {}) {}

  private getAgents(origin: string): HttpPoolEntry {
    let entry = this.httpAgents.get(origin);
    if (!entry) {
      entry = {
        httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30_000 }),
        httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30_000 }),
      };
      this.httpAgents.set(origin, entry);
    }
    return entry;
  }

  private async getRtcClient(token: string, signal: string): Promise<RtcPoolEntry> {
    const key = `${roomOf(token)}\0${signal}`;
    let entry = this.rtcClients.get(key);
    if (!entry) {
      const client = new WebrtcClient(token, signal, this.log, this.me);
      const created: RtcPoolEntry = { client, connecting: null, lastUsed: Date.now() };
      entry = created;
      client.onClose = () => {
        if (this.rtcClients.get(key) === created) {
          created.connecting = null;
        }
      };
      this.rtcClients.set(key, created);
    }
    entry.lastUsed = Date.now();
    if (!entry.client.connected) {
      entry.connecting ??= entry.client.connect().finally(() => {
        if (entry) entry.connecting = null;
      });
      await entry.connecting;
    }
    return entry;
  }

  async forward(req: ClientDaemonRunRequest): Promise<{ status: number; body: string; headers?: Record<string, string> }> {
    const idempotent = isIdempotentCommand(req.args);
    const cmdName = commandNameForError(req.args);
    const timeoutMs = req.timeoutMs ?? 70_000;

    if (req.webrtc) {
      const { token, signal, path } = req.webrtc;
      let dispatched = false;
      try {
        const entry = await this.getRtcClient(token, signal);
        dispatched = true;
        const ct = req.headers?.["Content-Type"] || req.headers?.["content-type"];
        const res = await entry.client.request(req.method || "POST", path, req.body, ct, AbortSignal.timeout(timeoutMs));
        return {
          status: res.status,
          body: await res.text(),
          headers: { "content-type": res.headers.get("content-type") || "application/json" },
        };
      } catch (err) {
        const msg = messageOf(err);
        if (dispatched && !idempotent) {
          return {
            status: 502,
            body: JSON.stringify({
              status: 1,
              stdout: "",
              stderr: `[rech] WebRTC connection dropped after dispatching non-idempotent command "${cmdName}"; not replayed (${msg})\n`,
              notReplayed: true,
            }),
          };
        }
        if (idempotent) {
          // Idempotent command: drop stale client and retry once on a fresh persistent connection.
          const key = `${roomOf(token)}\0${signal}`;
          this.rtcClients.get(key)?.client.close();
          this.rtcClients.delete(key);
          const entry = await this.getRtcClient(token, signal);
          const ct = req.headers?.["Content-Type"] || req.headers?.["content-type"];
          const res = await entry.client.request(req.method || "POST", path, req.body, ct, AbortSignal.timeout(timeoutMs));
          return {
            status: res.status,
            body: await res.text(),
            headers: { "content-type": res.headers.get("content-type") || "application/json" },
          };
        }
        throw err;
      }
    }

    const parsed = new URL(req.url);
    const agents = this.getAgents(parsed.origin);
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const agent = isHttps ? agents.httpsAgent : agents.httpAgent;

    const sendOnce = (): Promise<{ status: number; body: string; headers: Record<string, string>; dispatched: boolean }> =>
      new Promise((resolve, reject) => {
        let dispatched = false;
        const clientReq = mod.request(
          parsed,
          {
            method: req.method || "POST",
            agent,
            headers: {
              ...(req.headers || {}),
              ...(req.body !== undefined ? { "Content-Length": String(Buffer.byteLength(req.body)) } : {}),
            },
            timeout: timeoutMs,
          },
          (res: http.IncomingMessage) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const hdrs: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers)) {
                if (typeof v === "string") hdrs[k] = v;
              }
              resolve({
                status: res.statusCode || 502,
                body: Buffer.concat(chunks).toString("utf8"),
                headers: hdrs,
                dispatched,
              });
            });
            res.on("error", (e: Error) => reject(Object.assign(e, { dispatched })));
          },
        );
        clientReq.on("timeout", () => {
          clientReq.destroy(Object.assign(new Error("request timeout"), { dispatched }));
        });
        clientReq.on("error", (e: Error) => {
          reject(Object.assign(e, { dispatched }));
        });
        if (req.body !== undefined) clientReq.write(req.body);
        dispatched = true;
        clientReq.end();
      });

    try {
      const r = await sendOnce();
      return { status: r.status, body: r.body, headers: r.headers };
    } catch (err: any) {
      const dispatched = Boolean(err?.dispatched);
      const msg = messageOf(err);
      if (dispatched && !idempotent) {
        return {
          status: 502,
          body: JSON.stringify({
            status: 1,
            stdout: "",
            stderr: `[rech] connection lost after dispatching non-idempotent command "${cmdName}"; not replayed (${msg})\n`,
            notReplayed: true,
          }),
        };
      }
      if (idempotent) {
        const r = await sendOnce();
        return { status: r.status, body: r.body, headers: r.headers };
      }
      throw err;
    }
  }

  closeAll(): void {
    for (const entry of this.httpAgents.values()) {
      entry.httpAgent.destroy();
      entry.httpsAgent.destroy();
    }
    this.httpAgents.clear();
    for (const entry of this.rtcClients.values()) {
      entry.client.close();
    }
    this.rtcClients.clear();
  }
}

export function readClientDaemonInfo(infoPath = CLIENT_DAEMON_INFO): ClientDaemonInfo | null {
  try {
    return JSON.parse(readFileSync(infoPath, "utf8")) as ClientDaemonInfo;
  } catch {
    return null;
  }
}

function daemonFetchUrl(info: ClientDaemonInfo, pathname: string): { url: string; unix?: string } {
  if (info.socket) return { url: `http://localhost${pathname}`, unix: info.socket };
  return { url: `http://127.0.0.1:${info.port}${pathname}` };
}

/** The running client daemon, if it answers, with the version and protocol it reports (none
 *  from a client daemon older than that). */
export async function liveClientDaemon(infoPath = CLIENT_DAEMON_INFO): Promise<(ClientDaemonInfo & { peer: PeerVersion }) | null> {
  const info = readClientDaemonInfo(infoPath);
  if (!info?.key || !info.pid) return null;
  try {
    const target = daemonFetchUrl(info, "/__client_daemon");
    const res = await fetch(target.url, {
      ...(target.unix ? { unix: target.unix } : {}),
      signal: AbortSignal.timeout(800),
    } as any);
    if (!res.ok) return null;
    const body = (await res.json()) as { ok?: boolean; pid?: number };
    if (body?.ok && body.pid === info.pid) return { ...info, peer: peerVersionOf(body) };
  } catch {}
  return null;
}

/** Thrown when the running client daemon speaks another protocol: the caller sends directly
 *  instead, and that daemon exits once idle. */
export class ClientDaemonMismatch extends Error {
  constructor(readonly peer: PeerVersion) { super(`the client daemon speaks protocol ${peer.protocol}, this rech ${PROTOCOL}`); }
}

export async function runClientDaemon(opts: {
  dir?: string;
  sockPath?: string;
  infoPath?: string;
  port?: number;
  idleMs?: number;
  log?: (m: string) => void;
  onStop?: () => void;
  /** This rech's version and protocol, which its health answer and WebRTC hellos carry. */
  me?: PeerVersion;
} = {}): Promise<{ info: ClientDaemonInfo; stop: () => void }> {
  const dir = opts.dir ?? CLIENT_DAEMON_DIR;
  const sockPath = opts.sockPath ?? join(dir, "client-daemon.sock");
  const infoPath = opts.infoPath ?? join(dir, "client-daemon.json");
  const idleMs = opts.idleMs ?? CLIENT_DAEMON_IDLE_MS;
  const log = opts.log ?? (() => {});

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const useUnix = process.platform !== "win32" && opts.port === undefined;
  if (useUnix && existsSync(sockPath)) {
    try { unlinkSync(sockPath); } catch {}
  }

  const key = randomBytes(24).toString("base64url");
  const me = opts.me ?? {};
  const pool = new PersistentTransportPool(log, me);
  let lastUsed = Date.now();

  const handler = async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    if (u.pathname === "/__client_daemon") {
      return Response.json({ ok: true, pid: process.pid, ...me });
    }
    if (req.headers.get("authorization") !== `Bearer ${key}`) {
      return new Response("Unauthorized", { status: 401 });
    }
    lastUsed = Date.now();
    if (u.pathname === "/forward" && req.method === "POST") {
      try {
        const payload = (await req.json()) as ClientDaemonRunRequest;
        const r = await pool.forward(payload);
        return new Response(r.body, {
          status: r.status,
          headers: { "content-type": r.headers?.["content-type"] || "application/json" },
        });
      } catch (err) {
        return Response.json(
          {
            status: 1,
            stdout: "",
            stderr: `[rech] client-daemon: ${messageOf(err)}\n`,
          },
          { status: 502 },
        );
      }
    }
    return new Response("Not found", { status: 404 });
  };

  const server = useUnix
    ? Bun.serve({ unix: sockPath, idleTimeout: 0, fetch: handler })
    : Bun.serve({ hostname: "127.0.0.1", port: opts.port ?? 0, idleTimeout: 0, fetch: handler });

  if (useUnix) {
    try {
      const { chmodSync } = await import("fs");
      chmodSync(sockPath, 0o600);
    } catch {}
  }

  const info: ClientDaemonInfo = useUnix
    ? { pid: process.pid, key, socket: sockPath }
    : { pid: process.pid, key, port: server.port! };
  writeFileSync(infoPath, JSON.stringify(info), { mode: 0o600 });

  const idleTimer = setInterval(() => {
    if (Date.now() - lastUsed > idleMs) stop();
  }, 30_000);
  (idleTimer as unknown as { unref?: () => void }).unref?.();

  const stop = () => {
    clearInterval(idleTimer);
    pool.closeAll();
    server.stop(true);
    try {
      if (readClientDaemonInfo(infoPath)?.pid === process.pid) unlinkSync(infoPath);
    } catch {}
    if (useUnix) {
      try { unlinkSync(sockPath); } catch {}
    }
    opts.onStop?.();
  };

  return { info, stop };
}

/** The running client daemon, else a new one. One that speaks another protocol (another rech
 *  version's) is not used: ClientDaemonMismatch. One from before daemons said is used as always. */
export async function spawnClientDaemon(entry: string[], infoPath = CLIENT_DAEMON_INFO): Promise<ClientDaemonInfo> {
  const existing = await liveClientDaemon(infoPath);
  if (existing && existing.peer.protocol !== undefined && existing.peer.protocol !== PROTOCOL) throw new ClientDaemonMismatch(existing.peer);
  if (existing) return existing;
  mkdirSync(CLIENT_DAEMON_DIR, { recursive: true, mode: 0o700 });
  const logPath = join(CLIENT_DAEMON_DIR, "client-daemon.log");
  const proc = Bun.spawn([...entry, "client-daemon"], {
    env: ownOptions(),
    stdin: "ignore",
    stdout: Bun.file(logPath),
    stderr: Bun.file(logPath),
    windowsHide: true,
  });
  proc.unref();
  for (let i = 0; i < 60; i++) {
    const info = await liveClientDaemon(infoPath);
    if (info) return info;
    if (proc.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the local rechrome client daemon did not start");
}

export async function forwardViaClientDaemon(
  info: ClientDaemonInfo,
  payload: ClientDaemonRunRequest,
): Promise<Response> {
  const target = daemonFetchUrl(info, "/forward");
  return fetch(target.url, {
    ...(target.unix ? { unix: target.unix } : {}),
    method: "POST",
    headers: {
      Authorization: `Bearer ${info.key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout((payload.timeoutMs ?? 70_000) + 5_000),
  } as any);
}

/** Stable identity cache entry hash helper. */
export function identityCacheKey(cwd: string, profile?: string): string {
  return createHash("sha256").update(`${cwd}\0${profile ?? ""}`).digest("hex").slice(0, 16);
}
