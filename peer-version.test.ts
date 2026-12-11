import { expect, test } from "bun:test";
import { PROTOCOL, UPGRADE_REQUIRED, belowMinimum, closeReason, compareVersions, daemonVersionNotice, isOlder, peerVersionOf, versionFields, versionOrder } from "./peer-version.ts";
import { newestVersion } from "./ui/src/machines.ts";

test("versions order as semantic versions; a checkout's or a made-up one compares with nothing", () => {
  const order = ["1.2.3-alpha", "1.2.3-alpha.1", "1.2.3-alpha.beta", "1.2.3-beta", "1.2.3-beta.2", "1.2.3-beta.11", "1.2.3-rc.1", "1.2.3", "1.2.10", "1.10.0", "2.0.0"];
  for (let i = 0; i < order.length; i++) for (let j = 0; j < order.length; j++)
    expect(compareVersions(order[i]!, order[j]!)).toBe(Math.sign(i - j));
  expect(compareVersions("1.2.3+build.5", "1.2.3")).toBe(0);
  expect(compareVersions("01.2.3", "1.2.3")).toBe(0);
  expect(compareVersions("1.2.3-12345678901234567890", "1.2.3-9")).toBe(1);
  for (const junk of ["0.0.0-semantically-released", "unknown", "1.2", "v1.2.3", "1.2.3-", "1.2.3-a+", "1.2.3 ", "1.2.3-é", ""])
    expect(compareVersions(junk, "1.2.3")).toBeNull();
});

test("a message's version fields count only when well-formed", () => {
  expect(peerVersionOf({ version: "1.60.0", protocol: 1, other: true })).toEqual({ version: "1.60.0", protocol: 1 });
  expect(peerVersionOf({})).toEqual({});
  for (const bad of [null, "1.60.0", [1], 5]) expect(peerVersionOf(bad)).toEqual({});
  expect(peerVersionOf({ version: 160, protocol: "1" })).toEqual({});
  expect(peerVersionOf({ version: "1.0.0 <b>", protocol: 1.5 })).toEqual({});
  expect(peerVersionOf({ version: "x".repeat(65), protocol: 0 })).toEqual({});
  expect(peerVersionOf({ version: "1\ud800", protocol: -1 })).toEqual({});
  expect(versionFields("1.60.0")).toEqual({ version: "1.60.0", protocol: PROTOCOL });
});

test("older or newer: the protocol decides when it differs, else the versions", () => {
  expect(versionOrder({ version: "1.59.0", protocol: PROTOCOL }, "1.60.0")).toBe(-1);
  expect(versionOrder({ version: "1.61.0" }, "1.60.0")).toBe(1);
  expect(versionOrder({ version: "1.60.0", protocol: PROTOCOL }, "1.60.0")).toBe(0);
  expect(versionOrder({}, "1.60.0")).toBe(0);
  expect(versionOrder({ version: "1.61.0" }, "0.0.0-semantically-released")).toBe(0);
  expect(versionOrder({ version: "9.0.0", protocol: PROTOCOL + 1 }, "0.0.0-semantically-released")).toBe(1);
  expect(versionOrder({ version: "1.0.0", protocol: PROTOCOL + 1 }, "10.0.0")).toBe(1);
  expect(versionOrder({ version: "9.0.0", protocol: PROTOCOL - 1 }, "1.0.0")).toBe(-1);
  expect(isOlder({ version: "1.59.9" }, "1.60.0")).toBe(true);
  expect(isOlder({}, "1.60.0")).toBe(false);
});

test("the daemon notice says which runs what and how to bring them in line", () => {
  const local = { local: true as const, restart: "oxmgr restart rechrome" };
  const remote = { local: false as const, where: "at 100.64.0.5:13776" };
  expect(daemonVersionNotice({ version: "1.59.0", protocol: 1 }, "1.60.0", local))
    .toBe("[rech] this machine's rech daemon runs rechrome 1.59.0, older than this rech (1.60.0). Restart it to run the version installed here: oxmgr restart rechrome (Chrome is not touched).");
  expect(daemonVersionNotice({ version: "1.61.0", protocol: 1 }, "1.60.0", local))
    .toBe("[rech] this machine's rech daemon runs rechrome 1.61.0, newer than this rech (1.60.0). Update this rech: rech upgrade.");
  expect(daemonVersionNotice({ version: "1.59.0" }, "1.60.0", remote))
    .toBe("[rech] the rech daemon at 100.64.0.5:13776 runs rechrome 1.59.0, older than this rech (1.60.0). Ask its owner to update it: rech upgrade, then restart its daemon.");
  expect(daemonVersionNotice({ version: "2.0.0", protocol: PROTOCOL + 1 }, "1.60.0", remote))
    .toBe(`[rech] the rech daemon at 100.64.0.5:13776 runs rechrome 2.0.0, newer than this rech (1.60.0). Update this rech: rech upgrade. They speak different protocols (${PROTOCOL + 1} and ${PROTOCOL}), so some commands may fail until then.`);
  // Nothing to say: the same version, a daemon that doesn't say, a checkout on either side.
  expect(daemonVersionNotice({ version: "1.60.0", protocol: 1 }, "1.60.0", remote)).toBeNull();
  expect(daemonVersionNotice({}, "1.60.0", remote)).toBeNull();
  expect(daemonVersionNotice({ protocol: PROTOCOL + 1 }, "1.60.0", remote)).toBeNull();
  expect(daemonVersionNotice({ version: "1.59.0" }, "0.0.0-semantically-released", remote)).toBeNull();
  expect(daemonVersionNotice({ version: "0.0.0-semantically-released", protocol: 1 }, "1.60.0", remote)).toBeNull();
});

test("a relay's minimum: unset admits everyone; set, it refuses the older and the silent", () => {
  const hello = (extra: object) => ({ type: "hello", role: "client", auth: "x", ...extra });
  for (const min of [undefined, "", "  ", "not a version"]) {
    expect(belowMinimum(hello({}), min)).toBeNull();
    expect(belowMinimum(hello({ version: "0.1.0" }), min)).toBeNull();
  }
  expect(belowMinimum(hello({ version: "1.60.0", protocol: 1 }), "1.60.0")).toBeNull();
  expect(belowMinimum(hello({ version: "1.61.0-rc.1" }), "1.60.0")).toBeNull();
  expect(belowMinimum(hello({ version: "1.59.3", protocol: 1 }), "1.60.0"))
    .toBe("rechrome 1.59.3 is older than this signal server allows (1.60.0); update it: rech upgrade");
  expect(belowMinimum(hello({}), "1.60.0")).toBe("this signal server needs rechrome 1.60.0 or newer; update it: rech upgrade");
  expect(belowMinimum(hello({ version: "unknown" }), "1.60.0")).toContain("older than this signal server allows");
  // The share and settings pages carry no release version; a checkout is a developer's own build.
  expect(belowMinimum(hello({ protocol: 1, page: "share" }), "1.60.0")).toBeNull();
  expect(belowMinimum(hello({ version: "0.0.0-semantically-released", protocol: 1 }), "1.60.0")).toBeNull();
  // A refusal fits a WebSocket close frame.
  expect(new TextEncoder().encode(belowMinimum(hello({ version: "9".repeat(20) + ".0.0" }), `1.0.0-${"x".repeat(150)}`)!).length).toBeLessThanOrEqual(123);
  expect(closeReason("é".repeat(100)).length).toBe(61);
  expect(UPGRADE_REQUIRED).toBe(4426);
});

test("the settings page marks a machine older than the newest it manages (it has no release version of its own)", () => {
  expect(newestVersion([{ version: "0.0.0-semantically-released" }, { version: "1.59.0" }, {}, { version: "1.61.0-rc.1" }, { version: "1.60.2" }])).toBe("1.61.0-rc.1");
  expect(newestVersion([{}, {}])).toBeUndefined();
  expect(isOlder({ version: "1.59.0" }, newestVersion([{ version: "1.59.0" }, { version: "1.60.0" }])!)).toBe(true);
});
