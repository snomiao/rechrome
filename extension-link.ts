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
// - A profile without a window may have pinned tabs to bring back, which only Chrome's own start does. So the extension
//   opens a first window only when it is told that it may (chromeProfile.ts in the fork looks into Chrome's files).
// - After a crash, a window that Chrome opens itself offers to restore the user's tabs, so a relay starts Chrome for one
//   first. Sessions come back all at once then, and each such start opens another window: only one of them may do it.
// - The key is made from the profile's token, so a new token ends the link, and nothing secret is stored here. Both
//   sides prove that they have it before the other listens, and the daemon signs each request: on macOS, another program
//   can sit at the same port while the daemon is away, and stay in between when it is back.
// - The key doesn't say where the extension runs: a copied profile has the same one, and a session may come with the
//   token of another profile. So the extension also proves that it runs in the folder of the session's profile, by
//   writing a number there that it was just told. If not, the connect page opens, as it does without a link.
// - After a reload of the extension, each session comes back over the link: its relay asks with `Link <id>`. By then its
//   ticket is too old, so it seals the request with the link's key. Then Chrome is not started, and no page is opened.
// - Loopback only, on a port of its own that serves these two paths. A web page can reach it as well, so /link wants
//   an extension's Origin (a page can't choose its own) and /open a ticket or a sealed request that only the session's
//   process can have.
import { createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";

/** Where a link leads, as the extension keeps it. */
export type Link = { id: string; url: string; key: string };
/** `version` is the code that runs. The `manifest` may be newer: then the extension needs a reload. */
export type LinkStatus = { version: string; manifest: string; since: number };
type State = { port?: number; daemon: string; seen: Record<string, number> };
/** `folders` are those of the profiles it proved to run in. */
type Peer = { nonce: string; extension: string; folders: Set<string>; id?: string; key?: string; theirs?: string; version?: string; manifest?: string; since?: number };
type Socket = import("bun").ServerWebSocket<Peer>;

const UNKNOWN_KEY = 4401;
const BROKE = "the link broke";
const TICKET_MS = 2 * 60_000;
/** Whatever is still going on, the relay opens the connect page after 20 s in all (cdpRelay.ts). */
const ANSWER_MS = 15_000;
const PROOF_MS = 5_000;
const RELOAD_MS = 30_000;
/** How old a sealed request may be. */
const SEALED_MS = 60_000;
/** How long a window that Chrome was started for may take. By then, the relays that wait for it have given up. */
const START_MS = 20_000;
/**
 * How long to wait for a known link that is not up. The relay asks a `first` time, starts Chrome if there was no link,
 * and asks again (`started`): if only the extension's worker had stopped, an alarm brings it back within 8 s. Others ask
 * once: after a restart of this daemon, the extension is back within 4 s. A session that comes back after a reload of the
 * extension (`again`) goes on asking for 40 s, each time for 15 s at most.
 */
const WAIT_MS = { first: 0, started: 10_000, once: 4_000, again: 10_000 };
/**
 * `closed`: there was a link before, but not now. The profile may not be open. `windowless`: it is, but has no window.
 * `noTabs`: the session that wants to come back has none left there. `busy`: the extension is there and hasn't got to it yet.
 */
type Opened = "opened" | "closed" | "windowless" | "noTabs" | "busy" | "failed";
/** `folder` is the session's profile. Without one, Chrome would pick it: then only the token tells. `signal`: nobody waits any more. */
type Asked = { folder?: string; firstWindow?: boolean; how: keyof typeof WAIT_MS; signal?: AbortSignal };
type Answer = { error?: string; result?: { windowless?: boolean; noTabs?: boolean } };

const sameText = (a: string, b: unknown) => typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** `daemonLink.ts` signs the same text. `what` is a side's proof that it has the key, or a request of the daemon's. */
export function signLink(link: Link, what: "daemon" | "extension" | "request", parts: string[]): string {
  return createHmac("sha256", link.key).update(["rech-link", what, link.id, link.url, ...parts].join("\n")).digest("hex");
}

/** What a session's process has sealed (`sealFor` in the fork's extensionLink.ts), unless it is from another time. */
export function openSealed({ id, key }: Pick<Link, "id" | "key">, sealed: string): { [name: string]: unknown } | undefined {
  try {
    const data = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", createHmac("sha256", key).update("rech-link-open").digest(), data.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(data.subarray(12, 28));
    const request = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
    return Math.abs(Date.now() - request.at) < SEALED_MS ? request : undefined;
  } catch { return undefined; }
}

/** Whether the extension's storage in this profile holds `text`. Chrome adds what is new to a log, as it is. */
function isStoredIn(folder: string, extension: string, text: string): boolean {
  const dir = join(folder, "Local Extension Settings", extension);
  return readdirSync(dir).some(name => name.endsWith(".log") && readFileSync(join(dir, name)).includes(text));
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
  private _answers = new Map<number, { ws: Socket; done: (answer: Answer) => void }>();
  private _waiting = new Set<() => void>();
  private _reloads = new Map<string, Promise<unknown>>();
  /** Sealed requests that were here already, and since when. Whoever got hold of one can't send it again. */
  private _sealed = new Map<string, number>();
  /** When a session was last told to start Chrome for a window of the user's, by the profile's folder. */
  private _starts = new Map<string, number>();
  private _nextId = 1;
  private _running = 0;

  constructor(private _o: { file: string; tokens: () => Promise<string[]>; log: (line: string) => void; waitMs?: typeof WAIT_MS; reloadMs?: number; proofMs?: number }) {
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

  /** Where a session's process asks for a tab. It changes with the port, and a process keeps the one that it began with. */
  get opener(): string | undefined { return this._server && `http://127.0.0.1:${this._server.port}/open`; }

  /** For a session's process (PLAYWRIGHT_MCP_EXTENSION_LINK): how it asks for a tab, and the link for the extension. */
  forSession(token: string | undefined): string | undefined {
    if (!this._server || !token) return undefined;
    const link = this._linkOf(token), now = Date.now();
    this._keys.set(link.id, link.key);
    for (const [ticket, { until }] of this._tickets) if (until < now) this._tickets.delete(ticket);
    const ticket = randomBytes(24).toString("base64url");
    this._tickets.set(ticket, { id: link.id, until: now + TICKET_MS });
    return JSON.stringify({ opener: this.opener, ticket, link });
  }

  /** By what a session's process names the link of the profile with this token (`comesBack`). */
  idOf(token: string): string { return this._linkOf(token).id; }

  /** Whether the profile with this token had a link before. Then it can be loaded without a window. */
  known(token: string): boolean { return this._linkOf(token).id in this._state.seen; }

  /** The link of the profile with this token, when it is up. */
  status(token: string): LinkStatus | undefined {
    const peer = this._only(this._linkOf(token).id)?.data;
    return peer && { version: peer.version!, manifest: peer.manifest!, since: peer.since! };
  }

  /** A session is just opening, or an extension reloading: a restart of the daemon would break it off. */
  get busy(): boolean { return this._running > 0; }

  /**
   * Has the extension of the profile in `folder` do what its connect page would do at `connectUrl`. False when there is
   * no link, or when it didn't work: the caller then opens that page.
   */
  async open(token: string, connectUrl: string, folder?: string): Promise<boolean> {
    return !!this._server && await this._open(this._linkOf(token).id, connectUrl, { folder, how: "once" }) === "opened";
  }

  /**
   * Has the extension of this profile reload itself for `version`, which must be in its folder by now. That ends every
   * connection in the profile. `sessions` are those that open again after it, by their `extensionSessionId`: their tabs
   * wait for them (RECH_TAB_GRACE). The extension refuses while anybody else is connected, such as a second daemon or
   * plain Playwright, or waits for the user to let it in, and after `until`. Returns what went wrong, or nothing once the
   * new one has its link. Sessions that open meanwhile wait for that.
   */
  async reload(token: string, version: string, sessions: string[] = [], until?: number): Promise<string | undefined> {
    const { id } = this._linkOf(token);
    if (this._reloads.has(id)) return "it is reloading already";
    // What it asks of the extension could come after the reload. The extension says so when one has got there.
    if (this._running > this._reloads.size) return "A session is just starting";
    const reloading = this._reload(id, version, sessions, until);
    this._reloads.set(id, reloading);
    this._running++;
    try { return await reloading; } finally { this._reloads.delete(id); this._running--; }
  }

  private async _reload(id: string, version: string, sessions: string[], until: number | undefined): Promise<string | undefined> {
    const ws = this._only(id);
    if (!ws) return "it has no link";
    const { error } = await this._call(ws, "reload", { version, sessions, until });
    if (error && error !== BROKE) return error;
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

  private async _in(id: string, folder: string | undefined, how: Asked["how"]): Promise<Socket | "busy" | undefined> {
    if (!folder) return this._only(id);
    const sockets = [...this._sockets.get(id) ?? []];
    const proven = await Promise.all(sockets.map(ws => this._runsIn(ws, folder)));
    // A session that comes back only gets what it had, and no other extension has that.
    if (how === "again" && sockets.length === 1 && proven[0] === undefined) return sockets[0];
    // One of them may be its extension, or the connection of the worker before, whose end isn't known yet.
    if (how === "again" && !proven.includes(true) && proven.includes(undefined)) return "busy";
    if (sockets.length && !proven.includes(true)) this._o.log(`extension link: ${id.slice(0, 8)} didn't show that it runs in the session's profile${how === "again" ? "" : "; opening the connect page instead"}`);
    return sockets[proven.indexOf(true)];
  }

  /** Undefined when this daemon can't look into the folder. */
  private async _runsIn(ws: Socket, folder: string): Promise<boolean | undefined> {
    const { extension, folders } = ws.data;
    let problem: { code?: string; message: string } | undefined;
    // Chrome's log has a mark every 32 kB, which may fall into the first number.
    for (let tries = 0; tries < 2 && !folders.has(folder); tries++) {
      const proof = randomBytes(16).toString("hex");
      // Too busy to say. That doesn't make it another profile's.
      if ((await this._call(ws, "prove", { proof }, this._o.proofMs ?? PROOF_MS)).error) return undefined;
      try { if (isStoredIn(folder, extension, proof)) folders.add(folder); } catch (error) { problem = error as Error; }
    }
    // If it is just not there, this isn't the extension's profile. On macOS, a daemon may need Full Disk Access to look.
    if (!problem || problem.code === "ENOENT" || folders.has(folder)) return folders.has(folder);
    this._o.log(`extension link: can't look into the session's profile (${problem.message})`);
    return undefined;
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
      hostname: "127.0.0.1", port, maxRequestBodySize: 64 * 1024,
      fetch: async (req, server) => {
        const { pathname } = new URL(req.url);
        if (req.headers.get("host") !== `127.0.0.1:${server.port}`) return new Response(null, { status: 403 });
        const extension = /^chrome-extension:\/\/([a-p]{32})$/.exec(req.headers.get("origin") ?? "")?.[1];
        if (pathname === "/link" && extension
          && server.upgrade(req, { data: { nonce: randomBytes(16).toString("hex"), extension, folders: new Set() } })) return undefined;
        const link = /^Link ([0-9a-f]{32})$/.exec(req.headers.get("authorization") ?? "")?.[1];
        if (pathname === "/open" && req.method === "POST" && link) {
          server.timeout(req, 60);
          const asked = await this._unseal(link, await req.text());
          if (typeof asked?.url !== "string") return new Response(null, { status: 403 });
          const result = await this._open(link, asked.url, { folder: typeof asked.folder === "string" ? asked.folder : undefined, how: "again", signal: req.signal });
          return Response.json({ opened: result === "opened", noTabs: result === "noTabs", ...(result === "busy" ? { busy: true } : {}) });
        }
        if (pathname === "/open" && req.method === "POST") {
          const ticket = this._tickets.get(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
          if (!ticket || ticket.until < Date.now()) return new Response(null, { status: 403 });
          server.timeout(req, 60);
          const asked = await req.json().catch(() => ({})) as { [name: string]: unknown };
          const folder = typeof asked.folder === "string" ? asked.folder : undefined;
          const result = typeof asked.url !== "string" ? "failed" : await this._open(ticket.id, asked.url, {
            folder, firstWindow: asked.firstWindow === true, how: asked.started === true ? "started" : "first",
          });
          return Response.json({
            opened: result === "opened", closed: result === "closed", windowless: result === "windowless",
            ...(asked.usersWindow === true && folder ? { start: result !== "opened" && this._mayStart(folder) } : {}),
          });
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
      const asked = this._answers.get(message.id);
      if (asked?.ws === ws) asked.done({ error: message.error, result: message.result });
      return;
    }
    const { id, nonce, version, manifest, signature } = message.params ?? {};
    if (message.method === "hello" && !peer.id && typeof id === "string" && typeof nonce === "string") {
      peer.id = id;
      const key = await this._keyOf(id);
      if (!key) {
        // The extension forgets the link at that, so no session needs to wait for it.
        if (id in this._state.seen && delete this._state.seen[id]) this._save();
        return void ws.close(UNKNOWN_KEY, "unknown key");
      }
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
    this._o.log(`extension link: ${peer.id!.slice(0, 8)} is up (extension ${peer.version})${all.size > 1 ? `, in ${all.size} Chromes: a copied profile?` : ""}`);
    for (const check of this._waiting) check();
  }

  private async _keyOf(id: string): Promise<string | undefined> {
    return this._keys.get(id) ?? (await this._o.tokens()).map(token => this._linkOf(token)).find(link => link.id === id)?.key;
  }

  private async _unseal(id: string, sealed: string) {
    const key = await this._keyOf(id), request = key && openSealed({ id, key }, sealed), now = Date.now();
    if (!request) return undefined;
    for (const [other, at] of this._sealed) if (now - at > 2 * SEALED_MS) this._sealed.delete(other);
    // The same bytes can be written in more than one way.
    const same = Buffer.from(sealed, "base64url").toString("base64url");
    if (this._sealed.has(same)) return undefined;
    this._sealed.set(same, now);
    return request;
  }

  private _peerLink = (peer: Peer): Link => ({ id: peer.id!, url: `ws://127.0.0.1:${this._server!.port}/link`, key: peer.key! });

  private _onClose(ws: Socket): void {
    const { id } = ws.data, all = this._sockets.get(id ?? "");
    if (!id || !all?.delete(ws)) return;
    if (!all.size) this._sockets.delete(id);
    for (const answer of this._answers.values()) if (answer.ws === ws) answer.done({ error: BROKE });
    this._o.log(`extension link: ${id.slice(0, 8)} is gone`);
  }

  /** Whether the session that asks is the one to start Chrome for a window of the user's. */
  private _mayStart(folder: string): boolean {
    if (Date.now() - (this._starts.get(folder) ?? 0) < START_MS) return false;
    this._starts.set(folder, Date.now());
    return true;
  }

  private async _comesUp(id: string, waitMs: number): Promise<void> {
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this._waiting.delete(check); resolve(); };
      const check = () => { if (this._sockets.has(id)) done(); };
      const timer = setTimeout(done, waitMs);
      this._waiting.add(check);
    });
  }

  private async _call(ws: Socket, method: "open" | "prove" | "reload", params: object, ms = ANSWER_MS): Promise<Answer> {
    const id = this._nextId++, request = JSON.stringify({ id, method, params });
    return await new Promise<Answer>(resolve => {
      const timer = setTimeout(() => resolve({ error: "no answer" }), ms);
      this._answers.set(id, { ws, done: answer => { clearTimeout(timer); resolve(answer); } });
      ws.send(JSON.stringify({ request, signature: signLink(this._peerLink(ws.data), "request", [ws.data.theirs!, ws.data.nonce, request]) }));
    }).finally(() => this._answers.delete(id));
  }

  private async _open(id: string, url: string, asked: Asked): Promise<Opened> {
    this._running++;
    try { return await this._openNow(id, url, asked); } finally { this._running--; }
  }

  private async _openNow(id: string, url: string, { folder, firstWindow = false, how, signal }: Asked): Promise<Opened> {
    if (!URL.canParse(url)) return "failed";
    // The extension's token is for the connect page only.
    const address = new URL(url);
    address.searchParams.delete("token");
    await this._reloads.get(id);
    if (!this._sockets.has(id) && id in this._state.seen) {
      if (how === "first") return "closed";
      await this._comesUp(id, (this._o.waitMs ?? WAIT_MS)[how]);
      // Not even with Chrome started for it, so the next session needn't wait. It is known again once it is back.
      if (how === "started" && !this._sockets.has(id) && delete this._state.seen[id]) this._save();
    }
    const isAgain = how === "again", ws = await this._in(id, folder, how);
    // It has asked once more since, and must not come back twice.
    if (!ws || ws === "busy" || signal?.aborted) return ws === "busy" ? "busy" : "failed";
    const { error, result } = await this._call(ws, "open", { url: address.href, firstWindow, ...(isAgain ? { again: true } : {}) });
    if (error) this._o.log(`extension link: ${id.slice(0, 8)} could not ${isAgain ? "take a session back" : "open a session"} (${String(error).split("\n")[0]!.slice(0, 200)})${isAgain ? "" : "; opening the connect page instead"}`);
    // On a busy computer it takes a while to get all sessions back after the worker was away. They then wait longer for it.
    if (error) return isAgain && error !== BROKE ? "busy" : "failed";
    if (result?.windowless) return "windowless";
    if (result?.noTabs) return "noTabs";
    if (folder) this._starts.delete(folder);
    return "opened";
  }
}
