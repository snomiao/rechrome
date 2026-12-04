import { expect, test } from "bun:test";
import { parseRefs } from "./ui/src/refs.ts";

test("the web UI lists snapshot elements with their refs, roles, names and depth", () => {
  const snapshot = [
    "- banner [ref=e1]:",
    '  - link "Example Domain" [ref=e2] [cursor=pointer]:',
    "    - /url: https://example.com/",
    "- main [ref=e3]:",
    '  - heading "Say \\"hi\\"" [level=1] [ref=e4]',
    '  - textbox "Search" [ref=e5]',
    "  - generic [ref=e6]: plain text",
    "  - paragraph: no ref here",
  ].join("\n");
  expect(parseRefs(snapshot)).toEqual([
    { depth: 0, role: "banner", name: "", ref: "e1" },
    { depth: 1, role: "link", name: "Example Domain", ref: "e2" },
    { depth: 0, role: "main", name: "", ref: "e3" },
    { depth: 1, role: "heading", name: 'Say "hi"', ref: "e4" },
    { depth: 1, role: "textbox", name: "Search", ref: "e5" },
    { depth: 1, role: "generic", name: "", ref: "e6" },
  ]);
});
