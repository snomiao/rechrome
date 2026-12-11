// The client side of admin access (admin.ts), with no Node imports: the hosted settings page
// (ui/, built into public/admin/) runs it in a browser, and the tests run it under bun.
//
// An admin link:  https://rechrome.pages.dev/admin/#?base=<base>&token=<rech1_admin_…>
//   base = http(s)://host:port[/prefix]/api/   the daemon's admin HTTP socket
//        | webrtc                              a WebRTC room on rechrome.pages.dev's signal server
//        | webrtc:<signal url>                 … or on another one
// The token in a link is a single-use invite: the page trades it for its own key at once
// (POST <base>redeem) and keeps only that. Every value sent anywhere is derived one-way from
// the token (bearer, room, room auth); the token itself never leaves the page.
import { base58, parseToken } from "./token.ts";
import { SealedChannel, SignalSocket, signalSocketUrl } from "./rtc-channel.ts";
import { randomHex, transcriptHash } from "./e2e.ts";
import { PROTOCOL } from "./peer-version.ts";

export const ADMIN_PAGE = "https://rechrome.pages.dev/admin/";
export const DEFAULT_ADMIN_SIGNAL = "https://rechrome.pages.dev/";
const CONNECT_TIMEOUT_MS = 25_000;

export type AdminBase = { kind: "http"; url: string } | { kind: "webrtc"; signal: string };

const safeUrl = (text: string) => { try { return new URL(text); } catch { return null; } };

/** A base as written in a link (or typed) → where to reach the daemon; null if it isn't one. */
export function parseAdminBase(text: string): AdminBase | null {
  const t = text.trim();
  if (/^webrtc$/i.test(t)) return { kind: "webrtc", signal: DEFAULT_ADMIN_SIGNAL };
  // "+" reads as a space once a link's query is decoded: accept webrtc:, webrtc+ and "webrtc ".
  const rtc = /^webrtc[:+ ](.+)$/i.exec(t);
  const url = safeUrl(rtc ? rtc[1]!.trim() : t);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  url.search = ""; url.hash = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  if (rtc) return { kind: "webrtc", signal: url.toString() };
  if (!url.pathname.endsWith("/api/")) url.pathname += "api/";
  return { kind: "http", url: url.toString() };
}

export function formatAdminBase(base: AdminBase): string {
  if (base.kind === "http") return base.url;
  return base.signal === DEFAULT_ADMIN_SIGNAL ? "webrtc" : `webrtc:${base.signal}`;
}

/** A short name for a base, for lists: host:port, or "WebRTC via <signal host>". */
export function describeAdminBase(text: string): string {
  const base = parseAdminBase(text);
  if (!base) return text;
  if (base.kind === "webrtc") return `WebRTC via ${new URL(base.signal).host}`;
  const u = new URL(base.url);
  return `${u.host}${u.pathname === "/api/" ? "" : u.pathname.replace(/api\/$/, "")}`;
}

// Keep ":" and "/" readable in printed links; everything else that could end the value is escaped.
const readable = (s: string) => encodeURIComponent(s).replace(/%3A/gi, ":").replace(/%2F/gi, "/");

export function adminLink(base: string, token?: string, page = ADMIN_PAGE): string {
  return `${page}#?base=${readable(base)}${token ? `&token=${token}` : ""}`;
}

/** base and token from an admin link, or from the page's own location.hash. */
export function parseAdminLink(text: string): { base?: string; token?: string } | null {
  const t = text.trim();
  const hash = t.startsWith("#") ? t : safeUrl(t)?.hash ?? "";
  if (!hash) return null;
  const params = new URLSearchParams(hash.replace(/^#\??/, ""));
  const base = params.get("base")?.trim() || undefined, token = params.get("token")?.trim() || undefined;
  return base || token ? { base, token } : null;
}

// ---- derivations (WebCrypto; equal to secret.ts's) -------------------------------------------

async function derive(token: string, label: string, bytes: number): Promise<Uint8Array> {
  const parsed = parseToken(token);
  if (!parsed.ok) throw new Error(parsed.reason === "checksum" ? "This key is damaged (copied incompletely or mistyped)." : "Not a rech1_ key.");
  const key = await crypto.subtle.importKey("raw", parsed.secret as BufferSource, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(`rech/${label}`) }, key, bytes * 8));
}
const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");

export const bearerFor = async (token: string) => `rb_${base58(await derive(token, "bearer", 24), 33)}`;
export const roomFor = async (token: string) => ({ room: base58(await derive(token, "room", 12), 17), auth: hex(await derive(token, "auth", 32)) });

// ---- connections ------------------------------------------------------------------------------

export type AdminReply = { status: number; data: any };
export interface AdminConnection {
  readonly kind: "http" | "webrtc";
  /** `path` is relative to the base's /api/, e.g. "state" or "shares/abc/revoke". */
  request(method: string, path: string, body?: unknown): Promise<AdminReply>;
  close(): void;
}
export type AdminOptions = { RTCPeerConnection?: any; fetch?: typeof fetch; timeoutMs?: number };

const PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.)/;

/** Chrome's Local Network Access: a public https page may fetch a plain-http address on the local
 *  network only when it says so (and the person allows it). Loopback needs no hint. */
export function addressSpaceOf(url: string): "local" | undefined {
  const u = safeUrl(url);
  if (!u || u.protocol !== "http:") return undefined;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return PRIVATE_V4.test(host) || host.endsWith(".local") || /^f[cd][0-9a-f]{2}:/i.test(host) ? "local" : undefined;
}

class HttpAdmin implements AdminConnection {
  readonly kind = "http" as const;
  private bearer: Promise<string>;
  constructor(private url: string, token: string, private fetchImpl: typeof fetch) { this.bearer = bearerFor(token); }
  async request(method: string, path: string, body?: unknown): Promise<AdminReply> {
    const space = addressSpaceOf(this.url);
    const res = await this.fetchImpl(this.url + path, {
      method,
      headers: { authorization: `Bearer ${await this.bearer}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
      ...(space ? { targetAddressSpace: space } : {}),
    } as RequestInit);
    const data = await res.json().catch(() => ({ error: `${res.status} ${res.statusText}`.trim() }));
    return { status: res.status, data };
  }
  close(): void {}
}

type Pending = { status: number; chunks: Uint8Array[]; resolve: (r: AdminReply) => void; reject: (e: Error) => void };

/** The same API over an end-to-end-sealed WebRTC DataChannel (see webrtc.ts for the host side). */
export class RtcAdmin implements AdminConnection {
  readonly kind = "webrtc" as const;
  private channel?: SealedChannel;
  private pc?: any;
  private connecting?: Promise<void>;
  private pending = new Map<string, Pending>();
  constructor(private token: string, private signal: string, private opts: AdminOptions = {}) {}

  get connected(): boolean { return !!this.channel?.open && this.channel.confirmed; }

  private ensure(): Promise<void> {
    if (this.connected) return Promise.resolve();
    return this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
  }

  private async connect(): Promise<void> {
    const RTC = this.opts.RTCPeerConnection ?? (globalThis as any).RTCPeerConnection;
    if (!RTC) throw new Error("This browser has no WebRTC.");
    const { room, auth } = await roomFor(this.token);
    const token = this.token;
    let sock: SignalSocket | undefined;
    const done = new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (message: string) => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(message)); } };
      const ok = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => fail("Timed out connecting over WebRTC: no direct path to the machine (a strict NAT needs TURN on the host)."), this.opts.timeoutMs ?? CONNECT_TIMEOUT_MS);
      const offline = "Nobody is answering: the machine's rech daemon may be down or out of date, or this key was revoked.";
      // The settings page has no release version of its own (the site serves it): its protocol, and that it is a page.
      sock = new SignalSocket(signalSocketUrl(this.signal, room), { role: "client", auth, protocol: PROTOCOL, page: "admin" }, async m => {
        try {
          if (m.type === "welcome" && m.hostPresent === false) fail(offline);
          else if (m.type === "host-leave" && !this.connected) fail("The machine left before the connection finished.");
          else if (m.type === "offer" && typeof m.sdp === "string" && !this.pc) {
            const pc = new RTC({ iceServers: Array.isArray(m.ice) ? m.ice : [] });
            this.pc = pc;
            pc.onicecandidate = (e: any) => { if (e.candidate?.candidate) sock!.send({ type: "candidate", candidate: { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid } }); };
            pc.onconnectionstatechange = () => { if (["failed", "closed"].includes(pc.connectionState)) { fail("The WebRTC connection failed."); this.drop(); } };
            const th = (async () => {
              await pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
              await pc.setLocalDescription(await pc.createAnswer());
              sock!.send({ type: "answer", sdp: pc.localDescription.sdp });
              return transcriptHash(m.sdp, pc.localDescription.sdp);
            })();
            th.catch(e => fail(String(e instanceof Error ? e.message : e)));
            pc.ondatachannel = (e: any) => {
              const channel = new SealedChannel(e.channel, "client", { protocol: PROTOCOL });
              this.channel = channel;
              channel.onFrame = f => this.onFrame(f);
              channel.onClose = () => this.drop();
              const ready = async () => {
                try {
                  await channel.setKeys(token, await th);
                  if (await channel.confirm()) ok();
                  else fail("The machine couldn't prove it holds this key (key confirmation failed).");
                } catch (error) { fail(String(error instanceof Error ? error.message : error)); }
              };
              if (e.channel.readyState === "open") void ready(); else e.channel.onopen = ready;
            };
          } else if (m.type === "candidate" && m.candidate && this.pc) {
            await this.pc.addIceCandidate(m.candidate).catch(() => {});
          }
        } catch (error) { fail(String(error instanceof Error ? error.message : error)); }
      }, (code, reason) => {
        if (code === 4404) fail(offline);
        else if (code === 1008) fail(`The signal server refused this key (${reason || "forbidden"}).`);
        else if (!this.connected) fail(`The signal server closed the connection (${reason || code}).`);
      });
      sock.open().catch(e => fail(e instanceof Error ? e.message : String(e)));
    });
    try { await done; }
    catch (error) { sock?.close(); this.drop(); throw error; }
    sock?.close(); // peer to peer from here on
  }

  private onFrame(f: any): void {
    const p = this.pending.get(f?.id);
    if (!p) return;
    if (f.t === "res") p.status = f.status;
    else if (f.t === "data" && typeof f.b64 === "string") p.chunks.push(Uint8Array.from(atob(f.b64), c => c.charCodeAt(0)));
    else if (f.t === "end") {
      this.pending.delete(f.id);
      if (f.error && !p.status) return p.reject(new Error(f.error));
      const bytes = new Uint8Array(p.chunks.reduce((n, c) => n + c.length, 0));
      let o = 0;
      for (const c of p.chunks) { bytes.set(c, o); o += c.length; }
      const text = new TextDecoder().decode(bytes);
      let data: any;
      try { data = JSON.parse(text); } catch { data = { error: text.trim() || `HTTP ${p.status}` }; }
      p.resolve({ status: p.status, data });
    }
  }

  async request(method: string, path: string, body?: unknown): Promise<AdminReply> {
    await this.ensure();
    const channel = this.channel!;
    const id = randomHex(8);
    return new Promise<AdminReply>((resolve, reject) => {
      this.pending.set(id, { status: 0, chunks: [], resolve, reject });
      void channel.sendFrame({
        t: "req", id, method, path: `/api/${path}`,
        ...(body !== undefined ? { ct: "application/json", body: JSON.stringify(body) } : {}),
      });
    });
  }

  private drop(): void {
    const channel = this.channel, pc = this.pc;
    this.channel = undefined; this.pc = undefined;
    channel?.close();
    try { pc?.close(); } catch {}
    for (const p of this.pending.values()) p.reject(new Error("The connection closed."));
    this.pending.clear();
  }

  close(): void { this.drop(); }
}

export function openAdmin(base: AdminBase, token: string, opts: AdminOptions = {}): AdminConnection {
  return base.kind === "http" ? new HttpAdmin(base.url, token, opts.fetch ?? fetch.bind(globalThis)) : new RtcAdmin(token, base.signal, opts);
}

/** `version`, `protocol`: the machine's rechrome, from daemons that say (peer-version.ts). */
export type Redeemed = { token: string; id: string; label: string; host?: string; machine?: string | null; version?: string; protocol?: number };

/** Trade a link's single-use invite for this browser's own admin key. */
export async function redeemAdmin(base: AdminBase, invite: string, name: string, opts: AdminOptions = {}): Promise<Redeemed> {
  const conn = openAdmin(base, invite, opts);
  try {
    const reply = await conn.request("POST", "redeem", { name });
    if (reply.status !== 200 || typeof reply.data?.token !== "string") throw new Error(reply.data?.error ?? `The machine answered ${reply.status}.`);
    return reply.data as Redeemed;
  } finally { conn.close(); }
}
