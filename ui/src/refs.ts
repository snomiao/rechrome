// Elements with a [ref=…] in a playwright-cli snapshot (YAML-ish aria tree), for click / fill.
export type Ref = { ref: string; role: string; name: string; depth: number };

export function parseRefs(snapshot: string): Ref[] {
  const out: Ref[] = [];
  for (const line of snapshot.split("\n")) {
    const m = line.match(/^(\s*)- ([a-zA-Z][\w-]*)(?: "((?:[^"\\]|\\.)*)")?[^\n]*\[ref=([a-zA-Z0-9_-]+)\]/);
    if (m) out.push({ depth: m[1]!.length / 2, role: m[2]!, name: (m[3] ?? "").replace(/\\(.)/g, "$1"), ref: m[4]! });
  }
  return out;
}
