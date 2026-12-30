// Preloaded in Bun subprocesses of the test runner and the throwaway UI.
// A daemon can outlive a killed runner and recreate its deleted HOME when
// logging a listeners.json change. Only follow the lifetime of a fake home.
import { existsSync, mkdtempSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";

const root = process.env.TEST_RECHROME_ROOT;
if (root && basename(process.argv[1] ?? "") === "rechrome.ts" &&
    (homedir() === root || homedir().startsWith(root + sep))) {
  const running = join(root, ".running");
  // Renaming .running both signals existing children and rejects late starts.
  const marker = mkdtempSync(join(running, "child-"));
  process.once("exit", () => {
    try { rmdirSync(marker); }
    catch { try { rmdirSync(join(root, ".stopping", basename(marker))); } catch {} }
  });
  setInterval(() => { if (!existsSync(running)) process.exit(0); }, 100).unref();
}
