import { expect, test } from "bun:test";
import {
  DEFAULT_PRESET, HIGH_RISK, PERMS, PRESETS, commandsFor, describePerms, effectiveGrant, normalizeOrigin, originAllowed,
  originProblem, parsePermList, permForCommand, permissionDenial, resolvePerms, riskWarnings, validateDevicePermissions,
  validateSharePermissions, type Perm,
} from "./share-perms.ts";

test("every permission maps to at least one command, and run-code/cdp map to none", () => {
  for (const p of PERMS) expect(commandsFor(p).length).toBeGreaterThan(0);
  for (const c of ["run-code", "cdp", "session-stop-all", "install", "config", "kill-all", "constructor", "__proto__", undefined])
    expect(permForCommand(c)).toBeUndefined();
});

test("the default preset is what share devices could always do: no eval, no reading credentials out", () => {
  expect(DEFAULT_PRESET).toBe("interact");
  const interact = PRESETS.interact!;
  expect([...interact]).toEqual(["view", "navigate", "input", "upload"]);
  for (const p of HIGH_RISK) expect(interact.includes(p)).toBe(false);
  expect([...PRESETS["read-only"]!]).toEqual(["view"]);
  expect([...PRESETS.full!]).toEqual([...PERMS]);
});

test("parsePermList splits commas, dedupes, and names the valid permissions on a typo", () => {
  expect(parsePermList(["eval,read-cookies", "eval", " upload "])).toEqual(["eval", "read-cookies", "upload"]);
  expect(() => parsePermList(["evil"])).toThrow(/Unknown permission "evil".*view, navigate/);
  expect(parsePermList(undefined)).toEqual([]);
});

test("resolvePerms: preset, then --allow, then --deny; a name in both is an error", () => {
  expect(resolvePerms({})).toEqual(["view", "navigate", "input", "upload"]);
  expect(resolvePerms({ allow: ["eval"] })).toEqual(["view", "navigate", "input", "upload", "eval"]);
  expect(resolvePerms({ preset: "read-only", allow: ["navigate"] })).toEqual(["view", "navigate"]);
  expect(resolvePerms({ deny: ["upload", "input"] })).toEqual(["view", "navigate"]);
  expect(resolvePerms({ base: ["view", "eval"], deny: ["eval"] })).toEqual(["view"]);
  expect(() => resolvePerms({ allow: ["eval"], deny: ["eval"] })).toThrow(/Both --allow and --deny/);
  expect(() => resolvePerms({ preset: "everything" })).toThrow(/Unknown permission preset/);
});

test("a share without permissions is legacy: the caller keeps the listener's flags", () => {
  expect(effectiveGrant({ label: "old" })).toEqual({ legacy: true });
});

test("effective grant: share grants, then the device's own allow and deny", () => {
  const share = { label: "s", permissions: { allow: ["view", "navigate", "input"] as Perm[] } };
  const g = effectiveGrant(share, { id: "d1", name: "laptop", permissions: { allow: ["eval"], deny: ["input"] } });
  if (g.legacy) throw new Error("unexpected legacy");
  expect([...g.perms].sort()).toEqual(["eval", "navigate", "view"]);
  const other = effectiveGrant(share, { id: "d2", name: "ci" });
  if (other.legacy) throw new Error("unexpected legacy");
  expect(other.perms.has("eval")).toBe(false);
  expect(other.perms.has("input")).toBe(true);
});

test("a timed grant drops out when it expires; the rest of the share keeps working", () => {
  const share = { label: "s", permissions: { allow: ["view", "eval"] as Perm[], until: { eval: 1_000 } } };
  const before = effectiveGrant(share, undefined, 999);
  const after = effectiveGrant(share, undefined, 1_000);
  if (before.legacy || after.legacy) throw new Error("unexpected legacy");
  expect(before.perms.has("eval")).toBe(true);
  expect(after.perms.has("eval")).toBe(false);
  expect(after.perms.has("view")).toBe(true);
  expect(after.expired.get("eval")).toBe(1_000);
  expect(permissionDenial("eval", "eval", share, undefined, after)).toMatch(/grant expired at 1970-01-01T00:00:01.000Z/);
});

test("the refusal names the permission, the share and device, and the host's command to grant it", () => {
  const share = { label: "my-share", permissions: { allow: ["view"] as Perm[] } };
  const device = { id: "a1b2", name: "laptop", permissions: { deny: ["eval"] as Perm[] } };
  const g = effectiveGrant(share, device);
  if (g.legacy) throw new Error("unexpected legacy");
  expect(permissionDenial("input", "click", share, { id: "x", name: "ci" }, g)).toBe(
    'click refused for share "my-share" (device ci): it does not have the "input" permission. The host can grant it: rech share perms my-share --allow input');
  expect(permissionDenial("eval", "eval", share, device, g)).toMatch(/--device a1b2 --allow eval$/);
});

test("origins: host, subdomain wildcard and scheme; about:blank always; other schemes never", () => {
  expect(normalizeOrigin("Example.COM")).toBe("example.com");
  expect(normalizeOrigin("https://app.example.com/")).toBe("https://app.example.com");
  expect(normalizeOrigin("*.example.com:8443")).toBe("*.example.com");
  for (const bad of ["", "https://", "example.com/path", "ftp://example.com", "*"]) expect(() => normalizeOrigin(bad)).toThrow(/An origin is a host/);
  const o = ["example.com", "*.example.org", "https://secure.example.net"];
  expect(originAllowed("https://example.com/a?b=c", o)).toBe(true);
  expect(originAllowed("https://sub.example.com/", o)).toBe(false);
  expect(originAllowed("https://a.b.example.org/", o)).toBe(true);
  expect(originAllowed("https://example.org/", o)).toBe(false);
  expect(originAllowed("http://secure.example.net/", o)).toBe(false);
  expect(originAllowed("https://secure.example.net/", o)).toBe(true);
  expect(originAllowed("https://evil-example.com/", o)).toBe(false);
  expect(originAllowed("https://example.com.evil.test/", o)).toBe(false);
  expect(originAllowed("about:blank", o)).toBe(true);
  expect(originAllowed("file:///etc/passwd", o)).toBe(false);
  expect(originAllowed("not a url", o)).toBe(false);
  expect(originAllowed("https://anything.test/", undefined)).toBe(true);
});

test("originProblem: no origins = no checks", () => {
  expect(originProblem(["goto", "https://other.test/"], undefined, "https://other.test/", "s")).toBeNull();
  expect(originProblem(["eval", "1"], [], undefined, "s")).toBeNull();
});

test("originProblem: navigation targets are checked; a page that wandered off blocks the next command", () => {
  const o = ["example.com"];
  expect(originProblem(["goto", "https://example.com/x"], o, undefined, "s")).toBeNull();
  expect(originProblem(["open", "https://other.test/"], o, "https://example.com/", "s")).toMatch(/other\.test is outside/);
  expect(originProblem(["tab-new", "about:blank"], o, undefined, "s")).toBeNull();
  // the page is off-origin: page commands refuse, but leaving it is still possible
  expect(originProblem(["snapshot"], o, "https://other.test/", "s")).toMatch(/The page is on other\.test/);
  expect(originProblem(["click", "e1"], o, "https://other.test/", "s")).toMatch(/outside/);
  for (const ok of [["go-back"], ["tab-list"], ["tab-close"], ["close"], ["goto", "https://example.com/"]]) expect(originProblem(ok, o, "https://other.test/", "s")).toBeNull();
  expect(originProblem(["click", "e1"], o, "https://example.com/", "s")).toBeNull();
});

test("originProblem: data-leaving commands need a known, allowed page", () => {
  const o = ["example.com"];
  for (const c of ["eval", "read-secret", "read-cookie", "read-storage", "read-headers", "network"])
    expect(originProblem([c], o, undefined, "s")).toMatch(/needs an allowed page first/);
  expect(originProblem(["eval", "document.title"], o, "https://example.com/", "s")).toBeNull();
  // an ordinary command on a fresh session (page unknown) is fine
  expect(originProblem(["snapshot"], o, undefined, "s")).toBeNull();
});

test("validation rejects malformed permissions in shares.json", () => {
  expect(() => validateSharePermissions({ allow: ["view"] }, "x")).not.toThrow();
  expect(() => validateSharePermissions({ allow: ["view"], origins: ["example.com"], until: { eval: 5 } }, "x")).not.toThrow();
  expect(() => validateSharePermissions({ allow: ["root"] }, "x")).toThrow(/permissions.allow/);
  expect(() => validateSharePermissions({ allow: "view" }, "x")).toThrow(/permissions.allow/);
  expect(() => validateSharePermissions({ allow: [], origins: ["Example.com/"] }, "x")).toThrow(/origins/);
  expect(() => validateSharePermissions({ allow: [], until: { eval: "soon" } }, "x")).toThrow(/until/);
  expect(() => validateDevicePermissions({ deny: ["eval"] }, "x")).not.toThrow();
  expect(() => validateDevicePermissions({ allow: ["sudo"] }, "x")).toThrow(/device permissions.allow/);
});

test("describePerms names presets, timed grants and origins", () => {
  expect(describePerms(undefined)).toBe("legacy (listener flags)");
  expect(describePerms({ allow: ["view", "navigate", "input", "upload"] })).toBe("interact");
  expect(describePerms({ allow: [] })).toBe("none");
  expect(describePerms({ allow: ["view", "eval"], until: { eval: Date.UTC(2030, 0, 2, 3, 4) }, origins: ["example.com"] }, 0))
    .toBe("view,eval (eval until 2030-01-02 03:04) @ example.com");
  expect(describePerms({ allow: ["view", "eval"], until: { eval: 10 } }, 20)).toBe("view,eval (eval expired)");
});

test("high-risk grants get a warning each; the rest get none", () => {
  expect(riskWarnings(["view", "input"])).toEqual([]);
  const w = riskWarnings(["eval", "read-cookies"]);
  expect(w.length).toBe(2);
  expect(w[0]).toMatch(/"eval".*signed-in pages/);
  expect(w[1]).toMatch(/"read-cookies".*copy data out/);
});
