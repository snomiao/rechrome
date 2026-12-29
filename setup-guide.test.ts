import { test, expect } from "bun:test";
import { join } from "path";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { buildSetupHtml, connectionFailed, waitingForExtension, createSetupGuide, OPEN_EXTENSIONS_SCRIPT } from "./rechrome.ts";

test("guide remains reachable after non-TTY stdin closes", async () => {
  const modulePath = join(import.meta.dir, "rechrome.ts"); // URL.pathname is "/C:/…" on Windows
  const child = Bun.spawn([process.execPath, "--eval", `
    import { createSetupGuide } from ${JSON.stringify(modulePath)};
    await Bun.stdin.text();
    const guide = createSetupGuide('/tmp/ext', 'Non-TTY test');
    console.log(guide.url);
  `], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.end();
  const reader = child.stdout.getReader();
  const timeout = setTimeout(() => child.kill(), 5000);
  try {
    const first = await reader.read();
    const url = new TextDecoder().decode(first.value).trim();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/setup\//);
    for (let i = 0; i < 2; i++) {
      expect((await (await fetch(`${url}/status`)).json()).phase).toBe("extension");
      expect(child.exitCode).toBeNull();
      await Bun.sleep(100);
    }
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
    child.kill();
    await child.exited;
  }
});

test("live guide reports phases without exposing pasted credentials", async () => {
  const guide = createSetupGuide("/tmp/extension", "Test profile");
  try {
    const endpoint = `${guide.url}/status`;
    guide.update("token", "Waiting for token");
    expect(await (await fetch(endpoint)).json()).toMatchObject({ phase: "token", message: "Waiting for token", checks: { extension: true, token: false, bridge: false, registration: false } });
    guide.setExtensionId("b".repeat(32));
    expect((await (await fetch(endpoint)).json()).statusUrl).toBe(`chrome-extension://${"b".repeat(32)}/status.html`);
    expect(() => guide.setExtensionId('invalid')).toThrow();
    const token = "a".repeat(43);
    const response = await fetch(endpoint, {
      method: "POST", headers: { Origin: new URL(endpoint).origin, "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(token);
    expect(guide.takeToken()).toBe(token);
    expect(guide.takeToken()).toBeUndefined();
    expect(guide.takeRetry()).toBe(true);
    expect(guide.takeRetry()).toBe(false);
    guide.update("bridge", "Checking connection");
    guide.update("error", "Connection failed");
    expect((await (await fetch(endpoint)).json()).checks).toEqual({ extension: true, token: true, bridge: false, registration: false });
    guide.update("save", "Connection verified");
    expect((await (await fetch(endpoint)).json()).checks).toEqual({ extension: true, token: true, bridge: true, registration: false });
    guide.update("ready", "Connected");
    expect(await (await fetch(endpoint)).json()).toMatchObject({ phase: "ready", checks: { extension: true, token: true, bridge: true, registration: true } });
  } finally { guide.close(); }
});

test("guide rejects cross-origin writes, invalid tokens and unknown routes", async () => {
  const guide = createSetupGuide("/tmp/ext", "Test");
  try {
    const endpoint = `${guide.url}/status`;
    expect((await fetch(endpoint, { method: "POST", headers: { Origin: "https://example.com" }, body: '{}' })).status).toBe(403);
    expect((await fetch(endpoint, { method: "POST", headers: { Origin: new URL(endpoint).origin }, body: JSON.stringify({ token: "short" }) })).status).toBe(400);
    expect(guide.takeToken()).toBeUndefined();
    expect((await fetch(new URL('/status', endpoint))).status).toBe(404);
  } finally { guide.close(); }
});

test("the page for the window is behind a number of its own, and holds no way to the guide", async () => {
  const guide = createSetupGuide("/tmp/ext", "Test");
  try {
    const { id, url } = guide.openPage;
    expect(url).toBe(`${guide.url}/open/${id}`);
    const response = await fetch(url, { headers: { "Accept-Language": "ja,en;q=0.8" } }), html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toMatch(new RegExp(`<title>[^<]*${id}</title>`));
    expect(html).toContain('lang="ja"');
    expect(html).not.toContain(new URL(guide.url).pathname);
    expect(guide.isUsed).toBe(false); // that is not somebody who follows the guide
    expect((await fetch(url, { headers: { Host: "example.com" } })).status).toBe(403);
    expect((await fetch(url, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${guide.url}/open/0000`)).status).toBe(404);
    expect((await fetch(new URL(`/open/${id}`, url))).status).toBe(404);
    await fetch(guide.url);
    expect(guide.isUsed).toBe(true);
  } finally { guide.close(); }
});

test("on Windows, the guide doesn't speak of a tab that Chrome doesn't open there", () => {
  const html = buildSetupHtml("C:\\ext", "Test", undefined, "win32");
  expect(html).not.toContain("previous tab");
  expect(html).not.toContain("Ctrl+Shift+Tab");
  expect(waitingForExtension("win32")).toBe("Waiting for the extension. Load it at chrome://extensions/, as described below; this page updates automatically.");
  expect(waitingForExtension("darwin")).toContain("in the previous tab");
  for (const platform of ["win32", "darwin", "linux"] as const) {
    const held = { isOurs: true, isHeldBack: true, devMode: true }, says = (progress: Partial<typeof held> | { devMode: undefined }) => waitingForExtension(platform, { ...held, ...progress });
    for (const progress of [held, { devMode: undefined }]) expect(says(progress)).toContain("Turn Developer mode off and on again");
    for (const progress of [{ devMode: false }, { isOurs: false }, { isHeldBack: false }]) expect(says(progress)).toBe(waitingForExtension(platform));
  }
  expect(html).toContain("Open a new tab, type <code>chrome://extensions/</code>");
  expect(buildSetupHtml("/ext", "Test", undefined, "linux")).toContain("Ctrl+Shift+Tab");
});

test("where nothing can be detected, the guide has a button for the page with Allow, and promises nothing by itself", async () => {
  for (const asks of ["button", "address"] as const) {
    const html = buildSetupHtml("/ext", "Test", "/setup/example/status", "linux", asks);
    expect(html).not.toMatch(/detected automatically|by itself|have to copy anything|After installation is detected|doesn't find the token/);
    expect(html.includes('id="openAsking"')).toBe(asks === "button");
    expect(html).toContain('id="askUrl"');
    expect(html).toContain("if it shows the same code as the terminal");
    expect(html).toContain("then reload that tab");
  }
  const guide = createSetupGuide("/tmp/ext", "Test", "button");
  try {
    const endpoint = `${guide.url}/status`, post = (Origin: string) => fetch(endpoint, { method: "POST", headers: { Origin }, body: JSON.stringify({ openPage: true }) });
    expect(await (await fetch(guide.url)).text()).toContain('id="openAsking"');
    const { address } = guide.startHandover({ computer: "computer-a", profile: "Test", onCode: () => {}, onNewAddress: () => {} });
    expect((await (await fetch(endpoint)).json()).askUrl).toBe(address!);
    expect((await post("https://example.com")).status).toBe(403);
    expect(guide.takePageRequest()).toBe(false);
    await post(new URL(endpoint).origin);
    expect([guide.takePageRequest(), guide.takePageRequest(), guide.takeRetry()]).toEqual([true, false, false]);
  } finally { guide.close(); }
});

test("guide renders the three-stage flow and safely escapes profile and path", () => {
  const html = buildSetupHtml('/tmp/<extension>', '<script>profile</script>', '/setup/example/status');
  expect(html).toContain('Step 1 — Install the extension');
  expect(html).toContain('Step 2 — Verify the connection');
  expect(html).toContain('Step 3 — Finish setup');
  expect(html).toContain('type="password"');
  expect(html).toContain('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/status.html');
  expect(html).toContain('Copy status URL');
  expect(html).toContain('You don’t have to copy anything.');
  // Only for whoever needs it.
  const [before, after] = html.split('<details><summary>Token not detected or refused?</summary>');
  expect(before).not.toContain('status.html');
  expect(after).toContain('status.html');
  expect(after).toContain('when the connection was refused');
  expect(connectionFailed('no answer')).toContain('pasted under "Token not detected or refused?"');
  expect(html).toContain('This page works while rech setup is running, including with piped input.');
  expect(html).not.toContain('Click the extension icon');
  expect(html).toContain('&lt;script&gt;profile&lt;/script&gt;');
  expect(html).not.toContain('<script>profile</script>');
});

test("the Extensions opener survives tabs closing under it: scan errors poll again, ids address the hit", () => {
  // Indexing "tab N of w" failed with "Invalid index" when another session closed a tab mid-scan.
  expect(OPEN_EXTENSIONS_SCRIPT).not.toMatch(/tab tabNumber/);
  expect(OPEN_EXTENSIONS_SCRIPT).toContain("set w to window id winId");
  expect(OPEN_EXTENSIONS_SCRIPT).toContain("close (tab id tabId of w)");
  const scan = OPEN_EXTENSIONS_SCRIPT.slice(OPEN_EXTENSIONS_SCRIPT.indexOf("    try"), OPEN_EXTENSIONS_SCRIPT.indexOf("    end try"));
  expect(scan).toContain("repeat with t in tabs of w");
});

test.skipIf(process.platform !== "darwin" || !existsSync("/Applications/Google Chrome.app"))("the Extensions opener AppleScript compiles against Chrome's dictionary", () => {
  const dir = mkdtempSync(join(tmpdir(), "rech-osa-"));
  try {
    writeFileSync(join(dir, "open.applescript"), OPEN_EXTENSIONS_SCRIPT);
    const r = Bun.spawnSync(["osacompile", "-o", join(dir, "open.scpt"), join(dir, "open.applescript")], { stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
