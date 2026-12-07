// The redaction of rech's Rust binary, done by the same redact.ts that rechrome.ts uses.
//
// rechrome.ts runs every command's stdout and stderr through redact() (its `scrub`). The
// binary does that without bun when no rule can match the text, and otherwise starts
//   bun --no-env-file redact-stdio.ts
// in this directory, writes a JSON array of strings to stdin and reads the same array,
// each string as `scrub` leaves it, from stdout. An exception in redact() keeps the string,
// as in rechrome.ts: missing rules must not swallow output.
import { redact } from "./redact.ts";

const scrub = (s: string) => {
  if (!s) return s;
  try { return redact(s).text; } catch { return s; }
};

const input: unknown = JSON.parse(await Bun.stdin.text());
if (!Array.isArray(input) || input.some(s => typeof s !== "string")) process.exit(2);
process.stdout.write(JSON.stringify((input as string[]).map(scrub)));
