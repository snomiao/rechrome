// Writes rs/src/redact_gen.rs from redact.ts and secret-rules/gitleaks.toml:
//
//   bun rs/gen/redact-gate.ts           write the file
//   bun rs/gen/redact-gate.ts --check   fail unless the file is what redact.ts says
//
// The binary passes a command's output through unchanged only where no rule of
// redact.ts can fire (rs/src/redact.rs), and asks redact-stdio.ts otherwise. This
// writes, for each rule, its keywords and its expression in a form redact.rs can
// test. The Rust test may say "maybe" where redact.ts finds nothing, never the
// reverse, so everything left out here only widens it:
// - a repetition that may go on for much longer than its minimum has no maximum;
// - what may match nothing at the start of a rule, or at its end, is dropped
//   (the rest still matches, at a later start or an earlier end);
// - a lookaround of more than one unit counts as met;
// - of the filters on a match only those on the secret are used that are its entropy,
//   its stopwords and allowlists of the form ^[...]+$, and only for a rule whose
//   secret is a group every match goes through;
// - a rule js-regex.ts cannot read keeps the keyword test alone.
//
// How redact.ts applies the rules (keywords, entropy, allowlists, the long runs it
// skips) is written by hand in redact.rs. LOGIC is the hash of that part of
// redact.ts: when it changes, this script stops until redact.rs has been read
// against the new code and LOGIC set to the new hash.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { secretRules, type SecretRule } from "../../redact.ts";
import { minLength, parse, type Node, type Range } from "./js-regex.ts";

const LOGIC = "1273e169cc3b82065266c54e8e00f48b70a54efd863175380febf5a0ebffb4e9";

/** Beyond this many optional repeats, "at most" is dropped. */
const EXPAND = 64;

const out = path.join(import.meta.dir, "..", "src", "redact_gen.rs");
const source = fs.readFileSync(path.join(import.meta.dir, "..", "..", "redact.ts"), "utf8").replace(/\r\n/g, "\n");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const logicAt = source.indexOf("\nfunction shannon(");
if (logicAt < 0) throw new Error("redact.ts no longer has function shannon");
const logic = sha256(source.slice(logicAt));
if (logic !== LOGIC) {
  console.error(`redact.ts applies its rules differently from what rs/src/redact.rs was written for (everything from function shannon on). Read redact.rs against it, then set LOGIC in rs/gen/redact-gate.ts to ${logic}`);
  process.exit(1);
}

const setNames = new Map<string, string>();
const setText: string[] = [];
const hex = (n: number) => `0x${n.toString(16).toUpperCase()}`;
function setName(ranges: Range[], src: string): string {
  const key = JSON.stringify(ranges);
  let name = setNames.get(key);
  if (!name) {
    name = `S${setNames.size}`;
    setNames.set(key, name);
    let ascii = 0n;
    const rest: Range[] = [];
    for (const [a, b] of ranges) {
      for (let u = a; u <= Math.min(b, 0x7f); u++) ascii |= 1n << BigInt(u);
      if (b >= 0x80) rest.push([Math.max(a, 0x80), b]);
    }
    setText.push(`static ${name}: Set = Set { ascii: 0x${ascii.toString(16).toUpperCase()}, rest: &[${rest.map(([a, b]) => `(${hex(a)}, ${hex(b)})`).join(", ")}] }; // ${src.replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)}`);
  }
  return name;
}

const stopNames = new Map<string, string>();
const stopText: string[] = [];
function stopName(words: string[]): string {
  // One that is not in small ASCII letters is left out: fewer stopwords only ask more often.
  const list = [...new Set(words)].filter(w => /^[\x20-\x7e]+$/.test(w) && w === w.toLowerCase()).sort();
  const key = list.join("\n");
  let name = stopNames.get(key);
  if (!name) {
    name = `STOP${stopNames.size}`;
    stopNames.set(key, name);
    const lines: string[] = [];
    for (const w of list) {
      const q = JSON.stringify(w);
      if (!lines.length || lines[lines.length - 1]!.length + q.length > 110) lines.push("   ");
      lines[lines.length - 1] += ` ${q},`;
    }
    stopText.push(`static ${name}: &[&str] = &[\n${lines.join("\n")}\n];`);
  }
  return name;
}

/** A single printable character, or an ASCII letter in both cases; undefined for any other set. */
function letter(n: Node): { ch: string; ci: boolean } | undefined {
  if (n.t !== "set") return undefined;
  const [first] = n.ranges;
  if (n.ranges.length === 1 && first![0] === first![1] && first![0] >= 0x3041 && first![0] <= 0x9fff) return { ch: String.fromCharCode(first![0]), ci: false };
  const units = n.ranges.flatMap(([a, b]) => b - a > 1 ? [-1, -1, -1] : a === b ? [a] : [a, b]);
  if (units.some(u => u < 0x20 || u > 0x7e)) return undefined;
  const chars = units.map(u => String.fromCharCode(u));
  if (chars.length === 1) return { ch: chars[0]!, ci: false };
  if (chars.length === 2 && /[A-Z]/.test(chars[0]!) && chars[0]!.toLowerCase() === chars[1]) return { ch: chars[1]!, ci: true };
  return undefined;
}

const flat = (n: Node): Node[] => n.t === "seq" ? n.items.flatMap(flat) : n.t === "group" ? flat(n.item) : [n];

/** Without what may match nothing at one end. */
function strip(items: Node[], end: "start" | "end"): Node[] {
  items = [...items];
  while (items.length) {
    const i = end === "start" ? 0 : items.length - 1;
    const n = items[i]!;
    if (n.t === "rep" && n.min === 0) { items.splice(i, 1); continue; }
    if (n.t === "rep" && n.max > n.min) items[i] = { ...n, max: n.min };
    else if (n.t === "alt") items[i] = { t: "alt", items: n.items.map(x => ({ t: "seq", items: strip(flat(x), end) }) as Node) };
    break;
  }
  return items;
}

function rust(items: Node[]): string {
  const parts: string[] = [];
  let text = "", ci: boolean | undefined;
  const flush = () => { if (text) parts.push(`${ci ? "Ci" : "Lit"}(${JSON.stringify(text)})`); text = ""; ci = undefined; };
  for (const n of items) {
    const l = letter(n);
    if (l) {
      // A character that is no letter is the same in both.
      const either = !l.ci && !/[A-Za-z]/.test(l.ch);
      if (ci !== undefined && !either && ci !== l.ci) flush();
      if (!either || ci === undefined) ci = either ? (text ? ci : undefined) : l.ci;
      text += l.ch;
      continue;
    }
    flush();
    switch (n.t) {
      case "set": parts.push(`One(&${setName(n.ranges, n.src)})`); break;
      case "alt": parts.push(`Alt(&[${n.items.map(x => rust(flat(x))).join(", ")}])`); break;
      case "rep": parts.push(`Rep(&${rust(flat(n.item))}, ${n.min}, ${n.max - n.min > EXPAND ? "MANY" : n.max})`); break;
      case "assert": parts.push({ start: "Start", end: "End", word: "Word", notword: "NotWord" }[n.kind]); break;
      case "look": {
        const [one, ...more] = flat(n.item);
        if (one?.t === "set" && !more.length) parts.push(`${n.ahead ? "Next" : "Prev"}(&${setName(one.ranges, one.src)}, ${!n.negative})`);
        break;
      }
      default: throw new Error(`not flat: ${n.t}`);
    }
  }
  flush();
  return parts.length === 1 ? parts[0]! : `Seq(&[${parts.join(", ")}])`;
}

/** Where the secret of every match is the same group, outside any alternative or
 *  repetition and never empty: what stands before it, in it and after it. */
function aroundSecret(r: SecretRule, tree: Node): [Node[], Node[], Node[]] | undefined {
  const walk = (n: Node): Node[] => n.t === "seq" ? n.items.flatMap(walk) : n.t === "group" && n.index === 0 ? walk(n.item) : [n];
  const top = walk(tree);
  // redact.ts takes the group the rule names, else the first that matched something: the
  // first one, where it always does.
  const at = top.findIndex(n => n.t === "group" && n.index === (r.group ?? 1));
  if (at < 0 || minLength(top[at]!) < 1) return undefined;
  return [top.slice(0, at).flatMap(flat), flat(top[at]!), top.slice(at + 1).flatMap(flat)];
}

const keywords = [...new Set(secretRules().flatMap(r => r.keywords))].sort();
const odd = keywords.filter(k => !/^[\x20-\x7e]+$/.test(k) || k !== k.toLowerCase());
if (odd.length) throw new Error(`keywords that are empty, not ASCII or not in small letters: ${odd.join(", ")}`);

const keywordOnly: string[] = [];
let filtered = 0;
const rules = secretRules().map(r => {
  const head = `id: ${JSON.stringify(r.id)}, keywords: &[${r.keywords.map(k => keywords.indexOf(k)).join(", ")}]`;
  try {
    const tree = parse(r.re);
    if (minLength(tree) < 1) throw new Error("it can match nothing at all");
    const entropy = r.entropy ?? 0;
    const outside = r.allow.flatMap(a => {
      try {
        const [start, rep, end, ...more] = flat(parse(a));
        return start?.t === "assert" && start.kind === "start" && rep?.t === "rep" && rep.item.t === "set" && rep.min <= 1 && rep.max === Infinity
          && end?.t === "assert" && end.kind === "end" && !more.length ? [setName(rep.item.ranges, rep.item.src)] : [];
      } catch { return []; }
    });
    const parts = entropy || outside.length ? aroundSecret(r, tree) : undefined;
    if (!parts) return `    Rule { ${head}, test: Test::Matches(${rust(strip(strip(flat(tree), "start"), "end"))}) },`;
    filtered++;
    const [before, secret, after] = parts;
    return `    Rule { ${head}, test: Test::Secret { before: ${rust(strip(before, "start"))}, secret: ${rust(secret)}, after: ${rust(strip(after, "end"))}, entropy: ${Number.isInteger(entropy) ? entropy.toFixed(1) : entropy}, not_all: &[${outside.map(s => `&${s}`).join(", ")}], stop: ${stopName(r.stop)} } },`;
  } catch (e) {
    keywordOnly.push(`${r.id}: ${(e as Error).message}`);
    return `    Rule { ${head}, test: Test::KeywordOnly },`;
  }
});

const text = `// Generated by rs/gen/redact-gate.ts from redact.ts and secret-rules/gitleaks.toml. Do not edit.
// redact.ts: sha256 ${sha256(source)}

use crate::redact::Node::{Alt, Ci, End, Lit, Next, NotWord, One, Prev, Rep, Seq, Start, Word};
use crate::redact::{Rule, Set, Test, MANY};

/// The keywords of all rules, in small ASCII letters.
pub const KEYWORDS: &[&str] = &[
${keywords.map(k => `    ${JSON.stringify(k)},`).join("\n")}
];

${setText.join("\n")}

// Stopwords of the secrets.
${stopText.join("\n")}

/// The rules in redact.ts's order; \`keywords\` are places in KEYWORDS.
pub static RULES: &[Rule] = &[
${rules.join("\n")}
];
`.replace(/^use crate::redact::Node::\{(.*)\};$/m, (_, names: string) => {
  const body = rules.join("\n");
  return `use crate::redact::Node::{${names.split(", ").filter(n => new RegExp(`\\b${n}\\b`).test(body)).join(", ")}};`;
});
const summary = `${rules.length} rules, ${filtered} whose secrets are looked at, ${keywordOnly.length} by keyword only${keywordOnly.map(k => `\n  ${k}`).join("")}`;
if (process.argv.includes("--check")) {
  const now = fs.existsSync(out) ? fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") : "";
  if (now !== text) {
    console.error("rs/src/redact_gen.rs is not what redact.ts and gitleaks.toml say: run bun rs/gen/redact-gate.ts, then bun rs/gen/corpus.ts and cargo test");
    process.exit(1);
  }
  console.log(`rs/src/redact_gen.rs matches redact.ts (${summary})`);
} else {
  fs.writeFileSync(out, text);
  console.log(`wrote ${out}: ${summary}`);
}
