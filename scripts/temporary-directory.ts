import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A killed process can't run finally or exit hooks. Keep the directory in a
// separate process until the IPC channel closes, even if the parent crashes.
// The helper creates the directory itself. It never accepts a path to delete,
// searches the temp folder or has to guess whether a PID is still in use.
export function temporaryDirectory(prefix: "rt-" | "rech-ui-dev-"): Promise<string> {
  return new Promise((resolve, reject) => {
    const owner = Bun.spawn([process.execPath, "--no-env-file", import.meta.path, prefix], {
      detached: true, windowsHide: true, stdin: "ignore", stdout: "ignore", stderr: "inherit",
      ipc(path) {
        owner.unref(); // the helper must not keep its parent alive
        resolve(path as string);
      },
      onExit() { reject(new Error("Temporary directory helper exited before it was ready")); },
    });
  });
}

// A test of inaccessible Chrome data can die before it undoes chmod(0).
// Only visit actual directories left after a failed removal, never symlinks
// (many fixtures link node_modules back to the checkout).
function unlockTestFolders(dir: string) {
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) return;
  if ((stat.mode & 0o777) === 0) chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (entry.isDirectory()) unlockTestFolders(join(dir, entry.name));
}

if (import.meta.main) {
  const prefix = process.argv[2];
  if (!process.send || !process.connected || (prefix !== "rt-" && prefix !== "rech-ui-dev-"))
    throw new Error("Expected an IPC parent and a temporary directory prefix");
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    await new Promise<void>(resolve => {
      process.once("disconnect", resolve);
      process.send!(dir);
    });
  } finally {
    const remove = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    try { remove(); }
    catch (error) {
      if (prefix !== "rt-" || process.platform === "win32") throw error;
      unlockTestFolders(dir);
      remove();
    }
  }
}
