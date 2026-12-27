import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ExtensionUpdate, type OpenSession } from "./extension-update.ts";
import { syncExtensionDist } from "./rechrome.ts";
import type { Hold } from "./session-tabs.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** Chrome with some profiles, each running a version, and the folders on disk. */
function setUp(installed: string, shipped: string, running: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "rech-ext-"));
  roots.push(root);
  const dirs = { shipped: join(root, "shipped"), installed: join(root, "installed"), previous: join(root, "installed-previous") };
  const put = (dir: string, version: string) => {
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version }));
    writeFileSync(join(dir, "lib", "background.mjs"), `worker ${version}`);
  };
  put(dirs.shipped, shipped);
  put(dirs.installed, installed);
  const h = {
    root, dirs, put, running: { ...running } as Record<string, string | undefined>, now: Date.now(), isComplete: true, said: [] as string[],
    /** Each reload, with the sessions that were held for it. */
    reloads: [] as unknown[], reloadBy: [] as number[], sync: syncExtensionDist, held: new Set<string>(), strangers: [] as string[],
    sessions: {} as Record<string, OpenSession[]>,
    /** What the extension does when it is told to reload. */
    reload: async (token: string, version: string): Promise<string | undefined> => { h.running[token] = version; since[token]!++; return undefined; },
    version: (dir: keyof typeof dirs) => { try { return JSON.parse(readFileSync(join(dirs[dir], "manifest.json"), "utf8")).version as string; } catch { return undefined; } },
    session(profile: string, session: string, o: Partial<OpenSession> & { answer?: Partial<Hold>; wouldLose?: string[]; goesOn?: boolean } = {}): OpenSession {
      const s: OpenSession = {
        session, id: `id-${session}`, whyLost: "", lastUse: h.now - HOUR, isBusy: false,
        hold: async (_, evenIfLost) => {
          const isHeld = evenIfLost || !o.wouldLose;
          if (isHeld && o.answer?.isHeld !== false) h.held.add(session);
          return { isHeld, inUse: [], wouldLose: isHeld ? [] : o.wouldLose ?? [], ...o.answer };
        },
        release: async () => { h.held.delete(session); },
        isBack: async () => { h.held.delete(session); return o.goesOn ?? true; },
        ...o,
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
    waitsFor: (profile: string) => update.waitsFor(profile),
    later: async (ms: number) => { h.now += ms; await update.check(); },
  };
  const since: Record<string, number> = Object.fromEntries(Object.keys(running).map(token => [token, 1]));
  let update: ExtensionUpdate;
  const start = () => update = new ExtensionUpdate({
    shipped: dirs.shipped, installed: dirs.installed, sync: (from, to) => h.sync(from, to), isComplete: () => h.isComplete, log: line => h.said.push(line), now: () => h.now,
    links: {
      idOf: token => `link-${token}`,
      status: token => h.running[token] ? { version: h.running[token]!, manifest: h.version("installed")!, since: since[token]! } : undefined,
      reload: async (token, version, sessions, by) => { h.reloadBy.push(by! - Date.now()); h.reloads.push([token, version, sessions, [...h.held].sort()]); return await h.reload(token, version); },
    },
    profiles: async () => Object.keys(running).map(token => ({ name: `profile-${token}`, token, folder: join(root, token) })),
    sessions: ({ token }) => h.sessions[token] ?? [],
    ofUnknownProfile: () => h.strangers,
  });
  for (const profile of Object.keys(running)) h.developerMode(profile, true);
  start();
  return Object.assign(h, { restart: start });
}

test("an idle profile gets the new files and runs them, and the ones from before are kept", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6", home: "0.2.6" });
  await h.check();
  expect([h.version("installed"), h.version("previous")]).toEqual(["0.2.8", "0.2.6"]);
  expect(readFileSync(join(h.dirs.installed, "lib", "background.mjs"), "utf8")).toBe("worker 0.2.8");
  expect(h.reloads).toEqual([["work", "0.2.8", [], []], ["home", "0.2.8", [], []]]);
  expect(h.said).toEqual([
    `extension: version 0.2.8 is in ${h.dirs.installed} now, and 0.2.6 in ${h.dirs.previous}`,
    "extension: profile profile-work runs version 0.2.8 now (it was 0.2.6)", "extension: profile profile-home runs version 0.2.8 now (it was 0.2.6)",
  ]);
  // And that was it.
  await h.later(HOUR);
  expect(h.reloads).toHaveLength(2);
  expect(h.waitsFor("work")).toBeUndefined();
});

test("nothing happens without an extension that can reload itself, and none goes back to an older version", async () => {
  const tooOld = setUp("0.2.5", "0.2.8", {});
  await tooOld.check();
  expect([tooOld.version("installed"), existsSync(tooOld.dirs.previous)]).toEqual(["0.2.5", false]);
  const newer = setUp("0.2.9", "0.2.8", { work: "0.2.9" });
  await newer.check();
  expect([newer.version("installed"), newer.reloads]).toEqual(["0.2.9", []]);
  // Not set up at all, or half copied.
  rmSync(join(newer.dirs.installed, "manifest.json"));
  await newer.check();
  expect([newer.version("installed"), newer.reloads]).toEqual([undefined, []]);
});

test("the files of a rechrome that is just being installed are left alone", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  h.isComplete = false;
  await h.check();
  expect([h.version("installed"), h.reloads]).toEqual(["0.2.6", []]);
  h.isComplete = true;
  await h.check();
  expect([h.version("installed"), h.reloads.length]).toEqual(["0.2.8", 1]);
});

test("a copy that was broken off is finished, and doesn't count as the version from before", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  // The worker is the new one already, the manifest not yet.
  h.sync = (from, to) => {
    if (to !== h.dirs.installed) return syncExtensionDist(from, to);
    writeFileSync(join(to, "lib", "background.mjs"), "worker 0.2.8");
    throw new Error("ENOSPC: no space left on device");
  };
  await h.check();
  expect([h.version("installed"), h.reloads]).toEqual(["0.2.6", []]);
  expect(h.waitsFor("work")).toBe("could not bring it up to date: ENOSPC: no space left on device");
  h.sync = syncExtensionDist;
  h.restart();
  await h.check();
  expect(h.waitsFor("work")).toBeUndefined();
  expect(h.version("installed")).toBe("0.2.8");
  expect(readFileSync(join(h.dirs.previous, "lib", "background.mjs"), "utf8")).toBe("worker 0.2.6");
});

test("a worker that is older than its files is reloaded, too", async () => {
  // As after `rech setup`, or when Chrome was started again without a reload.
  const h = setUp("0.2.8", "0.2.8", { work: "0.2.6" });
  await h.check();
  expect(h.reloads).toEqual([["work", "0.2.8", [], []]]);
});

test("the sessions of the profile are held for the reload, and only those", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6", home: "0.2.6" });
  h.session("work", "a");
  h.session("work", "b");
  h.session("home", "c", { isBusy: true });
  await h.check();
  expect(h.reloads).toEqual([["work", "0.2.8", ["id-a", "id-b"], ["a", "b"]]]);
  expect([...h.held]).toEqual([]);
  expect(h.said.at(-1)).toBe("extension: profile profile-work runs version 0.2.8 now (it was 0.2.6), and its 2 sessions went on");
  expect(h.waitsFor("home")).toBe("0.2.8 follows: session c is in use");
  // Later than that, the sessions may have stopped waiting.
  expect(h.reloadBy[0]).toBeWithin(10_000, 12_001);
});

test("a session in use keeps the reload waiting, but after a day a short pause is enough", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  const poll = h.session("work", "poll");
  const useAndWait = async (pause: number, ms: number) => { poll.lastUse = h.now + ms - pause; await h.later(ms); };
  // Always in use, but with pauses of a minute.
  for (let i = 0; i < 24; i++) await useAndWait(MINUTE, HOUR - MINUTE);
  expect(h.waitsFor("work")).toBe("0.2.8 follows: session poll is in use");
  expect(h.reloads).toEqual([]);
  await useAndWait(10_000, HOUR);
  expect(h.reloads).toEqual([]);
  h.restart(); // the day goes on over that
  await useAndWait(MINUTE, HOUR);
  expect(h.reloads).toEqual([["work", "0.2.8", ["id-poll"], ["poll"]]]);
});

test("a session that would lose something keeps the reload waiting, until nobody has used it for half a day", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  h.session("work", "a");
  h.session("work", "routes", { wouldLose: ["page.route()", "being offline"] });
  await h.check();
  expect(h.waitsFor("work")).toBe("0.2.8 follows: session routes would lose page.route(), being offline. It comes once that session is closed, or hasn't been used for 12 hours");
  expect([...h.held]).toEqual([]); // the other one doesn't wait for nothing
  for (let i = 0; i < 10; i++) await h.later(HOUR);
  expect(h.reloads).toEqual([]);
  expect(h.said.filter(line => line.includes("would lose"))).toHaveLength(1);
  await h.later(2 * HOUR);
  expect(h.reloads).toHaveLength(1);
});

test.each([["loses something", ["page.route()"]], ["doesn't answer", []]])("a session that %s is only asked every five minutes, and once it is closed, the reload comes at once", async (_, wouldLose) => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  let asked = 0;
  h.session("work", "s", { hold: async () => { asked++; return { isHeld: false, inUse: [], wouldLose }; } });
  h.session("work", "other");
  for (let i = 0; i < 11; i++) await h.later(30_000);
  expect(asked).toBe(2);
  h.sessions.work!.pop();
  await h.later(30_000);
  expect(asked).toBe(2);
  h.sessions.work = [];
  await h.later(30_000);
  expect(h.reloads).toHaveLength(1);
});

test("a session that would end with the reload keeps it waiting until it is closed", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  h.session("work", "a");
  h.session("work", "old", { id: undefined, whyLost: "its process is from an older rechrome" });
  await h.check();
  expect(h.waitsFor("work")).toBe("0.2.8 follows: session old would end with it: its process is from an older rechrome. It comes once that one is closed");
  await h.later(48 * HOUR);
  expect(h.reloads).toEqual([]);
  h.sessions.work!.pop();
  await h.later(30_000);
  expect(h.reloads).toHaveLength(1);
});

test.each([
  ["a command is running", { isBusy: true }, "session s is in use"],
  ["one has just begun", { answer: { isHeld: false, inUse: ["a command"] } }, "session s is in use (a command)"],
  ["a session doesn't answer", { hold: async () => { throw new Error("timed out"); } }, "session s doesn't answer"],
] as [string, Partial<OpenSession>, string][])("no reload while %s", async (_, state, why) => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6", home: "0.2.6" });
  h.session("work", "other");
  h.session("work", "s", state);
  await h.check();
  expect(h.waitsFor("work")).toBe(`0.2.8 follows: ${why}`);
  expect(h.reloads).toEqual([["home", "0.2.8", [], []]]); // the other profile has nothing to do with it
  expect([...h.held]).toEqual([]);
  // It passes: the next look may already find nothing.
  h.sessions.work = [];
  await h.later(30_000);
  expect(h.reloads).toHaveLength(2);
});

test("without Developer mode the extension is left alone, and the log says what to do", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  h.developerMode("work", false);
  await h.check();
  h.developerMode("work", undefined); // never switched on
  await h.later(6 * MINUTE);
  expect(h.said.filter(line => /Developer mode is off.*Press Reload/.test(line))).toHaveLength(1);
  rmSync(h.developerMode("work", true), { recursive: true }); // as for a daemon that macOS keeps out of the folder
  await h.later(6 * MINUTE);
  expect(h.said.at(-1)).toContain("this daemon can't see whether Developer mode is on");
  expect(h.reloads).toEqual([]);
  // For who is signed in to Chrome, the account's setting comes first.
  const folder = h.developerMode("work", true), account = (isOn: boolean) => writeFileSync(join(folder, "Secure Preferences"), JSON.stringify({ account_values: { extensions: { ui: { developer_mode: isOn } } }, extensions: { ui: { developer_mode: !isOn } } }));
  account(false);
  await h.later(6 * MINUTE);
  expect(h.reloads).toEqual([]);
  account(true);
  // It may be in the other file than the local setting.
  writeFileSync(join(folder, "Preferences"), JSON.stringify({ account_values: { extensions: { ui: { developer_mode: true } } } }));
  writeFileSync(join(folder, "Secure Preferences"), JSON.stringify({ extensions: { ui: { developer_mode: false } } }));
  await h.later(6 * MINUTE);
  expect(h.reloads).toHaveLength(1);
});

test("an extension that doesn't want to reload now goes on as it is, and so do its sessions", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  h.session("work", "a");
  let why = "A session is just starting";
  h.reload = async () => why;
  const waits = async (ms: number) => { await h.later(ms); expect([...h.held]).toEqual([]); return h.waitsFor("work"); };
  expect(await waits(0)).toBe("0.2.8 follows soon");
  expect(await waits(30_000)).toBe("0.2.8 follows soon");
  expect(h.reloads).toHaveLength(2);
  why = "Another client is connected";
  expect(await waits(30_000)).toBe("0.2.8 follows: something else is connected to it that would end: a second daemon or plain Playwright");
  h.strangers = ["x", "y"];
  expect(await waits(5 * MINUTE)).toBe("0.2.8 follows: something else is connected to it that would end: sessions x, y, from an older rechrome, or plain Playwright");
  why = "Version 0.2.7 is in the folder";
  expect(await waits(5 * MINUTE)).toBe(`0.2.8 follows: Chrome loads it from another folder than ${h.dirs.installed}, with version 0.2.7 in it. Load unpacked ${h.dirs.installed} there, on top of the one it has`);
  why = "Version 0.2.8 needs Chrome 140";
  expect(await waits(5 * MINUTE)).toBe("0.2.8 follows: Version 0.2.8 needs Chrome 140, and this one is older. Restart Chrome, or update it");
  why = "After a reload for 0.2.8, 0.2.6 was still running";
  expect(await waits(5 * MINUTE)).toBe("0.2.8 follows: After a reload for 0.2.8, 0.2.6 was still running. Press Reload at chrome://extensions");
  expect(existsSync(`${h.dirs.installed}-failed.json`)).toBe(false); // nothing went wrong
});

test("a version that doesn't come back stays with the first profile, until somebody has helped it up", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6", home: "0.2.6" });
  h.session("work", "a", { goesOn: false });
  h.reload = async token => { h.running[token] = undefined; return "it didn't come back"; };
  await h.check();
  expect(h.reloads).toHaveLength(1);
  expect(h.said.at(-1)).toContain(`put what is in ${h.dirs.previous} into ${h.dirs.installed}, then press Reload`);
  h.restart(); // the next daemon knows it, too
  await h.later(25 * HOUR);
  expect(h.reloads).toHaveLength(1);
  const why = "it didn't come back. Look at it at chrome://extensions: switch it on, or press Reload";
  expect(h.waitsFor("work")).toBe(`0.2.8 went wrong: ${why}`);
  expect(h.waitsFor("home")).toBe(`0.2.8 follows: it went wrong in profile profile-work: ${why}`);

  h.running.work = "0.2.8";
  h.reload = async (token, version) => { h.running[token] = version; return undefined; };
  await h.later(30_000);
  expect(h.reloads.slice(1)).toEqual([["home", "0.2.8", [], []]]);
  expect([h.waitsFor("work"), h.waitsFor("home")]).toEqual([undefined, undefined]);
});

test("whoever goes back to the version from before keeps it, and gets the next one", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  h.reload = async token => { h.running[token] = undefined; return "it didn't come back"; };
  await h.check();
  syncExtensionDist(h.dirs.previous, h.dirs.installed);
  h.running.work = "0.2.6";
  await h.later(HOUR);
  expect([h.version("installed"), h.reloads.length, h.waitsFor("work")]).toEqual(["0.2.6", 1, undefined]);
  h.put(h.dirs.shipped, "0.2.9");
  h.reload = async (token, version) => { h.running[token] = version; return undefined; };
  await h.later(HOUR);
  expect([h.version("installed"), h.version("previous"), h.running.work]).toEqual(["0.2.9", "0.2.6", "0.2.9"]);
});

test("whoever goes back from a version that came up keeps the one from before, too, and what they have changed in it", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  await h.check();
  expect(h.running.work).toBe("0.2.8");
  syncExtensionDist(h.dirs.previous, h.dirs.installed);
  const worker = join(h.dirs.installed, "lib", "background.mjs");
  writeFileSync(worker, "my worker");
  h.running.work = "0.2.6";
  h.restart();
  await h.later(30_000);
  expect([h.version("installed"), h.reloads.length, readFileSync(worker, "utf8")]).toEqual(["0.2.6", 1, "my worker"]);
  expect(h.waitsFor("work")).toBe("somebody went back from 0.2.8, so it stays until a newer version comes. `rech setup` brings 0.2.8 again");
  h.put(h.dirs.shipped, "0.2.9");
  await h.later(30_000);
  expect([h.version("installed"), h.running.work, h.waitsFor("work")]).toEqual(["0.2.9", "0.2.9", undefined]);
  expect(readFileSync(join(h.dirs.previous, "lib", "background.mjs"), "utf8")).toBe("my worker");
});

test("a version that goes wrong stays with the first profile even if that can't be written down", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6", home: "0.2.6" });
  mkdirSync(`${h.dirs.installed}-failed.json`);
  h.reload = async token => { h.running[token] = undefined; return "it didn't come back"; };
  await h.check();
  await h.later(HOUR);
  expect(h.reloads).toHaveLength(1);
  expect(h.said.join("\n")).toContain("version 0.2.8 went wrong in profile profile-work");
  expect(h.waitsFor("home")).toStartWith("0.2.8 follows: it went wrong in profile profile-work");
});

test("a folder that is only a link to another one is not written to", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" }), checkout = join(h.root, "checkout");
  renameSync(h.dirs.installed, checkout);
  symlinkSync(checkout, h.dirs.installed, "junction");
  await h.check();
  expect([h.version("installed"), h.version("previous"), h.reloads]).toEqual(["0.2.6", undefined, []]);
  expect(h.waitsFor("work")).toContain("is a link");
});

test("the next version gets into the folder though the one that went wrong has no link", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" });
  h.reload = async token => { h.running[token] = undefined; return "it didn't come back"; };
  await h.check();
  h.put(h.dirs.shipped, "0.2.9");
  await h.later(HOUR);
  // The way back leads to the one that worked.
  expect([h.version("installed"), h.version("previous")]).toEqual(["0.2.9", "0.2.6"]);
});

test("a version with which no session could go on comes to the other profiles once none is open there", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6", home: "0.2.6", empty: "0.2.6" });
  h.session("work", "a", { goesOn: false });
  h.session("work", "b", { goesOn: false });
  h.session("home", "c");
  await h.check();
  expect(h.reloads.map(r => (r as string[])[0])).toEqual(["work", "empty"]);
  expect(h.waitsFor("work")).toBeUndefined();
  expect(h.waitsFor("home")).toBe("0.2.8 follows: no session in profile profile-work could go on with it. It comes once none is open here");
  h.sessions.home = [];
  await h.later(30_000);
  expect(h.reloads).toHaveLength(3);
});

test("one session of several that ends is no reason to stop", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6", home: "0.2.6" });
  h.session("work", "a", { goesOn: false });
  h.session("work", "b");
  h.session("home", "c");
  await h.check();
  expect(h.said).toContain("extension: profile profile-work runs version 0.2.8 now (it was 0.2.6), and its session went on, but not a");
  expect(h.reloads).toHaveLength(2);
});

test("files that could not be replaced are said to be so, and tried again", async () => {
  const h = setUp("0.2.6", "0.2.8", { work: "0.2.6" }), { sync } = h;
  // As cpSync() in Bun 1.3 did it: no error, and the old files are still there.
  h.sync = (from, to) => existsSync(to) ? false : sync(from, to);
  await h.check();
  expect(h.said).toEqual([`extension: could not bring it up to date: the files in ${h.dirs.installed} could not be replaced`]);
  expect(h.reloads).toEqual([]);
  h.sync = sync;
  await h.later(6 * MINUTE);
  expect([h.version("installed"), h.version("previous"), h.running.work]).toEqual(["0.2.8", "0.2.6", "0.2.8"]);
});
