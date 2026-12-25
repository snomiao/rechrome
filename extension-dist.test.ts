import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installExtensionDist } from "./rechrome.ts";

const manifest = (version: string) => JSON.stringify({ name: "Test Extension", version });

test("setup repairs changed and missing extension files even with an identical manifest, and says when to reload", () => {
  const root = mkdtempSync(join(tmpdir(), "rech-dist-"));
  try {
    const src = join(root, "bundle"), dest = join(root, "installed");
    const worker = "lib/background.mjs";
    mkdirSync(join(src, "lib"), { recursive: true });
    writeFileSync(join(src, "manifest.json"), manifest("0.2.2"));
    writeFileSync(join(src, worker), "old");
    expect(installExtensionDist(src, dest)).toBeUndefined(); // Chrome has yet to load it
    writeFileSync(join(dest, "chrome-made-this"), "keep");

    writeFileSync(join(src, worker), "new");
    const note = installExtensionDist(src, dest);
    expect(readFileSync(join(dest, worker), "utf8")).toBe("new");
    expect(note).toContain("still 0.2.2");
    expect(note).toContain('Reload "Test Extension" at chrome://extensions');

    unlinkSync(join(dest, worker));
    expect(installExtensionDist(src, dest)).toContain("Reload");
    expect(readFileSync(join(dest, worker), "utf8")).toBe("new");

    const before = statSync(join(dest, worker), { bigint: true }).ctimeNs;
    expect(installExtensionDist(src, dest)).toBeUndefined();
    expect(statSync(join(dest, worker), { bigint: true }).ctimeNs).toBe(before);

    writeFileSync(join(src, "manifest.json"), manifest("0.2.4"));
    expect(installExtensionDist(src, dest)).toContain("0.2.2 → 0.2.4");
    expect(readFileSync(join(dest, "chrome-made-this"), "utf8")).toBe("keep");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the CLI prints the reload note when it replaces files of an installed extension", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-dist-cli-"));
  try {
    const installed = join(home, ".rechrome", "extension");
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, "manifest.json"), manifest("0.0.1"));
    // provision-profile refreshes the same folder as setup. Without a Chromium to be found it stops right after.
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "provision-profile", "qa", "--experimental"], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PLAYWRIGHT_BROWSERS_PATH: join(home, "none"), RECHROME_URL: "", RECH_NO_CLIENT_DAEMON: "1", NO_UPDATE_NOTIFIER: "1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(stderr).toContain("Chrome for Testing not found");
    expect(code).not.toBe(0);
    expect(stdout).toContain('Extension files updated (0.0.1 → ');
    expect(stdout).toContain("chrome://extensions");
    expect(existsSync(join(installed, "lib", "background.mjs"))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
