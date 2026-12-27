// Builds the tray icon and the settings window for people who have rechrome from npm (see ../desktop-apps.ts). Run by
// .github/workflows/desktop.yml:
//   hash                   what the programs are built from, as one hash; "same" when desktop-apps.json has it already
//   build <folder>         builds both for each processor of this system, gzipped
//   manifest <tag> <folder>  writes desktop-apps.json for the files in the folder
//   check                  downloads every file of desktop-apps.json as `rech ui` would
import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { APP_NAMES, desktopApps, fetchApp, type AppName, type DesktopApps } from "../desktop-apps.ts";

const ROOT = join(import.meta.dir, "..");
export const TARGETS = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
} as const;
const APPS = Object.keys(APP_NAMES) as AppName[];
const CRATES: Record<AppName, { folder: string; flags: string[] }> = {
  "rechrome-tray": { folder: "tray", flags: [] },
  "rechrome-settings": { folder: "ui/src-tauri", flags: ["--features", "custom-protocol"] },
};
/** What the programs are built from. The paths in desktop.yml have to name the same. */
export const SOURCES = ["tray", "ui", "admin-client.ts", "rtc-channel.ts", "e2e.ts", "token.ts", "peer-version.ts", "scripts/desktop-apps.ts", ".github/workflows/desktop.yml"];

export const assetName = (app: AppName, platform: string) => `${app}-${platform}${platform.startsWith("win32") ? ".exe" : ""}.gz`;

/** Of the committed files (their names and git's hashes), so line endings don't matter. */
export function sourceHash(): string {
  const list = Bun.spawnSync(["git", "ls-files", "-s", "--", ...SOURCES], { cwd: ROOT });
  if (!list.success || !list.stdout.length) throw new Error("git doesn't list the sources");
  return createHash("sha256").update(list.stdout).digest("hex");
}

/** Every program for every platform has to be there: half a set would leave some people without. */
export function manifest(tag: string, folder: string, source: string): DesktopApps {
  if (!/^desktop-[0-9a-z.-]+$/.test(tag)) throw new Error(`Not a tag for the desktop apps: ${tag}`);
  const files: DesktopApps["files"] = {};
  for (const platform of Object.keys(TARGETS)) for (const app of APPS) {
    const asset = assetName(app, platform);
    const packed = readFileSync(join(folder, asset));
    (files[platform] ??= {})[app] = { asset, sha256: createHash("sha256").update(packed).digest("hex"), size: packed.length };
  }
  return { tag, source, files };
}

function run(...command: string[]): string {
  console.log(`$ ${command.join(" ")}`);
  const env = {
    ...process.env,
    MACOSX_DEPLOYMENT_TARGET: "11.0",
    // Else the programs need vcruntime140.dll, which a new Windows doesn't have.
    ...(process.platform === "win32" ? { RUSTFLAGS: "-C target-feature=+crt-static" } : {}),
  };
  const done = Bun.spawnSync(command, { cwd: ROOT, env, stdout: "pipe", stderr: "inherit" });
  const output = done.stdout.toString();
  if (output) console.log(output.trimEnd());
  if (!done.success) throw new Error(`${command[0]} failed (exit code ${done.exitCode})`);
  return output;
}

function build(folder: string): void {
  mkdirSync(folder, { recursive: true });
  run(process.execPath, "run", "ui:build");
  for (const [platform, target] of Object.entries(TARGETS)) {
    if (!platform.startsWith(process.platform)) continue;
    run("rustup", "target", "add", target);
    for (const app of APPS) {
      const crate = CRATES[app];
      run("cargo", "build", "--locked", "--release", "--target", target, "--manifest-path", `${crate.folder}/Cargo.toml`, "--target-dir", `${crate.folder}/target`, ...crate.flags);
      const program = join(ROOT, crate.folder, "target", target, "release", platform.startsWith("win32") ? `${app}.exe` : app);
      if (process.platform === "darwin") {
        // The linker signs what it makes for Apple's processors, and stripping may break that. Those start nothing unsigned.
        run("codesign", "--force", "--sign", "-", program);
        run("codesign", "--verify", "--strict", "--verbose", program);
        const processor = platform.endsWith("arm64") ? "arm64" : "x86_64";
        if (run("lipo", "-archs", program).trim() !== processor) throw new Error(`${program} isn't for ${processor}`);
      }
      writeFileSync(join(folder, assetName(app, platform)), Bun.gzipSync(readFileSync(program), { level: 9 }));
    }
  }
}

async function check(): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "rech-desktop-apps-"));
  try {
    for (const platform of Object.keys(TARGETS)) for (const app of APPS)
      if (!existsSync(await fetchApp(app, join(folder, platform), { platform }))) throw new Error(`${app} for ${platform} isn't there`);
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [command, first, second] = process.argv.slice(2);
  if (command === "hash") console.log(sourceHash() === desktopApps.source ? "same" : sourceHash());
  else if (command === "build" && first) build(resolve(first));
  else if (command === "manifest" && first && second) writeFileSync(join(ROOT, "desktop-apps.json"), JSON.stringify(manifest(first, resolve(second), sourceHash()), null, 2) + "\n");
  else if (command === "check") await check();
  else throw new Error("Usage: bun scripts/desktop-apps.ts hash | build <folder> | manifest <tag> <folder> | check");
}
