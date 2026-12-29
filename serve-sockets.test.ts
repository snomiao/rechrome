import { expect, test } from "bun:test";
import { mkdtempSync, lstatSync, readFileSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { playwrightCliEnv, tmpSocketRoot } from "./serve.ts";

const uid = process.getuid?.();
const darwin = (env: NodeJS.ProcessEnv = {}, owner = uid) => ({ env, platform: "darwin" as const, uid: owner });

test.skipIf(uid === undefined)("macOS isolated session socket fits sun_path despite a long TMPDIR", () => {
  const env = playwrightCliEnv({}, darwin({ TMPDIR: "/var/folders/vr/_q_jqlgs7t98p5lmylv4cbj00000gn/T/" }));
  const socket = join(tmpSocketRoot(env), `${"a".repeat(16)}-${"b".repeat(8)}-iso-${"c".repeat(16)}.sock`);
  expect(env.PLAYWRIGHT_SOCKETS_DIR).toBe(`/tmp/pw-${uid}`);
  expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(103);
  expect(lstatSync(env.PLAYWRIGHT_SOCKETS_DIR!).mode & 0o777).toBe(0o700);
});

test.skipIf(uid === undefined)("explicit socket directory is honored, but foreign owners and symlinks are refused", () => {
  const root = mkdtempSync(join(tmpdir(), "rech-sockets-"));
  try {
    const source = { PLAYWRIGHT_SOCKETS_DIR: join(root, "explicit") };
    const env = playwrightCliEnv({}, darwin(source));
    expect(env.PLAYWRIGHT_SOCKETS_DIR).toBe(source.PLAYWRIGHT_SOCKETS_DIR);
    expect(tmpSocketRoot(env)).toBe(join(source.PLAYWRIGHT_SOCKETS_DIR, "cli"));
    expect(() => playwrightCliEnv({}, darwin(source, uid! + 1))).toThrow("Refusing unsafe");
    symlinkSync(source.PLAYWRIGHT_SOCKETS_DIR, join(root, "link"));
    expect(() => playwrightCliEnv({}, darwin({ PLAYWRIGHT_SOCKETS_DIR: join(root, "link") }))).toThrow("Refusing unsafe");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("non-darwin preserves default socket selection and command environment", () => {
  for (const platform of ["linux", "win32"] as const) {
    const env = playwrightCliEnv({ PLAYWRIGHT_MCP_EXTENSION: "1" }, {
      platform, uid, env: { PATH: "/bin", HOME: "/home/test", TMPDIR: "/tmp/test", DEBUG: "pw:*" },
    });
    expect(env.PLAYWRIGHT_SOCKETS_DIR).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(env.DEBUG).toBe("pw:*");
    expect(env.PLAYWRIGHT_MCP_EXTENSION).toBe("1");
    expect(tmpSocketRoot(env)).toBe(join("/tmp/test", "pw-7505d64a", "cli"));
    expect(playwrightCliEnv({}, { platform, uid, env: { PLAYWRIGHT_SOCKETS_DIR: "/custom" } }).PLAYWRIGHT_SOCKETS_DIR).toBe("/custom");
  }
});

// Without ProgramFiles, Chrome deletes the profile's cookies when rech starts it. For real: scripts/cookies-e2e.ts.
test("the CLI, and so Chrome, gets what Windows and the desktop of Linux need, but no secrets and no USERNAME", () => {
  const of = (platform: "win32" | "linux" | "darwin", env: NodeJS.ProcessEnv) => playwrightCliEnv({}, { platform, uid, env });
  const windows = { "ProgramFiles": "D:\\Programs", "ProgramFiles(x86)": "D:\\Programs (x86)", ProgramW6432: "D:\\Programs", SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\l" };
  const secret = { USERNAME: "someone", RECHROME_URL: "http://key@host", SOME_TOKEN: "x" };
  const got = of("win32", { ...windows, ...secret });
  expect(got).toMatchObject(windows);
  for (const name of Object.keys(secret)) expect(got[name]).toBeUndefined();
  expect(tmpSocketRoot(got)).toBe(tmpSocketRoot(of("win32", {})));
  expect(of("win32", {}).ProgramFiles).toBe("C:\\Program Files");
  expect(of("win32", { SystemDrive: "E:" }).ProgramFiles).toBe("E:\\Program Files");
  expect(of("linux", { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus", ...secret })).toMatchObject({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus" });
  expect(of("linux", secret)).not.toHaveProperty("ProgramFiles");
});

// Match every spawn of the CLI.
// This deliberately checks each call site, not just the number of helper mentions.
function cliSpawns(source: string): string[] {
  return [...source.matchAll(/Bun\.spawn\(\[[^\n]*\],\s*\{[\s\S]*?\n\s*\}\);/g)]
    .map(m => m[0]).filter(s => s.split("\n")[0].includes("...binArgs"));
}
function allUseHelper(source: string): boolean {
  const calls = cliSpawns(source);
  // Two sites: runCli (every command) and cliClose (every daemon-made close).
  return calls.length === 2 && calls.every(call => /env:\s*playwrightCliEnv\(/.test(call));
}

test("every CLI spawn uses the shared environment; bypassing any site fails", () => {
  const source = readFileSync(join(import.meta.dir, "serve.ts"), "utf8");
  expect(allUseHelper(source)).toBe(true);
  for (const call of cliSpawns(source)) {
    const mutant = source.replace(call, call.replace(/env:\s*playwrightCliEnv\([^)]*\)/, "env: process.env"));
    expect(allUseHelper(mutant)).toBe(false);
  }
});
