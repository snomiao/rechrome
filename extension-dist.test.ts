import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncExtensionDist } from "./rechrome.ts";

test("setup repairs changed and missing assets even with an identical manifest", () => {
  const root = mkdtempSync(join(tmpdir(), "rech-dist-"));
  try {
    const src = join(root, "bundle"), dest = join(root, "installed");
    const worker = "lib/background.mjs";
    mkdirSync(join(src, "lib"), { recursive: true });
    writeFileSync(join(src, "manifest.json"), '{"version":"0.2.2"}');
    writeFileSync(join(src, worker), "old");
    syncExtensionDist(src, dest);
    writeFileSync(join(src, worker), "new");
    syncExtensionDist(src, dest);
    expect(readFileSync(join(dest, worker), "utf8")).toBe("new");
    unlinkSync(join(dest, worker));
    syncExtensionDist(src, dest);
    expect(readFileSync(join(dest, worker), "utf8")).toBe("new");
    const before = statSync(join(dest, worker), { bigint: true }).ctimeNs;
    syncExtensionDist(src, dest);
    expect(statSync(join(dest, worker), { bigint: true }).ctimeNs).toBe(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
