// What a process started from here may take from the current directory's files.
//
// bun puts the .env files of the current directory into process.env, and rechrome.ts adds the
// .env.local files above it. updates.mjs tells those values from the user's own; this file uses it
// for the other packages rech installs, and for the options bun and node read when they start.
// Import it before anything loads a settings file into process.env.
import { readFileSync } from "node:fs";
import { childEnv, updateEnv } from "./updates.mjs";

/**
 * The environment to install a package with: the user's own registry, proxy, certificate and
 * package manager settings, and nothing else of this process's. Start the install outside the
 * current directory too, whose .npmrc and bunfig.toml count otherwise. Throws where a setting may
 * be a file's.
 */
export function installEnv() {
  const { env, blocked } = updateEnv();
  if (blocked) throw new Error(`nothing is installed with settings that may be this directory's (${blocked}); run it from another directory`);
  return childEnv(env);
}

const OPTIONS = ["BUN_OPTIONS", "NODE_OPTIONS"];

// The user's own values. Linux keeps the environment this process was started with; elsewhere an
// option that one of the files bun loads names counts as the file's.
const own = (() => {
  if (process.platform === "linux") {
    try {
      return new Map(readFileSync("/proc/self/environ", "utf8").split("\0").map(entry => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
    } catch {}
  }
  const text = ["", ".development", ".production", ".test"].flatMap(mode => [`.env${mode}`, `.env${mode}.local`]).map(name => {
    try { return readFileSync(name, "latin1"); } catch { return ""; }
  }).join("\n");
  return new Map(OPTIONS.filter(name => process.env[name] !== undefined && !text.includes(name)).map(name => [name, process.env[name]]));
})();

/** A copy of `env` with only the user's own BUN_OPTIONS and NODE_OPTIONS: for a process that outlives this command. */
export function ownOptions(env = process.env) {
  const kept = { ...env };
  for (const name of OPTIONS) {
    if (own.has(name)) kept[name] = own.get(name);
    else delete kept[name];
  }
  return kept;
}
