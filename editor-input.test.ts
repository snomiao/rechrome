import { expect, test } from "bun:test";
import { BOOLEAN_OPTIONS, commandFirst, commandWordFirst, isPlainClose, namesCliSession, onlyPrints, operandIndex, parseEditor, editorWire, pasteHelp, sessionArgs, takeForeground, unreadableSession, wantsFile, withoutOpenOptions, isPlainDetach } from "./editor-input.ts";
import { authorizeProfileCommand, authorizeProfileRequest } from "./listeners.ts";
import { auditArgs, KNOWN_COMMANDS } from "./audit.ts";
const listener = {name:"fixture",host:"127.0.0.1",port:18201,key:"fixture",profiles:["qa"]};
const body = (args:string[]) => ({args,identity:{key:"fixture",profile:"qa"}});
test("paste help accepts both flags and leaves text after -- alone", () => {
  for (const args of [["paste","--help"], ["-s=qa","paste","--markdown","-h"]]) {
    expect(pasteHelp(args)).toContain("rech paste [--markdown]");
  }
  expect(pasteHelp(["paste","--","--help"])).toBeUndefined();
  expect(parseEditor(["paste","--","--help"])?.values).toEqual(["--help"]);
  expect(pasteHelp(["pw","paste","--help"])).toBeUndefined();
});
test("a command rech acts on is found behind its options", () => {
  for (const [args, expected] of [
    [["--raw","close"],["close","--raw"]],
    [["--json","--raw","close","--keep-tabs"],["close","--json","--raw","--keep-tabs"]],
    [["--raw","open","https://a.test"],["open","--raw","https://a.test"]],
    [["--browser","chrome","open","https://a.test"],["open","--browser","chrome","https://a.test"]],
    [["--browser=chrome","open"],["open","--browser=chrome"]], [["--raw","tabs"],["tabs","--raw"]],
    // A session option in front stays there.
    [["-s=a","--raw","close"],["-s=a","close","--raw"]],
    [["-s=a","open","https://a.test"],["-s=a","open","https://a.test"]],
    [["--raw","-s=a","close"],["close","--raw","-s=a"]], [["-s=a"],["-s=a"]],
    // Nothing to move, or not a command of these.
    [["close"],["close"]], [["open","--raw"],["open","--raw"]], [["--raw"],["--raw"]], [[],[]],
    [["--raw","type","close"],["--raw","type","close"]],
    [["--raw","upload","open"],["--raw","upload","open"]],
    [["--config","close"],["--config","close"]],                     // the option's value, not the command
    [["--","close"],["--","close"]],
    [["--no-headed","open","https://a.test"],["open","--no-headed","https://a.test"]],
    [["--wait","load","goto","https://a.test"],["goto","--wait","load","https://a.test"]],
  ]) expect(commandFirst(args!)).toEqual(expected!);
  // Not certain, or not what the command takes: as written, so the CLI answers and no tab closes.
  for (const args of [
    ["-s","a","close"], ["--session","a","close"], ["--session=a","close"], ["--raw","-s","a","close"],
    ["--help","close"], ["-h","close"], ["--version","close"], ["-v","close"], ["--raw","--help","close"], ["-s=a","--help","close"], ["--raw","close","--help"],
    ["--submit","type","close"], ["--submit","type","open"], ["--submit","type","list"], ["--full-page","screenshot","close"],
    ["--all","close"], ["--headless","open","https://a.test"], ["--unknown","x","close"], ["--browser","chrome","close"], ["--raw=1","close"], ["--raw","true","close"],
    ["--all","list"], ["--json","list"], ["-x","close"], ["--raw","--","close"],
  ]) expect(commandFirst(args)).toEqual(args);
  // For what is shown and logged, every command word counts: typed text is masked by its command.
  expect(commandWordFirst(["--raw","type","do not log"])).toEqual(["type","--raw","do not log"]);
  expect(auditArgs(commandWordFirst(["--raw","type","do not log"])).args.join(" ")).not.toContain("do not log");
  expect(operandIndex(["open","--raw"])).toBe(-1);
  expect(operandIndex(["open","--raw","https://a.test"])).toBe(2);
  expect(operandIndex(["open","--browser","chrome"])).toBe(-1);
  expect(operandIndex(["open","--","https://a.test"])).toBe(2);
  expect(operandIndex(["open","--no-headed","https://a.test"])).toBe(2);
  expect(operandIndex(["open","--"])).toBe(-1);
  expect(["--help","-h","--version","-v"].map(o => onlyPrints(["close",o]))).toEqual([true,true,true,true]);
  for (const line of [["-s","a","open","u"],["open","-s","a","u"],["open","--session=a"],["-s=v1.2","open","u"],["close","-s=v1.2"],["--session","a","close"],["open","u","-s="],["-s","a","goto","u"]]) expect([line, unreadableSession(line)]).toEqual([line, true]);
  for (const line of [["open","u"],["close"],["open","--","-s=v1.2"],["-s","a","--help","close"],["screenshot","--sessions"]]) expect([line, unreadableSession(line)]).toEqual([line, false]);
  expect([["detach"],["--raw","detach"],["detach","--json"],["detach","--help"],["detach","x"],["detach","--keep-tabs"],["type","detach"]].map(isPlainDetach)).toEqual([true,true,true,false,false,false,false]);
  expect([onlyPrints(["type","--","--help"]), namesCliSession(["type","--","-s"]), namesCliSession(["close","-s","a"]), namesCliSession(["-s=a","close"])]).toEqual([false,false,true,false]);
  expect(withoutOpenOptions(["open","--headed","--browser","chrome","--raw","--profile=x","--wait","load","https://a.test"]))
    .toEqual({ args: ["open","--raw","--wait","load","https://a.test"], dropped: ["--headed","--browser","--profile"] });
  expect(withoutOpenOptions(["open","--","--headed"]).args).toEqual(["open","--","--headed"]);
});
test("a command fails without its file only when the file is what it is for", () => {
  for (const line of ["screenshot", "-s=a --raw snapshot", "--raw -s=a pdf", "record stop", "read-headers --allow-domain=a.test --seconds=5", "state-save", "eval 1 --filename=x", "-- pdf"])
    expect([line, wantsFile(line.split(" "))]).toEqual([line, true]);
  for (const line of ["click snapshot", "--wait snapshot eval", "open x.com", "read-cookie --name=a", ""])
    expect([line, wantsFile(line.split(" "))]).toEqual([line, false]);
});

test("tabs close only for a line the CLI carries out as close", () => {
  for (const args of [[], ["--raw"], ["--json","--keep-tabs"], ["--no-raw"], ["--no-json"], ["--raw","true"], ["--json","false","--raw"], ["--"]]) expect(isPlainClose(["close",...args])).toBe(true);
  for (const args of [["--help"], ["-h"], ["--version"], ["-v"], ["-s","a"], ["--session","a"], ["--session=a"], ["--all"], ["--submit","type"], ["--raw=1"], ["a"], ["--","a"], ["--keep-tabs","true"], ["--no-keep-tabs"]])
    expect(isPlainClose(["close",...args])).toBe(false);
  expect(isPlainClose(["type","close"])).toBe(false);
});
test("no typed text or secret in an address is shown for a command word", () => {
  const shown = (...args: string[]) => auditArgs(commandWordFirst(args));
  for (const args of [["--submit","type","my words"], ["--","type","my words"], ["--raw","--","type","my words"], ["--unknown","type","my words"], ["--unknown","fill","e3","my words"], ["--unknown","my words"]]) {
    expect(shown(...args).args.join(" ")).not.toContain("my words");
    expect(shown(...args).typedValues).toContain("my words");
  }
  for (const option of ["--no-headed","--headless"])
    expect(shown(option,"open","https://bob:PW@a.test/cb?code=SECRET#id=SECRET").args.sort()).toEqual([option,"https://…@a.test/cb?code=…#…","open"]);
  expect(shown("--token=SECRET").args).toEqual(["--token=[typed: 6 chars]"]);
  expect(shown("--raw","tab-list").args).toEqual(["tab-list","--raw"]);
});
test("a number below 0 is a word, not an option", () => {
  expect(operandIndex(["mousewheel","-100","0"])).toBe(1);
  expect(operandIndex(["mousewheel","--raw","-.5"])).toBe(2);
  expect(commandFirst(["-1","close"])).toEqual(["-1","close"]);
  expect(commandWordFirst(["-g","snapshot"])).toEqual(["snapshot","-g"]);
  expect(commandFirst(["--mobile","open","https://a.test"])).toEqual(["open","--mobile","https://a.test"]);
  expect(withoutOpenOptions(["open","--device","iPhone 15","--mobile","--idle-timeout=5","https://a.test"])).toEqual({ args: ["open","https://a.test"], dropped: ["--device","--mobile","--idle-timeout"] });
});
test("the lists match the CLI's own", async () => {
  const help = Bun.file(new URL("vendor/playwright-cli/node_modules/playwright-core/lib/tools/cli-client/help.json", import.meta.url));
  if (!await help.exists()) return; // not unpacked: `bun install` does it
  const { commands, booleanOptions } = await help.json();
  expect([...BOOLEAN_OPTIONS].sort()).toEqual([...new Set([...booleanOptions, "all", "help", "json", "raw", "version", "keep-tabs", "fg", "foreground", "bg", "background"])].sort());
  expect(Object.keys(commands).filter(c => !KNOWN_COMMANDS.has(c))).toEqual([]);
});
test("--fg and --bg are taken out of the commands that can put a tab in front", () => {
  for (const [args, rest, foreground] of [
    [["open","--fg","https://a.test"],["open","https://a.test"],true],
    [["-s=a","--bg","open","https://a.test"],["-s=a","open","https://a.test"],false],
    [["tab-new","https://a.test","--foreground"],["tab-new","https://a.test"],true],
    [["tab-select","--background","1"],["tab-select","1"],false],
    [["goto","--fg","--bg","https://a.test"],["goto","https://a.test"],false],                 // the last one counts
    [["open","https://a.test"],["open","https://a.test"],undefined],
    [["open","--","--fg"],["open","--","--fg"],undefined],
    [["click","--fg"],["click","--fg"],undefined], [["type","--bg"],["type","--bg"],undefined], [[],[],undefined],
  ] as [string[], string[], boolean | undefined][]) expect(takeForeground(args)).toEqual({ args: rest, ...(foreground === undefined ? {} : { foreground }) });
  // They have no value: the address after them is still the address.
  expect(operandIndex(["open","--bg","https://a.test"])).toBe(2);
  expect(commandFirst(["--fg","tab-select","1"])).toEqual(["tab-select","--fg","1"]);
  expect(commandFirst(["--raw","focus","1"])).toEqual(["focus","--raw","1"]);
  expect(commandFirst(["--fg","close"])).toEqual(["--fg","close"]);
  expect(authorizeProfileRequest(listener, body(["focus","1"]))).toBe("qa");
});
test("what a shared listener approved is not changed afterwards", () => {
  for (const args of [["open","https://a.test"],["close","--keep-tabs"],["tab-list"],["type","--","--raw"]])
    expect(commandFirst(authorizeProfileCommand(listener, body(args)).args)).toEqual(args);
  for (const args of [["--raw","open","file:///x"],["open","--raw","file:///x"],["--raw","close"],["--browser","x","open","https://a.test"]])
    for (const sent of [args, commandFirst(args)]) expect(() => authorizeProfileCommand(listener, body(sent))).toThrow();
});
test("editor positionals, options and end of options survive the scoped boundary", () => {
  for (const [original, expected] of [
    [["type","- Markdown"],["type","--","- Markdown"]],
    [["fill","e3","--","-s=literal"],["fill","--","e3","-s=literal"]],
    [["paste","--markdown","42"],["paste","--markdown","42"]],
    [["type","--","--help"],["type","--","--help"]],
    [["type","--",""],["type",""]],
  ]) {
    expect(editorWire(parseEditor(original!)!)).toEqual(expected!);
    expect(authorizeProfileRequest(listener,body(["-s=qa", ...expected!]))).toBe("qa");
  }
  expect(sessionArgs(["-s=qa","type","--","-s=literal"]).options).toEqual(["-s=qa"]);
  for (const args of [["type","--config=other"],["paste","--unknown"],["type","--submit","text"],["type","a","b"]])
    expect(()=>authorizeProfileRequest(listener,body(args))).toThrow();
  expect(auditArgs(["paste","--markdown","do not log"]).args).toEqual(["paste"]);
  expect(auditArgs(["type","--","--filename=do-not-log"]).args.join(" ")).not.toContain("do-not-log");
});
