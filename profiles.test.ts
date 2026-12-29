import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProfileRows, resolveGlobalProfile, writeTokenRegistry } from "./rechrome.ts";

const entry = { extensionId: "extension", token: "must-not-be-listed", profileDir: "Default" };

test("unifies registered Chrome and isolated test profiles without merging equal folder names", () => {
  const rows = buildProfileRows({ Default: { name: "Personal", user_name: "me@example.com" } }, {
    "me@example.com": { ...entry, userDataDir: "/chrome" },
    testing: { ...entry, userDataDir: "/test", loadExtension: "/extension" },
  }, "/chrome");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ kind: "Chrome", registered: true, name: "Personal" });
  expect(rows[1]).toMatchObject({ kind: "Managed test", selector: "testing" });
  expect(JSON.stringify(rows)).not.toContain(entry.token);
});

test("registered profiles remain visible without Chrome Local State", () => {
  expect(buildProfileRows(null, { testing: entry }, null)).toMatchObject([
    { selector: "testing", registered: true, kind: "Registered" },
  ]);
});

test("unconfigured Chrome profiles are distinct from registered ones", () => {
  expect(buildProfileRows({ Default: { name: "Personal" } }, {}, "/chrome")[0].registered).toBe(false);
});

test("a renamed registered no-email profile resolves through its unchanged folder", async () => {
  const registered = { ...entry, profileDir: "team-dev", userDataDir: "/chrome" };
  expect(await resolveGlobalProfile({ "team-dev": registered }, { "team-dev": { name: "Team Dev" } }, "Team Dev"))
    .toEqual({ email: "team-dev", entry: registered });
});

const ME = "me@example.com";
const moved = { "Profile 1": { name: "Before" }, "Profile 2": { name: "Work", user_name: ME }, "Profile 3": { name: "me too", user_name: "you@example.com" } };

test("who drives a profile isn't led to its account's former folder", async () => {
  const at = (profileDir: string, more = {}) => ({ [ME]: { ...entry, profileDir, ...more } }), drives = { userDataDir: "/chrome" };
  const refusal = 'is the folder "Profile 2", but its account me@example.com is registered with the folder "Profile 1": run `rech setup --profile "Profile 2"` to move it.';
  for (const more of [{}, { userDataDir: "/chrome" }]) for (const selector of ["Profile 2", "profile 2", "Work", "Wor"])
    await expect(resolveGlobalProfile(at("Profile 1", more), moved, selector, drives)).rejects.toThrow(`--profile "${selector}" ${refusal}`);
  // Another Chrome's folder of the same name: with the whole path.
  await expect(resolveGlobalProfile(at("Profile 2", { userDataDir: "/beta" }), moved, "Work", drives)).rejects.toThrow(`registered with the folder "${join("/beta", "Profile 2")}"`);

  const finds = async (registry: ReturnType<typeof at>, selector: string, cache: typeof moved | null = moved, how: { userDataDir: string | null } = drives) =>
    expect(await resolveGlobalProfile(registry, cache, selector, how)).toEqual({ email: ME, entry: registry[ME]! });
  // The account's own name, or its start, means the account.
  for (const selector of [ME, "ME@example.com", "me", "me@ex"]) await finds(at("Profile 1"), selector);
  await finds(at("Profile 1"), ME, null); // Chrome's list can't be read
  for (const more of [{}, { userDataDir: "/chrome" }]) for (const selector of ["Profile 2", "Work", "Wor"]) await finds(at("Profile 2", more), selector);
  await finds(at("Profile 2", { userDataDir: "/beta" }), "Work", moved, { userDataDir: null }); // where Chrome is isn't known
  await finds(at(undefined as never), "Work"); // no folder is registered
  expect((await resolveGlobalProfile(at("Profile 1"), moved, "Work")).email).toBe(ME); // who only wants the name, as to remove it
});

test("rech --profile <folder> sends nothing for an account that is registered with another one", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-moved-")), sent: { profile?: string }[] = [], key = "k".repeat(24);
  const chrome = join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : process.platform === "win32" ? "AppData/Local/Google/Chrome/User Data" : ".config/google-chrome");
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    if (new URL(request.url).pathname === "/run") sent.push({ profile: (await request.json() as { env: Record<string, string> }).env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY });
    return Response.json({ status: 0, stdout: "", stderr: "", files: [] });
  } });
  try {
    for (const folder of [chrome, join(home, ".rechrome")]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(chrome, "Local State"), JSON.stringify({ profile: { info_cache: moved } }));
    writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [{ name: "local", host: "127.0.0.1", port: daemon.port, key, profiles: "*" }] }));
    await writeTokenRegistry({ [ME]: { ...entry, profileDir: "Profile 1", userDataDir: chrome } }, join(home, ".rechrome"));
    const { RECHROME_PROFILE: _, PLAYWRIGHT_MCP_PROFILE_DIRECTORY: __, RECH_ON: ___, ...env } = process.env;
    const rech = async (profile: string, as = key) => {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "--profile", profile, "tab-list"], {
        cwd: home, stdout: "pipe", stderr: "pipe", env: { ...env, HOME: home, USERPROFILE: home, RECHROME_URL: `http://${as}@127.0.0.1:${daemon.port}/`, RECH_NO_CLIENT_DAEMON: "1" },
      });
      const [error, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      return { error, code, sent: sent.splice(0).map(({ profile }) => profile) };
    };
    const refused = await rech("Work");
    expect(refused).toMatchObject({ code: 1, sent: [] });
    expect(refused.error).toContain('--profile "Work" is the folder "Profile 2", but its account me@example.com is registered with the folder "Profile 1"');
    expect((await rech(ME)).sent).toEqual([ME]);
    expect((await rech("Work", "x".repeat(24))).sent).toEqual(["Work"]); // another computer's daemon knows its own profiles
  } finally {
    daemon.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

import { registeredProfileChoices } from "./rechrome.ts";

test("picker label never shows a bare folder without saying names are unknown", () => {
  const entry = { extensionId: "x", token: "t", profileDir: "Profile 1" };
  expect(registeredProfileChoices({ "Profile 1": entry }, null)[0].label).toBe("Profile 1  (no email or name known)");
  expect(registeredProfileChoices({ "me@example.com": entry }, { "Profile 1": { name: "Work", user_name: "me@example.com" } })[0].label)
    .toBe("Work · me@example.com  [Profile 1]");
});

test("unreadable Local State is reported explicitly, not silently", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "rech-ls-"));
  mkdirSync(join(home, "Library/Application Support/Google/Chrome"), { recursive: true });
  writeFileSync(join(home, "Library/Application Support/Google/Chrome/Local State"), "{ not json");
  const proc = Bun.spawnSync(["bun", "-e",
    `import {readChromeProfileCache, warnIfProfileNamesUnavailable} from "${import.meta.dir}/rechrome.ts"; warnIfProfileNamesUnavailable(await readChromeProfileCache());`],
    { env: { ...process.env, HOME: home }, stderr: "pipe" });
  const err = proc.stderr.toString();
  expect(err).toContain("profile emails and names are unavailable");
  expect(err).toContain("unreadable");
});
