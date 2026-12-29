// Normalize text operands before any forwarding layer can reinterpret them as options.
// All offsets in -- separated input belong to the editor, including session-shaped strings.
import yargs from "yargs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UploadResult } from "./scoped-upload.ts";

export function sessionArgs(argv: readonly string[]) {
  const options: string[] = [], args: string[] = [];
  let literal = false;
  for (const arg of argv) {
    if (arg === "--") literal = true;
    if (!literal && /^-s=[a-zA-Z0-9_-]{1,64}$/.test(arg)) options.push(arg);
    else args.push(arg);
  }
  return {options, args};
}

// Options, read as the CLI's own parser reads them (minimist.ts in the fork's cli-client). These take no
// value: `booleanOptions` in its help.json and program.ts, and rech's own `close --keep-tabs`, `--fg` and `--bg`.
// editor-input.test.ts compares the list with the CLI's.
export const BOOLEAN_OPTIONS: ReadonlySet<string> = new Set(["headed", "mobile", "persistent", "no-tab-group", "close-tabs", "submit", "boxes", "all", "clear", "full-page", "hires", "omit-background", "httpOnly",
  "secure", "static", "global", "with-deps", "dry-run", "list", "force", "only-shell", "no-shell", "cursor", "annotate", "kill", "hide", "help", "json", "raw", "version", "keep-tabs",
  "fg", "foreground", "bg", "background"]);

/** `-100` and `-.5` are words: the CLI's short options are letters. */
const isOption = (word: string) => /^(?:-[A-Za-z]|--.)/.test(word);

/** Whether the CLI takes `next` for the value of `option`. */
function takesNext(option: string, next: string | undefined): boolean {
  if (!isOption(option) || option.includes("=") || /^--no-./.test(option)) return false;
  if (next === undefined || next === "--" || /^--?[^-]/.test(next)) return false;
  return option === "-g" || option.startsWith("--") && BOOLEAN_OPTIONS.has(option.slice(2)) ? next === "true" || next === "false" : true;
}

/** The first word at or after `from` that is neither an option nor an option's value. -1 without one. */
function wordIndex(argv: readonly string[], from: number): number {
  for (let i = from; i < argv.length; i++) {
    if (argv[i] === "--") return i + 1 < argv.length ? i + 1 : -1;
    if (!isOption(argv[i]!)) return i;
    if (takesNext(argv[i]!, argv[i + 1])) i++;
  }
  return -1;
}

/** For the log: the arguments with the command word first and the options before it right behind it. */
export function commandWordFirst(argv: readonly string[]): string[] {
  const at = wordIndex(argv, 0);
  return at > 0 ? [argv[at]!, ...argv.slice(0, at), ...argv.slice(at + 1)] : [...argv];
}

/** `--help` and `--version` only print something, whatever command is with them. */
export function onlyPrints(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  return (end < 0 ? argv : argv.slice(0, end)).some(a => ["--help", "-h", "--version", "-v"].includes(a));
}

/** `-s a`, `--session a` and `--session=a` name a session of the CLI's, not one of rech's (`-s=a`). */
export function namesCliSession(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  return (end < 0 ? argv : argv.slice(0, end)).some(a => a === "-s" || a === "--session" || a.startsWith("--session="));
}

/**
 * A session name rech can't read: `-s a`, `-s=v1.2`, `-s=` (an empty shell variable), `--session=a`. The line
 * would act on the default session and its tabs, so it is refused. `argv`: without the `-s=` options that rech reads.
 */
export function unreadableSession(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  return !onlyPrints(argv) && (end < 0 ? argv : argv.slice(0, end)).some(a => /^(?:-s|--session)(?:=|$)/.test(a));
}

// The commands rech itself acts on by their first word, with the options they have; true: with a value.
const GLOBAL_OPTIONS = { raw: false, json: false };
const TAB_OPTIONS = { ...GLOBAL_OPTIONS, fg: false, foreground: false, bg: false, background: false };
const MOVES: Record<string, Record<string, boolean>> = {
  open: { ...TAB_OPTIONS, headed: false, mobile: false, persistent: false, browser: true, device: true, "idle-timeout": true, config: true, profile: true, wait: true, timeout: true },
  goto: { ...TAB_OPTIONS, wait: true, timeout: true },
  "tab-new": TAB_OPTIONS, "tab-select": TAB_OPTIONS, tabs: GLOBAL_OPTIONS, focus: GLOBAL_OPTIONS,
  close: { ...GLOBAL_OPTIONS, "keep-tabs": false },
};

/**
 * `--raw close` -> `close --raw`, for the commands in MOVES: opening goes to the live session, closing
 * closes the session's tabs first. With an option in front, both went to the CLI as they were, and the
 * tab stayed open while `close` said ok (#184). The word moves only when the command has every option
 * in front of it. Anything else (`--help close`, `-s a close`, `--submit type close`) stays as written,
 * and the CLI answers it: guessing wrong here closes tabs. Every other command is passed on as written:
 * some (`upload`, `drop`) mean different things to rech and the CLI. A session option in front
 * (`-s=a open`) stays there, as clients have always sent it: the daemon takes it out before it looks
 * for the command.
 */
export function commandFirst(argv: readonly string[]): string[] {
  let lead = 0;
  while (argv[lead]?.startsWith("-s=")) lead++;
  const at = wordIndex(argv, lead), command = argv[at] ?? "";
  if (at <= lead || !Object.hasOwn(MOVES, command) || onlyPrints(argv) || namesCliSession(argv)) return [...argv];
  for (let i = lead; i < at; i++) {
    if (argv[i]!.startsWith("-s=")) continue;
    const [, no, name, value] = /^--(no-)?([^=]+)(=[\s\S]*)?$/.exec(argv[i]!) ?? [];
    if (!name || !Object.hasOwn(MOVES[command]!, name)) return [...argv];
    const wantsValue = MOVES[command]![name]!, next = takesNext(argv[i]!, argv[i + 1]);
    if (wantsValue ? !!no || (!value && !next) : !!value || next) return [...argv];
    if (next) i++;
  }
  return [...argv.slice(0, lead), command, ...argv.slice(lead, at), ...argv.slice(at + 1)];
}

/**
 * Whether the CLI takes this line for a `close` it carries out: nothing but `--raw`, `--json` and rech's
 * `--keep-tabs` with it. The tabs close before the CLI sees the line, so for anything else (`--help`, a
 * session of the CLI's own, an option or a word `close` does not have) they must stay.
 */
export function isPlainClose(argv: readonly string[]): boolean {
  if (argv[0] !== "close") return false;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--") return i === argv.length - 1;
    if (argv[i] === "--keep-tabs" || /^--no-(raw|json)$/.test(argv[i]!)) continue;
    if (argv[i] !== "--raw" && argv[i] !== "--json") return false;
    if (argv[i + 1] === "true" || argv[i + 1] === "false") i++;
  }
  return true;
}

/** The same for `detach`, which leaves the session's tabs to the user. */
export function isPlainDetach(argv: readonly string[]): boolean {
  const [command, ...rest] = commandWordFirst(argv);
  return command === "detach" && !rest.includes("--keep-tabs") && isPlainClose(["close", ...rest]);
}

/** `open` without the options that only starting a browser has: `goto` refuses them. */
export function withoutOpenOptions(argv: readonly string[]): { args: string[]; dropped: string[] } {
  const args: string[] = [], dropped: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") { args.push(...argv.slice(i)); break; }
    const name = /^--(?:no-)?(browser|config|device|profile|headed|idle-timeout|mobile|persistent)(?:=|$)/.exec(argv[i]!)?.[1];
    if (name) dropped.push(`--${name}`);
    else args.push(argv[i]!);
    if (takesNext(argv[i]!, argv[i + 1])) { i++; if (!name) args.push(argv[i]!); }
  }
  return { args, dropped };
}

// The commands whose point is the file they write.
const FILE_COMMANDS = new Set(["screenshot", "snapshot", "pdf", "record", "read-headers", "state-save", "tracing-stop", "video-stop"]);
/** Whether a command failed when its file didn't arrive. After any other (`click`, `open`) the action is done, whatever became of the snapshot. */
export const wantsFile = (argv: readonly string[]): boolean => FILE_COMMANDS.has(commandWordFirst(sessionArgs(argv).args)[0]!) || argv.some(a => a === "--filename" || a.startsWith("--filename="));

const FRONT_FLAGS: Record<string, boolean> = { "--fg": true, "--foreground": true, "--bg": false, "--background": false };

/**
 * Takes `--fg` and `--bg` out of a command that can put a tab in front of the user. They are rech's own,
 * the CLI knows neither. `foreground` stays undefined when the caller didn't say; the last one counts.
 */
export function takeForeground(argv: readonly string[]): { args: string[]; foreground?: boolean } {
  const command = commandWordFirst(sessionArgs(argv).args)[0];
  if (!["open", "goto", "tab-new", "tab-select"].includes(command!)) return { args: [...argv] };
  const literal = argv.includes("--") ? argv.indexOf("--") : argv.length;
  const isFlag = (a: string, i: number) => i < literal && Object.hasOwn(FRONT_FLAGS, a);
  const last = argv.filter(isFlag).at(-1);
  return { args: argv.filter((a, i) => !isFlag(a, i)), ...(last ? { foreground: FRONT_FLAGS[last] } : {}) };
}

/** The index of a command's first operand (the address of `open`), skipping options and their values. */
export function operandIndex(argv: readonly string[]): number {
  return wordIndex(argv, 1);
}

export function pasteHelp(argv: readonly string[]): string | undefined {
  const [command, ...rest] = sessionArgs(argv).args;
  if (command !== "paste") return;
  for (const arg of rest) {
    if (arg === "--") return;
    if (arg === "--help" || arg === "-h") return [
      "Usage: rech paste [--markdown] [--] <text>",
      "       rech paste [--markdown] < input.txt",
      "",
      "Paste into the focused editor. --markdown also supplies text/markdown.",
      "Use -- to paste literal option text, for example: rech paste -- --help",
    ].join("\n");
  }
}

// Only declared options acquire option semantics. Everything following -- stays positional.
function commandParser(rest: readonly string[]) {
  // A dash followed by whitespace (a Markdown bullet) is a literal token, even without --.
  // Prefix only those literals while yargs parses options; preserve every original byte.
  const marker = "\u0001";
  const end = rest.indexOf("--");
  const argv = rest.map((a,i) => (end < 0 || i < end) && (/^-\s/.test(a) || a === "-" || a.startsWith(marker)) ? marker + a : a);
  return yargs(argv).exitProcess(false).showHelpOnFail(false).help(false).version(false).strictOptions()
    .parserConfiguration({"short-option-groups":false,"parse-numbers":false,"parse-positional-numbers":false,
      "camel-case-expansion":false,"boolean-negation":false,"populate--":true})
    .fail(() => { throw Error("Unknown editor option. Use -- before option-shaped text."); });
}

function operands(p: ReturnType<ReturnType<typeof commandParser>["parseSync"]>) {
  return [...p._.map(v => String(v).replace(/^\u0001/, "")), ...((p["--"] ?? []) as string[])];
}

const scopedOptions: Record<string, {booleans?: string[]; strings?: string[]}> = {
  screenshot:{booleans:["full-page"]}, console:{booleans:["clear"]},
  "fill-secret":{booleans:["submit","totp"],strings:["allow-domain"]},
  "read-secret":{strings:["allow-domain"]}, "read-cookie":{strings:["allow-domain"]},
  "read-storage":{strings:["allow-domain","goto"]}, "read-headers":{strings:["allow-domain","seconds","goto"]},
  network:{booleans:["json"]}, close:{booleans:["keep-tabs"]}, eval:{strings:["wait"]}, record:{strings:["seconds","max-seconds","fps","quality","filename","format"]},
};
const internal = new Set(["record","upload","fill-secret","read-secret","read-cookie","read-storage","read-headers","network"]);

/** `own`: the options of a caller with a list of its own (computer-share.ts), which may also submit. */
export function scopedWire(args: readonly string[], own?: {booleans?: string[]; strings?: string[]}): string[] {
  const editor = parseEditor(args);
  if (editor) {
    if (editor.submit && !own) throw Error("CLI option overrides are unavailable on profile-scoped listeners");
    return editorWire(editor);
  }
  const [command,...tail] = args;
  const parser = commandParser(tail);
  const spec = own ?? (Object.hasOwn(scopedOptions,command!) ? scopedOptions[command!]! : {});
  for (const key of spec.booleans ?? []) parser.option(key,{type:"boolean"});
  for (const key of spec.strings ?? []) parser.option(key,{type:"string",requiresArg:true});
  const parsed = parser.parseSync();
  const values = operands(parsed);
  const options: string[] = [];
  for (const key of spec.booleans ?? []) if (parsed[key] === true) options.push("--" + key);
  for (const key of spec.strings ?? []) {
    const item = parsed[key];
    if (item !== undefined) for (const v of Array.isArray(item) ? item : [item]) options.push("--" + key + "=" + v);
  }
  const needsBoundary = values.some(v => v.startsWith("-"));
  // Daemon-owned commands have their own wire schemas. A positional may never turn into a
  // second option when those handlers subsequently read the canonical arguments.
  if (needsBoundary && internal.has(command!)) throw Error("Invalid positional for this command");
  return needsBoundary ? [command!, ...options, "--", ...values] : [command!, ...values, ...options];
}

const POINTER = new Set(["mousewheel", "mousemove"]);
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
/**
 * `mousewheel <dx> <dy>` and `mousemove <x> <y>` as the CLI takes them: before Playwright 1.67, it read a number below 0 as an option unless a `--`
 * stands in front. Undefined for any other command, and unless there are exactly two numbers. `output`: `--raw` and `--json`
 * may be there too, also in front of the command; links to only some profiles don't take them.
 */
export function pointerWire(argv: readonly string[], output = false): string[] | undefined {
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
  const isFlag = (a: string, i: number) => output && i < end && (a === "--raw" || a === "--json");
  const flags = argv.filter(isFlag), [command, ...rest] = argv.filter((a, i) => !isFlag(a, i));
  if (!POINTER.has(command!)) return;
  const values = rest[0] === "--" ? rest.slice(1) : rest;
  if (values.length !== 2 || !values.every(v => NUMBER.test(v) && Math.abs(Number(v)) <= 1e6)) return;
  return [command!, ...flags, ...(values.some(v => v.startsWith("-")) ? ["--"] : []), ...values];
}
export const needsNumbers = (command: string) => POINTER.has(command);

export type EditorArgs = { command: "type" | "fill" | "paste"; values: string[]; submit: boolean; markdown: boolean };
export function parseEditor(args: readonly string[]): EditorArgs | undefined {
  const [command,...rest] = args;
  if (command !== "type" && command !== "fill" && command !== "paste") return;
  const parser = commandParser(rest);
  if (command === "paste") parser.option("markdown",{type:"boolean"});
  else parser.option("submit",{type:"boolean"});
  const p = parser.parseSync();
  const values = operands(p);
  const count = command === "fill" ? 2 : 1;
  if (values.length !== count) throw Error(`Usage: rech ${command} ${command === "fill" ? "<ref> " : ""}[--] <text>`);
  return { command, values, submit:p.submit === true, markdown:p.markdown === true };
}

export function editorWire(e: EditorArgs) {
  return [e.command, ...(e.submit ? ["--submit"] : []), ...(e.markdown ? ["--markdown"] : []),
    ...(e.values.some(v => v.startsWith("-")) ? ["--"] : []), ...e.values];
}

/** Dispatch textual paste in the focused frame. Chrome supplies the editing fallback, so the
 * session never reads, writes or requests permission for the operating system clipboard. */
export function pasteScript(text: string, markdown: boolean): string {
  return `async page => {
    let frame = page.mainFrame();
    for (const candidate of page.frames()) {
      if (await candidate.evaluate(() => document.hasFocus() && !!document.activeElement &&
        !['IFRAME','FRAME'].includes(document.activeElement.tagName)).catch(() => false)) { frame = candidate; break; }
    }
    const handled = await frame.evaluate(({text,markdown}) => {
      const el = document.activeElement;
      if (!el) throw Error('Focus the editor before pasting.');
      const dt = new DataTransfer();
      dt.setData('text/plain',text);
      if (markdown) dt.setData('text/markdown',text);
      if (!el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true,composed:true}))) return true;
      if (!(el.isContentEditable || el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement))
        throw Error('Focus an editable field before pasting.');
      return false;
    }, ${JSON.stringify({text,markdown})});
    if (!handled) await page.keyboard.insertText(${JSON.stringify(text)});
  }`;
}

export async function pasteIntoPage(e: EditorArgs, run: (args:string[])=>Promise<UploadResult>): Promise<UploadResult> {
  const dir = await mkdtemp(join(tmpdir(),"rech-paste-"));
  try {
    const path = join(dir,"paste.js");
    await writeFile(path,pasteScript(e.values[0]!, e.markdown),{flag:"wx",mode:0o600});
    const result = await run(["run-code","--filename",path]);
    if (result.status || /^### Error\b/m.test(result.stdout))
      return {status:1, stdout:"",stderr:"Paste failed. Focus the target editor and retry.\n"};
    return {status:0, stdout:"Pasted into the focused editor.\n",stderr:""};
  } finally { await rm(dir,{recursive:true,force:true}); }
}
