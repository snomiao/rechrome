import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Like a serve child reloading listeners.json, this keeps recreating
// its log directory if the runner disappears. Bound it even on failure.
const writer = `
  import { mkdirSync, writeFileSync } from "node:fs";
  import { join } from "node:path";
  const home = process.env.HOME;
  process.on("exit", code => writeFileSync(process.env.READY + ".done", String(code)));
  setInterval(() => mkdirSync(join(home, ".rechrome", "logs"), { recursive: true }), 50);
  setTimeout(() => process.exit(1), 3_000);
  writeFileSync(process.env.READY, home);
`;

// Exercise the same preload as a single-file `bun test`. The outer directory stands
// for a user's temp folder. Nothing in it belongs to the child except its new root.
const fixture = `
  import { test } from "bun:test";
  import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, symlinkSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  const { SCENARIO, READY, NEIGHBOUR } = process.env;
  test("temp fixture", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rech-updates-"));
    writeFileSync(join(dir, ".env.local"), "fixture");
    symlinkSync(NEIGHBOUR, join(dir, "node_modules"), "junction");
    if (SCENARIO === "kill" && process.platform !== "win32") {
      // setup-access.test.ts simulates a profile that the test cannot read.
      const locked = join(dir, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "file"), "fixture");
      // The SQLite fixture can also die with a read-only profile.
      const profile = join(locked, "profile");
      mkdirSync(profile);
      writeFileSync(join(profile, "LocalStorage"), "fixture");
      chmodSync(profile, 0o555);
      chmodSync(locked, 0);
    }
    if (SCENARIO === "writer") {
      const script = join(dir, "rechrome.ts");
      writeFileSync(script, ${JSON.stringify(writer)});
      await Bun.spawn([process.execPath, script, "serve"], {
        cwd: dir, env: { ...process.env, HOME: dir, USERPROFILE: dir },
        stdin: "ignore", stdout: "ignore", stderr: "ignore",
      }).exited;
      return;
    }
    writeFileSync(READY, dir);
    if (SCENARIO === "exit") process.exit(17);
    if (SCENARIO === "fail") throw new Error("fixture failure");
    if (SCENARIO === "timeout" || SCENARIO === "kill") await Bun.sleep(30_000);
  }, SCENARIO === "timeout" ? 50 : 60_000);
`;

async function until(check: () => boolean) {
  for (const deadline = Date.now() + 5000; !check() && Date.now() < deadline;) await Bun.sleep(25);
  expect(check()).toBe(true);
}

for (const scenario of ["pass", "fail", "timeout", "exit", "kill", "writer"]) {
  test(`a test run cleans up its own temp directory on ${scenario}`, async () => {
    const outer = mkdtempSync(join(tmpdir(), "run-"));
    const parent = join(outer, "tmp"), neighbour = join(parent, "rech-updates-existing");
    const file = join(outer, "fixture.test.ts"), ready = join(outer, "ready");
    mkdirSync(neighbour, { recursive: true });
    writeFileSync(join(neighbour, ".env.local"), "keep");
    writeFileSync(file, fixture);
    const child = Bun.spawn([process.execPath, "--no-env-file", "test", file], {
      cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "ignore",
      env: { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent, READY: ready, NEIGHBOUR: neighbour, SCENARIO: scenario },
    });
    try {
      if (scenario === "kill" || scenario === "writer") {
        await until(() => existsSync(ready));
        child.kill("SIGKILL");
      }
      const code = await child.exited;
      expect(code === 0).toBe(scenario === "pass");
      const root = dirname(readFileSync(ready, "utf8"));
      expect(dirname(root)).toBe(parent);
      if (scenario === "writer") {
        await until(() => existsSync(ready + ".done"));
        expect(readFileSync(ready + ".done", "utf8")).toBe("0");
      }
      await until(() => !existsSync(root));
      expect(readdirSync(parent)).toEqual(["rech-updates-existing"]);
      expect(readFileSync(join(neighbour, ".env.local"), "utf8")).toBe("keep");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (existsSync(ready)) {
        const locked = join(readFileSync(ready, "utf8"), "locked");
        if (existsSync(locked)) chmodSync(locked, 0o700);
        if (existsSync(join(locked, "profile"))) chmodSync(join(locked, "profile"), 0o700);
      }
      rmSync(outer, { recursive: true, force: true });
    }
  }, 15_000);
}
