import { expect, test } from "bun:test";
import { parseEditor, editorWire, pasteHelp, sessionArgs } from "./editor-input.ts";
import { authorizeProfileRequest } from "./listeners.ts";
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
