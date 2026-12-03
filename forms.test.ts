import { runInNewContext } from "node:vm";
import { describe, expect, test } from "bun:test";
import {
  parseFormsArgs, formatFormsReport, TrialActivity, formsWireArgs, parseFormsWire, parseAriaRefs, attachAriaRefs, buildFormsCode, extractRunResult,
  parseTrialArgs, trialWireArgs, parseTrialWire, applyTrialCommand, trialDecision, classifySubmitControl, buildSubmitProbeCode,
  buildTrialBlockerInstallCode, buildTrialBlockerUninstallCode, TRIAL_ACTION_COMMANDS,
  buildOfflineEnableCode, buildOfflineDisableCode, restoreTrial, NAVIGATION_COMMANDS, offlineContextAllowed,
  type FormField, type FormsReport,
} from "./forms.ts";
import { authorizeProfileRequest } from "./listeners.ts";

const field = (over: Partial<FormField> = {}): FormField => ({
  tag: "input", type: "text", name: null, id: null, label: null, placeholder: null, required: false,
  disabled: false, autocomplete: null, valueLength: 0, selector: "#x", role: "textbox", accessibleName: "", ref: null, ...over,
});

describe("forms arg/wire parsing", () => {
  test("parseFormsArgs accepts no args and strips --help, rejects extras", () => {
    expect(parseFormsArgs(["forms"])).toEqual({});
    expect(parseFormsArgs(["forms", "--help"])).toEqual({});
    expect(() => parseFormsArgs(["forms", "oops"])).toThrow("takes no arguments");
    expect(parseFormsArgs(["forms", "-s=iso_crawl"])).toEqual({}); // --isolate appends a session flag
  });
  test("wire round-trips to exactly [forms]", () => {
    expect(formsWireArgs()).toEqual(["forms"]);
    expect(() => parseFormsWire(["forms"])).not.toThrow();
    expect(() => parseFormsWire(["forms", "x"])).toThrow();
    expect(() => parseFormsWire(["other"])).toThrow();
  });
});

describe("parseAriaRefs", () => {
  test("extracts role, accessible name and ref from AI-snapshot lines", () => {
    const yaml = [
      "- generic:",
      '  - textbox "Email" [ref=e5]',
      '  - textbox "Password" [active] [ref=e7]: hunter2',
      '  - button "Sign in" [ref=e9]',
      '  - checkbox "Remember me" [ref=e11]',
      "  - text: not a control",
    ].join("\n");
    expect(parseAriaRefs(yaml)).toEqual([
      { role: "textbox", name: "Email", ref: "e5" },
      { role: "textbox", name: "Password", ref: "e7" },
      { role: "button", name: "Sign in", ref: "e9" },
      { role: "checkbox", name: "Remember me", ref: "e11" },
    ]);
  });
  test("handles frame-prefixed refs and escaped quotes, tolerates empty input", () => {
    expect(parseAriaRefs('- textbox "a \\"b\\"" [ref=f1e3]')).toEqual([{ role: "textbox", name: 'a "b"', ref: "f1e3" }]);
    expect(parseAriaRefs("")).toEqual([]);
    expect(parseAriaRefs(null)).toEqual([]);
  });
});

describe("attachAriaRefs", () => {
  test("matches each field to a ref by role + name, consuming each once, keeping the selector", () => {
    const report: FormsReport = {
      forms: [{
        index: 0, id: null, name: null, action: null, method: "post",
        fields: [field({ role: "textbox", accessibleName: "Email", selector: "#email" }), field({ role: "textbox", accessibleName: "Password", selector: "#pw" })],
        submits: [{ tag: "button", type: "submit", label: "Sign in", submits: true, selector: "#go", ref: null }],
      }],
      standalone: [],
    };
    attachAriaRefs(report, parseAriaRefs(['- textbox "Email" [ref=e5]', '- textbox "Password" [ref=e7]', '- button "Sign in" [ref=e9]'].join("\n")));
    expect(report.forms[0].fields.map(f => f.ref)).toEqual(["e5", "e7"]);
    expect(report.forms[0].fields.map(f => f.selector)).toEqual(["#email", "#pw"]); // selector untouched
    expect(report.forms[0].submits[0].ref).toBe("e9");
  });
  test("two same-role same-name fields consume two distinct refs in order", () => {
    const report: FormsReport = { forms: [{ index: 0, id: null, name: null, action: null, method: "get", fields: [field({ role: "textbox", accessibleName: "Item" }), field({ role: "textbox", accessibleName: "Item" })], submits: [] }], standalone: [] };
    attachAriaRefs(report, parseAriaRefs(['- textbox "Item" [ref=e1]', '- textbox "Item" [ref=e2]'].join("\n")));
    expect(report.forms[0].fields.map(f => f.ref)).toEqual(["e1", "e2"]);
  });
  test("an unmatched field keeps ref=null", () => {
    const report: FormsReport = { forms: [], standalone: [field({ role: "textbox", accessibleName: "Nowhere" })] };
    attachAriaRefs(report, parseAriaRefs('- button "Other" [ref=e1]'));
    expect(report.standalone[0].ref).toBeNull();
  });
});

describe("buildFormsCode", () => {
  const code = buildFormsCode();
  test("is syntactically valid JavaScript", () => {
    expect(() => new Function("return (" + code + ")")).not.toThrow();
  });
  test("takes an AI-mode aria snapshot and reads document.forms", () => {
    expect(code).toContain('ariaSnapshot({ mode: "ai" })');
    expect(code).toContain("document.forms");
    expect(code).toContain("page.evaluate(");
  });
  test("reports only the value LENGTH, never the value", () => {
    expect(code).toContain("valueLength");
    expect(code).not.toContain("value: el.value");
    expect(code).not.toMatch(/\bvalue:\s*el\.value\b/);
  });
});

test("form metadata is scrubbed before serializing string values", () => {
  const synthetic = 'example-"private"\nmetadata';
  const report: FormsReport = { forms: [], standalone: [field({ label: synthetic })] };
  expect(JSON.parse(formatFormsReport(report, text => text.replaceAll(synthetic, "***"))).standalone[0].label).toBe("***");
});

test("form projection omits select values, submit values and private URL components", async () => {
  const control = (tagName: string, type: string, value: string) => ({
    tagName, value, closest: () => null, getAttribute: (name: string) => name === "type" ? type : null,
  });
  const select = { ...control("SELECT", "", "synthetic-id"), options: [
    { value: "synthetic-id", label: "Display label", selected: true },
    { value: "synthetic-implicit", label: "synthetic-implicit", selected: false },
  ] };
  const form = {
    elements: [select, control("INPUT", "submit", "synthetic-submit")],
    hasAttribute: (name: string) => name === "action",
    action: "https://fixture.invalid/submit?field=synthetic-parameter",
    getAttribute: () => null,
  };
  const document = { forms: [form], querySelectorAll: () => [] };
  const page = { evaluate: (fn: Function) => runInNewContext(`(${fn})()`, { document, window: {}, URL }) };
  const read = new Function("return (" + buildFormsCode() + ")")();
  const output = await read(page);
  expect(output).not.toContain("synthetic-");
  const report = JSON.parse(output).forms[0];
  expect(report.action).toBe("https://fixture.invalid");
  expect(report.fields[0].valueLength).toBe(select.value.length);
  expect(report.fields[0].options).toEqual([
    { index: 0, label: "Display label", selected: true },
    { index: 1, label: null, selected: false },
  ]);
});

test("forms returns the matched report without shipping the raw accessibility snapshot", async () => {
  const read = new Function("return (" + buildFormsCode() + ")")();
  const page = {
    ariaSnapshot: async () => '- textbox "Field" [ref=e2]: synthetic-contents',
    evaluate: async () => ({ forms: [], standalone: [field({ role: "textbox", accessibleName: "Field" })] }),
  };
  const output = await read(page);
  expect(JSON.parse(output).standalone[0].ref).toBe("e2");
  expect(output).not.toContain("synthetic-contents");
});

test("a trial transition cannot interleave with another command in its session", () => {
  const activity = new TrialActivity();
  const first = activity.enter("one", false)!;
  const second = activity.enter("one", false)!;
  expect(activity.enter("one", true)).toBeUndefined();
  first();
  expect(activity.enter("one", true)).toBeUndefined();
  second();
  const transition = activity.enter("one", true)!;
  expect(activity.enter("one", false)).toBeUndefined();
  activity.enter("other", true)!();
  transition();
  activity.enter("one", false)!();
});

describe("extractRunResult", () => {
  test("unwraps the daemon's JSON envelope and a stringified result", () => {
    const inner = JSON.stringify({ forms: [], standalone: [] });
    expect(extractRunResult(JSON.stringify({ result: inner }))).toEqual({ forms: [], standalone: [] });
    expect(extractRunResult(`### Result\n${inner}\n### Ran`)).toEqual({ forms: [], standalone: [] });
    expect(extractRunResult("garbage")).toBeUndefined();
  });
});

describe("trial arg/wire parsing", () => {
  test("parseTrialArgs reads the action, defaults to status, rejects junk", () => {
    expect(parseTrialArgs(["trial", "on"])).toEqual({ action: "on", offline: false });
    expect(parseTrialArgs(["trial", "OFF"])).toEqual({ action: "off", offline: false });
    expect(parseTrialArgs(["trial"])).toEqual({ action: "status", offline: false });
    expect(() => parseTrialArgs(["trial", "maybe"])).toThrow("unknown action");
    expect(() => parseTrialArgs(["trial", "on", "off"])).toThrow("one of");
    expect(parseTrialArgs(["trial", "on", "-s=iso_crawl"])).toEqual({ action: "on", offline: false }); // --isolate appends a session flag
    expect(parseTrialArgs(["trial", "-s=iso_crawl"])).toEqual({ action: "status", offline: false });
  });
  test("--offline / --block-network imply `on` and only apply to `on`", () => {
    expect(parseTrialArgs(["trial", "on", "--offline"])).toEqual({ action: "on", offline: true });
    expect(parseTrialArgs(["trial", "--block-network"])).toEqual({ action: "on", offline: true });
    expect(parseTrialArgs(["trial", "on", "--offline", "-s=iso_x"])).toEqual({ action: "on", offline: true });
    expect(() => parseTrialArgs(["trial", "off", "--offline"])).toThrow("only applies to");
  });
  test("wire round-trips, carrying --offline", () => {
    expect(trialWireArgs({ action: "on" })).toEqual(["trial", "on"]);
    expect(trialWireArgs({ action: "on", offline: true })).toEqual(["trial", "on", "--offline"]);
    expect(parseTrialWire(["trial", "off"])).toEqual({ action: "off", offline: false });
    expect(parseTrialWire(["trial", "on", "--offline"])).toEqual({ action: "on", offline: true });
    expect(() => parseTrialWire(["trial", "bogus"])).toThrow();
    expect(() => parseTrialWire(["trial"])).toThrow();
    expect(() => parseTrialWire(["trial", "off", "--offline"])).toThrow();
  });
});

describe("applyTrialCommand", () => {
  test("on adds, off removes, status reports; offline flag tracked", () => {
    const m = new Map<string, { offline: boolean }>();
    expect(applyTrialCommand(m, "s1", "on").message).toContain("ON");
    expect(m.get("s1")).toEqual({ offline: false });
    expect(applyTrialCommand(m, "s1", "status").message).toContain("ON");
    expect(applyTrialCommand(m, "s2", "status").message).toContain("OFF");
    const on = applyTrialCommand(m, "s3", "on", true);
    expect(on.offline).toBe(true);
    expect(m.get("s3")).toEqual({ offline: true });
    expect(on.message).toMatch(/network isolation/i);
    expect(applyTrialCommand(m, "s1", "off").message).toContain("OFF");
    expect(m.has("s1")).toBe(false);
  });
});

describe("trial offline (network isolation) code", () => {
  test("enable code is valid JS, sets the context offline and confirms with a probe fetch", () => {
    const code = buildOfflineEnableCode("fixture");
    expect(() => new Function("return (" + code + ")")).not.toThrow();
    expect(code).toContain("setOffline(true)");
    expect(code).toContain('page.route("**/*"');
    expect(code).toContain("route.abort()");
    expect(code).toContain("confirmed");
    expect(code).toContain("fetch(");
  });
  test("trial off restores only protections owned by this session and reports cleanup errors", async () => {
    const calls: string[] = [];
    const blocker = async () => { calls.push("form"); };
    const network = async () => { calls.push("network"); };
    await restoreTrial(undefined, blocker, network);
    expect(calls).toEqual([]);
    await restoreTrial({ offline: false }, blocker, network);
    expect(calls.splice(0)).toEqual(["form"]);
    await restoreTrial({ offline: true }, blocker, network);
    expect(calls.splice(0)).toEqual(["form", "network"]);
    await expect(restoreTrial({ offline: true }, blocker, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  });
  test("disable code is valid JS and restores the network", () => {
    const code = buildOfflineDisableCode("fixture");
    expect(() => new Function("return (" + code + ")")).not.toThrow();
    expect(code).toContain("setOffline(false)");
  });
  test("repeat arming preserves unrelated routes, and only the owner can restore the context", async () => {
    const routes = new Set([() => {}]);
    const foreign = [...routes][0];
    const changes: boolean[] = [];
    const context = { pages: () => [page], setOffline: async (on: boolean) => { changes.push(on); } };
    const page = {
      context: () => context, evaluate: async () => true,
      route: async (_: string, fn: () => void) => { routes.add(fn); },
      unroute: async (_: string, fn: () => void) => { routes.delete(fn); },
    };
    const run = (code: string) => new Function("return (" + code + ")")()(page);
    await run(buildOfflineEnableCode("first"));
    await run(buildOfflineEnableCode("first"));
    expect(routes.size).toBe(2);
    expect(await run(buildOfflineDisableCode("second"))).toBe(false);
    expect(changes).not.toContain(false);
    expect(await run(buildOfflineDisableCode("first"))).toBe(true);
    expect([...routes]).toEqual([foreign]);
    expect(changes.at(-1)).toBe(false);
  });
  test("navigation commands are the ones refused while isolated", () => {
    for (const c of ["open", "goto", "reload", "go-back", "go-forward", "tab-new"]) expect(NAVIGATION_COMMANDS.has(c)).toBe(true);
    for (const c of ["fill", "select", "type", "click", "forms", "trial"]) expect(NAVIGATION_COMMANDS.has(c)).toBe(false);
  });
  test("offline arms only in a managed/dedicated browser (loadExtension set), never the shared real Chrome", () => {
    // managed/provisioned profile: daemon launches its own Chromium with --load-extension
    expect(offlineContextAllowed({ PLAYWRIGHT_MCP_LOAD_EXTENSION: "/home/u/.rechrome/extension", PLAYWRIGHT_MCP_USER_DATA_DIR: "/home/u/.rechrome/profiles/crawl" })).toBe(true);
    // real Chrome via extension: user-data-dir IS set (real Chrome dir) but no loadExtension → refuse
    expect(offlineContextAllowed({ PLAYWRIGHT_MCP_USER_DATA_DIR: "/Users/x/Library/Application Support/Google/Chrome", PLAYWRIGHT_MCP_EXTENSION_TOKEN: "t", PLAYWRIGHT_MCP_EXTENSION_ID: "i" })).toBe(false);
    expect(offlineContextAllowed({})).toBe(false);
    expect(offlineContextAllowed({ PLAYWRIGHT_MCP_LOAD_EXTENSION: "   " })).toBe(false);
  });
});

describe("trialDecision", () => {
  test("off: everything is allowed", () => {
    expect(trialDecision(false, ["click", "e5"])).toEqual({ kind: "allow" });
    expect(trialDecision(false, ["press", "Enter"])).toEqual({ kind: "allow" });
  });
  test("refuses the Enter key but allows other keys", () => {
    expect(trialDecision(true, ["press", "Enter"]).kind).toBe("refuse");
    expect(trialDecision(true, ["press", "return"]).kind).toBe("refuse");
    expect(trialDecision(true, ["keydown", "NumpadEnter"]).kind).toBe("refuse");
    expect(trialDecision(true, ["press", "ArrowLeft"]).kind).toBe("allow");
    expect(trialDecision(true, ["press", "a"]).kind).toBe("allow");
  });
  test("refuses the --submit flag of type and fill-secret", () => {
    expect(trialDecision(true, ["type", "hello", "--submit"]).kind).toBe("refuse");
    expect(trialDecision(true, ["fill-secret", "e5", "--submit"]).kind).toBe("refuse");
    expect(trialDecision(true, ["type", "hello"]).kind).toBe("allow");
    expect(trialDecision(true, ["fill-secret", "e5"]).kind).toBe("allow");
  });
  test("click/dblclick ask for a probe of the target", () => {
    expect(trialDecision(true, ["click", "e5"])).toEqual({ kind: "probe", target: "e5" });
    expect(trialDecision(true, ["dblclick", "#go"])).toEqual({ kind: "probe", target: "#go" });
    expect(trialDecision(true, ["click"]).kind).toBe("refuse"); // no target to inspect
  });
  test("fill and navigation are allowed (the point of a trial)", () => {
    expect(trialDecision(true, ["fill", "#email", "a@b.com"]).kind).toBe("allow");
    expect(trialDecision(true, ["open", "https://x.test"]).kind).toBe("allow");
  });
});

describe("classifySubmitControl", () => {
  test("submit-type inputs and in-form default buttons submit", () => {
    expect(classifySubmitControl({ tag: "input", type: "submit" })).toBe(true);
    expect(classifySubmitControl({ tag: "input", type: "image" })).toBe(true);
    expect(classifySubmitControl({ tag: "button", type: null, inForm: true })).toBe(true);
    expect(classifySubmitControl({ tag: "button", type: "submit", inForm: true })).toBe(true);
  });
  test("non-submit controls do not", () => {
    expect(classifySubmitControl({ tag: "button", type: "button", inForm: true })).toBe(false);
    expect(classifySubmitControl({ tag: "button", type: null, inForm: false })).toBe(false);
    expect(classifySubmitControl({ tag: "input", type: "text" })).toBe(false);
    expect(classifySubmitControl({ tag: "a" })).toBe(false);
    expect(classifySubmitControl(null)).toBe(false);
  });
});

describe("buildSubmitProbeCode", () => {
  test("is valid JS and resolves aria-ref vs. a selector", () => {
    const byRef = buildSubmitProbeCode("e5");
    expect(() => new Function("return (" + byRef + ")")).not.toThrow();
    expect(byRef).toContain('"aria-ref=e5"');
    expect(buildSubmitProbeCode("#go")).toContain('page.locator("#go")');
    expect(buildSubmitProbeCode("f1e2")).toContain('"aria-ref=f1e2"');
  });
});

describe("trial submit-blocker code", () => {
  test("install code is valid JS, runs on every frame, overrides submit APIs behind a live flag", () => {
    const code = buildTrialBlockerInstallCode();
    expect(() => new Function("return (" + code + ")")).not.toThrow();
    expect(code).toContain("page.frames()");
    expect(code).toContain("__rechTrialSubmitGuard");
    expect(code).toContain("HTMLFormElement.prototype");
    expect(code).toContain('addEventListener("submit"');
    expect(code).toContain("requestSubmit");
    expect(code).toContain("preventDefault");
  });
  test("arming requires acknowledgement from every current frame", async () => {
    const install = new Function("return (" + buildTrialBlockerInstallCode() + ")")();
    const page = (...answers: boolean[]) => ({ frames: () => answers.map(value => ({ evaluate: async () => value })) });
    expect(await install(page(true, true))).toBe(true);
    expect(await install(page(true, false))).toBe(false);
    expect(await install(page())).toBe(false);
    await expect(install({ frames: () => [{ evaluate: async () => { throw new Error("detached"); } }] })).rejects.toThrow("detached");
  });
  test("uninstall code is valid JS and flips the guard flag off on every frame", () => {
    const code = buildTrialBlockerUninstallCode();
    expect(() => new Function("return (" + code + ")")).not.toThrow();
    expect(code).toContain("page.frames()");
    expect(code).toContain("__rechTrialSubmitGuard = false");
  });
  test("the action commands that arm the blocker include the click/key/fill family", () => {
    for (const c of ["click", "dblclick", "press", "type", "fill", "fill-secret", "select", "check", "uncheck", "hover"]) expect(TRIAL_ACTION_COMMANDS.has(c)).toBe(true);
    for (const c of ["forms", "trial", "open", "screenshot", "snapshot"]) expect(TRIAL_ACTION_COMMANDS.has(c)).toBe(false);
  });
});

describe("profile-scoped listener allows forms and trial", () => {
  const listener = { name: "s", host: "127.0.0.1", port: 1, key: "k".repeat(24), profiles: ["p"], prefix: "/" } as any;
  const body = (args: string[]) => ({ identity: { key: "/w", profile: "p" }, args });
  test("forms and trial on/off/status are scoped commands", () => {
    expect(authorizeProfileRequest(listener, body(["forms"]))).toBe("p");
    expect(authorizeProfileRequest(listener, body(["trial", "on"]))).toBe("p");
    expect(authorizeProfileRequest(listener, body(["trial", "off"]))).toBe("p");
    expect(authorizeProfileRequest(listener, body(["trial", "status"]))).toBe("p");
  });
  test("forms rejects option overrides, like the other scoped commands", () => {
    expect(() => authorizeProfileRequest(listener, body(["forms", "--filename=/etc/passwd"]))).toThrow("option overrides");
  });
});
