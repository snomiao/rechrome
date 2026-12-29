// `rech setup` where it may not read Chrome's folder, as on macOS without Full Disk Access. The folder's mode stands for that here,
// so not as root, and not on Windows. Setup itself runs in a made-up HOME, with a made-up daemon, and starts no other program.
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromePageArguments, EXTENSION_ID, pathState, STATUS_PAGE } from "./onboard.ts";
import { chooseKnownProfile, chromeAccess, knownProfiles, mayBeWrongToken, movingNote, readTokenRegistry, writeTokenRegistry } from "./rechrome.ts";
import { codeOf, newPage, ORIGIN, seal, sha, type Hello } from "./scripts/fake-setup-page.ts";

const root = mkdtempSync(join(tmpdir(), "rech-access-")), closed: string[] = [];
const servers: { stop(force: boolean): void }[] = [];
afterAll(() => {
  for (const path of closed) if (existsSync(path)) chmodSync(path, 0o700);
  for (const server of servers) server.stop(true);
  rmSync(root, { recursive: true, force: true });
});
const canClose = process.platform !== "win32" && process.getuid?.() !== 0, onPosix = test.skipIf(!canClose), onMac = test.skipIf(!canClose || process.platform !== "darwin");
const close = (path: string) => { closed.unshift(path); chmodSync(path, 0); };
const RIGHT = "r".repeat(43), OTHER = "o".repeat(43), OLD = "p".repeat(43), SETUP_PAGE = /chrome-extension:\/\/[a-p]{32}\/status\.html\?setup=(\d+)\.([\w-]{43})/g;

/** A HOME with a Chrome in it. `blocked`: only the list of its profiles can't be read, or not even what is in its folder. */
function newHome(blocked: "no" | "list" | "all", folders = ["Default", "Profile 2"]) {
  const home = mkdtempSync(join(root, "home-")), chrome = join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome");
  for (const folder of folders) mkdirSync(join(chrome, folder), { recursive: true });
  writeFileSync(join(chrome, "Local State"), JSON.stringify({ profile: { info_cache: Object.fromEntries(folders.map(folder => [folder, { name: folder }])) } }));
  if (blocked === "list") close(join(chrome, "Local State"));
  if (blocked === "all") close(chrome);
  return { home, chrome };
}
const entry = (profileDir: string, userDataDir?: string, more = {}) => ({ extensionId: EXTENSION_ID, token: OLD, profileDir, ...(userDataDir ? { userDataDir } : {}), ...more });

// ---------- what can be seen ----------

onPosix("a folder that can't be read is told apart from one that isn't there, by the error's code", () => {
  const readable = newHome("no"), list = newHome("list"), all = newHome("all"), none = join(root, "nobody", "Local State");
  const state = ({ chrome }: { chrome: string }) => chromeAccess([none, join(chrome, "Local State")]);
  expect(state(readable)).toEqual({ state: "readable" });
  expect(state(list)).toEqual({ state: "blocked", userDataDir: list.chrome });
  expect(state(all)).toEqual({ state: "blocked", userDataDir: all.chrome });
  expect(chromeAccess([none, join(readable.chrome, "Local State", "x")])).toEqual({ state: "missing" });
  expect(chromeAccess([join(all.chrome, "Local State"), join(readable.chrome, "Local State")])).toEqual({ state: "readable" });

  expect([list, all, readable].map(({ chrome }) => pathState(join(chrome, "Default")))).toEqual(["there", "blocked", "there"]);
  expect(pathState(join(readable.chrome, "Profile 9"))).toBe("missing");
  expect(existsSync(join(all.chrome, "Default"))).toBe(false); // why existsSync isn't asked
});

onPosix("registered profiles come first, then the folders that can be seen", () => {
  const list = newHome("list", ["Default", "Profile 2", "Profile 7", "Profile 51", "System Profile"]), all = newHome("all");
  const registry = (chrome: string) => ({
    "me@example.com": entry("Profile 2", chrome), "Profile 2": entry("Profile 2", chrome), personal: entry("Profile 2", chrome), "old@example.com": entry("Profile 7"),
    "gone@example.com": entry("Profile 9", chrome), "elsewhere@example.com": entry("Default", "/another/Chrome"), qa: entry("qa", chrome, { loadExtension: "/x" }),
  });
  expect(knownProfiles(list.chrome, registry(list.chrome))).toEqual([{ dir: "Profile 2", key: "me@example.com", others: ["personal"] }, { dir: "Profile 7", key: "old@example.com" }, { dir: "Default" }]);
  // There nobody can see that a folder is gone.
  expect(knownProfiles(all.chrome, registry(all.chrome)).map(({ dir }) => dir).sort()).toEqual(["Profile 2", "Profile 7", "Profile 9"]);
  expect(knownProfiles(all.chrome, {})).toEqual([]);
});

onPosix("a profile is chosen by its name, its folder or its path, and never one that Chrome would make", () => {
  const list = newHome("list"), all = newHome("all"), registered = { dir: "Profile 7", key: "me@example.com", others: ["personal"] };
  const choose = (selector: string, { chrome }: { chrome: string } = list) => chooseKnownProfile(selector, chrome, [registered]);
  for (const selector of ["me@example.com", " ME@example.com ", "Personal", "Profile 7", join(list.chrome, "Profile 7")]) expect(choose(selector)).toEqual(registered);
  for (const selector of ["Profile 2", join(list.chrome, "Profile 2"), `"${join(list.chrome, "Profile 2")}/"`]) expect(choose(selector)).toEqual({ dir: "Profile 2" });
  for (const home of [list, all]) for (const selector of ["you@example.com", "Work", "profile 2x", "", "/", "..", join(home.chrome, "..")]) expect(() => choose(selector, home)).toThrow();
  expect(() => choose("you@example.com")).toThrow("chrome://version");
  expect(() => choose("Profile 9")).toThrow("no folder for this profile");
  expect(() => choose(join(dirname(list.chrome), "Chrome Beta", "Default"))).toThrow("isn't in");
  // Setup can't see the folder. Whoever has its path from Chrome has the profile.
  expect(() => choose("Profile 2", all)).toThrow("chrome://version");
  expect(choose(join(all.chrome, "Profile 2"), all)).toEqual({ dir: "Profile 2" });
  expect(choose("me@example.com", all)).toEqual(registered);
});

onPosix("Chrome is started for a folder that can't be seen only when setup knows it", () => {
  const { chrome } = newHome("all"), page = `${STATUS_PAGE}?setup=4321.${"h".repeat(43)}`;
  expect(() => chromePageArguments(chrome, "Profile 2", page)).toThrow("no profile folder");
  expect(chromePageArguments(chrome, "Profile 2", page, true)).toEqual(["--profile-directory=Profile 2", page]);
  expect(() => chromePageArguments(newHome("list").chrome, "Profile 9", page, true)).toThrow("no profile folder");
});

test("no answer from the extension may mean another profile's token, other failures don't", () => {
  for (const error of ["Extension connection timeout after 40000ms.", "Invalid token provided."]) expect(mayBeWrongToken(error)).toBe(true);
  for (const error of ["bridge probe exited 1", "connection refused", "Playwright Extension not found"]) expect(mayBeWrongToken(error)).toBe(false);
});

// ---------- a whole setup ----------

// Loaded before setup: every program that it starts is only written down. No Chrome, no window, no daemon.
const guard = join(root, "guard.ts"), processes = ["spawn", "spawnSync", "exec", "execFile", "execSync", "execFileSync", "fork"];
writeFileSync(guard, `
  import { appendFileSync } from "node:fs";
  import childProcess from "node:child_process";
  const started = (command) => appendFileSync(process.env.STARTED!, JSON.stringify(command) + "\\n");
  const nothing = () => new Response("").body;
  // Each signal lets 8 minutes pass.
  const now = Date.now;
  let passed = 0;
  Date.now = () => now() + passed;
  process.on("SIGUSR2", () => { passed += 8 * 60_000; });
  const spawn = (command) => { started(command.cmd ?? command);
    // The test plays the Mac's window, over its files.
    if (process.env.WINDOW && /osascript$/.test(command[0])) return { pid: process.pid, exited: command.at(-1) === "--at-screen" ? Promise.resolve(0) : new Promise(() => {}), exitCode: 0, signalCode: null, stdout: nothing(), stderr: nothing(), kill() {}, ref() {}, unref() {} };
    return { pid: 0, exited: Promise.resolve(1), exitCode: 1, signalCode: null, stdout: nothing(), stderr: nothing(), kill() {}, ref() {}, unref() {} }; };
  const spawnSync = (command) => { started(command.cmd ?? command); return { exitCode: 1, success: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }; };
  Object.assign(Bun, { spawn, spawnSync });
  for (const name of ${JSON.stringify(processes)}) childProcess[name] = (...command) => { started(command); throw new Error("not in this test"); };
  if (Bun.spawn !== spawn || Bun.spawnSync !== spawnSync) process.exit(99);
`);

type Home = ReturnType<typeof newHome>;
async function startSetup({ home }: Home, args: string[], { answers = "4\n", env = {} as Record<string, string>, terminal = false, daemonTakes = 0, links = undefined as (() => Promise<Record<string, string | null>>) | undefined, onOpen = undefined as (() => Promise<void>) | undefined } = {}) {
  // The daemon: the extension takes only the token of its own profile, and says nothing to another one.
  const tried: { token?: string; profile?: string; userDataDir?: string }[] = [];
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    if (new URL(request.url).pathname === "/ping") return Response.json({ multiListener: true, extensionLinks: await links?.() });
    const { args, env } = await request.json() as { args: string[]; env: Record<string, string> };
    if (!args.includes("open")) return Response.json({ status: 0, stdout: "", stderr: "", files: [] });
    tried.push({ token: env.PLAYWRIGHT_MCP_EXTENSION_TOKEN, profile: env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY, userDataDir: env.PLAYWRIGHT_MCP_USER_DATA_DIR });
    await onOpen?.();
    await Bun.sleep(daemonTakes);
    const isRight = env.PLAYWRIGHT_MCP_EXTENSION_TOKEN === RIGHT;
    return Response.json({ status: isRight ? 0 : 1, stdout: "", stderr: isRight ? "" : "Extension connection timeout after 1ms.", files: [] });
  } });
  servers.push(daemon);
  const key = "k".repeat(24), started = join(home, "started"), bin = join(home, "bin"), project = join(home, "project");
  for (const folder of [join(home, ".rechrome"), bin, project]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [{ name: "local", host: "127.0.0.1", port: daemon.port, key, profiles: "*" }] }));
  writeFileSync(join(bin, "google-chrome"), "#!/bin/sh\n", { mode: 0o755 }); // for Linux, and only to be found
  writeFileSync(started, "");
  let output = "";
  const decoder = new TextDecoder(), more = (bytes: Uint8Array) => { output += decoder.decode(bytes, { stream: true }); };
  const proc = Bun.spawn([process.execPath, "--preload", guard, join(import.meta.dir, "rechrome.ts"), "setup", ...args], {
    cwd: project, env: { HOME: home, USERPROFILE: home, PATH: bin, TMPDIR: tmpdir(), TERM: "dumb", STARTED: started, RECHROME_URL: `http://${key}@127.0.0.1:${daemon.port}/`, RECH_NO_CLIENT_DAEMON: "1", RECH_SETUP_AGENT: "none", ...env },
    ...(terminal ? { terminal: { cols: 400, rows: 50, data: (_: unknown, bytes: Uint8Array) => more(bytes) } } : { stdin: new Blob([answers]), stdout: "pipe" as const, stderr: "pipe" as const }),
  });
  servers.push({ stop: () => proc.kill() });
  if (!terminal) for (const stream of [proc.stdout, proc.stderr]) void (async () => { for await (const bytes of stream as ReadableStream<Uint8Array>) more(bytes); })();
  const until = async (what: string, isThere: () => unknown, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await isThere()) return;
    throw new Error(`timed out waiting for ${what}:\n${output}`);
  };
  return {
    tried, proc, until, output: () => output, port: () => daemon.port!,
    write: (text: string) => { proc.terminal!.write(text); },
    wait8Minutes: () => { proc.kill("SIGUSR2"); },
    /** As somebody who presses the button in the guide in the browser. */
    pressInGuide: async () => {
      const guide = /Live setup guide: (\S+)/.exec(output)![1]!, headers = { Origin: new URL(guide).origin };
      expect(await (await fetch(guide)).text()).toContain('id="openAsking"');
      expect((await fetch(`${guide}/status`, { method: "POST", headers, body: JSON.stringify({ openPage: true }) })).status).toBe(200);
    },
    /** The addresses of the extension's page, in the order that setup made them. */
    addresses: () => [...new Set([...output.matchAll(SETUP_PAGE)].map(([address]) => address))],
    /** What Chrome would have opened. */
    opened: () => readFileSync(started, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as string[]).filter(([program]) => /google.chrome$/i.test(String(program))),
    programs: () => readFileSync(started, "utf8"),
  };
}
type Setup = Awaited<ReturnType<typeof startSetup>>;

/** The page at the newest address: asks setup who it is, and after a click sends the token of the profile that it is in. */
async function openPage(s: Setup, address: string) {
  const [, port, promised] = [...address.matchAll(SETUP_PAGE)][0]!, page = await newPage();
  const post = (path: string, body: object) => fetch(`http://127.0.0.1:${port}/handover/${path}`, { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify(body) });
  const response = await post("hello", { page: page.key });
  expect(response.status).toBe(200);
  const who = await response.json() as Hello;
  expect(sha(who.setup, who.computer, who.profile).toString("base64url")).toBe(promised!);
  const code = codeOf(sha(who.setup, page.key, who.computer, who.profile));
  await s.until("the code in the terminal", () => s.output().includes(`Press Allow there if it shows ${code}.`));
  return { who, code, allow: async (token: string) => { expect((await post("answer", await seal(page, who, { token }))).status).toBe(204); } };
}
const registryOf = ({ home }: Home) => readTokenRegistry(join(home, ".rechrome"));

onPosix("a profile that isn't registered: the way to load the folder comes first, and the wrong profile's token is not kept", async () => {
  const home = newHome("list"), s = await startSetup(home, ["--profile", "Profile 2"]);
  await s.until("the page", () => s.addresses().length === 1);
  const [first] = s.addresses();
  await s.until("what to do when the page is blocked", () => s.output().includes("the extension isn't loaded in this profile yet"));
  // Before it is loaded, Chrome would only show the page as blocked, in front of the guide. Nobody is at a terminal, so the guide has a button.
  await Bun.sleep(1000);
  const pages = () => s.opened().filter(command => command.at(-1) === first), hasChrome = s.opened().length > 0;
  if (hasChrome) expect(s.opened()[0]!.at(-1)).toMatch(/127\.0\.0\.1:\d+\/setup\//);
  expect(pages()).toEqual([]);
  await s.pressInGuide();
  await s.until("the page to open", () => !hasChrome || pages().length > 0);
  if (hasChrome) expect(pages()[0]!.slice(1)).toEqual(["--profile-directory=Profile 2", first!]);

  const wrong = await openPage(s, first!);
  expect(wrong.who).toMatchObject({ computer: hostname().replace(/\.local$/, ""), profile: "Profile 2" });
  await wrong.allow(OTHER);
  await s.until("another page", () => s.addresses().length === 2);
  expect(s.output()).toContain("allow it again, in the window of Profile 2");
  expect(await registryOf(home)).toEqual({});

  await (await openPage(s, s.addresses()[1]!)).allow(RIGHT);
  expect(await s.proc.exited).toBe(0);
  expect(s.tried).toEqual([OTHER, RIGHT].map(token => ({ token, profile: "Profile 2", userDataDir: home.chrome })));
  expect(await registryOf(home)).toEqual({ "Profile 2": { extensionId: EXTENSION_ID, token: RIGHT, profileDir: "Profile 2", userDataDir: home.chrome } });
  // The terminal shows the connection's address at the end, as always.
  expect(s.output().slice(0, s.output().indexOf("[5/5]"))).not.toMatch(new RegExp(`${RIGHT}|${OTHER}`));
  expect(s.programs()).not.toMatch(new RegExp(`${RIGHT}|${OTHER}`));
}, 60_000);

onPosix("a registered profile in a folder that can't even be seen: its page opens at once, and it keeps its name", async () => {
  const home = newHome("all");
  await writeTokenRegistry({ "me@example.com": entry("Profile 2", home.chrome) }, join(home.home, ".rechrome"));
  const s = await startSetup(home, [], { answers: "1\n4\n" });
  await s.until("the page", () => s.addresses().length === 1);
  expect(s.output()).not.toContain("Live setup guide");
  // A page that is loaded again counts as another one.
  const before = await openPage(s, s.addresses()[0]!), page = await newPage(), port = new URL(s.addresses()[0]!).searchParams.get("setup")!.split(".")[0];
  expect((await fetch(`http://127.0.0.1:${port}/handover/hello`, { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify({ page: page.key }) })).status).toBe(410);
  await s.until("the new address", () => s.addresses().length === 2);
  expect(s.output()).toContain(`${before.code} is no longer valid`);
  const now = await openPage(s, s.addresses()[1]!);
  expect(now.who.profile).toBe("me@example.com");
  await now.allow(RIGHT);
  expect(await s.proc.exited).toBe(0);
  expect(await registryOf(home)).toEqual({ "me@example.com": { extensionId: EXTENSION_ID, token: RIGHT, profileDir: "Profile 2", userDataDir: home.chrome } });
}, 60_000);

onPosix("a folder that nobody can vouch for ends setup before Chrome is started", async () => {
  const s = await startSetup(newHome("all"), ["--profile", "Profile 2"]);
  expect(await s.proc.exited).toBe(1);
  expect(s.output()).toContain("chrome://version");
  expect(s.opened()).toEqual([]);
}, 30_000);

onPosix("with --token nobody is asked, and a wrong one ends an unattended setup", async () => {
  const right = await startSetup(newHome("list"), ["--profile", "Default", "--token", RIGHT]);
  expect(await right.proc.exited).toBe(0);
  const wrong = await startSetup(newHome("list"), ["--profile", "Default", "--token", OTHER]);
  expect(await wrong.proc.exited).toBe(1);
  for (const s of [right, wrong]) {
    expect(s.addresses()).toEqual([]);
    expect(s.opened()).toEqual([]);
  }
}, 60_000);

onMac("over SSH on a Mac, no Chrome is started: whoever is at its screen gets the address", async () => {
  const home = newHome("list"), s = await startSetup(home, ["--profile", "Profile 2"], { env: { SSH_CONNECTION: "192.0.2.1 1 192.0.2.2 22" } });
  await s.until("the page", () => s.addresses().length === 1);
  expect(s.output()).toContain(`At the screen of ${hostname().replace(/\.local$/, "")}, open this in Chrome, in the profile Profile 2: ${s.addresses()[0]}`);
  await (await openPage(s, s.addresses()[0]!)).allow(RIGHT);
  expect(await s.proc.exited).toBe(0);
  expect(s.opened()).toEqual([]);
}, 60_000);

onPosix("in a terminal, Enter opens the page once the folder is loaded, and the token can be pasted instead", async () => {
  const home = newHome("list"), s = await startSetup(home, ["--profile", "Profile 2"], { terminal: true });
  await s.until("the question", () => s.output().includes("Once the extension is loaded, press Enter here."));
  expect(s.addresses()).toEqual([]);
  s.write("\r");
  await s.until("the page", () => s.addresses().length === 1);
  // An older extension shows only the token.
  await s.until("the other way", () => s.output().includes("No Allow in that page?"), 40_000); // after 20 s
  s.write("nonsense\r");
  await s.until("the refusal", () => s.output().includes("That is no token of the extension."));
  await s.until("the question again", () => s.output().split("Token, or Enter to open the page again: ").length === 3);
  s.write(`${RIGHT}\r`);
  await s.until("the last question", () => s.output().includes("Choice [1]:"));
  expect(s.tried.map(({ token }) => token)).toEqual([RIGHT]);
  expect((await registryOf(home))["Profile 2"]!.token).toBe(RIGHT);
}, 90_000);

onPosix("the guide's button opens the page also when setup runs in a terminal", async () => {
  const s = await startSetup(newHome("list"), ["--profile", "Profile 2"], { terminal: true });
  await s.until("the question", () => s.output().includes("Once the extension is loaded, press Enter here."));
  await s.pressInGuide();
  await s.until("the page", () => s.addresses().length === 1);
  await (await openPage(s, s.addresses()[0]!)).allow(RIGHT);
  await s.until("the last question", () => s.output().includes("Choice [1]:"));
}, 60_000);

onMac("the page that the window opened was blocked: the terminal says why, and opens it again once the window is closed", async () => {
  const home = newHome("list"), s = await startSetup(home, ["--profile", "Profile 2"], { terminal: true, env: { WINDOW: "1" } }), windows = join(home.home, ".rechrome", "onboard");
  await s.until("the window", () => existsSync(windows) && readdirSync(windows).some(name => existsSync(join(windows, name, "state.json"))));
  const happens = (...events: object[]) => { for (const event of events) appendFileSync(join(windows, readdirSync(windows)[0]!, "events.jsonl"), `${JSON.stringify(event)}\n`); };
  happens({ event: "started", lang: "en" }, { event: "shown" }, { event: "pageOpened" });
  expect(s.addresses()).toEqual([]);
  happens({ event: "button", id: "statusPage" });
  await s.until("the address", () => s.addresses().length === 1);
  await s.until("what to do when the page is blocked", () => s.output().includes("the extension isn't loaded in this profile yet"));
  happens({ event: "closed" });
  await s.until("the question", () => s.output().includes("Once the extension is loaded, press Enter here."));
  const pages = () => s.opened().filter(command => command.at(-1) === s.addresses()[0]);
  expect(pages()).toEqual([]);
  s.write("\r");
  await s.until("the page", () => s.output().includes("Opening a page of the extension.") && pages().length === 1);
}, 60_000);

onPosix("after another profile's token, a new one is tried however late it comes, and setup says when none came", async () => {
  const late = await startSetup(newHome("list"), ["--profile", "Profile 2"], { daemonTakes: 1500 }), none = await startSetup(newHome("list"), ["--profile", "Profile 2"]);
  for (const s of [late, none]) {
    await s.until("the page", () => s.addresses().length === 1);
    await (await openPage(s, s.addresses()[0]!)).allow(OTHER);
    await s.until("the check", () => s.tried.length === 1);
    if (s === late) s.wait8Minutes(); // while the daemon waits for the extension
    await s.until("another page", () => s.addresses().length === 2);
    s.wait8Minutes();
  }
  await Bun.sleep(500); // two signals at once count as one
  none.wait8Minutes();
  expect(await none.proc.exited).toBe(1);
  expect(none.output()).toContain("No token came in 15 minutes, and nothing was saved; run setup again.");
  await (await openPage(late, late.addresses()[1]!)).allow(RIGHT);
  expect(await late.proc.exited).toBe(0);
  expect(late.tried.map(({ token }) => token)).toEqual([OTHER, RIGHT]);
}, 90_000);

/** A HOME in which the extension is loaded in the folder "Profile 2". `more`: what else Chrome has written down about it. `mode`: Developer mode. */
function newLoadedHome(more = {}) {
  const home = newHome("no", ["Default", "Profile 1", "Profile 2"]), { version } = JSON.parse(readFileSync(join(import.meta.dir, "extension", "manifest.json"), "utf8")) as { version: string };
  const load = (more = {}, mode = true) => writeFileSync(join(home.chrome, "Profile 2", "Preferences"), JSON.stringify({ extensions: { ui: { developer_mode: mode }, settings: { [EXTENSION_ID]: {
    path: join(home.home, ".rechrome", "extension"), last_update_time: String((Date.now() + 3600_000 + 11_644_473_600_000) * 1000), service_worker_registration_info: { version }, ...more,
  } } } }));
  load(more);
  return { ...home, version, load };
}

onPosix("where setup can read Chrome's folder, it asks nobody", async () => {
  const home = newLoadedHome();
  const s = await startSetup(home, ["--profile", "Profile 2", "--token", RIGHT], { answers: "4\nn\n" });
  expect(await s.proc.exited).toBe(0);
  expect(s.output()).not.toContain("may not read");
  expect(s.output()).toContain("Add another profile?");
  expect(s.addresses()).toEqual([]);
  expect(s.opened()).toEqual([]);
  expect((await registryOf(home))["Profile 2"]!.token).toBe(RIGHT);
}, 60_000);

onPosix("an account that moved to another folder is checked there, under the folder's name, and saved only after that", async () => {
  const home = newLoadedHome(), me = "me@example.com", registry = { [me]: entry("Profile 1", home.chrome) }, folder = join(home.home, ".rechrome");
  writeFileSync(join(home.chrome, "Local State"), JSON.stringify({ profile: { info_cache: { Default: {}, "Profile 1": {}, "Profile 2": { user_name: me } } } }));
  await writeTokenRegistry(registry, folder);
  const during: unknown[] = [], onOpen = async () => { during.push(await registryOf(home)); };
  // By the token that is registered. The former folder has a newer version, and the new one its link only from its second session on.
  const links = async () => ({ [me]: (await registryOf(home))[me]!.token === OLD ? "99.0.0" : during.length > 1 ? home.version : null });
  const wrong = await startSetup(home, ["--profile", me, "--token", OTHER], { links, onOpen });
  expect(await wrong.proc.exited).toBe(1);
  expect(await registryOf(home)).toEqual(registry);
  during.length = 0;

  const s = await startSetup(home, ["--profile", me, "--token", RIGHT], { answers: "4\nn\n", links, onOpen });
  expect(await s.proc.exited).toBe(0);
  expect(s.output()).toContain(`${me} is registered with the folder "Profile 1". It moves to "Profile 2" once the connection works.`);
  const moved = { [me]: { extensionId: EXTENSION_ID, token: RIGHT, profileDir: "Profile 2", userDataDir: home.chrome } }, hasWindow = process.platform === "darwin";
  expect(s.tried).toEqual(during.map(() => ({ token: RIGHT, profile: "Profile 2", userDataDir: home.chrome })));
  // What the daemon says about the former folder's extension is no news about this one: setup looks in a second session.
  expect(during).toEqual(hasWindow ? [registry, moved] : [registry]);
  expect(s.output()).not.toContain("can't tell which version");
  expect(await registryOf(home)).toEqual(moved);

  // Where nothing moves, it is the name, as in every command.
  const again = await startSetup(home, ["--profile", me, "--token", RIGHT], { answers: "4\nn\n" });
  expect(await again.proc.exited).toBe(0);
  expect(again.tried.map(({ profile }) => profile)).toEqual([me]);
  expect(again.output()).not.toContain("It moves to");
}, 90_000);

test("a move to another Chrome names both with their whole path", () => {
  const [from, to] = [join(root, "a"), join(root, "b")];
  expect(movingNote("me", entry("Default", from), "Default", to, "")).toBe(`me is registered with the folder "${join(from, "Default")}". It moves to "${join(to, "Default")}".`);
});

onPosix("an extension that Chrome holds back: the guide in the browser says how to release it, and setup goes on after that", async () => {
  const home = newLoadedHome({ disable_reasons: [1 << 24] }), s = await startSetup(home, ["--profile", "Profile 2", "--token", RIGHT], { answers: "4\nn\n" });
  await s.until("the guide", () => s.output().includes("Live setup guide: "));
  const guide = /Live setup guide: (\S+)/.exec(s.output())![1]!;
  const says = async () => (await (await fetch(`${guide}/status`)).json()).message as string;
  expect(await says()).toContain("Turn Developer mode off and on again");
  home.load({ disable_reasons: [1 << 24] }, false); // they have turned it off
  await s.until("the other text", async () => (await says()).startsWith("Waiting for the extension."));
  home.load({ disable_reasons: [] });
  expect(await s.proc.exited).toBe(0);
}, 60_000);
