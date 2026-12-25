import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { adminEvents, appendAudit, auditArgs, linesBackward, maskAddresses, maskUrl, pageUrlOf, parseAuditQuery, readAudit, shareEvents, transportOf, whyOf, AUDIT_MAX_BYTES } from "./audit.ts";
import { createShare, redeemInvite, updateShares, type ShareConfig } from "./shares.ts";
import { createGrant, emptyAdmin, redeemGrant, updateAdmin } from "./admin.ts";
import { bearerOf, newToken } from "./secret.ts";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "rech-audit-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test("typed text never survives: fill, type, cookie/storage values, dialog text and unknown option values become a length", () => {
  const cases: [string[], string[], string][] = [
    [["fill", "e5", "hunter2-password", "--submit"], ["fill", "e5", "[typed: 16 chars]", "--submit"], "hunter2-password"],
    [["type", "my secret words"], ["type", "[typed: 15 chars]"], "my secret words"],
    [["cookie-set", "sid", "abc123def"], ["cookie-set", "sid", "[typed: 9 chars]"], "abc123def"],
    [["localstorage-set", "token", "s3cr3t-value"], ["localstorage-set", "token", "[typed: 12 chars]"], "s3cr3t-value"],
    [["sessionstorage-set", "k", "v4lue"], ["sessionstorage-set", "k", "[typed: 5 chars]"], "v4lue"],
    [["dialog-accept", "prompt answer"], ["dialog-accept", "[typed: 13 chars]"], "prompt answer"],
    [["route", "**/api", "--body={\"pw\":\"zzz\"}"], ["route", "**/api", "--body=[typed: 12 chars]"], "zzz"],
    [["drop", "e4", "--data=text/plain=hello there"], ["drop", "e4", "--data=[typed: 22 chars]"], "hello there"],
  ];
  for (const [input, shown, secret] of cases) {
    const r = auditArgs(input);
    expect(r.args).toEqual(shown);
    expect(JSON.stringify(r.args)).not.toContain(secret);
    expect(r.typedValues.join("\n")).toContain(secret);
  }
  // Unicode is counted in characters, not UTF-16 units.
  expect(auditArgs(["type", "パスワード🔑"]).args[1]).toBe("[typed: 6 chars]");
});

test("non-secret arguments stay readable: refs, keys, safe options; URLs lose query values, fragments and userinfo", () => {
  expect(auditArgs(["click", "e15"]).args).toEqual(["click", "e15"]);
  expect(auditArgs(["press", "Enter"]).args).toEqual(["press", "Enter"]);
  expect(auditArgs(["screenshot", "--full-page", "--filename=page.png"]).args).toEqual(["screenshot", "--full-page", "--filename=page.png"]);
  expect(auditArgs(["read-secret", "e3", "--allow-domain=login.example.com"]).args).toEqual(["read-secret", "e3", "--allow-domain=login.example.com"]);
  expect(auditArgs(["read-storage", "local", "auth", "--goto=https://app.example.com/x?code=SECRET123"]).args).toEqual(["read-storage", "local", "auth", "--goto=https://app.example.com/x?code=…"]);
  expect(auditArgs(["open", "https://user:pw@example.com/cb?code=abc&state=xyz#access_token=t0k"]).args).toEqual(["open", "https://…@example.com/cb?code=…&state=…#…"]);
  expect(auditArgs(["goto", "https://www.example.com/search?q="]).args).toEqual(["goto", "https://www.example.com/search?q="]);
  const code = "() => " + "x".repeat(800);
  const shown = auditArgs(["eval", code]).args[1]!;
  expect(shown.length).toBeLessThan(510);
  expect(shown.startsWith("() => x")).toBe(true);
  expect(maskUrl("about:blank")).toBe("about:blank");
  expect(maskUrl("https://example.com/a/b")).toBe("https://example.com/a/b");
  expect(maskUrl("https://example.com/?flag")).toBe("https://example.com/?…");
});

test("addresses inside a text are masked, with or without their scheme; the text around them stays", () => {
  // Long unbroken text: the daemon answers nothing else while it masks. It took seconds.
  const long = "a-".repeat(100_000), from = performance.now();
  expect(maskAddresses(long)).toBe(long);
  expect(maskUrl(`https://u:pw@a.test/${long}`)).toBe(`https://…@a.test/${long}`);
  expect(performance.now() - from).toBeLessThan(500);
  expect(maskAddresses('Cannot access "https://u:pw@example.com/a?token=abc#frag" now')).toBe('Cannot access "https://…@example.com/a?token=…#…" now');
  expect(maskAddresses("example.com/cb?code=abc&state=def#access_token=ghi")).toBe("example.com/cb?code=…&state=…#access_token=…");
  expect(maskAddresses("What? 1 + 1 = 2; a = b & c")).toBe("What? 1 + 1 = 2; a = b & c");
});

test("the page URL comes from the CLI's own ### Page section, masked", () => {
  const out = "### Ran Playwright code\n```js\nawait page.goto('x')\n```\n### Page\n- Page URL: https://example.com/inbox?token=abc\n- Page Title: Inbox\n### Snapshot\n";
  expect(pageUrlOf(out)).toBe("https://example.com/inbox?token=…");
  expect(pageUrlOf("no page here")).toBeUndefined();
});

test("whyOf picks the line that says why, not a heading", () => {
  expect(whyOf("### Error\nError: Ref e9 not found in the current page snapshot.\n")).toBe("Ref e9 not found in the current page snapshot.");
  expect(whyOf("[rech] Profile is not allowed on this listener\n")).toBe("Profile is not allowed on this listener");
  expect(whyOf("\n\n")).toBeUndefined();
});

test("transport: WebRTC, tailnet, a proxy or tailscale serve in front of loopback, loopback, LAN", () => {
  const h = (o: Record<string, string> = {}) => new Headers(o);
  expect(transportOf("webrtc", undefined)).toBe("webrtc");
  expect(transportOf("0.0.0.0", "100.101.102.103", h())).toBe("tailscale");
  expect(transportOf("::", "fd7a:115c:a1e0::1", h())).toBe("tailscale");
  expect(transportOf("127.0.0.1", "127.0.0.1", h())).toBe("loopback");
  expect(transportOf("127.0.0.1", "::ffff:127.0.0.1", h())).toBe("loopback");
  expect(transportOf("127.0.0.1", "127.0.0.1", h({ "tailscale-user-login": "you@example.com" }))).toBe("tailscale");
  expect(transportOf("127.0.0.1", "127.0.0.1", h({ "x-forwarded-for": "203.0.113.9" }))).toBe("proxy");
  expect(transportOf("0.0.0.0", "192.168.1.20", h())).toBe("lan");
  expect(transportOf("127.0.0.1", undefined)).toBe("loopback");
});

test("appendAudit: owner-only file, append-only lines, and no secret gets in even when a caller passes one", () => {
  const path = join(tmp(), ".rechrome", "audit.jsonl");
  const token = newToken("device");
  const known = "known-filled-value-123";
  appendAudit({ kind: "command", cmd: "open", args: ["https://example.com/"], result: "ok" }, { path });
  appendAudit({
    kind: "command", cmd: "eval", result: "error",
    // A careless caller: rech1_ token, its bearer, a known filled value and an API key in free text.
    args: [`() => fetch('/x', { headers: { authorization: '${bearerOf(token)}' } }) // ${token}`],
    reason: `failed with ${known} and sk-ant-api03-${"A1b2C3d4".repeat(6)}`,
  }, { path, mask: s => s.replaceAll(known, "***") });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const text = readFileSync(path, "utf8");
  for (const secret of [token, bearerOf(token), known, "sk-ant-api03-"]) expect(text).not.toContain(secret);
  expect(text).toContain("[redacted:rech-token]");
  expect(text).toContain("[redacted:rech-bearer]");
  const lines = text.trim().split("\n").map(l => JSON.parse(l));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatchObject({ kind: "command", cmd: "open", result: "ok" });
  expect(lines[0].id).toMatch(/^[0-9a-f]{12}$/);
  expect(typeof lines[0].t).toBe("number");
  // A file that was looser keeps being tightened.
  const other = join(tmp(), "audit.jsonl");
  writeFileSync(other, "", { mode: 0o644 });
  appendAudit({ kind: "admin", event: "api" }, { path: other });
  expect(statSync(other).mode & 0o777).toBe(0o600);
});

test("appendAudit never throws; it reports why", () => {
  const dir = tmp();
  writeFileSync(join(dir, "blocker"), "a file, not a directory");
  let error: unknown;
  expect(appendAudit({ kind: "command" }, { path: join(dir, "blocker", "audit.jsonl"), onError: e => { error = e; } })).toBeUndefined();
  expect(String(error)).toContain("blocker");
});

test("readAudit: newest first, filters, since/before paging, and rotated files", () => {
  const path = join(tmp(), "audit.jsonl");
  const t0 = Date.now() - 10_000;
  for (let i = 0; i < 30; i++) appendAudit({
    t: t0 + i * 100, kind: i % 10 === 9 ? "share" : "command", cmd: `c${i}`, profile: i % 2 ? "b@example.com" : "a@example.com",
    ...(i % 3 === 0 ? { share: { id: "s1", label: "alice" }, device: { id: "d1", name: "laptop" } } : {}),
    result: i % 5 === 0 ? "refused" : "ok",
  }, { path });
  const all = readAudit({ limit: 1000 }, { path });
  expect(all.entries).toHaveLength(30);
  expect(all.entries[0]!.cmd).toBe("c29");
  expect(all.more).toBe(false);
  const page = readAudit({ limit: 10 }, { path });
  expect(page.entries.map(e => e.cmd)).toEqual(Array.from({ length: 10 }, (_, i) => `c${29 - i}`));
  expect(page.more).toBe(true);
  const next = readAudit({ limit: 10, before: page.entries.at(-1)!.t }, { path });
  expect(next.entries[0]!.cmd).toBe("c19");
  expect(readAudit({ share: "alice" }, { path }).entries.map(e => e.cmd)).toEqual(["c27", "c24", "c21", "c18", "c15", "c12", "c9", "c6", "c3", "c0"]);
  expect(readAudit({ share: "s1", device: "d1", profile: "a@example.com" }, { path }).entries.map(e => e.cmd)).toEqual(["c24", "c18", "c12", "c6", "c0"]);
  expect(readAudit({ kind: "share" }, { path }).entries.map(e => e.cmd)).toEqual(["c29", "c19", "c9"]);
  expect(readAudit({ result: "refused", limit: 2 }, { path })).toMatchObject({ entries: [{ cmd: "c25" }, { cmd: "c20" }], more: true });
  expect(readAudit({ since: t0 + 2700 }, { path }).entries.map(e => e.cmd)).toEqual(["c29", "c28", "c27"]);
  // Rotated files are read after the live one; a torn line is skipped.
  writeFileSync(join(path, "..", "audit.1.jsonl"), JSON.stringify({ id: "old1", t: t0 - 5000, kind: "command", cmd: "older" }) + "\n{\"torn\n");
  expect(readAudit({ limit: 1000 }, { path }).entries.at(-1)!.cmd).toBe("older");
  // Past the age cap: not served.
  writeFileSync(join(path, "..", "audit.2.jsonl"), JSON.stringify({ id: "ancient", t: t0 - 200 * 86_400_000, kind: "command", cmd: "ancient" }) + "\n");
  expect(readAudit({ limit: 1000 }, { path }).entries.some(e => e.cmd === "ancient")).toBe(false);
  expect(() => parseAuditQuery(new URLSearchParams("since=soon"))).toThrow("since must be a number");
  expect(parseAuditQuery(new URLSearchParams("share=alice&limit=5"))).toMatchObject({ share: "alice", limit: 5 });
});

test("the size cap rotates the live file and keeps a bounded number of old ones", () => {
  const dir = tmp();
  const path = join(dir, "audit.jsonl");
  writeFileSync(path, "x".repeat(AUDIT_MAX_BYTES) + "\n", { mode: 0o600 });
  appendAudit({ kind: "command", cmd: "after-rotation" }, { path });
  expect(existsSync(join(dir, "audit.1.jsonl"))).toBe(true);
  expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  for (let i = 0; i < 6; i++) { writeFileSync(path, "y".repeat(AUDIT_MAX_BYTES) + "\n"); appendAudit({ kind: "command" }, { path }); }
  expect(existsSync(join(dir, "audit.3.jsonl"))).toBe(true);
  expect(existsSync(join(dir, "audit.4.jsonl"))).toBe(false);
});

test("linesBackward handles lines across chunk boundaries and multi-byte text", () => {
  const path = join(tmp(), "lines.txt");
  const lines = Array.from({ length: 50 }, (_, i) => `${i}:${"é".repeat(i)}🔑`);
  writeFileSync(path, lines.join("\n") + "\n");
  expect([...linesBackward(path, 7)]).toEqual([...lines].reverse());
});

test("shares.json changes become lifecycle events, with who made them, and never a token", async () => {
  const dir = tmp();
  const path = join(dir, "shares.json");
  const share = await updateShares(c => createShare(c, { label: "alice", profiles: ["a@example.com"], via: ["lan"], approve: true }), path);
  const device = await updateShares(c => redeemInvite(c, share.id, "laptop"), path, { by: { kind: "invite" }, extra: { transport: "lan", listener: "lan" } });
  await updateShares(c => { c.shares[0]!.devices[0]!.approved = true; }, path, { by: { kind: "settings" } });
  await updateShares(c => { c.shares[0]!.invite = newToken("invite"); }, path, { by: { kind: "admin", id: "g1", label: "phone", name: "Safari" } });
  await updateShares(c => { c.shares[0]!.devices[0]!.lastSeen = Date.now(); }, path); // device use: not an event
  await updateShares(c => { c.shares[0]!.expiresAt = Date.UTC(2030, 0, 1); }, path);
  await updateShares(c => { c.shares[0]!.devices = []; }, path);
  await updateShares(c => { c.shares[0]!.revokedAt = Date.now(); }, path);
  await updateShares(c => { c.shares = []; }, path);
  const text = readFileSync(join(dir, "audit.jsonl"), "utf8");
  const events = text.trim().split("\n").map(l => JSON.parse(l));
  expect(events.map(e => e.event)).toEqual(["created", "redeemed", "approved", "rotated", "renewed", "device-removed", "revoked", "deleted"]);
  expect(events[0]).toMatchObject({ kind: "share", share: { id: share.id, label: "alice" }, by: { kind: "terminal" } });
  expect(events[1]).toMatchObject({ device: { id: device.id, name: "laptop" }, by: { kind: "invite" }, transport: "lan", detail: "device added, waiting for approval" });
  expect(events[2]).toMatchObject({ by: { kind: "settings" } });
  expect(events[3]).toMatchObject({ by: { kind: "admin", label: "phone", name: "Safari" } });
  expect(events[4].detail).toBe("expires 2030-01-01");
  expect(statSync(join(dir, "audit.jsonl")).mode & 0o777).toBe(0o600);
  for (const secret of [share.invite, device.token]) expect(text).not.toContain(secret);
  expect(text).not.toContain("rech1_");
});

test("admin.json changes become events: link made, opened, revoked, deleted; transports", async () => {
  const dir = tmp();
  const path = join(dir, "admin.json");
  const grant = await updateAdmin(c => { c.transports.push({ name: "local", kind: "http", host: "127.0.0.1", port: 9 }); return createGrant(c, { label: "phone" }); }, path);
  const opened = await updateAdmin(c => redeemGrant(c, grant.id, "Safari on a phone"), path, { by: { kind: "invite" } });
  await updateAdmin(c => { c.grants[0]!.revokedAt = Date.now(); }, path);
  await updateAdmin(c => { c.grants = []; c.transports = []; }, path);
  const text = readFileSync(join(dir, "audit.jsonl"), "utf8");
  const events = text.trim().split("\n").map(l => JSON.parse(l));
  expect(events.map(e => e.event)).toEqual(["link-created", "transport-added", "link-opened", "link-revoked", "link-deleted", "transport-removed"]);
  expect(events[2]).toMatchObject({ admin: { id: grant.id, label: "phone", name: "Safari on a phone" }, by: { kind: "invite" } });
  for (const secret of [grant.invite, opened.token]) expect(text).not.toContain(secret);
});

test("diffs are pure: nothing changed, nothing recorded", () => {
  const config: ShareConfig = { version: 1, shares: [] };
  createShare(config, { label: "x", profiles: ["p"], via: ["lan"] });
  expect(shareEvents(structuredClone(config), config)).toEqual([]);
  const admin = emptyAdmin();
  expect(adminEvents(structuredClone(admin), admin)).toEqual([]);
});

test("what an address or a title holds stays out: path parameters, a second address, one base64 value", () => {
  for (const [url, shown] of [
    ["https://a.test/shop/cart.do;jsessionid=SECRET?item=5", "https://a.test/shop/cart.do;jsessionid=…?item=…"],
    ["https://a.test/a;x=SECRET;y=SECRET/b", "https://a.test/a;x=…;y=…/b"],
    ["view-source:https://user:SECRET@a.test/x", "view-source:https://…@a.test/x"],
    ["https://p.test/https://user:SECRET@a.test/x", "https://p.test/https://…@a.test/x"],
    ["https://a.test/confirm?U0VDUkVUU0VDUkVU==", "https://a.test/confirm?…"],
    ["https://a.test/@user/b?q=", "https://a.test/@user/b?q="],
  ]) expect(maskUrl(url!)).toBe(shown!);
  for (const [text, shown] of [
    ["java - What does i&1==0 mean? - Stack Overflow", "java - What does i&1==0 mean? - Stack Overflow"],
    ["S&P500=high", "S&P500=high"],
    ["at login?code=SECRET now", "at login?code=… now"], ["a=1&code=SECRET", "a=1&code=…"], ["?code=SECRET", "?code=…"],
  ]) expect(maskAddresses(text!)).toBe(shown!);
});
