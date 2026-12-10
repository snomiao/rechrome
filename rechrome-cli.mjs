#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { onStart, packageRoot, upgrade, versionAt } from "./updates.mjs";

// Updates (README "Updates"): a registry check in the background at most once a day, and a
// global install updates itself. `rech upgrade` checks and reports for itself.
if (process.argv[2]?.toLowerCase() !== "upgrade") onStart({ pkg: "rechrome", tool: "rechrome", from: import.meta.url, level: "auto" });

if (process.versions.bun) {
  const { runRechromeCli } = await import("./rechrome.ts");
  await runRechromeCli();
} else {
  const args = process.argv.slice(2);
  const cmd = args[0]?.toLowerCase();
  if (cmd === "--version") {
    const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
    console.log(manifest.version);
  } else if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    // The pack step renders the same help that the Bun CLI serves.
    process.stdout.write(readFileSync(new URL("./cli-help.txt", import.meta.url)));
  } else if (cmd === "upgrade") {
    if (args.some(arg => arg === "--help" || arg === "-h")) console.log("Usage: rech upgrade [--check] [--to <version>]");
    else {
      const root = packageRoot(import.meta.url, "rechrome");
      process.exitCode = await upgrade({ pkg: "rechrome", tool: "rechrome", current: versionAt(root), root, args: args.slice(1) });
    }
  } else {
    let usage;
    if (args.includes("paste") && args.some(arg => arg === "--help" || arg === "-h")) {
      const { pasteHelp } = await import("./editor-input.js");
      usage = pasteHelp(args);
    }
    if (usage) console.log(usage);
    else {
      console.error("This rechrome command requires Bun. Install it from https://bun.sh.");
      process.exitCode = 127;
    }
  }
}
