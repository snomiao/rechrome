import { afterEach, expect, test } from "bun:test";
import { cleanName, createHandover, MAX_ADDRESSES, type Handover } from "./token-handover.ts";
import { codeOf, encode, newPage, ORIGIN, seal as sealed, sha, type Hello, type Page } from "./scripts/fake-setup-page.ts";

const TOKEN = "t".repeat(43);
const seal = (page: Page, who: Hello, content: unknown = { token: TOKEN }) => sealed(page, who, content);

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function setup(names: { computer?: string; profile?: string } = {}) {
  const codes: string[] = [], addresses: (string | undefined)[] = [];
  let handover: Handover;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => handover.handle(request) });
  handover = createHandover({ port: server.port!, computer: "computer-a", profile: "Profile 2", ...names, onCode: code => codes.push(code), onNewAddress: address => addresses.push(address) });
  cleanups.push(() => { handover.close(); server.stop(true); });
  const base = `http://127.0.0.1:${server.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/handover/${path}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { Origin: ORIGIN, ...headers } });
  return { handover, codes, addresses, base, post, port: server.port! };
}
type Setup = ReturnType<typeof setup>;

const hashIn = (address: string) => /^chrome-extension:\/\/[a-p]{32}\/status\.html\?setup=\d{1,5}\.([\w-]{43})$/.exec(address)![1];

async function hello(s: Setup, page: Page): Promise<Hello> {
  const response = await s.post("hello", { page: page.key });
  expect(response.status).toBe(200);
  return response.json() as Promise<Hello>;
}
/** Another character in the middle, where each one counts. */
const changed = (text: string) => text.slice(0, 8) + (text[8] === "A" ? "B" : "A") + text.slice(9);

test("the page gets the names and the code, and setup gets the token once", async () => {
  const s = setup(), page = await newPage(), address = s.handover.address!;
  const who = await hello(s, page);
  expect(who).toEqual({ setup: expect.stringMatching(/^[\w-]{87}$/), computer: "computer-a", profile: "Profile 2" });
  expect(address).toContain(`?setup=${s.port}.`);
  expect(hashIn(address)).toBe(encode(sha(who.setup, who.computer, who.profile)));
  expect(s.codes).toEqual([codeOf(sha(who.setup, page.key, who.computer, who.profile))]);
  expect(s.handover.take()).toBeUndefined();

  const answer = await seal(page, who), response = await s.post("answer", answer);
  expect(response.status).toBe(204);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
  expect(s.handover.take()).toBe(TOKEN);
  expect(s.handover.take()).toBeUndefined();
  expect(s.handover.address).toBeUndefined();
  expect((await s.post("answer", answer)).status).toBe(410);
  expect((await s.post("hello", { page: page.key })).status).toBe(410);
  expect((await s.post("hello", { page: (await newPage()).key })).status).toBe(410);
  expect(s.addresses).toEqual([]);
  expect(JSON.stringify([address, s.codes, who, answer])).not.toContain(TOKEN);
});

test("the address commits to the names, not only to the key", async () => {
  const s = setup(), who = await hello(s, await newPage()), promised = hashIn(s.handover.address!);
  for (const other of [{ ...who, computer: "computer-b" }, { ...who, profile: "Profile 3" }, { ...who, setup: changed(who.setup) }])
    expect(encode(sha(other.setup, other.computer, other.profile))).not.toBe(promised);
});

test("the same page may ask again, and gets the same answer without another code", async () => {
  const s = setup(), page = await newPage();
  expect(await hello(s, page)).toEqual(await hello(s, page));
  expect(s.codes).toHaveLength(1);
  expect(s.addresses).toEqual([]);
});

test("another page never gets a key that is known already: the pair ends, and setup has a new address", async () => {
  const s = setup(), first = await newPage(), second = await newPage(), old = s.handover.address!;
  const who = await hello(s, first);
  const refused = await s.post("hello", { page: second.key });
  expect(refused.status).toBe(410);
  expect(await refused.text()).toBe("");
  expect(s.codes).toHaveLength(1);
  expect(s.addresses).toEqual([s.handover.address]);
  expect(s.handover.address).not.toBe(old);

  // The page at the old address is out, before and after somebody asks at the new one.
  expect((await s.post("answer", await seal(first, who))).status).toBe(410);
  const now = await hello(s, second);
  expect(now.setup).not.toBe(who.setup);
  expect(hashIn(s.handover.address!)).toBe(encode(sha(now.setup, now.computer, now.profile)));
  expect((await s.post("answer", await seal(first, who))).status).toBe(410);
  expect((await s.post("answer", await seal(second, now))).status).toBe(204);
  expect(s.handover.take()).toBe(TOKEN);
});

test("two pages that ask at the same moment don't both get the key", async () => {
  const s = setup(), pages = await Promise.all([newPage(), newPage()]);
  const statuses = await Promise.all(pages.map(async page => (await s.post("hello", { page: page.key })).status));
  expect(statuses.sort()).toEqual([200, 410]);
  expect(s.addresses).toHaveLength(1);
});

test("after five addresses there is no other", async () => {
  const s = setup(), seen = new Set([s.handover.address]);
  for (let i = 1; i <= MAX_ADDRESSES; i++) {
    await hello(s, await newPage());
    expect((await s.post("hello", { page: (await newPage()).key })).status).toBe(410);
    seen.add(s.handover.address);
  }
  expect(MAX_ADDRESSES).toBe(5);
  expect(seen.size).toBe(6); // five, and none
  expect(s.addresses).toHaveLength(5);
  expect(s.addresses.at(-1)).toBeUndefined();
  expect((await s.post("hello", { page: (await newPage()).key })).status).toBe(410);
  expect(s.addresses).toHaveLength(5);
});

test("a wrong answer is refused and uses nothing up", async () => {
  const s = setup(), page = await newPage(), who = await hello(s, page), answer = await seal(page, who);
  const wrong = [
    { ...answer, iv: changed(answer.iv) }, { ...answer, sealed: changed(answer.sealed) }, { ...answer, sealed: "AAAA" }, { ...answer, iv: undefined }, { ...answer, sealed: 5 },
    await seal(page, who, { token: TOKEN + "t" }), await seal(page, who, { token: TOKEN.slice(1) }), await seal(page, who, { token: `${TOKEN.slice(1)}\n` }), await seal(page, who, {}), await seal(page, who, null),
    await seal(page, { ...who, computer: "computer-b" }), await seal(page, { ...who, profile: "Profile 3" }), await seal({ ...await newPage(), key: page.key }, who),
  ];
  for (const body of wrong) expect((await s.post("answer", body)).status).toBe(400);
  expect((await s.post("answer", { ...answer, page: (await newPage()).key })).status).toBe(410);
  expect(s.handover.take()).toBeUndefined();
  expect(s.addresses).toEqual([]);
  expect((await s.post("answer", answer)).status).toBe(204);
  expect(s.handover.take()).toBe(TOKEN);
});

test("what isn't a key is refused and uses nothing up", async () => {
  const s = setup(), page = await newPage(), bytes = Buffer.from(page.key, "base64url");
  const offCurve = Buffer.from(bytes); offCurve[64]! ^= 1;
  const otherSpelling = page.key.slice(0, -1) + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(page.key.at(-1)!) + 1];
  expect(Buffer.from(otherSpelling, "base64url").equals(bytes)).toBe(true);
  for (const key of [undefined, 5, "", encode(offCurve), encode(bytes.subarray(0, 64)), encode(new Uint8Array(65)), otherSpelling]) expect((await s.post("hello", { page: key })).status).toBe(400);
  for (const body of ["", "null", "5", "{"]) expect((await s.post("hello", body)).status).toBe(400);
  expect((await s.post("answer", await seal(page, { setup: page.key, computer: "computer-a", profile: "Profile 2" }))).status).toBe(410); // before any hello
  expect(s.codes).toEqual([]);
  expect(s.addresses).toEqual([]);
  await hello(s, page);
});

test("only the extension's pages may ask, at this address, with a short request", async () => {
  const s = setup(), body = { page: (await newPage()).key };
  for (const Origin of ["https://example.com", s.base, "null", `chrome-extension://${"a".repeat(32)}`, `${ORIGIN}.example.com`]) {
    const response = await s.post("hello", body, { Origin });
    expect(response.status).toBe(403);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  }
  expect((await fetch(`${s.base}/handover/hello`, { method: "POST", body: JSON.stringify(body) })).status).toBe(403);
  for (const Host of [`localhost:${s.port}`, "example.com", `127.0.0.1:${s.port + 1}`]) expect((await s.post("hello", body, { Host })).status).toBe(403);
  expect((await s.post("hello", { ...body, more: "x".repeat(4096) })).status).toBe(413);
  // Without a length in front.
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ ...body, more: "x".repeat(4096) }))); c.close(); } });
  expect((await s.handover.handle(new Request(`${s.base}/handover/hello`, { method: "POST", body: stream, headers: { Origin: ORIGIN } }))).status).toBe(413);
  expect((await fetch(`${s.base}/handover/hello`, { headers: { Origin: ORIGIN } })).status).toBe(405);
  expect((await s.post("other", body)).status).toBe(404);
  expect(s.codes).toEqual([]);
  expect(s.addresses).toEqual([]);
});

test("nothing is answered once setup has closed it, not even a request that is on its way", async () => {
  const s = setup(), page = await newPage(), who = await hello(s, page), answer = await seal(page, who);
  let send!: () => void;
  const stream = new ReadableStream({ start(c) { send = () => { c.enqueue(new TextEncoder().encode(JSON.stringify(answer))); c.close(); }; } });
  const late = s.handover.handle(new Request(`${s.base}/handover/answer`, { method: "POST", body: stream, headers: { Origin: ORIGIN } }));
  s.handover.close();
  send();
  expect((await late).status).toBe(410);
  expect((await s.post("answer", answer)).status).toBe(410);
  expect((await s.post("hello", { page: page.key })).status).toBe(410);
  expect(s.handover.take()).toBeUndefined();
  expect(s.handover.address).toBeUndefined();
});

test("an answer for one setup is of no use to another", async () => {
  const a = setup(), b = setup(), page = await newPage();
  const whoA = await hello(a, page), whoB = await hello(b, page);
  expect(whoA.setup).not.toBe(whoB.setup);
  const answer = await seal(page, whoA);
  expect((await b.post("answer", answer)).status).toBe(400);
  expect(b.handover.take()).toBeUndefined();
  expect((await a.post("answer", answer)).status).toBe(204);
});

test("names are cleaned and shortened before the address is made", async () => {
  expect(cleanName(" Work\u200b\u202e\n\tMac\u00a0\u3164\ufe0f\u0000 ")).toBe("Work Mac");
  expect(cleanName("\u3000\u200b")).toBe("unknown");
  expect(cleanName("\ud800仕事用 é 🙂")).toBe("仕事用 é 🙂");
  expect([...cleanName("🙂".repeat(80))]).toHaveLength(64);
  const s = setup({ computer: "a\nb\u200b", profile: "p".repeat(80) }), who = await hello(s, await newPage());
  expect(who).toMatchObject({ computer: "a b", profile: "p".repeat(64) });
  expect(hashIn(s.handover.address!)).toBe(encode(sha(who.setup, who.computer, who.profile)));
});
