// Goes through `rech setup` on macOS as a person would: it looks at the windows with Accessibility, and uses a real mouse.
// ONLY for a disposable computer: it closes and ends Chrome, resets answers given to macOS, and loads the extension into Chrome's
// default profile. So it refuses to run anywhere but on GitHub's own machines, or with --this-computer-is-disposable.
//   bun scripts/guide-e2e-mac.ts --out <folder>
// Each case prints one line of JSON: { case, ok, reason, seconds }, and `skipped` when the computer didn't let it be tried. Exit code 0
// only if all are ok. What goes to <folder> (pictures, logs, events) has no tokens: every text goes through `cut`, and `shot` leaves out
// pages that could show one. guide-e2e.ps1 is the same for Windows.
//
// Setup runs in Terminal, as for a person: macOS then asks about Terminal, and not about the program that runs GitHub's jobs. Terminal
// starts this script once more (--in-terminal), which gives setup a terminal of its own, writes down what it prints, and types.
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";

const FLAG = "--this-computer-is-disposable", argv = process.argv.slice(2);
const isGitHub = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
if (process.platform !== "darwin" || !(isGitHub || argv.includes(FLAG))) {
  console.error(`This closes Chrome and changes its default profile. It runs only on macOS, on GitHub's own machines, or with ${FLAG}.`);
  process.exit(2);
}

type Job = { argv: string[]; cwd: string; log: string; pid: string; exit: string; keys: string };
const readText = (path: string): string => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

if (argv[0] === "--in-terminal") {
  const job = JSON.parse(readFileSync(argv[1]!, "utf8")) as Job, decoder = new TextDecoder();
  const proc = Bun.spawn(job.argv, {
    cwd: job.cwd, env: process.env,
    terminal: { cols: 200, rows: 50, data: (_terminal, data) => appendFileSync(job.log, decoder.decode(data, { stream: true })) },
  });
  writeFileSync(job.pid, String(proc.pid));
  let typed = 0;
  const typing = setInterval(() => { const keys = readText(job.keys); if (keys.length > typed) { proc.terminal!.write(keys.slice(typed)); typed = keys.length; } }, 100);
  const code = await proc.exited;
  clearInterval(typing);
  await Bun.sleep(200); // for its last words
  writeFileSync(job.exit, String(code));
  process.exit(0);
}

const started = Date.now(), deadline = started + 28 * 60_000;
const outAt = argv.indexOf("--out"), out = resolve(outAt >= 0 ? argv[outAt + 1] ?? "guide-e2e-mac-out" : "guide-e2e-mac-out");
const repo = resolve(import.meta.dir, ".."), cli = join(repo, "rechrome-cli.mjs"), rech = join(homedir(), ".rechrome"), work = join(homedir(), "guide-e2e-work");
const raw = join(process.env.RUNNER_TEMP || tmpdir(), "guide-e2e-raw"); // with tokens: never uploaded
const chromeApp = "/Applications/Google Chrome.app", chromeId = "com.google.Chrome", chromeData = join(homedir(), "Library/Application Support/Google/Chrome");
const PAGE = "chrome://extensions/", KEY = { w: 13, v: 9, r: 15, l: 37, enter: 36 };
for (const folder of [out, raw, work]) mkdirSync(folder, { recursive: true });

// ---------- texts ----------

/** Without tokens and keys. The extension's token has 43 characters, its id only 32. */
function cut(text: unknown): string {
  let safe = String(text);
  for (const [, key] of readText(join(rech, "listeners.json")).matchAll(/"key"\s*:\s*"([^"]{8,})"/g)) safe = safe.replaceAll(key!, "[cut]");
  return safe.replace(/RECHROME_URL=[^\r\n]*/g, "RECHROME_URL=[cut]").replace(/(:\/\/)[^/@\s"']+@/g, "$1[cut]@")
    .replace(/((?:token|key)["']?\s*[=:]\s*["']?)[\w.%+/-]{12,}/gi, "$1[cut]").replace(/rech1_\w+/g, "[cut]").replace(/[\w-]{33,}/g, "[cut]");
}
/** Without what a terminal needs to draw it. */
const plain = (text: string) => text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b[=>78]/g, "").replace(/\r/g, "");
const tail = (text: string, count = 8) => text.split("\n").map(line => line.trim()).filter(Boolean).slice(-count).join(" | ");
const quoted = (names: string[]) => names.length ? names.map(name => `"${name}"`).join(", ") : "none";
const because = (error: unknown) => error instanceof Error ? error.message : String(error);
function say(fields: Record<string, unknown>) {
  const line = JSON.stringify(fields, (_key, value) => typeof value === "string" ? cut(value) : value);
  console.log(line);
  appendFileSync(join(out, "results.jsonl"), `${line}\n`);
}
/** After every case, so that they are there also when the job runs out of time. */
function copyLogs() {
  const filesIn = (folder: string) => { try { return readdirSync(folder); } catch { return []; } };
  for (const name of filesIn(raw)) if (name.endsWith(".log")) writeFileSync(join(out, name), cut(plain(readText(join(raw, name)))));
  for (const name of filesIn(join(rech, "logs"))) writeFileSync(join(out, `rechrome-${name}.txt`), cut(readText(join(rech, "logs", name)).slice(-200_000)));
  for (const [folder, { job, text }] of runs) writeFileSync(join(out, `events-${job}-${folder}.jsonl`), cut(text));
}

// ---------- the helper ----------

type Rect = [left: number, top: number, width: number, height: number];
type ScreenWindow = { pid: number; owner: string; layer: number; alpha: number; rect: Rect };
type Titled = { title: string; rect: Rect | []; pid: number; index: number };
type Part = { role: string; subrole: string; title: string; description: string; value?: string | number; id: string; inTabs: boolean; inPage: boolean; rect?: Rect };
const hands = join(raw, "hands");
let helper: { send(line: string): void; answers: AsyncIterator<string>; end(): void } | undefined;
async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop()!;
    yield* lines;
  }
}
async function ask<T>(command: string, more: Record<string, unknown> = {}): Promise<T> {
  if (!helper) {
    const proc = Bun.spawn([hands], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(join(raw, "hands.log")) });
    helper = { send: line => { proc.stdin.write(`${line}\n`); proc.stdin.flush(); }, answers: linesOf(proc.stdout), end: () => proc.kill(9) };
  }
  const mine = helper;
  mine.send(JSON.stringify({ do: command, ...more }));
  const answer = await Promise.race([mine.answers.next(), Bun.sleep(40_000)]);
  // What it says later must not pass for the answer to the next question.
  if (!answer || answer.done) { mine.end(); helper = undefined; throw new Error(`the test's helper ${answer ? "ended" : "gave no answer for 40 s"} at "${command}"`); }
  const said = JSON.parse(answer.value) as { answer?: T; problem?: string };
  if (said.problem) throw new Error(said.problem);
  return said.answer as T;
}
/** A program that needs no answer from here. */
async function command(args: string[], limit = 60_000): Promise<{ code: number; text: string }> {
  try {
    const proc = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: limit });
    const [text, errors, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, text: `${text}${errors}`.trim() };
  } catch (error) { return { code: 127, text: because(error) }; }
}

// ---------- waiting: meanwhile the questions of setup and of macOS are answered, and the window's events kept ----------

type SetupJob = Job & { name: string; answeredAt: number };
let job: SetupJob | undefined;
const runs = new Map<string, { job: string; text: string }>();
const PROMPTS: [RegExp, string][] = [
  [/Install oxmgr globally[^\n]*\[y\/N\]:[ \t]*$/, "y"], [/Choice \[1\]:[ \t]*$/, ""], [/Add another profile\? \[y\/N\]:[ \t]*$/, ""], [/Share over:[ \t]*$/, ""],
];
/** What to do when macOS asks whether Chrome may be controlled. Every other question is always allowed. */
let onControl: "allow" | "refuse" | "leave" = "allow";
type Question = { pid: number; text: string; isControl: boolean; buttons: Part[] };
let questions: Question[] = [], asked: string[] = [], tries = new Map<string, number>(), unreadable = new Set<number>();
const ASKERS = /^(UserNotificationCenter|SecurityAgent|CoreServicesUIAgent)$/;

async function lookForQuestions() {
  const pids = new Set((await ask<ScreenWindow[]>("windows")).filter(window => ASKERS.test(window.owner) && window.alpha > 0 && window.rect[2] > 100).map(window => window.pid));
  const found: Question[] = [];
  for (const pid of pids) {
    const windows = await ask<unknown[]>("titles", { pid }).catch(error => {
      if (!unreadable.has(pid)) say({ note: `macOS shows a question that the test can't read: ${because(error)}` });
      unreadable.add(pid);
      return [];
    });
    for (let window = 0; window < windows.length; window++) {
      const parts = await ask<Part[]>("parts", { pid, window });
      const text = parts.filter(part => part.role === "AXStaticText").map(part => String(part.value ?? part.title)).join(" ").replace(/\s+/g, " ").trim();
      found.push({ pid, text, isControl: /Google Chrome/.test(text) && /control/i.test(text), buttons: parts.filter(part => part.role === "AXButton" && part.rect) });
    }
  }
  questions = found;
  for (const text of [...tries.keys()]) if (!found.some(question => question.text === text)) tries.delete(text);
  for (const question of found) {
    const count = tries.get(question.text) ?? 0;
    if (!count) {
      asked.push(question.text);
      say({ note: `macOS asks: ${question.text || "(its text can't be read)"} Buttons: ${quoted(question.buttons.map(button => button.title))}` });
      tries.set(question.text, 1);
      await shot("macos-asks");
    }
    const answer = question.isControl ? onControl : "allow";
    if (answer === "leave" || count > 4) continue;
    const button = question.buttons.find(({ title }) => answer === "allow" ? /^(OK|Allow|Allow For .+|Always Allow|Continue)$/i.test(title) : /^Don.t Allow$/i.test(title));
    if (!button) { if (!count) say({ note: `no button to ${answer} it` }); continue; }
    tries.set(question.text, count + 1);
    await ask("click", { x: button.rect![0] + button.rect![2] / 2, y: button.rect![1] + button.rect![3] / 2 });
    await Bun.sleep(500);
  }
}
async function pump() {
  // The window's folder is deleted with it.
  let folders: string[] = [];
  try { folders = readdirSync(join(rech, "onboard")); } catch { /* none yet */ }
  for (const folder of folders) {
    if (!runs.has(folder)) runs.set(folder, { job: job?.name ?? "none", text: "" });
    const text = readText(join(rech, "onboard", folder, "events.jsonl"));
    if (text) runs.get(folder)!.text = text;
  }
  await lookForQuestions();
  if (!job || exitCode() !== undefined) return;
  const text = setupLog();
  if (text.length <= job.answeredAt) return;
  const prompt = PROMPTS.find(([question]) => question.test(text));
  if (!prompt) return;
  job.answeredAt = text.length;
  await Bun.sleep(500);
  type(`${prompt[1]}\r`);
}
/** What `look` gives, as soon as it is something. Undefined when it takes longer. */
async function wait<T>(seconds: number, look: () => T | Promise<T>): Promise<Exclude<T, false | null | undefined | "" | 0> | undefined> {
  let problem: string | undefined;
  for (const end = Date.now() + seconds * 1000; ; await Bun.sleep(300)) {
    try { await pump(); } catch (error) { problem = because(error); }
    try { const found = await look(); if (found) return found as Exclude<T, false | null | undefined | "" | 0>; } catch (error) { problem = because(error); }
    if (Date.now() >= deadline) throw new Error("the time for the whole test is over");
    if (Date.now() >= end) { if (problem) say({ note: `while waiting: ${problem}` }); return undefined; }
  }
}
type GuideEvent = { event: string; pid?: number; why?: string; reason?: string; effect?: string; by?: string; byHand?: boolean };
function events(wanted?: string): GuideEvent[] {
  return [...runs.values()].filter(run => job && run.job === job.name).flatMap(({ text }) => text.split("\n").flatMap(line => { try { return [JSON.parse(line) as GuideEvent]; } catch { return []; } }))
    .filter(({ event }) => !wanted || event === wanted);
}

// ---------- setup in its terminal ----------

let isTerminalUsed = true;
const single = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
async function inTerminal(name: string, args: string[]): Promise<Job> {
  const file = (ending: string) => join(raw, `${name}.${ending}`), made: Job = { argv: args, cwd: work, log: file("log"), pid: file("pid"), exit: file("exit"), keys: file("keys") };
  for (const path of [made.log, made.pid, made.exit, made.keys]) rmSync(path, { force: true });
  writeFileSync(file("json"), JSON.stringify(made));
  // Terminal gives its programs an environment of its own.
  const env = ["PATH", "LANG", "RECH_DAEMON_MANAGER"].flatMap(key => process.env[key] ? [`export ${key}=${single(process.env[key]!)}`] : []);
  const script = [process.execPath, import.meta.filename, "--in-terminal", file("json"), FLAG].map(single).join(" ");
  writeFileSync(file("command"), `#!/bin/bash\n${env.join("\n")}\nexec ${script}\n`);
  chmodSync(file("command"), 0o700);
  if (isTerminalUsed) {
    const opened = await command(["/usr/bin/open", "-a", "Terminal", file("command")]);
    if (opened.code) throw new Error(`Terminal could not be opened: ${opened.text}`);
  } else Bun.spawn(["/bin/bash", file("command")], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  if (!await wait(90, () => readText(made.pid))) throw new Error(`nothing started in ${isTerminalUsed ? "Terminal" : "the test's own terminal"} within 90 s`);
  // Its window has nothing to see, and would lie over Chrome's.
  if (isTerminalUsed) for (const pid of await ask<number[]>("programs", { bundle: "com.apple.Terminal" })) await ask("minimise", { pid }).catch(error => say({ note: `Terminal's window stays: ${because(error)}` }));
  return made;
}
const codeIn = (path: string): number | undefined => { const text = readText(path).trim(); return /^-?\d+$/.test(text) ? Number(text) : undefined; };
const exitCode = () => job && codeIn(job.exit);
const setupLog = () => job ? plain(readText(job.log)) : "";
/** What setup and its window wrote down about the window (rechrome's own log). */
const windowLog = () => readText(join(rech, "logs", "setup.log"));
/** How long the extension took to make its token. Opening its page hides that it made none, so that fails. */
function tokenTime(log: string, terminal: string): string {
  if (/ setup \d+: step: statusPage$/m.test(log) || /Watching for the token automatically/.test(terminal)) throw new Error(`the extension made no token in time by itself: setup had to open its page. Setup's log: ${tail(log)}`);
  const [, from, to] = /^\[([^\]\n]+)\] setup \d+: step: token$.*?^\[([^\]\n]+)\] setup \d+: step: done$/ms.exec(log) ?? [];
  return from && to ? `the token took ${Math.round((Date.parse(to) - Date.parse(from)) / 100) / 10} s of 15` : "setup's log doesn't say how long the token took";
}
const type = (keys: string) => { if (job) appendFileSync(job.keys, keys); };
async function startSetup(name: string) {
  job = undefined;
  job = { ...await inTerminal(name, [process.execPath, cli, "setup", "--profile", "Default"]), name, answeredAt: 0 };
}
/** Only setup itself: the daemon and Chrome live on, as after a crash. */
async function stopSetup() {
  if (!job || exitCode() !== undefined) return;
  try { process.kill(Number(readText(job.pid)), "SIGKILL"); } catch { /* it has just ended */ }
  for (let i = 0; i < 40 && exitCode() === undefined; i++) await Bun.sleep(250);
}
async function runRech(name: string, args: string[], seconds = 120): Promise<{ code: number | string; text: string }> {
  const log = join(raw, `${name}.log`), proc = Bun.spawn([process.execPath, cli, ...args], { cwd: work, stdin: "ignore", stdout: Bun.file(log), stderr: Bun.file(`${log}.err.log`) });
  let code: number | string | undefined;
  void proc.exited.then(ended => { code = ended; });
  try { await wait(seconds, () => code !== undefined); } finally { if (code === undefined) proc.kill(9); }
  return { code: code ?? `none after ${seconds} s`, text: `${readText(log)}\n${readText(`${log}.err.log`)}` };
}

// ---------- what is on the screen ----------

const middle = ([left, top, width, height]: Rect) => ({ x: left + width / 2, y: top + height / 2 });
const isSame = (a: Rect | [], b: Rect | [] | undefined) => a.length === 4 && b?.length === 4 && a.every((value, i) => Math.abs(value - b[i]!) < 3);
/** Setup's window, by the process id that it says at its start. */
async function guide(): Promise<{ pid: number; rect: Rect } | undefined> {
  const pids = new Set([...runs.values()].flatMap(({ text }) => [...text.matchAll(/^\{.*"event":"started".*\}$/gm)].map(([line]) => JSON.parse(line).pid as number)));
  return (await ask<ScreenWindow[]>("windows")).find(({ pid, rect }) => pids.has(pid) && rect[2] >= 400 && rect[3] >= 300);
}
async function guideParts(): Promise<Part[]> { const shown = await guide(); return shown ? ask<Part[]>("parts", { pid: shown.pid, window: 0 }) : []; }
const guideSays = async () => (await guideParts()).filter(part => /^AX(StaticText|Button)$/.test(part.role)).map(part => String(part.value || part.title)).filter(Boolean).join("\n");
const says = async (text: RegExp) => text.test(await guideSays());
const guideTold = async () => (await guideSays()).replaceAll("\n", " | ") || "nothing that can be read";

let chromePids: number[] = [];
/**
 * Chrome says what is on its pages only when somebody needs it, and only once nobody has asked for that again for 2 s: whoever asks at
 * every look never gets it. What macOS answers to the request says little about whether Chrome has heard it.
 */
const pagesWanted = new Map<number, { at: number; isTaken: boolean }>();
async function wantPages(pid: number, again = false) {
  const last = pagesWanted.get(pid);
  if (last && ((last.isTaken && !again) || Date.now() - last.at < 8000)) return;
  const code = await ask<number>("readPages", { pid }).catch(() => -1);
  pagesWanted.set(pid, { at: Date.now(), isTaken: code === 0 });
}
async function chromeWindows(): Promise<Titled[]> {
  chromePids = await ask<number[]>("programs", { bundle: chromeId });
  const all: Titled[] = [];
  for (const pid of chromePids) {
    await wantPages(pid);
    // One that only hands an address to the Chrome that runs is gone in a moment, and has no windows.
    all.push(...(await ask<Omit<Titled, "pid" | "index">[]>("titles", { pid }).catch(() => [])).map((window, index) => ({ ...window, pid, index })).filter(({ rect }) => rect.length === 4 && rect[2] >= 300 && rect[3] >= 200));
  }
  return all;
}
const partsOf = (window: Titled, web = false) => ask<Part[]>("parts", { pid: window.pid, window: window.index, web });
const tabsOf = async (window: Titled) => (await partsOf(window)).filter(part => part.inTabs && !part.inPage && part.role === "AXRadioButton").map(part => part.title || part.description);
async function allTabs(): Promise<string[]> { const names: string[] = []; for (const window of await chromeWindows()) names.push(...await tabsOf(window)); return names; }
const windowWith = async (title: RegExp) => (await chromeWindows()).find(window => title.test(window.title));
const extensionsWindow = () => windowWith(/^Extensions\b/);
const titles = async () => quoted((await chromeWindows()).map(({ title }) => title));

/** The extension's own pages show its token, or have it in their address. While one is open, only the guide's window is taken. */
async function isSafeToShow() {
  const read = await chromeWindows(), shown = (await ask<ScreenWindow[]>("windows")).filter(({ pid, layer, rect }) => chromePids.includes(pid) && layer === 0 && rect[2] >= 300 && rect[3] >= 200);
  return read.length >= shown.length && read.every(({ title }) => /^(Extensions|Index of|guide-e2e|New Tab|Open Chrome)/.test(title));
}
let shots = 0;
async function shot(name: string, onlyGuide = false) {
  const picture = join(raw, "picture.png");
  try {
    rmSync(picture, { force: true });
    let area: string[] = [];
    if (onlyGuide || !await isSafeToShow().catch(() => false)) {
      const shown = await guide();
      if (!shown) return;
      onlyGuide = true;
      area = [`-R${shown.rect.map(Math.round).join(",")}`];
    }
    const taken = await command(["/usr/sbin/screencapture", "-x", "-t", "png", ...area, picture], 20_000);
    if (!existsSync(picture)) throw new Error(taken.text || `screencapture ended with ${taken.code}`);
    // Such a page may have opened just now. The guide's window is always on top, and may have closed.
    if (onlyGuide ? !await guide() : !await isSafeToShow()) return;
    copyFileSync(picture, join(out, `${String(++shots).padStart(2, "0")}-${name}.png`));
  } catch (error) { say({ note: `no picture of ${name}: ${because(error)}` }); } finally { rmSync(picture, { force: true }); }
}

// ---------- what the person does ----------

/** Whether a click there reaches that window. A banner of macOS goes away by itself. */
async function reach(x: number, y: number, pid: number, window: Rect | [], what: string) {
  let over = "nothing";
  const isFree = await wait(15, async () => {
    const hit = await ask<{ pid: number; owner: string; window?: Rect }>("at", { x, y });
    over = hit.owner;
    return hit.pid === pid && (!hit.window || isSame(hit.window, window));
  });
  if (!isFree) throw new Error(`another window (${over}) covers ${what} at ${Math.round(x)},${Math.round(y)}`);
}
async function clickOn(part: Part, pid: number, window: Rect | []) {
  if (!part.rect) throw new Error(`"${part.title || part.description}" is not on the screen`);
  const { x, y } = middle(part.rect);
  await reach(x, y, pid, window, `"${part.title || part.description || part.subrole}"`);
  await ask("click", { x, y });
}
async function toFront(window: Titled) {
  if (!await ask<boolean>("front", { pid: window.pid, window: window.index })) say({ note: "macOS doesn't say that Chrome is in front" });
}
/** Keys go to whatever is in front, so Chrome has to be. */
async function press(window: Titled, ...keys: [key: number, command: boolean][]) {
  await toFront(window);
  for (const [key, isCommand] of keys) { await ask("key", { key, command: isCommand }); await Bun.sleep(300); }
}
/** As the window says when it can't open the page: paste the address, and press Enter. */
async function openByHand(window: Titled) {
  await press(window, [KEY.l, true], [KEY.v, true], [KEY.enter, false]);
  return wait(20, extensionsWindow);
}
const copied = async () => (await command(["/usr/bin/pbpaste"])).text;
async function closeChrome() {
  for (const pid of await ask<number[]>("programs", { bundle: chromeId })) await ask("quit", { pid });
  if (!await wait(30, async () => !(await ask<number[]>("programs", { bundle: chromeId })).length)) {
    say({ note: `Chrome did not end by itself, so the test ended it. Windows: ${await titles().catch(because)}` });
    for (const pid of await ask<number[]>("programs", { bundle: chromeId })) try { process.kill(pid, "SIGKILL"); } catch { /* it has just ended */ }
  }
  await Bun.sleep(2000);
}
let port = 0;
async function openChrome() {
  const opened = await command(["/usr/bin/open", "-a", chromeApp, "--args", "--profile-directory=Default", `http://127.0.0.1:${port}/start`], 240_000);
  if (opened.code) throw new Error(`Chrome could not be opened: ${opened.text}`);
  if (!await wait(120, () => windowWith(/^guide-e2e start/))) throw new Error(`Chrome did not open its first page. Windows: ${await titles()}`);
}
async function waitForGuide(seconds: number) {
  await wait(seconds, async () => await guide() || exitCode() !== undefined || /guide's window (did not open|could not be started|is gone)|can't open a window there/.test(setupLog()));
  const shown = await guide();
  if (!shown) throw new Error(`setup's window did not open. Exit code: ${exitCode() ?? "still running"}. Terminal: ${tail(setupLog())}`);
  return shown;
}
async function closeGuide() {
  const shown = await guide();
  if (!shown) throw new Error("setup's window is not there");
  const button = (await guideParts()).find(part => part.subrole === "AXCloseButton");
  if (button?.rect) { await clickOn(button, shown.pid, shown.rect); return "by its close button"; }
  const x = shown.rect[0] + 14, y = shown.rect[1] + 10;
  await reach(x, y, shown.pid, shown.rect, "the close button of setup's window");
  await ask("click", { x, y });
  return "by the place of its close button";
}
async function checkPage(tabsBefore: number): Promise<string> {
  const isSaid = await wait(120, () => events("pageOpened").length || events("pageFailed").length), [failed] = events("pageFailed");
  if (failed) throw new Error(`the window could not open the page: ${failed.why}. Chrome's windows: ${await titles()}`);
  if (!isSaid) throw new Error(`the window said neither pageOpened nor pageFailed within 120 s. Chrome's windows: ${await titles()}`);
  const window = await wait(20, extensionsWindow);
  if (!window) throw new Error(`no window of Chrome shows the Extensions page: ${await titles()}`);
  await Bun.sleep(2000); // a blank tab could still come
  const own = await tabsOf(window), all = await allTabs();
  if (!all.length) throw new Error("Chrome's tabs can't be read, so nobody knows whether it is the same tab");
  if (all.some(name => /^(New Tab|about:blank|Untitled|\s*$)/.test(name))) throw new Error(`a blank tab stays: ${quoted(all)}`);
  if (all.some(name => /^Open Chrome/.test(name))) throw new Error(`the Extensions page is not in the same tab, setup's page is still open: ${quoted(all)}`);
  if (own.length !== 1) throw new Error(`the window with the Extensions page has ${own.length} tabs, not 1: ${quoted(own)}`);
  if (all.length !== tabsBefore + 1) throw new Error(`there were ${tabsBefore} tabs before, and now ${all.length}: ${quoted(all)}`);
  return `same tab, no blank one: ${quoted(all)}${events("pageOpened")[0]?.byHand ? " (the window took it for opened by hand)" : ""}`;
}
/** A place on the page that no other window covers, as near to its middle as there is one. */
async function dropPoint(window: Titled): Promise<{ x: number; y: number } | undefined> {
  const page = (await partsOf(window)).find(part => part.role === "AXWebArea" && part.rect)?.rect;
  const [left, top, width, height] = page ?? [window.rect[0]!, window.rect[1]! + 150, window.rect[2]!, window.rect[3]! - 150];
  const spots = Array.from({ length: 17 * 17 }, (_, i) => ({ x: left + width * (i % 17 + 2) / 20, y: top + height * (Math.floor(i / 17) + 2) / 20 }));
  const far = ({ x, y }: { x: number; y: number }) => (x - left - width / 2) ** 2 + (y - top - height / 2) ** 2;
  for (const spot of spots.sort((a, b) => far(a) - far(b))) {
    const hit = await ask<{ pid: number; window?: Rect }>("at", spot);
    if (hit.pid === window.pid && (!hit.window || isSame(hit.window, window.rect))) return spot;
  }
}
async function dragFolder(window: Titled): Promise<string> {
  const item = (await guideParts()).find(part => part.role === "AXStaticText" && part.value === "extension"), shown = await guide();
  if (!shown) throw new Error("setup's window is gone");
  if (!item?.rect) throw new Error(`setup's window shows no folder to drag. It says: ${await guideTold()}`);
  await toFront(window);
  const to = await dropPoint(window), said = () => events("dragged").length + events("dragFailed").length, already = said(), failures = events("dragFailed").length;
  if (!to) throw new Error("the Extensions page is covered everywhere");
  const x = item.rect[0] + 20, y = item.rect[1] + item.rect[3] / 2;
  await reach(x, y, shown.pid, shown.rect, "the folder in setup's window");
  await ask("drag", { x, y, toX: to.x, toY: to.y });
  const isSaid = await wait(15, () => said() > already), failed = events("dragFailed")[failures];
  if (failed) throw new Error(`the window could not start the drag: ${failed.why}`);
  if (!isSaid) throw new Error(`the window did not notice a drag from ${Math.round(x)},${Math.round(y)} to ${Math.round(to.x)},${Math.round(to.y)}`);
  return String(events("dragged").at(-1)!.effect);
}
/** After a drop with Developer mode off, Chrome shows the files of the folder in a new tab. The window says to close that. */
async function backToPage(): Promise<Titled> {
  for (let i = 0; i < 3; i++) {
    const list = await windowWith(/^Index of/);
    if (list) await press(list, [KEY.w, true]);
    const window = await wait(8, async () => !await windowWith(/^Index of/) && await extensionsWindow());
    if (window) { await Bun.sleep(1000); return window; }
  }
  throw new Error(`the way back to the Extensions page was not found. Chrome's windows: ${await titles()}`);
}
async function developerSwitch(window: Titled | undefined): Promise<Part | undefined> {
  if (!window) return;
  const all = (await partsOf(window, true)).filter(part => part.inPage && part.rect && part.value !== undefined);
  const found = all.find(part => part.id === "devMode") ?? all.find(part => /^AX(CheckBox|Switch)$/.test(part.role) && /^Developer mode/.test(part.title || part.description));
  if (!found) await wantPages(window.pid, true); // it may have been starting still when it was told first
  return found;
}
const isOn = (part: Part | undefined) => /^(1|true)$/.test(String(part?.value));
/** Forgets what was answered, so that macOS asks again. */
async function forgetAnswer() {
  const { code, text } = await command(["/usr/bin/tccutil", "reset", "AppleEvents", ...(isTerminalUsed ? ["com.apple.Terminal"] : [])]);
  if (code) say({ note: `tccutil could not forget the answer: ${text}` });
}
/** Answers what is still on the screen, although the program that asked has ended. */
async function clearQuestions() {
  const before = onControl;
  onControl = "refuse";
  await wait(15, () => !questions.length);
  onControl = before;
  await forgetAnswer();
}

// ---------- the cases ----------

class Skip extends Error {}
const passed = new Set<string>(), skipped = new Set<string>(), notOk: string[] = [];
async function test(name: string, needs: string[], body: () => Promise<string>) {
  const start = Date.now(), missing = needs.filter(need => !passed.has(need));
  let isOk = false, isSkipped = false, reason: string;
  if (Date.now() >= deadline) reason = "not tried: the time for the whole test is over";
  else if (missing.some(need => skipped.has(need))) { isSkipped = true; reason = `not tried: ${missing.join(", ")} could not be brought about`; }
  else if (missing.length) reason = `not tried: it needs ${missing.join(", ")}`;
  else try { reason = await body(); isOk = true; } catch (error) {
    reason = because(error);
    if (error instanceof Skip) isSkipped = true; else if (existsSync(hands)) await shot(`failed-${name}`);
  }
  if (isOk) passed.add(name); else if (isSkipped) skipped.add(name); else notOk.push(name);
  say({ case: name, ok: isOk || isSkipped, ...(isSkipped ? { skipped: true } : {}), reason, seconds: Math.round((Date.now() - start) / 1000) });
  try { copyLogs(); } catch (error) { say({ note: `logs: ${because(error)}` }); }
}

const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => new Response(`<!doctype html><title>guide-e2e ${new URL(request.url).pathname === "/start" ? "start" : "page"}</title><h1>A page for the test</h1>`, { headers: { "Content-Type": "text/html" } }) });
port = site.port!;

let isFinishing = false;
async function finish(why?: string) {
  if (isFinishing) return;
  isFinishing = true;
  if (why) { notOk.push("the test itself"); say({ case: "the test itself", ok: false, reason: why }); }
  helper?.end();
  try { copyLogs(); } catch { /* then without them */ }
  for (const path of [raw, join(work, ".env.local")]) rmSync(path, { recursive: true, force: true });
  say({ case: "all", ok: !notOk.length, reason: notOk.length ? `not ok: ${notOk.join(", ")}` : "everything works" });
  process.exit(notOk.length ? 1 : 0);
}
setTimeout(() => void finish("it did not end within 29 and a half minutes"), 29.5 * 60_000);

async function main() {
  await test("environment", [], async () => {
    const missing: string[] = [];
    const built = await command(["/usr/bin/swiftc", "-swift-version", "5", join(import.meta.dir, "guide-e2e-mac.swift"), "-o", hands], 300_000);
    if (built.code) throw new Error(`the test's helper could not be built: ${tail(built.text)}`);
    const may = await ask<{ accessibility: boolean; pictures: boolean; events: boolean }>("permissions");
    const isAtScreen = (await command(["/usr/bin/osascript", "-l", "JavaScript", join(repo, "onboard/guide.js"), "--at-screen"])).code;
    if (isAtScreen) missing.push(`a screen (guide.js --at-screen ended with ${isAtScreen})`);
    if (!may.accessibility) missing.push("the Accessibility permission, to read windows and to click");
    let screen: Rect | undefined;
    try {
      const seen = await ask<{ screen: Rect; isListed: boolean; color?: number[]; pointer: number[]; clicks: number }>("tryScreen", { picture: join(raw, "try.png") });
      screen = seen.screen;
      const [red = 255, green = 255, blue = 0] = seen.color ?? [];
      if (!seen.isListed) missing.push("a screen that shows windows: one was opened, and is not in the list");
      if (!(blue > 150 && red < 90 && green < 110)) say({ note: `there may be no pictures of the screen (permission: ${may.pictures}, the window's color: ${seen.color ?? "no picture"})` }); // the cases don't need them
      if (Math.abs(seen.pointer[0]! - 300) > 2 || Math.abs(seen.pointer[1]! - 260) > 2) missing.push(`a mouse: the pointer should be at 300,260 and is at ${seen.pointer.map(Math.round)}`);
      else if (seen.clicks !== 1) missing.push(`mouse clicks: the pointer moves, but a window got ${seen.clicks} clicks instead of 1 (permission: ${may.events})`);
    } catch (error) { missing.push(`a screen: ${because(error)}`); }
    if (!existsSync(join(chromeApp, "Contents/MacOS/Google Chrome"))) missing.push("Chrome");
    if (!existsSync(join(repo, "vendor/playwright-cli/playwright-cli.js"))) missing.push("vendor: scripts/vendor-cli.sh did not run");
    if (missing.length) throw new Error(`missing: ${missing.join("; ")}`);
    // Setup has to find a screen from there too.
    const probe = async () => {
      const made = await inTerminal("probe", ["/usr/bin/osascript", "-l", "JavaScript", join(repo, "onboard/guide.js"), "--at-screen"]);
      const isOver = await wait(60, () => codeIn(made.exit) !== undefined), code = codeIn(made.exit);
      if (!isOver || code) throw new Error(isOver ? `guide.js finds no screen from there (exit code ${code})` : "it did not end within 60 s");
    };
    let terminal = "setup runs in Terminal";
    try { await probe(); } catch (error) {
      terminal = `setup runs without Terminal, which doesn't work here: ${because(error)}`;
      isTerminalUsed = false;
      try { await probe(); } catch (second) { throw new Error(`missing: a terminal for setup. With Terminal: ${because(error)}. Without: ${because(second)}`); }
    }
    if (isGitHub) { // what was granted before anybody was asked
      const wanted = "select service, client, auth_value, indirect_object_identifier from access where service in ('kTCCServiceAccessibility','kTCCServiceAppleEvents','kTCCServicePostEvent','kTCCServiceScreenCapture','kTCCServiceSystemPolicyAllFiles')";
      const lists = await Promise.all(["", homedir()].map(root => command(["/usr/bin/sudo", "-n", "/usr/bin/sqlite3", "-readonly", `${root}/Library/Application Support/com.apple.TCC/TCC.db`, wanted])));
      writeFileSync(join(out, "permissions.txt"), cut(lists.map(({ text }, i) => `${i ? "this user" : "the computer"} (2: granted, 0: refused)\n${text}\n`).join("\n")));
    }
    const [system, chrome] = await Promise.all([command(["/usr/bin/sw_vers", "-productVersion"]), command(["/usr/bin/defaults", "read", join(chromeApp, "Contents/Info"), "CFBundleShortVersionString"])]);
    return `screen ${screen![2]}x${screen![3]}, mouse and Accessibility work, ${terminal}, macOS ${system.text}, Chrome ${chrome.text}, Bun ${Bun.version}`;
  });

  await test("chrome-profile", ["environment"], async () => {
    // Chrome's questions at its first start, off by its policies and a file. No switch: Chrome has to be as setup finds it.
    if (isGitHub) {
      const policies = join(raw, "policies.plist"), target = `/Library/Managed Preferences/${chromeId}.plist`;
      writeFileSync(policies, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${["DefaultBrowserSettingEnabled", "MetricsReportingEnabled", "PromotionsEnabled"].map(name => `<key>${name}</key><false/>`).join("")}</dict></plist>\n`);
      for (const args of [["/bin/mkdir", "-p", dirname(target)], ["/bin/cp", policies, target], ["/usr/bin/killall", "cfprefsd"]]) {
        const { code, text } = await command(["/usr/bin/sudo", "-n", ...args]);
        if (code) say({ note: `Chrome's policies: ${basename(args[0]!)} ended with ${code}: ${text}` });
      }
    }
    mkdirSync(chromeData, { recursive: true });
    if (!existsSync(join(chromeData, "First Run"))) writeFileSync(join(chromeData, "First Run"), "");
    await closeChrome();
    await openChrome();
    let isRefused = false;
    const isMade = await wait(60, () => {
      try {
        statSync(join(chromeData, "Default/Preferences"));
        return "Default" in (JSON.parse(readFileSync(join(chromeData, "Local State"), "utf8")).profile?.info_cache ?? {});
      } catch (error) { isRefused = /^(EPERM|EACCES)$/.test((error as NodeJS.ErrnoException).code ?? ""); return false; }
    });
    if (!isMade && !isRefused) throw new Error('Chrome wrote down no profile "Default" within 60 s');
    await shot("chrome");
    return isMade ? "Chrome made the profile Default" : "Chrome runs, but macOS doesn't let the test read its folder: setup will say whether the profile is there";
  });

  // Chrome runs now: macOS says nothing about a program that doesn't.
  await test("apple-events", ["chrome-profile"], async () => {
    const made = await inTerminal("may-control", [hands, "--may-control", chromeId]);
    await wait(60, () => codeIn(made.exit) !== undefined);
    const status = Number(/may-control: (-?\d+)/.exec(plain(readText(made.log)))?.[1] ?? NaN), who = isTerminalUsed ? "Terminal" : "the program that runs this job";
    if (status === 0) return `macOS lets ${who} control Chrome without asking`;
    if (status === -1744) return `macOS will ask whether ${who} may control Chrome`;
    throw new Error(status === -1743 ? `missing: Apple events. macOS refuses to let ${who} control Chrome, and doesn't ask` : `macOS doesn't say whether ${who} may control Chrome (${status}): ${tail(readText(made.log))}`);
  });

  // First: Chrome doesn't have the extension yet, so the window opens for sure.
  await test("e-closed-at-once", ["chrome-profile"], async () => {
    onControl = "leave";
    try {
      await startSetup("e");
      try { await waitForGuide(180); } catch (error) {
        // Not what is tested here, but nothing can be tested without a daemon.
        if (/Local management daemon verified/.test(setupLog()) || process.env.RECH_DAEMON_MANAGER) throw error;
        say({ note: `oxmgr could not run the daemon, trying pm2: ${because(error)}` });
        await stopSetup();
        const installed = await command(["npm", "i", "-g", "pm2"], 150_000);
        if (installed.code) throw new Error(`pm2 could not be installed: ${tail(installed.text)}`);
        process.env.RECH_DAEMON_MANAGER = "pm2";
        await startSetup("e-pm2");
        await waitForGuide(120);
      }
      const how = await closeGuide();
      if (!await wait(20, () => /The guide's window was closed\..*Setup goes on/.test(setupLog()))) throw new Error(`closed ${how}, but setup did not say so within 20 s: ${tail(setupLog())}`);
      await Bun.sleep(5000);
      await pump();
      if (exitCode() !== undefined) throw new Error(`setup said that it goes on, but ended with exit code ${exitCode()}`);
      if (await guide()) throw new Error("the window opened again");
      if (events("closed").at(-1)?.by !== "person" && !/"by":"person"/.test(windowLog())) throw new Error(`setup's log doesn't say that a person closed the window: ${tail(windowLog())}`);
      return `closed ${how}; setup said so, and waits for the extension`;
    } finally { await stopSetup(); await clearQuestions(); }
  });

  // ---------- macOS asks whether Chrome may be controlled ----------
  const isAsked = async () => {
    await waitForGuide(180);
    await wait(90, () => questions.some(question => question.isControl) || events("pageOpened").length || events("pageFailed").length);
    if (questions.some(question => question.isControl)) return;
    const [failed] = events("pageFailed");
    throw new Skip(failed ? `macOS asked nothing that can be seen, and the page didn't open: ${failed.why}` : events("pageOpened").length ? "macOS allowed it without a question, so nobody can refuse it here" : "macOS showed no question within 90 s");
  };
  const checkRefused = async (seconds: number) => {
    const isSaid = await wait(seconds, () => says(/macOS doesn't let setup open the page/)), failed = events("pageFailed")[0];
    if (!isSaid) throw new Error(`the window doesn't say what to do within ${seconds} s. Its event: ${JSON.stringify(failed ?? null)}. It says: ${await guideTold()}`);
    if (failed?.reason !== "notAllowed") throw new Error(`the window says it, but its event is ${JSON.stringify(failed ?? null)}`);
    const text = await copied();
    if (text !== PAGE) throw new Error("the window says it, but Chrome's address is not on the clipboard");
    return failed;
  };
  await test("q-not-answered", ["chrome-profile"], async () => {
    onControl = "leave";
    await startSetup("q-not-answered");
    await isAsked();
    const since = Date.now();
    await checkRefused(90);
    await shot("q-not-answered");
    if (!questions.some(question => question.isControl)) throw new Error("the question went away without an answer");
    return `after ${Math.round((Date.now() - since) / 1000)} s without an answer the window said what to do, with the address on the clipboard`;
  });
  await test("q-allowed-late", ["q-not-answered"], async () => {
    onControl = "allow";
    if (!await wait(60, () => events("pageOpened").length)) throw new Error(`allowed, but the page didn't open within 60 s. Question still there: ${questions.some(question => question.isControl)}. Chrome's windows: ${await titles()}`);
    if (!await wait(10, extensionsWindow)) throw new Error(`the window says that the page is open, but Chrome's windows are ${await titles()}`);
    return "allowed after the window had given up: the page opened all the same";
  });
  await stopSetup();
  if (passed.has("chrome-profile")) await clearQuestions().catch(error => say({ note: because(error) }));

  await test("q-refused", ["chrome-profile"], async () => {
    onControl = "refuse";
    try {
      await closeChrome(); // no Extensions page may be left from the cases before
      await startSetup("q-refused");
      // The answer is given at once: the question may be gone before it is looked for here.
      const before = asked.length, isControl = () => asked.slice(before).some(text => /Google Chrome/.test(text) && /control/i.test(text));
      await waitForGuide(180);
      await wait(90, () => events("pageOpened").length || events("pageFailed").length);
      if (!isControl() && !/-1743/.test(events("pageFailed")[0]?.why ?? "")) throw new Skip(events("pageOpened").length ? "macOS allowed it without a question, so nobody can refuse it here" : `macOS showed no question. ${events("pageFailed")[0]?.why ?? ""}`);
      const failed = await checkRefused(30);
      if (!/-1743/.test(failed.why ?? "")) throw new Error(`refused, but the window's reason is ${failed.why}`);
      await shot("q-refused");
      const window = await windowWith(/^Open Chrome/);
      if (!window) throw new Error(`refused, and the window said so, but Chrome doesn't show setup's page: ${await titles()}`);
      if (!await openByHand(window)) throw new Error(`refused, and the window said so, but pasting the address did not open the page: ${await titles()}`);
      if (!await guide()) throw new Error("the page was opened by hand, but setup's window is gone");
      return "refused; the window said what to do, and the address from the clipboard opened the page";
    } finally { onControl = "allow"; await stopSetup(); await clearQuestions(); }
  });
  onControl = "allow";

  await test("f-chrome-closed", ["chrome-profile"], async () => {
    await closeChrome();
    await startSetup("f");
    await waitForGuide(180);
    try { return await checkPage(0); } finally { await shot("f-page"); }
  });
  await test("f-setup-gone", ["f-chrome-closed"], async () => {
    if (!await guide()) throw new Error("its window was gone before setup was ended");
    type("\x03");
    const since = Date.now();
    if (!await wait(15, () => exitCode() !== undefined)) throw new Error("Ctrl+C did not end setup within 15 s");
    const code = exitCode();
    if (!await wait(30, async () => !await guide())) throw new Error("setup was ended, but its window is still there 30 s later");
    const took = Math.round((Date.now() - since) / 1000);
    if (!await wait(5, () => /window \d+: closed: setup is gone/.test(windowLog()))) throw new Error(`its window closed after ${took} s, but did not write into the log why: ${tail(windowLog())}`);
    return `Ctrl+C ended setup (exit code ${code}), and its window closed itself within ${took} s`;
  });
  await stopSetup();

  await test("g-window-killed", ["chrome-profile"], async () => {
    try {
      await startSetup("g");
      const shown = await waitForGuide(180);
      if (!await wait(20, () => events("shown").length)) throw new Error("the window did not say that it is up");
      await Bun.sleep(2000);
      const since = Date.now();
      process.kill(shown.pid, "SIGKILL");
      if (!await wait(20, () => /The guide's window is gone without a word/.test(setupLog()))) throw new Error(`its process was ended, but setup did not notice within 20 s: ${tail(setupLog())}`);
      const took = Math.round((Date.now() - since) / 1000);
      if (!await wait(20, () => /Live setup guide: http/.test(setupLog()))) throw new Error(`setup noticed it, but did not open its guide in the browser: ${tail(setupLog())}`);
      if (exitCode() !== undefined) throw new Error(`setup ended with exit code ${exitCode()}`);
      return `its process was ended; setup noticed it after ${took} s, and opened its guide in the browser`;
    } finally { await stopSetup(); }
  });

  await test("page", ["chrome-profile"], async () => {
    // Left by a case that failed. It closes by itself when its setup is gone.
    if (!await wait(15, async () => !await guide())) await closeGuide();
    await closeChrome();
    await openChrome();
    const before = (await allTabs()).length;
    await startSetup("main");
    await waitForGuide(180);
    await shot("guide-opens");
    try { return await checkPage(before); } finally { await shot("page-open"); }
  });
  // What the next ones need: the Extensions page, however it was opened. A blank tab is no reason to stop.
  await test("page-usable", ["chrome-profile"], async () => {
    if (!await guide()) throw new Error("setup's window is not there");
    let how = "";
    if (!await wait(5, extensionsWindow)) {
      const window = await windowWith(/^Open Chrome/) ?? (await chromeWindows())[0];
      if (!window) throw new Error("Chrome has no window");
      const copy = Bun.spawn(["/usr/bin/pbcopy"], { stdin: new Blob([PAGE]) });
      await copy.exited;
      if (!await openByHand(window)) throw new Error(`the page could not be opened by hand either: ${await titles()}`);
      how = ", opened by hand";
    }
    const found = await wait(40, async () => developerSwitch(await extensionsWindow()));
    if (!found) throw new Error(`no switch for Developer mode was found. Chrome's windows: ${await titles()}`);
    return `Developer mode: ${isOn(found) ? "on" : "off"}${how}`;
  });

  await test("a-developer-mode-off", ["page-usable"], async () => {
    const window = await extensionsWindow();
    if (!window) throw new Error("the Extensions page is not in front");
    if (isOn(await developerSwitch(window))) throw new Error("Developer mode is on already");
    const effect = await dragFolder(window);
    await Bun.sleep(1500);
    await shot("a-dropped");
    const after = await titles(), isSaid = await wait(40, () => says(/Developer mode is off/));
    await shot("a-window-says", true);
    if (!isSaid) throw new Error(`the window doesn't say that Developer mode is off. The drop had the effect "${effect}", Chrome showed ${after}, the window says: ${await guideTold()}`);
    return `effect "${effect}", Chrome showed ${after}, and the window said that Developer mode is off`;
  });

  await test("b-developer-mode-on", ["page-usable"], async () => {
    const window = await backToPage(), found = await wait(20, () => developerSwitch(window));
    if (!found) throw new Error("no switch for Developer mode was found");
    if (isOn(found)) throw new Error("Developer mode is on already");
    await toFront(window);
    await clickOn(found, window.pid, window.rect);
    const since = Date.now();
    if (!await wait(10, async () => isOn(await developerSwitch(window)))) throw new Error("a click on the switch did not turn Developer mode on");
    const isTicked = await wait(30, () => says(/✓ 1\./)), took = Math.round((Date.now() - since) / 100) / 10;
    await shot("b-on");
    if (!isTicked) throw new Error(`no tick within 30 s. The window says: ${await guideTold()}`);
    return `the tick came after ${took} s${took > 15 ? ", which is later than Chrome's 10 s explain" : ""}`;
  });

  let saidDone = false;
  const isLoaded = async () => {
    const text = await guideSays();
    if (/Done\./.test(text)) saidDone = true;
    return /✓ 2\./.test(text) || /\[3\/5\] Extension and token detected/.test(setupLog());
  };
  await test("c-loaded", ["page-usable"], async () => {
    let window = await backToPage(), effect: string | undefined, isStuck = false;
    const isEarly = passed.has("a-developer-mode-off"), asks = await says(/Press Cmd\+R/);
    if (isEarly) {
      // A person who doesn't press Cmd+R: does Chrome take the folder?
      effect = await dragFolder(window);
      isStuck = !await wait(25, isLoaded);
      await shot("c-without-reload");
      if (isStuck && !asks) throw new Error("Chrome does not take the folder without Cmd+R, and the window did not ask for it");
      if (isStuck) window = await backToPage();
    }
    if (isStuck || !isEarly) {
      await press(window, [KEY.r, true]);
      await Bun.sleep(4000);
      effect = await dragFolder(await wait(20, extensionsWindow) ?? window);
    }
    const isThere = await wait(60, isLoaded);
    await shot("c-loaded", true);
    if (!isThere) throw new Error(`not loaded within 60 s. The drop had the effect "${effect}", Chrome shows ${await titles()}, the window says: ${await guideTold()}`);
    return `effect "${effect}"; ${isEarly ? `after the early drop, Chrome ${isStuck ? "took the folder only after Cmd+R" : "took the folder without Cmd+R"}` : "no early drop came before"}; the window asked for Cmd+R: ${asks}`;
  });
  await test("c-token", ["c-loaded"], async () => {
    if (!await wait(120, async () => { await isLoaded(); return /\[3\/5\] Extension and token detected/.test(setupLog()); })) throw new Error(`no token within 120 s. Terminal: ${tail(setupLog())}. The window says: ${await guideTold()}`);
    if (!saidDone) await wait(5, async () => { await isLoaded(); return saidDone; });
    await shot("c-done", true);
    return `found; ${tokenTime(windowLog(), setupLog())}; the window said Done: ${saidDone}`;
  });
  await test("c-exit-code", ["c-token"], async () => {
    if (!await wait(200, () => exitCode() !== undefined)) throw new Error(`setup still runs after 200 s${/Done! Test with/.test(setupLog()) ? ", although it said Done" : ""}. Terminal: ${tail(setupLog())}`);
    if (exitCode() !== 0) throw new Error(`exit code ${exitCode()}. Terminal: ${tail(setupLog())}`);
    if (!await wait(15, async () => !await guide())) throw new Error("exit code 0, but its window is still there");
    return "exit code 0";
  });
  await stopSetup();

  await test("c-open", ["c-exit-code"], async () => {
    const opened = await runRech("open", ["open", `http://127.0.0.1:${port}/page`]);
    if (opened.code !== 0) throw new Error(`rech open: exit code ${opened.code}: ${tail(opened.text)}`);
    const title = await runRech("eval", ["eval", "() => document.title"]);
    await shot("c-open");
    const closed = await runRech("close", ["close"]);
    if (title.code !== 0 || !/guide-e2e page/.test(title.text)) throw new Error(`rech open ended with 0, but the page's title could not be read (exit code ${title.code}): ${tail(title.text)}`);
    if (closed.code !== 0) throw new Error(`opened, and the title read, but rech close: exit code ${closed.code}: ${tail(closed.text)}`);
    return "opened, title read, closed";
  });

  await test("d-second-setup", ["c-exit-code"], async () => {
    try {
      await startSetup("d");
      let isShown = false;
      const isOver = await wait(200, async () => { isShown ||= !!await guide(); return isShown || exitCode() !== undefined; });
      if (isShown) { await Bun.sleep(2000); await shot("d-window", true); throw new Error(`a window opened: ${await guideTold()}. Terminal: ${tail(setupLog())}`); }
      if ([...runs.values()].some(run => run.job === "d")) throw new Error(`setup wanted to open a window. Terminal: ${tail(setupLog())}`);
      if (!isOver) throw new Error(`setup still runs after 200 s. Terminal: ${tail(setupLog())}`);
      if (exitCode() !== 0) throw new Error(`no window, but exit code ${exitCode()}. Terminal: ${tail(setupLog())}`);
      if (!/Done! Test with/.test(setupLog())) throw new Error(`exit code 0, but setup did not say Done. Terminal: ${tail(setupLog())}`);
      return "no window, exit code 0";
    } finally { await stopSetup(); }
  });

  await test("nothing-left", ["chrome-profile"], async () => {
    if (!runs.size) throw new Error("setup never opened its window, so there was nothing to leave behind");
    const left: string[] = [];
    // One that has just been told to close needs a moment.
    await wait(20, async () => {
      left.length = 0;
      const running = (await command(["/bin/ps", "-axww", "-o", "pid=,command="])).text.split("\n").filter(line => /onboard\/guide\.js/.test(line));
      if (running.length) left.push(`processes: ${running.map(line => line.trim().replace(/http:\S+/, "(address)")).join(", ")}`);
      const all = join(rech, "onboard"), folders = existsSync(all) ? readdirSync(all) : [];
      // The window of the case g was killed, so it could not delete its folder. Setup has to.
      if (folders.length) left.push(`folders: ${folders.map(folder => `${folder} (case ${runs.get(folder)?.job})`).join(", ")}`);
      return !left.length;
    });
    if (left.length) throw new Error(`setup left behind ${left.join("; ")}`);
    return `no process and no folder of setup's window. Chrome's tabs: ${quoted(await allTabs())}`;
  });
}

try {
  await main();
  if (existsSync(cli) && passed.has("environment")) { job = undefined; await runRech("status", ["status"], 20).catch(() => {}); }
  await finish();
} catch (error) { await finish(because(error)); }
