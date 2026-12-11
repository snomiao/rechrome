import { afterEach, expect, test } from "bun:test";
import { ConnectError, ShareClient, describeFailure, iceAdvice, newDiagnostics } from "./share-client.ts";
import { newToken, roomAuthOf, roomOf } from "./secret.ts";
import { PROTOCOL } from "./peer-version.ts";

// The browser side's connection, against a fake signal server and peer: each way it can fail
// names its step, in words an agent driving the page can repeat to the host.
const RealWebSocket = globalThis.WebSocket;
afterEach(() => { globalThis.WebSocket = RealWebSocket; });

type Say = { say: (m: unknown) => void; close: (code: number, reason?: string) => void };
function fakeSignal(script: (hello: any, ws: Say) => void, opts: { failOpen?: boolean } = {}) {
  const sent: any[] = [], urls: string[] = [];
  class WS {
    onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: (e: { code: number; reason: string }) => void; onerror?: () => void;
    constructor(url: string) {
      urls.push(url);
      queueMicrotask(() => opts.failOpen ? this.onclose?.({ code: 1006, reason: "" }) : this.onopen?.());
    }
    send(raw: string) {
      const m = JSON.parse(raw); sent.push(m);
      if (m.type === "hello") script(m, { say: x => this.onmessage?.({ data: JSON.stringify(x) }), close: (code, reason = "") => this.onclose?.({ code, reason }) });
    }
    close() {}
  }
  globalThis.WebSocket = WS as any;
  return { sent, urls };
}
const SDP = (ufrag: string, extra = "") => `v=0\r\na=setup:actpass\r\na=ice-ufrag:${ufrag}\r\na=fingerprint:sha-256 AA:BB\r\n${extra}`;
/** A peer that gathers `local` candidates, then reports `ice` (e.g. "failed"). */
function fakePeer(local: string[], ice: string, seen: { config?: any } = {}) {
  return class {
    onicecandidate?: (e: any) => void; oniceconnectionstatechange?: () => void; onconnectionstatechange?: () => void;
    ondatachannel?: unknown; iceConnectionState = "new"; connectionState = "new";
    localDescription?: { sdp: string };
    constructor(config: any) { seen.config = config; }
    async setRemoteDescription() {}
    async createAnswer() { return { type: "answer", sdp: SDP("b") }; }
    async setLocalDescription(d: { sdp: string }) {
      this.localDescription = d;
      setTimeout(() => {
        for (const c of local) this.onicecandidate?.({ candidate: { candidate: c, sdpMid: "0" } });
        this.iceConnectionState = ice; this.oniceconnectionstatechange?.();
      }, 5);
    }
    async addIceCandidate() {}
    close() {}
  };
}
const offer = (ice: unknown[] = [], extra = "") => fakeSignal((_h, ws) => {
  ws.say({ type: "welcome", peer: "p", hostPresent: true });
  ws.say({ type: "offer", sdp: SDP("a", extra), ice });
});
const fail = async (client: ShareClient) => { try { await client.connect(); } catch (e) { return e as ConnectError; } throw new Error("connected"); };

test("the signal server only ever sees the room and its auth, never the secret", async () => {
  const token = newToken("device");
  const sig = fakeSignal((_h, ws) => ws.close(4404));
  const e = await fail(new ShareClient(token, "https://s.example/"));
  expect(sig.urls).toEqual([`wss://s.example/${roomOf(token)}`]);
  // Beside them, only the page's protocol and that it is a page (peer-version.ts).
  expect(sig.sent).toEqual([{ type: "hello", role: "client", auth: roomAuthOf(token), protocol: PROTOCOL, page: "share" }]);
  expect(JSON.stringify(sig.sent)).not.toContain(token);
  expect(e.step).toBe("host");
  expect(e.code).toBe("offline");
});

test("a WebSocket that can't open is the signal server's step", async () => {
  fakeSignal(() => {}, { failOpen: true });
  const e = await fail(new ShareClient(newToken(), "https://s.example/"));
  expect(e.step).toBe("signal");
  expect(describeFailure(e)).toMatch(/^Step 2 of 6 failed \(signal server\): Couldn't open a WebSocket to the signal server s\.example/);
  expect(e.message).toContain("may block WebSockets");
});

test("a refusal (1008) says the link doesn't match", async () => {
  fakeSignal((_h, ws) => ws.close(1008, "forbidden"));
  const e = await fail(new ShareClient(newToken(), "https://s.example/"));
  expect(e.step).toBe("signal");
  expect(e.code).toBe("refused");
});

test("a host that never offers is the host's step", async () => {
  fakeSignal((_h, ws) => ws.say({ type: "welcome", peer: "p", hostPresent: true }));
  const progress: string[] = [];
  const client = new ShareClient(newToken(), "https://s.example/", { timeoutMs: 40, onProgress: p => progress.push(p) });
  const e = await fail(client);
  expect(e.step).toBe("host");
  expect(e.message).toContain("never started a connection");
  expect(progress).toEqual(["signal", "host"]);
});

test("no WebRTC in the browser is said once the host is known to be online", async () => {
  offer();
  const e = await fail(new ShareClient(newToken(), "https://s.example/", { RTCPeerConnection: null }));
  expect(e.step).toBe("webrtc");
  expect(describeFailure(e)).toStartWith("Step 1 of 6 failed (WebRTC in this browser): The host is online, but this browser has WebRTC turned off");
});

test("ICE failing without TURN: what each side found, and what to ask the host for", async () => {
  offer([{ urls: "stun:stun.example:3478" }], "a=candidate:1 1 udp 2122260223 192.0.2.10 50000 typ host\r\n");
  const seen: { config?: any } = {};
  const e = await fail(new ShareClient(newToken(), "https://s.example/", { RTCPeerConnection: fakePeer(["candidate:2 1 udp 2122260223 abc.local 60000 typ host"], "failed", seen) }));
  expect(seen.config).toEqual({ iceServers: [{ urls: "stun:stun.example:3478" }] }); // the host's ICE servers, as given
  expect(e.step).toBe("ice");
  expect(e.message).toContain("This browser gathered 1 host, 0 server-reflexive, 0 relay candidates; the host sent 1 host, 0 server-reflexive, 0 relay.");
  expect(e.message).toContain("The host offers no TURN relay");
  expect(e.message).toContain("TCP/TLS port 443");
});

test("ICE failing with TURN offered but unreachable from this browser", async () => {
  offer([{ urls: ["turn:turn.example:3478?transport=udp", "turns:turn.example:443?transport=tcp"], username: "u", credential: "c" }]);
  const e = await fail(new ShareClient(newToken(), "https://s.example/", { RTCPeerConnection: fakePeer(["candidate:2 1 udp 1 abc.local 60000 typ host"], "failed") }));
  expect(e.step).toBe("ice");
  expect(e.message).toContain("The host offers 2 TURN relay servers, but this browser couldn't reach any of them");
});

test("iceAdvice: relay candidates gathered and still no path", () => {
  const d = { ...newDiagnostics(), turnOffered: 1, turnTcp: true };
  d.local.relay = 2;
  expect(iceAdvice(d)).toContain("not even through the TURN relay");
});

test("a host that opens the channel but can't prove the secret fails the key check", async () => {
  offer();
  class Peer {
    onicecandidate?: unknown; oniceconnectionstatechange?: unknown; onconnectionstatechange?: unknown;
    ondatachannel?: (e: { channel: any }) => void;
    localDescription?: { sdp: string };
    async setRemoteDescription() {}
    async createAnswer() { return { type: "answer", sdp: SDP("b") }; }
    async setLocalDescription(d: { sdp: string }) {
      this.localDescription = d;
      const channel: any = { readyState: "open", bufferedAmount: 0, send() {}, close() {} };
      queueMicrotask(() => {
        this.ondatachannel?.({ channel });
        const forged = new Uint8Array(64); forged[0] = 1;
        setTimeout(() => channel.onmessage?.({ data: forged.buffer }), 5);
      });
    }
    async addIceCandidate() {}
    close() {}
  }
  const e = await fail(new ShareClient(newToken(), "https://s.example/", { RTCPeerConnection: Peer }));
  expect(e.step).toBe("e2e");
  expect(e.code).toBe("no-proof");
  expect(describeFailure(e)).toStartWith("Step 6 of 6 failed (end-to-end key check)");
});
