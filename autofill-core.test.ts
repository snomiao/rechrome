import { expect, test } from "bun:test";
import { chooseEntry, entriesFromCsv, entriesFromEnv, looksLikePasswordCsv, parseCsv, registrableDomain, type BookEntry } from "./autofill-core.ts";

const e = (id: string, url: string, username = "alice@example.com", password = `pw-${id}`, extra: Partial<BookEntry> = {}): BookEntry => ({ id, url, username, password, ...extra });

test("parseCsv: quotes, doubled quotes, newlines in quotes, CRLF, BOM", () => {
  const text = '﻿name,url,username,password,note\r\n' +
    'example.com,https://example.com/login,alice,"p,a""ss",\r\n' +
    'other,https://other.example/,bob,x,"line 1\nline 2"\n';
  expect(parseCsv(text)).toEqual([
    ["name", "url", "username", "password", "note"],
    ["example.com", "https://example.com/login", "alice", 'p,a"ss', ""],
    ["other", "https://other.example/", "bob", "x", "line 1\nline 2"],
  ]);
});

test("entriesFromCsv: a browser export, columns in any order; rows without url or password are skipped", () => {
  expect(looksLikePasswordCsv("name,url,username,password,note\n")).toBe(true);
  expect(looksLikePasswordCsv("A_URL=https://example.com\n")).toBe(false);
  const book = entriesFromCsv("password,username,url\nsecret,alice,https://example.com/\n,bob,https://example.com/\nx,carol,\n");
  expect(book).toEqual([{ id: "row 2", url: "https://example.com/", username: "alice", password: "secret" }]);
  expect(() => entriesFromCsv("a,b\n1,2\n")).toThrow("no url and password columns");
});

test("entriesFromEnv: groups by prefix, aliases, _B64, needs url + password", () => {
  const book = entriesFromEnv({
    CHROME_EXAMPLE_COM_1_URL: "https://example.com/login",
    CHROME_EXAMPLE_COM_1_USERNAME: "alice",
    CHROME_EXAMPLE_COM_1_PASSWORD_B64: Buffer.from("p'a\"s$s`").toString("base64"),
    CHROME_EXAMPLE_COM_1_TOTP_SECRET: "GEZDGNBVGY3TQOJQ",
    BOARD_1_URL: "https://jobs.example.com/",
    BOARD_1_ID: "member-7",
    BOARD_1_PW: "pw7",
    NO_URL_PASSWORD: "x",
    LONELY_URL: "https://example.org/",
  });
  expect(book).toEqual([
    { id: "BOARD_1", url: "https://jobs.example.com/", username: "member-7", password: "pw7" },
    { id: "CHROME_EXAMPLE_COM_1", url: "https://example.com/login", username: "alice", password: "p'a\"s$s`", totpSecret: "GEZDGNBVGY3TQOJQ" },
  ]);
});

test("registrableDomain: known multi-label suffixes and hosting platforms", () => {
  expect(registrableDomain("login.example.com")).toBe("example.com");
  expect(registrableDomain("a.b.example.co.jp")).toBe("example.co.jp");
  expect(registrableDomain("foo.pages.dev")).toBe("foo.pages.dev");
  expect(registrableDomain("x.foo.github.io")).toBe("foo.github.io");
  expect(registrableDomain("localhost")).toBe("localhost");
  expect(registrableDomain("127.0.0.1")).toBe("127.0.0.1");
  expect(registrableDomain("a.example.test", ["example.test"])).toBe("a.example.test");
});

test("chooseEntry: same host wins; path, query and other ports don't matter except the port must match", () => {
  const book = [e("A", "https://example.com/login?next=1"), e("B", "https://login.example.com/"), e("C", "https://example.com:8443/")];
  const c = chooseEntry(book, "https://example.com/other#x");
  expect(c.ok && c.entry.id).toBe("A");
  expect(c.ok && c.allowDomains).toEqual(["example.com"]);
  expect(c.ok && c.match).toBe("exact");
});

test("chooseEntry: a login of another host of the same site needs sameSite, and then binds to the site", () => {
  const book = [e("A", "https://login.example.com/")];
  const no = chooseEntry(book, "https://accounts.example.com/");
  expect(no.ok).toBe(false);
  expect(!no.ok && no.reason).toBe("same-site-only");
  expect(no.candidates).toEqual([{ id: "A", username: "alice@example.com", url: "https://login.example.com/", match: "same-site" }]);
  const yes = chooseEntry(book, "https://accounts.example.com/", { sameSite: true });
  expect(yes.ok && yes.allowDomains).toEqual(["example.com", "*.example.com"]);
});

test("chooseEntry: platform subdomains are separate sites", () => {
  const book = [e("A", "https://mine.pages.dev/"), e("B", "https://user.github.io/")];
  for (const page of ["https://theirs.pages.dev/", "https://other.github.io/"]) {
    const c = chooseEntry(book, page, { sameSite: true });
    expect(c.ok).toBe(false);
    expect(!c.ok && c.reason).toBe("no-login");
    expect(c.candidates).toEqual([]);
  }
});

test("chooseEntry: several logins need --user; candidates never carry passwords", () => {
  const book = [e("A", "https://example.com/", "alice@example.com"), e("B", "https://example.com/", "bob@example.com")];
  const c = chooseEntry(book, "https://example.com/");
  expect(c.ok).toBe(false);
  expect(!c.ok && c.reason).toBe("pick-one");
  expect(JSON.stringify(c.candidates)).not.toContain("pw-");
  const bob = chooseEntry(book, "https://example.com/", { user: "bob" });
  expect(bob.ok && bob.entry.id).toBe("B");
  const exact = chooseEntry(book, "https://example.com/", { user: "alice@example.com" });
  expect(exact.ok && exact.entry.id).toBe("A");
  expect(chooseEntry(book, "https://example.com/", { user: "carol" }).ok).toBe(false);
});

test("chooseEntry: the same login saved under two paths is one login", () => {
  const book = [e("A", "https://example.com/a", "alice", "same"), e("B", "https://example.com/b", "alice", "same")];
  expect(chooseEntry(book, "https://example.com/").ok).toBe(true);
});

test("chooseEntry: an https login is never offered to an http page (except localhost)", () => {
  expect(chooseEntry([e("A", "https://example.com/")], "http://example.com/").ok).toBe(false);
  expect(chooseEntry([e("A", "http://example.com/")], "https://example.com/").ok).toBe(true);
  expect(chooseEntry([e("A", "https://localhost:3000/")], "http://localhost:3000/").ok).toBe(true);
});

test("chooseEntry: IPs and localhost only match themselves; non-web pages are refused", () => {
  const book = [e("A", "http://127.0.0.1:8080/"), e("B", "android://hash@com.example.app/")];
  expect(chooseEntry(book, "http://127.0.0.1:8080/x").ok).toBe(true);
  expect(chooseEntry(book, "http://localhost:8080/", { sameSite: true }).ok).toBe(false);
  const c = chooseEntry(book, "about:blank");
  expect(!c.ok && c.reason).toBe("bad-page");
});
