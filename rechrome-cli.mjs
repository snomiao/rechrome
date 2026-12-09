#!/usr/bin/env bun
import { readFileSync } from "node:fs";

if (process.versions.bun) {
  const { runRechromeCli } = await import("./rechrome.ts");
  await runRechromeCli();
} else {
  const cmd = process.argv[2]?.toLowerCase();
  if (cmd === "--version") {
    const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
    console.log(manifest.version);
  } else if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    // The pack step renders the same help that the Bun CLI serves.
    process.stdout.write(readFileSync(new URL("./cli-help.txt", import.meta.url)));
  } else {
    console.error("This rechrome command requires Bun. Install it from https://bun.sh.");
    process.exitCode = 127;
  }
}
