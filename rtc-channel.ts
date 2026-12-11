// What both ends of a WebRTC connection share, with no Node imports: the invite page
// (public/invite.js) runs this too. See webrtc.ts for the overall design.
import { CONFIRM_TIMEOUT_MS, FLAG_CONFIRM, MAX_CHUNK, deriveDirKeys, newRecvState, newSendState, open, pack, randomHex, seal, unpack, type RecvState, type SendState } from "./e2e.ts";
import { peerVersionOf, type PeerVersion } from "./peer-version.ts";

export const SIGNAL_PROTO = "rech-signal-1";
const PING = '{"type":"ping"}';
// Fragment complete application messages inside the authenticated, ordered channel. Only one
// decomposed message may be in flight per direction. Uploads use many bounded messages per file.
const FRAGMENT = 2, LAST_FRAGMENT = 4;
const MAX_MESSAGE = 16 * 1024 * 1024;
const KEEPALIVE_MS = 25_000;

export function signalSocketUrl(signal: string, room: string): string {
  const u = new URL(signal);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/${room}`;
  u.search = ""; u.hash = "";
  return u.toString();
}

// ---- sealed channel (shared by both ends) -------------------------------------------------
export type Role = "host" | "client";

/** A DataChannel with the e2e seal/open and confirmation handshake on top. */
export class SealedChannel {
  private send = newSendState() as SendState;
  private recv = newRecvState() as RecvState;
  private sendChain = Promise.resolve();
  private recvChain = Promise.resolve();
  private keys?: { mine: CryptoKey; theirs: CryptoKey; th: Uint8Array };
  // Frames can arrive the moment the channel opens, before this side has derived its keys
  // (an async HKDF): hold them until then rather than dropping the connection.
  private keysSet!: () => void;
  private keysReady = new Promise<void>(r => (this.keysSet = r));
  confirmed = false;
  private confirmWaiters: Array<(ok: boolean) => void> = [];
  onFrame: (frame: any) => void = () => {};
  onClose: () => void = () => {};
  private closed = false;
  private fragments: Uint8Array[] = [];
  private fragmentSize = 0;
  private peerFragments = false;
  /** The peer's version and protocol, from its confirm frame (empty for a peer that sends none). */
  peer: PeerVersion = {};

  /** `me`: this side's version and protocol, sent in its confirm frame. */
  constructor(private dc: any, private role: Role, private me: PeerVersion = {}) {
    dc.binaryType = "arraybuffer";
    dc.onmessage = (e: { data: ArrayBuffer | Uint8Array | string }) => {
      this.recvChain = this.recvChain.then(() => this.receive(e.data)).catch(() => this.close());
    };
    dc.onclose = () => this.close();
  }

  async setKeys(token: string, th: Uint8Array): Promise<void> {
    const { h2c, c2h } = await deriveDirKeys(token, th);
    this.keys = this.role === "host" ? { mine: h2c, theirs: c2h, th } : { mine: c2h, theirs: h2c, th };
    this.keysSet();
  }

  /** Send our confirm frame (counter 0) and wait for the peer's; false on timeout or failure. */
  confirm(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    const done = new Promise<boolean>(resolve => {
      this.confirmWaiters.push(resolve);
      setTimeout(() => resolve(false), CONFIRM_TIMEOUT_MS);
    });
    void this.sendFrame({ t: "confirm", nonce: randomHex(16), proto: "rech-e2e-1", fragments: true, ...this.me }, FLAG_CONFIRM);
    return done;
  }

  sendFrame(obj: unknown, flags = 0): Promise<void> {
    this.sendChain = this.sendChain.then(async () => {
      if (this.closed || !this.keys || this.dc.readyState !== "open") return;
      const data = pack(obj);
      const split = !flags && this.peerFragments && data.length > MAX_CHUNK && data.length <= MAX_MESSAGE;
      const step = split ? MAX_CHUNK : data.length;
      for (let offset = 0; offset < data.length; offset += step) {
        const partFlags = split ? FRAGMENT | (offset + step >= data.length ? LAST_FRAGMENT : 0) : flags;
        const frame = await seal(this.keys.mine, this.send, partFlags, this.keys.th, data.subarray(offset, offset + step));
        while (this.dc.bufferedAmount > 4 * 1024 * 1024 && this.dc.readyState === "open") await new Promise(r => setTimeout(r, 10));
        if (this.dc.readyState !== "open") return;
        this.dc.send(new Uint8Array(frame));
      }
    }).catch(() => this.close());
    return this.sendChain;
  }

  private async receive(data: ArrayBuffer | Uint8Array | string): Promise<void> {
    if (this.closed) return;
    if (typeof data === "string") return this.close(); // plaintext is never accepted
    if (!this.keys) await Promise.race([this.keysReady, new Promise(r => setTimeout(r, CONFIRM_TIMEOUT_MS))]);
    if (!this.keys) return this.close();
    let { plaintext, flags } = await open(this.keys.theirs, data, this.keys.th, this.recv);
    if (flags & FRAGMENT) {
      if (!this.confirmed || !this.peerFragments || !plaintext.length || plaintext.length > MAX_CHUNK ||
        (!(flags & LAST_FRAGMENT) && plaintext.length !== MAX_CHUNK) ||
        (this.fragmentSize += plaintext.length) > MAX_MESSAGE) return this.close();
      this.fragments.push(plaintext);
      if (!(flags & LAST_FRAGMENT)) return;
      plaintext = new Uint8Array(this.fragmentSize);
      let pos = 0;
      for (const part of this.fragments) { plaintext.set(part, pos); pos += part.length; }
      this.fragments = []; this.fragmentSize = 0;
    } else if (this.fragmentSize) return this.close();
    const frame = unpack(plaintext);
    if (!this.confirmed) {
      // The first frame must be the peer's confirm: decrypting it proves the same secret and the
      // same DTLS transcript (no relay in the middle); the transcript makes it unreplayable.
      if (frame?.t !== "confirm") return this.close();
      this.peerFragments = frame.fragments === true;
      this.peer = peerVersionOf(frame);
      this.confirmed = true;
      for (const w of this.confirmWaiters.splice(0)) w(true);
      return;
    }
    if (frame?.t === "confirm") return;
    this.onFrame(frame);
  }

  get open(): boolean { return !this.closed && this.dc.readyState === "open"; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fragments = []; this.fragmentSize = 0;
    for (const w of this.confirmWaiters.splice(0)) w(false);
    try { this.dc.close(); } catch {}
    this.onClose();
  }
}

// Wire frames inside the sealed channel:
//   both, first   : {t:"confirm", nonce, proto, fragments, version?, protocol?} (peer-version.ts)
//   client → host : {t:"req", id, method, path, ct?, body?} | {t:"abort", id}
//   host → client : {t:"res", id, status, ct} | {t:"data", id, b64} | {t:"end", id, error?}

// ---- signal socket ---------------------------------------------------------------------
export class SignalSocket {
  ws?: WebSocket;
  private timer?: ReturnType<typeof setInterval>;
  /** `hello` may carry this side's version and protocol (peer-version.ts), and `page` for the
   *  share and settings pages; a relay ignores what it doesn't know. */
  constructor(private url: string, private hello: { role: Role; auth: string; version?: string; protocol?: number; page?: string }, private onMessage: (m: any) => void, private onClose: (code: number, reason: string) => void) {}
  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, [SIGNAL_PROTO]);
      this.ws = ws;
      let opened = false;
      ws.onopen = () => {
        opened = true;
        ws.send(JSON.stringify({ type: "hello", ...this.hello }));
        this.timer = setInterval(() => { try { ws.send(PING); } catch {} }, KEEPALIVE_MS);
        resolve();
      };
      ws.onmessage = e => { try { const m = JSON.parse(String(e.data)); if (m?.type !== "pong") this.onMessage(m); } catch {} };
      ws.onclose = e => { clearInterval(this.timer); if (!opened) reject(new Error(`signal server ${new URL(this.url).host}: ${e.reason || `closed (${e.code})`}`)); this.onClose(e.code, e.reason); };
      ws.onerror = () => {};
    });
  }
  send(obj: unknown): void { try { this.ws?.send(JSON.stringify(obj)); } catch {} }
  close(): void { clearInterval(this.timer); try { this.ws?.close(); } catch {} }
}
