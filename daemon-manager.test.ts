import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRechromeApp, compareVersion, isDeprecatedPm2Fallback, launchdArguments, listsProcess, oxmgrHasWinfix, oxmgrInstallCommand, pickDaemonManager, startsAgain } from "./daemon-manager.ts";

describe("listsProcess", () => {
  const jlist = JSON.stringify([{ name: "rech-local-shim", pm2_env: { pm_cwd: "/home/u/ws/rechrome/tree/main", args: ["rechrome"] } }]);
  test("pm2: matches the process name exactly, not paths/args mentioning it", () => {
    expect(listsProcess("pm2", jlist, "rechrome")).toBe(false);
    expect(listsProcess("pm2", JSON.stringify([{ name: "rechrome-serve" }]), "rechrome")).toBe(false);
    expect(listsProcess("pm2", JSON.stringify([...JSON.parse(jlist), { name: "rechrome" }]), "rechrome")).toBe(true);
    expect(listsProcess("pm2", "not json", "rechrome")).toBe(false);
    expect(listsProcess("pm2", "", "rechrome")).toBe(false);
  });
  test("oxmgr: matches a table cell exactly", () => {
    expect(listsProcess("oxmgr", "│ 0 │ rechrome │ running │", "rechrome")).toBe(true);
    expect(listsProcess("oxmgr", "│ 0 │ rechrome-serve │ /x/rechrome/rechrome.ts │", "rechrome")).toBe(false);
  });
  test("with a process ID: running as that process", () => {
    const table = "| 60 | rechrome-serve | running | single | 41 |\n| 61 | rechrome | running | single | 42 |\n| 62 | rechrome-old | running | single | 43 |";
    expect(listsProcess("oxmgr", table, "rechrome", 42)).toBe(true);
    for (const pid of [41, 43, 4]) expect(listsProcess("oxmgr", table, "rechrome", pid)).toBe(false);
    const list = JSON.stringify([{ name: "rechrome-serve", pid: 41 }, { name: "rechrome", pid: 42 }]);
    expect(listsProcess("pm2", list, "rechrome", 42)).toBe(true);
    expect(listsProcess("pm2", list, "rechrome", 41)).toBe(false);
  });
});

describe("a LaunchAgent that is to start the daemon again", () => {
  test("its command is read from what launchctl prints", () => {
    const printed = "gui/501/dev.example.rechrome = {\n\tactive count = 1\n\tpath = /Users/me/Library/LaunchAgents/dev.example.rechrome.plist\n\tstate = running\n\n\tprogram = /Users/me/.bun/bin/bun\n\targuments = {\n\t\t/Users/me/.bun/bin/bun\n\t\t/Users/me/my files/rechrome-cli.mjs\n\t\tserve\n\t}\n\n\tworking directory = /Users/me\n\n\tenvironment = {\n\t\tPATH => /usr/bin\n\t}\n}\n";
    expect(launchdArguments(printed)).toEqual(["/Users/me/.bun/bin/bun", "/Users/me/my files/rechrome-cli.mjs", "serve"]);
    expect(launchdArguments("gui/501/dev.example.rechrome = {\n\tprogram = /usr/bin/true\n}\n")).toEqual([]);
    expect(launchdArguments("")).toEqual([]);
  });
  test.skipIf(process.platform === "win32")("only one of the package's own scripts is still a script after an update", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "rech-agent-"))), root = join(home, "node_modules", "rechrome"), bin = join(home, "bin");
    for (const dir of [root, bin]) mkdirSync(dir, { recursive: true });
    for (const name of ["rechrome-cli.mjs", "rechrome.ts"]) writeFileSync(join(root, name), "");
    writeFileSync(join(home, "rechrome-cli.mjs"), "");
    symlinkSync(join(root, "rechrome-cli.mjs"), join(bin, "rech"));
    symlinkSync(root, join(home, "linked"));
    const starts = (program: string) => startsAgain(["/usr/local/bin/bun", program, "serve"], root);
    for (const own of [join(root, "rechrome-cli.mjs"), join(root, "rechrome.ts"), join(home, "linked", "rechrome-cli.mjs")]) expect([own, starts(own)]).toEqual([own, true]);
    // The command `rech` turns into a native program when it first runs, which bun can't start.
    for (const other of [join(bin, "rech"), join(home, "rechrome-cli.mjs"), join(root, "gone.mjs")]) expect([other, starts(other)]).toEqual([other, false]);
    rmSync(home, { recursive: true });
  });
});

describe("isDeprecatedPm2Fallback", () => {
  const pm2 = { id: "pm2", bin: "/bin/pm2" } as const;
  test("nudges only a POSIX pm2 fallback", () => {
    expect(isDeprecatedPm2Fallback(pm2, { isWindows: false })).toBe(true);
    expect(isDeprecatedPm2Fallback({ id: "oxmgr", bin: "/bin/oxmgr" }, { isWindows: false })).toBe(false);
  });
  test("never on Windows, where pm2 is the deliberate pick over stock oxmgr", () => {
    expect(isDeprecatedPm2Fallback(pm2, { isWindows: true })).toBe(false);
  });
  test("never for an explicit RECH_DAEMON_MANAGER=pm2", () => {
    expect(isDeprecatedPm2Fallback(pm2, { isWindows: false, override: "pm2" })).toBe(false);
  });
});

describe("oxmgrHasWinfix", () => {
  test("accepts the winfix build tag", () => {
    expect(oxmgrHasWinfix("0.4.0+winfix")).toBe(true);
  });
  test("rejects stock 0.4.0 (would regress to the Windows daemon wedge)", () => {
    expect(oxmgrHasWinfix("0.4.0")).toBe(false);
  });
  test("accepts a newer base version even without the tag (fix assumed upstreamed)", () => {
    expect(oxmgrHasWinfix("0.4.1")).toBe(true);
    expect(oxmgrHasWinfix("0.5.0")).toBe(true);
    expect(oxmgrHasWinfix("1.0.0")).toBe(true);
  });
  test("rejects older / unknown / empty versions", () => {
    expect(oxmgrHasWinfix("0.3.9")).toBe(false);
    expect(oxmgrHasWinfix(null)).toBe(false);
    expect(oxmgrHasWinfix(undefined)).toBe(false);
    expect(oxmgrHasWinfix("")).toBe(false);
  });
});

describe("pickDaemonManager", () => {
  const OX = "/usr/bin/oxmgr";
  const PM = "/usr/bin/pm2";

  test("POSIX prefers oxmgr", () => {
    expect(pickDaemonManager({ oxmgrBin: OX, pm2Bin: PM, oxmgrVersion: "0.4.0", isWindows: false }).id).toBe("oxmgr");
  });
  test("POSIX falls back to pm2 when oxmgr is absent", () => {
    expect(pickDaemonManager({ oxmgrBin: null, pm2Bin: PM, oxmgrVersion: null, isWindows: false }).id).toBe("pm2");
  });

  test("Windows prefers oxmgr ONLY with the winfix build", () => {
    expect(pickDaemonManager({ oxmgrBin: OX, pm2Bin: PM, oxmgrVersion: "0.4.0+winfix", isWindows: true }).id).toBe("oxmgr");
  });
  test("Windows stock oxmgr 0.4.0 falls back to pm2 (avoids the wedge)", () => {
    expect(pickDaemonManager({ oxmgrBin: OX, pm2Bin: PM, oxmgrVersion: "0.4.0", isWindows: true }).id).toBe("pm2");
  });
  test("Windows uses oxmgr when pm2 is unavailable, even without winfix", () => {
    expect(pickDaemonManager({ oxmgrBin: OX, pm2Bin: null, oxmgrVersion: "0.4.0", isWindows: true }).id).toBe("oxmgr");
  });

  test("override forces the manager, bypassing the winfix guard", () => {
    expect(pickDaemonManager({ oxmgrBin: OX, pm2Bin: PM, oxmgrVersion: "0.4.0", isWindows: true, override: "oxmgr" }).id).toBe("oxmgr");
    expect(pickDaemonManager({ oxmgrBin: OX, pm2Bin: PM, oxmgrVersion: "0.4.0+winfix", isWindows: false, override: "pm2" }).id).toBe("pm2");
    expect(pickDaemonManager({ oxmgrBin: OX, pm2Bin: PM, oxmgrVersion: "0.4.0", isWindows: true, override: "OXMGR" }).id).toBe("oxmgr");
  });

  test("returns the resolved bin", () => {
    expect(pickDaemonManager({ oxmgrBin: OX, pm2Bin: PM, oxmgrVersion: "0.4.0+winfix", isWindows: true }).bin).toBe(OX);

  });
  for (const isWindows of [false, true]) {
    test(`missing managers recommend oxmgr (Windows: ${isWindows})`, () => {
      expect(() => pickDaemonManager({ oxmgrBin: null, pm2Bin: null, oxmgrVersion: null, isWindows }))
        .toThrow("bun i -g oxmgr");
    });
  }
  test("on Windows, the missing-manager hint keeps pm2 as the non-winfix alternative", () => {
    expect(() => pickDaemonManager({ oxmgrBin: null, pm2Bin: null, oxmgrVersion: null, isWindows: true })).toThrow("bun add -g pm2");
    expect(() => pickDaemonManager({ oxmgrBin: null, pm2Bin: null, oxmgrVersion: null, isWindows: false })).not.toThrow("pm2 via");
  });
  test("an unavailable explicit manager does not silently fall back", () => {
    expect(() => pickDaemonManager({ oxmgrBin: null, pm2Bin: PM, oxmgrVersion: null, isWindows: false, override: "OXMGR" }))
      .toThrow("RECH_DAEMON_MANAGER=oxmgr");
    expect(() => pickDaemonManager({ oxmgrBin: OX, pm2Bin: null, oxmgrVersion: null, isWindows: false, override: "pm2" }))
      .toThrow("RECH_DAEMON_MANAGER=pm2");
  });

});

describe("compareVersion", () => {
  test("orders major.minor.patch correctly", () => {
    expect(compareVersion("0.4.0", "0.4.0")).toBe(0);
    expect(compareVersion("0.4.1", "0.4.0")).toBeGreaterThan(0);
    expect(compareVersion("0.3.9", "0.4.0")).toBeLessThan(0);
    expect(compareVersion("1.0.0", "0.9.9")).toBeGreaterThan(0);
  });
});

describe("oxmgrInstallCommand", () => {
  test("uses npm for npx even though rechrome runs under Bun", () => {
    expect(oxmgrInstallCommand({ npm_config_user_agent: "npm/11.0.0 node/v22.0.0" })).toEqual(["npm", "i", "-g", "oxmgr"]);
    expect(oxmgrInstallCommand({ npm_execpath: "/usr/lib/node_modules/npm/bin/npm-cli.js" })[0]).toBe("npm");
    expect(oxmgrInstallCommand({ npm_execpath: "C:\\npm\\bin\\npx-cli.js" })[0]).toBe("npm");
  });
  test("uses bun for bunx or direct invocation", () => {
    expect(oxmgrInstallCommand({ npm_config_user_agent: "bun/1.4.2", npm_execpath: "/bin/npm" })).toEqual(["bun", "i", "-g", "oxmgr"]);
    expect(oxmgrInstallCommand({})).toEqual(["bun", "i", "-g", "oxmgr"]);
  });
});

test("a daemon that rechrome.app starts belongs to the app's launchd job", () => {
  const app = "/Users/me/Applications/rechrome.app/Contents/MacOS/rechrome";
  expect(isRechromeApp(42, () => `    1 ${app}\n`)).toBe(true);
  expect(isRechromeApp(42, () => `  777 ${app}\n`)).toBe(false); // started by hand
  expect(isRechromeApp(42, () => "    1 /opt/homebrew/bin/oxmgr\n")).toBe(false);
  expect(isRechromeApp(1, () => `    0 ${app}\n`)).toBe(false);
});
