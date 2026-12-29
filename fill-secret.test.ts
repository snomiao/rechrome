import { describe, expect, test } from "bun:test";
import {
  SecretMasker, base32Decode, buildFillCode, daemonSessionSockets, domainGlobToRegExp, fillSecretWireArgs, hostAllowed,
  hasSnapshot, maskPasswordLines, parseScanResult, withholdSnapshots, showsPage,
  parseDotenv, parseFillSecretArgs, parseFillSecretWire, readSecretSource, sessionSocketCandidates, totpCode, totpWaitMs,
} from "./fill-secret.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { authorizeProfileRequest } from "./listeners.ts";

// RFC 6238 appendix B, SHA1 seed "12345678901234567890".
const RFC_SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("totp", () => {
  test("matches the RFC 6238 SHA1 test vectors", () => {
    expect(totpCode(RFC_SEED, 59_000, { digits: 8 })).toBe("94287082");
    expect(totpCode(RFC_SEED, 1111111109_000, { digits: 8 })).toBe("07081804");
    expect(totpCode(RFC_SEED, 1234567890_000, { digits: 8 })).toBe("89005924");
    expect(totpCode(RFC_SEED, 20000000000_000, { digits: 8 })).toBe("65353130");
    expect(totpCode(RFC_SEED, 59_000)).toBe("287082"); // default: 6 digits
  });
  test("accepts lowercase, spaced, padded seeds", () => {
    expect(totpCode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq==", 59_000)).toBe("287082");
  });
  test("rejects a non-base32 seed without quoting it", () => {
    expect(() => base32Decode("NOT-A-SEED!1")).toThrow("TOTP seed is not valid base32");
    try { base32Decode("SECRET!VALUE"); } catch (e) { expect(String(e)).not.toContain("SECRET"); }
  });
  test("waits for the next window only when the current code is about to expire", () => {
    expect(totpWaitMs(10_000)).toBe(0);
    expect(totpWaitMs(27_000)).toBe(3_050);
  });
});

describe("parseFillSecretArgs", () => {
  test("reads each source form", () => {
    expect(parseFillSecretArgs(["e5", "--from-env", "PW"])).toMatchObject({ ref: "e5", source: { kind: "env", name: "PW" }, totp: false });
    expect(parseFillSecretArgs(["e5", "--totp-from-env=SEED", "--env-file", "/x/.env"])).toMatchObject({ totp: true, source: { kind: "env", name: "SEED", envFile: "/x/.env" } });
    expect(parseFillSecretArgs(["--from-stdin", "e5", "--submit", "--allow-domain", "*.a.com,b.com"])).toMatchObject({ source: { kind: "stdin" }, submit: true, allowDomains: ["*.a.com", "b.com"] });
  });
  test("refuses a secret typed as an argument, without echoing it", () => {
    let message = "";
    try { parseFillSecretArgs(["e5", "hunter2-CANARY"]); } catch (e) { message = String(e); }
    expect(message).toContain("never as an argument");
    expect(message).not.toContain("hunter2-CANARY");
  });
  test("needs exactly one source and a valid var name", () => {
    expect(() => parseFillSecretArgs(["e5"])).toThrow("needs --from-env");
    expect(() => parseFillSecretArgs(["e5", "--from-env", "A", "--from-stdin"])).toThrow("exactly one");
    expect(() => parseFillSecretArgs(["e5", "--from-env", "not a var"])).toThrow("not an environment variable");
    expect(() => parseFillSecretArgs(["e5", "--from-stdin", "--env-file", "x"])).toThrow("--env-file goes with");
    // An explicitly empty guard (an unset shell var) must not silently become "no guard".
    expect(() => parseFillSecretArgs(["e5", "--from-stdin", "--allow-domain", ""])).toThrow("empty host");
    expect(() => parseFillSecretArgs(["e5", "--from-stdin", "--allow-domain=,"])).toThrow("empty host");
  });
  test("the wire args carry the ref and flags, never the var name or value", () => {
    const req = parseFillSecretArgs(["e5", "--from-env", "SITE_PASSWORD", "--allow-domain", "*.app.example.com", "--submit"]);
    expect(fillSecretWireArgs(req)).toEqual(["fill-secret", "e5", "--allow-domain=*.app.example.com", "--submit"]);
    expect(parseFillSecretWire(fillSecretWireArgs(req))).toEqual({ ref: "e5", allowDomains: ["*.app.example.com"], submit: true, totp: false });
    expect(() => parseFillSecretWire(["fill-secret", "e5", "leaked-value"])).toThrow("(positional)");
    const totp = parseFillSecretArgs(["e5", "--totp-from-env", "SEED"]);
    expect(fillSecretWireArgs(totp)).toEqual(["fill-secret", "e5", "--totp"]);
    expect(parseFillSecretWire(fillSecretWireArgs(totp)).totp).toBe(true);
  });
});

describe("readSecretSource", () => {
  test("env, env file and stdin", async () => {
    expect(await readSecretSource({ kind: "env", name: "X" }, { X: "v1" })).toBe("v1");
    await expect(readSecretSource({ kind: "env", name: "X" }, {})).rejects.toThrow("X is not set");
    expect(await readSecretSource({ kind: "stdin" }, {}, async () => "v2\nrest\n")).toBe("v2");
    const path = `${process.env.TMPDIR || "/tmp"}/fill-secret-test-${process.pid}.env`;
    await Bun.write(path, "# c\nexport A='q v'\nB=\"x\\\"y\" \nC=plain # note\n");
    try {
      expect(await readSecretSource({ kind: "env", name: "B", envFile: path }, {})).toBe('x"y');
    } finally { await Bun.file(path).delete(); }
  });
  test("parseDotenv", () => {
    expect(parseDotenv("export A='q v'\nB=\"x\\\"y\"\nC=plain # note\nbad line\n")).toEqual({ A: "q v", B: 'x"y', C: "plain" });
  });
});

describe("--allow-domain guard", () => {
  test("accepts matching hosts", () => {
    expect(hostAllowed("team.app.example.com", ["*.app.example.com"])).toBe(true);
    expect(hostAllowed("a.b.app.example.com", ["*.app.example.com"])).toBe(true);
    expect(hostAllowed("LOGIN.example.com", ["login.example.com"])).toBe(true);
    expect(hostAllowed("anything.example", [])).toBe(true);
  });
  test("rejects look-alikes", () => {
    expect(hostAllowed("app.example.com", ["*.app.example.com"])).toBe(false); // apex
    expect(hostAllowed("evil-app.example.com", ["*.app.example.com"])).toBe(false);
    expect(hostAllowed("x.app.example.com.evil.com", ["*.app.example.com"])).toBe(false);
    expect(hostAllowed("loginxexample.com", ["login.example.com"])).toBe(false);
  });
  test("rejects malformed globs", () => {
    expect(() => domainGlobToRegExp("*")).toThrow();
    expect(() => domainGlobToRegExp("a.*.com")).toThrow();
    expect(() => domainGlobToRegExp("https://a.com")).toThrow();
  });
  test("the generated code embeds the guard", () => {
    const code = buildFillCode("e5", "v", ["*.a.com"], false);
    expect(code).toContain("fill-secret refused");
    expect(code).toContain('page.locator("aria-ref=e5").elementHandle(');
    expect(code).toContain("e.ownerDocument.location.hostname"); // the field's own frame, not the top page
    expect(buildFillCode("#pw", "v", [], true)).toContain('page.locator("#pw")');
  });
});

describe("sessionSocketCandidates", () => {
  test("matches exactly this session, never another client's sub-session with the same suffix", () => {
    const dir = mkdtempSync(join(tmpdir(), "rech-sock-"));
    try {
      for (const n of ["0123456789abcdef-aaaaaaaa.sock", "0123456789abcdef-bbbbbbbb-aaaaaaaa.sock", "aaaaaaaa.sock", "xx-aaaaaaaa.sock", "0123456789abcdef-aaaaaaaa-x.sock"]) writeFileSync(join(dir, n), "");
      expect(sessionSocketCandidates(dir, "aaaaaaaa").map(p => p.slice(dir.length + 1)).sort()).toEqual(["0123456789abcdef-aaaaaaaa.sock", "aaaaaaaa.sock"]);
      expect(sessionSocketCandidates(dir, "bbbbbbbb-aaaaaaaa").map(p => p.slice(dir.length + 1))).toEqual(["0123456789abcdef-bbbbbbbb-aaaaaaaa.sock"]);
    } finally { rmSync(dir, { recursive: true }); }
  });
  test("reads named pipe / socket paths from cliDaemon .session files (Windows daemon support)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rech-daemon-sess-"));
    try {
      const hashDir = join(dir, "0123456789abcdef");
      mkdirSync(hashDir, { recursive: true });
      writeFileSync(join(hashDir, "aaaaaaaa.session"), JSON.stringify({ name: "aaaaaaaa", socketPath: "\\\\.\\pipe\\pw-c509fc7f-cli-0123456789abcdef-aaaaaaaa" }));
      writeFileSync(join(hashDir, "bbbbbbbb-aaaaaaaa.session"), JSON.stringify({ name: "bbbbbbbb-aaaaaaaa", socketPath: "\\\\.\\pipe\\pw-c509fc7f-cli-0123456789abcdef-bbbbbbbb-aaaaaaaa" }));
      expect(daemonSessionSockets("aaaaaaaa", { PLAYWRIGHT_DAEMON_SESSION_DIR: dir })).toEqual(["\\\\.\\pipe\\pw-c509fc7f-cli-0123456789abcdef-aaaaaaaa"]);
    } finally { rmSync(dir, { recursive: true }); }
  });
});

describe("SecretMasker", () => {
  test("masks raw and JS-literal spellings until the TTL ends", () => {
    let now = 0;
    const m = new SecretMasker(1000, () => now);
    expect(m.active).toBe(false);
    m.add('pa"ssw');
    expect(m.mask(`fill("pa\\"ssw") and pa"ssw`)).toBe(`fill("***") and ***`);
    now = 1001;
    expect(m.active).toBe(false);
    expect(m.mask('pa"ssw')).toBe('pa"ssw');
    m.add("pw-forever", Infinity);
    now = 10 ** 12;
    expect(m.mask("x pw-forever")).toBe("x ***");
  });
  test("hands all of it on to the next daemon, sealed", () => {
    let now = 0;
    const [old, next] = [new SecretMasker(1000, () => now), new SecretMasker(1000, () => now)];
    old.add("for a while");
    old.add("for ever", Infinity);
    const { key, sealed, isCurrent } = old.seal();
    expect(Buffer.from(sealed, "base64").toString("latin1")).not.toContain("for ever");
    expect(() => next.unseal(old.seal().key, sealed)).toThrow();
    next.unseal(key, sealed);
    expect(next.mask("for a while, for ever")).toBe("***, ***");
    now = 1001;
    expect(next.mask("for a while, for ever")).toBe("for a while, ***");
    expect(isCurrent()).toBe(true);
    expect(old.add("short")).toBe(false); // too short to be masked
    expect(isCurrent()).toBe(true);
    expect(old.add("one more")).toBe(true);
    expect(isCurrent()).toBe(false);
  });
  test("hides what the next daemon learns by itself, and nobody has to keep it", () => {
    const [old, next] = [new SecretMasker(), new SecretMasker()];
    const { isCurrent } = old.seal();
    for (const value of ["a-token", "short", undefined]) old.hide(value);
    expect(old.mask("a-token-1, short")).toBe("***-1, short");
    expect([old.active, isCurrent()]).toEqual([false, true]);
    const { key, sealed } = old.seal();
    next.unseal(key, sealed);
    expect(next.mask("a-token")).toBe("a-token");
  });
});

describe("profile-scoped listener", () => {
  const listener = { name: "s", host: "127.0.0.1", port: 1, key: "k".repeat(24), profiles: ["p"], prefix: "/" } as any;
  const body = (args: string[]) => ({ identity: { key: "/w", profile: "p" }, args });
  test("allows fill-secret with its own flags only", () => {
    expect(authorizeProfileRequest(listener, body(["fill-secret", "e5", "--allow-domain=*.a.com", "--submit", "--totp"]))).toBe("p");
    expect(() => authorizeProfileRequest(listener, body(["fill-secret", "e5", "--filename=/etc/passwd"]))).toThrow("option overrides");
    expect(() => authorizeProfileRequest(listener, body(["fill", "e5", "--allow-domain=x.com"]))).toThrow("option overrides");
  });
});

describe("password fields in snapshots", () => {
  test("masks password-labelled textbox values, leaves the rest", () => {
    const yaml = [
      '    - textbox "パスワード" [ref=e12]: hunter2',
      '- textbox "Password" [active] [ref=e6]: p:a"ss',
      '- textbox "Enter PIN" [ref=e9]: 1234',
      '- textbox "Username" [ref=e4]: alice',
      '- textbox "Spinner speed" [ref=e1]: 3',
      '- textbox "Password" [ref=e7]',
    ].join("\n");
    expect(maskPasswordLines(yaml).split("\n")).toEqual([
      '    - textbox "パスワード" [ref=e12]: ***',
      '- textbox "Password" [active] [ref=e6]: ***',
      '- textbox "Enter PIN" [ref=e9]: ***',
      '- textbox "Username" [ref=e4]: alice',
      '- textbox "Spinner speed" [ref=e1]: 3',
      '- textbox "Password" [ref=e7]',
    ]);
  });
  test("parses the scan result in json and legacy text form", () => {
    expect(parseScanResult(JSON.stringify({ result: JSON.stringify({ values: ["a", "", "b"], failedFrames: 0 }) }))).toEqual({ values: ["a", "b"], failedFrames: 0 });
    expect(parseScanResult('### Result\n{"values":["x"],"failedFrames":1}\n### Ran Playwright code')).toEqual({ values: ["x"], failedFrames: 1 });
    expect(() => parseScanResult("garbage")).toThrow();
    expect(() => parseScanResult(JSON.stringify({ result: "[\"old-shape\"]" }))).toThrow();
  });
  test("withholds inline snapshots it could not check", () => {
    const out = "### Page\n- Page URL: x\n### Snapshot\n```yaml\n- textbox \"Secret\" [ref=e1]: leak\n```\n### Events\n- e";
    const w = withholdSnapshots(out, "could not check it");
    expect(w).not.toContain("leak");
    expect(w).toContain("### Page");
    expect(w).toContain("### Events");
    expect(w).toContain("snapshot withheld");
  });
  test("withholds every kind of snapshot section, and answers that are nothing else", () => {
    const out = '### Snapshot r3\n- [Snapshot](a.yml): full page snapshot\n### Snapshot changes since r2\n```diff\n+ - textbox "A" [ref=e1]: leak\n```\n### Events\n- e';
    const w = withholdSnapshots(out, "why");
    expect(w).not.toContain("leak");
    expect(w.match(/^###.*$/gm)).toEqual(["### Snapshot r3", "### Snapshot changes since r2", "### Events"]);
    expect(withholdSnapshots('- textbox "A": leak', "why", true)).toBe("[rech] snapshot withheld: why. Retry the command.\n");
    expect(JSON.parse(withholdSnapshots('{ "snapshot": "leak" }', "why", true))).toEqual({ isError: true, error: "[rech] snapshot withheld: why. Retry the command." });
    expect(withholdSnapshots("", "why", true)).toBe("");
    expect(["find", "snapshot", "recording-stop", "click", undefined].map(c => showsPage(c))).toEqual([true, true, true, false, false]);
  });
  test("changes since the last snapshot don't show what fields held before", () => {
    const changes = (...lines: string[]) => ["### Snapshot changes since r2", "```diff", ...lines, "```", "### Events", '- - textbox "x": stays'].join("\n");
    expect(maskPasswordLines(changes(
      '- - textbox "Word: \\"a\\"" [active] [ref=e1]: old one', '+ - textbox "Word" [ref=e1]: new one',
      '    - textbox [ref=e2]:', '-     - text: old two', '+     - text: new two',
      '-   - searchbox "S" [ref=e4]:', '-     - /placeholder: hint', '- - \'combobox "a: b" [ref=e5]\': old three', '- - textbox "Empty" [ref=e6]',
      '- - paragraph [ref=e7]: text', '+ - textbox "Password" [ref=e8]: hunter2',
    ))).toBe(changes(
      '- - textbox "Word: \\"a\\"" [active] [ref=e1]: ***', '+ - textbox "Word" [ref=e1]: new one',
      '    - textbox [ref=e2]:', '-     - text: ***', '+     - text: new two',
      '-   - searchbox "S" [ref=e4]:', '-     - /placeholder: ***', '- - combobox: ***', '- - textbox "Empty" [ref=e6]',
      '- - paragraph [ref=e7]: text', '+ - textbox "Password" [ref=e8]: ***',
    ));
  });
  test("detects snapshot-bearing output", () => {
    expect(hasSnapshot("### Snapshot\n```yaml")).toBe(true);
    expect(hasSnapshot("- [Snapshot](.playwright-cli/page-1.yml)")).toBe(true);
    expect(hasSnapshot("### Result\n42")).toBe(false);
  });
});

test("values shorter than MIN_MASK_LENGTH are never masked (a '1' would corrupt every output)", () => {
  const m = new SecretMasker();
  m.add("1", Infinity);
  m.add("12345", Infinity);
  expect(m.active).toBe(false);
  expect(m.mask("team T011 ref e137")).toBe("team T011 ref e137");
  m.add("123456");
  expect(m.mask("code 123456")).toBe("code ***");
});
