import { expect, test } from "bun:test";
import { validateListeners, authorizeProfileRequest, canReadProfileFile, profileOutputPrefix, normalizePrefix, serviceUrl, allowProfiles, denyProfiles, rotateListenerKey, setPublicUrl, normalizePublicUrl, canonicalProfileKeys, resolveAllowedProfile, planProfileRemoval, type Listener, type ListenerConfig } from "./listeners.ts";

test("normalizes prefixes and preserves them in credential-free API URLs", () => {
  for (const value of ["rechrome", "/rechrome", "/rechrome/"]) expect(normalizePrefix(value)).toBe("/rechrome/");
  expect(normalizePrefix()).toBe("/");
  for (const value of ["../private", "a/../b", "a//b", "a?token=x", "%2e%2e", "a\\b"]) expect(() => normalizePrefix(value)).toThrow();
  expect(serviceUrl("https://secret@host.example/rechrome/?profile=qa&token=private#fragment", "run")).toBe("https://host.example/rechrome/run");
  expect(serviceUrl("http://secret@[::1]:13776/nested/rechrome", "/files/shot.png")).toBe("http://[::1]:13776/nested/rechrome/files/shot.png");
});

const listener: Listener = { name: "qa", host: "100.80.1.2", port: 13775, key: "a".repeat(24), profiles: ["qa"] };
const request = (args = ["tab-list"]) => ({ args, identity: { key: "/worktree", profile: "qa" } });

test("validates independent listener bindings and credentials", () => {
  expect(validateListeners({ version: 1, listeners: [listener, { ...listener, name: "local", host: "127.0.0.1", key: "b".repeat(24), profiles: "*" }] }).listeners).toHaveLength(2);
  for (const change of [{ profiles: "*" }, { host: "0.0.0.0" }, { host: "::" }, { port: 0 }, { key: "short" }, { profiles: [] }]) {
    expect(() => validateListeners({ version: 1, listeners: [{ ...listener, ...change }] })).toThrow();
  }
  expect(() => validateListeners({ version: 1, listeners: [listener, { ...listener, name: "other" }] })).toThrow();
});

test("denies profile switching and CLI escape routes", () => {
  expect(authorizeProfileRequest(listener, request())).toBe("qa");
  expect(() => authorizeProfileRequest(listener, { ...request(), identity: { key: "/worktree", profile: "personal" } })).toThrow();
  expect(() => authorizeProfileRequest(listener, { ...request(), env: { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "personal" } })).toThrow();
  for (const args of [["run-code", "async page => {}"], ["eval", "() => 1"], ["kill-all"], ["open", "--profile", "/personal"], ["open", "file:///secret"], ["open", "chrome://settings"], ["screenshot", "--filename", "../secret.png"], ["tab-list", "--session=other"]]) {
    expect(() => authorizeProfileRequest(listener, request(args))).toThrow();
  }
  expect(authorizeProfileRequest(listener, request(["-s=qa1", "open", "https://example.com"]))).toBe("qa");
});

test("reading or clearing the page's console is as page-scoped as a snapshot", () => {
  expect(authorizeProfileRequest(listener, request(["console"]))).toBe("qa");
  expect(authorizeProfileRequest(listener, request(["console", "error"]))).toBe("qa");
  expect(authorizeProfileRequest(listener, request(["console", "--clear"]))).toBe("qa");
  expect(() => authorizeProfileRequest(listener, request(["console", "--filename=../x.log"]))).toThrow(/option overrides/);
});

test("a dialog (alert, prompt, beforeunload) can be answered, or it blocks the tab", () => {
  expect(authorizeProfileRequest(listener, request(["dialog-accept"]))).toBe("qa");
  expect(authorizeProfileRequest(listener, request(["dialog-accept", "my answer"]))).toBe("qa");
  expect(authorizeProfileRequest(listener, request(["dialog-dismiss"]))).toBe("qa");
});

test("file paths must belong to a permitted profile", () => {
  expect(canReadProfileFile(listener, profileOutputPrefix("qa") + "screenshot.png")).toBe(true);
  expect(canReadProfileFile(listener, profileOutputPrefix("personal") + "screenshot.png")).toBe(false);
  expect(canReadProfileFile(listener, "screenshot.png")).toBe(false);
});

const managementAnd = (...scoped: Array<Partial<Listener> & { name: string }>): ListenerConfig => ({
  version: 1,
  listeners: [
    { name: "local", host: "127.0.0.1", port: 13775, key: "m".repeat(16), profiles: "*" },
    ...scoped.map((l, i) => ({ host: "127.0.0.1", port: 13776 + i, key: String(i).repeat(24), profiles: ["qa"], ...l }) as Listener),
  ],
});

test("allow and deny edit a scoped allowlist, deduplicated, never emptying it", () => {
  const config = managementAnd({ name: "share" });
  expect(allowProfiles(config, "share", ["dev", "qa", "dev"])).toEqual(["dev"]);
  expect(config.listeners[1].profiles).toEqual(["qa", "dev"]);
  expect(denyProfiles(config, "share", ["qa", "nope"])).toEqual(["qa"]);
  expect(config.listeners[1].profiles).toEqual(["dev"]);
  expect(() => denyProfiles(config, "share", ["dev"])).toThrow(/rech listener remove share/);
  expect(() => allowProfiles(config, "missing", ["qa"])).toThrow(/Unknown listener/);
});

test("the management listener cannot be edited, re-keyed, or narrowed", () => {
  const config = managementAnd({ name: "share" });
  for (const edit of [() => allowProfiles(config, "local", ["qa"]), () => denyProfiles(config, "local", ["qa"]), () => rotateListenerKey(config, "local")])
    expect(edit).toThrow(/management listener/);
});

test("rotate-key replaces the key with a fresh valid one", () => {
  const config = managementAnd({ name: "share" });
  const before = config.listeners[1].key;
  const after = rotateListenerKey(config, "share");
  expect(after).not.toBe(before);
  expect(config.listeners[1].key).toBe(after);
  expect(() => validateListeners(config)).not.toThrow();
});

test("public URLs are plain http(s) bases, normalized with a trailing slash, and can be cleared", () => {
  expect(normalizePublicUrl("https://host.example.ts.net/rechrome")).toBe("https://host.example.ts.net/rechrome/");
  expect(normalizePublicUrl("http://proxy.lan:8080")).toBe("http://proxy.lan:8080/");
  for (const bad of ["ftp://x/", "https://KEY@host/", "https://host/?profile=qa", "https://host/#key=x", "not a url"])
    expect(() => normalizePublicUrl(bad)).toThrow();
  const config = managementAnd({ name: "share" });
  expect(setPublicUrl(config, "share", "https://h.ts.net/rechrome").publicUrl).toBe("https://h.ts.net/rechrome/");
  expect(validateListeners(JSON.parse(JSON.stringify(config))).listeners[1].publicUrl).toBe("https://h.ts.net/rechrome/");
  expect(setPublicUrl(config, "share", null).publicUrl).toBeUndefined();
  expect(() => validateListeners({ ...config, listeners: [{ ...config.listeners[1], publicUrl: "https://KEY@h/" }] })).toThrow();
});

const registry = {
  "work@example.com": { profileDir: "Profile 2" },
  "Profile 5": { profileDir: "Profile 5" },
  "personal": { profileDir: "Profile 5" },                                    // alias of Profile 5
  "team-dev": { profileDir: "team-dev" },
  "qa-box": { profileDir: "Default", userDataDir: "/managed/qa" },          // same folder name, other data dir
  "Default": { profileDir: "Default" },
};

test("canonical keys: one per Chrome profile, aliases collapse (email preferred), data dirs kept apart", () => {
  expect(canonicalProfileKeys(registry).sort()).toEqual(["Default", "Profile 5", "qa-box", "team-dev", "work@example.com"]);
  expect(canonicalProfileKeys({ "Profile 2": { profileDir: "Profile 2" }, "me@x.com": { profileDir: "Profile 2" } })).toEqual(["me@x.com"]);
  expect(canonicalProfileKeys({})).toEqual([]);
});

test("the host resolves what a client typed among the link's profiles only", () => {
  const allowed = ["work@example.com", "Profile 5", "team-dev"];
  const names = { "Profile 2": "Office", "Profile 5": "Personal" };
  const resolve = (s?: string) => resolveAllowedProfile(s, allowed, registry, names);
  expect(resolve("WORK@Example.com")).toBe("work@example.com");        // exact, case-insensitive
  expect(resolve("personal")).toBe("Profile 5");                   // alias → canonical key (one session)
  expect(resolve("profile 5")).toBe("Profile 5");               // folder
  expect(resolve("office")).toBe("work@example.com");               // Chrome display name
  expect(resolve("work")).toBe("work@example.com");                 // email part before @
  expect(resolve("team")).toBe("team-dev");                   // unique 3+ char prefix
  expect(() => resolve("sy")).toThrow(/not shared/);            // prefixes need 3+ characters
  expect(() => resolve("Default")).toThrow(/not shared by this link\. It shares: work@example.com, Profile 5, team-dev/);
  expect(() => resolve(undefined)).toThrow(/Pick a profile: this link shares/);
  expect(() => resolve(" ")).toThrow(/Pick a profile/);
  expect(() => resolveAllowedProfile("pro", ["Profile 5", "work@example.com"], registry, { "Profile 2": "Profile Work" })).toThrow(/several shared profiles/);
});

test("a managed profile's folder name doesn't borrow a real Chrome profile's display name", () => {
  expect(() => resolveAllowedProfile("Person 1", ["qa-box"], registry, { Default: "Person 1" })).toThrow(/not shared/);
  expect(resolveAllowedProfile("Person 1", ["Default"], registry, { Default: "Person 1" })).toBe("Default");
});

test("profile rm plans every alias, listener edits (dropping emptied ones), and only a managed data folder", () => {
  const reg = {
    "Profile 5": { profileDir: "Profile 5" }, personal: { profileDir: "Profile 5" },
    "me@x.com": { profileDir: "Profile 2" },
    qa: { profileDir: "qa", userDataDir: "/home/u/.rechrome/profiles/qa", loadExtension: "/ext" },
    odd: { profileDir: "odd", userDataDir: "/elsewhere/odd", loadExtension: "/ext" },
  };
  const ls = [
    { name: "local", host: "127.0.0.1", port: 1, key: "k".repeat(16), profiles: "*" as const },
    { name: "team", host: "127.0.0.1", port: 2, key: "t".repeat(16), profiles: ["me@x.com", "Profile 5"] },
    { name: "solo", host: "127.0.0.1", port: 3, key: "s".repeat(16), profiles: ["personal"] },
  ];
  expect(planProfileRemoval("personal", reg, ls, "/home/u/.rechrome/profiles")).toEqual({
    keys: ["Profile 5", "personal"],
    listeners: [{ name: "team", remove: ["Profile 5"], drop: false }, { name: "solo", remove: ["personal"], drop: true }],
  });
  expect(planProfileRemoval("qa", reg, ls, "/home/u/.rechrome/profiles/").dataDir).toBe("/home/u/.rechrome/profiles/qa");
  expect(planProfileRemoval("odd", reg, ls, "/home/u/.rechrome/profiles").dataDir).toBeUndefined();   // outside rech's folder: never deleted
  expect(planProfileRemoval("me@x.com", reg, ls, "/home/u/.rechrome/profiles").dataDir).toBeUndefined(); // real Chrome profile
  expect(() => planProfileRemoval("nope", reg, ls, "/x")).toThrow(/not a registered profile/);
});

test("page eval is opt-in and preserves all scoped escape-route checks", () => {
  const enabled: Listener = { ...listener, eval: true };
  for (const mode of [listener, { ...listener, eval: false }])
    expect(() => authorizeProfileRequest(mode, request(["eval", "() => document.title"]))).toThrow(/Command is unavailable/);
  expect(authorizeProfileRequest(enabled, request(["eval", "() => document.title"]))).toBe("qa");
  expect(authorizeProfileRequest(enabled, request(["eval", "element => element.textContent", "e1"]))).toBe("qa");
  for (const args of [
    ["run-code", "async page => {}"], ["cdp", "Emulation.setEmulatedMedia"], ["kill-all"],
    ["audio", "install", "https://example.test/live"], ["audio", "status"], ["audio", "feed"],
    ["open", "--profile", "/other"], ["open", "file:///review-only"], ["open", "chrome://settings"],
    ["eval", "() => 1", "--filename=/tmp/review-only"],
    ["screenshot", "--filename", "/tmp/review-only"], ["tab-list", "--session=other"],
    ["-s=one", "-s=two", "eval", "() => 1"], ["upload", "/review-only"],
  ]) expect(() => authorizeProfileRequest(enabled, request(args))).toThrow();
  expect(() => authorizeProfileRequest(enabled, { ...request(["eval", "() => 1"]), identity: { key: "/worktree", profile: "other" } })).toThrow(/Profile is not allowed/);
  expect(() => authorizeProfileRequest(enabled, { ...request(["eval", "() => 1"]), env: { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "other" } })).toThrow(/Profile override/);
  expect(() => authorizeProfileRequest(enabled, { ...request(["eval", "() => 1"]), upload: {} })).toThrow(/Unexpected upload/);
  for (const cmd of ["read-secret", "read-cookie", "read-storage", "read-headers"])
    expect(() => authorizeProfileRequest(enabled, request([cmd]))).toThrow(/off on listener/);
  expect(() => authorizeProfileRequest({ ...enabled, uploads: false }, { ...request(["upload"]), upload: {} })).toThrow(/Uploads are off/);
});

test("eval grant must be a boolean", () => {
  for (const value of ["true", 1, null])
    expect(() => validateListeners({ version: 1, listeners: [{ ...listener, eval: value }] })).toThrow(/eval must be true or false/);
});

test("fetch is opt-in, http(s) only, and keeps every scoped escape-route check", () => {
  const enabled: Listener = { ...listener, fetch: true };
  // Off by default and when explicitly false.
  for (const mode of [listener, { ...listener, fetch: false }])
    expect(() => authorizeProfileRequest(mode, request(["fetch", "https://example.com/a.pdf"]))).toThrow(/fetch is off on listener/);
  // On: an http(s) URL is accepted; its origin check happens later in the fetch tool.
  expect(authorizeProfileRequest(enabled, request(["fetch", "https://example.com/a.pdf"]))).toBe("qa");
  expect(authorizeProfileRequest(enabled, request(["-s=qa1", "fetch", "http://example.com/x"]))).toBe("qa");
  // A non-http(s) URL or a missing URL is refused.
  for (const args of [["fetch"], ["fetch", "file:///etc/passwd"], ["fetch", "ftp://h/x"], ["fetch", "about:blank"]])
    expect(() => authorizeProfileRequest(enabled, request(args))).toThrow(/Scoped fetch requires an HTTP\(S\) URL/);
  // The caller cannot slip in option overrides (e.g. --any-origin or --filename to escape the dir).
  for (const args of [["fetch", "https://example.com/x", "--any-origin"], ["fetch", "https://example.com/x", "--filename=/tmp/escape"]])
    expect(() => authorizeProfileRequest(enabled, request(args))).toThrow(/option overrides/);
  expect(() => authorizeProfileRequest(enabled, { ...request(["fetch", "https://example.com/x"]), identity: { key: "/worktree", profile: "other" } })).toThrow(/Profile is not allowed/);
});

test("pdf is opt-in on scoped listeners", () => {
  const enabled: Listener = { ...listener, pdf: true };
  for (const mode of [listener, { ...listener, pdf: false }])
    expect(() => authorizeProfileRequest(mode, request(["pdf"]))).toThrow(/pdf is off on listener/);
  expect(authorizeProfileRequest(enabled, request(["pdf"]))).toBe("qa");
  // Like every scoped command, pdf takes no option overrides (no caller-chosen output path); the
  // forwarded file keeps a safe auto-name.
  expect(() => authorizeProfileRequest(enabled, request(["pdf", "--filename=out.pdf"]))).toThrow(/option overrides/);
  // Granting pdf does not open fetch (or vice versa).
  expect(() => authorizeProfileRequest(enabled, request(["fetch", "https://example.com/x"]))).toThrow(/fetch is off/);
  expect(() => authorizeProfileRequest({ ...listener, fetch: true }, request(["pdf"]))).toThrow(/pdf is off/);
});

test("fetch, fetchAnyOrigin and pdf grants must be booleans", () => {
  for (const field of ["fetch", "fetchAnyOrigin", "pdf"] as const)
    for (const value of ["true", 1, null])
      expect(() => validateListeners({ version: 1, listeners: [{ ...listener, [field]: value }] })).toThrow(new RegExp(`${field} must be true or false`));
});
