// The daemon's end of the standing link, against a stand-in for the extension (daemonLink.ts in the fork).
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createCipheriv, createHmac, randomBytes } from "crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ExtensionLinks, linkPort, signLink, type Link } from "./extension-link.ts";

const TOKEN = "synthetic-token-of-profile-a";
const EXTENSION = "a".repeat(32), ORIGIN = `chrome-extension://${EXTENSION}`;
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function startLinks(o: { file?: string; tokens?: string[]; port?: number } = {}) {
  let file = o.file;
  if (!file) {
    const dir = mkdtempSync(join(tmpdir(), "rlink-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    file = join(dir, "home", "extension-link.json");
  }
  const lines: string[] = [];
  const links = new ExtensionLinks({ file, tokens: async () => o.tokens ?? [TOKEN], log: line => lines.push(line), waitMs: { first: 0, started: 1500, once: 1000, again: 1000 }, reloadMs: 1000, proofMs: 500 });
  links.start(o.port);
  cleanups.push(() => links.stop());
  return { links, file, lines, session: (token = TOKEN) => JSON.parse(links.forSession(token)!) as { opener: string; ticket: string; link: Link } };
}

/** A profile's folder, with what Chrome keeps there of the extension's storage. */
function makeProfile() {
  const folder = mkdtempSync(join(tmpdir(), "rprofile-")), log = join(folder, "Local Extension Settings", EXTENSION, "000003.log");
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(log, ".."), { recursive: true });
  writeFileSync(log, "what it had stored before");
  return { folder, store: (text: string) => appendFileSync(log, `\x01\x09rechProof"${text}"`) };
}

type Reply = { error?: string; windowless?: boolean; noTabs?: boolean } | void;
/** What the extension does, in this `profile`. `sign` and `origin` are there to do it wrong. */
function connect(link: Link, o: { origin?: string; sign?: (nonces: string[]) => string; onOpen?: (url: string, firstWindow: boolean, again?: boolean) => Reply | Promise<Reply>; version?: string; onReload?: (version: string, sessions: string[], until?: number) => Reply; onProve?: () => Promise<void>; profile?: ReturnType<typeof makeProfile> } = {}) {
  const ws = new WebSocket(link.url, { headers: { Origin: o.origin ?? ORIGIN } } as any);
  cleanups.push(() => ws.close());
  const mine = "nonce-of-the-extension";
  let theirs = "";
  const state = { ws, ids: [] as number[], opened: [] as string[], proofs: 0, daemonIsReal: undefined as boolean | undefined };
  const up = new Promise<void>((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({ method: "hello", params: { id: link.id, nonce: mine, version: o.version ?? "0.2.6", manifest: "0.2.7" } }));
    ws.onclose = e => reject(new Error(`closed ${e.code} ${e.reason}`));
    ws.onerror = () => {};
    ws.onmessage = async e => {
      const m = JSON.parse(String(e.data));
      if (m.method === "hello") {
        theirs = m.params.nonce;
        state.daemonIsReal = m.params.signature === signLink(link, "daemon", [mine, theirs]);
        ws.send(JSON.stringify({ method: "ready", params: { signature: (o.sign ?? (nonces => signLink(link, "extension", nonces)))([theirs, mine]) } }));
        setTimeout(resolve, 50);
        return;
      }
      state.daemonIsReal &&= m.signature === signLink(link, "request", [mine, theirs, m.request]);
      const { id, method, params } = JSON.parse(m.request);
      state.ids.push(id);
      let reply: Reply;
      if (method === "open") {
        reply = await o.onOpen?.(params.url, params.firstWindow, params.again);
        if (!reply?.windowless) state.opened.push(params.url);
      } else if (method === "prove") { state.proofs++; await o.onProve?.(); o.profile?.store(params.proof); }
      else if (method === "reload") reply = o.onReload?.(params.version, params.sessions, params.until);
      const { error, ...result } = reply ?? {};
      ws.send(JSON.stringify({ id, ...(error ? { error } : { result }) }));
    };
  });
  up.catch(() => {});
  return Object.assign(state, { up });
}

const NO = { opened: false, closed: false, windowless: false }, OPENED = { ...NO, opened: true }, CLOSED = { ...NO, closed: true }, WINDOWLESS = { ...NO, windowless: true };
const ask = async (opener: string, ticket: string, url = "chrome-extension://x/connect.html?mcpRelayUrl=1", { host, ...more }: { started?: boolean; firstWindow?: boolean; usersWindow?: boolean; folder?: string; host?: string } = {}) => {
  const res = await fetch(opener, { method: "POST", headers: { authorization: `Bearer ${ticket}`, ...(host ? { host } : {}) }, body: JSON.stringify({ url, ...more }) });
  return res.ok ? await res.json() : res.status;
};

/** As `sealFor` in the fork's extensionLink.ts. */
function seal(link: Pick<Link, "id" | "key">, request: object = {}): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", createHmac("sha256", link.key).update("rech-link-open").digest(), iv);
  cipher.setAAD(Buffer.from(link.id));
  const text = Buffer.concat([cipher.update(JSON.stringify({ url: "chrome-extension://x/connect.html?mcpRelayUrl=1", at: Date.now(), ...request })), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), text]).toString("base64url");
}
const askAgain = async (opener: string, { id }: Pick<Link, "id">, body: string, signal?: AbortSignal) => {
  const res = await fetch(opener, { method: "POST", headers: { authorization: `Link ${id}` }, body, signal });
  return res.ok ? await res.json() : res.status;
};

test("after a reload of the extension, a session comes back with the key of the link", async () => {
  const { links, session, lines } = startLinks(), { opener, link } = session(), profile = makeProfile();
  const first = connect(link);
  await first.up;
  first.ws.close();
  await Bun.sleep(50);
  // It waits until the extension is there, and nobody starts Chrome.
  const asked = askAgain(opener, link, seal(link, { folder: profile.folder }));
  await Bun.sleep(200);
  const seen: unknown[] = [];
  let noTabs = false, problem: string | undefined;
  const extension = connect(link, { profile, onOpen: (url, firstWindow, again) => { seen.push([url, firstWindow, again]); return problem ? { error: problem } : { noTabs }; } });
  expect(await asked).toEqual({ opened: true, noTabs: false });
  expect(seen).toEqual([["chrome-extension://x/connect.html?mcpRelayUrl=1", false, true]]);
  noTabs = true;
  expect(await askAgain(opener, link, seal(link, { folder: profile.folder }))).toEqual({ opened: false, noTabs: true });
  noTabs = false;
  // It is there and has still to do with an earlier try: the session may wait longer than for one that is gone.
  problem = "An earlier connection is just taking the tabs";
  expect(await askAgain(opener, link, seal(link, { folder: profile.folder }))).toEqual({ opened: false, noTabs: false, busy: true });
  problem = undefined;
  // Any other session opens as before.
  await links.open(TOKEN, "chrome-extension://x/connect.html?mcpRelayUrl=2");
  expect(seen.at(-1)).toEqual(["chrome-extension://x/connect.html?mcpRelayUrl=2", false, undefined]);
  extension.ws.close();
  await Bun.sleep(50);

  // It is not back in time. The session asks again, and is still known then.
  const start = Date.now();
  expect(await askAgain(opener, link, seal(link))).toEqual({ opened: false, noTabs: false });
  expect(Date.now() - start).toBeGreaterThan(900);
  expect(links.known(TOKEN)).toBe(true);
  expect(lines.join("\n")).not.toContain("connect page");
});

test("a session that has asked once more in the meantime comes back once", async () => {
  const { session } = startLinks(), { opener, link } = session();
  const before = connect(link);
  await before.up;
  before.ws.close();
  await Bun.sleep(50);
  const gone = new AbortController(), first = askAgain(opener, link, seal(link), gone.signal).catch(() => "gone");
  await Bun.sleep(100);
  gone.abort();
  expect(await first).toBe("gone");
  const second = askAgain(opener, link, seal(link));
  const extension = connect(link);
  expect(await second).toEqual({ opened: true, noTabs: false });
  await Bun.sleep(100);
  expect(extension.opened).toHaveLength(1);
});

test("only who has the key can have a session come back, and only once with the same request", async () => {
  const { session } = startLinks(), { opener, ticket, link } = session();
  const extension = connect(link);
  await extension.up;
  const other = session("synthetic-token-of-profile-b").link, sealed = seal(link);
  for (const body of ["", "x".repeat(40), seal({ ...link, key: other.key }), seal({ ...link, id: other.id }), `${sealed.slice(0, -4)}AAAA`, seal(link, { url: undefined }),
    seal(link, { at: Date.now() - 61_000 }), seal(link, { at: Date.now() + 61_000 }), seal(link, { at: undefined }), JSON.stringify({ url: "chrome-extension://x/connect.html" })])
    expect(await askAgain(opener, link, body)).toBe(403);
  expect(await askAgain(opener, { id: "f".repeat(32) }, sealed)).toBe(403);
  expect(await askAgain(opener, { id: "not an id" }, sealed)).toBe(403);
  expect(await askAgain(opener, link, "x".repeat(100_000)).catch(() => 413)).toBe(413);
  // A ticket is for the start only.
  expect((await fetch(opener, { method: "POST", headers: { authorization: `Bearer ${sealed}` }, body: sealed })).status).toBe(403);
  expect((await fetch(opener, { method: "POST", headers: { authorization: `Link ${ticket}` }, body: sealed })).status).toBe(403);
  expect(extension.opened).toEqual([]);

  expect(await askAgain(opener, link, sealed)).toEqual({ opened: true, noTabs: false });
  expect(await askAgain(opener, link, sealed)).toBe(403);
  expect(await askAgain(opener, link, `${sealed}=`)).toBe(403);
  expect(extension.opened).toHaveLength(1);
});

test("a daemon that was restarted meanwhile knows the session's link, too", async () => {
  const first = startLinks(), { link } = first.session();
  await connect(link).up;
  first.links.stop();
  const second = startLinks({ file: first.file }), opener = link.url.replace("ws:", "http:").replace("/link", "/open");
  const asked = askAgain(opener, link, seal(link));
  await Bun.sleep(100);
  const extension = connect(link);
  expect(await asked).toEqual({ opened: true, noTabs: false });
  expect(extension.opened).toHaveLength(1);
  second.links.stop();
});

test("a session's process has the extension open its tab, or hears that it can't", async () => {
  const { links, session, lines } = startLinks();
  const { opener, ticket, link } = session();
  expect(await ask(opener, ticket)).toEqual(NO);
  expect(links.status(TOKEN)).toBeUndefined();

  const extension = connect(link, { onOpen: url => url.includes("fails") ? { error: "No tab" } : undefined });
  await extension.up;
  expect(extension.daemonIsReal).toBe(true);
  expect(links.status(TOKEN)).toMatchObject({ version: "0.2.6", manifest: "0.2.7" });
  expect(await ask(opener, ticket)).toEqual(OPENED);
  expect(await ask(opener, ticket, "chrome-extension://x/connect.html?fails")).toEqual(NO);
  expect(await links.open(TOKEN, `chrome-extension://x/connect.html?own=1&token=${TOKEN}`)).toBe(true);
  expect(extension.opened.map(url => url.split("?")[1])).toEqual(["mcpRelayUrl=1", "fails=", "own=1"]);
  expect(extension.daemonIsReal).toBe(true);
  expect(await ask(opener, ticket, "not an address")).toEqual(NO);
  // Another profile's session doesn't reach this one.
  expect(await links.open("another token", "chrome-extension://x/connect.html")).toBe(false);
  expect(extension.opened).toHaveLength(3);
  expect(lines.join("\n")).not.toContain(TOKEN);
  expect(lines.join("\n")).not.toContain(link.key);
});

test("when the link breaks while a session opens, nobody waits for the answer", async () => {
  const { session } = startLinks(), { opener, ticket, link } = session();
  const extension = connect(link, { onOpen: () => void extension.ws.close() });
  await extension.up;
  const start = Date.now();
  expect(await ask(opener, ticket)).toEqual(NO);
  expect(Date.now() - start).toBeLessThan(5_000);
});

test("the extension reloads for a newer version, and sessions wait for the new one", async () => {
  const { links, session } = startLinks();
  const { opener, ticket, link } = session();
  expect(await links.reload(TOKEN, "0.2.7")).toBe("it has no link");
  let deadline: number | undefined;
  const first = connect(link, { onReload: (version, sessions, until) =>
    (deadline = until, version !== "0.2.7") ? { error: "Version 0.2.7 is in the folder" } : sessions.includes("mine") ? undefined : { error: "Another client is connected" } });
  await first.up;
  expect(await links.reload(TOKEN, "0.2.8")).toBe("Version 0.2.7 is in the folder");
  expect(await links.reload(TOKEN, "0.2.7")).toBe("Another client is connected");
  expect(links.status(TOKEN)?.version).toBe("0.2.6");

  // Not even one that opens before the extension has answered goes to the old one.
  const reloading = links.reload(TOKEN, "0.2.7", ["mine"], 1234), opening = ask(opener, ticket), comingBack = askAgain(opener, link, seal(link));
  expect(await links.reload(TOKEN, "0.2.7")).toBe("it is reloading already");
  expect(links.busy).toBe(true);
  await Bun.sleep(100);
  expect(links.status(TOKEN)).toBeUndefined();
  const later = connect(link, { version: "0.2.7" });
  expect(await reloading).toBeUndefined();
  expect(await opening).toEqual(OPENED);
  expect(await comingBack).toEqual({ opened: true, noTabs: false });
  expect(deadline).toBe(1234);
  expect(links.busy).toBe(false);
  expect(first.opened).toEqual([]);
  expect(later.opened).toHaveLength(2);

  // On a slow computer, the old one connects once more before it ends.
  const slowly = links.reload(TOKEN, "0.2.8");
  await Bun.sleep(50);
  const old = connect(link, { version: "0.2.7" });
  await old.up;
  await Bun.sleep(200);
  old.ws.close();
  await connect(link, { version: "0.2.8" }).up;
  expect(await slowly).toBeUndefined();

  // It came back as it was.
  const again = links.reload(TOKEN, "0.2.9");
  await Bun.sleep(100);
  await connect(link, { version: "0.2.8" }).up;
  expect(await again).toBe("0.2.8 is still running");
});

test("no reload while a session is on its way to the extension", async () => {
  const { links, session } = startLinks(), { opener, ticket, link } = session(), profile = makeProfile();
  const order: string[] = [];
  let stored!: () => void;
  const extension = connect(link, { profile, onProve: () => new Promise(resolve => { stored = resolve; }), onOpen: () => { order.push("open"); }, onReload: () => { order.push("reload"); } });
  await extension.up;
  const opening = ask(opener, ticket, undefined, { folder: profile.folder });
  while (!extension.proofs) await Bun.sleep(5);
  expect(await links.reload(TOKEN, "0.2.7")).toBe("A session is just starting");
  stored();
  expect(await opening).toEqual(OPENED);
  expect(order).toEqual(["open"]);

  // Another profile that is just reloading is not in the way.
  const other = session("synthetic-token-of-profile-b");
  await connect(other.link).up;
  const reloads = [links.reload(TOKEN, "0.2.7"), links.reload("synthetic-token-of-profile-b", "0.2.7")];
  expect(await Promise.all(reloads)).toEqual(["it didn't come back", "it didn't come back"]);
  expect(order).toEqual(["open", "reload"]);
});

test("only the extension, with the right key, gets a link", async () => {
  const { links, session } = startLinks();
  const { link } = session();
  // No connection at all for a page. (Which of the two codes the client gives for that varies.)
  for (const origin of ["https://page.test", "chrome-extension://short", `https://${"a".repeat(32)}`])
    expect(await connect(link, { origin }).up.then(() => "up", e => e.message)).toMatch(/^closed 100[26]/);
  for (const [o, code] of [
    [{ sign: () => "0".repeat(64) }, 1008], [{ sign: () => "" }, 1008],
    // Passing the daemon's own signature back is no proof either.
    [{ sign: (nonces: string[]) => signLink(link, "daemon", [...nonces].reverse()) }, 1008],
  ] as const) expect(await connect(link, o).up.then(() => "up", e => e.message)).toContain(`closed ${code}`);
  expect(await connect({ ...link, id: "f".repeat(32) }).up.catch(e => e.message)).toContain("closed 4401");
  // Signed for another address, as when somebody in between passes the messages on.
  const between = connect(link, { sign: nonces => signLink({ ...link, url: "ws://127.0.0.1:1/link" }, "extension", nonces) });
  expect(await between.up.catch(e => e.message)).toContain("closed 1008");
  expect(links.status(TOKEN)).toBeUndefined();
});

test("the address answers nobody else", async () => {
  const { session } = startLinks();
  const { opener, ticket, link } = session();
  const at = opener.replace("/open", "");
  expect(await ask(opener, "wrong")).toBe(403);
  expect(await ask(opener, "")).toBe(403);
  for (const path of ["/", "/run", "/ping", "/api/overview", "/link"]) expect((await fetch(at + path)).status).toBe(404);
  // A page that reaches it under a name of its own.
  expect(await ask(opener, ticket, undefined, { host: "rebound.test" })).toBe(403);
  // Another daemon's key is of no use here, and says nothing about this one's.
  const other = startLinks().session().link;
  expect(other.key).not.toBe(link.key);
  expect(other.id).not.toBe(link.id);
  expect(await connect({ ...other, url: link.url }).up.catch(e => e.message)).toContain("closed 4401");
});

test("a profile that isn't open: the session's process hears of it, has Chrome load it and asks again", async () => {
  const { links, session, file } = startLinks();
  const { opener, ticket, link } = session();
  const known = () => Object.keys(JSON.parse(readFileSync(file, "utf8")).seen);
  const extension = connect(link);
  await extension.up;
  extension.ws.close();
  await Bun.sleep(50);
  expect(await ask(opener, ticket)).toEqual(CLOSED);
  expect([links.known(TOKEN), links.known("another token"), links.status(TOKEN)]).toEqual([true, false, undefined]);

  const asked = ask(opener, ticket, undefined, { started: true });
  await Bun.sleep(300);
  const again = connect(link);
  expect(await asked).toEqual(OPENED);
  expect(again.opened).toHaveLength(1);
  again.ws.close();
  await Bun.sleep(50);

  // Whoever can't start Chrome only waits a little, and doesn't give it up. After a start in vain it is not known anymore.
  expect(await links.open(TOKEN, "chrome-extension://x/connect.html")).toBe(false);
  expect(known()).toEqual([link.id]);
  expect(await ask(opener, ticket, undefined, { started: true })).toEqual(NO);
  expect(known()).toEqual([]);
  expect(await ask(opener, ticket)).toEqual(NO);
});

test("a session gets the extension that runs in the folder of its profile, and no other", async () => {
  const { links, session, lines } = startLinks(), { opener, ticket, link } = session();
  const original = makeProfile(), copied = makeProfile(), other = makeProfile();
  const extension = connect(link, { profile: original });
  await extension.up;
  // With the token of one profile and the folder of another, as with a wrong entry in the settings.
  expect(await ask(opener, ticket, undefined, { folder: other.folder })).toEqual(NO);
  expect(await links.open(TOKEN, "chrome-extension://x/connect.html", join(other.folder, "missing"))).toBe(false);
  expect(lines.at(-1)).toContain("didn't show that it runs in the session's profile");
  // The copy that is meant isn't running.
  expect(await ask(opener, ticket, undefined, { folder: copied.folder })).toEqual(NO);
  expect(extension.opened).toEqual([]);

  const copy = connect(link, { profile: copied });
  await copy.up;
  for (const { folder } of [original, copied, copied]) expect(await ask(opener, ticket, undefined, { folder })).toEqual(OPENED);
  expect(await links.open(TOKEN, "chrome-extension://x/connect.html", original.folder)).toBe(true);
  expect([extension.opened.length, copy.opened.length]).toEqual([2, 2]);
  // One proof is enough, as long as the link is up.
  const proofs = extension.proofs;
  expect(await ask(opener, ticket, undefined, { folder: original.folder })).toEqual(OPENED);
  expect(extension.proofs).toBe(proofs);
});

// As on macOS without Full Disk Access. For root and on Windows, no folder is closed this way.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a daemon that may not look into the profile's folder says so, and the connect page opens", async () => {
  const { session, lines } = startLinks(), { opener, ticket, link } = session(), { folder } = makeProfile();
  const extension = connect(link), storage = join(folder, "Local Extension Settings");
  await extension.up;
  chmodSync(storage, 0);
  cleanups.push(() => chmodSync(storage, 0o700));
  expect(await ask(opener, ticket, undefined, { folder })).toEqual(NO);
  expect(lines.at(-2)).toContain("can't look into the session's profile (EACCES");
  expect(lines.at(-1)).toContain("opening the connect page instead");
  expect(extension.opened).toEqual([]);
  // One that was in there already comes back anyway: only that extension has its tabs.
  expect(await askAgain(opener, link, seal(link, { folder }))).toEqual({ opened: true, noTabs: false });
  expect(extension.opened).toHaveLength(1);
});

test("an answer counts only from the extension that was asked", async () => {
  const { session } = startLinks(), a = session(), b = session("synthetic-token-of-profile-b");
  const other = connect(b.link);
  const asked = connect(a.link, { onOpen: async () => {
    other.ws.send(JSON.stringify({ id: asked.ids.at(-1), result: {} }));
    await Bun.sleep(200);
    return { error: "No tab" };
  } });
  await Promise.all([asked.up, other.up]);
  expect(await ask(a.opener, a.ticket)).toEqual(NO);
});

test("a number that Chrome's log has in two pieces is asked for once more", async () => {
  const { session } = startLinks(), { opener, ticket, link } = session(), profile = makeProfile(), { store } = profile;
  profile.store = text => { profile.store = store; store(text.slice(0, 9) + "\0" + text.slice(9)); };
  const extension = connect(link, { profile });
  await extension.up;
  expect(await ask(opener, ticket, undefined, { folder: profile.folder })).toEqual(OPENED);
  expect(extension.proofs).toBe(2);
});

test("a profile without a window: the session's process hears of it, and says whether to open one", async () => {
  const { links, session } = startLinks(), { opener, ticket, link } = session();
  const extension = connect(link, { onOpen: (_url, firstWindow) => ({ windowless: !firstWindow }) });
  await extension.up;
  expect(await ask(opener, ticket)).toEqual(WINDOWLESS);
  expect(await links.open(TOKEN, "chrome-extension://x/connect.html")).toBe(false);
  expect(extension.opened).toEqual([]);
  expect(await ask(opener, ticket, undefined, { firstWindow: true })).toEqual(OPENED);
  expect(extension.opened).toHaveLength(1);
});

test("of the sessions that come back at once after a crash, one starts Chrome for the user's window", async () => {
  const { session } = startLinks(), { opener, ticket, link } = session(), profile = makeProfile(), { folder } = profile;
  const askForIt = () => ask(opener, ticket, undefined, { folder, usersWindow: true });
  expect(await Promise.all([askForIt(), askForIt(), askForIt()])).toEqual([true, false, false].map(start => ({ ...NO, start })));
  expect(await ask(opener, ticket, undefined, { folder })).toEqual(NO);
  expect(await ask(opener, ticket, undefined, { folder: `${folder}-2`, usersWindow: true })).toEqual({ ...NO, start: true });
  try {
    setSystemTime(Date.now() + 21_000); // the window has not come, and the others have given up
    expect((await askForIt()).start).toBe(true);
    expect((await askForIt()).start).toBe(false);
  } finally { setSystemTime(); }
  // Now it is there. Chrome may crash again any time.
  let windowless = false;
  const extension = connect(link, { profile, onOpen: () => ({ windowless }) });
  await extension.up;
  expect(await askForIt()).toEqual({ ...OPENED, start: false });
  windowless = true;
  expect(await askForIt()).toEqual({ ...WINDOWLESS, start: true });
});

test("after a restart the same link works, and a session waits for it to come back", async () => {
  const first = startLinks();
  const { link } = first.session();
  await connect(link).up;
  first.links.stop();
  if (process.platform !== "win32") expect(statSync(first.file).mode & 0o777).toBe(0o600);
  expect(readFileSync(first.file, "utf8")).not.toContain(link.key);

  const second = startLinks({ file: first.file });
  const again = second.session();
  expect(again.link).toEqual(link);
  const asked = second.links.open(TOKEN, "chrome-extension://x/connect.html");
  await Bun.sleep(300);
  const extension = connect(link);
  expect(await asked).toBe(true);

  // A copy of the profile runs as well. A session that doesn't name its folder: which of the two is meant?
  const copy = connect(link);
  await copy.up;
  expect(await ask(again.opener, again.ticket)).toEqual(NO);
  expect(second.links.status(TOKEN)).toBeUndefined();
  extension.ws.close();
  await Bun.sleep(50);
  expect(await second.links.open(TOKEN, "chrome-extension://x/connect.html")).toBe(true);
  expect([extension.opened.length, copy.opened.length]).toEqual([1, 1]);
});

test("after a restart, no session waits for a link whose token only a session had", async () => {
  const before = startLinks({ tokens: [] }), { link, opener, ticket } = before.session();
  await connect(link).up;
  expect(await ask(opener, ticket)).toEqual(OPENED);
  before.links.stop();

  // The extension is back before the next session, and forgets the link when it hears that.
  const after = startLinks({ file: before.file, tokens: [] });
  expect(await connect(link).up.catch(e => e.message)).toContain("closed 4401");
  const next = after.session();
  expect(await ask(next.opener, next.ticket)).toEqual(NO);
});

test("a new token ends the old link, and a taken port moves the daemon", async () => {
  const first = startLinks();
  const { link } = first.session();
  first.links.stop();
  const taken = Bun.serve({ hostname: "127.0.0.1", port: Number(new URL(link.url).port), fetch: () => new Response("somebody else") });
  cleanups.push(() => taken.stop(true));
  const second = startLinks({ file: first.file, tokens: ["a new token"] });
  const moved = second.session("a new token").link;
  expect(moved.url).not.toBe(link.url);
  expect(moved.id).not.toBe(link.id);
  expect(await connect({ ...link, url: moved.url }).up.catch(e => e.message)).toContain("closed 4401");
});

test("RECH_LINK_PORT", () => {
  expect([undefined, "", "0", " 13774 ", "off", "No"].map(linkPort)).toEqual([undefined, undefined, 0, 13774, false, false]);
  for (const value of ["-1", "70000", "auto"]) expect(() => linkPort(value)).toThrow("RECH_LINK_PORT");
});

test("an extension that is too slow to show its profile is there all the same", async () => {
  const { links, session } = startLinks(), { opener, link } = session(), profile = makeProfile();
  let isSlow = true;
  const answers: Promise<void>[] = [];
  const slow = () => connect(link, { profile, onProve: async () => { if (isSlow) await answers[answers.push(Bun.sleep(1500)) - 1]; } });
  const extension = slow();
  await extension.up;
  // Only one can be meant.
  expect(await askAgain(opener, link, seal(link, { folder: profile.folder }))).toEqual({ opened: true, noTabs: false });
  // The connection of the worker before is still there, or a copy of the profile is open: it doesn't say which one is meant.
  const other = slow();
  await other.up;
  expect(await askAgain(opener, link, seal(link, { folder: profile.folder }))).toEqual({ opened: false, noTabs: false, busy: true });
  expect([extension.opened.length, other.opened.length]).toEqual([1, 0]);
  // Any other session goes through the connect page, which checks the token.
  expect(await links.open(TOKEN, "chrome-extension://x/connect.html?mcpRelayUrl=2", profile.folder)).toBe(false);
  // One that answers and is in another profile is not there.
  isSlow = false;
  const elsewhere = makeProfile();
  expect(await askAgain(opener, link, seal(link, { folder: elsewhere.folder }))).toEqual({ opened: false, noTabs: false });
  // The late ones still write to the profile's folder, which goes with the test.
  await Promise.all(answers);
  await Bun.sleep(50);
}, 20_000);
