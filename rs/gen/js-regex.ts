// Reads the JavaScript regular expressions of redact.ts for rs/gen/redact-gate.ts (which
// writes them as Rust) and rs/gen/redact-samples.ts (which makes texts they match).
//
// It knows the syntax those rules use and throws at anything else. What one unit of text
// matches (a letter under /i, \s, \w, a class, a dot) is never worked out here: the
// JavaScript engine is asked about each of the 65,536 UTF-16 code units.

export type Range = [number, number];
export type Node =
  | { t: "set"; src: string; ranges: Range[] }
  | { t: "seq"; items: Node[] }
  | { t: "alt"; items: Node[] }
  | { t: "rep"; item: Node; min: number; max: number; lazy: boolean; src: string }
  | { t: "group"; index: number; open: string; item: Node } // index 0: not a capture
  | { t: "assert"; kind: "start" | "end" | "word" | "notword"; src: string }
  | { t: "look"; ahead: boolean; negative: boolean; item: Node; open: string };

const sets = new Map<string, Range[]>();
/** The code units one atom matches under these flags, as the engine says. */
export function unitsOf(atom: string, flags: string): Range[] {
  const key = `${flags}/${atom}`;
  const known = sets.get(key);
  if (known) return known;
  const re = new RegExp(`^(?:${atom})$`, flags);
  const out: Range[] = [];
  for (let u = 0; u <= 0xffff; u++) {
    if (!re.test(String.fromCharCode(u))) continue;
    const last = out[out.length - 1];
    if (last && last[1] === u - 1) last[1] = u;
    else out.push([u, u]);
  }
  sets.set(key, out);
  return out;
}

/** The expression as a tree. Throws where it holds something this reader does not know. */
export function parse(re: RegExp): Node {
  const source = re.source;
  if (/[^gdis]/.test(re.flags)) throw new Error(`flags ${re.flags}`);
  let at = 0;
  let captures = 0;
  const fail = (what: string): never => { throw new Error(`${what} at ${at} of /${source}/`); };
  type Flags = { i: boolean; s: boolean };
  const set = (src: string, f: Flags): Node => ({ t: "set", src, ranges: unitsOf(src, `${f.i ? "i" : ""}${f.s ? "s" : ""}`) });

  const alternatives = (f: Flags): Node => {
    const items = [sequence(f)];
    while (source[at] === "|") { at++; items.push(sequence(f)); }
    return items.length === 1 ? items[0]! : { t: "alt", items };
  };
  const sequence = (f: Flags): Node => {
    const items: Node[] = [];
    while (at < source.length && source[at] !== "|" && source[at] !== ")") {
      const node = atom(f);
      const q = /^(?:[*+?]|\{(\d+)(,(\d*))?\})(\??)/.exec(source.slice(at));
      if (!q) { items.push(node); continue; }
      if (node.t === "assert" || node.t === "look") fail("a quantified assertion");
      at += q[0].length;
      const [min, max] = q[0][0] === "*" ? [0, Infinity] : q[0][0] === "+" ? [1, Infinity] : q[0][0] === "?" ? [0, 1]
        : [Number(q[1]), q[2] === undefined ? Number(q[1]) : q[3] ? Number(q[3]) : Infinity];
      items.push({ t: "rep", item: node, min: min!, max: max!, lazy: q[0].length > 1 && q[4] === "?", src: q[0] });
    }
    return items.length === 1 ? items[0]! : { t: "seq", items };
  };
  const atom = (f: Flags): Node => {
    const c = source[at]!;
    if (c === "(") return group(f);
    if (c === "^") { at++; return { t: "assert", kind: "start", src: c }; }
    if (c === "$") { at++; return { t: "assert", kind: "end", src: c }; }
    if (c === "[") {
      let end = at + 1;
      while (source[end] !== "]") {
        if (end >= source.length) fail("an unclosed class");
        if (source[end] === "\\") {
          if (/[pPkc]/.test(source[end + 1] ?? "")) fail("an escape");
          end++;
        }
        end++;
      }
      const src = source.slice(at, end + 1);
      at = end + 1;
      return set(src, f);
    }
    if (c === "\\") {
      const m = /^\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[bBdDsSwWnrtfv]|[^0-9A-Za-z_])/.exec(source.slice(at));
      if (!m) return fail("an escape");
      at += m[0].length;
      if (m[0] === "\\b") return { t: "assert", kind: "word", src: m[0] };
      if (m[0] === "\\B") return { t: "assert", kind: "notword", src: m[0] };
      return set(m[0], f);
    }
    if ("*+?".includes(c) || /^\{\d+(?:,\d*)?\}/.test(source.slice(at))) fail("a quantifier without an atom");
    at++;
    return set(c, f);
  };
  const group = (f: Flags): Node => {
    const look = /^\(\?(<?)([=!])/.exec(source.slice(at));
    if (look) {
      at += look[0].length;
      const item = alternatives(f);
      close();
      return { t: "look", ahead: look[1] === "", negative: look[2] === "!", item, open: look[0] };
    }
    const m = /^\((?:\?(?:([is]*)(?:-([is]+))?:|<[A-Za-z_][A-Za-z0-9_]*>))?/.exec(source.slice(at))!;
    if (m[0] === "(" && source[at + 1] === "?") fail("a group");
    at += m[0].length;
    const index = m[0] === "(" || m[0].startsWith("(?<") ? ++captures : 0;
    const on = m[1] ?? "", off = m[2] ?? "";
    const item = alternatives({ i: off.includes("i") ? false : f.i || on.includes("i"), s: off.includes("s") ? false : f.s || on.includes("s") });
    close();
    return { t: "group", index, open: m[0], item };
  };
  const close = () => { if (source[at] !== ")") fail("an unclosed group"); at++; };

  const tree = alternatives({ i: re.ignoreCase, s: re.dotAll });
  if (at !== source.length) fail("a closing parenthesis");
  if (print(tree) !== source) throw new Error(`/${source}/ reads as /${print(tree)}/`);
  return tree;
}

/** The source again: what was read is all there was. */
export function print(n: Node): string {
  switch (n.t) {
    case "set": case "assert": return n.src;
    case "seq": return n.items.map(print).join("");
    case "alt": return n.items.map(print).join("|");
    case "rep": return print(n.item) + n.src;
    case "group": case "look": return `${n.open}${print(n.item)})`;
  }
}

/** The fewest units a match of the node takes. */
export function minLength(n: Node): number {
  switch (n.t) {
    case "set": return 1;
    case "assert": case "look": return 0;
    case "seq": return n.items.reduce((sum, x) => sum + minLength(x), 0);
    case "alt": return Math.min(...n.items.map(minLength));
    case "rep": return n.min * minLength(n.item);
    case "group": return minLength(n.item);
  }
}
