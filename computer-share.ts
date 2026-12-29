// What another computer of the same person may do here (`rech computer invite`, `computer: true` in
// shares.json): everything that works in a tab of the share's profiles. Never this computer's files, other
// profiles, or the daemon. A command that isn't listed is refused, so a new one of the CLI's stays refused
// until somebody has looked at it (computer-share.test.ts compares the lists with its help.json).
import { BOOLEAN_OPTIONS, onlyPrints, operandIndex, scopedWire } from "./editor-input.ts";
import { callSession, type SessionTarget } from "./session-tabs.ts";

/** What a computer share allows; `runCode`: with `--run-code`, which is this whole computer. */
export type ComputerRights = { runCode: boolean };

const words = (list: string) => list.trim().split(/\s+/);

/** The CLI's commands that work in a tab, with their options. */
export const COMPUTER_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  open: ["headed", "wait", "timeout"], goto: ["wait", "timeout"],
  click: ["modifiers"], dblclick: ["modifiers"], drop: ["data"],
  type: ["submit"], fill: ["submit"],
  snapshot: ["filename", "depth", "boxes"], screenshot: ["filename", "full-page"], pdf: ["filename"],
  eval: ["filename", "wait"], console: ["clear"],
  "cookie-list": ["domain", "path"], "cookie-set": ["domain", "path", "expires", "httpOnly", "secure", "sameSite"],
  requests: ["static", "filter", "clear"], request: ["filename"],
  "request-headers": ["filename"], "request-body": ["filename"], "response-headers": ["filename"], "response-body": ["filename"],
  route: ["status", "body", "content-type", "header", "remove-header"], highlight: ["hide", "style"],
  close: ["keep-tabs"],
  ...Object.fromEntries(words(`
    detach drag hover select check uncheck dialog-accept dialog-dismiss resize go-back go-forward reload press keydown keyup
    mousemove mousedown mouseup mousewheel tab-list tab-new tab-close tab-select cookie-get cookie-delete cookie-clear
    localstorage-list localstorage-get localstorage-set localstorage-delete localstorage-clear
    sessionstorage-list sessionstorage-get sessionstorage-set sessionstorage-delete sessionstorage-clear
    route-list unroute network-state-set generate-locator`).map(c => [c, []])),
};

/** rech's own. The daemon carries them out, and editor-input.ts knows their options. */
export const COMPUTER_OWN_COMMANDS: ReadonlySet<string> = new Set(["focus", "paste", "record", "upload", "fill-secret", "read-secret", "read-storage", "read-cookie", "read-headers", "network"]);

const FILES = "it reads or writes files of that computer", OTHERS = "it reaches past the browser profile", THERE = "it only makes sense at that computer", NEW = "rechrome doesn't pass it on yet";
/** The CLI's other commands, and why not. */
export const COMPUTER_REFUSED: Readonly<Record<string, string>> = {
  "run-code": "it can run any program there. If that is what you want, make the invite there with --run-code",
  "state-load": FILES, "state-save": FILES,
  "tracing-start": "its files stay on that computer", "tracing-stop": "its files stay on that computer",
  "video-start": "its files stay on that computer; use rech record", "video-stop": "its files stay on that computer; use rech record", "video-chapter": "its files stay on that computer; use rech record",
  attach: OTHERS, "delete-data": OTHERS, list: OTHERS, "close-all": OTHERS, "kill-all": OTHERS, "config-print": OTHERS,
  install: OTHERS, "install-browser": OTHERS, audio: OTHERS,
  show: THERE, tray: THERE, "pause-at": THERE, resume: THERE, "step-over": THERE,
  // Records what the person at that computer does, passwords too.
  "recording-start": THERE, "recording-stop": THERE, "video-show-actions": THERE, "video-hide-actions": THERE,
  // Came with Playwright 1.67.
  find: NEW, "webmcp-list": NEW, "webmcp-call": NEW,
  ...Object.fromEntries(["color-scheme", "reduced-motion", "forced-colors", "contrast", "media"].flatMap(m => [[`set-${m}`, NEW], [`clear-${m}`, NEW]])),
};
/** Options of allowed commands that are refused. */
export const COMPUTER_REFUSED_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  open: ["browser", "config", "persistent", "profile", "device", "mobile", "idle-timeout"], // another browser, or files of this computer; the last three came with Playwright 1.67, like those below
  detach: ["close-tabs"], eval: ["format"], console: ["all"], requests: ["all"], screenshot: ["type", "hires", "omit-background"], "cookie-delete": ["domain", "path"],
  "tab-new": ["isolated-context"], // tabs outside of the profile
  route: ["resource-type", "abort", "body-file", "allow-origin", "upstream"], // body-file is a file of that computer
  drop: ["path"], // a file of this computer; `rech upload --drop` sends one of the other's
};

const REPEATABLE = new Set(["header", "data", "modifiers", "allow-domain"]);

/**
 * A file name in the device's own folder. The CLI doesn't check it here, and it reads a config file from a
 * hidden folder next to these files that can name a program to start: so no part may begin with a dot.
 */
export function isOwnFile(name: string): boolean {
  return name.length > 0 && name.length <= 255 && !/[\\:\x00-\x1f\x7f]/.test(name)
    && name.split("/").every(part => part !== "" && !/^[.~]/.test(part) && !/[. ]$/.test(part));
}

const isAddress = (address: string) => /^https?:\/\//i.test(address) || address === "about:blank";

/** The command of a computer share as it will be carried out. Throws for everything that isn't allowed. */
export function computerWire(given: readonly string[], rights: ComputerRights): string[] {
  // `--raw eval …` is how scripts write it.
  let lead = 0;
  while (given[lead] === "--raw" || given[lead] === "--json") lead++;
  const [command = "", ...rest] = given.slice(lead);
  const refuse = (why: string) => new Error(`${command || "This"} isn't possible on another computer: ${why}.`);
  if (command === "run-code" && !rights.runCode || command !== "run-code" && Object.hasOwn(COMPUTER_REFUSED, command)) throw refuse(COMPUTER_REFUSED[command]!);
  const own = COMPUTER_OWN_COMMANDS.has(command);
  const options = command === "run-code" ? ["filename", "wait"] : Object.hasOwn(COMPUTER_COMMANDS, command) ? COMPUTER_COMMANDS[command]! : undefined;
  if (!own && !options) throw new Error("This command isn't possible on another computer.");
  const all = [...options ?? [], "raw", "json", "help"];
  let args: string[];
  try {
    args = scopedWire([command, ...given.slice(0, lead), ...rest], own ? undefined : { booleans: all.filter(o => BOOLEAN_OPTIONS.has(o)), strings: all.filter(o => !BOOLEAN_OPTIONS.has(o)) });
  } catch {
    throw new Error(`${command} doesn't have these options on another computer${own ? "" : `. It has: ${all.filter(o => o !== "help").map(o => `--${o}`).join(" ")}`}. Put -- in front of text that begins with a dash.`);
  }
  const end = args.indexOf("--"), seen = new Set<string>();
  for (const arg of end < 0 ? args : args.slice(0, end)) {
    const [, name, value] = /^--([^=]+)=([\s\S]*)$/.exec(arg) ?? [];
    if (!name) continue;
    if (seen.has(name) && !REPEATABLE.has(name)) throw new Error(`--${name} is there twice.`);
    seen.add(name);
    if (name === "filename" && !isOwnFile(value!)) throw new Error("--filename takes a plain name, such as page.png: the file goes to this computer's own folder there, and rech brings it here.");
  }
  if (["open", "goto", "tab-new"].includes(command) && !onlyPrints(args)) {
    const at = operandIndex(args);
    if (at >= 0 && !(isAddress(args[at]!) && at === (end < 0 ? 1 : end + 1))) throw new Error("Only addresses with http://, https:// and about:blank can be opened");
  }
  // A made-up answer would also reach the scripts of the extension's page, and run there as the extension.
  if (command === "route" || command === "unroute") {
    const at = operandIndex(args);
    if (at >= 0) args[at] = webPattern(args[at]!);
  }
  return args;
}

/** A pattern of `route` that matches addresses of websites only. The star in front keeps the CLI from reading the rest as an address: that would end in a slash. */
export function webPattern(pattern: string): string {
  if (pattern.startsWith("**")) return `*http{s,}://${pattern}`;
  if (/^http(s|\{s,\})?:\/\//.test(pattern)) return pattern;
  throw new Error("A pattern begins with ** or with http:// or https://, such as **/api/users");
}

// ---------- the page a command works on: for every share, and every link to only some profiles ----------

/** What works on any page: looking which tabs there are, going elsewhere, ending. A dialog has to be answered before anything else works. */
const ANY_PAGE = new Set(["open", "goto", "tab-new", "tab-list", "tab-select", "tab-close", "go-back", "go-forward", "focus", "close", "detach", "dialog-accept", "dialog-dismiss"]);
/** Of these, the ones that say nothing about what is on the page. */
const SHOWS_NO_PAGE = new Set(["tab-list", "tab-close", "focus", "close", "detach"]);
const LOADS = new Set(["open", "goto", "tab-new", "reload"]);

const PAGE_REFUSED = "Shares only use websites. Go to one, or close this tab.";
// Also a page that a website made (blob:), a blank one, and Chrome's own for an address that didn't open, which holds nothing.
const WEBSITE = /^(?:(?:blob:)?https?:\/\/|about:blank(?:[?#]|$)|chrome-error:)/i;
const isWebsite = (address: string) => WEBSITE.test(address);
const UNCERTAIN = "The command ran, but it isn't certain which page it was on, so its answer isn't shown.";
/** An address without its query: that of the extension's connect page holds the extension's token. */
const named = (address: string) => address.replace(/[?#][\s\S]*$/, "").slice(0, 200) || "a page without an address";

// Also counts how often the session's tabs went to something else than a website, or left it, so that a command sees
// when its tab was there meanwhile.
const LOOK = `async page => {
  const context = page.context(), key = Symbol.for("rechrome.otherPages");
  if (!context[key]) {
    const seen = context[key] = { count: 0 };
    const watch = p => {
      const isOther = () => !!p.url() && !${WEBSITE}.test(p.url());
      let was = isOther();
      p.on("framenavigated", f => { if (f !== p.mainFrame()) return; const is = isOther(); if (was || is) seen.count++; was = is; });
    };
    context.pages().forEach(watch);
    context.on("page", watch);
  }
  return JSON.stringify({ address: page.url(), visits: context[key].count });
}`;

type Look = { address: string; visits?: number };

/** Undefined: there is no session, and so no page. Throws when the session doesn't say. */
async function lookAt(target: SessionTarget): Promise<Look | undefined> {
  const ask = async (args: string[]) => {
    const answer = await callSession(target, "run", { args: { _: args }, cwd: target.cwd, json: true, aside: true, wait: "none" }, 10_000);
    if (answer.ended) return undefined;
    if (answer.reply.error || !answer.reply.result) throw new Error("no answer");
    return answer.reply.result as { text: string; isError?: boolean };
  };
  const look = await ask(["run-code", LOOK]);
  if (!look) return undefined;
  if (!look.isError) {
    let value: any = JSON.parse(look.text).result;
    for (let i = 0; i < 2 && typeof value === "string"; i++) value = JSON.parse(value);
    if (typeof value?.address === "string" && Number.isInteger(value.visits)) return value;
    throw new Error("no address");
  }
  // While a dialog or a file chooser is open, no code runs. The list of tabs still comes: `- 0: (current) [title](address)`.
  const list = await ask(["tab-list"]);
  if (!list) return undefined;
  return { address: currentAddress(list.text) };
}

/** The current tab's address in a list of tabs. A page chooses its title: with one that looks like an address, every address has to be a website's. */
export function currentAddress(list: string): string {
  let text = list;
  try { const { result } = JSON.parse(list); if (typeof result === "string") text = result; } catch { /* as it is */ }
  const current = text.split("\n").filter(l => /^- \d+: \(current\) \[/.test(l));
  if (current.length !== 1) throw new Error("no current tab");
  const addresses = [...current[0]!.matchAll(/\]\((?=([\s\S]*)\))/g)].map(m => m[1]!);
  if (!addresses.length) throw new Error("no address");
  return addresses.find(a => !isWebsite(a)) ?? addresses.at(-1)!;
}

/** These change which tab is the session's current one, so nothing else may run meanwhile (`focus`: in sessions of an older rechrome). */
const CHANGES_TAB = new Set(["open", "tab-new", "tab-select", "tab-close", "focus"]);
/**
 * These wait for no other command. A dialog has to be answered while one runs; the others can take long, and stay with
 * the page they began on: `eval` asks there itself (EVAL_GUARD), `record` too (onlyOnWebsite), `read-headers` hears websites only.
 */
const NEEDS_NO_TURN = new Set(["tab-list", "close", "detach", "dialog-accept", "dialog-dismiss", "eval", "record", "read-headers", "run-code"]);
const TURN_WAIT_MS = 20_000;
export const NO_TURN = "Another command of this session is still running, so nothing was done. Try again when it has ended.";

const turns = new Map<string, { open: number; change: Promise<unknown>; others: Promise<unknown>[] }>();

/**
 * A session carries out commands side by side, each on the tab that is current at that moment. So that the looks of
 * guardPage are at the tab the command works on, a change of tab waits for the commands before it, and those after it
 * wait for the change. All others still run side by side. Returns what ends the turn; throws when it doesn't come in time.
 */
export async function takeTurn(session: string, args: readonly string[], waitMs = TURN_WAIT_MS): Promise<() => void> {
  if (NEEDS_NO_TURN.has(args[0]!) || onlyPrints(args)) return () => {};
  let turn = turns.get(session);
  if (!turn) turns.set(session, turn = { open: 0, change: Promise.resolve(), others: [] });
  const { promise: ended, resolve } = Promise.withResolvers<void>();
  const changes = CHANGES_TAB.has(args[0]!), before = changes ? Promise.all([turn.change, ...turn.others]) : turn.change;
  const all = Promise.all([before, ended]); // whoever comes later also waits for those before a command that gave up
  if (changes) { turn.change = all; turn.others = []; } else turn.others.push(all);
  turn.open++;
  let isOver = false;
  const end = () => {
    if (isOver) return;
    isOver = true;
    resolve();
    if (!--turn.open) turns.delete(session);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const inTime = await Promise.race([before.then(() => true), new Promise<false>(done => { timer = setTimeout(() => done(false), waitMs); })]);
  clearTimeout(timer);
  if (inTime) return end;
  end();
  throw new Error(NO_TURN);
}

/** Code for `run-code` that also asks the very page it got, before and after. Another tab may be the current one by then. */
export const onlyOnWebsite = (code: string) => `async page => {
  const check = () => { if (!${WEBSITE}.test(page.url())) throw new Error(${JSON.stringify(PAGE_REFUSED)}); };
  check();
  const result = await (${code})(page);
  check();
  return result;
}`;

export type PageGuard = {
  /** Why the command must not run, looked up right before it. */
  refusal?: string;
  /** After it, or in between: why nothing of what it answers may be handed over. `stdout`: what it printed, which names the page it was on. */
  problem(stdout?: string): Promise<string | undefined>;
};

/**
 * Websites only: a session's tab starts at the extension's page, which has the extension's token in its storage, and
 * `history.back()` leads there again. The page can change between the look and the command, so there is a second look
 * after it. The tab can't: takeTurn. `eval` also asks inside the page, in the same step (EVAL_GUARD). Code of `--run-code` can't be held back
 * like this.
 */
export async function guardPage(target: SessionTarget, args: readonly string[]): Promise<PageGuard> {
  const command = args[0]!;
  if (command === "run-code" || SHOWS_NO_PAGE.has(command) || onlyPrints(args) || (command === "record" && args[1] === "stop")) return { problem: async () => undefined };
  const anyPage = ANY_PAGE.has(command);
  let before: Look | undefined;
  if (!anyPage) {
    try { before = await lookAt(target); }
    catch { return { refusal: "Could not see which page the tab shows, so nothing was done. Try again.", problem: async () => undefined }; }
    if (before && !isWebsite(before.address)) return { refusal: `The tab shows ${named(before.address)}. ${PAGE_REFUSED}`, problem: async () => undefined };
  }
  return {
    async problem(stdout = "") {
      let now: Look | undefined;
      try { now = await lookAt(target); }
      catch { return UNCERTAIN; }
      if (!now) return undefined;
      // The session was still opening at the first look: its tab may have been at its start.
      if (!anyPage && !before) return UNCERTAIN;
      const bad = !isWebsite(now.address), printed = [...stdout.matchAll(/^- Page URL: (.+)$/gm)].some(([, address]) => !isWebsite(address!));
      if (!bad && !printed && (before?.visits === undefined || now.visits === undefined || now.visits === before.visits)) return undefined;
      return `The command ran, but the tab ${bad ? `shows ${named(now.address)} now` : "was on another page than a website meanwhile"}, so its answer isn't shown. ${PAGE_REFUSED}`;
    },
  };
}

/** Whether a failed command's own error can be shown although its page can't: it only tells why an address didn't open. */
export const errorOf = (args: readonly string[], stdout: string): string => LOADS.has(args[0]!) ? /^### Error\n[\s\S]*?(?=^### |(?![\s\S]))/m.exec(stdout)?.[0] ?? "" : "";

/**
 * In front of an `eval`: the page's own address decides, in the step that runs the code. A blank page can be the
 * extension's too, in a session that an older rechrome has opened: that shows in its origin. The code behind it can declare a
 * `self` or `location` of its own that counts here already. Such a one has no origin or protocol, so both have to be there
 * and be a website's. No quotes, so it can be taken out of the echo.
 */
export const EVAL_GUARD = "/^(https?|about|blob|data|chrome-error):$/.test(location.protocol) && /^(null$|https?:)/.test(self.origin) ? 0 : (() => { throw Error(`This is not a website.`) })(), ";

export function guardEval(args: readonly string[]): string[] {
  const at = operandIndex(args);
  return args[0] !== "eval" || at < 0 ? [...args] : args.map((a, i) => i === at ? EVAL_GUARD + a : a);
}
