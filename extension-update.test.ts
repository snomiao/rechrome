import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ExtensionUpdate, setsUp, type OpenSession } from "./extension-update.ts";
import { syncExtensionDist } from "./rechrome.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** Chrome with some profiles, each running a version, and the folders on disk. */
function setUp(installed: string, shipped: string, running: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "rech-ext-"));
  roots.push(root);
  const dirs = { shipped: join(root, "shipped"), installed: join(root, "installed"), previous: join(root, "previous") };
  const put = (dir: string, version: string) => {
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version }));
    writeFileSync(join(dir, "lib", "background.mjs"), `worker ${version}`);
  };
  put(dirs.shipped, shipped);
  put(dirs.installed, installed);
  const h = {
    root, dirs, put, running: { ...running } as Record<string, string | undefined>, now: Date.now(), isComplete: true, said: [] as string[], orders: [] as unknown[],
    sessions: {} as Record<string, OpenSession[]>, held: new Map<string, Promise<void>>(),
    /** What the extension does when it is told to reload. */
    reload: (token: string, version: string): string | undefined => { h.running[token] = version; since[token]!++; return undefined; },
    version: (dir: keyof typeof dirs) => { try { return JSON.parse(readFileSync(join(dirs[dir], "manifest.json"), "utf8")).version as string; } catch { return undefined; } },
    session(profile: string, session: string, o: Partial<OpenSession> = {}): OpenSession {
      const s: OpenSession = {
        session, id: `id-${session}`, lastUse: h.now - HOUR, isBusy: false, hasMore: false,
        prepare: async () => async () => { h.orders.push(`open ${session}`); return undefined; }, ...o,
      };
      (h.sessions[profile] ??= []).push(s);
      return s;
    },
    /** Chrome keeps this in one of two files, depending on the platform. */
    developerMode(profile: string, isOn: boolean | undefined, name = "Preferences") {
      const folder = join(root, profile);
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder);
      writeFileSync(join(folder, name), JSON.stringify({ extensions: { ui: isOn === undefined ? {} : { developer_mode: isOn } } }));
      return folder;
    },
    check: () => update.check(),
    waitsFor: (profile: string) => update.waitsFor(profile)?.why,
    later: async (ms: number) => { h.now += ms; await update.check(); },
  };
  const since: Record<string, number> = Object.fromEntries(Object.keys(running).map(token => [token, 1]));
  let update: ExtensionUpdate;
  const start = () => update = new ExtensionUpdate({
    ...dirs, sync: syncExtensionDist, isComplete: () => h.isComplete, log: line => h.said.push(line), now: () => h.now,
    links: {
      status: token => h.running[token] ? { version: h.running[token]!, manifest: h.version("installed")!, since: since[token]! } : undefined,
      reload: async (token, version, sessions) => { h.orders.push([token, version, sessions]); return h.reload(token, version); },
    },
    profiles: async () => Object.keys(running).map(token => ({ name: token, token, folder: join(root, token) })),
    sessions: ({ token }) => h.sessions[token] ?? [],
    hold: (session, until) => h.held.set(session, until),
  });
  for (const profile of Object.keys(running)) h.developerMode(profile, true);
  start();
  return Object.assign(h, { restart: start });
}

test("an idle profile gets the new files and runs them, and the ones from before are kept", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6", home: "0.2.6" });
  await h.check();
  expect([h.version("installed"), h.version("previous")]).toEqual(["0.2.7", "0.2.6"]);
  expect(readFileSync(join(h.dirs.installed, "lib", "background.mjs"), "utf8")).toBe("worker 0.2.7");
  expect(h.orders).toEqual([["work", "0.2.7", []], ["home", "0.2.7", []]]);
  // And that was it.
  await h.later(HOUR);
  expect(h.orders).toHaveLength(2);
  expect(h.waitsFor("work")).toBeUndefined();
});

test("nothing happens without an extension that can reload itself, and none goes back to an older version", async () => {
  const tooOld = setUp("0.2.5", "0.2.7", {});
  await tooOld.check();
  expect([tooOld.version("installed"), existsSync(tooOld.dirs.previous)]).toEqual(["0.2.5", false]);
  const newer = setUp("0.2.8", "0.2.7", { work: "0.2.8" });
  await newer.check();
  expect([newer.version("installed"), newer.orders]).toEqual(["0.2.8", []]);
  // Not set up at all, or half copied.
  rmSync(join(newer.dirs.installed, "manifest.json"));
  await newer.check();
  expect([newer.version("installed"), newer.orders]).toEqual([undefined, []]);
});

test("the files of a rechrome that is just being installed are left alone", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  h.isComplete = false;
  await h.check();
  expect([h.version("installed"), h.orders]).toEqual(["0.2.6", []]);
  h.isComplete = true;
  await h.check();
  expect([h.version("installed"), h.orders.length]).toEqual(["0.2.7", 1]);
});

test("a worker that is older than its files is reloaded, too", async () => {
  // As after `rech setup`, or when Chrome was started again without a reload.
  const h = setUp("0.2.7", "0.2.7", { work: "0.2.6" });
  await h.check();
  expect(h.orders).toEqual([["work", "0.2.7", []]]);
});

test("sessions that are idle open again, the last used first, and their commands wait for that", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  const steps: string[] = [];
  let isHeld = true;
  for (const [name, minutes] of [["old", 50], ["new", 20]] as const) h.session("work", name, {
    lastUse: h.now - minutes * MINUTE,
    prepare: async () => {
      steps.push(`look at ${name}`);
      isHeld &&= !!h.held.get(name);
      return async () => { steps.push(`open ${name}`); await Bun.sleep(1); return undefined; };
    },
  });
  await h.check();
  expect(h.orders).toEqual([["work", "0.2.7", ["id-new", "id-old"]]]);
  expect(steps).toEqual(["look at new", "look at old", "open new", "open old"]);
  expect(isHeld).toBe(true);
  await Promise.all(h.held.values());
  expect(h.said.at(-1)).toContain("2 sessions are open again");
});

test("a session in use keeps the reload waiting, for a day at most", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  const poll = h.session("work", "poll", { lastUse: h.now - MINUTE });
  await h.check();
  expect(h.waitsFor("work")).toBe("session poll is in use");
  // Always in use, but with pauses of a minute.
  for (let i = 0; i < 24; i++) { poll.lastUse = h.now + HOUR - MINUTE; await h.later(HOUR); }
  expect(h.orders).toEqual([]);
  expect(h.said.filter(line => line.includes("goes on running"))).toHaveLength(1);
  poll.lastUse = h.now + HOUR - 5_000;
  await h.later(HOUR);
  expect(h.orders).toEqual([]);
  poll.lastUse = h.now - MINUTE;
  await h.check();
  expect(h.orders).toEqual([["work", "0.2.7", ["id-poll"]], "open poll"]);
});

test("a session that a new process could not be in full waits much longer", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  h.session("work", "routes", { hasMore: true });
  await h.check();
  await h.later(10 * HOUR);
  expect(h.orders).toEqual([]);
  await h.later(2 * HOUR);
  expect(h.orders).toHaveLength(2);

  // Used every few hours, it doesn't hold the new version back for ever either.
  const again = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  const routes = again.session("work", "routes", { hasMore: true });
  const useAndWait = async () => { routes.lastUse = again.now + 2 * HOUR; await again.later(3 * HOUR); };
  for (let i = 0; i < 9; i++) await useAndWait();
  expect(again.waitsFor("work")).toBe("session routes is in use");
  await useAndWait();
  expect(again.orders).toEqual([["work", "0.2.7", ["id-routes"]], "open routes"]);
});

test.each([
  ["a command is running", { isBusy: true }, "session s is in use"],
  ["a page shows a dialog", { prepare: async () => undefined }, "shows a dialog"],
  ["a session doesn't answer", { prepare: async () => { throw new Error("timed out"); } }, "doesn't answer"],
] as [string, Partial<OpenSession>, string][])("no reload while %s", async (_, state, why) => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6", home: "0.2.6" });
  h.session("work", "s", state);
  await h.check();
  expect(h.waitsFor("work")).toContain(why);
  expect(h.orders).toEqual([["home", "0.2.7", []]]); // the other profile has nothing to do with it
  await Promise.all(h.held.values());
});

test("a command or a session that comes in at the last moment goes first", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6", home: "0.2.6" });
  const s: OpenSession = h.session("work", "s", { prepare: async () => { s.isBusy = true; return async () => undefined; } });
  h.session("home", "t", { prepare: async () => { h.session("home", "new"); return async () => undefined; } });
  await h.check();
  expect(h.orders).toEqual([]);
  await Promise.all(h.held.values());
});

test("without Developer mode the extension is left alone, and the log says what to do", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  h.developerMode("work", false);
  await h.check();
  h.developerMode("work", undefined); // never switched on
  await h.later(11 * MINUTE);
  expect(h.said.filter(line => /Developer mode is off.*Press Reload/.test(line))).toHaveLength(1);
  rmSync(h.developerMode("work", true), { recursive: true }); // as for a daemon that macOS keeps out of the folder
  await h.later(11 * MINUTE);
  expect(h.said.at(-1)).toContain("this daemon can't see whether Developer mode is on");
  expect(h.orders).toEqual([]);
  h.developerMode("work", true, "Secure Preferences");
  await h.later(11 * MINUTE);
  expect(h.orders).toHaveLength(1);
});

test("the extension refuses while somebody else is connected: nothing opens again, and it is asked less often", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6", home: "0.2.6" });
  h.session("work", "s");
  const reload = h.reload;
  h.reload = (token, version) => token === "work" ? "Another client is connected" : reload(token, version);
  await h.check();
  await h.later(MINUTE);
  expect(h.orders).toEqual([["work", "0.2.7", ["id-s"]], ["home", "0.2.7", []]]);
  expect(h.waitsFor("work")).toContain("something else is connected to it");
  h.reload = reload;
  await h.later(10 * MINUTE);
  expect(h.orders.slice(2)).toEqual([["work", "0.2.7", ["id-s"]], "open s"]);
});

test("when only the moment is wrong, the extension is asked again at the next check, without a word", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  h.session("work", "s");
  const { reload } = h, answers = ["A session is just starting", "it has no link", "it is reloading already"];
  h.reload = (token, version) => answers.shift() ?? reload(token, version);
  for (let i = 0; i < 4; i++) await h.later(MINUTE / 2);
  expect(h.orders.slice(3)).toEqual([["work", "0.2.7", ["id-s"]], "open s"]);
  expect(h.said.filter(line => line.includes("goes on running"))).toEqual([]);
});

test("an extension from another folder is left alone, and the log says where the new one is", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  h.reload = () => "Version 0.2.6 is in the folder";
  await h.check();
  await h.later(HOUR);
  expect(h.said.filter(line => line.includes(`Chrome loads it from another folder than ${h.dirs.installed}, and version 0.2.6 is in that one`))).toHaveLength(1);
  expect(h.waitsFor("work")).toContain("another folder");
});

test("a version with which no session opens again stays with one profile, until one opens there", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6", home: "0.2.6" });
  let problem: string | undefined = "Extension connection timeout";
  const lost = ["a", "b"].map(name => h.session("work", name, { prepare: async () => async () => problem }));
  await h.check();
  expect(h.said.at(-1)).toMatch(/0 sessions are open again, but not a \(Extension.*The other profiles keep their version until a session opens there/);
  h.sessions.work = []; // they have ended
  h.restart();
  await h.later(HOUR);
  expect(h.orders).toHaveLength(1);
  h.sessions.work = [lost[0]!];
  await h.later(MINUTE);
  expect(h.orders.slice(1)).toEqual([["home", "0.2.7", []]]);

  // One that opens is enough to go on.
  const other = setUp("0.2.6", "0.2.7", { work: "0.2.6", home: "0.2.6" });
  other.session("work", "a", { prepare: async () => async () => "no answer" });
  other.session("work", "b");
  await other.check();
  expect(other.orders).toEqual([["work", "0.2.7", ["id-a", "id-b"]], "open b", ["home", "0.2.7", []]]);
});

test("a reload that goes wrong stays with one profile", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6", home: "0.2.6" });
  h.session("work", "s", { prepare: async () => async () => "no answer" });
  h.reload = token => { h.running[token] = undefined; return "it didn't come back"; };
  await h.check();
  await h.later(HOUR);
  expect(h.orders).toEqual([["work", "0.2.7", ["id-s"]]]);
  expect(h.said.at(-1)).toMatch(/it didn't come back\. Look at it in chrome:\/\/extensions\. .*but not s \(no answer\)/);
  expect(h.waitsFor("work")).toContain("didn't come back");
  h.restart();
  await h.check();
  expect(h.orders).toHaveLength(1);
  // It was only slow, or somebody helped it up.
  h.running.work = "0.2.7";
  h.sessions.work = [];
  await h.later(MINUTE);
  expect(h.orders).toHaveLength(1); // it runs, but does it work?
  h.session("work", "s");
  h.reload = (token, version) => { h.running[token] = version; return undefined; };
  await h.later(MINUTE);
  expect(h.orders.slice(1)).toEqual([["home", "0.2.7", []]]);
});

test("a session that doesn't open again keeps none of the others waiting", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  h.session("work", "a", { prepare: async () => async () => { throw new Error("not now\nstack"); } });
  h.session("work", "b");
  await h.check();
  await Promise.all(h.held.values());
  expect(h.said.at(-1)).toContain("1 session is open again, but not a (not now): `rech open` takes back");
});

test("a command waits only for its own session", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  const slow = Promise.withResolvers<void>();
  h.session("work", "a");
  h.session("work", "b", { prepare: async () => async () => { await slow.promise; return undefined; } });
  const all = h.check();
  while (!h.held.has("a")) await Bun.sleep(1);
  await h.held.get("a");
  expect(h.said.at(-1)).toContain("2 sessions will open again");
  slow.resolve();
  await all;
  expect(h.said.at(-1)).toContain("2 sessions are open again");
});

test("files that can't be written are said once, and no worker is reloaded for them", async () => {
  const h = setUp("0.2.6", "0.2.7", { work: "0.2.6" });
  writeFileSync(join(h.root, "blocked"), "");
  h.dirs.previous = join(h.root, "blocked", "previous");
  const update = new ExtensionUpdate({ ...h.dirs, sync: syncExtensionDist, isComplete: () => true, log: line => h.said.push(line), links: { status: () => ({ version: "0.2.6", manifest: "0.2.6", since: 1 }), reload: async () => { h.orders.push("reload"); return undefined; } },
    profiles: async () => [{ name: "work", token: "work", folder: h.developerMode("work", true) }], sessions: () => [], hold: () => {} });
  await update.check();
  await update.check();
  expect(h.orders).toEqual([]);
  expect(h.said).toHaveLength(1);
  expect(h.version("installed")).toBe("0.2.6");
});

test("what a command leaves in the session's process", () => {
  expect([["route", "**/pay", "--status=200"], ["resize", "390", "844"], ["network", "start"], ["run-code", "async page => { await page.route('**', r => r.abort()) }"], ["run-code", "--filename=set-up.js"],
    ["run-code", "async page => { page.on('dialog', d => d.accept()) }"], ["keydown", "Shift"]].map(setsUp)).toEqual(["routes", "page size", "network capture", "what run-code set up", "what run-code set up", "what run-code set up", "keys held down"]);
  expect([["click", "e5"], ["network", "stop"], ["run-code", "async page => page.title()"], ["run-code", "async page => { await page.click('text=Route (1)') }"], ["eval", "() => document.on('x')"], ["constructor"], []].map(setsUp)).toEqual(Array(7).fill(undefined));
});
