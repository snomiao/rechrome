import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { DETECT_MARKER, autofillWireArgs, bookKeys, buildAutofillCode, decryptValues, parseAutofillArgs, parseAutofillSecret, parseAutofillWire, parseBook, prepareAutofill } from "./autofill.ts";
import { totpCode } from "./fill-secret.ts";

const PW = "CANARY-autofill-unit-9f2";

test("parseAutofillArgs: needs --book, refuses positionals without echoing them", () => {
  expect(parseAutofillArgs(["--book", "b.csv", "--user=bob", "--submit", "--same-site", "--no-totp", "--dry-run"]))
    .toEqual({ book: "b.csv", user: "bob", submit: true, sameSite: true, totp: false, dryRun: true });
  expect(parseAutofillArgs(["--book", "-"]).book).toBe("-");
  expect(() => parseAutofillArgs([])).toThrow("needs --book");
  let msg = "";
  try { parseAutofillArgs(["--book", "b.csv", PW]); } catch (e) { msg = String(e); }
  expect(msg).toContain("no positional arguments");
  expect(msg).not.toContain(PW);
  expect(() => parseAutofillArgs(["--book", "b", "--wat"])).toThrow("unknown option --wat");
});

test("wire: round trip; a fill needs an --allow-domain; nothing else gets through", () => {
  const w = { detect: false, allowDomains: ["example.com", "*.example.com"], submit: true };
  expect(parseAutofillWire(autofillWireArgs(w))).toEqual(w);
  expect(parseAutofillWire(["autofill", "--detect"])).toEqual({ detect: true, allowDomains: [], submit: false });
  expect(() => parseAutofillWire(["autofill"])).toThrow("needs --allow-domain");
  expect(() => parseAutofillWire(["autofill", "--allow-domain=example.com", PW])).toThrow("(positional)");
  expect(() => parseAutofillWire(["autofill", "--allow-domain=exa mple"])).toThrow();
});

test("parseAutofillSecret: JSON login; a missing password is an error that quotes nothing", () => {
  expect(parseAutofillSecret(JSON.stringify({ username: "u", password: PW, otp: "123456" }))).toEqual({ username: "u", password: PW, otp: "123456" });
  expect(() => parseAutofillSecret(JSON.stringify({ username: "u" }))).toThrow("no password");
  let msg = "";
  try { parseAutofillSecret(`{${PW}`); } catch (e) { msg = String(e); }
  expect(msg).not.toContain(PW);
});

test("buildAutofillCode: embeds the page driver as a self-contained function", () => {
  const code = buildAutofillCode({ allowHosts: ["^example\\.com$"], password: PW, submit: true });
  expect(() => new Function(`return (${code})`)).not.toThrow();
  expect(code).toContain("const detectLoginFields =");
  expect(code).toContain("const autofillPage =");
});

test("buildAutofillCode: runs in a bare vm context, as run-code evaluates it (no URL, no timers)", async () => {
  const { createContext, runInContext } = await import("vm");
  const fn = runInContext(`(${buildAutofillCode({ allowHosts: [], detectOnly: true })})`, createContext({}));
  const page = (url: string) => ({ url: () => url, frames: () => [], waitForTimeout: async () => {} });
  expect(JSON.parse(await fn(page("https://user:secret@example.com:8443/a?b#c")))).toEqual({ origin: "https://example.com:8443", steps: [], frames: [] });
  expect(JSON.parse(await fn(page("about:blank"))).origin).toBe("null");
});

test("decryptValues / bookKeys: encrypted values open with a key from the env or .env.keys beside the book", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rech-autofill-"));
  try {
    const fake = (key: string, v: string) => { if (key !== "right") throw new Error("bad key"); return v.slice("encrypted:".length).split("").reverse().join(""); };
    const book = join(dir, ".env.book");
    await writeFile(join(dir, ".env.keys"), 'DOTENV_PRIVATE_KEY_BOOK="right"\n');
    const keys = await bookKeys(book, { DOTENV_PRIVATE_KEY_OTHER: "wrong", PATH: "/bin" });
    expect(keys).toEqual(["wrong", "right"]);
    const enc = (v: string) => `encrypted:${v.split("").reverse().join("")}`;
    const text = `A_URL='${enc("https://example.com/")}'\nA_USERNAME='alice'\nA_PASSWORD='${enc(PW)}'\n`;
    expect(await parseBook(text, { path: book, keys, decrypt: fake })).toEqual([{ id: "A", url: "https://example.com/", username: "alice", password: PW }]);
    let msg = "";
    try { await decryptValues({ A_PASSWORD: enc(PW) }, ["wrong"], fake); } catch (e) { msg = String(e); }
    expect(msg).toContain("no key opens A_PASSWORD");
    expect(msg).not.toContain(PW);
    await expect(decryptValues({ A_PASSWORD: enc(PW) }, [], fake)).rejects.toThrow("no DOTENV_PRIVATE_KEY_");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseBook: a CSV by extension or header, else dotenv", async () => {
  const csv = `name,url,username,password,note\nexample.com,https://example.com/,alice,${PW},\n`;
  expect((await parseBook(csv))[0]!.password).toBe(PW);
  expect((await parseBook(`A_URL=https://example.com/\nA_PASSWORD=${PW}\n`))[0]!.id).toBe("A");
});

// prepareAutofill with a fake daemon: what it sends, and what it refuses to.
async function withBook(text: string, fn: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "rech-autofill-"));
  try { const p = join(dir, "book.csv"); await writeFile(p, text); await fn(p); }
  finally { await rm(dir, { recursive: true, force: true }); }
}
const daemon = (origin: string, roles = ["username", "password", "submit"]) => {
  const calls: string[][] = [];
  const serve = async (args: string[]) => {
    calls.push(args);
    return { status: 0, stdout: `${DETECT_MARKER}${JSON.stringify({ origin, steps: [], frames: [{ host: new URL(origin).hostname, roles, signupOnly: false }] })}\n`, stderr: "" };
  };
  return { calls, serve };
};

test("prepareAutofill: sends one login, bound to its host; the book's other passwords stay here", async () => {
  await withBook(`name,url,username,password\na,https://example.com/login,alice,${PW}\nb,https://other.example/,bob,OTHER-${PW}\n`, async book => {
    const d = daemon("https://example.com");
    const lines: string[] = [];
    const r = await prepareAutofill(["autofill", "--book", book, "--submit", "-s=work"], d.serve, l => lines.push(l));
    expect("args" in r).toBe(true);
    if (!("args" in r)) return;
    expect(d.calls).toEqual([["autofill", "--detect", "-s=work"]]);
    expect(r.args).toEqual(["autofill", "--allow-domain=example.com", "--submit", "-s=work"]);
    expect(JSON.parse(r.secret)).toEqual({ username: "alice", password: PW });
    expect(r.secret).not.toContain("OTHER");
    expect(r.scrub).toEqual([PW]);
    expect(lines.join("\n")).toContain("using row 2 (alice) for https://example.com");
    expect(lines.join("\n")).not.toContain(PW);
  });
});

test("prepareAutofill: --dry-run and no-match send nothing but the detect", async () => {
  await withBook(`name,url,username,password\na,https://example.com/,alice,${PW}\nb,https://example.com/,bob,${PW}2\n`, async book => {
    const d = daemon("https://example.com");
    const lines: string[] = [];
    expect(await prepareAutofill(["autofill", "--book", book], d.serve, l => lines.push(l))).toEqual({ status: 1 });
    expect(lines.join("\n")).toContain("2 logins saved for example.com: pick one with --user");
    expect(lines.join("\n")).toContain("bob");
    expect(lines.join("\n")).not.toContain(PW);
    lines.length = 0;
    expect(await prepareAutofill(["autofill", "--book", book, "--user", "bob", "--dry-run"], d.serve, l => lines.push(l))).toEqual({ status: 0 });
    expect(lines.join("\n")).toContain("would use row 3 (bob)");
    expect(lines.join("\n")).toContain("the page has username, password, submit");
    const elsewhere = daemon("https://evil.example");
    expect(await prepareAutofill(["autofill", "--book", book], elsewhere.serve, () => {})).toEqual({ status: 1 });
    for (const c of [...d.calls, ...elsewhere.calls]) expect(c).toEqual(["autofill", "--detect"]);
  });
});

test("prepareAutofill: with --submit and a TOTP seed, only the code is sent", async () => {
  const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const dir = await mkdtemp(join(tmpdir(), "rech-autofill-"));
  try {
    const book = join(dir, ".env.book");
    await writeFile(book, `A_URL=https://example.com/\nA_USERNAME=alice\nA_PASSWORD=${PW}\nA_TOTP_SECRET=${seed}\n`);
    const r = await prepareAutofill(["autofill", "--book", book, "--submit"], daemon("https://example.com").serve, () => {});
    if (!("args" in r)) throw new Error("expected a fill");
    const sent = JSON.parse(r.secret);
    expect([Date.now(), Date.now() - 30_000].map(t => totpCode(seed, t))).toContain(sent.otp);
    expect(r.secret).not.toContain(seed);
    const noTotp = await prepareAutofill(["autofill", "--book", book, "--submit", "--no-totp"], daemon("https://example.com").serve, () => {});
    if (!("args" in noTotp)) throw new Error("expected a fill");
    expect(JSON.parse(noTotp.secret).otp).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
