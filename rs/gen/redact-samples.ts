// Texts that try the "could a rule match?" test of the Rust binary (rs/src/redact.rs)
// against redact.ts: for one rule at a time, texts its expression matches and texts that
// just miss it. What redact.ts makes of each is the answer; where it finds something, the
// binary must say "maybe". Used by rs/gen/corpus.ts (a fixed set, in CI) and
// rs/gen/redact-fuzz.ts (as many as asked for).
//
// The first texts come from the expression as js-regex.ts reads it. Were it read too
// narrowly, those alone would not show it, so most texts are changed afterwards without
// regard to the expression: any unit anywhere, units dropped, doubled and moved,
// stopwords put in, entropy taken out.
import { findSecrets, secretRules, type SecretRule } from "../../redact.ts";
import { parse, type Node } from "./js-regex.ts";

export type Random = () => number;

/** Units whose case folding, class or boundary is easy to get wrong. */
export const ODD = ["\u017f", "\u212a", "\u0130", "\u0131", "\u00df", "\u00e9", "\u00b5", "\u0660", "\uff11", "\uff21", "\u00a0", "\u2028", "\u2029", "\ufeff", "\u3000", "\u180e", "\u200b", "\u0085", "\u6f22", "\ud800", "\udc00", "\ud83d\ude00", "\0", "\x7f", "\x1f", "\v", "\f"];
const AROUND = ["", "", " ", "\n", "\r\n", "\"", "'", "`", ";", "a", "Z", "0", "_", "-", ".", "=", ":", ",", "/", "\\n", "\\", "&", "\t", "\u017f", "\u212a", "\u00e9", "\u6f22", "\u2028", "\u00a0", "\ud800"];
const PROSE = ["The ", "page ", "- button \"Save\" [ref=e12]\n", "API ", "keys ", "are ", "listed: ", "Author: Ann\n", "token ", "https://example.com/a-b?x=1 ", "password ", "code ", "2026-12-24 ", "\u30b3\u30fc\u30c9 ", "secret ", "= ", "\n", "you ", "sk ", "s. "];

export class Samples {
  readonly rules = secretRules();
  readonly #trees: Node[];
  readonly #rand: Random;
  constructor(rand: Random) {
    this.#rand = rand;
    this.#trees = this.rules.map(r => parse(r.re));
  }
  #int(n: number): number { return Math.floor(this.#rand() * n); }
  #pick<T>(xs: readonly T[]): T { return xs[this.#int(xs.length)]!; }

  #from(n: Node): string {
    switch (n.t) {
      case "set": {
        // Mostly letters and digits (secrets need entropy), else anything the set has.
        const plain = n.ranges.filter(([a]) => a < 0x7f);
        const usual = plain.filter(([a, b]) => b >= 0x30 && a <= 0x7a);
        const [a, b] = this.#pick(this.#rand() < 0.9 && usual.length ? usual : this.#rand() < 0.7 && plain.length ? plain : n.ranges);
        const low = this.#rand() < 0.95 && b >= 0x20 ? Math.max(a, 0x20) : a;
        const high = Math.max(low, a < 0x7f && this.#rand() < 0.97 ? Math.min(b, 0x7e) : b);
        return String.fromCharCode(low + this.#int(high - low + 1));
      }
      case "seq": return n.items.map(x => this.#from(x)).join("");
      case "alt": return this.#from(this.#pick(n.items));
      case "rep": {
        const more = n.max - n.min;
        const extra = more === 0 || this.#rand() < 0.4 ? 0 : more <= 64 && this.#rand() < 0.2 ? more : this.#int(Math.min(more, this.#rand() < 0.9 ? 12 : 90) + 1);
        return Array.from({ length: n.min + extra }, () => this.#from(n.item)).join("");
      }
      case "group": return this.#from(n.item);
      case "assert": case "look": return "";
    }
  }

  finds(text: string, rule: SecretRule): boolean {
    return findSecrets(text, { rules: [rule] }).length > 0;
  }

  /** A text in which redact.ts finds rule `r`; undefined if none turned up in 400 tries. */
  match(r: number): string | undefined {
    for (let i = 0; i < 400; i++) {
      let text = this.#pick(AROUND) + this.#from(this.#trees[r]!) + this.#pick(AROUND);
      // Some expressions do not hold their rule's keyword.
      const { keywords } = this.rules[r]!;
      if (keywords.length && !keywords.some(k => text.toLowerCase().includes(k))) text = this.#rand() < 0.5 ? `${this.#pick(keywords)} ${text}` : `${text} ${this.#pick(keywords)}`;
      if (this.finds(text, this.rules[r]!)) return text;
    }
    return undefined;
  }

  /** The text with one to three changes. */
  change(text: string): string {
    for (let n = 1 + this.#int(3); n > 0; n--) {
      const at = this.#int(text.length + 1);
      const from = text.slice(0, at), to = text.slice(at), rest = to.slice(1);
      const some = 1 + this.#int(this.#rand() < 0.7 ? 2 : 40);
      switch (this.#int(13)) {
        case 0: text = from + String.fromCharCode(this.#int(0x80)) + rest; break;
        case 1: text = from + this.#pick(ODD) + rest; break;
        case 2: text = from + this.#pick(AROUND) + to; break;
        case 3: text = from + to.slice(some); break;
        case 4: text = from + to.slice(0, some) + to; break;
        case 5: text = from + (to[0] === to[0]?.toUpperCase() ? to[0]?.toLowerCase() ?? "" : to[0]!.toUpperCase()) + rest; break;
        case 6: text = this.#rand() < 0.5 ? text.toUpperCase() : text.toLowerCase(); break;
        case 7: text = from + this.#pick(["\n", "\r", "\r\n", " ", "\t", "\u2028"]) + to; break;
        case 8: text = from + (/[ks]/i.test(to[0] ?? "") ? { k: "\u212a", s: "\u017f" }[to[0]!.toLowerCase()]! : to[0] ?? "") + rest; break;
        case 9: text = to + from; break;
        case 11: text = from + this.#pick(this.#pick(this.rules).stop) + to; break;
        case 12: text = from + (to[0] ?? "a").repeat(some) + to.slice(some); break;
        case 10: text = from + String.fromCharCode(this.#int(0x10000)) + rest; break;
      }
    }
    return text;
  }

  /** The text among ordinary words. */
  among(text: string): string {
    const prose = (n: number) => Array.from({ length: this.#int(n) }, () => this.#pick(PROSE)).join("");
    return prose(12) + text + prose(12);
  }

  /** The text beside, or cut by, a run of base64 characters near the length redact.ts skips. */
  beside(text: string): string {
    const run = this.#pick(["A", "QUJD", "0", "-", "="]).repeat(4096).slice(0, 4096 + this.#pick([-1, 0, 0, 0]) - this.#int(2));
    const full = this.#rand() < 0.8 ? run.padEnd(4096 + this.#int(3), "A") : run;
    const at = this.#pick([0, text.length, this.#int(text.length + 1)]);
    return text.slice(0, at) + this.#pick(["", "", " ", "\n", "."]) + full + this.#pick(["", "", " ", "\n", "."]) + text.slice(at);
  }

  /** The ids of all rules that find something in the text. */
  answer(text: string): string[] {
    return [...new Set(findSecrets(text).map(h => h.id))].sort();
  }
}

export type Packed = (string | [string, number])[];
/** The text in short pieces, a long run of one piece as [piece, times]: no made-up token
 *  stands whole in the file, where a secret scanner would take it for a real one. */
export function pack(text: string): Packed {
  const out: Packed = [];
  for (let at = 0; at < text.length;) {
    const run = /^([\s\S]{1,4}?)\1{99,}/.exec(text.slice(at, at + 8192));
    if (run) { out.push([run[1]!, run[0].length / run[1]!.length]); at += run[0].length; continue; }
    out.push(text.slice(at, at + 7));
    at += 7;
  }
  return out;
}
