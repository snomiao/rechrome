import { afterAll, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterGuide, buildOpenPageHtml, chromePageArguments, EXTENSION_ID, extensionProgress, fileView, guideNeed, isBehind, isSameFolder, langOf, MAC_TEXT, newViewFolder, nextStep, ONBOARD_TEXT,
  openAtScreen, openMacView, openWindowsView, renewWorker, runningVersion, runOnboarding, setupLog, shortPath, showTheWay, STATUS_PAGE, textFor, TOKEN_MS, tokenWait, workerStep, type ExtensionProgress, type Facts, type Onboarding, type OpenPage, type View, type WindowEvent, type WindowState,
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
  // Chrome's own reason, alone or among others, as a number or in a list.
  for (const [reasons, isHeldBack] of [[1 << 24, true], [(1 << 24) | 1, true], [[1 << 24], true], [[1, 1 << 24], true], [1, false], [[1, 8192], false], [[], false], [0, false], [undefined, false]] as const) {
    writeSettings("Secure Preferences", { path: ours, more: { disable_reasons: reasons } });
    expect(progress().isHeldBack).toBe(isHeldBack);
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
const LONG_PATH = "/Users/someone/projects/work/somewhere/checkout/tree/main/lib/playwright/packages/extension/dist";
const unseen: ExtensionProgress = { ...empty, isReadable: false, devMode: undefined };

test.each<[string, Partial<Facts>, string]>([
  ["nothing yet", { ...empty, isPageOpen: false }, "openPage"],
  ["nothing can be seen yet", { ...unseen, isPageOpen: false }, "openPage"],
  ["nothing can be seen", unseen, "cannotSee"],
  ["nothing may be seen, and setup has the token", { ...unseen, isBlocked: true, hasToken: true, isPageOpen: false }, "done"],
  ["nothing may be seen, and there is no token yet", { ...unseen, isBlocked: true, hasToken: false }, "cannotSee"],
  ["it is loaded, but setup may not read where the token is", { ...empty, devMode: true, path: "/x", isOurs: true, enabled: true, isBlocked: true, hasToken: false, isTokenLate: true }, "allow"],
  ["nothing can be seen for a moment, and setup has the old token", { ...unseen, hasToken: true, isOld: true }, "cannotSee"],
  ["Developer mode is off", empty, "developerMode"],
  ["the person says that it is on", { ...empty, saysItIsOn: true }, "drag"],
  ["Developer mode is on", { ...empty, devMode: true }, "drag"],
  ["Developer mode is unknown", { ...empty, devMode: undefined }, "drag"],
  ["another folder", { ...loaded, isOurs: false }, "otherFolder"],
  ["another folder, without Developer mode", { ...loaded, isOurs: false, devMode: false }, "developerMode"],
  ["switched off", { ...loaded, enabled: false }, "switchOn"],
  ["held back by Chrome", { ...loaded, enabled: false, isHeldBack: true }, "developerModeAgain"],
  ["held back, and Developer mode is seen as off", { ...loaded, enabled: false, isHeldBack: true, devMode: false }, "developerMode"],
  ["held back, and the person says that Developer mode is on", { ...loaded, enabled: false, isHeldBack: true, devMode: false, saysItIsOn: true }, "developerModeAgain"],
  ["held back, and Developer mode is unknown", { ...loaded, enabled: false, isHeldBack: true, devMode: undefined }, "developerModeAgain"],
  ["another folder, held back", { ...loaded, isOurs: false, enabled: false, isHeldBack: true }, "otherFolder"],
  ["the old version runs", { ...loaded, isOld: true }, "dragAgain"],
  ["there, its token isn't yet", { ...loaded, hasToken: false }, "token"],
  ["there, and its token is late", { ...loaded, hasToken: false, isTokenLate: true }, "statusPage"],
  ["there, with its token", { ...loaded, hasToken: true, isTokenLate: true }, "done"],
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
  expect(need({ worker: "0.2.9" }, true, false, "linux")).toBe("may");
  expect(need({ worker: "0.2.9" }, true, true, "darwin")).toBe("no");
  expect(need({ worker: "0.2.5" }, true, true, "darwin")).toBe("may");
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

test("on a Mac, the texts have its own keys, and each has the same in every language", () => {
  for (const lang of ["en", "zh", "ja"] as const) {
    const mac = textFor(lang, "darwin");
    expect(Object.keys(MAC_TEXT[lang])).toEqual(Object.keys(MAC_TEXT.en));
    for (const text of Object.values(mac)) expect(typeof text === "function" ? text("X") : text).not.toMatch(/\bF5\b/);
    for (const text of [mac.reload, mac.notLoaded]) expect(text).toContain("Cmd+R");
    expect(mac.copied).toContain("Cmd+Shift+G");
    expect(mac.notAllowed).toContain("chrome://extensions/");
    expect(mac.drag).toBe(ONBOARD_TEXT[lang].drag);
    expect(textFor(lang, "win32")).toEqual({ ...ONBOARD_TEXT[lang], notAllowed: ONBOARD_TEXT[lang].pageFailed });
  }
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
  const asking = `${STATUS_PAGE}?setup=65535.${"a-_0".repeat(10)}abc`;
  expect(chromePageArguments(chrome, PROFILE, asking)).toEqual(["--profile-directory=Profile 1", asking]);
  for (const other of [`${asking}x`, `${asking}&x=1`, asking.slice(0, -1), asking.replace("setup", "token"), asking.replace("65535", "655350"), asking.replace(".html", "-html"), `${asking}\n`,
    "chrome://extensions/", STATUS_PAGE.replace("status", "connect"), STATUS_PAGE.replace("mmlm", "aaaa"), "https://example.com/", "http://127.0.0.1:1/x y", 'http://127.0.0.1:1/"']) expect(() => chromePageArguments(chrome, PROFILE, other)).toThrow();
});

test("over SSH on Windows no Chrome is started: whoever is at the screen is told what to open, and where", async () => {
  const run = async (sessionId: number | undefined, remote?: string) => {
    const said: string[] = [];
    let opened = 0;
    await openAtScreen({ sessionId, remote, profile: "me@example.com", address: STATUS_PAGE, open: () => { opened++; }, say: text => said.push(text) });
    return { opened, said };
  };
  expect(await run(0)).toEqual({ opened: 0, said: [`At the screen of this computer, open this in Chrome, in the profile me@example.com: ${STATUS_PAGE}`] });
  expect(await run(2)).toEqual({ opened: 1, said: [] });
  expect(await run(undefined)).toEqual({ opened: 1, said: [] });
  expect(await run(undefined, "computer-a")).toEqual({ opened: 0, said: [`At the screen of computer-a, open this in Chrome, in the profile me@example.com: ${STATUS_PAGE}`] });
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
    view, profile: "Someone", folder: "/home/.rechrome/extension", page: PAGE, say: text => said.push(text), signal: stop.signal, platform: "win32",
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

test("the window waits for the token that the extension makes by itself, and opens no page for it", async () => {
  const statusPage = { chrome: "chrome.exe", args: ["--profile-directory=Profile 1", STATUS_PAGE] };
  const p = play({ 1: { events: [...SHOWN, { event: "pageOpened" }], chrome: { ...empty, devMode: true } }, 5: { chrome: loaded } }, { statusPage, hasToken: () => p.second() >= 11 });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.second()).toBe(11);
  expect(p.states.some(state => state.statusPage)).toBe(false);
  expect(p.states[5]).toMatchObject({ note: { text: ONBOARD_TEXT.en.token }, buttons: [], steps: [{ done: true }, { done: true }] });
  expect(p.states[5]!.page).toBeUndefined();
  expect(p.said.at(-1)).toBe(ONBOARD_TEXT.en.token);
  // Another load starts the wait anew.
  const twice = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 2: { chrome: loaded }, 10: { chrome: { ...loaded, enabled: false } }, 12: { chrome: loaded } }, { statusPage, hasToken: () => twice.second() >= 22 });
  expect(await runOnboarding(twice.options)).toEqual({ how: "done" });
  expect(twice.states.some(state => state.statusPage)).toBe(false);
});

test("an extension that was away gets the whole time again for its token", () => {
  let now = 0;
  const isLate = tokenWait(() => now), other = "b".repeat(32);
  const at = (second: number, id: string | undefined) => { now = second * 1000; return isLate(id); };
  expect(at(0, EXTENSION_ID)).toBe(false);
  expect(at(14, EXTENSION_ID)).toBe(false);
  expect(at(15, EXTENSION_ID)).toBe(true);
  expect(at(16, undefined)).toBe(false); // removed, or it has its token
  expect(at(17, EXTENSION_ID)).toBe(false);
  expect(at(31, EXTENSION_ID)).toBe(false);
  expect(at(32, EXTENSION_ID)).toBe(true);
  expect(at(33, other)).toBe(false);
  expect(at(48, other)).toBe(true);
});

test("where setup may not read Chrome's folder, the window has a button for the page with Allow, and is done with the token", async () => {
  const pageOf = (n: number) => ({ chrome: "/x/Google Chrome", args: ["--profile-directory=Profile 1", `${STATUS_PAGE}?setup=1.${String(n).repeat(43)}`] });
  let pressed = 0;
  const p = play({
    0: { events: [{ event: "started", lang: "zh-CN" }, SHOWN[1]!] }, 2: { events: [{ event: "pageOpened" }] }, 4: { events: [{ event: "dragged", effect: "Copy" }] },
    30: { events: [{ event: "button", id: "copyPath" }] }, 95: { events: [{ event: "button", id: "statusPage" }] },
  }, { facts: () => unseen, platform: "darwin", hasToken: () => p.second() >= 120, allow: { page: () => p.second() < 100 ? pageOf(1) : p.second() < 110 ? pageOf(2) : undefined, onOpen: () => { pressed = p.second(); } } });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.second()).toBe(120);
  expect(pressed).toBe(95);
  expect(p.states[1]!.statusPage).toBeUndefined(); // first the way to load the folder
  // Nothing can be seen after the drop, so nobody is told that it didn't work.
  for (const at of [3, 20, 91]) expect(p.states[at]).toMatchObject({ page: PAGE, statusPage: pageOf(1), note: { text: ONBOARD_TEXT.zh.allow, kind: "info" }, steps: [{ done: false }, { done: false }], buttons: [{ id: "openPage" }, { id: "copyPath" }, { id: "statusPage", text: ONBOARD_TEXT.zh.allowPage }] });
  expect(p.states[31]!.note.text).toBe(`${MAC_TEXT.zh.copied}\n${ONBOARD_TEXT.zh.thenAllow}`);
  expect(p.states[105]!.statusPage).toEqual(pageOf(2));
  expect(p.states[115]!.statusPage).toBeUndefined();
  expect(p.states[115]!.buttons.map(({ id }) => id)).toEqual(["openPage", "copyPath"]);
  expect(p.states.at(-1)).toMatchObject({ close: 8, note: { text: ONBOARD_TEXT.zh.done }, steps: [{ done: true }, { done: true }] });
  expect(p.said).toEqual([ONBOARD_TEXT.en.allow]);
});

test("there, the window goes on to the page with Allow after macOS refused to open the Extensions page", async () => {
  const p = play({
    0: { events: SHOWN }, 2: { events: [{ event: "pageFailed", reason: "notAllowed" }] }, 10: { events: [{ event: "button", id: "copyPath" }] },
  }, { facts: () => unseen, platform: "darwin", hasToken: () => p.second() >= 200, allow: { page: () => undefined, onOpen: () => {} } });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  // Whoever doesn't need the path reads there what comes next.
  expect(p.states[5]!.note).toEqual({ text: `${MAC_TEXT.en.notAllowed}\n${ONBOARD_TEXT.en.thenAllow}`, kind: "bad" });
  expect(p.states[20]!.note).toEqual({ text: `${MAC_TEXT.en.copied}\n${ONBOARD_TEXT.en.thenAllow}`, kind: "info" });
  for (const at of [80, 199]) expect(p.states[at]!.note).toEqual({ text: ONBOARD_TEXT.en.allow, kind: "info" });
});

test("when setup sees the folder loaded but may not read the rest, the page with Allow opens, and nobody is told that all goes by itself", async () => {
  const asking = { chrome: "/x/Google Chrome", args: ["--profile-directory=Profile 1", `${STATUS_PAGE}?setup=1.${"h".repeat(43)}`] };
  let opened = 0;
  const p = play({ 0: { events: SHOWN }, 2: { events: [{ event: "pageOpened" }] }, 6: { chrome: loaded } },
    { platform: "darwin", hasToken: () => p.second() >= 60, statusPage: { ...asking, args: [asking.args[0]!, STATUS_PAGE] }, allow: { page: () => asking, onOpen: () => { opened++; } } });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.states[4]!.statusPage).toBeUndefined();
  // Without `page` beside it, the window opens it by itself.
  for (const at of [7, 30, 59]) {
    expect(p.states[at]).toMatchObject({ statusPage: asking, note: { text: ONBOARD_TEXT.en.allowOpens, kind: "info" }, steps: [{ done: true }, { done: true }], buttons: [{ id: "statusPage", text: ONBOARD_TEXT.en.allowPage }] });
    expect(p.states[at]!.page).toBeUndefined();
  }
  expect(opened).toBe(1);
  expect(p.said.at(-1)).toBe(ONBOARD_TEXT.en.allowOpens);
});

// Both guide-e2e scripts read there whether the extension made its token by itself.
test("the log says when setup waited for the token, and whether it opened the extension's page", async () => {
  for (const [tokenAt, steps] of [[11, ["token", "done"]], [25, ["token", "statusPage", "done"]]] as const) {
    const log = setupLog(mkdtempSync(join(root, "log-")));
    const p = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 5: { chrome: loaded } }, { statusPage: { chrome: "chrome.exe", args: [STATUS_PAGE] }, hasToken: () => p.second() >= tokenAt, log });
    expect(await runOnboarding(p.options)).toEqual({ how: "done" });
    expect([...readFileSync(log.path, "utf8").matchAll(/^\[[^\]]+\] setup \d+: step: (token|statusPage|done)$/gm)].map(line => line[1]!)).toEqual([...steps]);
  }
});

test("in every language the window says that nothing has to be copied", () => {
  const nothing = { en: "You don't have to copy anything", zh: "不用复制任何内容", ja: "何もコピーする必要はありません" };
  for (const lang of ["en", "zh", "ja"] as const) for (const text of [ONBOARD_TEXT[lang].token, ONBOARD_TEXT[lang].done]) expect(text).toContain(nothing[lang]);
});

test("when the token is late, the window opens the extension's page and stays until setup has it", async () => {
  const statusPage = { chrome: "chrome.exe", args: ["--profile-directory=Profile 1", STATUS_PAGE] };
  const p = play({ 1: { events: [...SHOWN, { event: "pageOpened" }], chrome: { ...empty, devMode: true } }, 5: { chrome: loaded } }, { statusPage, hasToken: () => p.second() >= 300 });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.second()).toBe(300);
  const late = 5 + TOKEN_MS / 1000;
  for (const state of p.states.slice(0, late)) expect(state.statusPage).toBeUndefined();
  for (const state of [p.states[late]!, p.states[299]!]) {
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

test("a Mac that doesn't let setup open the page: both the window and the terminal say what to do", async () => {
  const refused = { event: "pageFailed", why: "(-1743)", reason: "notAllowed" }, en = textFor("en", "darwin");
  const p = play({ 1: { events: SHOWN }, 3: { events: [refused] }, 5: { events: [refused] }, 7: { events: [{ event: "pageOpened" }] }, 9: { events: [{ event: "closed" }] } }, { platform: "darwin" });
  await runOnboarding(p.options);
  expect(p.states[2]!.note.text).toBe(en.opening);
  expect(p.states[5]).toMatchObject({ note: { text: en.notAllowed, kind: "bad" }, buttons: [{ id: "openPage" }, { id: "copyPath" }, { id: "isOn" }] });
  expect(p.states[7]!.note.text).toBe(en.waiting);
  expect(p.said).toEqual([en.notAllowed, en.developerMode.slice(3)]);
});

test("whoever copies the path is told what to do with it, also when the page didn't open", async () => {
  const p = play({ 1: { events: [...SHOWN, { event: "pageFailed" }] }, 3: { events: [{ event: "button", id: "copyPath" }] }, 6: { events: [{ event: "dragged", effect: "Copy" }] }, 8: { events: [{ event: "closed" }] } });
  await runOnboarding(p.options);
  expect(p.states[2]!.note.text).toBe(ONBOARD_TEXT.en.pageFailed);
  expect(p.states[4]!.note).toEqual({ text: ONBOARD_TEXT.en.copied, kind: "info" });
  expect(p.states[6]!.note.text).toBe(ONBOARD_TEXT.en.waiting);
  for (const { copied } of Object.values(ONBOARD_TEXT)) expect(copied).toContain("chrome://extensions/");
});

test("a page that failed late is no news for whoever has got further without it", async () => {
  const en = textFor("en", "darwin"), copy = { event: "button", id: "copyPath" }, late = { event: "pageFailed", why: "(-1712)", isPast: true };
  const p = play({ 1: { events: SHOWN }, 3: { events: [copy] }, 5: { events: [late] }, 7: { events: [{ event: "closed" }] } }, { platform: "darwin" });
  await runOnboarding(p.options);
  expect(p.states[6]).toMatchObject({ note: { text: en.copied }, buttons: [{ id: "openPage" }, { id: "copyPath" }, { id: "isOn" }] });
  expect(p.said).toEqual([en.developerMode.slice(3)]);
  // Who then asks for the page is told again when it doesn't open.
  const again = play({ 1: { events: [...SHOWN, copy] }, 3: { events: [{ event: "button", id: "openPage" }] }, 5: { events: [{ event: "pageFailed" }] }, 7: { events: [{ event: "closed" }] } }, { platform: "darwin" });
  await runOnboarding(again.options);
  expect([2, 4, 6].map(second => again.states[second]!.note.text)).toEqual([en.copied, en.opening, en.pageFailed]);
});

test("a long path loses its middle, never its end", () => {
  expect(shortPath("/Users/me/.rechrome/extension")).toBe("/Users/me/.rechrome/extension");
  expect(shortPath(LONG_PATH)).toBe("/Users/someone/projects/work/somewhere/check…/extension/dist");
  expect(shortPath(LONG_PATH)).toHaveLength(60);
  expect(shortPath(`C:\\Users\\${"a".repeat(80)}\\extension\\dist`)).toMatch(/^C:\\Users\\a+…\\extension\\dist$/);
  expect(shortPath(`/Users/${"a".repeat(200)}`)).toBe(`…${"a".repeat(48)}`);
  expect(shortPath(`/Users/me/${"書類".repeat(30)}/extension/dist`).length).toBeLessThan(45);
});

test("an extension that is switched off has to be switched on, not dragged", async () => {
  const p = play({ 1: { events: [...SHOWN, { event: "pageOpened" }] }, 5: { chrome: loaded } }, { facts: () => ({ ...loaded, enabled: false }) });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  expect(p.states[2]!.steps[1]).toEqual({ text: ONBOARD_TEXT.en.switchOn, done: false });
  expect(p.said).toEqual([ONBOARD_TEXT.en.switchOn.slice(3)]);
});

test("an extension that Chrome holds back needs Developer mode off and on again, and while that is off, only on", async () => {
  const held = { ...loaded, enabled: false, isHeldBack: true }, text = ONBOARD_TEXT.en.developerModeAgain;
  const p = play({
    1: { events: [...SHOWN, { event: "pageOpened" }] }, 4: { events: [{ event: "dragged", effect: "Copy" }] }, 20: { chrome: { ...held, devMode: false } }, 23: { events: [{ event: "button", id: "isOn" }] }, 26: { chrome: loaded },
  }, { facts: () => held });
  expect(await runOnboarding(p.options)).toEqual({ how: "done" });
  // Another drag doesn't help, so nobody is told to try one.
  for (const second of [2, 18]) expect(p.states[second]).toMatchObject({ steps: [{ done: true }, { text, done: false }], note: { text: ONBOARD_TEXT.en.waiting } });
  expect(p.states[21]!.steps[0]!.done).toBe(false);
  expect(p.states[21]!.steps[1]!.text).not.toBe(text); // "off and on again" would have them turn it on and off
  expect(p.states[21]!.buttons.map(b => b.id)).toContain("isOn");
  expect(p.states[24]).toMatchObject({ steps: [{ done: true }, { text, done: false }] });
  expect(p.said).toEqual([text, ONBOARD_TEXT.en.developerMode, text].map(said => said.slice(3)));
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

test("a Mac starts the window itself, and only where there is a screen to show it on", async () => {
  const rechDir = join(home, ".rechrome"), log = setupLog(join(rechDir, "logs")), ran: string[][] = [], started: string[][] = [];
  let ended!: (code: number) => void, kills = 0, signal: string | null = null;
  const open = (code: number, stderr = "") => openMacView(rechDir, log, async command => { ran.push(command); return { code, stderr }; }, (command, errors) => {
    started.push(command);
    writeFileSync(errors, "guide.js: execution error\n");
    return { pid: 4711, exited: new Promise<number>(resolve => { ended = resolve; }), signal: () => signal, kill: () => { kills++; } };
  });
  expect(await open(3)).toContain("over SSH");
  expect(await open(4)).toContain("Somebody else's session");
  expect(await open(1, "no osascript\nmore")).toBe("The guide's window could not be started: no osascript");
  expect(started).toEqual([]);
  expect(existsSync(join(rechDir, "onboard"))).toBe(false);

  const crashed = await open(0) as View, dir = started[0]!.at(-2)!;
  expect(ran.at(-1)).toEqual([...started[0]!.slice(0, -2), "--at-screen"]);
  expect(started[0]!.at(-1)).toBe(String(process.pid));
  expect(started[0]!.slice(0, 3)).toEqual(["/usr/bin/osascript", "-l", "JavaScript"]);
  expect(existsSync(started[0]![3]!)).toBe(true);
  signal = "SIGSEGV";
  ended(139);
  await Bun.sleep(5);
  crashed.end("remove");
  expect(existsSync(dir)).toBe(false);
  expect(kills).toBe(0); // its number may be somebody else's by now
  expect(readFileSync(log.path, "utf8")).toEndWith("window: process 4711 ended with SIGSEGV: guide.js: execution error\n");

  // Setup goes on without it: then it must not come up later. But one that says "Done" is left to do that.
  (await open(0) as View).end("leave");
  expect(kills).toBe(0);
  (await open(0) as View).end("remove");
  expect(kills).toBe(1);
  ended(143);
  await Bun.sleep(5);
  expect(readFileSync(log.path, "utf8").trimEnd().split("\n")).toHaveLength(1);

  const broken = await openMacView(rechDir, log, async () => ({ code: 0, stderr: "" }), () => { throw new Error("no such program"); });
  expect(broken).toBe("The guide's window could not be started: Error: no such program");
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
  // Bun can replace matched fields with asymmetric matchers. Keep the real PID for isAlive.
  expect({ ...events[0] }).toMatchObject({ event: "started", lang: expect.any(String), pid: expect.any(Number) });
  expect(view.isAlive(events[0]!.pid!)).toBe(false);
  const shown = events.find(event => event.event === "shown")!;
  expect(isSameFolder(String(shown.path), ours)).toBe(true);
  expect(String(shown.step)).toEndWith(ONBOARD_TEXT.zh.developerMode);
  expect(String(shown.step)).toStartWith("✓");
  expect(shown.width).toBeGreaterThanOrEqual(440);
  // It takes no folder from anywhere else.
  expect(powershell(["-STA", "-File", script, "-Dir", home, "-SelfTest"]).exitCode).toBe(2);
}, 180_000);

const macScript = join(import.meta.dir, "onboard", "guide.js"), macSource = readFileSync(macScript, "utf8");
/** Its functions that need no Mac. */
const macFunctions = (mac: object = {}, more: object = {}) => new Function("ObjC", "$", `${macSource}\nreturn { spot, sendOn, pageOpener, chromeProcesses };`)({ import: () => {}, ...more }, mac) as {
  spot: (chrome: object | undefined, area: object, wide: number, high: number) => { x: number; y: number };
  sendOn: (chromes: () => (() => unknown)[], address: string, wait: () => void, now: () => number) => WindowEvent;
  pageOpener: (o: object) => { open(state: object): void; follow(state: object): void; goneOn(): void; end(): void };
  chromeProcesses: (program: string) => number[];
};
const { spot, sendOn, pageOpener } = macFunctions();

test("the Mac's script lets nobody move the folder away, and says its process id first", () => {
  expect(macSource).toContain("$.NSDragOperationCopy | $.NSDragOperationLink }");
  expect(macSource).not.toMatch(/NSDragOperation(Generic|Move)|convertPointFromView|protocols:/);
  expect(macSource).toContain(`STATUS_PAGE = '${STATUS_PAGE}'`);
  expect(macSource).toContain("silent >= 15");
  expect(macSource).toContain("NSWindowStyleMaskNonactivatingPanel");
  expect(macSource.indexOf("report('started'")).toBeWithin(1, macSource.indexOf("app = $.NSApplication"));
  expect(macSource).not.toMatch(/token|RECHROME_URL|Preferences\b/);
  // JavaScript's null in the place of an object ends the script without a word.
  expect(macSource.replace(/^\s*\/\/.*$/gm, "")).not.toMatch(/\bnull\b/);
});

test("on a Mac, the window stands beside Chrome's, and never over the middle of the page if it can be helped", () => {
  const area = { left: 0, top: 25, right: 1600, bottom: 900 };
  expect(spot(undefined, area, 440, 440)).toEqual({ x: 1144, y: 444 });
  expect(spot({ left: 0, top: 25, right: 1100, bottom: 900 }, area, 440, 440)).toEqual({ x: 1116, y: 444 });
  expect(spot({ left: 500, top: 25, right: 1600, bottom: 900 }, area, 440, 440)).toEqual({ x: 44, y: 444 });
  expect(spot({ left: 0, top: 25, right: 1600, bottom: 900 }, area, 440, 440)).toEqual({ x: 1144, y: 444 }); // no room: the corner
  expect(spot({ left: 440, top: 25, right: 1540, bottom: 900 }, area, 440, 440)).toEqual({ x: 16, y: 444 }); // that corner is further from the middle
  // A second screen on the left has numbers below 0.
  expect(spot({ left: -1500, top: 0, right: -900, bottom: 800 }, { left: -1600, top: 0, right: 0, bottom: 900 }, 440, 440)).toEqual({ x: -884, y: 444 });
});

/** Chrome as a script sees it. `goesTo`: what the tab shows after it was sent on. */
function fakeChrome(urls: string[], { goesTo = "chrome://extensions/", error, isLoading = 0 }: { goesTo?: string; error?: object; isLoading?: number } = {}) {
  const sent: [number, string][] = [];
  let asked = 0;
  const tabs = {
    url: () => { asked++; if (error) throw error; return [...urls]; }, id: () => urls.map((_, i) => `t${i}`),
    byId: (id: string) => {
      const at = Number(id.slice(1)), tab = { loading: () => isLoading-- > 0 };
      Object.defineProperty(tab, "url", { get: () => () => urls[at], set: value => { sent.push([at, value]); urls[at] = goesTo; } });
      return tab;
    },
  };
  return { chrome: { windows: { id: () => [1], byId: () => ({ tabs }) } }, sent, asked: () => asked };
}

test("on a Mac, only the tab with setup's page is sent on, and it counts once the page is there", () => {
  const address = "http://127.0.0.1:1/setup/x/open/0123";
  let waits = 0;
  const run = (...chromes: ReturnType<typeof fakeChrome>[]) => { waits = 0; return sendOn(() => chromes.map(({ chrome }) => () => chrome), address, () => { waits++; }, () => waits * 250); };
  const other = fakeChrome(["https://example.com/"]), right = fakeChrome(["https://example.com/", address], { isLoading: 3 });
  expect(run(other, right)).toEqual({ event: "pageOpened" });
  expect([other.sent, right.sent, waits]).toEqual([[], [[1, "chrome://extensions/"]], 3]);
  expect(run(fakeChrome([address], { goesTo: "chrome-error://x/" }))).toEqual({ event: "pageFailed", why: "the page did not change" });
  expect(run(other)).toMatchObject({ event: "pageFailed", why: expect.stringContaining("was not found") });
  // Refused: asked once and never again.
  const refused = fakeChrome([address], { error: Object.assign(new Error("Nicht autorisiert"), { errorNumber: -1743 }) });
  expect(run(refused)).toMatchObject({ event: "pageFailed", reason: "notAllowed" });
  expect([refused.asked(), refused.sent, waits]).toEqual([1, [], 0]);
  const silent = fakeChrome([address], { error: { errorNumber: -1712 } });
  expect(run(silent)).toMatchObject({ event: "pageFailed", why: expect.stringContaining("-1712") });
  expect(silent.asked()).toBe(1);
  // One that is still starting is asked again.
  const starting = fakeChrome([address], { error: { errorNumber: -600 } });
  expect(run(starting).event).toBe("pageFailed");
  expect(starting.asked()).toBe(80);
  // Chrome ran already: the process that only hands over the address is gone when it is asked for, or while the list is made.
  const page = fakeChrome([address]), gone = () => { throw new Error("Application can't be found."); };
  let lists = 0;
  waits = 0;
  expect(sendOn(() => ++lists === 1 ? gone() : [gone, () => page.chrome], address, () => { waits++; }, () => waits * 250)).toEqual({ event: "pageOpened" });
  expect(page.sent).toEqual([[0, "chrome://extensions/"]]);
});

test("on a Mac, whoever opens the page by hand in setup's own window, while macOS is asking, has opened it", () => {
  const address = "http://127.0.0.1:1/setup/x/open/0123";
  const run = (...windows: string[][]) => {
    let waits = 0;
    const byId = (id: number) => ({ tabs: fakeChrome(windows[id - 1]!).chrome.windows.byId().tabs });
    return sendOn(() => [() => ({ windows: { id: () => windows.map((_, i) => i + 1).reverse(), byId } })], address, () => { waits++; }, () => waits * 250);
  };
  expect(run(["https://example.com/"], ["chrome://extensions/"])).toEqual({ event: "pageOpened", byHand: true });
  // In an older window it may be the page of another profile.
  expect(run(["chrome://extensions/"], ["https://example.com/"]).event).toBe("pageFailed");
  expect(run(["chrome://extensions/"], [address])).toEqual({ event: "pageOpened" });
});

test("on a Mac, a Chrome is also asked when none of its windows is on the screen", () => {
  const app = (pid: number, name: string | undefined, activationPolicy = 0) => ({ processIdentifier: pid, activationPolicy, isNil: () => false, executableURL: { isNil: () => !name, lastPathComponent: { js: name } } });
  const apps = [app(1, "Finder"), app(2, "Google Chrome"), app(3, "Google Chrome", 2), app(4, "Google Chrome"), app(5, undefined), app(6, "Google Chrome Helper")];
  const window = (pid: number) => ({ kCGWindowOwnerPID: pid, kCGWindowLayer: 0, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 700 } });
  const ask = (windows: object[]) => macFunctions({
    CGWindowListCopyWindowInfo: () => windows, NSWorkspace: { sharedWorkspace: { runningApplications: { js: apps } } },
    NSRunningApplication: { runningApplicationWithProcessIdentifier: (pid: number) => apps.find(({ processIdentifier }) => processIdentifier === pid) },
  }, { castRefToObject: (x: unknown) => x, deepUnwrap: (x: unknown) => x }).chromeProcesses("Google Chrome");
  expect(ask([])).toEqual([2, 4]);
  expect(ask([window(1), window(4), window(4)])).toEqual([4, 2]); // the one in front first
});

/** What opens the page on a Mac, with programs that do nothing. Each helper runs until `ends`. */
function opening(devMode = false) {
  const did: unknown[][] = [], helpers: { ends(output: string, code?: number): void; isRunning(): boolean }[] = [];
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", state = { page: { ...PAGE, chrome }, steps: [{ done: devMode }, { done: false }] };
  const note = (what: string) => (...args: unknown[]) => { did.push([what, ...args]); };
  const opener = pageOpener({
    start: note("start"), copy: note("copy"), report: note("report"), problem: note("problem"), place: note("place"),
    startHelper: (...args: unknown[]) => {
      let isRunning = true, said = "", exitCode = 0;
      did.push(["helper", ...args]);
      helpers.push({ ends: (output, code = 0) => { isRunning = false; said = output; exitCode = code; }, isRunning: () => isRunning });
      return { isRunning: () => isRunning, end: () => { isRunning = false; did.push(["end"]); }, output: () => said, code: () => exitCode };
    },
  });
  return { opener, state, helpers, chrome, new: () => did.splice(0), wait: (seconds: number, now: object = state) => { for (let i = 0; i < seconds; i++) opener.follow(now); } };
}
const COPIED = ["copy", "chrome://extensions/"], ASKING = ["report", "pageFailed", { why: expect.stringContaining("still be asking"), reason: "notAllowed" }];

test("on a Mac, Chrome gets setup's page and a helper sends it on: what that says is what setup hears", () => {
  const o = opening();
  o.opener.open(o.state);
  expect(o.new()).toEqual([["start", o.chrome, PAGE.args], ["helper", PAGE.args.at(-1), "Google Chrome"]]);
  o.opener.open(o.state); // it is still at it
  o.wait(10);
  expect(o.new()).toEqual([]);
  o.helpers[0]!.ends(`{"event":"pageOpened"}\n`);
  o.wait(3);
  expect(o.new()).toEqual([["place", "Google Chrome"], ["report", "pageOpened", {}]]);

  for (const [output, more] of [[`{"event":"pageFailed","why":"no","reason":"notAllowed"}`, { why: "no", reason: "notAllowed" }], ["", { why: "the program that opens the page ended with 9" }], ["null", { why: "the program that opens the page ended with 9" }]] as const) {
    o.opener.open(o.state);
    o.new();
    o.helpers.at(-1)!.ends(output, 9);
    o.wait(2);
    expect(o.new()).toEqual([["place", "Google Chrome"], COPIED, ["report", "pageFailed", more]]);
  }
  // Nothing but Chrome is started, and with no other page.
  for (const page of [{ ...PAGE, chrome: "/bin/sh" }, { chrome: o.chrome, args: ["https://example.com/"] }]) {
    o.opener.open({ ...o.state, page });
    expect(o.new()).toEqual([COPIED, ["report", "pageFailed", { why: expect.stringMatching(/not Chrome|not setup's page/) }]]);
  }
});

test("on a Mac, a question that nobody answers is said once after 45 s, and the button then tries again", () => {
  const o = opening();
  o.opener.open(o.state);
  o.new();
  o.wait(44);
  expect(o.new()).toEqual([]);
  o.wait(30);
  expect(o.new()).toEqual([COPIED, ASKING]);
  o.opener.open(o.state);
  expect(o.new().map(([what]) => what)).toEqual(["end", "start", "helper"]);
  o.wait(45);
  expect(o.new()).toEqual([COPIED, ASKING]);
  // It fails for good after that: only for the log. The person goes on by hand, and has something else on the clipboard.
  o.helpers[1]!.ends(`{"event":"pageFailed","why":"(-1712)"}`);
  o.wait(2);
  expect(o.new()).toEqual([["place", "Google Chrome"], ["problem", "openPage", "(-1712)"]]);
  // But a page that opens is said, however late.
  o.opener.open(o.state);
  o.wait(50);
  o.new();
  o.helpers[2]!.ends(`{"event":"pageOpened"}`);
  o.wait(1);
  expect(o.new().at(-1)).toEqual(["report", "pageOpened", {}]);
});

test("on a Mac, a page that fails leaves the clipboard to whoever has got further without it", () => {
  const isOn = { steps: [{ done: true }, { done: false }] };
  const failed = (devMode: boolean, meanwhile: (o: ReturnType<typeof opening>) => object | void) => {
    const o = opening(devMode);
    o.opener.open(o.state);
    const now = { ...o.state, ...meanwhile(o) };
    o.new();
    o.helpers[0]!.ends(`{"event":"pageFailed","why":"no"}`);
    o.wait(1, now);
    return o.new().slice(1);
  };
  const quiet = [["report", "pageFailed", { why: "no", isPast: true }]], loud = [COPIED, ["report", "pageFailed", { why: "no" }]];
  expect(failed(false, o => o.opener.goneOn())).toEqual(quiet); // the path is copied, or the folder dropped
  expect(failed(false, () => isOn)).toEqual(quiet);
  expect(failed(true, () => isOn)).toEqual(loud); // it was on before: that says nothing about the page
  expect(failed(false, o => { o.opener.goneOn(); o.opener.open(o.state); })).toEqual(loud); // asked for the page after that
});

test("on a Mac, nobody waits for the page any more once the folder is loaded", () => {
  for (const more of [{}, { statusPage: {} }, { close: 8 }]) {
    const o = opening();
    o.opener.open(o.state);
    o.new();
    o.wait(60, { ...o.state, page: undefined, ...more });
    expect(o.new()).toEqual([["end"]]);
    expect(o.helpers[0]!.isRunning()).toBe(false);
  }
});

const onMac = test.skipIf(process.platform !== "darwin");
const macGuide = (args: string[]) => ["/usr/bin/osascript", "-l", "JavaScript", macScript, ...args], macEnv = () => ({ ...process.env, HOME: home }), ME = String(process.pid);
/** Only writes down what it is started with. With --hidden, the window's helper asks no Chrome either, and nothing is copied. */
function writtenChrome(name = "a") {
  const folder = join(home, name), opened = join(folder, "opened"), chrome = join(folder, "Google Chrome");
  mkdirSync(folder);
  writeFileSync(chrome, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${opened}'\n`, { mode: 0o755 });
  return { chrome, opened: () => existsSync(opened) ? readFileSync(opened, "utf8").trimEnd().split("\n") : [] };
}

onMac("macOS runs the script, builds the window and the folder to drag, and no text is cut off", async () => {
  const dir = newViewFolder(join(home, ".rechrome")), view = fileView(dir), p = play({ 0: { events: SHOWN }, 1: { events: [{ event: "closed" }] } });
  await runOnboarding(p.options);
  const secondStep = async (lang: string, path: string) => {
    const other = play({ 0: { events: [{ ...SHOWN[0]!, lang }, SHOWN[1]!, { event: "pageOpened" }] }, 2: { events: [{ event: "closed" }] } }, { platform: "darwin", facts: () => ({ ...loaded, isOurs: false, path }) });
    await runOnboarding(other.options);
    return other.states[1]!.steps[1]!.text;
  };
  for (const lang of ["en", "zh", "ja"] as const) {
    const text = textFor(lang, "darwin");
    // The longest note that each step can have.
    const steps = [await secondStep(lang, LONG_PATH), await secondStep(lang, `/Users/someone/${"書類".repeat(30)}/packages/extension/dist`), text.developerModeAgain];
    expect(steps[0]).toEndWith("/extension/dist");
    for (const [i, note] of [text.copied, text.notAllowed, `${text.waiting}\n${text.optional}`, text.statusPage, text.notOn, text.token, text.allow, `${text.notAllowed}\n${text.thenAllow}`, `${text.copied}\n${text.thenAllow}`, text.allowOpens].entries()) {
      const third = i > 5 ? [text.allowPage] : [];
      view.write({ ...p.states[0]!, lang, drag: { path: ours, label: "extension", hint: text.dragHere }, steps: [{ text: text.developerMode, done: true }, { text: steps[i] ?? text.dragAgain, done: false }], note: { text: note, kind: "info" }, buttons: [{ id: "openPage", text: text.openPage }, { id: "copyPath", text: text.copyPath }, ...third.map(text => ({ id: "statusPage" as const, text }))] });
      const result = Bun.spawnSync(macGuide([dir, ME, "--self-test"]), { env: macEnv(), timeout: 60_000 }), events = view.events();
      expect({ code: result.exitCode, events: events.map(event => event.event) }).toEqual({ code: 0, events: ["started", "shown"] });
      expect(events[0]).toMatchObject({ lang: expect.any(String), pid: expect.any(Number) });
      expect(events[1]).toMatchObject({ step: `✓ ${text.developerMode}`, buttons: [text.openPage, text.copyPath, ...third], cut: [], tight: [], isVisible: false, finders: expect.any(Number) });
      expect(isSameFolder(String(events[1]!.path), ours)).toBe(true);
    }
  }
  // It takes no folder from anywhere else.
  expect(Bun.spawnSync(macGuide([home, ME, "--self-test"]), { env: macEnv() }).exitCode).toBe(2);
}, 120_000);

onMac("the Mac's window opens the extension's page once, and is gone with its folder after the end", async () => {
  mkdirSync(join(home, ".rechrome", "logs"));
  const dir = newViewFolder(join(home, ".rechrome")), view = fileView(dir), { chrome, opened } = writtenChrome();
  const state: WindowState = { beat: 1, lang: "en", title: "t", profile: "p", steps: [{ text: "1", done: true }, { text: "2", done: true }], drag: { path: ours, label: "extension", hint: "h" }, note: { text: "n", kind: "good" }, buttons: [], statusPage: { chrome, args: ["--profile-directory=Profile 1", STATUS_PAGE] } };
  view.write(state);
  const proc = Bun.spawn(macGuide([dir, ME, "--hidden"]), { env: macEnv(), stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 100 && !opened().length; i++) await Bun.sleep(100);
  for (let beat = 2; beat < 5; beat++) { view.write({ ...state, beat }); await Bun.sleep(700); }
  expect(opened()).toEqual(["--profile-directory=Profile 1", STATUS_PAGE]);
  view.write({ ...state, beat: 9, close: 1 });
  expect(await proc.exited).toBe(0);
  expect(view.events().filter(event => event.event !== "started")).toEqual([]);
  expect(existsSync(dir)).toBe(false);
  expect(readFileSync(join(home, ".rechrome", "logs", "setup.log"), "utf8")).toMatch(/^[^\n]+\] window \d+: closed, as setup said\n$/);
}, 60_000);

onMac("the Mac's window opens the Extensions page, says when that fails, and doesn't wait for it once the folder is loaded", async () => {
  const open = (name: string) => {
    const dir = newViewFolder(join(home, ".rechrome")), view = fileView(dir), written = writtenChrome(name), events: WindowEvent[] = [];
    let beat = 0;
    const state: WindowState = { beat, lang: "en", title: "t", profile: "p", steps: [{ text: "1", done: false }, { text: "2", done: false }], drag: { path: ours, label: "extension", hint: "h" }, note: { text: "n", kind: "info" }, buttons: [], page: { ...PAGE, chrome: written.chrome } };
    const write = (more: Partial<WindowState> = {}) => view.write({ ...state, beat: ++beat, ...more });
    write();
    const proc = Bun.spawn(macGuide([dir, ME, "--hidden"]), { env: macEnv(), stdout: "ignore", stderr: "ignore" });
    const until = async (seconds: number, isThere: () => boolean, more?: Partial<WindowState>) => { for (let i = 0; i < seconds * 5 && !isThere(); i++) { write(more); events.push(...view.events()); await Bun.sleep(200); } return isThere(); };
    return { ...written, proc, events, until };
  };
  const fails = open("fails"), loads = open("loads"), asking = `${STATUS_PAGE}?setup=1.${"h".repeat(43)}`, statusPage = { chrome: loads.chrome, args: ["--profile-directory=Profile 1", asking] };
  await Promise.all([
    (async () => {
      expect(await fails.until(40, () => fails.events.some(({ event }) => event === "pageFailed"))).toBe(true); // it looks for 20 s
      expect(fails.opened()).toEqual(PAGE.args);
      expect(fails.events.slice(2)).toEqual([{ event: "copied", text: "chrome://extensions/" }, { event: "pageFailed", why: "setup's page was not found in Chrome" }]);
      await fails.until(10, () => fails.proc.exitCode !== null, { close: 0 });
    })(),
    (async () => {
      expect(await loads.until(15, () => loads.opened().length > 0)).toBe(true);
      // Beside the other page it only comes with the button: the folder may not be loaded yet.
      await loads.until(3, () => false, { statusPage });
      expect(loads.opened()).toEqual(PAGE.args);
      expect(await loads.until(8, () => loads.opened().length > PAGE.args.length, { page: undefined, statusPage })).toBe(true); // its helper still looks
      expect(loads.opened()).toEqual([...PAGE.args, "--profile-directory=Profile 1", asking]);
      await loads.until(10, () => loads.proc.exitCode !== null, { close: 0 });
      expect(loads.events.map(({ event }) => event)).toEqual(["started", "shown"]);
    })(),
  ]);
  expect([await fails.proc.exited, await loads.proc.exited]).toEqual([0, 0]);
}, 90_000);

onMac("the Mac's window never comes up when setup has ended while it was loading", async () => {
  mkdirSync(join(home, ".rechrome", "logs"));
  const dir = newViewFolder(join(home, ".rechrome")), view = fileView(dir), { chrome, opened } = writtenChrome();
  view.write({ beat: 1, lang: "en", title: "t", profile: "p", steps: [{ text: "1", done: false }, { text: "2", done: false }], drag: { path: ours, label: "extension", hint: "h" }, note: { text: "n", kind: "info" }, buttons: [], page: { ...PAGE, chrome } });
  const setup = Bun.spawn([process.execPath, "-e", `Bun.spawn(["/bin/sh", "-c", 'sleep 1; exec "$@"', "sh", ...${JSON.stringify(macGuide([dir]))}, String(process.pid), "--hidden"], { stdio: ["ignore", "ignore", "ignore"], detached: true }); process.exit(130)`], { env: macEnv(), stdout: "ignore", stderr: "ignore" });
  expect(await setup.exited).toBe(130);
  const seen: WindowEvent[] = [];
  for (let i = 0; i < 120 && existsSync(dir); i++) { await Bun.sleep(50); seen.push(...view.events()); }
  expect(existsSync(dir)).toBe(false);
  expect(seen.map(({ event }) => event)).not.toContain("shown");
  expect(opened()).toEqual([]);
  expect(readFileSync(join(home, ".rechrome", "logs", "setup.log"), "utf8")).toEndWith("came too late: setup is gone\n");
}, 60_000);

onMac("the Mac's window closes by itself, and at once, when setup was killed", async () => {
  mkdirSync(join(home, ".rechrome", "logs"));
  const dir = newViewFolder(join(home, ".rechrome")), view = fileView(dir);
  view.write({ beat: 1, lang: "en", title: "t", profile: "p", steps: [{ text: "1", done: false }, { text: "2", done: false }], drag: { path: ours, label: "extension", hint: "h" }, note: { text: "n", kind: "info" }, buttons: [] });
  const setup = Bun.spawn([process.execPath, "-e", `Bun.spawn([...${JSON.stringify(macGuide([dir]))}, String(process.pid), "--hidden"], { stdio: ["ignore", "ignore", "ignore"], detached: true }); await Bun.sleep(60000)`], { env: macEnv(), stdout: "ignore", stderr: "ignore" });
  const seen: WindowEvent[] = [];
  for (let i = 0; i < 100 && !seen.some(event => event.event === "shown"); i++) { await Bun.sleep(100); seen.push(...view.events()); }
  expect(seen.map(event => event.event)).toEqual(["started", "shown"]);
  setup.kill("SIGKILL");
  await setup.exited;
  for (let i = 0; i < 80 && view.isAlive(seen[0]!.pid!); i++) await Bun.sleep(100);
  expect(view.isAlive(seen[0]!.pid!)).toBe(false);
  expect(existsSync(dir)).toBe(false);
  expect(readFileSync(join(home, ".rechrome", "logs", "setup.log"), "utf8")).toEndWith("closed: setup is gone\n");
}, 60_000);

test.skipIf(process.platform === "win32")("a question of setup stays on the screen of a real terminal", async () => {
  const script = `import { createInterface } from "node:readline"; import { askInTerminal } from ${JSON.stringify(join(import.meta.dir, "onboard.ts"))};
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    askInTerminal(rl, "\\nPick one:\\n  Choice [1]: ").then(answer => { console.log("got " + answer); rl.close(); });`;
  let shown = "", before = "";
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, TERM: "xterm-256color" }, terminal: { cols: 80, rows: 24, data(terminal, bytes) {
    shown += new TextDecoder().decode(bytes);
    if (!before && /Choice \[1\]: /.test(shown)) setTimeout(() => { before = shown; terminal.write("2\r"); }, 300);
  } } });
  expect(await child.exited).toBe(0);
  expect(shown).toContain("got 2");
  // What was shown before the last "clear from here" is gone.
  expect(before.split("\x1b[0J").at(-1)).toContain("Choice [1]: ");
  expect(before).toContain("Pick one:");
}, 30_000);
