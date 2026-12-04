import { expect, test } from "bun:test";
import { canManage, controlArgs, listenerExposure, shareExposure, shareStatus } from "./manage-api.ts";
import type { ListenerConfig } from "./listeners.ts";
import type { Share } from "./shares.ts";

test("a grant is labelled by what it really reaches, not its nominal scope", () => {
  const base = { profiles: ["p"] as string[] };
  expect(listenerExposure(base).label).toBe("Whole profile, while connected");
  expect(listenerExposure({ ...base, eval: true }).level).toBe(4);
  expect(listenerExposure({ ...base, eval: true, readCookies: true }).level).toBe(5);
  expect(listenerExposure({ ...base, readHeaders: true }).level).toBe(5);
  expect(listenerExposure({ ...base, readSecrets: true }).detail).toMatch(/after you revoke/);
  expect(listenerExposure({ profiles: "*" }).label).toBe("Whole computer");
});

test("a share is as exposed as its most permissive transport; WebRTC adds the base level", () => {
  const config: ListenerConfig = { version: 1, listeners: [
    { name: "lan", host: "192.168.1.2", port: 1, key: "k", profiles: ["p"] },
    { name: "proxied", host: "127.0.0.1", port: 2, key: "k2", profiles: ["p"], eval: true },
  ] };
  expect(shareExposure({ via: ["webrtc-default"] }, config).level).toBe(3);
  expect(shareExposure({ via: ["lan"] }, config).level).toBe(3);
  expect(shareExposure({ via: ["lan", "proxied"] }, config).level).toBe(4);
  expect(shareExposure({ via: ["gone"] }, null).level).toBe(3);
});

test("share status reads like the CLI's", () => {
  const now = 1_800_000_000_000;
  const share = (over: Partial<Share>): Share => ({ id: "x", label: "x", invite: "rech1_invite_x", profiles: ["p"], via: ["lan"], createdAt: now, maxDevices: 1, approve: false, devices: [], ...over });
  expect(shareStatus(share({ revokedAt: now }), now)).toBe("revoked");
  expect(shareStatus(share({ expiresAt: now - 1 }), now)).toBe("expired");
  expect(shareStatus(share({}), now)).toBe("invite open");
  const waiting = share({ devices: [{ id: "d", name: "n", token: "t", addedAt: now, approved: false }] });
  expect(shareStatus(waiting, now)).toBe("1 waiting for approval");
});

test("the UI's remote control takes browser commands only: no code, no options, no host paths", () => {
  expect(controlArgs({ profile: "p", command: "screenshot" })).toEqual({ profile: "p", session: "ui", args: ["screenshot"] });
  expect(controlArgs({ profile: "p", session: "s-1", command: "fill", args: ["e5", "hello"] }).args).toEqual(["fill", "e5", "hello"]);
  expect(() => controlArgs({ profile: "p", command: "run-code", args: ["async p => 1"] })).toThrow(/not available/);
  expect(() => controlArgs({ profile: "p", command: "eval", args: ["() => 1"] })).toThrow(/not available/);
  expect(() => controlArgs({ profile: "p", command: "upload", args: ["/etc/passwd"] })).toThrow(/not available/);
  expect(() => controlArgs({ profile: "p", command: "screenshot", args: ["--filename=/tmp/x.png"] })).toThrow(/Options/);
  expect(() => controlArgs({ profile: "p", command: "open", args: ["file:///etc/passwd"] })).toThrow(/http/);
  expect(() => controlArgs({ profile: "p", command: "open", args: ["javascript:alert(1)"] })).toThrow(/http/);
  expect(() => controlArgs({ profile: "p", session: "../x", command: "snapshot" })).toThrow(/Session/);
  expect(() => controlArgs({ command: "snapshot" })).toThrow(/profile/);
});

test("only the loopback management listener serves the UI and its API", () => {
  expect(canManage({ profiles: "*", host: "127.0.0.1" })).toBe(true);
  expect(canManage({ profiles: "*", host: "0.0.0.0" })).toBe(false);
  expect(canManage({ profiles: ["p"], host: "127.0.0.1" })).toBe(false);
  expect(canManage({ profiles: [], host: "webrtc" })).toBe(false);
});
