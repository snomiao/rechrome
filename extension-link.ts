// A standing link from the extension in each Chrome profile to this daemon (the other end is daemonLink.ts in the
// fork's packages/extension). Over it, a session opens without starting Chrome (#186): `chrome <address>` brings
// Chrome to the front, with the connect page in it, whatever the user is doing.
//
//   session's relay ── POST /open ──▶ daemon ── WebSocket /link ──▶ extension ── WebSocket ──▶ session's relay
//
// - The extension hears of the daemon from the first session in its profile. That one comes through the connect page,
//   which checks the extension's token, and its relay passes on the link: this address and a key. From then on the
//   extension connects by itself, also after Chrome or the daemon was restarted. Without a link, or with an older
//   extension, a session opens the connect page as before.
// - A profile that isn't open has no link. The relay then has Chrome load it without a window (--no-startup-window),
//   which starts the extension, and asks again.
// - The key is made from the profile's token, so a new token ends the link, and nothing secret is stored here. Both
//   sides prove that they have it before the other listens. The signature covers the address: whoever sits at an old
//   address of this daemon can't pass on its answers from the new one.
// - A copied profile has the same key. With both of them running, nobody can tell over the link which one is meant, so
//   it isn't used: the connect page goes to the right one.
// - Loopback only, on a port of its own that serves these two paths. A web page can reach it as well, so /link wants
//   an extension's Origin (a page can't choose its own) and /open a ticket that only the session's process has.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";

/** Where a link leads, as the extension keeps it. */
export type Link = { id: string; url: string; key: string };
/** `version` is the code that runs. The `manifest` may be newer: then the extension needs a reload. */
export type LinkStatus = { version: string; manifest: string; since: number };
type State = { port?: number; daemon: string; seen: Record<string, number> };
type Peer = { nonce: string; id?: string; key?: string; theirs?: string; version?: string; manifest?: string; since?: number };
type Socket = import("bun").ServerWebSocket<Peer>;

const UNKNOWN_KEY = 4401;
const BROKE = "the link broke";
const TICKET_MS = 2 * 60_000;
/** Less than the relay waits for the answer (cdpRelay.ts), together with the longest time below. */
const ANSWER_MS = 15_000;
const RELOAD_MS = 30_000;
/**
 * How long to wait for a known link that is not up. The relay asks a `first` time, starts Chrome if there was no link,
 * and asks again (`started`): if only the extension's worker had stopped, an alarm brings it back within 8 s. Others ask
 * once: after a restart of this daemon, the extension is back within 4 s.
 */
const WAIT_MS = { first: 0, started: 10_000, once: 4_000 };
/** `closed`: there was a link before, but not now. The profile may not be open. */
type Opened = "opened" | "closed" | "failed";

const sameText = (a: string, b: unknown) => typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** `daemonLink.ts` signs the same text. */
export function signLink(link: Link, who: "daemon" | "extension", nonces: string[]): string {
  return createHmac("sha256", link.key).update(["rech-link", who, link.id, link.url, ...nonces].join("\n")).digest("hex");
}

/** The port to listen on: a number, undefined for the daemon's own choice, or false for no link at all (RECH_LINK_PORT). */
export function linkPort(value: string | undefined): number | undefined | false {
  const t = value?.trim().toLowerCase();
  if (!t) return undefined;
  if (["off", "no", "false"].includes(t)) return false;
  if (!/^\d{1,5}$/.test(t) || Number(t) > 65535) throw new Error(`RECH_LINK_PORT is a port number or "off" (got "${value}")`);
  return Number(t);
}

export class ExtensionLinks {
  private _state: State;
  private _server: import("bun").Server<Peer> | undefined;
  /** Those that are up, by link id. */
  private _sockets = new Map<string, Set<Socket>>();
  private _keys = new Map<string, string>();
  private _tickets = new Map<string, { id: string; until: number }>();
  private _answers = new Map<number, { ws: Socket; done: (problem?: string) => void }>();
  private _waiting = new Set<() => void>();
  private _reloads = new Map<string, Promise<unknown>>();
  private _nextId = 1;

  constructor(private _o: { file: string; tokens: () => Promise<string[]>; log: (line: string) => void; waitMs?: typeof WAIT_MS; reloadMs?: number }) {
    this._state = { daemon: randomBytes(8).toString("hex"), seen: {} };
    try {
      const { port, daemon, seen } = JSON.parse(readFileSync(_o.file, "utf8"));
      if (/^[0-9a-f]{16}$/.test(daemon)) this._state = { port: Number.isInteger(port) ? port : undefined, daemon, seen: seen ?? {} };
    } catch { /* the first start */ }
  }

  /** Listens, on the same port as last time if it can: the extensions only know that one. */
  start(port?: number): void {
    // Between the ports that programs are given (from 32768 on) and those that people pick for theirs.
    const choices = port !== undefined ? [port] : [...(this._state.port ? [this._state.port] : []), ...Array.from({ length: 10 }, () => randomInt(20_000, 32_000))];
    for (const [i, choice] of choices.entries()) {
      try { this._server = this._listen(choice); break; } catch (error) { if (i === choices.length - 1) throw error; }
    }
    if (this._state.port !== this._server!.port) { this._state.port = this._server!.port; this._save(); }
    this._o.log(`extension link: listening on 127.0.0.1:${this._server!.port}`);
  }

  stop(): void {
    this._server?.stop(true);
    this._server = undefined;
  }

  /** For a session's process (PLAYWRIGHT_MCP_EXTENSION_LINK): how it asks for a tab, and the link for the extension. */
  forSession(token: string | undefined): string | undefined {
    if (!this._server || !token) return undefined;
    const link = this._linkOf(token), now = Date.now();
    this._keys.set(link.id, link.key);
    for (const [ticket, { until }] of this._tickets) if (until < now) this._tickets.delete(ticket);
    const ticket = randomBytes(24).toString("base64url");
    this._tickets.set(ticket, { id: link.id, until: now + TICKET_MS });
    return JSON.stringify({ opener: `http://127.0.0.1:${this._server.port}/open`, ticket, link });
  }

  /** Whether the profile with this token had a link before. Then it can be loaded without a window. */
  known(token: string): boolean { return this._linkOf(token).id in this._state.seen; }

  /** The link of the profile with this token, when it is up. */
  status(token: string): LinkStatus | undefined {
    const peer = this._only(this._linkOf(token).id)?.data;
    return peer && { version: peer.version!, manifest: peer.manifest!, since: peer.since! };
  }

  /**
   * Has the extension of this profile do what its connect page would do at `connectUrl`. False when there is no link,
   * or when it didn't work: the caller then opens that page.
   */
  async open(token: string, connectUrl: string): Promise<boolean> {
    return !!this._server && await this._open(this._linkOf(token).id, connectUrl, "once") === "opened";
  }

  /**
   * Has the extension of this profile reload itself for `version`, which must be in its folder by now. That ends the
   * sessions in the profile; their tabs wait for them (RECH_TAB_GRACE). Returns what went wrong, or nothing once the
   * new one has its link. Sessions that open meanwhile wait for that.
   */
  async reload(token: string, version: string): Promise<string | undefined> {
    const { id } = this._linkOf(token);
    if (this._reloads.has(id)) return "it is reloading already";
    const reloading = this._reload(id, version);
    this._reloads.set(id, reloading);
    try { return await reloading; } finally { this._reloads.delete(id); }
  }

  private async _reload(id: string, version: string): Promise<string | undefined> {
    const ws = this._only(id);
    if (!ws) return "it has no link";
    const problem = await this._call(ws, "reload", { version });
    if (problem && problem !== BROKE) return problem;
    this._onClose(ws);
    ws.close();
    // On a busy computer, the old one may be here once more before Chrome ends it.
    const running = () => this._only(id)?.data.version;
    for (const end = Date.now() + (this._o.reloadMs ?? RELOAD_MS); running() !== version && Date.now() < end;) await Bun.sleep(100);
    const now = running();
    return now === version ? undefined : now ? `${now} is still running` : "it didn't come back";
  }

  private _only(id: string): Socket | undefined {
    const sockets = [...this._sockets.get(id) ?? []];
    return sockets.length === 1 ? sockets[0] : undefined;
  }

  private _linkOf(token: string): Link {
    const { daemon } = this._state;
    return {
      id: createHash("sha256").update(`rech-link-id\0${daemon}\0${token}`).digest("hex").slice(0, 32),
      url: `ws://127.0.0.1:${this._server?.port ?? 0}/link`,
      key: createHmac("sha256", token).update(`rech-link-key\0${daemon}`).digest("hex"),
    };
  }

  private _save(): void {
    try {
      mkdirSync(dirname(this._o.file), { recursive: true });
      const temp = `${this._o.file}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(temp, JSON.stringify(this._state, null, 2) + "\n", { mode: 0o600 });
      renameSync(temp, this._o.file);
    } catch (error) { this._o.log(`extension link: could not save ${this._o.file}: ${error instanceof Error ? error.message : error}`); }
  }

  private _listen(port: number) {
    const server = Bun.serve<Peer>({
      hostname: "127.0.0.1", port,
      fetch: async (req, server) => {
        const { pathname } = new URL(req.url);
        if (req.headers.get("host") !== `127.0.0.1:${server.port}`) return new Response(null, { status: 403 });
        if (pathname === "/link" && /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.get("origin") ?? "")
          && server.upgrade(req, { data: { nonce: randomBytes(16).toString("hex") } })) return undefined;
        if (pathname === "/open" && req.method === "POST") {
          const ticket = this._tickets.get(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
          if (!ticket || ticket.until < Date.now()) return new Response(null, { status: 403 });
          server.timeout(req, 60);
          const { url, started } = await req.json().catch(() => ({})) as { url?: unknown; started?: unknown };
          const result = typeof url === "string" ? await this._open(ticket.id, url, started === true ? "started" : "first") : "failed";
          return Response.json({ opened: result === "opened", closed: result === "closed" });
        }
        return new Response(null, { status: 404 });
      },
      websocket: {
        idleTimeout: 60, // the extension sends something every 20 s
        maxPayloadLength: 64 * 1024,
        open: ws => { setTimeout(() => { if (!ws.data.since) ws.close(1008, "too late"); }, 10_000).unref?.(); },
        message: (ws, data) => { void this._onMessage(ws, String(data)).catch(() => ws.close(1007, "not understood")); },
        close: ws => this._onClose(ws),
      },
    });
    return server;
  }

  private async _onMessage(ws: Socket, data: string): Promise<void> {
    const peer = ws.data, message = JSON.parse(data);
    if (peer.since) {
      if (typeof message.id === "number") this._answers.get(message.id)?.done(message.error);
      return;
    }
    const { id, nonce, version, manifest, signature } = message.params ?? {};
    if (message.method === "hello" && !peer.id && typeof id === "string" && typeof nonce === "string") {
      peer.id = id;
      const key = this._keys.get(id) ?? (await this._o.tokens()).map(token => this._linkOf(token)).find(link => link.id === id)?.key;
      if (!key) return void ws.close(UNKNOWN_KEY, "unknown key");
      Object.assign(peer, { key, theirs: nonce, version: String(version ?? "").slice(0, 20), manifest: String(manifest ?? version ?? "").slice(0, 20) });
      ws.send(JSON.stringify({ method: "hello", params: { nonce: peer.nonce, signature: signLink(this._peerLink(peer), "daemon", [nonce, peer.nonce]) } }));
      return;
    }
    if (message.method !== "ready" || !peer.key || !sameText(signLink(this._peerLink(peer), "extension", [peer.nonce, peer.theirs!]), signature))
      return void ws.close(1008, "not the extension");
    peer.since = Date.now();
    const all = this._sockets.get(peer.id!) ?? new Set();
    this._sockets.set(peer.id!, all.add(ws));
    this._state.seen = Object.fromEntries([[peer.id!, peer.since] as const, ...Object.entries(this._state.seen).filter(([other]) => other !== peer.id)].slice(0, 50));
    this._save();
    this._o.log(`extension link: ${peer.id!.slice(0, 8)} is up (extension ${peer.version})${all.size > 1 ? `, in ${all.size} Chromes: a copied profile? It isn't used while they all run` : ""}`);
    for (const check of this._waiting) check();
  }

  private _peerLink = (peer: Peer): Link => ({ id: peer.id!, url: `ws://127.0.0.1:${this._server!.port}/link`, key: peer.key! });

  private _onClose(ws: Socket): void {
    const { id } = ws.data, all = this._sockets.get(id ?? "");
    if (!id || !all?.delete(ws)) return;
    if (!all.size) this._sockets.delete(id);
    for (const answer of this._answers.values()) if (answer.ws === ws) answer.done(BROKE);
    this._o.log(`extension link: ${id.slice(0, 8)} is gone`);
  }

  private async _comesUp(id: string, waitMs: number): Promise<void> {
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this._waiting.delete(check); resolve(); };
      const check = () => { if (this._sockets.has(id)) done(); };
      const timer = setTimeout(done, waitMs);
      this._waiting.add(check);
    });
  }

  /** Returns what went wrong. */
  private async _call(ws: Socket, method: "open" | "reload", params: object): Promise<string | undefined> {
    const call = this._nextId++;
    return await new Promise<string | undefined>(resolve => {
      const timer = setTimeout(() => resolve("no answer"), ANSWER_MS);
      this._answers.set(call, { ws, done: problem => { clearTimeout(timer); resolve(problem); } });
      ws.send(JSON.stringify({ id: call, method, params }));
    }).finally(() => this._answers.delete(call));
  }

  private async _open(id: string, url: string, asked: keyof typeof WAIT_MS): Promise<Opened> {
    if (!URL.canParse(url)) return "failed";
    // The extension's token is for the connect page only.
    const address = new URL(url);
    address.searchParams.delete("token");
    await this._reloads.get(id);
    if (!this._sockets.has(id) && id in this._state.seen) {
      if (asked === "first") return "closed";
      await this._comesUp(id, (this._o.waitMs ?? WAIT_MS)[asked]);
      // Not even with Chrome started for it, so the next session needn't wait. It is known again once it is back.
      if (asked === "started" && !this._sockets.has(id) && delete this._state.seen[id]) this._save();
    }
    const ws = this._only(id);
    if (!ws) return "failed";
    const problem = await this._call(ws, "open", { url: address.href });
    if (problem) this._o.log(`extension link: ${id.slice(0, 8)} could not open a session (${String(problem).split("\n")[0]!.slice(0, 200)}); opening the connect page instead`);
    return problem ? "failed" : "opened";
  }
}
