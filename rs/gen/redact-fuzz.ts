// Writes random texts and what redact.ts finds in them, for the ignored test
// `redaction_gate_on_random_texts` of rs/src/corpus.rs:
//
//   bun rs/gen/redact-fuzz.ts <file> <texts> <seed>
//   bun rs/gen/redact-fuzz.ts <file> every <seed>
//   RECHROME_REDACT_FUZZ=<file> cargo test --release --manifest-path rs/Cargo.toml -- --ignored
//
// Every rule gets the same share. The texts are made up; see redact-samples.ts. With
// "every", one text of each rule is changed at up to 80 places in every way there is: each
// ASCII unit and each odd one put there, the unit left out, and doubled. Only the texts
// redact.ts still finds something in are written.
import fs from "node:fs";
import { ODD, pack, Samples } from "./redact-samples.ts";

const [file, count, seedText] = process.argv.slice(2);
const every = count === "every";
if (!file || !every && !(Number(count) > 0)) { console.error("usage: bun rs/gen/redact-fuzz.ts <file> <texts> <seed>"); process.exit(2); }
let seed = (Math.imul(Number(seedText ?? 1), 0x9e3779b1) >>> 0) || 1;
const rand = () => {
  seed ^= seed << 13; seed >>>= 0;
  seed ^= seed >>> 17;
  seed ^= seed << 5; seed >>>= 0;
  return seed / 0x100000000;
};
const samples = new Samples(rand);
const fd = fs.openSync(file, "w");
let found = 0;
let lines: string[] = [];
const write = (text: string, ids: string[]) => {
  if (ids.length) found++;
  lines.push(JSON.stringify([pack(text), ids]));
  if (lines.length === 5000) { fs.writeSync(fd, lines.join("\n") + "\n"); lines = []; }
};
let tried = 0;
if (every) samples.rules.forEach((rule, r) => {
  const text = samples.match(r);
  if (text === undefined) throw new Error(`no text found that ${rule.id} matches`);
  const units = [...Array.from({ length: 0x80 }, (_, u) => String.fromCharCode(u)), ...ODD, "", undefined];
  const step = Math.max(1, text.length / 80);
  for (let p = 0; p < text.length; p += step) {
    const at = Math.floor(p);
    for (const unit of units) {
      const changed = text.slice(0, at) + (unit ?? text[at]! + text[at]!) + text.slice(at + 1);
      tried++;
      if (samples.finds(changed, rule)) write(changed, [rule.id]);
    }
  }
});
for (let i = 0; !every && i < Number(count); i++) {
  const r = i % samples.rules.length;
  let text = samples.match(r) ?? "";
  const how = rand();
  if (how >= 0.15) text = samples.change(text);
  if (how >= 0.6 && how < 0.7) text += samples.change(samples.match(Math.floor(rand() * samples.rules.length)) ?? "");
  if (how >= 0.7 && how < 0.95) text = samples.among(text);
  if (how >= 0.95) text = samples.beside(text);
  tried++;
  write(text, samples.answer(text));
}
if (lines.length) fs.writeSync(fd, lines.join("\n") + "\n");
fs.closeSync(fd);
console.log(`${tried} texts, redact.ts finds something in ${found}`);
