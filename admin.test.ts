import { afterAll, expect, test } from "bun:test";
import {
  adminHttpProblem, createGrant, authorizeAdmin, redeemGrant, adminCredentialForBearer, adminRtcCredentials, grantLinks, grantStatus, addAdminTransport,
  originAllowed, corsHeaders, validateAdmin, emptyAdmin, adminBaseOf, type AdminConfig,
} from "./admin.ts";
import {
  parseAdminBase, formatAdminBase, adminLink, parseAdminLink, describeAdminBase, bearerFor, roomFor, addressSpaceOf, RtcAdmin, redeemAdmin,
} from "./admin-client.ts";
import { bearerOf, newToken, parseToken, roomAuthOf, roomOf, redactSecrets } from "./secret.ts";
import { startSignalRelay } from "./signal-relay.ts";
import { WebrtcHost } from "./webrtc.ts";

test("admin keys are rech1_admin_ tokens, hidden by redaction like every other kind", () => {
  const t = newToken("admin");
  expect(t).toStartWith("rech1_admin_");
  expect(parseToken(t)).toMatchObject({ ok: true, kind: "admin" });
  expect(redactSecrets(`open https://rechrome.pages.dev/admin/#?base=webrtc&token=${t}`)).not.toContain(t);
});

test("the page's derivations equal the daemon's", async () => {
  for (let i = 0; i < 10; i++) {
    const t = newToken("admin");
    expect(await bearerFor(t)).toBe(bearerOf(t));
    expect(await roomFor(t)).toEqual({ room: roomOf(t), auth: roomAuthOf(t) });
  }
  await expect(bearerFor("rech1_admin_nope")).rejects.toThrow();
});

test("bases: http(s) API roots and WebRTC signal servers, in links and back", () => {
  expect(parseAdminBase("http://127.0.0.1:13777/api/")).toEqual({ kind: "http", url: "http://127.0.0.1:13777/api/" });
  expect(parseAdminBase("https://host.example.ts.net/rech")).toEqual({ kind: "http", url: "https://host.example.ts.net/rech/api/" });
  expect(parseAdminBase("webrtc")).toEqual({ kind: "webrtc", signal: "https://rechrome.pages.dev/" });
  expect(parseAdminBase("webrtc:https://signal.example.com")).toEqual({ kind: "webrtc", signal: "https://signal.example.com/" });
  expect(parseAdminBase("webrtc+https://signal.example.com/")).toEqual({ kind: "webrtc", signal: "https://signal.example.com/" });
  for (const bad of ["ftp://x/", "http://user:pw@127.0.0.1:1/api/", "not a url", "javascript:alert(1)"]) expect(parseAdminBase(bad)).toBeNull();
  expect(formatAdminBase({ kind: "webrtc", signal: "https://rechrome.pages.dev/" })).toBe("webrtc");
  expect(describeAdminBase("webrtc")).toBe("WebRTC via rechrome.pages.dev");
  expect(describeAdminBase("http://127.0.0.1:13777/api/")).toBe("127.0.0.1:13777");

  const token = newToken("admin");
  const link = adminLink("http://127.0.0.1:13777/api/", token);
  expect(link).toBe(`https://rechrome.pages.dev/admin/#?base=http://127.0.0.1:13777/api/&token=${token}`);
  expect(parseAdminLink(link)).toEqual({ base: "http://127.0.0.1:13777/api/", token });
  expect(parseAdminLink(new URL(link).hash)).toEqual({ base: "http://127.0.0.1:13777/api/", token });
  expect(parseAdminLink(adminLink("webrtc:https://s.example.com/?a=1&b=2", token))).toEqual({ base: "webrtc:https://s.example.com/?a=1&b=2", token });
  expect(parseAdminLink("#?base=webrtc")).toEqual({ base: "webrtc", token: undefined });
  expect(parseAdminLink("https://rechrome.pages.dev/admin/")).toBeNull();
});

test("Local Network Access hint: only for plain http on the local network", () => {
  expect(addressSpaceOf("http://192.168.1.4:13777/api/")).toBe("local");
  expect(addressSpaceOf("http://100.101.1.2:13777/api/")).toBe("local");
  expect(addressSpaceOf("http://mac.local:13777/api/")).toBe("local");
  expect(addressSpaceOf("http://127.0.0.1:13777/api/")).toBeUndefined();
  expect(addressSpaceOf("https://host.example.ts.net/api/")).toBeUndefined();
  expect(addressSpaceOf("http://example.com/api/")).toBeUndefined();
});

const withTransports = (): AdminConfig => {
  const c = emptyAdmin();
  addAdminTransport(c, { kind: "http", host: "127.0.0.1" }, () => 40001);
  addAdminTransport(c, { kind: "webrtc", signal: "https://rechrome.pages.dev" });
  return c;
};

test("transports: reused unless another port is asked for; named for what they are", () => {
  const c = withTransports();
  expect(c.transports.map(t => t.name)).toEqual(["admin-local", "admin-webrtc"]);
  expect(addAdminTransport(c, { kind: "http", host: "127.0.0.1" }, () => 1).added).toBe(false);
  expect(addAdminTransport(c, { kind: "webrtc", signal: "https://rechrome.pages.dev/" }).added).toBe(false);
  const other = addAdminTransport(c, { kind: "http", host: "127.0.0.1", port: 40002 });
  expect(other).toMatchObject({ added: true, transport: { name: "admin-local-2", port: 40002 } });
  expect(adminBaseOf(c.transports[0]!)).toEqual({ kind: "http", url: "http://127.0.0.1:40001/api/" });
  const proxied = addAdminTransport(c, { kind: "http", host: "100.64.0.1", publicUrl: "https://host.example.ts.net/rech-admin/" }, () => 40003).transport;
  expect(adminBaseOf(proxied)).toEqual({ kind: "http", url: "https://host.example.ts.net/rech-admin/api/" });
  expect(() => validateAdmin(c)).not.toThrow();
  expect(() => validateAdmin({ ...c, transports: [...c.transports, c.transports[0]] })).toThrow(/duplicate/);
});

test("admin sockets: loopback or Tailscale only; the key never crosses a LAN in the clear", () => {
  for (const ok of ["127.0.0.1", "::1", "100.101.1.2", "fd7a:115c:a1e0::1"]) expect(adminHttpProblem(ok)).toBeNull();
  for (const bad of ["192.168.1.4", "10.0.0.2", "0.0.0.0", "203.0.113.9"]) expect(adminHttpProblem(bad)).toMatch(/unencrypted/);
  expect(() => addAdminTransport(emptyAdmin(), { kind: "http", host: "192.168.1.4" }, () => 40001)).toThrow(/--webrtc/);
  const c = emptyAdmin();
  createGrant(c, {});
  expect(c.machine).toMatch(/^[\w-]{12}$/);
  const id = c.machine;
  createGrant(c, {});
  expect(c.machine).toBe(id); // stable
});

test("a link's invite is redeemed once; the browser key it becomes uses the API; revoke and expiry end both", () => {
  const c = withTransports();
  const now = 1_000_000;
  const g = createGrant(c, { inviteTtlMs: 3_600_000, expiresAt: now + 86_400_000, now });
  expect(g.label).toBe("admin");
  expect(createGrant(c, { now }).label).toBe("admin-2");
  expect(() => createGrant(c, { label: "admin", now })).toThrow(/already exists/);
  const links = grantLinks(g, c);
  expect(links.map(l => l.base)).toEqual(["http://127.0.0.1:40001/api/", "webrtc"]);
  for (const l of links) expect(parseAdminLink(l.link)?.token).toBe(g.invite);

  const invite = adminCredentialForBearer(c, bearerOf(g.invite))!;
  expect(invite.kind).toBe("invite");
  expect(authorizeAdmin(invite, "api", now)?.status).toBe(403);
  expect(authorizeAdmin(invite, "redeem", now)).toBeNull();
  const redeemed = redeemGrant(c, g.id, "Chrome on <script>macOS</script>", now + 1);
  expect(redeemed.name).toBe("Chrome on scriptmacOSscript");
  expect(redeemed.token).not.toBe(g.invite);
  expect(grantStatus(g, now + 2)).toBe("in use");
  // The link is spent: a second use is refused and says so.
  expect(authorizeAdmin(adminCredentialForBearer(c, bearerOf(g.invite))!, "redeem", now + 2)?.message).toMatch(/already used/);
  expect(() => redeemGrant(c, g.id, "again", now + 2)).toThrow(/already used/);
  const browser = adminCredentialForBearer(c, bearerOf(redeemed.token))!;
  expect(browser.kind).toBe("browser");
  expect(authorizeAdmin(browser, "api", now + 2)).toBeNull();
  expect(authorizeAdmin(browser, "redeem", now + 2)?.status).toBe(400);
  // Share secrets and raw tokens are not admin keys.
  expect(adminCredentialForBearer(c, bearerOf(newToken("device")))).toBeNull();
  expect(adminCredentialForBearer(c, redeemed.token)).toBeNull();

  // Rooms: the browser key's, and the used invite's until it expires (it answers "already used").
  expect(adminRtcCredentials(c, now + 2).filter(x => x.grant === g).map(x => x.kind)).toEqual(["invite", "browser"]);
  expect(adminRtcCredentials(c, now + 3_600_001).filter(x => x.grant === g).map(x => x.kind)).toEqual(["browser"]);
  expect(authorizeAdmin(browser, "api", now + 86_400_000)?.message).toMatch(/expired/);
  expect(adminRtcCredentials(c, now + 86_400_000).filter(x => x.grant === g)).toEqual([]);
  g.revokedAt = now + 5;
  expect(authorizeAdmin(browser, "api", now + 6)?.message).toMatch(/revoked/);
  expect(adminRtcCredentials(c, now + 6).filter(x => x.grant === g)).toEqual([]);
});

test("an unopened link expires", () => {
  const c = withTransports();
  const g = createGrant(c, { inviteTtlMs: 1000, now: 0 });
  expect(authorizeAdmin(adminCredentialForBearer(c, bearerOf(g.invite))!, "redeem", 2000)?.message).toMatch(/expired unopened/);
  expect(grantStatus(g, 2000)).toBe("link expired unopened");
});

test("CORS: the hosted page, listed origins and loopback pages; nothing else", () => {
  expect(originAllowed("https://rechrome.pages.dev", {})).toBe(true);
  expect(originAllowed("https://abc123.rechrome.pages.dev", {})).toBe(false);
  expect(originAllowed("https://abc123.rechrome.pages.dev", { origins: ["https://abc123.rechrome.pages.dev/"] })).toBe(true);
  expect(originAllowed("http://127.0.0.1:5173", {})).toBe(true);
  expect(originAllowed("http://localhost:4000", {})).toBe(true);
  expect(originAllowed("https://evil.example", {})).toBe(false);
  expect(originAllowed("null", {})).toBe(false);
  const pna = corsHeaders("https://rechrome.pages.dev", new Request("http://x/", { headers: { "access-control-request-private-network": "true" } }));
  expect(pna["access-control-allow-private-network"]).toBe("true");
  expect(pna["access-control-allow-origin"]).toBe("https://rechrome.pages.dev");
  expect(corsHeaders("https://rechrome.pages.dev", new Request("http://x/"))["access-control-allow-private-network"]).toBeUndefined();
});

// The page's WebRTC client against the daemon's host side, over a local relay with loopback ICE.
process.env.RECH_ICE_SERVERS = "[]";
const relay = startSignalRelay({ port: 0 });
const signal = `http://127.0.0.1:${relay.port}/`;
afterAll(() => relay.stop(true));

test("the page's WebRTC client: redeem over the invite's room, then the API over the browser key's", async () => {
  const { RTCPeerConnection } = await import("node-datachannel/polyfill");
  const invite = newToken("admin"), browser = newToken("admin");
  const seen: string[] = [];
  const host = new WebrtcHost(async (req, token) => {
    const url = new URL(req.url);
    seen.push(`${req.method} ${url.pathname} ${token === invite ? "invite" : "browser"}`);
    if (url.pathname === "/api/redeem") return Response.json({ token: browser, id: "g1", label: "admin", ...(await req.json()) });
    return Response.json({ big: "x".repeat(40_000) });
  }, () => {});
  host.sync([{ token: invite, signal, label: "invite" }, { token: browser, signal, label: "browser" }]);
  await Bun.sleep(300);
  try {
    const redeemed = await redeemAdmin({ kind: "webrtc", signal }, invite, "test browser", { RTCPeerConnection });
    expect(redeemed).toMatchObject({ token: browser, label: "admin", name: "test browser" });
    const conn = new RtcAdmin(browser, signal, { RTCPeerConnection });
    const reply = await conn.request("GET", "state");
    expect(reply.status).toBe(200);
    expect(reply.data.big.length).toBe(40_000); // several sealed frames, reassembled
    expect((await conn.request("POST", "shares", { a: 1 })).status).toBe(200);
    conn.close();
    expect(seen).toEqual(["POST /api/redeem invite", "GET /api/state browser", "POST /api/shares browser"]);
    // Nobody in the room: a clear "nobody is answering", not a hang.
    await expect(new RtcAdmin(newToken("admin"), signal, { RTCPeerConnection, timeoutMs: 5000 }).request("GET", "state")).rejects.toThrow(/Nobody is answering/);
  } finally { host.stop(); }
}, 30_000);
