// The browser side of a share's WebRTC transport, with no Node imports: the share page
// (public/share/app.js) reaches a host through it, the way `rech connect`'s bridge does
// (webrtc.ts WebrtcClient). Same room, same sealed channel, same HTTP-shaped frames, so the host
// applies the credential's share exactly as for the CLI.
//
// When a connection fails it says which step failed (the signal server, the host, ICE, the
// DataChannel, the key check) in words that a person, or an AI agent driving the page, can
// pass on to the host.
import { randomHex, transcriptHash } from "./e2e.ts";
import { SealedChannel, SignalSocket, signalSocketUrl } from "./rtc-channel.ts";
import { PROTOCOL } from "./peer-version.ts";
import { base58, parseToken } from "./token.ts";

async function hkdf(token: string, label: string, bytes: number): Promise<Uint8Array> {
  const parsed = parseToken(token);
  if (!parsed.ok) throw new Error(parsed.reason === "checksum" ? "This rech1_ link is damaged: it was copied incompletely or mistyped." : "not a complete rech1_ link");
  const key = await crypto.subtle.importKey("raw", parsed.secret as BufferSource, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(`rech/${label}`) }, key, bytes * 8));
}

/** secret.ts's roomOf and roomAuthOf, on WebCrypto. */
export async function deriveRoom(token: string): Promise<{ room: string; auth: string }> {
  const auth = Array.from(await hkdf(token, "auth", 32), b => b.toString(16).padStart(2, "0")).join("");
  return { room: base58(await hkdf(token, "room", 12), 17), auth };
}

// ---- steps and diagnostics ----------------------------------------------------------------------

export type Step = "webrtc" | "signal" | "host" | "ice" | "channel" | "e2e";
/** The steps in order, as the page numbers them. */
export const STEPS: { step: Step; name: string }[] = [
  { step: "webrtc", name: "WebRTC in this browser" },
  { step: "signal", name: "signal server" },
  { step: "host", name: "host" },
  { step: "ice", name: "ICE (a network path to the host)" },
  { step: "channel", name: "DataChannel" },
  { step: "e2e", name: "end-to-end key check" },
];

export class ConnectError extends Error {
  constructor(readonly step: Step, message: string, readonly code?: "offline" | "refused" | "no-proof") {
    super(message);
    this.name = "ConnectError";
  }
}

/** "Step 4 of 6 failed (ICE …): …" */
export function describeFailure(error: unknown): string {
  if (!(error instanceof ConnectError)) return error instanceof Error ? error.message : String(error);
  const i = STEPS.findIndex(s => s.step === error.step);
  return `Step ${i + 1} of ${STEPS.length} failed (${STEPS[i]!.name}): ${error.message}`;
}

type Counts = { host: number; srflx: number; prflx: number; relay: number };
const counts = (): Counts => ({ host: 0, srflx: 0, prflx: 0, relay: 0 });
export type Diagnostics = {
  signal: "closed" | "opening" | "open";
  hostSeen: boolean;
  offered: boolean;
  /** ICE servers the host offered: TURN relays, and whether any of them is reachable over TCP/TLS. */
  turnOffered: number;
  turnTcp: boolean;
  ice: string;
  connection: string;
  local: Counts;
  remote: Counts;
  channel: "none" | "connecting" | "open" | "closed";
};
export const newDiagnostics = (): Diagnostics => ({ signal: "closed", hostSeen: false, offered: false, turnOffered: 0, turnTcp: false, ice: "new", connection: "new", local: counts(), remote: counts(), channel: "none" });

const candidateType = (c: string) => / typ (host|srflx|prflx|relay)\b/.exec(c)?.[1] as keyof Counts | undefined;
const fmt = (c: Counts) => `${c.host} host, ${c.srflx} server-reflexive, ${c.relay} relay`;

/** What an ICE failure means, from what each side gathered. */
export function iceAdvice(d: Diagnostics): string {
  const seen = `This browser gathered ${fmt(d.local)} candidates; the host sent ${fmt(d.remote)}.`;
  if (!d.turnOffered)
    return `No network path between this browser and the host's computer. ${seen} The host offers no TURN relay, so both sides must reach each other directly, and this network doesn't allow that (it may block UDP). Tell the host: "set up TURN for rechrome (CF_TURN_KEY_ID and CF_TURN_API_TOKEN, or a WebRTC listener with --turn-env) so a relay over TCP/TLS port 443 works", or try from another network.`;
  if (!d.local.relay)
    return `No network path between this browser and the host's computer. ${seen} The host offers ${d.turnOffered} TURN relay server${d.turnOffered === 1 ? "" : "s"}${d.turnTcp ? "" : " (none over TCP/TLS)"}, but this browser couldn't reach ${d.turnOffered === 1 ? "it" : "any of them"}, so it blocks ${d.turnTcp ? "them" : "UDP"} too. Tell the host${d.turnTcp ? "" : ": \"add a TURN server reachable over TLS on port 443\""}, or try from another network.`;
  return `No network path between this browser and the host's computer, not even through the TURN relay. ${seen} Try again; if it keeps failing, tell the host which step failed.`;
}

// ---- the client ---------------------------------------------------------------------------------

export type Reply = { status: number; ct: string; bytes: Uint8Array };
export const replyText = (r: Reply) => new TextDecoder().decode(r.bytes);
export function replyJson(r: Reply): any {
  try { return JSON.parse(replyText(r)); } catch { return { error: replyText(r).trim() || `The host answered ${r.status}.` }; }
}

export type Progress = "signal" | "host" | "ice" | "channel" | "e2e" | "connected";
export const PROGRESS_TEXT: Record<Progress, string> = {
  signal: "Contacting the signal server…",
  host: "The host is online; setting up a connection…",
  ice: "Finding a network path to the host (ICE)…",
  channel: "Opening the encrypted data channel…",
  e2e: "Checking the host's key…",
  connected: "Connected",
};

export type ClientOptions = {
  RTCPeerConnection?: any;
  timeoutMs?: number;
  onProgress?: (p: Progress) => void;
};

const CONNECT_TIMEOUT_MS = 25_000;
type Pending = { status: number; ct: string; chunks: Uint8Array[]; resolve: (r: Reply) => void; reject: (e: Error) => void };

/** One connection to the room of a share credential (an invite or a device). */
export class ShareClient {
  readonly diag = newDiagnostics();
  /** The connection dropped (not by close()). */
  onDrop: (reason: string) => void = () => {};
  private channel?: SealedChannel;
  private pc?: any;
  private connecting?: Promise<void>;
  private pending = new Map<string, Pending>();
  private closed = false;

  constructor(readonly token: string, readonly signal: string, private opts: ClientOptions = {}) {}

  get connected(): boolean { return !!this.channel?.open && this.channel.confirmed; }

  /** Connect if not connected; rejects with a ConnectError naming the failed step. */
  connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    this.closed = false;
    return this.connecting ??= this.open().finally(() => { this.connecting = undefined; });
  }

  private async open(): Promise<void> {
    const progress = (p: Progress) => { try { this.opts.onProgress?.(p); } catch {} };
    // Checked when the host's offer arrives: without WebRTC the signal server still tells
    // whether the host is online, which is worth saying.
    const RTC = this.opts.RTCPeerConnection ?? (globalThis as any).RTCPeerConnection;
    let derived: { room: string; auth: string };
    try { derived = await deriveRoom(this.token); }
    catch (error) { throw new ConnectError("signal", error instanceof Error ? error.message : String(error), "refused"); }
    const d = Object.assign(this.diag, newDiagnostics());
    const token = this.token;
    let sock: SignalSocket | undefined;
    const done = new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (e: ConnectError) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } };
      const ok = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      const offline = () => fail(new ConnectError("host", "Nobody is answering this link: the host's computer is off or asleep, its rechrome daemon isn't running, or the share was revoked or expired. Ask the host to check.", "offline"));
      const timedOut = () => {
        if (d.signal !== "open") return fail(new ConnectError("signal", `No answer from the signal server ${new URL(this.signal).host} in time. This browser or its network may block WebSockets.`));
        if (!d.hostSeen) return fail(new ConnectError("signal", "The signal server never said whether the host is online."));
        if (!d.offered) return fail(new ConnectError("host", "The host is online but never started a connection. Its rechrome daemon may be busy, or older than this page; ask the host to update it (bun add -g rechrome) and restart it."));
        if (!["connected", "completed"].includes(d.ice)) return fail(new ConnectError("ice", iceAdvice(d)));
        if (d.channel !== "open") return fail(new ConnectError("channel", "A network path was found, but the data channel never opened (the encrypted DTLS/SCTP setup stalled). Try again; a firewall that inspects traffic can cause this."));
        return fail(new ConnectError("e2e", "The host never confirmed its key.", "no-proof"));
      };
      const timer = setTimeout(timedOut, this.opts.timeoutMs ?? CONNECT_TIMEOUT_MS);
      const noProof = () => fail(new ConnectError("e2e", "The host couldn't prove it holds this link's secret, so nothing it sent is used. Someone may be in the middle; ask the host for a fresh link.", "no-proof"));

      d.signal = "opening";
      progress("signal");
      // A page has no release version of its own (the site serves it): its protocol, and that it is a page.
      sock = new SignalSocket(signalSocketUrl(this.signal, derived.room), { role: "client", auth: derived.auth, protocol: PROTOCOL, page: "share" }, m => {
        opening = false;
        if (m.type === "welcome") {
          if (m.hostPresent === false) return offline();
          d.hostSeen = true;
          progress("host");
        } else if (m.type === "host-leave") { if (!this.connected) offline(); }
        else if (m.type === "offer" && typeof m.sdp === "string" && !this.pc) {
          d.offered = true;
          if (typeof RTC !== "function")
            return fail(new ConnectError("webrtc", "The host is online, but this browser has WebRTC turned off or doesn't support it (no RTCPeerConnection), so it can't reach the host. Use a browser with WebRTC, or connect from a terminal with the command on this page."));
          const ice = Array.isArray(m.ice) ? m.ice : [];
          for (const s of ice) for (const url of [s?.urls].flat()) if (typeof url === "string" && /^turns?:/i.test(url)) {
            d.turnOffered++;
            if (/^turns:/i.test(url) || /transport=tcp/i.test(url)) d.turnTcp = true;
          }
          for (const line of m.sdp.split(/\r?\n/)) { const t = line.startsWith("a=candidate:") ? candidateType(line) : undefined; if (t) d.remote[t]++; }
          let pc: any;
          try { pc = new RTC({ iceServers: ice }); }
          catch (error) { return fail(new ConnectError("webrtc", `This browser refused to start a WebRTC connection: ${error instanceof Error ? error.message : error}`)); }
          this.pc = pc;
          progress("ice");
          pc.onicecandidate = (e: any) => {
            const c = e.candidate?.candidate;
            if (!c) return;
            const t = candidateType(c);
            if (t) d.local[t]++;
            sock!.send({ type: "candidate", candidate: { candidate: c, sdpMid: e.candidate.sdpMid } });
          };
          pc.oniceconnectionstatechange = () => {
            d.ice = pc.iceConnectionState;
            if (d.ice === "failed" && !this.connected) fail(new ConnectError("ice", iceAdvice(d)));
          };
          pc.onconnectionstatechange = () => {
            d.connection = pc.connectionState;
            if (pc.connectionState === "connected" && d.channel === "none") { d.channel = "connecting"; progress("channel"); }
            if (["failed", "closed"].includes(pc.connectionState)) {
              if (!this.connected) fail(["connected", "completed"].includes(d.ice)
                ? new ConnectError("channel", "A network path was found, but the encrypted connection (DTLS) failed. Try again.")
                : new ConnectError("ice", iceAdvice(d)));
              else this.drop("The WebRTC connection to the host failed.");
            }
          };
          const th = (async () => {
            await pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
            await pc.setLocalDescription(await pc.createAnswer());
            sock!.send({ type: "answer", sdp: pc.localDescription.sdp });
            return transcriptHash(m.sdp, pc.localDescription.sdp);
          })();
          th.catch(() => noProof());
          pc.ondatachannel = (e: any) => {
            const channel = new SealedChannel(e.channel, "client", { protocol: PROTOCOL });
            this.channel = channel;
            channel.onFrame = f => this.onFrame(f);
            channel.onClose = () => {
              d.channel = "closed";
              if (!channel.confirmed) return noProof();
              if (this.channel === channel) this.drop("The host closed the connection.");
            };
            const ready = async () => {
              d.channel = "open";
              progress("e2e");
              try {
                await channel.setKeys(token, await th);
                if (await channel.confirm()) ok(); else noProof();
              } catch { noProof(); }
            };
            if (e.channel.readyState === "open") void ready(); else e.channel.onopen = ready;
          };
        } else if (m.type === "candidate" && m.candidate && this.pc) {
          const t = typeof m.candidate.candidate === "string" ? candidateType(m.candidate.candidate) : undefined;
          if (t) d.remote[t]++;
          this.pc.addIceCandidate(m.candidate).catch(() => {});
        }
      }, (code, reason) => {
        d.signal = "closed";
        if (code === 4404) offline();
        else if (code === 1008) fail(new ConnectError("signal", "The signal server refused this link (it doesn't match the room's host). Ask the host for a fresh link.", "refused"));
        else if (opening) cantOpen(reason || `closed (${code})`);
        else if (!this.connected) fail(new ConnectError("signal", `The signal server closed the connection (${reason || code}).`));
      });
      let opening = true;
      const cantOpen = (why: string) => fail(new ConnectError("signal", `Couldn't open a WebSocket to the signal server ${new URL(this.signal).host} (${why}). This browser or its network may block WebSockets.`));
      sock.open().then(() => { d.signal = "open"; opening = false; }, (error: unknown) => {
        d.signal = "closed";
        cantOpen(error instanceof Error ? error.message : String(error));
      });
    });
    try { await done; }
    catch (error) { sock?.close(); this.drop(); throw error; }
    sock?.close(); // peer to peer from here on
    progress("connected");
  }

  private onFrame(f: any): void {
    const p = this.pending.get(f?.id);
    if (!p) return;
    if (f.t === "res") { p.status = f.status; p.ct = f.ct ?? ""; }
    else if (f.t === "data" && typeof f.b64 === "string") p.chunks.push(Uint8Array.from(atob(f.b64), c => c.charCodeAt(0)));
    else if (f.t === "end") {
      this.pending.delete(f.id);
      if (f.error && !p.status) return p.reject(new Error(f.error));
      const bytes = new Uint8Array(p.chunks.reduce((n, c) => n + c.length, 0));
      let o = 0;
      for (const c of p.chunks) { bytes.set(c, o); o += c.length; }
      p.resolve({ status: p.status, ct: p.ct, bytes });
    }
  }

  /** An HTTP-shaped request to the host (/ping, /redeem, /run, /files/…); connects first if needed. */
  async request(method: string, path: string, body?: unknown): Promise<Reply> {
    await this.connect();
    const channel = this.channel!;
    const id = randomHex(8);
    return new Promise<Reply>((resolve, reject) => {
      this.pending.set(id, { status: 0, ct: "", chunks: [], resolve, reject });
      void channel.sendFrame({ t: "req", id, method, path, ...(body !== undefined ? { ct: "application/json", body: JSON.stringify(body) } : {}) });
    });
  }

  /** request() and parse the JSON answer ({error} when it isn't JSON). */
  async call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
    const r = await this.request(method, path, body);
    return { status: r.status, data: replyJson(r) };
  }

  private drop(reason?: string): void {
    const channel = this.channel, pc = this.pc;
    this.channel = undefined; this.pc = undefined;
    channel?.close();
    try { pc?.close(); } catch {}
    for (const p of this.pending.values()) p.reject(new Error(reason ?? "The connection closed."));
    this.pending.clear();
    if (reason && !this.closed) this.onDrop(reason);
  }

  close(): void { this.closed = true; this.drop(); }
}
