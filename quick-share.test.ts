import { REQUEST_SOURCES, sourceHash } from "./scripts/build-share-page.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mailbox, newInvitation, quickDecision, quickTransport, setQuickTransport, type QuickSettings } from "./quick-share.ts";
import { exchangeKey, makeIdentity, seal, unseal } from "./quick-share-crypto.ts";
import { bearerOf } from "./secret.ts";
import { credentialForBearer, DEFAULT_RTC, readShares, redeemInvite, updateShares } from "./shares.ts";
import type { ListenerConfig } from "./listeners.ts";

const dirs: string[] = [];
const now = Date.now();
const profiles = ["fixture"];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "rech-quick-test-"));
  dirs.push(dir);
  const path = join(dir, "shares.json");
  const url = new URL(await newInvitation("fixture", profiles, null, path, now));
  const params = new URLSearchParams(url.hash.slice(1)), room = params.get("i")!;
  const config = await readShares(path) as Awaited<ReturnType<typeof readShares>> & { quickShare: QuickSettings };
  const invitation = config.quickShare.invitations[0]!;
  async function requester() {
    const identity = await makeIdentity();
    const key = await exchangeKey(identity, params.get("host")!, room);
    const call = async (route: string, message: unknown, via = DEFAULT_RTC, at = now) => {
      const proof = await seal(key, route, message);
      const req = new Request("http://fixture" + route, { method: "POST", body: JSON.stringify({ key: identity.publicKey, proof }) });
      return mailbox(req, room, via, path, at);
    };
    return { key, call };
  }
  return { path, url, params, room, config, invitation, requester };
}

test("a seven-day public invitation has no browser credential and offers only the two request routes", async () => {
  const f = await fixture();
  expect(f.url.pathname).toBe("/request/");
  expect(f.params.has("signal")).toBe(true);
  expect(f.params.has("http")).toBe(false);
  expect(f.invitation.until - now).toBe(7 * 86400_000);
  expect(f.config.shares).toHaveLength(0);
  expect(credentialForBearer(f.config, bearerOf(f.room))).toBeNull();
  const person = await f.requester();
  for (const route of ["/run", "/redeem", "/api/shares"]) expect((await person.call(route, {})).status).toBe(403);
  expect((await person.call("/quick/request", { name: "QA" }, "elsewhere")).status).toBe(403);
  expect((await person.call("/quick/request", { name: "QA" }, DEFAULT_RTC, f.invitation.until)).status).toBe(403);
});

test("a host decision is bound to one request; denial, expiry and replay cannot mint another grant", async () => {
  const f = await fixture(), a = await f.requester(), b = await f.requester(), c = await f.requester();
  const request = (client: typeof a) => client.call("/quick/request", { name: "Test device" }).then(r => r.json());
  const ra = await request(a), rb = await request(b), rc = await request(c);
  expect((await request(a)).id).toBe(ra.id);
  expect(await (await a.call("/quick/status", ra)).json()).toEqual({ state: "waiting" });
  expect((await b.call("/quick/status", ra)).status).toBe(403);
  await quickDecision(f.invitation.id, rb.id, false, profiles, null, f.path, now);
  expect(await (await b.call("/quick/status", rb)).json()).toEqual({ state: "denied" });
  await expect(quickDecision(f.invitation.id, rb.id, true, profiles, null, f.path, now)).rejects.toThrow();
  await expect(quickDecision(f.invitation.id, rc.id, true, profiles, null, f.path, now + 3600_000)).rejects.toThrow();
  expect((await readShares(f.path)).shares).toHaveLength(0);
  const race = await Promise.allSettled([1, 2].map(() => quickDecision(f.invitation.id, ra.id, true, profiles, null, f.path, now)));
  expect(race.filter(r => r.status === "fulfilled")).toHaveLength(1);
  const status = await (await a.call("/quick/status", ra)).json();
  expect(status.state).toBe("approved");
  expect(JSON.stringify(status)).not.toContain("rech1_invite");
  await expect(unseal(b.key, "approved", status.reply)).rejects.toThrow();
  const grant = await unseal(a.key, "approved", status.reply);
  const cfg = await readShares(f.path);
  expect(cfg.shares).toHaveLength(1);
  const share = cfg.shares[0]!;
  expect(share.profiles).toEqual(profiles);
  expect(share.via).toEqual([DEFAULT_RTC]);
  expect(share.expiresAt).toBe(now + 3600_000);
  expect(share.inviteExpiresAt).toBe(now + 900_000);
  expect(new URL(grant.url).hash.slice(1) === share.invite).toBe(true);
  expect(credentialForBearer(cfg, bearerOf(f.room))).toBeNull();
  await updateShares(cfg => { redeemInvite(cfg, share.id, "fixture", now); cfg.shares[0]!.devices = []; }, f.path);
  await expect(updateShares(cfg => redeemInvite(cfg, share.id, "again", now), f.path)).rejects.toThrow("already used");
});

test("transport selection honors listener profile scope and requires secure browser crypto", async () => {
  const f = await fixture();
  const listener = { name: "loop", host: "127.0.0.1", port: 19788, prefix: "/host/", key: "fixture", profiles };
  const config: ListenerConfig = { version: 1, listeners: [listener] };
  expect(await quickTransport(f.path)).toBe(DEFAULT_RTC);
  await setQuickTransport("loop", config, f.path);
  expect(await quickTransport(f.path)).toBe("loop");
  const url = new URL(await newInvitation("fixture", profiles, config, f.path));
  expect(url.pathname).toBe("/host/request/");
  expect(new URLSearchParams(url.hash.slice(1)).has("http")).toBe(true);
  await expect(newInvitation("other", ["other"], config, f.path)).rejects.toThrow();
  await expect(setQuickTransport("loop", { ...config, listeners: [{ ...listener, profiles: "*" }] }, f.path)).rejects.toThrow();
  await expect(setQuickTransport("loop", { ...config, listeners: [{ ...listener, publicUrl: "http://public.example/" }] }, f.path)).rejects.toThrow();
});

test("request page ships its current browser bundle", async () => {
  const bundle = await Bun.file(join(import.meta.dir, "public/request/app.js")).text();
  expect(bundle.split("\n", 1)[0]).toContain(await sourceHash(REQUEST_SOURCES));
});
