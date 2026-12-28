import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renewFor } from "./ui/src/forms.ts";
import { LinksPanel, Shares, computerHint } from "./ui/src/views/Shares.tsx";
import { COMPUTER_COMMANDS, COMPUTER_OWN_COMMANDS, COMPUTER_REFUSED, COMPUTER_REFUSED_OPTIONS, EVAL_GUARD, computerWire, currentAddress, errorOf, guardEval, guardPage, isOwnFile, onlyOnWebsite, takeTurn } from "./computer-share.ts";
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

  // The whole list of a share for somebody else.
  const GUEST = ["open", "goto", "tab-new", "tab-list", "tab-select", "tab-close", "focus", "snapshot", "screenshot", "click", "dblclick", "fill", "type", "paste", "press", "hover", "mousemove", "mousewheel", "select", "check", "uncheck", "go-back", "go-forward", "reload", "resize", "close", "fill-secret", "console", "dialog-accept", "dialog-dismiss", "record"];
  const words: Record<string, string[]> = { fill: ["e1", "x"], type: ["x"], paste: ["x"], mousemove: ["0", "1"], mousewheel: ["0", "1"] };
  const allowed = [...KNOWN_COMMANDS].filter(c => { try { authorizeProfileCommand(listener, body([c, ...words[c] ?? []])); return true; } catch { return false; } });
  expect(allowed.sort()).toEqual(GUEST.sort());
  for (const args of [["type", "--submit", "x"], ["snapshot", "--filename=a.yml"], ["open", "--headed"], ["tab-list", "--json"]])
    expect(() => authorizeProfileCommand(listener, body(args))).toThrow("CLI option overrides");
  expect(() => authorizeProfileCommand(listener, body(["--raw", "tab-list"]))).toThrow("Command is unavailable");
});

test("the page decides itself whether an eval runs there", () => {
  const run = (protocol: string, code: string, origin = "null") => {
    const [, sent] = guardEval(["eval", code]);
    return new Function("location", "self", "expr", "const value = eval(`(${expr})`); return typeof value === 'function' ? value() : value;")({ protocol }, { origin }, sent);
  };
  for (const protocol of ["http:", "https:", "about:", "blob:", "chrome-error:"]) { expect(run(protocol, "() => 7")).toBe(7); expect(run(protocol, "3, 4")).toBe(4); }
  for (const protocol of ["chrome-extension:", "chrome:", "file:", "view-source:", "devtools:"])
    for (const code of ["() => 7", "7", "1), (7", "/* */ 7"]) expect(() => run(protocol, code)).toThrow("not a website");
  for (const protocol of ["about:", "blob:"]) expect(() => run(protocol, "7", `chrome-extension://${"m".repeat(32)}`)).toThrow("not a website");
  // Names that the code declares itself count from its beginning.
  const extension = `chrome-extension://${"m".repeat(32)}`;
  for (const [name, protocol] of [["self", "about:"], ["location", "chrome-extension:"], ["location", "about:"]] as const)
    for (const code of [`0); function ${name}(){} (7`, `0); var ${name}; (7`, `0); { function ${name}(){} } (7`]) expect(() => run(protocol, code, extension)).toThrow();
  expect(guardEval(["eval", "--wait=none", "--", "-1"])).toEqual(["eval", "--wait=none", "--", `${EVAL_GUARD}-1`]);
  expect(guardEval(["click", "e1"])).toEqual(["click", "e1"]);
  expect(EVAL_GUARD).not.toMatch(/['"\\\n]/); // so it is the same in the echo, however that quotes it
});

test.skipIf(process.platform === "win32")("a share's command needs a website before it, after it, and in between", async () => {
  const root = mkdtempSync(join(tmpdir(), "rs-")), start = `chrome-extension://${"m".repeat(32)}/session.html?token=x`, web = "https://a.test/";
  let looks: [address: string, visits: number][] = [], asked = 0;
  const server = createServer(socket => socket.once("data", data => {
    asked++;
    const [address, visits] = looks.shift()!;
    socket.end(`${JSON.stringify({ id: JSON.parse(String(data)).id, result: { text: JSON.stringify({ result: JSON.stringify({ address, visits }) }) } })}\n`);
  }));
  const target = { socketRoot: root, session: "s", cwd: root };
  const listen = () => new Promise<void>(done => server.listen(join(root, "s.sock"), done));
  /** What comes of a command between these two looks: "ran", or why not. */
  const outcome = async (args: string[], before: typeof looks, after: typeof looks, stdout = "") => {
    looks = [...before, ...after];
    const guard = await guardPage(target, args);
    if (guard.refusal) return guard.refusal;
    expect(looks).toHaveLength(after.length);
    return await guard.problem(stdout) ?? "ran";
  };
  try {
    // Without a session there is no page. One that came up meanwhile started at the extension's.
    const early = await guardPage(target, ["snapshot"]);
    expect([early.refusal, await early.problem()]).toEqual([undefined, undefined]);
    await listen();
    looks = [[web, 0]];
    expect(await early.problem()).toContain("isn't certain which page");

    for (const address of [web, "http://a.test/", "about:blank", "about:blank#x", "blob:https://a.test/1", "chrome-error://chromewebdata/"])
      expect([address, await outcome(["snapshot"], [[address, 2]], [[address, 2]])]).toEqual([address, "ran"]);
    for (const address of [start, start.replace("session", "connect"), start.replace("session", "status"), `blob:${start}`, "chrome://version/", "file:///x", "view-source:https://a.test/", "about:srcdoc", ""])
      for (const command of ["snapshot", "eval", "read-storage", "reload", "click", "record"]) expect(await outcome([command, "x"], [[address, 0]], [])).toContain("Shares only use websites");
    expect(await outcome(["snapshot"], [[start, 0]], [])).not.toContain("token");
    expect(await outcome(["click", "e1"], [[web, 0]], [[start, 1]])).toContain("/session.html now, so its answer isn't shown");
    expect(await outcome(["click", "e1"], [[web, 0]], [[web, 1]])).toContain("another page than a website meanwhile");
    // Going elsewhere works from any page. What it shows has to be a website, also when the tab has moved on since.
    expect(await outcome(["goto", web], [], [[web, 0]])).toBe("ran");
    expect(await outcome(["go-back"], [], [[start, 0]])).toContain("isn't shown");
    expect(await outcome(["go-back"], [], [[web, 1]], `### Page\n- Page URL: ${start}\n`)).toContain("another page than a website meanwhile");
    expect(await outcome(["go-back"], [], [[web, 1]], `### Page\n- Page URL: ${web}\n`)).toBe("ran");
    asked = 0;
    for (const args of [["tab-list"], ["tab-close"], ["focus"], ["close"], ["record", "stop"], ["snapshot", "--help"]]) expect(await outcome(args, [], [])).toBe("ran");
    expect(asked).toBe(0);
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a change of tab waits for the commands before it, and later ones wait for the change", async () => {
  const order: string[] = [], turns: Record<string, Promise<() => void>> = {};
  const start = (name: string, ...args: string[]) => { (turns[name] = takeTurn("a", args)).then(() => order.push(name), () => {}); return Bun.sleep(5); };
  const end = async (name: string) => { (await turns[name]!)(); await Bun.sleep(5); };
  await start("click", "click", "e1");
  await start("picture", "screenshot");
  await start("select", "tab-select", "1");
  await start("late", "snapshot");
  await start("new", "tab-new");
  expect(order).toEqual(["click", "picture"]);
  // Another session, and what has to work or can take long meanwhile.
  (await takeTurn("b", ["tab-close"]))();
  for (const args of [["tab-list"], ["close"], ["dialog-accept"], ["eval", "1"], ["record"], ["read-headers"], ["tab-select", "--help"]]) (await takeTurn("a", args))();
  await end("click");
  await end("click");
  expect(order).toEqual(["click", "picture"]);
  await end("picture");
  expect(order).toEqual(["click", "picture", "select"]);
  // One that gives up doesn't let those behind it go first.
  await expect(takeTurn("a", ["tab-select", "0"], 5)).rejects.toThrow("nothing was done");
  await start("last", "click", "e2");
  await end("select");
  await end("late");
  expect(order.slice(3)).toEqual(["late", "new"]);
  await end("new");
  expect(order.at(-1)).toBe("last");
  await end("last");
  (await takeTurn("a", ["tab-new"], 5))();
});

test("what a recording takes is from the page that it asks", async () => {
  const web = "https://a.test/", other = `chrome-extension://${"m".repeat(32)}/session.html`;
  const take = (...addresses: string[]) => (0, eval)(`(${onlyOnWebsite("async page => page.shot")})`)({ shot: "picture", url: () => addresses.shift() }) as Promise<string>;
  expect(await take(web, web)).toBe("picture");
  await expect(take(other, web)).rejects.toThrow("only use websites");
  await expect(take(web, other)).rejects.toThrow("only use websites");
});

test.skipIf(process.platform === "win32")("a look counts when a tab went to another page than a website, and when it left it", async () => {
  const root = mkdtempSync(join(tmpdir(), "rs-")), other = `chrome-extension://${"m".repeat(32)}/session.html`;
  const page = (address: string) => {
    let heard = (_frame: unknown) => {};
    const frame = {}, self = { url: () => address, mainFrame: () => frame, on: (_: string, f: typeof heard) => { heard = f; }, context: () => context, goto: (to: string) => { address = to; heard(frame); } };
    return self;
  };
  const current = page("https://a.test/"), second = page(other), context = { pages: () => [current, second], on: () => {} };
  const server = createServer(socket => socket.once("data", async data => {
    const { id, params } = JSON.parse(String(data));
    socket.end(`${JSON.stringify({ id, result: { text: JSON.stringify({ result: await (0, eval)(`(${params.args._[1]})`)(current) }) } })}\n`);
  }));
  try {
    await new Promise<void>(done => server.listen(join(root, "s.sock"), done));
    const during = async (what: () => void) => { const guard = await guardPage({ socketRoot: root, session: "s", cwd: root }, ["click"]); what(); return guard.problem(); };
    expect(await during(() => current.goto("https://b.test/"))).toBeUndefined();
    expect(await during(() => second.goto("https://b.test/"))).toContain("another page than a website meanwhile");
    expect(await during(() => second.goto("https://c.test/"))).toBeUndefined();
    expect(await during(() => { current.goto(other); current.goto("https://a.test/"); })).toContain("another page than a website meanwhile");
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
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
  expect(panel(share)).toContain("everything in the Chrome profile qa. It works for one computer. There, open Computers in the settings window, or run <code>rech computer add -</code>, and paste the link.");
  expect(panel(share)).not.toContain("opens it");
  expect(panel({ ...share, runCode: true })).toContain("any program on this computer");
  for (const other of [undefined, { ...share, computer: false }]) expect(panel(other)).toContain("opens it");
  expect([renewFor(share), renewFor({ computer: false }), renewFor({})]).toEqual(["never", "30d", "30d"]);
});
