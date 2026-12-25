import { expect, test } from "bun:test";
import { commandFirst, commandWordFirst, operandIndex, parseEditor, editorWire, pasteHelp, sessionArgs, takeForeground } from "./editor-input.ts";
import { authorizeProfileCommand, authorizeProfileRequest } from "./listeners.ts";
import { auditArgs } from "./audit.ts";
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
    [["--browser=chrome","tabs"],["tabs","--browser=chrome"]],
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
  ]) expect(commandFirst(args!)).toEqual(expected!);
  // For what is shown and logged, every command word counts: typed text is masked by its command.
  expect(commandWordFirst(["--raw","type","do not log"])).toEqual(["type","--raw","do not log"]);
  expect(auditArgs(commandWordFirst(["--raw","type","do not log"])).args.join(" ")).not.toContain("do not log");
  expect(operandIndex(["open","--raw"])).toBe(-1);
  expect(operandIndex(["open","--raw","https://a.test"])).toBe(2);
  expect(operandIndex(["open","--browser","chrome"])).toBe(-1);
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
