import { describe, expect, test } from "bun:test";
import { buildDevCode, devWireArgs, formatDev, parseDevArgs, parseDevOutput, type DevReport } from "./dev.ts";

const EXT = "mmlmfjhmonkocbjadbfplnigmagldckm";
const tab = (id: number, over: Record<string, unknown> = {}) => ({ id, windowId: 1, index: id, title: `t${id}`, url: `https://e.test/${id}`, active: false, pinned: false, audible: false, discarded: false, incognito: false, groupId: -1, ...over });

describe("rech dev args", () => {
  test("parses action and --json", () => {
    expect(parseDevArgs(["dev", "tabs"])).toEqual({ action: "tabs", json: false });
    expect(parseDevArgs(["dev", "processes", "--json"])).toEqual({ action: "processes", json: true });
  });
  test("rejects a missing action, extra arguments and unknown options", () => {
    expect(() => parseDevArgs(["dev"])).toThrow("requires one of");
    expect(() => parseDevArgs(["dev", "tabs", "x"])).toThrow("unexpected");
    expect(() => parseDevArgs(["dev", "tabs", "--all"])).toThrow("unknown option");
  });
});

describe("rech dev wire", () => {
  test("is a plain run-code call that opens the extension's own page and closes it again", () => {
    const wire = devWireArgs(["-s=x"], EXT);
    expect(wire.slice(0, 3)).toEqual(["-s=x", "--raw", "run-code"]);
    expect(wire[3]).toContain(`chrome-extension://${EXT}/status.html`);
    expect(wire[3]).toContain("p.close()");
    expect(wire[3]).toContain("chrome.tabs.query");
  });
  test("refuses a malformed extension id (it is spliced into code)", () => {
    expect(() => buildDevCode('x"; evil()//')).toThrow("extension id");
  });
});

describe("rech dev output", () => {
  test("unwraps a string-in-string run-code reply", () => {
    const r: DevReport = { tabs: [tab(1)], processes: null };
    expect(parseDevOutput(JSON.stringify(JSON.stringify(r)))).toEqual(r);
    expect(parseDevOutput(JSON.stringify(r))).toEqual(r);
    expect(() => parseDevOutput('"nope"')).toThrow();
  });
  test("tabs table without process info says why", () => {
    const out = formatDev("tabs", { tabs: [tab(2, { windowId: 9, discarded: true }), tab(1)], processes: null, processesError: "no API" }, false);
    expect(out).toContain("2 tabs in 2 windows");
    expect(out).toContain("no process info: no API");
    expect(out).not.toContain("PID");
    expect(out).toContain("---z");
  });
  test("tabs table with process info shows pid, cpu and memory", () => {
    const out = formatDev("tabs", { tabs: [tab(1, { pid: 4242, cpu: 3.14, memoryMB: 250 })], processes: [] }, false);
    expect(out).toContain("PID");
    expect(out).toMatch(/4242\s+3\.1\s+250M/);
  });
  test("processes lists the heaviest first, with the tabs they serve", () => {
    const out = formatDev("processes", { tabs: [], processes: [
      { pid: 1, type: "gpu", memoryMB: 10, tabs: [], tasks: ["GPU"] },
      { pid: 2, type: "renderer", memoryMB: 900, cpu: 12, tabs: [{ id: 7, title: "Heavy tab" }], tasks: [] },
    ] }, false);
    expect(out.indexOf("Heavy tab")).toBeLessThan(out.indexOf("GPU"));
  });
  test("processes without the API points at the tab list", () => {
    expect(formatDev("processes", { tabs: [], processes: null, processesError: "x" }, false)).toContain("rech dev tabs");
  });
  test("--json is parseable", () => {
    expect(JSON.parse(formatDev("tabs", { tabs: [tab(1)], processes: null }, true))[0].id).toBe(1);
  });
});
