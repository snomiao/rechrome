import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { bearerOf, newToken, safeEqual } from "./secret.ts";
import { createShare, DEFAULT_RTC, inviteLink, readShares, updateShares, type ShareConfig } from "./shares.ts";
import { listenerAddress, normalizePrefix, readListeners, rtcListeners, type ListenerConfig } from "./listeners.ts";
import { exchangeKey, makeIdentity, seal, unseal, type Box, type Identity } from "./quick-share-crypto.ts";
import { WebrtcHost, type HostCredential } from "./webrtc.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WEEK = 7 * 24 * HOUR;
export type QuickRequest = { id: string; name: string; key: string; until: number; state: "waiting" | "approved" | "denied"; reply?: Box };
export type Invitation = { id: string; room: string; identity: Identity; profile: string; via: string; origin: string; until: number; requests: QuickRequest[] };
export type QuickSettings = { via: string; invitations: Invitation[] };
type Store = ShareConfig & { quickShare?: QuickSettings };
const id = () => randomBytes(12).toString("hex");
const settings = (store: Store) => store.quickShare ??= { via: DEFAULT_RTC, invitations: [] };
const refusal = () => Response.json({ error: "This invitation or request is unavailable." }, { status: 403 });
const portal = (i: Invitation, rtc: boolean) => {
  const base = rtc ? requestPageOrigin() : i.origin;
  const url = new URL("request/", base.endsWith("/") ? base : base + "/");
  url.hash = new URLSearchParams({ i: i.room, host: i.identity.publicKey, [rtc ? "signal" : "http"]: i.origin }).toString();
  return url.href;
};

// A locally installed preview may use the matching Pages build before it reaches production.
function requestPageOrigin() {
  const origin = new URL(process.env.RECH_QUICK_SHARE_PAGE_ORIGIN ?? "https://rechrome.pages.dev/");
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.port ||
    !(origin.hostname === "rechrome.pages.dev" || origin.hostname.endsWith(".rechrome.pages.dev")))
    throw Error("Choose a Rechrome Pages origin for the invitation.");
  return origin.origin;
}

function transports(config: ListenerConfig | null, profile?: string) {
  const rtc = rtcListeners(config).map(t => ({ name: t.name, origin: t.signal, rtc: true, ice: t.ice }));
  const http = (config?.listeners ?? []).filter(l => Array.isArray(l.profiles) && (!profile || l.profiles.includes(profile))).flatMap(l => {
    const origin = l.publicUrl ?? `http://${listenerAddress(l)}${normalizePrefix(l.prefix)}`;
    const url = new URL(origin);
    // Web Crypto on the request page needs a secure context.
    return url.protocol === "https:" || ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
      ? [{ name: l.name, origin, rtc: false, ice: undefined }] : [];
  });
  return [...rtc, ...http];
}

export async function quickTransport(path?: string) { return settings(await readShares(path)).via; }

export async function setQuickTransport(via: string, config: ListenerConfig | null | Promise<ListenerConfig | null> = readListeners(), path?: string) {
  if (!transports(await config).some(t => t.name === via)) throw Error("Choose a configured WebRTC or scoped HTTPS listener.");
  await updateShares((c: Store) => { settings(c).via = via; }, path);
}

export async function newInvitation(profile: string, profiles: string[], config: ListenerConfig | null, path?: string, now = Date.now()) {
  if (!profiles.includes(profile)) throw Error("Choose a registered profile.");
  const identity = await makeIdentity();
  return updateShares((c: Store) => {
    const q = settings(c);
    const transport = transports(config, profile).find(t => t.name === q.via);
    if (!transport) throw Error("The selected transport does not offer that profile.");
    q.invitations = q.invitations.filter(i => i.until > now);
    if (q.invitations.length >= 64) throw Error("There are already 64 active Quick Share invitations.");
    const invitation = { id: id(), room: newToken("reusable"), identity, profile, via: q.via, origin: transport.origin, until: now + WEEK, requests: [] };
    q.invitations.push(invitation);
    return portal(invitation, transport.rtc);
  }, path);
}

export async function quickDecision(shareId: string, requestId: string, allow: boolean, profiles: string[], config: ListenerConfig | null, path?: string, at?: number) {
  await updateShares(async (c: Store) => {
    const now = at ?? Date.now();
    const i = c.quickShare?.invitations.find(i => i.id === shareId && i.until > now);
    const r = i?.requests.find(r => r.id === requestId && r.until > now && r.state === "waiting");
    if (!i || !r) throw Error("This request is no longer waiting.");
    if (!allow) { r.state = "denied"; return; }
    const transport = transports(config, i.profile).find(t => t.name === i.via && t.origin === i.origin);
    if (!transport || !profiles.includes(i.profile)) throw Error("The profile or transport is no longer available.");
    const share = createShare(c, { label: `quick-${r.id}`, profiles: [i.profile], via: [i.via], approve: false,
      maxDevices: 1, expiresAt: now + HOUR, inviteTtlMs: 15 * MINUTE, now });
    share.quickGrant = true;
    const key = await exchangeKey(i.identity, r.key, i.room);
    r.reply = await seal(key, "approved", { url: inviteLink(share, transport.origin), expiresAt: share.expiresAt });
    r.state = "approved";
    r.until = now + 15 * MINUTE;
  }, path);
}

// The mailbox has only two operations. Its public rendezvous token is never a browser credential.
export async function mailbox(req: Request, room: string, via: string, path?: string, now = Date.now()): Promise<Response> {
  const route = new URL(req.url).pathname;
  if (req.method !== "POST" || !["/quick/request", "/quick/status"].includes(route)) return refusal();
  if (Number(req.headers.get("content-length")) > 4096) return refusal();
  const reader = req.body?.getReader();
  if (!reader) return refusal();
  let text = "";
  let total = 0;
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 4096) { await reader.cancel(); return refusal(); }
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    const locate = (c: Store) => c.quickShare?.invitations.find(i => i.room === room && i.via === via && i.until > now);
    const invitation = locate(await readShares(path));
    if (!invitation || typeof body.key !== "string" || body.key.length !== 87) return refusal();
    const key = await exchangeKey(invitation.identity, body.key, room);
    const message = await unseal(key, route, body.proof);
    if (route === "/quick/status") {
      const r = invitation.requests.find(r => r.id === message.id && r.key === body.key && r.until > now);
      return r ? Response.json({ state: r.state, reply: r.reply }) : refusal();
    }
    if (typeof message.name !== "string") return refusal();
    const name = message.name.replace(/[^\p{L}\p{N} ._@-]/gu, "").trim().slice(0, 40);
    if (!name) return refusal();
    return await updateShares((c: Store) => {
      const i = locate(c);
      if (!i) return refusal();
      // A replay of the original request always identifies the same decision.
      const previous = i.requests.find(r => r.key === body.key);
      if (previous) return previous.until > now ? Response.json({ id: previous.id }) : refusal();
      if (i.requests.length >= 256 || i.requests.filter(r => r.state === "waiting" && r.until > now).length >= 32)
        return Response.json({ error: "The host has reached the request limit for this invitation." }, { status: 429 });
      const r: QuickRequest = { id: id(), name, key: body.key, state: "waiting", until: Math.min(i.until, now + HOUR) };
      i.requests.push(r);
      return Response.json({ id: r.id }, { status: 201 });
    }, path);
  } catch { return refusal(); }
}

export async function quickHttp(req: Request, route: string, via: string): Promise<Response> {
  const auth = req.headers.get("authorization")?.replace(/^Bearer /, "");
  if (req.method !== "POST" || !auth) return refusal();
  const c: Store = await readShares();
  const listeners = await readListeners();
  const i = c.quickShare?.invitations.find(i => i.via === via && i.until > Date.now() && safeEqual(bearerOf(i.room), auth) &&
    transports(listeners, i.profile).some(t => !t.rtc && t.name === via && t.origin === i.origin));
  if (!i) return refusal();
  return mailbox(new Request(new URL(route, "http://localhost"), { method: "POST", headers: req.headers, body: req.body, duplex: "half" } as RequestInit), i.room, via);
}

export async function runQuickTray(getProfiles: () => Promise<string[]>): Promise<void> {
  const send = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\n");
  const host = new WebrtcHost((req, room, via) => mailbox(req, room, via ?? ""), () => {});
  let last = "";
  async function refresh() {
    const [c, listeners, profiles] = await Promise.all([readShares(), readListeners(), getProfiles()]);
    const q = settings(c);
    const active = q.invitations.filter(i => i.until > Date.now());
    const rooms: HostCredential[] = [];
    for (const i of active) {
      const t = transports(listeners, i.profile).find(t => t.name === i.via && t.origin === i.origin);
      if (t?.rtc && profiles.includes(i.profile)) rooms.push({ token: i.room, signal: t.origin, listener: t.name, label: "Quick Share", ice: t.ice });
    }
    host.sync(rooms);
    const state = JSON.stringify({ profiles, transports: transports(listeners).map(t => t.name), via: q.via,
      requests: active.flatMap(i => i.requests.filter(r => r.state === "waiting" && r.until > Date.now()).map(r => ({
        invite: i.id, id: r.id, label: `${i.profile} / ${r.name} (${r.id.slice(0, 8)})` }))) });
    if (state !== last) { last = state; send({ state: JSON.parse(state) }); }
  }
  let busy = false;
  const tick = async () => { if (busy) return; busy = true; try { await refresh(); } catch { last = ""; send({ error: "Quick Share settings unavailable" }); } finally { busy = false; } };
  await tick();
  const interval = setInterval(tick, 1500);
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      try {
        const m = JSON.parse(line);
        if (m.action === "invite") send({ invite: await newInvitation(m.profile, await getProfiles(), await readListeners()) });
        else if (m.action === "transport") await setQuickTransport(m.via);
        else if (m.action === "approve" || m.action === "deny") await quickDecision(m.invite, m.id, m.action === "approve", await getProfiles(), await readListeners());
        await tick();
      } catch (e) { send({ error: e instanceof Error ? e.message : "Quick Share action failed" }); }
    }
  } finally { clearInterval(interval); host.stop(); }
}
