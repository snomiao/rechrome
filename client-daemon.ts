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
  /** How long a connection may take, over http and over WebRTC. */
  dialMs?: number;
  /** An answer that is larger is given up (TOO_LARGE). */
  maxBytes?: number;
};

/** A name whose addresses all refused (`localhost`) gives an error without a message: its code says it. */
const messageOf = (err: unknown): string => err instanceof Error ? err.message || (err as NodeJS.ErrnoException).code || err.name : String(err);

/** Longer than a lost packet or two takes. After that, nothing answers at that address. */
const DIAL_TIMEOUT_MS = 10_000;

export const TOO_LARGE = "the answer is too large";

async function readText(res: Response, maxBytes = Infinity): Promise<string> {
  if (!res.body || maxBytes === Infinity) return res.text();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size += chunk.length) > maxBytes) throw new Error(TOO_LARGE); // leaving the loop cancels the rest
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type Answer = { status: number; body: string; headers?: Record<string, string> };

/** `sent`: the other side may have the command. Only when no connection stood is it certain that it has not. */
export class NoAnswer extends Error {
  constructor(cause: unknown, readonly sent: boolean) { super(messageOf(cause)); }
}

/** What the caller gets for a command that may have run. Nobody sends it again by themselves. */
export const mayHaveRun = (args: string[] | undefined, why: string) => ({
  status: 1, stdout: "", stderr: `[rech] "${commandNameForError(args)}" was sent, but no answer came (${why}). It may have run, so it was not sent again\n`, files: [], notReplayed: true,
});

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
  constructor(private log: (m: string) => void = () => {}, private me: PeerVersion = {}, private dialMs = DIAL_TIMEOUT_MS) {}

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

  /** A connected client for the other end of `token`, for an answer that is not text. */
  async rtc(token: string, signal: string, dialMs: number): Promise<WebrtcClient> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no connection within ${dialMs / 1000} s`)), dialMs); });
    try { return (await Promise.race([this.getRtcClient(token, signal), late])).client; }
    finally { clearTimeout(timer); }
  }

  /** The next request makes a new connection. Commands that are under way keep theirs. */
  forget(req: Pick<ClientDaemonRunRequest, "url" | "webrtc">): void {
    if (!req.webrtc) { this.httpAgents.delete(new URL(req.url).origin); return; }
    const key = `${roomOf(req.webrtc.token)}\0${req.webrtc.signal}`;
    const client = this.rtcClients.get(key)?.client;
    this.rtcClients.delete(key);
    const close = () => { if (client?.waits) setTimeout(close, 1_000); else client?.close(); };
    close();
  }

  /** Sends a command and gives the answer, or a 502 that says whether it can have run (`notSent`, `notReplayed`). */
  async forward(req: ClientDaemonRunRequest): Promise<Answer> {
    try { return await this.exchange(req); }
    catch (err) {
      const failed = err as NoAnswer;
      if (failed.sent) return { status: 502, body: JSON.stringify(mayHaveRun(req.args, failed.message)) };
      // The cause stays in the text: an older client looks for ECONNREFUSED in it (wasRefused).
      const where = req.webrtc ? "WebRTC" : `cannot connect to ${new URL(req.url).host}`;
      return { status: 502, body: JSON.stringify({ status: 1, stdout: "", stderr: `[rech] ${where}: ${failed.message}. Nothing was sent\n`, files: [], notSent: true }) };
    }
  }

  /** The other side's own answer, or a NoAnswer. */
  async exchange(req: ClientDaemonRunRequest): Promise<Answer> {
    const until = Date.now() + (req.timeoutMs ?? 70_000);
    const sendOnce = () => req.webrtc ? this.sendOverRtc(req, req.webrtc, until) : this.sendOverHttp(req, until);
    let failed: NoAnswer;
    try { return await sendOnce(); }
    catch (err) { failed = err as NoAnswer; }
    if (isIdempotentCommand(req.args) && Date.now() < until && failed.message !== TOO_LARGE) {
      // It only reads: once more, on a fresh connection.
      if (req.webrtc) {
        const key = `${roomOf(req.webrtc.token)}\0${req.webrtc.signal}`;
        this.rtcClients.get(key)?.client.close();
        this.rtcClients.delete(key);
      }
      try { return await sendOnce(); }
      catch (err) { failed = new NoAnswer(err, failed.sent || (err as NoAnswer).sent); }
    }
    throw failed;
  }

  private async sendOverRtc(req: ClientDaemonRunRequest, { token, signal, path }: { token: string; signal: string; path: string }, until: number): Promise<Answer> {
    let sent = false;
    try {
      const client = req.dialMs ? await this.rtc(token, signal, req.dialMs) : (await this.getRtcClient(token, signal)).client;
      if (!client.connected) throw new Error("the connection closed at once");
      const left = until - Date.now();
      if (left <= 0) throw new Error("connecting took too long");
      sent = true;
      const ct = req.headers?.["Content-Type"] || req.headers?.["content-type"];
      const res = await client.request(req.method || "POST", path, req.body, ct, AbortSignal.timeout(left));
      return {
        status: res.status,
        body: await readText(res, req.maxBytes),
        headers: { "content-type": res.headers.get("content-type") || "application/json" },
      };
    } catch (err) {
      throw new NoAnswer(err, sent);
    }
  }

  private sendOverHttp(req: ClientDaemonRunRequest, until: number): Promise<Answer> {
    const url = new URL(req.url);
    const agents = this.getAgents(url.origin);
    const isHttps = url.protocol === "https:";
    return new Promise((resolve, reject) => {
      let isConnected = false;
      let dialTimer: ReturnType<typeof setTimeout> | undefined;
      const stopTimers = () => { clearTimeout(dialTimer); clearTimeout(answerTimer); };
      const fail = (err: unknown) => { stopTimers(); reject(new NoAnswer(err, isConnected)); };
      const giveUp = (why: string) => { fail(new Error(why)); clientReq.destroy(); };
      const clientReq = (isHttps ? https : http).request(
        url,
        {
          method: req.method || "POST",
          agent: isHttps ? agents.httpsAgent : agents.httpAgent,
          headers: {
            ...(req.headers || {}),
            ...(req.body !== undefined ? { "Content-Length": String(Buffer.byteLength(req.body)) } : {}),
          },
        },
        (res: http.IncomingMessage) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            if ((size += c.length) > (req.maxBytes ?? Infinity)) { giveUp(TOO_LARGE); chunks.length = 0; return; }
            chunks.push(c);
          });
          res.on("end", () => {
            stopTimers();
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === "string") headers[k] = v;
            }
            resolve({ status: res.statusCode || 502, body: Buffer.concat(chunks).toString("utf8"), headers });
          });
          res.on("error", fail);
        },
      );
      const answerTimer = setTimeout(() => giveUp("it took too long"), Math.max(0, until - Date.now()));
      // The request's own `timeout` can't be relied on while it connects. A request that waits for a free connection has
      // no socket yet, and no connection to wait for.
      clientReq.on("socket", socket => {
        // One that was open already. Or it has failed at once, for example without a route: then it is destroyed.
        if (!socket.connecting) { isConnected = !socket.destroyed; return; }
        const dialMs = req.dialMs ?? this.dialMs;
        dialTimer = setTimeout(() => giveUp(`no connection within ${dialMs / 1000} s`), dialMs);
        // Over TLS, the command goes out only once the certificate was accepted.
        socket.once(isHttps ? "secureConnect" : "connect", () => { isConnected = true; clearTimeout(dialTimer); });
      });
      clientReq.on("error", fail);
      clientReq.end(req.body);
    });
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
      keepalive: false, // the command needs a connection of its own, which shows whether the helper is still there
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
  /** How often it looks whether it is idle; for tests. */
  idleCheckMs?: number;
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
  let lastUsed = Date.now(), answering = 0;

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
      answering++;
      try {
        const payload = (await req.json()) as ClientDaemonRunRequest;
        const r = await pool.forward(payload);
        return new Response(r.body, {
          status: r.status,
          headers: { "content-type": r.headers?.["content-type"] || "application/json" },
        });
      } catch (err) {
        return Response.json({ status: 1, stdout: "", stderr: `[rech] client-daemon: ${messageOf(err)}\n`, notReplayed: true }, { status: 502 });
      } finally {
        answering--;
        lastUsed = Date.now();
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
    // A `record` can take longer than that.
    if (!answering && Date.now() - lastUsed > idleMs) stop();
  }, opts.idleCheckMs ?? 30_000);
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
    keepalive: false,
    signal: AbortSignal.timeout((payload.timeoutMs ?? 70_000) + 5_000),
  } as any);
}

// ENOENT: no socket file. Not EPROTO: bun says "The TLS handshake failed" also when TLS breaks after the request.
const NEVER_SENT = new Set(["ECONNREFUSED", "ConnectionRefused", "FailedToOpenSocket", "ENOTFOUND", "EAI_AGAIN", "ENOENT",
  "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL", "EAFNOSUPPORT"]);

/** After a failed fetch(): nobody can have got the request. Whatever isn't known to be such a failure counts as sent. */
export function neverSent(err: unknown): boolean {
  const code = String((err as { code?: string | number } | undefined)?.code ?? "");
  return NEVER_SENT.has(code) || /CERT|LEAF_SIGNATURE/.test(code); // over TLS, the request waits for the certificate
}

/**
 * Sends a command through the client daemon, which is started when there is none. Undefined: it never got the command
 * (it doesn't start, is gone, or speaks another protocol), and the caller may send it. Once it has the command, it may
 * have sent it on: then there is always an answer, if only that nobody knows.
 */
export async function sendViaClientDaemon(entry: string[], payload: ClientDaemonRunRequest, infoPath = CLIENT_DAEMON_INFO): Promise<Response | undefined> {
  let info: ClientDaemonInfo;
  try { info = await spawnClientDaemon(entry, infoPath); } catch { return undefined; }
  try {
    const res = await forwardViaClientDaemon(info, payload);
    // To its end: it can still break off.
    const text = await res.text();
    return new Response(text || null, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
  } catch (err) {
    if (neverSent(err)) return undefined;
    return Response.json(mayHaveRun(payload.args, `rech's own helper: ${messageOf(err)}`), { status: 502 });
  }
}

/** Stable identity cache entry hash helper. */
export function identityCacheKey(cwd: string, profile?: string): string {
  return createHash("sha256").update(`${cwd}\0${profile ?? ""}`).digest("hex").slice(0, 16);
}
