// Writes rs/gen/corpus.json: inputs generated from a fixed seed, and what rechrome.ts's
// own functions answer for them under bun. rs/src/corpus.rs runs the Rust copies on the
// same inputs (cargo test) and fails on any difference.
//
//   bun rs/gen/corpus.ts           write it
//   bun rs/gen/corpus.ts --check   fail unless the file is what this bun and this rechrome.ts say
//
// The functions are imported from rechrome.ts, token.ts, secret.ts and redact.ts. The
// regular expressions run() keeps inline (the missing-session hint, the vendor
// suggestion, the bridge timeout, the reload hint) and the env-file line of
// loadNearestEnv are read out of rechrome.ts's source, so a change there changes the
// answers here. Run it with a HOME of its own: importing rechrome.ts loads env files.
import fs from "node:fs";
import path from "node:path";
import { applyIsolateArg, extractGlobalProfileArg, normalizeCommandArgs, normalizeRemote, parseUrl, rechSeparatorIndex, unknownCommandHint, withDefaultScheme, shareLinkParts, RECH_COMMANDS } from "../../rechrome.ts";
import { operandIndex } from "../../editor-input.ts";
import { serviceUrl } from "../../listeners.ts";
import { bearerOf, formatToken } from "../../secret.ts";
import { redact } from "../../redact.ts";
import { pack, Samples } from "./redact-samples.ts";

const out = path.join(import.meta.dir, "corpus.json");
const source = fs.readFileSync(path.join(import.meta.dir, "..", "..", "rechrome.ts"), "utf8");
const literal = (marker: RegExp): RegExp => {
  const m = marker.exec(source);
  if (!m) throw new Error(`rechrome.ts no longer has ${marker}`);
  const text = m[1]!;
  const end = text.lastIndexOf("/");
  return new RegExp(text.slice(1, end), text.slice(end + 1));
};
const ENV_LINE = literal(/const m = line\.match\((\/\^\\s\*\(\[\^#=\\s\][^\n]*?\/[a-z]*)\);/);
const MISSING = literal(/const missingSession = (\/[^\n]*\/[a-z]*);/);
const VENDOR = literal(/const vendorSuggestion = (\/[^\n]*\/[a-z]*);/);
const RELOAD = literal(/\|\| (\/reload the [^\n]*?\/[a-z]*)\.test\(stderr\)/);
const BRIDGE = literal(/=== "open" && result\.status !== 0 && (\/[^\n]*?\/[a-z]*)\.test/);

// A small seeded generator: the corpus is the same on every run.
let seed = 0x9e3779b9;
const rand = () => {
  seed ^= seed << 13; seed >>>= 0;
  seed ^= seed >>> 17;
  seed ^= seed << 5; seed >>>= 0;
  return seed / 0x100000000;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const text = (parts: readonly string[], n: number) => Array.from({ length: Math.floor(rand() * n) }, () => pick(parts)).join("");

const SPACE = [" ", "\t", "\r", "\n", "\u2028", "\u00a0", "\ufeff", "\u3000", "\v"];
const ODD = ["\u00e9", "\u212a", "\u0130", "\u017f", "\u0131", "\ud800", "\udc00", "\ud83d\ude00", "\u6f22"];
const PUNCT = ["#", "=", "'", '"', "`", "/", ":", "@", ".", "-", "_", "?", "&", "[", "]", "\\", "~", "+", "%"];
const WORDS = ["a", "B", "x1", "key", "RECHROME_URL", "export", "git", ".git", "https", "http", "localhost", "127", "0", "1", "3000"];

const corpus: Record<string, unknown[]> = {};
const add = (kind: string, entry: unknown) => (corpus[kind] ??= []).push(entry);

// rech's own commands, which the binary hands back (hints.rs RECH_COMMANDS).
add("rech_commands", [...RECH_COMMANDS]);

const WS = () => text(SPACE, 3);
for (let i = 0; i < 900; i++) {
  const part = (n: number) => text([...WORDS, ...PUNCT, ...ODD.slice(0, 4), ...SPACE.slice(0, 3)], n);
  const line = rand() < 0.25 ? text([...WORDS, ...SPACE, ...PUNCT, ...ODD.slice(0, 4)], 14)
    : `${WS()}${pick(["", "#", "=", "export "])}${part(3) || "K"}${WS()}=${WS()}${pick(["", '"', "'"])}${part(4)}${pick(["", '"', "'"])}${WS()}`;
  const m = line.match(ENV_LINE);
  add("env_line", [line, m && !m[1]!.startsWith("#") ? [m[1], m[2]!.replace(/^["']|["']$/g, "")] : null]);
}
for (let i = 0; i < 400; i++) {
  const remote = pick(["git@", "https://", "http://", "ssh://git@", "", "file://"]) + text(["host", "h.example", "user@", "@", ":", "/", "o", "r", ".git", "git", ...SPACE.slice(0, 5), "\u00e9"], 9);
  add("remote", [remote, normalizeRemote(remote)]);
}
for (let i = 0; i < 400; i++) {
  const target = text([...WORDS, "LOCALHOST", "[::1]", "[", "]", "127.0.0.1", ".", "/", ":", "?", "#", "c:", "\\", "~", "a+b", "\u212a", "\u0130", "\u00e9", "80"], 6);
  add("scheme", [target, withDefaultScheme(target)]);
}
const ARG = ["open", "goto", "tab-new", "tabs", "list", "close", "--raw", "--json", "--keep-tabs", "OPEN", "x.com", "localhost:1", "--headed", "--profile", "--profile=a", "--isolate", "--isolate=n1", "--isolated=x y", "--isolate=", "-s=a", "-s=b", "pw", "playwright", "--", "--x", "-y", "a=b", "./f", "", "p q", "\u00e9"];
for (let i = 0; i < 500; i++) {
  const args = Array.from({ length: Math.floor(rand() * 6) }, () => pick(ARG));
  add("args", [args, rechSeparatorIndex(args), normalizeCommandArgs(args), (() => { try { return extractGlobalProfileArg(args); } catch (e) { return { error: (e as Error).message }; } })(),
    args.some(a => a === "--isolate" || a === "--isolated") ? "random" : (() => { try { return applyIsolateArg(args); } catch (e) { return { error: (e as Error).message }; } })()]);
}
// Options in front of the command word, which moves only when it is certain (commandFirst).
const LINE = ["open", "close", "goto", "tab-new", "tab-select", "focus", "type", "list", "tabs", "a", "x.com", "true", "false", "--raw", "--json", "--headed", "--no-headed", "--no-raw", "--no-", "--submit", "--all", "--help", "-h", "-v", "--keep-tabs", "--fg", "--foreground", "--bg", "--background", "--browser", "--browser=b", "--raw=1", "--wait", "--timeout", "--unknown", "-s", "-s=a", "--session", "--session=a", "-x", "-", "--", "---x"];
for (let i = 0; i < 1500; i++) {
  const args = Array.from({ length: 1 + Math.floor(rand() * 6) }, () => pick(LINE));
  add("command", [args, normalizeCommandArgs(args), operandIndex(args)]);
}
const HINTED = ["Unknown command: ", "  click ", "  close ", "  snapshot ", "  a1-b ", "  Ab ", "   x ", "clik", "SNAPSHOTT", "zzzz", "\u212alick", "\u0130", "\ud800", "x", "\n", "\r", "\u2028", " ", "\t"];
const UNKNOWN = ["clik", "CLICK", "snapshott", "Snap", "tab-lst", "zzzzzzzzz", "c", "\u212alick", "\u0130mage", "s\ud800", "close-all", "setup", "statsu", "audoi", "x\u00e9"];
for (let i = 0; i < 700; i++) {
  const lines = Array.from({ length: 1 + Math.floor(rand() * 5) }, () => rand() < 0.4 ? `  ${pick(["click", "close", "snapshot", "tab-list", "a1-b", "Ab", "x", "go-back"])}${pick([" ", "  ", "", "\t"])}${pick(["desc", ""])}` : text(HINTED, 4));
  if (rand() < 0.8) lines.splice(Math.floor(rand() * lines.length), 0, `${pick(["", "", " ", "x"])}Unknown command:${pick([" ", "  ", ""])}${pick(UNKNOWN)}${pick(["", " rest", "\u00a0x"])}`);
  const out = lines.join(pick(["\n", "\r\n", "\r", "\u2028"]));
  add("hint", [out, unknownCommandHint(out)]);
}
const MISS = ["The ", "the ", "THE ", "browser '", "BROWSER '", "x", "'", " is not open", " IS NOT OPEN", "ed", ".", "_", "\n", "\r", "\u2028", " ", "playwright-cli", " -s=a", " -s=", "\t", " open [params]", "open [params]", "\r\n", "reload the ", "Reload The ", " extension", "EXTENSION", "Extension connection timeout", "extension connection TIMEOUT", "\u00e9", "\ud800"];
const LINES = [
  () => `${pick(["", "The ", "the ", "THE ", " "])}${pick(["browser", "Browser", "BROWSER", "browsr"])} '${text(["a", "b c", "'", "\u2028", "\u00e9", "\r"], 3)}' ${pick(["is not open", "IS NOT OPEN", "is not opened", "is not open.", "is not open_x", "is not"])}${pick(["", " please", "\u00e9"])}`,
  () => `${text([" ", "\t"], 3)}playwright-cli${pick(["", " -s=a", "\t-s=x y", " -s=", " -s=a open [params]", "  -s=\u2028z"])}${pick([" ", "\t ", ""])}open [params]${text([" ", "\t"], 2)}${pick(["", "x", " open [params]"])}`,
  () => `${pick(["", "Please "])}${pick(["reload the ", "Reload The ", "reload  the "])}${text(["x", " ", "\u2028", "\n"], 4)}${pick(["extension", "EXTENSION", "ext"])}`,
  () => `${pick(["Error: ", ""])}${pick(["Extension connection timeout", "extension connection TIMEOUT", "Extension connection time out"])}${pick(["", " after 5s"])}`,
  () => text(MISS, 5),
];
for (let i = 0; i < 1200; i++) {
  const t = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => pick(LINES)()).map((l, j) => j ? pick(["\n", "\r\n", "\r", "\u2028", "\u2029", ""]) + l : l).join("") + pick(["", "\n", "\r\n"]);
  add("output", [t, MISSING.test(t), t.replace(VENDOR, ""), RELOAD.test(t), BRIDGE.test(t)]);
}
// URLs in the shape the binary takes, and what parseUrl and serviceUrl make of them.
const secrets = Array.from({ length: 12 }, () => new Uint8Array(16).map(() => Math.floor(rand() * 256)));
const tokens = secrets.flatMap(s => [formatToken(s), formatToken(s, "device"), formatToken(s, "invite")]);
const damaged = tokens.map(t => t.slice(0, -1) + (t.endsWith("2") ? "3" : "2"));
for (const t of [...tokens, ...damaged]) add("bearer", [t, (() => { try { return bearerOf(t); } catch { return null; } })()]);
const QV = ["key=k1", "key=%41b", "key=a+b", "profile=p%40x", "profile=", "token=t", "extension_id=e", "user_data_dir=%2Fd", "load_extension=l", "via=webrtc", "via=x", "a", "", "%zz", "key", "=v"];
for (let i = 0; i < 400; i++) {
  const host = `${pick(["10", "127", "100", "192"])}.${pick(["0", "1", "64", "255"])}.${pick(["0", "2", "9"])}.${pick(["1", "2", "200"])}`;
  const port = pick(["", ":80", ":13775", ":8080", ":1", ":065535"]);
  const user = pick(["", "", "user@", "k123@", "u:p@", "%41@"]);
  const pathPart = pick(["", "/", "/rech/", "//a/b//", "/a.b~c_d-e", "/x/", "/a//b"]);
  const query = pick(["", "?", `?${pick(QV)}`, `?${pick(QV)}&${pick(QV)}`]);
  const frag = pick(["", "#", `#${pick(QV)}`, `#?${pick(QV)}&${pick(QV)}`, `#${pick(tokens)}`, `#${pick(damaged)}&${pick(QV)}`, `#${pick(tokens)}&via=webrtc`]);
  const raw = `http://${user}${host}${port}${pathPart}${query}${frag}`;
  let u: ReturnType<typeof parseUrl>;
  try { u = parseUrl(raw); } catch (e) { add("url", [raw, { error: (e as Error).message }]); continue; }
  add("url", [raw, { key: u.key, prefix: u.prefix, host: u.host, port: u.port, profile: u.profileDirectory ?? null, extensionId: u.extensionId ?? null, token: u.extensionToken ?? null, userDataDir: u.userDataDir ?? null, loadExtension: u.loadExtension ?? null, webrtc: shareLinkParts(raw)?.webrtc ?? false, run: serviceUrl(raw, "run") }]);
}
// Redaction: every text redact.ts changes must be one the binary sends to the helper.
const RED = ["the ", "key", "API", "auth", "s.", "ey", "=", "?token=", "&PWD=", "sk-", "code ", "OTP", "pin", "\u78ba\u8a8d\u756a\u53f7", "123456", "1234567", "abcdefghij", "ghp_", "AKIA", "xoxb-", "Bearer ", "\u212a", "\u0130", "\ud800", "\n", " ", ":", "\"", "QUJD", "-----BEGIN"];
let changed = 0;
for (let i = 0; i < 1500; i++) {
  const t = text(RED, 16);
  const r = redact(t).text;
  if (r !== t) changed++;
  add("redact", [t, r !== t]);
}
if (changed < 50) throw new Error(`only ${changed} redaction inputs change; the corpus would prove little`);
// The same for each rule: texts it finds something in, texts changed at random, and which
// rules find something in each (redact-samples.ts).
const samples = new Samples(rand);
samples.rules.forEach((rule, r) => {
  const texts = Array.from({ length: 3 }, () => {
    const text = samples.match(r);
    if (text === undefined) throw new Error(`no text found that ${rule.id} matches`);
    return text;
  });
  texts.push(samples.among(texts[0]!), ...[0, 1, 2, 0, 1, 2].map(i => samples.change(texts[i]!)), samples.beside(texts[1]!));
  for (const t of texts) add("redact_rule", [pack(t), samples.answer(t)]);
});

const json = `${JSON.stringify(corpus)}\n`;
if (process.argv.includes("--check")) {
  if (!fs.existsSync(out) || fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") !== json) {
    console.error("rs/gen/corpus.json is not what rechrome.ts answers under this bun: run bun rs/gen/corpus.ts and cargo test");
    process.exit(1);
  }
  console.log(`rs/gen/corpus.json matches (${Object.entries(corpus).map(([k, v]) => `${k} ${v.length}`).join(", ")}; ${changed} redacted)`);
} else {
  fs.writeFileSync(out, json);
  console.log(`wrote ${out} (${Object.entries(corpus).map(([k, v]) => `${k} ${v.length}`).join(", ")}; ${changed} redacted)`);
}
process.exit(0);
