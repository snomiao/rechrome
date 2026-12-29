import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import * as P from "./share-page.ts";
import { newToken } from "./secret.ts";
import { formatToken } from "./token.ts";
import { authorizeProfileRequest } from "./listeners.ts";
import { createShare, redeemInvite, type ShareConfig } from "./shares.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

// ---- the link -------------------------------------------------------------------------------------

test("links: invites of every kind, device keys, damaged and missing ones", () => {
  const invite = newToken("invite"), reusable = newToken("reusable"), old = formatToken(crypto.getRandomValues(new Uint8Array(16))), device = newToken("device");
  expect(P.parseLink(`#${invite}`)).toEqual({ kind: "invite", token: invite, reusable: false, labeled: true });
  expect(P.parseLink(`#${reusable}`)).toEqual({ kind: "invite", token: reusable, reusable: true, labeled: true });
  expect(P.parseLink(`#${old}&via=webrtc`)).toEqual({ kind: "invite", token: old, reusable: false, labeled: false });
  expect(P.parseLink(`#${device}`)).toEqual({ kind: "device", token: device });
  expect(P.parseLink(`#${invite.slice(0, -1)}`).kind).toBe("damaged");
  const typo = invite.slice(0, -1) + (invite.endsWith("2") ? "3" : "2");
  expect(P.parseLink(`#${typo}`)).toEqual({ kind: "damaged", reason: "checksum" });
  expect(P.parseLink(`#${newToken("admin")}`).kind).toBe("damaged");      // never a browser session
  expect(P.parseLink("")).toEqual({ kind: "none" });
  expect(P.parseLink("#key=abc").kind).toBe("damaged");
  expect(P.linkFromText(`  https://rechrome.pages.dev/share/#${invite} `)).toBe(`#${invite}`);
  expect(P.linkFromText(invite)).toBe(`#${invite}`);
  expect(P.linkFromText("hello")).toBeNull();
});

// ---- this browser ---------------------------------------------------------------------------------

test("device names say it's the web page, which browser, which system; the host keeps them as they are", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  expect(P.deviceName(mac)).toBe("web: Chrome on macOS");
  expect(P.deviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0")).toBe("web: Edge on Windows");
  expect(P.deviceName("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe("web: Firefox on Linux");
  expect(P.deviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")).toBe("web: Safari on iOS");
  expect(P.deviceName(mac, { brands: [{ brand: "Not A(Brand" }, { brand: "Chromium" }, { brand: "Google Chrome" }], platform: "Linux" })).toBe("web: Chrome on Linux");
  expect(P.deviceName("x".repeat(300)).length).toBeLessThanOrEqual(40);
  expect(P.cleanName("web: <b>Agent</b>   (bot) ")).toBe("web: bAgentb bot");
  // What the host stores is what the page showed.
  const config: ShareConfig = { version: 1, shares: [] };
  const share = createShare(config, { label: "s", profiles: ["p"], via: ["webrtc"] });
  for (const name of ["web: Chrome on macOS", P.deviceName(mac), "web: test agent"])
    expect(redeemInvite({ version: 1, shares: [{ ...share, devices: [] }] }, share.id, name).name).toBe(name);
});

// ---- saved credentials --------------------------------------------------------------------------------

function memoryStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}
const saved = (over: Partial<P.Saved> = {}): P.Saved => ({ token: newToken("device"), signal: "https://rechrome.pages.dev/", share: "agent", device: { id: "d1", name: "web: Chrome" }, profiles: ["qa"], savedAt: 1, ...over });

test("a device credential lives in one store at a time; forget and expiry remove it", () => {
  const session = memoryStore(), local = memoryStore();
  const a = saved(), b = saved({ device: { id: "d2", name: "web: other" } });
  expect(P.keep(a, session, [session, local])).toBe(true);
  P.keep(b, session, [session, local]);
  expect(P.loadSaved(session).map(s => s.device.id)).toEqual(["d2", "d1"]);
  // Remember: moved, not copied.
  P.keep(a, local, [session, local]);
  expect(P.loadSaved(local).map(s => s.device.id)).toEqual(["d1"]);
  expect(P.loadSaved(session).map(s => s.device.id)).toEqual(["d2"]);
  // Saving it again replaces it.
  P.keep({ ...a, host: "box" }, local, [session, local]);
  expect(P.loadSaved(local)).toHaveLength(1);
  expect(P.loadSaved(local)[0]!.host).toBe("box");
  P.forget("d1", [session, local]);
  expect(local.m.size).toBe(0);
  P.keep(saved({ device: { id: "old", name: "x" }, expiresAt: 1000 }), session, [session]);
  P.pruneExpired([session, local], 2000);
  expect(P.loadSaved(session).map(s => s.device.id)).toEqual(["d2"]);
});

test("saved entries that aren't a device credential are ignored; blocked storage is survivable", () => {
  const store = memoryStore();
  store.setItem(P.STORE_KEY, JSON.stringify([saved({ token: newToken("invite") }), saved({ token: "rech1_nope" }), { junk: 1 }, saved()]));
  expect(P.loadSaved(store)).toHaveLength(1);
  store.setItem(P.STORE_KEY, "{not json");
  expect(P.loadSaved(store)).toEqual([]);
  const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
  expect(P.loadSaved(throwing)).toEqual([]);
  expect(P.keep(saved(), throwing, [throwing])).toBe(false);
  expect(P.keep(saved(), null, [null])).toBe(false);
});

// ---- what the link gives ------------------------------------------------------------------------------

test("the opening line names the profile, the computer and the share, in plain words", () => {
  const one = P.explainLink({ share: "agent", host: "studio", profileInfo: [{ key: "you@example.com", name: "Work", registered: true }] });
  expect(one).toStartWith('This link controls the Chrome profile Work (you@example.com) on the computer "studio", shared as "agent".');
  expect(one).toContain("signed in");
  const two = P.explainLink({ share: "qa", profileInfo: [{ key: "a", name: "", registered: true }, { key: "b", name: "B", registered: true }] });
  expect(two).toContain("profiles a, B (b) on its owner's computer");
  expect(P.explainLink({ share: "old", profiles: ["p1"] })).toContain("profile p1");
  expect(P.profileLabel({ profileInfo: [{ key: "a", name: "A", registered: true }, { key: "b", name: "", registered: true }] }, "b")).toBe("b");
});

test("fromNow reads like a person would say it", () => {
  expect(P.fromNow(59 * 60_000, 0)).toBe("in 59 min");
  expect(P.fromNow(5 * 3_600_000, 0)).toBe("in 5 h");
  expect(P.fromNow(30 * 86_400_000, 0)).toBe("in 30 days");
  expect(P.fromNow(0, 10)).toBe("now");
});

// ---- commands -----------------------------------------------------------------------------------------

test("commands split like a shell", () => {
  expect(P.splitCommand('fill e7 "two words"')).toEqual(["fill", "e7", "two words"]);
  expect(P.splitCommand("type it's")).toEqual(["type", "its"]);
  expect(P.splitCommand(`type "say \\"hi\\""`)).toEqual(["type", 'say "hi"']);
  expect(P.splitCommand("fill e1 ''")).toEqual(["fill", "e1", ""]);
  expect(P.splitCommand("  press   Enter ")).toEqual(["press", "Enter"]);
  expect(P.splitCommand("")).toEqual([]);
});

test("the page offers nothing a share's own rights don't already allow", () => {
  const listener = { name: "webrtc", host: "webrtc", port: 0, key: "k", profiles: ["qa"] } as any;
  const sample: Record<string, string[]> = { open: ["https://example.com"], goto: ["https://example.com"], "tab-new": ["https://example.com"], "tab-select": ["1"], "tab-close": ["1"], click: ["e1"], dblclick: ["e1"], hover: ["e1"], fill: ["e1", "x"], type: ["x"], press: ["Enter"], select: ["e1", "x"], check: ["e1"], uncheck: ["e1"], "dialog-accept": ["yes"] };
  for (const cmd of P.PAGE_COMMANDS) {
    const args = [cmd, ...(sample[cmd] ?? [])];
    expect(P.checkCommand(args)).toBeNull();
    expect(() => authorizeProfileRequest(listener, { identity: { key: "web-control", profile: "qa" }, args })).not.toThrow();
  }
  expect(P.checkCommand(["eval", "1"])).toContain("isn't available here");
  expect(P.checkCommand(["upload"])).toContain("isn't available here");
  expect(P.checkCommand(["open", "file:///etc/passwd"])).toContain("Only http(s)");
  expect(P.checkCommand(["click", "e1", "-s=other"])).toContain("Sessions");
  expect(P.checkCommand([])).toContain("Type a command");
});

test("addresses get https:// the way an address bar adds it", () => {
  expect(P.normalizeAddress("example.com")).toBe("https://example.com");
  expect(P.normalizeAddress("localhost:3000/x")).toBe("https://localhost:3000/x");
  expect(P.normalizeAddress(" http://a.test ")).toBe("http://a.test");
  expect(P.normalizeAddress("about:blank")).toBe("about:blank");
  expect(P.normalizeAddress("javascript:alert(1)")).toBe("javascript:alert(1)"); // left as is: refused, with a reason
  expect(P.checkCommand(["open", P.normalizeAddress("javascript:alert(1)")])).toContain("Only http(s)");
});

test("each element gets the buttons its role can use", () => {
  expect(P.actionsFor("button")).toEqual(["click"]);
  expect(P.actionsFor("textbox")).toEqual(["click", "fill"]);
  expect(P.actionsFor("checkbox")).toEqual(["click", "check", "uncheck"]);
  expect(P.actionsFor("combobox")).toEqual(["click", "fill", "select"]);
});

// ---- what a command printed (samples of the real playwright-cli's output) ---------------------------------

const CLICK = "### Ran Playwright code\n```js\nawait page.getByRole('button', { name: 'Go' }).click();\n```\n### Page\n- Page URL: http://127.0.0.1:18931/page.html\n- Page Title: clicked Bob\n### Snapshot\n- [Snapshot](.playwright-cli/page-2026-12-04T18-10-25-813Z.yml)\n";
const SNAPSHOT = '### Open tabs\n- 0: [clicked Bob](http://127.0.0.1:18931/page.html)\n- 1: (current) [Try [page]](http://127.0.0.1:18931/page.html)\n### Page\n- Page URL: http://127.0.0.1:18931/page.html\n- Page Title: Try page\n### Snapshot\n```yaml\n- generic [active] [ref=e1]:\n  - heading "Hello" [level=1] [ref=e2]\n  - textbox "Name" [ref=e5]\n```\n';
const TABS = "### Result\n- 0: (current) [Example Domain](https://example.com/)\n- 1: [](about:blank)\n- 2: [Foo (bar)](https://en.wikipedia.org/wiki/Foo_(bar))\n";
const SHOT = "### Result\n- [Screenshot of viewport](.playwright-cli/page-2026-12-04T18-10-26-108Z.png)\n### Ran Playwright code\n```js\nawait page.screenshot();\n```\n";
const ERROR = "### Error\nError: Ref e99 not found in the current page snapshot. Try capturing new snapshot.\n";

test("output: page, snapshot (inline or a file), tabs, screenshot and errors", () => {
  expect(P.parseOutput(CLICK)).toEqual({ url: "http://127.0.0.1:18931/page.html", title: "clicked Bob", snapshotFile: ".playwright-cli/page-2026-12-04T18-10-25-813Z.yml" });
  const snap = P.parseOutput(SNAPSHOT);
  expect(snap.title).toBe("Try page");
  expect(snap.tabs).toEqual([
    { index: 0, current: false, title: "clicked Bob", url: "http://127.0.0.1:18931/page.html" },
    { index: 1, current: true, title: "Try [page]", url: "http://127.0.0.1:18931/page.html" },
  ]);
  expect(P.parseRefs(snap.snapshot!).map(r => r.ref)).toEqual(["e1", "e2", "e5"]);
  expect(P.parseOutput(TABS).tabs).toEqual([{ index: 0, current: true, title: "Example Domain", url: "https://example.com/" }, { index: 1, current: false, title: "", url: "about:blank" }, { index: 2, current: false, title: "Foo (bar)", url: "https://en.wikipedia.org/wiki/Foo_(bar)" }]);
  // Since Playwright 1.67: numbered, with what has changed; and notes behind a tab.
  const numbered = CLICK.replace("### Snapshot\n", "### Snapshot r3\n").replace(".yml)", ".yml): full page snapshot with all refs, 9 lines") + "### Snapshot changes since r2\n```diff\n+ - button [ref=e9]\n```\n";
  expect(P.parseOutput(numbered)).toEqual(P.parseOutput(CLICK));
  expect(P.resultText(numbered, "")).toBe(P.resultText(CLICK, ""));
  expect(P.parseOutput(SNAPSHOT.replace("### Snapshot\n", "### Snapshot r12\n"))).toEqual(snap);
  expect(P.parseTabs("- 0: [A](https://a.test/x_(y)) [crashed]\n- 1: (current) [B](https://b.test/) [isolatedContext: two]")).toEqual([
    { index: 0, current: false, title: "A", url: "https://a.test/x_(y)" }, { index: 1, current: true, title: "B", url: "https://b.test/" }]);
  expect(P.parseOutput(SHOT)).toEqual({ screenshotFile: ".playwright-cli/page-2026-12-04T18-10-26-108Z.png" });
  expect(P.parseOutput(ERROR).error).toBe("Ref e99 not found in the current page snapshot. Try capturing new snapshot.");
  expect(P.parseOutput("Browser 'x' closed\n")).toEqual({});
});

test("the result text leaves out the generated code and the snapshot", () => {
  expect(P.resultText(CLICK, "")).toBe("### Page\n- Page URL: http://127.0.0.1:18931/page.html\n- Page Title: clicked Bob");
  expect(P.resultText(ERROR, "[rech] note\n")).toBe(`${ERROR.trim()}\n[rech] note`);
  expect(P.resultText(ERROR, "", true)).toBe("");
});

test("files: the one the output names, among those the host listed; escaped for /files/", () => {
  const files = ["p-qa/d-x/.playwright-cli/page-a.yml", "p-qa/d-x/.playwright-cli/page-b.yml", "p-qa/d-x/.playwright-cli/s.png"];
  expect(P.pickFile(files, ".playwright-cli/page-a.yml", /\.ya?ml$/)).toBe(files[0]);
  expect(P.pickFile(files, undefined, /\.ya?ml$/)).toBe(files[1]);
  expect(P.pickFile(files, undefined, /\.png$/)).toBe(files[2]);
  expect(P.pickFile("nope", undefined, /\.png$/)).toBeUndefined();
  expect(P.filePath("p-you@example.com/d-x/a b#c.png")).toBe("/files/p-you%40example.com/d-x/a%20b%23c.png");
});

// ---- the page as served --------------------------------------------------------------------------------

test("the page runs no inline code, and every control the script uses is in its markup", () => {
  const html = read("./public/share/index.html");
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);                  // no inline script
  expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=/i);                   // no inline style or handlers
  expect([...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map(m => m[1])).toEqual(["/share/app.js"]);
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
  const used = new Set([...read("./share-page-ui.ts").matchAll(/\$(?:<[^>]+>)?\("([a-z0-9-]+)"\)|(?:setText|show)\("([a-z0-9-]+)"/g)].map(m => m[1] ?? m[2]));
  for (const id of ["connect-box", "saved-box", "paste-form", "cli-box", "retry-box"]) used.add(id);
  expect([...used].filter(id => !ids.has(id!))).toEqual([]);
  // Every <label for> points at a control, and every text input has a label: agents find them by name.
  for (const m of html.matchAll(/<label[^>]*for="([^"]+)"/g)) expect(ids.has(m[1]!)).toBe(true);
  for (const m of html.matchAll(/<input[^>]*type="text"[^>]*id="([^"]+)"|<input[^>]*id="([^"]+)"[^>]*type="text"/g)) expect(html).toContain(`for="${m[1] ?? m[2]}"`);
});

test("without JavaScript the page still says what it is and what it needs", () => {
  const text = read("./public/share/index.html").replace(/<[^>]+>/g, " ");
  expect(text).toContain("needs a real web browser with JavaScript and WebRTC");
  expect(text).toContain("A text-only fetcher");
  expect(text).toContain("How to use this page");
  expect(text).toMatch(/JavaScript is turned off/);
});

test("the share page's headers: a strict CSP, no framing, no referrer; robots keep out of /admin/", () => {
  const block = read("./public/_headers").split(/\n(?=\S)/).find(b => b.startsWith("/share/*"))!;
  const csp = /Content-Security-Policy: (.*)/.exec(block)![1]!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self';");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("unsafe");
  expect(csp).toMatch(/connect-src 'self' wss:\/\/rechrome\.pages\.dev wss:\/\/\*\.rechrome\.pages\.dev;/);
  expect(block).toContain("Referrer-Policy: no-referrer");
  const robots = read("./public/robots.txt");
  expect(robots).toContain("Disallow: /admin/");
  expect(robots).toContain("Allow: /share/");
});
