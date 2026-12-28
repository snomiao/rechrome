import { expect, test } from "bun:test";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renewFor } from "./ui/src/forms.ts";
import { LinksPanel, Shares, computerHint } from "./ui/src/views/Shares.tsx";
import { COMPUTER_COMMANDS, COMPUTER_OWN_COMMANDS, COMPUTER_REFUSED, COMPUTER_REFUSED_OPTIONS, EVAL_GUARD, computerWire, currentAddress, errorOf, guardEval, isOwnFile } from "./computer-share.ts";
import { authorizeProfileCommand } from "./listeners.ts";
import { KNOWN_COMMANDS } from "./audit.ts";
import { COMPUTER_CODE_EXPOSURE, COMPUTER_EXPOSURE, shareExposure, shareStatus } from "./manage-api.ts";
import { computerRemoved, createShare, findShare, inviteProblem, inviteState, redeemInvite, rotateInvite, validateShares, type ShareConfig } from "./shares.ts";

const wire = (...args: string[]) => computerWire(args, { runCode: false });
const withCode = (...args: string[]) => computerWire(args, { runCode: true });
const listener = { name: "l", host: "127.0.0.1", port: 1, key: "k".repeat(24), profiles: ["qa"] };
const body = (args: string[], profile = "qa") => ({ identity: { key: "/w", profile }, args });

test("every command of the CLI is in one of the lists, with every option", async () => {
  const help = Bun.file(join(import.meta.dir, "vendor/playwright-cli/node_modules/playwright-core/lib/tools/cli-client/help.json"));
  if (!await help.exists()) return; // not unpacked: `bun install` does it
  const { commands } = await help.json() as { commands: Record<string, { flags: Record<string, string> }> };
  const lists = [Object.keys(COMPUTER_COMMANDS), [...COMPUTER_OWN_COMMANDS], Object.keys(COMPUTER_REFUSED)];
  const all = lists.flat();
  expect(all.length).toBe(new Set(all).size); // in one of them, not in two
  expect(Object.keys(commands).filter(c => !all.includes(c))).toEqual([]);
  for (const [name, options] of Object.entries(COMPUTER_COMMANDS)) {
    const mine = [...options, ...COMPUTER_REFUSED_OPTIONS[name] ?? []].filter(o => o !== "keep-tabs"); // rech's own
    expect([name, ...mine.sort()]).toEqual([name, ...Object.keys(commands[name]!.flags).sort()]);
  }
  // rech's own: the audit trail knows them all.
  const own = [...KNOWN_COMMANDS].filter(c => !Object.hasOwn(commands, c) && !all.includes(c));
  expect(own.sort()).toEqual(["help", "insert-text", "keyboard-type", "session", "status", "tabs", "version"]);
});

test("a command that nobody has listed is refused", () => {
  for (const args of [["brand-new"], [], ["constructor"], ["__proto__"], ["--help"], ["-x", "eval"], ["Eval", "1"]]) expect(() => wire(...args)).toThrow();
  for (const command of Object.keys(COMPUTER_REFUSED)) {
    expect(() => wire(command)).toThrow(/isn't possible on another computer/);
    if (command !== "run-code") expect(() => withCode(command)).toThrow(/isn't possible on another computer/);
  }
  expect(withCode("run-code", "async page => 1")).toEqual(["run-code", "async page => 1"]);
});

test("what works in a tab goes through with its options", () => {
  for (const [args, sent] of [
    [["eval", "() => 1", "e5", "--wait", "none"], ["eval", "() => 1", "e5", "--wait=none"]],
    [["--raw", "eval", "1"], ["eval", "1", "--raw"]],
    [["--json", "--raw", "tab-list"], ["tab-list", "--raw", "--json"]],
    [["pdf", "--filename=page.pdf"], ["pdf", "--filename=page.pdf"]],
    [["drag", "e1", "e2"], ["drag", "e1", "e2"]],
    [["mousewheel", "--", "-100", "0"], ["mousewheel", "--", "-100", "0"]],
    [["type", "--submit", "hi"], ["type", "--submit", "hi"]],
    [["cookie-set", "a", "b", "--httpOnly", "--domain=a.test"], ["cookie-set", "a", "b", "--httpOnly", "--domain=a.test"]],
    [["route", "**/api", "--header=A: 1", "--header=B: 2"], ["route", "*http{s,}://**/api", "--header=A: 1", "--header=B: 2"]],
    [["unroute", "**/api"], ["unroute", "*http{s,}://**/api"]], [["unroute"], ["unroute"]], [["route", "https://a.test/*"], ["route", "https://a.test/*"]],
    [["read-storage", "local", "k", "--allow-domain=a.test"], ["read-storage", "local", "k", "--allow-domain=a.test"]],
    [["record", "start", "--fps=5"], ["record", "start", "--fps=5"]],
    [["open"], ["open"]], [["open", "about:blank"], ["open", "about:blank"]], [["open", "--headed", "https://a.test"], ["open", "https://a.test", "--headed"]],
    [["close", "--keep-tabs"], ["close", "--keep-tabs"]],
  ] as const) expect(wire(...args)).toEqual([...sent]);
});

test("options that reach this computer's files or another browser are refused", () => {
  for (const args of [["open", "--config=x.json"], ["open", "--profile=/p"], ["open", "--browser=firefox"], ["open", "--persistent"], ["open", "--cdp=http://127.0.0.1:1"], ["open", "--extension"],
    ["drop", "e1", "--path=/etc/hosts"], ["click", "e1", "--config=x"], ["snapshot", "--filename=a.yml", "--filename=/b.yml"], ["screenshot", "--output-dir=/tmp"]])
    for (const run of [wire, withCode]) expect(() => run(...args)).toThrow();
});

test("route matches websites only: in the extension's page a made-up script would run as the extension", () => {
  for (const pattern of ["*", "*/**", "chrome-extension://**", "{http,chrome-extension}://**", "http*://**", "", "/x", "c**"]) for (const run of [wire, withCode])
    expect(() => run("route", pattern)).toThrow("A pattern begins with");
});

test("a file name stays in the device's folder", () => {
  for (const name of ["page.png", "a/b/page-1.yml", "über uns.pdf"]) { expect(isOwnFile(name)).toBe(true); expect(wire("screenshot", `--filename=${name}`)).toContain(`--filename=${name}`); }
  for (const name of ["", "/etc/x.png", "../x.png", "a/../../x.png", "..", ".", "a//b", "~/x", "~x", "C:/x.png", "C:x.png", "a\\..\\b", "\\\\host\\x", ".playwright/cli.config.json", "a/.hidden", "a\0b", "a\nb", "a/", "a..", "x.png "]) {
    expect(isOwnFile(name)).toBe(false);
    for (const command of ["snapshot", "screenshot", "pdf", "eval", "response-body", "record"]) expect(() => wire(command, "x", `--filename=${name}`)).toThrow();
    expect(() => withCode("run-code", `--filename=${name}`)).toThrow();
  }
});

test("only web addresses open, with and without --run-code", () => {
  for (const address of ["chrome-extension://abc/status.html", "chrome://settings", "file:///etc/passwd", "view-source:https://a.test", "javascript:alert(1)", "data:text/html,x", " chrome://version", "https:/a", "about:blank#x", "about:config", "", "a.test"])
    for (const command of ["open", "goto", "tab-new"]) for (const run of [wire, withCode]) {
      expect(() => run(command, address)).toThrow("Only addresses with http://, https:// and about:blank");
      expect(() => run(command, "--", address)).toThrow();
      expect(() => run(command, "https://a.test", address)).not.toThrow("isn't possible"); // the CLI refuses a second word itself
    }
  expect(() => wire("goto", "", "chrome://settings")).toThrow();
  // Shares for other people have the rule too.
  for (const address of ["chrome-extension://abc/status.html", "chrome://settings", "file:///etc/passwd", "view-source:https://a.test"])
    for (const command of ["open", "goto", "tab-new"]) expect(() => authorizeProfileCommand(listener, body([command, address]))).toThrow("HTTP(S)");
});

test("a computer share is held to its profiles; other shares allow what they did", () => {
  const rights = { runCode: false };
  expect(authorizeProfileCommand(listener, body(["-s=a", "eval", "1"]), rights)).toEqual({ profile: "qa", args: ["-s=a", "eval", "1"] });
  expect(() => authorizeProfileCommand(listener, body(["eval", "1"], "other"), rights)).toThrow("Profile is not allowed");
  expect(() => authorizeProfileCommand(listener, { ...body(["eval", "1"]), env: { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "other" } }, rights)).toThrow("Profile override");
  expect(() => authorizeProfileCommand(listener, { ...body(["click", "e1"]), upload: {} }, rights)).toThrow("Unexpected upload");
  expect(() => authorizeProfileCommand(listener, body(["upload", "/etc/hosts"]), rights)).toThrow();
  expect(() => authorizeProfileCommand(listener, body(["upload"]), rights)).toThrow("Upload requires");
  // Not the listener's advice: a folder opened there would serve everybody but this computer.
  const host = { ...body(["upload"]), upload: { name: "a.png", contentType: "image/png", hostPath: "/pics/a.png" } };
  expect(() => authorizeProfileCommand(listener, host, rights)).toThrow("Without --host");
  expect(authorizeProfileCommand(listener, host).args).toEqual(["upload"]); // for a guest, the listener's folders decide

  // The list of a share for somebody else, as it was.
  const GUEST = ["open", "goto", "tab-new", "tab-list", "tab-select", "tab-close", "focus", "snapshot", "screenshot", "click", "dblclick", "fill", "type", "paste", "press", "hover", "select", "check", "uncheck", "go-back", "go-forward", "reload", "resize", "close", "fill-secret", "console", "dialog-accept", "dialog-dismiss", "record"];
  const words: Record<string, string[]> = { fill: ["e1", "x"], type: ["x"], paste: ["x"] };
  const allowed = [...KNOWN_COMMANDS].filter(c => { try { authorizeProfileCommand(listener, body([c, ...words[c] ?? []])); return true; } catch { return false; } });
  expect(allowed.sort()).toEqual(GUEST.sort());
  for (const args of [["type", "--submit", "x"], ["snapshot", "--filename=a.yml"], ["open", "--headed"], ["tab-list", "--json"]])
    expect(() => authorizeProfileCommand(listener, body(args))).toThrow("CLI option overrides");
  expect(() => authorizeProfileCommand(listener, body(["--raw", "tab-list"]))).toThrow("Command is unavailable");
});

test("the page decides itself whether an eval runs there", () => {
  const run = (protocol: string, code: string) => {
    const [, sent] = guardEval(["eval", code]);
    return new Function("location", "expr", "const value = eval(`(${expr})`); return typeof value === 'function' ? value() : value;")({ protocol }, sent);
  };
  for (const protocol of ["http:", "https:", "about:"]) { expect(run(protocol, "() => 7")).toBe(7); expect(run(protocol, "3, 4")).toBe(4); }
  for (const protocol of ["chrome-extension:", "chrome:", "file:", "view-source:", "devtools:"])
    for (const code of ["() => 7", "7", "1), (7", "/* */ 7"]) expect(() => run(protocol, code)).toThrow("not a website");
  expect(guardEval(["eval", "--wait=none", "--", "-1"])).toEqual(["eval", "--wait=none", "--", `${EVAL_GUARD}-1`]);
  expect(guardEval(["click", "e1"])).toEqual(["click", "e1"]);
  expect(EVAL_GUARD).not.toMatch(/['"\\\n]/); // so it is the same in the echo, however that quotes it
});

test("the current address in a list of tabs, whatever a page calls itself", () => {
  const list = (...lines: string[]) => ["### Result", ...lines].join("\n");
  expect(currentAddress(list("- 0: [x](chrome://a)", "- 1: (current) [T](https://a.test/x)"))).toBe("https://a.test/x");
  expect(currentAddress(JSON.stringify({ result: "- 0: (current) [T](about:blank)" }))).toBe("about:blank");
  expect(currentAddress(list("- 0: (current) [a](https://a.test) b](chrome-extension://x/connect.html)"))).toStartWith("chrome-extension:");
  expect(currentAddress(list("- 0: (current) [T](chrome-extension://x/connect.html?a=](https://a.test))"))).toStartWith("chrome-extension:");
  for (const text of ["", list("- 0: [T](https://a.test)"), list("- 0: (current) [a](https://a)", "- 0: (current) [b](https://b)")]) expect(() => currentAddress(text)).toThrow();
});

test("of a withheld answer, only an address's own error stays", () => {
  const out = "### Error\nError: net::ERR_X\n### Page\n- Page URL: chrome-extension://x\n";
  expect(errorOf(["goto", "https://a"], out)).toBe("### Error\nError: net::ERR_X\n");
  expect(errorOf(["click", "e1"], out)).toBe("");
});

test("a computer share: one computer, its own rights, a link that isn't renewed for a second one", () => {
  const config: ShareConfig = { version: 1, shares: [] };
  const a = createShare(config, { label: "computer", profiles: ["qa"], via: ["l"], inviteTtlMs: 3_600_000, computer: true });
  const b = createShare(config, { label: "computer-2", profiles: ["work"], via: ["l"], inviteTtlMs: 3_600_000, computer: true, runCode: true });
  expect(a).toMatchObject({ computer: true, maxDevices: 1, profiles: ["qa"], expiresAt: undefined });
  expect(a.runCode).toBeUndefined();
  expect(b).toMatchObject({ runCode: true, profiles: ["work"] });
  expect(createShare({ version: 1, shares: [] }, { label: "x", profiles: ["qa"], via: ["l"], runCode: true }).runCode).toBeUndefined();
  const old = a.invite;
  rotateInvite(a);
  expect(a.invite).not.toBe(old);
  const device = redeemInvite(config, a.id, "desk");
  expect(() => rotateInvite(a)).toThrow("rech computer invite");
  expect(() => redeemInvite(config, a.id, "other")).toThrow("already used");
  expect([computerRemoved(a), shareStatus(a)]).toEqual([false, "active"]);
  a.devices = a.devices.filter(d => d !== device); // removed: its link lets nobody in again
  expect([computerRemoved(a), shareStatus(a)]).toEqual([true, "computer removed"]);
  expect([computerRemoved(b), shareStatus(b)]).toEqual([false, "invite open"]);
  expect(inviteProblem(a)).toContain("already used");
  expect(inviteState(a).state).toBe("used");
  expect(a.maxDevices).toBe(1);
  expect(() => validateShares(structuredClone(config))).not.toThrow();
  for (const bad of [{ computer: false }, { computer: undefined, runCode: true }, { runCode: "yes" }])
    expect(() => validateShares({ version: 1, shares: [{ ...a, ...bad }] })).toThrow("computer share");
  // An older rech that renews the link of a used one writes 2. The other shares must stay within reach, and the link closed.
  const older = validateShares({ version: 1, shares: [{ ...a, maxDevices: 2, reusable: true }, b] });
  expect(findShare(older, "computer")).toMatchObject({ maxDevices: 1 });
  expect(findShare(older, "computer").reusable).toBeUndefined();
  expect(() => redeemInvite(older, a.id, "other")).toThrow("already used");
  expect(shareExposure(a, null)).toEqual(COMPUTER_EXPOSURE);
  expect(shareExposure(b, null)).toEqual(COMPUTER_CODE_EXPOSURE);
});

test("the settings page: an admin key sees no button that the daemon would refuse, and reads where they are", () => {
  const share = (more: object) => ({ id: "s1", label: "computer", profiles: ["qa"], via: ["l"], createdAt: 1, expiresAt: null, maxDevices: 1, approve: false, reusable: false, redeemed: 0, revokedAt: null,
    invite: { state: "open", maxDevices: 1, used: 0 }, status: "invite open", active: true, devices: [{ id: "d1", name: "desk", approved: false, addedAt: 1, lastSeen: null }], exposure: COMPUTER_EXPOSURE, computer: true, runCode: false, ...more });
  const page = (caller: "local" | "admin", more: object = {}) => renderToStaticMarkup(createElement(Shares, {
    state: { version: "1.0.0", profiles: [], listeners: [], rtcListeners: [], shares: [share(more)], sessions: [], networks: [], levels: [], caller } as any, refresh: async () => {}, notify: () => {}, go: () => {} } as any));
  const closed = [">Show invite links<", ">New invite<", ">Renew…<", ">Approve<", ">edit<"];
  const local = page("local"), admin = page("admin"), guest = page("admin", { computer: false }), used = page("local", { invite: { state: "used", maxDevices: 1, used: 1 } });
  for (const button of closed) { expect(local).toContain(button); expect(guest).toContain(button); expect(admin).not.toContain(button); }
  for (const text of [">Revoke<", ">Remove<", "in its settings window", "Everything this Chrome profile can do"]) expect(admin).toContain(text);
  expect(local).not.toContain("in its settings window");
  expect(used).not.toContain(">New invite<"); // for another computer there is another invite
  expect(page("admin", { runCode: true, exposure: COMPUTER_CODE_EXPOSURE })).toContain("and everything on this computer");
});

test("the settings page: a computer's link comes with the command line's advice, and renewing gives it no end", () => {
  const share = { label: "computer", profiles: ["qa"], via: ["l"], computer: true, runCode: false } as any;
  const panel = (s: any) => renderToStaticMarkup(createElement(LinksPanel, { title: "x", links: [{ via: "l", link: "https://a.test/#x" }], onClose: () => {}, hint: computerHint(s) }));
  expect(panel(share)).toContain("everything in the Chrome profile qa. It works for one computer. There, run <code>rech connect</code>, then paste the link.");
  expect(panel(share)).not.toContain("opens it");
  expect(panel({ ...share, runCode: true })).toContain("any program on this computer");
  for (const other of [undefined, { ...share, computer: false }]) expect(panel(other)).toContain("opens it");
  expect([renewFor(share), renewFor({ computer: false }), renewFor({})]).toEqual(["never", "30d", "30d"]);
});
