// The daemon's end of the standing link, against a stand-in for the extension (daemonLink.ts in the fork).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ExtensionLinks, linkPort, signLink, type Link } from "./extension-link.ts";

const TOKEN = "synthetic-token-of-profile-a";
const ORIGIN = `chrome-extension://${"a".repeat(32)}`;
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
  const links = new ExtensionLinks({ file, tokens: async () => o.tokens ?? [TOKEN], log: line => lines.push(line), waitMs: { first: 0, started: 1500, once: 1000 }, reloadMs: 1000 });
  links.start(o.port);
  cleanups.push(() => links.stop());
  return { links, file, lines, session: (token = TOKEN) => JSON.parse(links.forSession(token)!) as { opener: string; ticket: string; link: Link } };
}

/** What the extension does. `sign` and `origin` are there to do it wrong. */
function connect(link: Link, o: { origin?: string; sign?: (nonces: string[]) => string; onOpen?: (url: string) => string | undefined; version?: string; onReload?: (version: string) => string | undefined } = {}) {
  const ws = new WebSocket(link.url, { headers: { Origin: o.origin ?? ORIGIN } } as any);
  cleanups.push(() => ws.close());
  const mine = "nonce-of-the-extension";
  const state = { ws, opened: [] as string[], daemonIsReal: undefined as boolean | undefined };
  const up = new Promise<void>((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({ method: "hello", params: { id: link.id, nonce: mine, version: o.version ?? "0.2.6", manifest: "0.2.7" } }));
    ws.onclose = e => reject(new Error(`closed ${e.code} ${e.reason}`));
    ws.onerror = () => {};
    ws.onmessage = e => {
      const m = JSON.parse(String(e.data));
      if (m.method === "hello") {
        state.daemonIsReal = m.params.signature === signLink(link, "daemon", [mine, m.params.nonce]);
        ws.send(JSON.stringify({ method: "ready", params: { signature: (o.sign ?? (nonces => signLink(link, "extension", nonces)))([m.params.nonce, mine]) } }));
        setTimeout(resolve, 50);
      } else if (m.method === "open") {
        state.opened.push(m.params.url);
        const error = o.onOpen?.(m.params.url);
        ws.send(JSON.stringify({ id: m.id, ...(error ? { error } : { result: {} }) }));
      } else if (m.method === "reload") {
        const error = o.onReload?.(m.params.version);
        ws.send(JSON.stringify({ id: m.id, ...(error ? { error } : { result: {} }) }));
      }
    };
  });
  up.catch(() => {});
  return Object.assign(state, { up });
}

const ask = async (opener: string, ticket: string, url = "chrome-extension://x/connect.html?mcpRelayUrl=1", { started, ...headers }: { started?: boolean; host?: string } = {}) => {
  const res = await fetch(opener, { method: "POST", headers: { authorization: `Bearer ${ticket}`, ...headers }, body: JSON.stringify({ url, started }) });
  return res.ok ? await res.json() : res.status;
};

test("a session's process has the extension open its tab, or hears that it can't", async () => {
  const { links, session, lines } = startLinks();
  const { opener, ticket, link } = session();
  expect(await ask(opener, ticket)).toEqual({ opened: false, closed: false });
  expect(links.status(TOKEN)).toBeUndefined();

  const extension = connect(link, { onOpen: url => url.includes("fails") ? "No window" : undefined });
  await extension.up;
  expect(extension.daemonIsReal).toBe(true);
  expect(links.status(TOKEN)).toMatchObject({ version: "0.2.6", manifest: "0.2.7" });
  expect(await ask(opener, ticket)).toEqual({ opened: true, closed: false });
  expect(await ask(opener, ticket, "chrome-extension://x/connect.html?fails")).toEqual({ opened: false, closed: false });
  expect(await links.open(TOKEN, `chrome-extension://x/connect.html?own=1&token=${TOKEN}`)).toBe(true);
  expect(extension.opened.map(url => url.split("?")[1])).toEqual(["mcpRelayUrl=1", "fails=", "own=1"]);
  expect(await ask(opener, ticket, "not an address")).toEqual({ opened: false, closed: false });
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
  expect(await ask(opener, ticket)).toEqual({ opened: false, closed: false });
  expect(Date.now() - start).toBeLessThan(5_000);
});

test("the extension reloads for a newer version, and sessions wait for the new one", async () => {
  const { links, session } = startLinks();
  const { opener, ticket, link } = session();
  expect(await links.reload(TOKEN, "0.2.7")).toBe("it has no link");
  const first = connect(link, { onReload: version => version === "0.2.7" ? undefined : "Version 0.2.7 is in the folder" });
  await first.up;
  expect(await links.reload(TOKEN, "0.2.8")).toBe("Version 0.2.7 is in the folder");
  expect(links.status(TOKEN)?.version).toBe("0.2.6");

  // Not even one that opens before the extension has answered goes to the old one.
  const reloading = links.reload(TOKEN, "0.2.7"), opening = ask(opener, ticket);
  expect(await links.reload(TOKEN, "0.2.7")).toBe("it is reloading already");
  await Bun.sleep(100);
  expect(links.status(TOKEN)).toBeUndefined();
  const later = connect(link, { version: "0.2.7" });
  expect(await reloading).toBeUndefined();
  expect(await opening).toEqual({ opened: true, closed: false });
  expect(first.opened).toEqual([]);
  expect(later.opened).toHaveLength(1);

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
  expect(await ask(opener, ticket)).toEqual({ opened: false, closed: true });
  expect([links.known(TOKEN), links.known("another token"), links.status(TOKEN)]).toEqual([true, false, undefined]);

  const asked = ask(opener, ticket, undefined, { started: true });
  await Bun.sleep(300);
  const again = connect(link);
  expect(await asked).toEqual({ opened: true, closed: false });
  expect(again.opened).toHaveLength(1);
  again.ws.close();
  await Bun.sleep(50);

  // Whoever can't start Chrome only waits a little, and doesn't give it up. After a start in vain it is not known anymore.
  expect(await links.open(TOKEN, "chrome-extension://x/connect.html")).toBe(false);
  expect(known()).toEqual([link.id]);
  expect(await ask(opener, ticket, undefined, { started: true })).toEqual({ opened: false, closed: false });
  expect(known()).toEqual([]);
  expect(await ask(opener, ticket)).toEqual({ opened: false, closed: false });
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

  // A copy of the profile runs as well: which of the two is meant?
  const copy = connect(link);
  await copy.up;
  expect(await ask(again.opener, again.ticket)).toEqual({ opened: false, closed: false });
  expect(second.links.status(TOKEN)).toBeUndefined();
  extension.ws.close();
  await Bun.sleep(50);
  expect(await second.links.open(TOKEN, "chrome-extension://x/connect.html")).toBe(true);
  expect([extension.opened.length, copy.opened.length]).toEqual([1, 1]);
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
