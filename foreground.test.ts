// Which commands put their tab in front of the user when they say neither --fg nor --bg.
import { expect, test } from "bun:test";
import { comesToFront } from "./rechrome.ts";
import { extensionSessionParam, parseFocusArgs } from "./session-tabs.ts";

test("only a person at the terminal of Chrome's own computer gets a tab in front by default", () => {
  const person = { local: true, interactive: true, env: {} };
  for (const args of [["open", "https://a.test"], ["-s=a", "open"], ["--raw", "tab-new"], ["tab-select", "1"]]) expect(comesToFront(args, person)).toBe(true);
  // These never came to the front.
  for (const args of [["goto", "https://a.test"], ["click", "e1"], ["close"], ["focus"], []]) expect(comesToFront(args, person)).toBe(false);
  const open = ["open", "https://a.test"];
  expect(comesToFront(open, { ...person, interactive: false })).toBe(false);
  expect(comesToFront(open, { ...person, local: false })).toBe(false);
  // Some agents give their commands a terminal.
  for (const env of [{ CLAUDECODE: "1" }, { CODEX_SANDBOX: "seatbelt" }, { GEMINI_CLI: "1" }, { AGENT: "goose" }]) expect(comesToFront(open, { ...person, env })).toBe(false);
  expect(comesToFront(open, { ...person, env: { CLAUDECODE: "0", AGENT: "" } })).toBe(true);
  // The user's own word counts most.
  expect(comesToFront(open, { ...person, env: { RECH_BACKGROUND: "1" } })).toBe(false);
  expect(comesToFront(open, { local: false, interactive: false, env: { RECH_BACKGROUND: "0", CLAUDECODE: "1" } })).toBe(true);
  expect(comesToFront(["goto", "https://a.test"], { ...person, env: { RECH_BACKGROUND: "0" } })).toBe(false);
});

test("the extension hears about the background with and without a list of tabs", () => {
  const session = { socketRoot: "/s", session: "abcd1234", policy: "auto" as const, graceMs: 1000 };
  expect(JSON.parse(extensionSessionParam({ ...session, background: true })!)).toEqual({ session: expect.stringMatching(/^[0-9a-f]{20}$/), graceMs: 1000, policy: "auto", background: true });
  expect(extensionSessionParam(session)).not.toContain("background");
  expect(extensionSessionParam({ ...session, policy: "off", background: true })).toBe('{"background":true}');
  expect(extensionSessionParam({ ...session, graceMs: 0 })).toBeUndefined();
});

test("focus takes the number of a tab, or nothing", () => {
  expect(parseFocusArgs(["focus"])).toBeUndefined();
  expect(parseFocusArgs(["focus", "12"])).toBe(12);
  for (const args of [["focus", "-1"], ["focus", "x"], ["focus", "1", "2"], ["focus", ""]]) expect(() => parseFocusArgs(args)).toThrow("number of a tab");
});
