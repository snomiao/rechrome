import { afterAll, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterGuide, buildOpenPageHtml, chromePageArguments, EXTENSION_ID, extensionProgress, fileView, guideNeed, isBehind, isSameFolder, langOf, newViewFolder, nextStep, ONBOARD_TEXT,
  openAtScreen, openWindowsView, renewWorker, runningVersion, runOnboarding, setupLog, showTheWay, STATUS_PAGE, workerStep, type ExtensionProgress, type Facts, type Onboarding, type OpenPage, type View, type WindowEvent, type WindowState,
} from "./onboard.ts";

const root = mkdtempSync(join(tmpdir(), "rech-onboard-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PROFILE = "Profile 1", WINDOWS_EPOCH = 11_644_473_600_000;

let home: string, chrome: string, ours: string;
beforeEach(() => {
  home = mkdtempSync(join(root, "home-"));
  chrome = join(home, "Chrome");
  ours = join(home, ".rechrome", "extension");
  mkdirSync(ours, { recursive: true });
  mkdirSync(join(chrome, PROFILE), { recursive: true });
});

type Settings = { devMode?: boolean; account?: boolean; path?: string; loadedAt?: number; more?: object };
/** What Chrome writes into one of its two files. */
function writeSettings(name: "Preferences" | "Secure Preferences", { devMode, account, path, loadedAt = 1000, more }: Settings, profile = PROFILE) {
  mkdirSync(join(chrome, profile), { recursive: true });
  writeFileSync(join(chrome, profile, name), JSON.stringify({
    ...(account === undefined ? {} : { account_values: { extensions: { ui: { developer_mode: account } } } }),
    extensions: {
      ui: devMode === undefined ? {} : { developer_mode: devMode },
      settings: path ? { [EXTENSION_ID]: { path, last_update_time: String((loadedAt + WINDOWS_EPOCH) * 1000), ...more } } : {},
    },
  }));
}
const progress = () => extensionProgress(chrome, PROFILE, ours);

// ---------- progress ----------

test("Developer mode is found in either file, and the account's value comes first, whichever file has it", () => {
  const mode = (preferences: Settings | undefined, secure: Settings | undefined) => {
    rmSync(join(chrome, PROFILE), { recursive: true });
    mkdirSync(join(chrome, PROFILE));
    if (preferences) writeSettings("Preferences", preferences);
    if (secure) writeSettings("Secure Preferences", secure);
    return progress().devMode;
  };
  expect(mode({ devMode: true }, undefined)).toBe(true);
  expect(mode({}, { devMode: true })).toBe(true);
  expect(mode({}, {})).toBe(false); // never switched on
  expect(mode({ devMode: false }, undefined)).toBe(false);
  expect(mode({ account: true }, { devMode: false })).toBe(true);
  expect(mode({ devMode: true }, { account: false })).toBe(false);
  expect(mode({ account: false, devMode: true }, { devMode: true })).toBe(false);
});

test("what can't be read is unknown, not off", () => {
  expect(progress()).toMatchObject({ isReadable: false, devMode: undefined, path: undefined, enabled: false });
  writeFileSync(join(chrome, PROFILE, "Preferences"), '{"extensions":{"ui":{"devel'); // Chrome is just writing it
  expect(progress()).toMatchObject({ isReadable: false, devMode: undefined });
  writeSettings("Secure Preferences", { devMode: false });
  expect(progress()).toMatchObject({ isReadable: false, devMode: undefined }); // the other one may say more
  writeSettings("Secure Preferences", { devMode: true, path: ours });
  expect(progress()).toMatchObject({ isReadable: true, devMode: true, isOurs: true });
  rmSync(join(chrome, PROFILE, "Preferences"));
  mkdirSync(join(chrome, PROFILE, "Preferences")); // can't be read as a file
  writeSettings("Secure Preferences", {});
  expect(progress().isReadable).toBe(false);
});

test("the folder that Chrome has: ours, another one, switched off, loaded again, and only in this profile", () => {
  writeSettings("Preferences", { devMode: true });
  writeSettings("Preferences", { devMode: true, path: ours }, "Profile 2");
  expect(progress()).toMatchObject({ isReadable: true, isOurs: false, enabled: false });
  writeSettings("Secure Preferences", { path: ours, loadedAt: 5000 });
  expect(progress()).toMatchObject({ path: ours, isOurs: true, enabled: true, loadedAt: 5000 });
  writeSettings("Secure Preferences", { path: ours, loadedAt: 9000, more: { service_worker_registration_info: { version: "0.2.9" } } });
  expect(progress()).toMatchObject({ loadedAt: 9000, worker: "0.2.9" });
  writeSettings("Secure Preferences", { path: join(home, "checkout") });
  expect(progress()).toMatchObject({ path: join(home, "checkout"), isOurs: false, enabled: true });
  for (const [more, enabled] of [[{ state: 0 }, false], [{ state: 1 }, true], [{ disable_reasons: [1] }, false], [{ disable_reasons: [] }, true], [{ disable_reasons: 1 }, false], [{ disable_reasons: 0 }, true]] as const) {
    writeSettings("Secure Preferences", { path: ours, more });
    expect(progress().enabled).toBe(enabled);
  }
});

test("the same folder is recognised behind a link, and on Windows in other letters", () => {
  if (process.platform !== "win32") {
    symlinkSync(ours, join(home, "link"));
    expect(isSameFolder(join(home, "link"), ours)).toBe(true);
  }
  expect(isSameFolder("C:\\Users\\Me\\X", "c:\\users\\me\\x", "win32")).toBe(true);
  expect(isSameFolder("/Users/Me/X", "/users/me/x", "linux")).toBe(false);
});

test("the old version runs when Chrome says so, or loaded the folder before its files changed", () => {
  expect(isBehind({ worker: "0.2.8", loadedAt: 9 }, "0.2.9", 5)).toBe(true);
  expect(isBehind({ worker: "0.2.9", loadedAt: 4 }, "0.2.9", 5)).toBe(true);
  expect(isBehind({ worker: "0.2.9", loadedAt: 9 }, "0.2.9", 5)).toBe(false);
  expect(isBehind({ worker: undefined, loadedAt: NaN }, "0.2.9", 5)).toBe(false);
});

const loaded: ExtensionProgress = { isReadable: true, devMode: true, path: "/ours", isOurs: true, enabled: true, loadedAt: 1000 };
const empty: ExtensionProgress = { isReadable: true, devMode: false, isOurs: false, enabled: false, loadedAt: NaN };
const unseen: ExtensionProgress = { ...empty, isReadable: false, devMode: undefined };

test.each<[string, Partial<Facts>, string]>([
  ["nothing yet", { ...empty, isPageOpen: false }, "openPage"],
  ["nothing can be seen yet", { ...unseen, isPageOpen: false }, "openPage"],
  ["nothing can be seen", unseen, "cannotSee"],
  ["Developer mode is off", empty, "developerMode"],
  ["the person says that it is on", { ...empty, saysItIsOn: true }, "drag"],
  ["Developer mode is on", { ...empty, devMode: true }, "drag"],
  ["Developer mode is unknown", { ...empty, devMode: undefined }, "drag"],
  ["another folder", { ...loaded, isOurs: false }, "otherFolder"],
  ["another folder, without Developer mode", { ...loaded, isOurs: false, devMode: false }, "developerMode"],
  ["switched off", { ...loaded, enabled: false }, "switchOn"],
  ["the old version runs", { ...loaded, isOld: true }, "dragAgain"],
  ["there, without a token", { ...loaded, hasToken: false }, "statusPage"],
  ["there, with its token", { ...loaded, hasToken: true }, "done"],
  ["there", loaded, "done"],
  ["there before the page opened", { ...loaded, isPageOpen: false }, "done"],
])("next step: %s", (_name, facts, step) => {
  expect(nextStep({ ...empty, isPageOpen: true, ...facts })).toBe(step as never);
});

test("somebody is only asked for what doesn't come by itself, and nobody is waited for who may not be there", () => {
  const need = (progress: Partial<ExtensionProgress>, isOld = false, hasSomebody = true, platform: NodeJS.Platform = "win32") =>
    guideNeed({ progress: { ...loaded, ...progress }, isOld, wanted: "0.3.0", hasSomebody, platform });
  expect(need({ path: undefined, isOurs: false, enabled: false }, false, false)).toBe("must");
  expect(need({ enabled: false }, false, false)).toBe("must");
  expect(need({ worker: "0.3.0" })).toBe("no");
  expect(need({ worker: "0.2.5" }, true)).toBe("may");
  expect(need({ worker: undefined }, true)).toBe("may");
  expect(need({ worker: "0.2.9" }, true)).toBe("no"); // it reloads itself
  expect(need({ worker: "0.3.0" }, true)).toBe("may"); // not for the same version
  expect(need({ worker: "0.2.9", isOurs: false })).toBe("may"); // that one reloads the other folder
  expect(need({ worker: "0.2.5" }, true, false)).toBe("no");
  expect(need({ isOurs: false }, false, false)).toBe("no");
  expect(need({ worker: "0.2.9" }, true, false, "darwin")).toBe("may");
});

test("who closed the optional window isn't asked again, and who didn't touch it isn't there", () => {
  const person = { isThere: true, hasLoadedAgain: false, hasDeclined: false }, optional = { again: true, optional: true };
  expect(afterGuide(person, "closed", optional)).toEqual({ ...person, hasDeclined: true });
  expect(afterGuide(person, "closed", { again: false, optional: false })).toEqual(person);
  expect(afterGuide(person, "ignored", optional)).toEqual({ ...person, isThere: false });
  expect(afterGuide({ ...person, isThere: false }, "done", { again: false, optional: false })).toEqual(person);
  expect(afterGuide(person, "done", optional)).toEqual({ ...person, hasLoadedAgain: true });
  expect(afterGuide(person, "webGuide", optional)).toEqual(person);
});

// ---------- texts ----------

test("every language has the same texts, and none is empty", () => {
  const { en, ...others } = ONBOARD_TEXT;
  for (const texts of Object.values(others)) {
    expect(Object.keys(texts).sort()).toEqual(Object.keys(en).sort());
    for (const text of Object.values(texts)) expect(typeof text === "function" ? text("X") : text).toMatch(typeof text === "function" ? /X/ : /\S/);
  }
  expect(["zh-CN", "zh", "ja-JP", "ja,en;q=0.8", "en-US", "de", "", null, undefined].map(langOf)).toEqual(["zh", "zh", "ja", "ja", "en", "en", "en", "en", "en"]);
});

test("nobody is told to remove the extension: that would delete the token of the profile", () => {
  for (const texts of Object.values(ONBOARD_TEXT)) expect(texts.otherFolder("/x")).not.toMatch(/remove|delete|删除|移除|削除/i);
});

test("the page has the number in its title, says what to do, and has no field that could pass for the address bar", () => {
  for (const lang of ["en", "zh", "ja"] as const) {
    const html = buildOpenPageHtml("0123abcd", lang);
    expect(html).toMatch(/<title>[^<]*0123abcd<\/title>/);
    expect(html).toContain("<code>chrome://extensions/</code>");
    expect(html).toContain(ONBOARD_TEXT[lang].pageHelp);
    expect(html).not.toMatch(/<input|<textarea|contenteditable|\/setup\//);
  }
});

test("Chrome is started with the profile and our page only, and never for a profile that isn't there", () => {
  const url = "http://127.0.0.1:4321/setup/abc/open/0123";
  expect(chromePageArguments(chrome, PROFILE, url)).toEqual(["--profile-directory=Profile 1", "--new-window", url]);
  for (const profile of ["Profile 9", "", ".", "..", "../Chrome/Profile 1", 'Profile 1" --x="']) expect(() => chromePageArguments(chrome, profile, url)).toThrow("no profile folder");
  expect(chromePageArguments(chrome, PROFILE, STATUS_PAGE)).toEqual(["--profile-directory=Profile 1", STATUS_PAGE]);
  for (const other of ["chrome://extensions/", STATUS_PAGE.replace("status", "connect"), STATUS_PAGE.replace("mmlm", "aaaa"), "https://example.com/", "http://127.0.0.1:1/x y", 'http://127.0.0.1:1/"']) expect(() => chromePageArguments(chrome, PROFILE, other)).toThrow();
});

test("over SSH on Windows no Chrome is started: whoever is at the screen is told what to open, and where", async () => {
  const run = async (sessionId: number | undefined) => {
    const said: string[] = [];
    let opened = 0;
    await openAtScreen({ sessionId, profile: "me@example.com", address: STATUS_PAGE, open: () => { opened++; }, say: text => said.push(text) });
    return { opened, said };
  };
  expect(await run(0)).toEqual({ opened: 0, said: [`At the screen of this computer, open this in Chrome, in the profile me@example.com: ${STATUS_PAGE}`] });
  expect(await run(2)).toEqual({ opened: 1, said: [] });
  expect(await run(undefined)).toEqual({ opened: 1, said: [] });
});

// ---------- the loop ----------

const PAGE: OpenPage = { id: "0123", chrome: "chrome.exe", args: ["--profile-directory=Profile 1", "--new-window", "http://127.0.0.1:1/setup/x/open/0123"] };
const SHOWN: WindowEvent[] = [{ event: "started", lang: "en-US" }, { event: "shown" }];

const STARTED = { event: "started", lang: "en-US", pid: 4711 };

/** Plays a window. `script` says what happens in which second, and what Chrome has written by then. */
function play(script: Record<number, { events?: WindowEvent[]; chrome?: ExtensionProgress; abort?: true; dies?: true }>, more: Partial<Onboarding> = {}) {
  let second = 0, facts = more.facts?.() ?? empty;
  const states: WindowState[] = [], said: string[] = [], ends: string[] = [], stop = new AbortController();
  let shown = 0, isAlive = true;
  const enter = () => { const now = script[second]; if (now?.chrome) facts = now.chrome; if (now?.abort) stop.abort(); if (now?.dies) isAlive = false; };
  enter();
  const view: View = {
    write: state => { states.push(structuredClone(state)); },
    events: () => script[second]?.events ?? [],
    isAlive: () => isAlive,
    isShown: () => { shown++; },
    end: how => { ends.push(how); },
  };
  const options: Onboarding = {
    view, profile: "Someone", folder: "/home/.rechrome/extension", page: PAGE, say: text => said.push(text), signal: stop.signal,
    ...more, facts: () => facts, now: () => second * 1000, sleep: async () => { if (++second > 1000) throw new Error("it never ends"); enter(); },
  };
  return { options, states, said, ends, shown: () => shown, second: () => second };
}

test("the whole way: each step is ticked once Chrome has written it down", async () => {
  const p = play({
    0: { events: [{ event: "started", lang: "ja-JP" }] }, 2: { events: [{ event: "shown" }] }, 4: { events: [{ event: "pageOpened" }] },
    8: { chrome: { ...empty, devMode: true } }, 10: { events: [{ event: "dragged", effect: "Copy" }] }, 15: { chrome: loaded },
  });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.shown()).toBe(1);
  expect(p.ends).toEqual(["leave"]);
  expect(p.states[0]).toMatchObject({ lang: "ja", title: ONBOARD_TEXT.ja.title, note: { text: ONBOARD_TEXT.ja.opening }, page: PAGE, drag: { path: "/home/.rechrome/extension" } });
  expect(p.states[5]!.buttons.map(b => b.id)).toEqual(["openPage", "copyPath", "isOn"]);
  expect(p.states[5]!.steps.map(s => s.done)).toEqual([false, false]);
  expect(p.states[9]!.steps.map(s => s.done)).toEqual([true, false]);
  expect(p.states.at(-1)).toMatchObject({ close: 8, note: { kind: "good" }, steps: [{ done: true }, { done: true }] });
  expect(p.said).toEqual([ONBOARD_TEXT.en.developerMode.slice(3), ONBOARD_TEXT.en.drag.slice(3)]);
  // Without a new number, the window takes setup for gone.
  expect(new Set(p.states.map(s => s.beat)).size).toBe(p.states.length);
});

test("the window opens the extension's page and stays until setup has the token", async () => {
  const statusPage = { chrome: "chrome.exe", args: ["--profile-directory=Profile 1", STATUS_PAGE] };
  const p = play({ 1: { events: [...SHOWN, { event: "pageOpened" }], chrome: { ...empty, devMode: true } }, 5: { chrome: loaded } }, { statusPage, hasToken: () => p.second() >= 300 });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.second()).toBe(300);
  expect(p.states[4]!.statusPage).toBeUndefined();
  for (const state of [p.states[5]!, p.states[299]!]) {
    expect(state).toMatchObject({ statusPage, note: { text: ONBOARD_TEXT.en.statusPage }, buttons: [{ id: "statusPage" }], steps: [{ done: true }, { done: true }] });
    expect(state.close).toBeUndefined();
    expect(state.page).toBeUndefined();
  }
  expect(p.states.at(-1)).toMatchObject({ close: 8, note: { text: ONBOARD_TEXT.en.done } });
  expect(p.said.at(-1)).toBe(ONBOARD_TEXT.en.statusPage);
});

test("a window that setup can do without closes after 3 minutes in which nobody did anything", async () => {
  const old = { facts: () => loaded, again: true, optional: true };
  const ignored = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] } }, old);
  expect(await runOnboarding(ignored.options)).toEqual({ how: "ignored" });
  expect(ignored.second()).toBe(182);
  expect(ignored.states.at(-1)!.close).toBe(0);
  expect(ignored.ends).toEqual(["leave"]);
  expect(ignored.states[3]!.note.text).toContain(ONBOARD_TEXT.en.optional);
  // Whoever is still at it has more time, and so has everybody whose help is needed.
  const busy = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 170: { events: [{ event: "dragged", effect: "None" }] }, 300: { chrome: { ...loaded, loadedAt: 2000 } } }, old);
  expect(await runOnboarding(busy.options)).toEqual({ how: "done" });
  const needed = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 800: { chrome: loaded } });
  expect(await runOnboarding(needed.options)).toEqual({ how: "done" });
  expect(needed.states[3]!.note.text).not.toContain(ONBOARD_TEXT.en.optional);
});

test("a first look that fails doesn't pass for a new load", async () => {
  const p = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 2: { chrome: loaded }, 9: { chrome: { ...loaded, loadedAt: 2000 } } }, { facts: () => unseen, again: true });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.second()).toBe(9);
  // Chrome doesn't say when: that is no new load either.
  const never = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 3: { chrome: { ...loaded, loadedAt: NaN } }, 6: { events: [{ event: "closed" }] } }, { facts: () => loaded, again: true });
  expect(await runOnboarding(never.options)).toEqual({ how: "closed" });
});

test("a window that says nothing for 20 s was never there", async () => {
  const p = play({});
  expect(await runOnboarding(p.options)).toEqual({ how: "notShown" });
  expect(p.second()).toBe(21);
  expect(p.states.every(s => s.lang === null)).toBe(true);
  expect(p.ends).toEqual(["remove"]);
});

test("a window whose process runs has a minute to come up", async () => {
  const slow = play({ 4: { events: [STARTED] }, 45: { events: [{ event: "shown" }] }, 50: { chrome: loaded } });
  expect(await runOnboarding(slow.options)).toEqual({ how: "done" });
  const never = play({ 4: { events: [STARTED] } });
  expect(await runOnboarding(never.options)).toEqual({ how: "notShown" });
  expect(never.second()).toBe(61);
});

test("a window that fails says why", async () => {
  const p = play({ 1: { events: [{ event: "failed", why: "no desktop\nat line 1" }] } });
  expect(await runOnboarding(p.options)).toEqual({ how: "notShown", why: "no desktop" });
});

test("the person closes the window", async () => {
  const p = play({ 1: { events: SHOWN }, 3: { events: [{ event: "closed" }] } });
  expect(await runOnboarding(p.options)).toEqual({ how: "closed" });
  expect(p.ends).toEqual(["remove"]);
});

test("setup ends first: the window is told to close at once", async () => {
  const p = play({ 1: { events: SHOWN }, 3: { abort: true } });
  expect(await runOnboarding(p.options)).toEqual({ how: "stopped" });
  expect(p.states.at(-1)!.close).toBe(0);
  // What was just loaded still counts.
  const last = play({ 1: { events: SHOWN }, 3: { abort: true, chrome: loaded } });
  expect(await runOnboarding(last.options)).toEqual({ how: "done" });
  const never = play({ 3: { abort: true } });
  expect(await runOnboarding(never.options)).toEqual({ how: "stopped" });
  expect(never.ends).toEqual(["remove"]);
});

test("when the page doesn't open, the window says how, and the steps go on", async () => {
  const p = play({ 1: { events: [...SHOWN, { event: "pageFailed", why: "no address bar" }] }, 5: { events: [{ event: "closed" }] } });
  await runOnboarding(p.options);
  expect(p.states.at(-1)).toMatchObject({ note: { text: ONBOARD_TEXT.en.pageFailed, kind: "bad" } });
  expect(p.said).toEqual([ONBOARD_TEXT.en.pageFailed, ONBOARD_TEXT.en.developerMode.slice(3)]);
  const later = play({ 1: { events: [...SHOWN, { event: "pageFailed" }] }, 4: { events: [{ event: "pageOpened" }] }, 6: { events: [{ event: "closed" }] } });
  await runOnboarding(later.options);
  expect(later.states[3]!.note.text).toBe(ONBOARD_TEXT.en.pageFailed);
  expect(later.states[4]!.note.text).toBe(ONBOARD_TEXT.en.waiting);
});

test("whoever copies the path is told what to do with it, also when the page didn't open", async () => {
  const p = play({ 1: { events: [...SHOWN, { event: "pageFailed" }] }, 3: { events: [{ event: "button", id: "copyPath" }] }, 6: { events: [{ event: "dragged", effect: "Copy" }] }, 8: { events: [{ event: "closed" }] } });
  await runOnboarding(p.options);
  expect(p.states[2]!.note.text).toBe(ONBOARD_TEXT.en.pageFailed);
  expect(p.states[4]!.note).toEqual({ text: ONBOARD_TEXT.en.copied, kind: "info" });
  expect(p.states[6]!.note.text).toBe(ONBOARD_TEXT.en.waiting);
  for (const { copied } of Object.values(ONBOARD_TEXT)) expect(copied).toContain("chrome://extensions/");
});

test("an extension that is switched off has to be switched on, not dragged", async () => {
  const p = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 5: { chrome: loaded } }, { facts: () => ({ ...loaded, enabled: false }) });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.states[2]!.steps[1]).toEqual({ text: ONBOARD_TEXT.en.switchOn, done: false });
  expect(p.said).toEqual([ONBOARD_TEXT.en.switchOn.slice(3)]);
});

test("the person's word counts for Developer mode, until a folder didn't get anywhere", async () => {
  const p = play({
    1: { events: [...SHOWN, { event: "pageOpened" }] }, 3: { events: [{ event: "button", id: "isOn" }] },
    4: { events: [{ event: "dragged", effect: "None" }] }, 5: { events: [{ event: "dragged", effect: "Copy" }] }, 25: { events: [{ event: "closed" }] },
  });
  await runOnboarding(p.options);
  expect(p.states[4]!.steps[0]!.done).toBe(true);
  expect(p.states[4]!.buttons.map(b => b.id)).not.toContain("isOn");
  expect(p.states[17]!.note.text).toBe(ONBOARD_TEXT.en.waiting);
  expect(p.states[18]).toMatchObject({ note: { text: ONBOARD_TEXT.en.notOn, kind: "bad" }, steps: [{ done: false }, { done: false }] });
});

test("after a folder came too early, the page has to be loaded again", async () => {
  const p = play({
    1: { events: [...SHOWN, { event: "pageOpened" }] }, 5: { events: [{ event: "dragged", effect: "Copy" }] }, 22: { chrome: { ...empty, devMode: true } },
    25: { events: [{ event: "dragged", effect: "Copy" }] }, 28: { events: [{ event: "closed" }] },
  });
  await runOnboarding(p.options);
  expect(p.states[20]!.note.text).toBe(ONBOARD_TEXT.en.notOn);
  expect(p.states[23]).toMatchObject({ note: { text: ONBOARD_TEXT.en.reload, kind: "bad" }, steps: [{ done: true }, { done: false }] });
  expect(p.states[26]!.note.text).toBe(ONBOARD_TEXT.en.waiting);
  for (const { reload, notLoaded } of Object.values(ONBOARD_TEXT)) for (const text of [reload, notLoaded]) expect(text).toContain("F5");
});

test("a file that Chrome is just writing changes nothing, but one that stays unreadable is said", async () => {
  const p = play({ 1: { events: [...SHOWN, { event: "pageOpened" }], chrome: { ...empty, devMode: true } }, 3: { chrome: unseen }, 20: { events: [{ event: "closed" }] } });
  await runOnboarding(p.options);
  expect(p.states[5]).toMatchObject({ steps: [{ done: true }, { done: false }], note: { text: ONBOARD_TEXT.en.waiting } });
  expect(p.states[12]).toMatchObject({ steps: [{ done: false }, { done: false }], note: { text: ONBOARD_TEXT.en.cannotSee } });
});

test("another folder is named, and only a new load ends the way for an old version", async () => {
  const other = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 4: { chrome: loaded } }, { facts: () => ({ ...loaded, path: "/checkout", isOurs: false }) });
  expect((await runOnboarding(other.options)).how).toBe("done");
  expect(other.states[2]!.steps[1]!.text).toBe(ONBOARD_TEXT.en.otherFolder("/checkout"));
  // The page's address has the note for itself.
  const noPage = play({ 1: { events: [...SHOWN, { event: "pageFailed" }] }, 4: { events: [{ event: "closed" }] } }, { facts: () => ({ ...loaded, path: "/checkout", isOurs: false }) });
  await runOnboarding(noPage.options);
  expect(noPage.states[2]).toMatchObject({ steps: [{}, { text: ONBOARD_TEXT.en.otherFolder("/checkout") }], note: { text: ONBOARD_TEXT.en.pageFailed } });
  expect(noPage.said.join("\n")).toMatch(/chrome:\/\/extensions\/\n.*\/checkout/);
  const again = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 6: { chrome: { ...loaded, loadedAt: 2000 } } }, { facts: () => loaded, again: true });
  expect((await runOnboarding(again.options)).how).toBe("done");
  expect(again.second()).toBe(6);
  expect(again.states[2]!.steps[1]!.text).toBe(ONBOARD_TEXT.en.dragAgain);
});

// ---------- the log ----------

/** Plays the window with a log, up to what setup does after it. */
async function playLogged(script: Parameters<typeof play>[0], more: Partial<Onboarding> = {}) {
  const log = setupLog(join(home, ".rechrome", "logs")), p = play(script, { log, ...more }), said: string[] = [];
  let webGuides = 0;
  const how = await showTheWay({ ...p.options, openWindow: async () => p.options.view, openWebGuide: async () => { webGuides++; }, say: text => said.push(text) });
  const lines = readFileSync(log.path, "utf8").trimEnd().split("\n");
  for (const line of lines) expect(line).toMatch(/^\[\d{4}-\d\d-\d\dT[\d:.]+Z\] setup \d+: ./);
  return { how, webGuides, said, path: log.path, second: p.second(), ends: p.ends, log: lines.map(line => line.replace(/^.*? setup \d+: /, "")) };
}

test("the log has every event, every new step, and the end", async () => {
  const p = await playLogged({ 1: { events: [STARTED, { event: "shown" }] }, 3: { events: [{ event: "pageOpened" }] }, 5: { events: [{ event: "problem", at: "button", why: "the clipboard is in use" }] }, 8: { events: [{ event: "closed", by: "UserClosing" }] } });
  expect(p.log).toEqual([
    "opens the window", "step: openPage", 'window: {"event":"started","lang":"en-US","pid":4711}', 'window: {"event":"shown"}', 'window: {"event":"pageOpened"}', "step: developerMode",
    'window: {"event":"problem","at":"button","why":"the clipboard is in use"}', 'window: {"event":"closed","by":"UserClosing"}', "end: closed",
  ]);
  const log = setupLog(join(home, "other")), { options } = play({});
  await showTheWay({ ...options, log, openWindow: async () => "Nobody is signed in.", openWebGuide: async () => {}, say: () => {} });
  expect(readFileSync(log.path, "utf8")).toContain("end: no window: Nobody is signed in.");
});

test("a window that died without a word is noticed at once, and the browser's guide opens", async () => {
  // Before it was up, and long after.
  for (const [script, second] of [[{ 1: { events: [STARTED] }, 3: { dies: true } }, 3], [{ 1: { events: [STARTED, { event: "shown" }, { event: "pageOpened" }] }, 400: { dies: true } }, 400]] as const) {
    const p = await playLogged(script as unknown as Parameters<typeof play>[0]);
    expect(p).toMatchObject({ how: "webGuide", webGuides: 1, second, ends: ["remove"] });
    expect(p.said.at(-1)).toBe(`The guide's window is gone without a word: it crashed, or something ended it. Log: ${p.path}`);
    expect(p.log.slice(-2)).toEqual(["window: process 4711 ended without a word", "end: gone"]);
  }
});

test("a window that said its last word before it ended has not crashed, and an idle one is left alone", async () => {
  const closed = await playLogged({ 1: { events: [STARTED, { event: "shown" }] }, 3: { dies: true, events: [{ event: "closed" }] } });
  expect(closed).toMatchObject({ how: "closed", webGuides: 0 });
  const failed = await playLogged({ 1: { events: [STARTED] }, 3: { dies: true, events: [{ event: "failed", why: "no desktop" }] } });
  expect(failed).toMatchObject({ how: "webGuide", said: ["The guide's window did not open: no desktop"] });
  expect(failed.log.at(-1)).toBe("end: notShown: no desktop");
  const done = await playLogged({ 1: { events: [STARTED, { event: "shown" }] }, 3: { dies: true, chrome: loaded } });
  expect(done).toMatchObject({ how: "done", webGuides: 0 });
  // Its error comes long after it was up: nobody closed it.
  const broke = await playLogged({ 1: { events: [STARTED, { event: "shown" }] }, 3: { dies: true, events: [{ event: "failed", why: "out of memory" }] } }, { optional: true });
  expect(broke).toMatchObject({ how: "webGuide", webGuides: 1 });
  expect(broke.said.at(-1)).toBe(`The guide's window is gone after an error: out of memory. Log: ${broke.path}`);
  expect(broke.log.at(-1)).toBe("end: gone: out of memory");
  const idle = await playLogged({ 1: { events: [STARTED, { event: "shown" }, { event: "pageOpened" }] }, 900: { chrome: loaded } });
  expect(idle).toMatchObject({ how: "done", second: 900 });
});

test("an error in the window doesn't count as somebody using it", async () => {
  const p = await playLogged({ 1: { events: [STARTED, { event: "shown" }, { event: "pageOpened" }] }, 100: { events: [{ event: "problem", at: "tick", why: "x" }] } }, { facts: () => loaded, again: true, optional: true });
  expect(p).toMatchObject({ how: "ignored", second: 182 });
  expect(p.log[0]).toBe("opens the window, to load the extension again, optional");
});

test("the log keeps no secret and no address, and stays small", () => {
  const { path, write } = setupLog(join(home, "logs")), token = `rech1_${"A".repeat(28)}`, key = "aB3-_".repeat(9).slice(0, 43);
  write(JSON.stringify({ why: `me@example.com\n${token} ${key} http://x/?key=short C:\\Users\\you@example.org\\x ${STATUS_PAGE}` }));
  write("two\r\nlines");
  const text = readFileSync(path, "utf8");
  for (const secret of ["@", "example", token, key, "short"]) expect(text).not.toContain(secret);
  expect(text).toContain(EXTENSION_ID);
  expect(text).toEndWith(": two lines\n");
  writeFileSync(path, `${"x".repeat(99)}\n`.repeat(3000));
  write("the newest");
  const lines = readFileSync(path, "utf8").split("\n");
  expect(readFileSync(path).length).toBeLessThan(150 * 1024);
  expect(lines[0]).toBe("x".repeat(99));
  expect(lines.at(-2)).toEndWith(": the newest");
  // Where no log can be written, setup goes on.
  expect(() => setupLog(path).write("x")).not.toThrow();
});

test("only a process that is gone counts as dead", async () => {
  const view = fileView(home), proc = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
  await proc.exited;
  expect([view.isAlive(process.pid), view.isAlive(proc.pid)]).toEqual([true, false]);
});

// ---------- which guide ----------

test("the browser's guide opens where there is no window, or it doesn't come up, but not when the person closed it", async () => {
  const run = async (view: View | string | undefined, options: Onboarding) => {
    const said: string[] = [];
    let webGuides = 0;
    const how = await showTheWay({ ...options, openWindow: view === undefined ? undefined : async () => view, openWebGuide: async () => { webGuides++; }, guideUrl: "http://guide", say: text => said.push(text) });
    return { how, webGuides, said: said.join("\n") };
  };
  const nothing = play({}), closed = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 2: { events: [{ event: "closed" }] } });
  expect(await run(undefined, nothing.options)).toEqual({ how: "webGuide", webGuides: 1, said: "" });
  expect(await run("Nobody is signed in at the screen of this computer.", nothing.options)).toEqual({ how: "webGuide", webGuides: 1, said: "Nobody is signed in at the screen of this computer." });
  expect(await run(nothing.options.view, nothing.options)).toMatchObject({ how: "webGuide", webGuides: 1, said: "The guide's window did not open." });
  const { how, webGuides, said } = await run(closed.options.view, closed.options);
  expect({ how, webGuides }).toEqual({ how: "closed", webGuides: 0 });
  expect(said).toContain(`On the screen: ${ONBOARD_TEXT.en.developerMode.slice(3)}`);
  expect(said).toContain("Setup goes on. The same guide in the browser: http://guide");
  // After the setup, that guide is about to close.
  const last = play({ 1: { events: SHOWN }, 2: { events: [{ event: "closed" }] } }), lines: string[] = [];
  await showTheWay({ ...last.options, optional: true, openWindow: async () => last.options.view, openWebGuide: async () => {}, say: text => lines.push(text) });
  expect(lines[0]).toContain("it also goes on when somebody closes the window");
  expect(lines.at(-1)).toBe("The guide's window was closed. Setup goes on.");
});

// ---------- the files ----------

test("setup and the window talk through two files, and half a line waits for its other half", () => {
  const dir = newViewFolder(join(home, ".rechrome"));
  let forgotten = 0;
  const view = fileView(dir, () => forgotten++), events = join(dir, "events.jsonl");
  expect(view.events()).toEqual([]);
  appendFileSync(events, '{"event":"shown"}\nnonsense\n{"event":"drag');
  expect(view.events()).toEqual([{ event: "shown" }]);
  appendFileSync(events, 'ged","effect":"Copy"}\n');
  expect(view.events()).toEqual([{ event: "dragged", effect: "Copy" }]);
  expect(view.events()).toEqual([]);
  view.write({ beat: 1 } as WindowState);
  view.write({ beat: 2, title: "拡張機能" } as WindowState);
  expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8"))).toEqual({ beat: 2, title: "拡張機能" });
  expect(readdirSync(dir).sort()).toEqual(["events.jsonl", "state.json"]);
  view.isShown();
  view.end("leave");
  expect(forgotten).toBe(1);
  expect(existsSync(dir)).toBe(true);
  view.end("remove");
  expect(existsSync(dir)).toBe(false);
});

test("folders of old windows are deleted, newer ones stay", () => {
  const rechDir = join(home, ".rechrome"), old = newViewFolder(rechDir), recent = newViewFolder(rechDir);
  const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
  utimesSync(old, twoDaysAgo, twoDaysAgo);
  const dir = newViewFolder(rechDir);
  expect(readdirSync(join(rechDir, "onboard")).sort()).toEqual([recent, dir].map(path => path.slice(-16)).sort());
});

test("Windows starts the window by a task, which is deleted once it is up", async () => {
  const session = { pid: 1, sessionId: 0, userSid: "S-1-5-21-123", desktopSessionIds: [2] }, rechDir = join(home, ".rechrome"), ran: string[][] = [];
  const run = async (command: string[]) => { ran.push(command); return { code: 0, stderr: "" }; };
  expect(await openWindowsView(rechDir, undefined, run)).toContain("can't tell who is signed in");
  expect(await openWindowsView(rechDir, { ...session, desktopSessionIds: [] }, run)).toBe("Nobody is signed in at the screen of this computer.");
  expect(ran).toEqual([]);
  const view = await openWindowsView(rechDir, session, run) as View;
  const [dir] = readdirSync(join(rechDir, "onboard"));
  expect(ran[0]!.at(-1)).toContain(`-Dir "${join(rechDir, "onboard", dir!)}"`.replaceAll("'", "''"));
  view.isShown();
  view.end("remove");
  expect(ran.slice(1).map(command => command.slice(1))).toEqual([["/Delete", "/TN", `Rechrome Guide-${dir}`, "/F"]]);

  expect(await openWindowsView(rechDir, session, async () => ({ code: 1, stderr: "Access is denied.\r\nmore" }))).toBe("The guide's window could not be started: Access is denied.");
  expect(readdirSync(join(rechDir, "onboard"))).toEqual([]);
});

// ---------- the version that runs ----------

test("the running version is what a link says first, and without a link there is none", () => {
  expect(["0.2.9", "0.2.9, 0.3.0 follows soon", "0.2.9, press Reload for 0.3.0", "0.3.0 follows: a session is in use", "0.3.0 went wrong: x", "", null, undefined].map(runningVersion))
    .toEqual(["0.2.9", "0.2.9", "0.2.9", undefined, undefined, undefined, undefined, undefined]);
});

test.each([
  ["current", "0.3.0", "0.3.0", false, 0, "current"], ["newer", "0.3.1", "0.3.1", false, 0, "current"],
  ["older, just now", "0.2.9", "0.2.9", false, 0, "wait"], ["still older after a look of the daemon", "0.2.9", "0.2.9", false, 40_000, "wait"],
  ["still older", "0.2.9", "0.2.9", false, 45_000, "dragAgain"], ["older after the second drag", "0.2.9", "0.2.9", true, 45_000, "giveUp"],
  ["older, and its turn comes", "0.2.9", "0.2.9, 0.3.0 follows soon", false, 45_000, "byItself"],
  ["older, and in use", "0.2.9", "0.2.9, 0.3.0 follows: session a is in use", false, 0, "byItself"],
  ["older, and a session would end", "0.2.9", "0.2.9, 0.3.0 follows: a would end with it: its process is from an older rechrome. It comes once that one is closed", false, 0, "byItself"],
  ["older, and Developer mode is off", "0.2.9", "0.2.9, 0.3.0 follows: Developer mode is off there, and without it Chrome turns an extension off that reloads itself", false, 45_000, "dragAgain"],
  ["without a link in a session", undefined, null, false, 0, "dragAgain"], ["still without one", undefined, null, true, 0, "giveUp"],
] as const)("the worker is %s", (_name, running, link, hasAsked, waitedMs, step) => {
  expect(workerStep({ running, link, wanted: "0.3.0", hasAsked, waitedMs })).toBe(step);
});

test("the folder is asked for once more, once only, and nobody waits forever", async () => {
  type At = { asked: number; looked: number; time: number };
  const run = async (o: { links: (at: At) => string | null | undefined; inSession?: (at: At) => string | null | undefined; seen?: string | null; hasAsked?: boolean; canAsk?: boolean; answer?: boolean }) => {
    const at = { asked: 0, looked: 0, time: 0 }, said: string[] = [];
    const result = await renewWorker({
      links: async () => { const link = o.links(at); return link === undefined ? undefined : { me: link }; }, seen: o.seen,
      profile: "me", wanted: "0.3.0", hasAsked: o.hasAsked ?? false, canAsk: o.canAsk ?? true,
      ask: async () => { at.asked++; return o.answer ?? true; }, linkInSession: async () => { at.looked++; return (o.inSession ?? o.links)(at); },
      say: text => said.push(text), now: () => at.time, sleep: async ms => { at.time += ms; if (at.time > 300_000) throw new Error("it never ends"); },
    });
    return { result, ...at, said: said.join("\n") };
  };
  expect(await run({ links: () => "0.3.0" })).toEqual({ result: "current", asked: 0, looked: 0, time: 0, said: "" });
  expect(await run({ links: () => undefined })).toMatchObject({ result: "unknown", asked: 0 });
  // Chrome is closed, so there is no link. That doesn't make the extension an old one.
  for (const link of ["", null]) {
    expect(await run({ links: () => link, seen: "0.3.0" })).toEqual({ result: "current", asked: 0, looked: 0, time: 0, said: "" });
    expect(await run({ links: () => link, inSession: () => "0.3.0" })).toEqual({ result: "current", asked: 0, looked: 1, time: 0, said: "" });
  }
  expect(await run({ links: () => null, inSession: () => undefined })).toMatchObject({ result: "unknown", asked: 0, said: expect.stringContaining("can't tell") });
  // One from before 0.2.6 has none in a session either.
  expect(await run({ links: () => null, inSession: ({ asked }) => asked ? "0.3.0" : null })).toMatchObject({ result: "current", asked: 1, looked: 2 });
  expect(await run({ links: () => null })).toMatchObject({ result: "giveUp", asked: 1, looked: 2 });
  // It reloads itself after the daemon's next look, and has no link for a moment.
  expect(await run({ links: ({ time }) => time < 30_000 ? "0.2.9" : time < 33_000 ? "" : "0.3.0" })).toMatchObject({ result: "current", asked: 0, looked: 0, time: 33_000 });
  expect(await run({ links: ({ time }) => `0.2.9, 0.3.0 follows${time < 10_000 ? " soon" : ": session a is in use"}` })).toMatchObject({ result: "byItself", asked: 0, time: 10_000, said: expect.stringContaining("comes by itself") });
  expect(await run({ links: ({ asked }) => asked ? "0.3.0" : "0.2.9" })).toMatchObject({ result: "current", asked: 1 });
  expect(await run({ links: () => "0.2.9" })).toMatchObject({ result: "giveUp", asked: 1 });
  expect(await run({ links: () => "0.2.9", hasAsked: true })).toMatchObject({ result: "giveUp", asked: 0 });
  expect(await run({ links: () => "0.2.9", canAsk: false })).toMatchObject({ result: "giveUp", asked: 0 });
  expect(await run({ links: () => "0.2.9", answer: false })).toMatchObject({ result: "giveUp", asked: 1 });
});

// ---------- the script ----------

const script = join(import.meta.dir, "onboard", "guide.ps1");

test("the window's script is safe for Windows PowerShell 5.1, and lets nobody move the folder away", () => {
  const bytes = readFileSync(script);
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // else it is read in the system's old encoding
  expect(bytes.subarray(3).every(byte => byte < 0x80)).toBe(true); // curly quotes count as quotes there
  const text = bytes.toString("utf8");
  expect(text).toContain("DragDropEffects]'Copy,Link'");
  expect(text).toContain("$script:silent -ge 15");
  expect(text).toContain(`$statusPage='${STATUS_PAGE}'`);
  // Setup looks for the end of this process: so it has to know it before anything can crash.
  expect(text.indexOf("Report 'started' @{ lang=[Globalization.CultureInfo]::CurrentUICulture.Name; pid=$PID }")).toBeWithin(1, text.indexOf("Add-Type"));
  for (const at of ["tick", "shown", "button", "copyPage"]) expect(text).toContain(`catch { Problem '${at}' $_ }`);
  expect(text).not.toMatch(/token|RECHROME_URL|User Data|Preferences/);
});

test.skipIf(process.platform !== "win32")("Windows PowerShell reads the script, and it builds the window and the folder to drag", async () => {
  const powershell = (args: string[]) => Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], { windowsHide: true, timeout: 60_000, env: { ...process.env, USERPROFILE: home } });
  const parsed = powershell(["-Command", `$problems=$null; [void][Management.Automation.Language.Parser]::ParseFile('${script.replaceAll("'", "''")}',[ref]$null,[ref]$problems); $problems | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }`]);
  expect(parsed.stdout.toString().trim()).toBe("");
  expect(parsed.exitCode).toBe(0);

  const dir = newViewFolder(join(home, ".rechrome")), view = fileView(dir), p = play({ 0: { events: SHOWN }, 1: { events: [{ event: "started", lang: "zh-CN" }, { event: "closed" }] } });
  await runOnboarding(p.options);
  view.write({ ...p.states[0]!, lang: "zh", steps: [{ text: ONBOARD_TEXT.zh.developerMode, done: true }, { text: ONBOARD_TEXT.zh.drag, done: false }] });
  const result = powershell(["-STA", "-File", script, "-Dir", dir, "-SelfTest"]);
  const events = view.events();
  expect(events.filter(event => event.event === "failed")).toEqual([]);
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  expect(events[0]).toMatchObject({ event: "started", lang: expect.any(String), pid: expect.any(Number) });
  expect(view.isAlive(events[0]!.pid!)).toBe(false);
  const shown = events.find(event => event.event === "shown")!;
  expect(isSameFolder(String(shown.path), ours)).toBe(true);
  expect(String(shown.step)).toEndWith(ONBOARD_TEXT.zh.developerMode);
  expect(String(shown.step)).toStartWith("✓");
  expect(shown.width).toBeGreaterThanOrEqual(440);
  // It takes no folder from anywhere else.
  expect(powershell(["-STA", "-File", script, "-Dir", home, "-SelfTest"]).exitCode).toBe(2);
}, 180_000);
