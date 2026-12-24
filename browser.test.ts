import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROWSERS, browserOf, buildProfileRows, buildSetupHtml, openExtensionsScript, OPEN_EXTENSIONS_SCRIPT, parseBrowserKind,
  readTokenRegistry, resolveGlobalProfile, setupBrowserSelection, writeTokenRegistry,
} from "./rechrome.ts";
import { resolveProfileDirectory } from "./serve.ts";

const entry = { extensionId: "extension", token: "t", profileDir: "Default" };

test("--browser accepts the Playwright channel and the everyday names", () => {
  expect(parseBrowserKind(undefined)).toBe("chrome");
  for (const v of ["chrome", "Google Chrome"]) expect(parseBrowserKind(v)).toBe("chrome");
  for (const v of ["edge", "msedge", "Microsoft-Edge"]) expect(parseBrowserKind(v)).toBe("msedge");
  expect(() => parseBrowserKind("firefox")).toThrow('Unsupported browser "firefox"');
});

test("an Edge profile's registry key selects Edge for setup", () => {
  expect(setupBrowserSelection("me@example.com", undefined)).toEqual({ profile: "me@example.com", browser: "chrome" });
  expect(setupBrowserSelection("me@example.com", "edge")).toEqual({ profile: "me@example.com", browser: "msedge" });
  expect(setupBrowserSelection("edge:Default", undefined)).toEqual({ profile: "Default", browser: "msedge" });
  expect(setupBrowserSelection(undefined, "edge")).toEqual({ profile: undefined, browser: "msedge" });
  expect(() => setupBrowserSelection("edge:Default", "chrome")).toThrow("is in Edge, but --browser chrome");
});

test("Edge uses its own data folders, binary and internal pages", () => {
  const edge = BROWSERS.msedge;
  expect(edge.userDataDirs("/home/me").map(p => p.replace(/\\/g, "/"))).toEqual([
    "/home/me/Library/Application Support/Microsoft Edge",
    "/home/me/.config/microsoft-edge",
    "/home/me/AppData/Local/Microsoft/Edge/User Data",
  ]);
  expect(edge.keyPrefix).toBe("edge:");
  expect(BROWSERS.chrome.keyPrefix).toBe("");
  expect(browserOf(entry)).toBe(BROWSERS.chrome);
  expect(browserOf({ ...entry, browser: "msedge" })).toBe(edge);
});

test("the macOS helper script drives the selected browser", () => {
  expect(OPEN_EXTENSIONS_SCRIPT).toContain('tell application "Google Chrome"');
  const edge = openExtensionsScript(BROWSERS.msedge);
  expect(edge).toContain('tell application "Microsoft Edge"');
  expect(edge).toContain('{URL:"edge://extensions/"}');
  expect(edge).not.toContain("Google Chrome");
});

test("the setup guide names the selected browser", () => {
  const html = buildSetupHtml("/ext", "Work", undefined, BROWSERS.msedge);
  expect(html).toContain("Edge profile: <strong>Work</strong>");
  expect(html).toContain("<code>edge://extensions/</code>");
  expect(html).not.toContain("chrome://extensions");
  expect(buildSetupHtml("/ext", "Work")).toContain("<code>chrome://extensions/</code>");
});

test("the registry keeps an Edge profile next to the Chrome one with the same folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rech-browser-"));
  try {
    const registry = {
      Default: { ...entry, userDataDir: "/chrome" },
      "edge:Default": { ...entry, token: "e", userDataDir: "/edge", browser: "msedge" as const },
    };
    await writeTokenRegistry(registry, dir);
    expect(await readTokenRegistry(dir)).toEqual(registry);
    await expect(writeTokenRegistry({ x: { ...entry, browser: "firefox" as never } }, dir)).rejects.toThrow("Invalid profile registry entry");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Edge profiles are listed, selected and resolved by their own key", async () => {
  const registry = {
    "me@example.com": { ...entry, userDataDir: "/chrome" },
    "edge:me@example.com": { ...entry, profileDir: "Profile 1", userDataDir: "/edge", browser: "msedge" as const },
  };
  const rows = buildProfileRows({ Default: { name: "Personal", user_name: "me@example.com" } }, registry, "/chrome");
  expect(rows).toMatchObject([
    { kind: "Chrome", selector: "me@example.com", registered: true },
    { kind: "Edge", selector: "edge:me@example.com", dir: "Profile 1" },
  ]);
  expect((await resolveGlobalProfile(registry, { Default: { user_name: "me@example.com" } }, "edge:me@example.com")).entry.browser).toBe("msedge");
  expect((await resolveGlobalProfile(registry, { Default: { user_name: "me@example.com" } }, "me@example.com")).entry.browser).toBeUndefined();
  // The daemon maps the key to Edge's folder, never to Chrome's profile with the same email.
  expect(await resolveProfileDirectory("edge:me@example.com", registry, [])).toBe("Profile 1");
});
