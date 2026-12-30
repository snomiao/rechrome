#!/usr/bin/env node
// Writes rs/parity.json, the parity cases of the Rust binary against rechrome.ts:
//
//   node rs/parity/cases.mjs            write it
//   node rs/parity/cases.mjs --check    fail unless rs/parity.json is what this writes
//
// Every case runs behind rs/parity/with-stub.mjs (a stand-in daemon on a free
// 127.0.0.1 port; see there), on both sides. Native cases print the stub's request
// log as it is; cases that go back to the JavaScript may reach the stub twice (the
// binary once, then the JavaScript), so they print it with `sort -u`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "..", "parity.json");

const KEY = "k1234567890abcdef";
const URL = `http://127.0.0.1:{port}/#key=${KEY}`;
const LOG = "cat <ROOT>/requests.log 2>/dev/null || true";
const LOG_U = "sort -u <ROOT>/requests.log 2>/dev/null || true";
const TOKEN = "rech1_1NmYDJfwYj6ttvjUabHmAs1eFBfU";
const DAMAGED = "rech1_device_1NmYDJfwYj6ttvjUabHmAs1eFBfU";

const reply = (json, extra = {}) => ({ status: 200, json, ...extra });
const stub = (run, files) => JSON.stringify({ run, ...(files ? { files } : {}) });
const ok = (stdout = "ok\n", stderr = "", status = 0, more = {}) => reply({ status, stdout, stderr, ...more });

const cases = [];
/** Cases whose output has bytes a pipe would show as U+FFFD: compared byte for byte. */
const BYTES = { capture: "files" };
/** A case the binary answers itself (on Linux, macOS and Windows). */
function local(name, args, opts = {}) {
  cases.push({ name, args, ...opts, env: { PARITY_URL: URL, ...(opts.env ?? {}) }, after: [...(opts.after ?? []), LOG] });
}
/** A browser command sent to a daemon: answered by the binary on Linux, macOS and
 * Windows (DAEMON_NATIVE in client.rs). */
function native(name, args, opts = {}) {
  cases.push({ name, args, ...opts, env: { PARITY_URL: URL, ...(opts.env ?? {}) }, after: [...(opts.after ?? []), LOG] });
}
/** A case meant to reach the JavaScript everywhere. */
function back(name, why, args, opts = {}) {
  cases.push({ name, args, ...opts, env: { PARITY_URL: URL, ...(opts.env ?? {}) }, after: [...(opts.after ?? []), LOG_U], handback: why });
}

// ---- rech --version --------------------------------------------------------------
local("version: --version", ["--version"]);
local("version: --VERSION", ["--VERSION"]);
local("version: extra arguments are ignored", ["--version", "x", "--help"]);
local("version: not connected does not matter", ["--version"], { env: { PARITY_URL: null } });
for (const [label, text] of [
  ["a version", '{"name":"rechrome","version":"1.2.3"}'],
  ["no version", '{"name":"rechrome"}'],
  ["version null", '{"version":null}'],
  ["version twice", '{"version":"1","version":"2.0.0-rc.1"}'],
  ["broken JSON", '{"version":'],
  ["an array", "[1]"],
  ["null", "null"],
  ["a byte order mark", '﻿{"version":"9.9.9"}'],
  ["a lone surrogate", '{"version":"1\\ud800x"}'],
  ["non-ASCII", '{"version":"1.0.0-é漢"}'],
]) local(`version: package.json with ${label}`, ["--version"], { ...BYTES, env: { PARITY_PACKAGE_JSON: text } });
back("version: a number goes back", "console.log formats a non-string version", ["--version"], { env: { PARITY_PACKAGE_JSON: '{"version":5}' } });
back("version: RECHROME_NO_NATIVE=1", "the way out hands everything back", ["--version"], { env: { RECHROME_NO_NATIVE: "1" } });

// ---- not connected -----------------------------------------------------------------
local("not connected: no RECHROME_URL", ["snapshot"], { env: { PARITY_URL: null } });
local("not connected: RECHROME_URL empty", ["click", "e1"], { env: { PARITY_URL: null, RECHROME_URL: "" } });
local("not connected: a special command too", ["upload", "x.png"], { env: { PARITY_URL: null } });
local("not connected: upper-case command", ["SNAPSHOT"], { env: { PARITY_URL: null } });
local("not connected: an empty .rechrome/.env.local", ["snapshot"], { env: { PARITY_URL: null }, files: { ".rechrome/.env.local": "# nothing\n" } });
local("not connected: export prefix is part of the key", ["snapshot"], { env: { PARITY_URL: null }, files: { ".rechrome/.env.local": `export RECHROME_URL=http://127.0.0.1:9/#key=${KEY}\n` } });

// ---- what bun does before the program: handed back ---------------------------------
for (const file of [".env", ".env.local", ".env.development", ".env.production.local", ".env.test", "bunfig.toml"])
  back(`gate: ${file} in the directory`, "bun loads it before rechrome.ts starts", ["snapshot"], { files: { [file]: "PARITY_X=1\n" } });
back("gate: ~/.bunfig.toml", "bun reads it", ["snapshot"], { setup: ["printf '' > <HOME>/.bunfig.toml"] });
back("gate: a BUN_ variable", "bun reads it", ["snapshot"], { env: { BUN_CONFIG_NO_CLEAR_TERMINAL_ON_RELOAD: "1" } });
back("gate: NODE_OPTIONS", "bun reads it", ["snapshot"], { env: { NODE_OPTIONS: "" } });
back("gate: a package.json bun warns about", "bun reads package.json up the tree", ["snapshot"], { files: { "package.json": '{"type":"Module"}' } });
back("gate: a tsconfig.json with extends above", "bun reads tsconfig.json up the tree", ["snapshot"], { setup: ["printf '{\"extends\":\"./x.json\"}' > ../tsconfig.json"] });
back("gate: a proxy variable", "bun's fetch reads it", ["snapshot"], { env: { NO_PROXY: "*" } });
back("gate: FORCE_COLOR", "bun colours console.error on a pipe too", ["snapshot"], { env: { FORCE_COLOR: "1", PARITY_STUB: stub({ "*": [ok("", "Unknown command: x\n", 1)] }) } });
local("gate: NO_COLOR stays native", ["snapshot"], { env: { PARITY_URL: null, NO_COLOR: "1" } });
back("gate: stdout a terminal", "bun colours console.error on a terminal", ["snapshot"], { tty: "stdout", skip: { win32: "no terminal on Windows" } });
local("gate: BUN_INSTALL stays native", ["snapshot"], { env: { PARITY_URL: null, BUN_INSTALL: "<HOME>/.bun" } });
local("gate: a plain package.json stays native", ["snapshot"], { env: { PARITY_URL: null }, files: { "package.json": '{"name":"x","type":"module"}' } });
local("gate: .envrc stays native", ["snapshot"], { env: { PARITY_URL: null }, files: { ".envrc": "X=1\n" } });

// ---- where RECHROME_URL and the other settings come from -----------------------------
const fill = (files, extra = {}) => ({ env: { PARITY_URL: null, PARITY_FILL: Object.keys(files).filter((f) => !f.startsWith("<")).join(","), ...extra }, files });
native("env: RECHROME_URL from .rechrome/.env.local", ["snapshot"], fill({ ".rechrome/.env.local": `RECHROME_URL=http://127.0.0.1:{port}/#key=${KEY}\n` }));
native("env: quoted, with spaces and CRLF", ["snapshot"], fill({ ".rechrome/.env.local": `# saved\r\n  RECHROME_URL  =  "http://127.0.0.1:{port}/#key=${KEY}'  \r\nRECH_IDENTITY='cwd\r\n` }));
native("env: the first file wins, inherited wins over files", ["snapshot"], {
  env: { PARITY_URL: URL, PARITY_FILL: ".rechrome/.env.local", RECH_IDENTITY: "worktree" },
  files: { ".rechrome/.env.local": "RECHROME_URL=http://127.0.0.1:9/#key=wrong\nRECH_IDENTITY=cwd\nPLAYWRIGHT_MCP_PROFILE_DIRECTORY=from-file\n" },
  setup: ["printf 'PLAYWRIGHT_MCP_PROFILE_DIRECTORY=from-parent\\nRECHROME_PROFILE=later\\n' > ../.env.local"],
});
native("env: a parent's .env.local, from a subdirectory", ["snapshot"], {
  env: { PARITY_URL: null, PARITY_CD: "a/b", PARITY_FILL: ".env.local.in" },
  files: { "a/b/.keep": "", ".env.local.in": `RECHROME_URL=http://127.0.0.1:{port}/#key=${KEY}\n` },
  setup: ["mkdir -p a/b"],
  after: [],
});
// The parent's file must be filled with the port too: copy it into place first.
cases[cases.length - 1].env.PARITY_FILL = "a/.env.local";
cases[cases.length - 1].files = { "a/b/.keep": "", "a/.env.local": `RECHROME_URL=http://127.0.0.1:{port}/#key=${KEY}\n` };
native("env: ~/.rechrome/.env.local comes last", ["snapshot"], {
  env: { PARITY_URL: null, PARITY_FILL: "<HOME>/.rechrome/.env.local" },
  setup: [`mkdir -p <HOME>/.rechrome && printf 'RECHROME_URL=http://127.0.0.1:{port}/#key=${KEY}\\nRECH_IDENTITY=cwd\\n' > <HOME>/.rechrome/.env.local`],
});
native("env: RECH_REDACT=0 from a file", ["snapshot"], fill({ ".rechrome/.env.local": `RECHROME_URL=http://127.0.0.1:{port}/#key=${KEY}\nRECH_REDACT=0\n` }, { PARITY_STUB: stub({ "*": [ok("see ?token=abcdefghijkl here\n")] }) }));
back("env: a .env.local that is a directory", "not a regular file: handed back before it is opened", ["snapshot"], { setup: ["mkdir -p .rechrome/.env.local"] });
native("env: a line the regex skips", ["snapshot"], { files: { ".rechrome/.env.local": "=x\n#RECH_IDENTITY=cwd\nRECH_IDENTITY=a\rb\nX#Y=1\n" } });
back("env: a byte order mark", "bun's decoding is not reproduced", ["snapshot"], { files: { ".rechrome/.env.local": "﻿RECH_IDENTITY=cwd\n" } });
back("env: a proxy from a file", "bun's fetch may read it", ["snapshot"], { files: { ".rechrome/.env.local": "NO_PROXY=*\n" } });
back("env: a BUN_ variable from a file", "bun may read it", ["snapshot"], { files: { ".rechrome/.env.local": "BUN_PARITY=1\n" } });

// ---- the URL ------------------------------------------------------------------------
native("url: key as the user name", ["snapshot"], { env: { PARITY_URL: `http://${KEY}@127.0.0.1:{port}/` } });
native("url: key after #?", ["snapshot"], { env: { PARITY_URL: `http://127.0.0.1:{port}/#?key=${KEY}` } });
native("url: no key at all", ["snapshot"], { env: { PARITY_URL: "http://127.0.0.1:{port}/" } });
native("url: a path prefix", ["snapshot"], { env: { PARITY_URL: `http://127.0.0.1:{port}//rechrome/x/?a=1#key=${KEY}` } });
native("url: profile in the query", ["click", "e1"], { env: { PARITY_URL: `http://127.0.0.1:{port}/?profile=you%40example.com#key=${KEY}` } });
native("url: the fragment's profile wins", ["click", "e1"], { env: { PARITY_URL: `http://127.0.0.1:{port}/?profile=a#key=${KEY}&profile=b+c` } });
native("url: extension parameters, in their order", ["snapshot"], { env: { PARITY_URL: `http://127.0.0.1:{port}/?load_extension=%2Fx&user_data_dir=%2Fd#token=t1&extension_id=e1&key=${KEY}` } });
native("url: a rech1_ link", ["snapshot"], { env: { PARITY_URL: `http://127.0.0.1:{port}/#${TOKEN}` } });
native("url: a damaged rech1_ link falls back to key", ["snapshot"], { env: { PARITY_URL: `http://u@127.0.0.1:{port}/#${DAMAGED}&key=${KEY}` } });
native("url: a damaged rech1_ link falls back to the user name", ["snapshot"], { env: { PARITY_URL: `http://${KEY}@127.0.0.1:{port}/#${DAMAGED}` } });
back("url: https", "TLS is not ported", ["snapshot"], { env: { PARITY_URL: `https://127.0.0.1:{port}/#key=${KEY}` } });
back("url: a host name", "DNS is not ported", ["snapshot"], { env: { PARITY_URL: `http://localhost:{port}/#key=${KEY}` } });
back("url: not a URL", "the parser's error text is bun's", ["snapshot"], { env: { PARITY_URL: "not a url" } });
back("url: a key bun would not send as it is", "header values outside ASCII", ["snapshot"], { env: { PARITY_URL: "http://127.0.0.1:{port}/#key=%C3%A9" } });
back("url: a percent-escape in the path", "the URL parser's path rules are not ported", ["snapshot"], { env: { PARITY_URL: `http://127.0.0.1:{port}/a%41/#key=${KEY}` } });
back("url: 127.0.0.1 with a profile registry", "a local daemon reads the registry", ["snapshot"], { setup: ["mkdir -p <HOME>/.rechrome && printf '{}\\n' > <HOME>/.rechrome/profiles.yaml"] });
back("url: listeners.json", "the listeners are not ported", ["snapshot"], { setup: ["mkdir -p <HOME>/.rechrome && printf '{}' > <HOME>/.rechrome/listeners.json"] });

// ---- the session identity ------------------------------------------------------------
const commit = "git -c user.name=p -c user.email=p@example.com commit -q --allow-empty -m init";
native("identity: no git", ["snapshot"]);
native("identity: a repository with an https origin", ["snapshot"], { setup: ["git init -q -b main", "git remote add origin https://user@github.com/o/r.git", commit] });
native("identity: an ssh origin, from a subdirectory", ["snapshot"], { env: { PARITY_CD: "sub/deeper" }, setup: ["git init -q -b dev", "git remote add origin git@github.com:o/r.git", commit, "mkdir -p sub/deeper"] });
native("identity: no origin", ["snapshot"], { setup: ["git init -q -b main", commit] });
native("identity: no commit yet", ["snapshot"], { setup: ["git init -q -b main"] });
native("identity: detached HEAD", ["snapshot"], { setup: ["git init -q -b main", "git remote add origin https://example.com/a/b", commit, "git checkout -q --detach"], normalize: [["@[0-9a-f]{7,}", "@<SHA>"]] });
native("identity: a worktree", ["snapshot"], { env: { PARITY_CD: "../wt" }, setup: ["git init -q -b main", commit, "git worktree add -q -b side ../wt"] });
native("identity: a nested submodule", ["snapshot"], {
  env: { PARITY_CD: "top/sub/inner" },
  setup: [
    "git init -q -b main ../inner && cd ../inner && git -c user.name=p -c user.email=p@example.com commit -q --allow-empty -m i",
    "git init -q -b main ../mid && cd ../mid && git -c protocol.file.allow=always submodule add -q ../inner inner && git -c user.name=p -c user.email=p@example.com commit -qm m",
    "git init -q -b main top && cd top && git -c protocol.file.allow=always submodule add -q ../../mid sub && git -c protocol.file.allow=always submodule update -q --init --recursive && git -c user.name=p -c user.email=p@example.com commit -qm t && git remote add origin https://example.com/o/top.git",
  ],
  after: [],
});
native("identity: RECH_IDENTITY=branch", ["snapshot"], { env: { RECH_IDENTITY: "branch" }, setup: ["git init -q -b feat/x", "git remote add origin git@host.example:team/repo.git", commit] });
native("identity: RECH_IDENTITY=CWD", ["snapshot"], { env: { RECH_IDENTITY: "CWD" }, setup: ["git init -q -b main", commit] });
native("identity: RECH_IDENTITY=branch without git", ["snapshot"], { env: { RECH_IDENTITY: "branch" } });
native("identity: GIT_DIR from .rechrome/.env.local", ["snapshot"], { files: { ".rechrome/.env.local": "GIT_DIR=<ROOT>/other/.git\n" }, setup: ["git init -q -b elsewhere <ROOT>/other", "git -C <ROOT>/other -c user.name=p -c user.email=p@example.com commit -q --allow-empty -m o"] });

// ---- rech's own arguments ------------------------------------------------------------
native("args: pw forwards verbatim", ["pw", "--version"]);
native("args: -- after --profile", ["--profile", "p1", "--", "status", "-x"]);
native("args: playwright with flags after it", ["--isolate=s1", "playwright", "open", "--profile", "x"]);
native("args: --profile without a value", ["--profile"]);
native("args: --profile= empty", ["--profile=", "open"]);
native("args: --profile followed by a flag", ["--profile", "--isolate", "open"]);
native("args: --profile picks the profile", ["--profile", "you@example.com", "click", "e5"]);
native("args: the last --profile wins, the command's own stays", ["--profile=a", "--profile", "b", "open", "--profile", "dir", "x.com"]);
native("args: RECHROME_PROFILE, trimmed", ["snapshot"], { env: { RECHROME_PROFILE: "  p two  " } });
native("args: RECHROME_PROFILE of blanks is none", ["snapshot"], { env: { RECHROME_PROFILE: "   " } });
native("args: --profile of blanks", ["--profile", "   ", "snapshot"]);
native("args: --isolate=name", ["--isolate=login-1", "open", "example.com"]);
native("args: --isolate=name with -s=", ["--isolate=a", "-s=b", "open"]);
native("args: --isolate= with a bad name", ["--isolate=a b", "open"]);
native("args: bare --isolate", ["--isolate", "snapshot"], { normalize: [["iso-[0-9a-f]{16}", "iso-<RANDOM>"]] });
native("args: open gets https", ["open", "hello.com"]);
native("args: open localhost gets http", ["open", "localhost:3000/x"]);
native("args: goto 127.0.0.1", ["goto", "127.0.0.1:8080"]);
native("args: tab-new with a boolean flag", ["tab-new", "--headed", "example.org"]);
native("args: open a file path", ["open", "./page.html"]);
native("args: tabs and list", ["tabs"]);
native("args: close after an option", ["-s=s1", "--raw", "close"]);
native("args: open after options, with a value and without", ["--json", "--browser", "chrome", "open", "example.org"]);
native("args: another command after an option stays where it is", ["--raw", "eval", "close"]);
native("args: list", ["list", "--all"]);
native("args: OPEN is not normalized", ["OPEN", "x.com"]);
native("args: non-ASCII arguments", ["fill", "e1", "héllo 漢字 😀"], BYTES);
native("args: profile mismatch warns once", ["open", "x.com"], { env: { PARITY_URL: `http://127.0.0.1:{port}/?profile=url-p#key=${KEY}`, PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "env-p" }, }, );
cases[cases.length - 1].env.PARITY_STUB = stub({ open: [ok("", "", 0, { existingSession: true })], goto: [ok("went\n")] });
native("args: PLAYWRIGHT_MCP_PROFILE_DIRECTORY alone", ["snapshot"], { env: { PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "env-p" } });
back("args: help", "yargs writes the help", ["help"]);
back("args: --help", "yargs writes the help", ["--help"]);
back("args: -H", "yargs writes the help", ["-H"]);
back("args: no arguments", "yargs writes the help", []);
back("args: a rech command", "rech's own commands are not ported", ["Listener"]);
back("args: computer --help", "rech's own commands are not ported", ["computer", "--help"]);
for (const special of ["audio", "read-cookie", "read-storage", "read-secret", "read-headers", "fill-secret", "upload", "drop", "record"])
  back(`args: ${special} --help`, "a client path of its own", [special, "--help"]);
back("args: a special word anywhere", "the check is a superset", ["click", "upload"]);
native("args: an address behind -s=", ["-s=a", "open", "example.org"]);
native("args: -s= in front of localhost", ["-s=a", "goto", "localhost:3000"]);
native("args: -s= in front of list", ["-s=a", "list"]);
back("args: focus --help", "a client path of its own", ["focus", "--help"]);
back("args: focus", "a client path of its own", ["focus", "1"]);
back("args: wake help without a connection", "wake help is local", ["wake", "--help"], { env: { PARITY_URL: null } });
back("args: wake an existing tab", "the client selects a session tab by URL", ["-s=work", "wake", "--focus", "example.org"], {
  env: { PARITY_STUB: stub({ "tab-list": [ok("- 0: [Example](https://example.org/)\n")], "tab-select": [ok("- 0: (current) [Example](https://example.org/)\n")], focus: [ok()] }) },
});
for (const flag of ["--fg", "--background"])
  back(`args: tab-new ${flag}`, "a tab in front is the JavaScript's", ["tab-new", flag, "example.org"]);
for (const on of [["--on", "desk"], ["--on=desk"], ["--on", "here"]])
  back(`args: ${on.join(" ")}`, "another computer is the JavaScript's", [...on, "open", "example.org"]);
back("args: RECH_ON", "another computer is the JavaScript's", ["open", "example.org"], { env: { RECH_ON: "desk" } });
back("url: computers.json", "the JavaScript says whether another computer may be chosen", ["open", "example.org"], { setup: ["mkdir -p <HOME>/.rechrome && printf '{\"version\":1,\"computers\":[]}' > <HOME>/.rechrome/computers.json"] });
back("args: computers", "rech's own commands are not ported", ["computers"]);
back("args: RECH_BACKGROUND", "a tab in front is the JavaScript's", ["open", "example.org"], { env: { RECH_BACKGROUND: "0" } });

// ---- the daemon's answer ---------------------------------------------------------------
const withStub = (run, files) => ({ env: { PARITY_STUB: stub(run, files) } });
native("answer: status 3 with both streams", ["click", "e1"], withStub({ "*": [ok("out\n", "err\n", 3)] }));
for (const status of [null, -1, 255, 256, 70000, -2147483648])
  native(`answer: status ${status}`, ["click", "e1"], withStub({ "*": [ok("x\n", "", status)] }));
native("answer: no stdout or stderr keys", ["click", "e1"], withStub({ "*": [reply({ status: 0 })] }));
native("answer: another computer's extension doesn't answer", ["snapshot"], withStub({ "*": [ok("", "[rech] on desk:\nError: Extension connection timeout.\n", 1, { computer: "desk", advice: "Repair it on desk: `rech setup` there." })] }));
native("answer: a session that is not open on another computer", ["snapshot"], withStub({ "*": [ok("", "[rech] on desk:\nThe browser 'ab12' is not open.\n", 1, { computer: "desk" })] }));
native("answer: null streams, null files", ["click", "e1"], withStub({ "*": [reply({ status: 0, stdout: null, stderr: null, files: null, existingSession: null })] }));
native("answer: extra keys are ignored", ["click", "e1"], withStub({ "*": [reply({ status: 0, stdout: "y\n", secretOut: "s", audioOut: 1 })] }));
native("answer: chunked", ["snapshot"], withStub({ "*": [ok("chunked body\n", "", 0, {}), ].map((r) => ({ ...r, chunked: true })) }));
native("answer: a byte order mark before the JSON", ["snapshot"], withStub({ "*": [{ status: 200, rawBase64: Buffer.from('﻿{"status":0,"stdout":"bom\\n"}').toString("base64") }] }));
native("answer: a lone surrogate and non-ASCII", ["snapshot"], { ...BYTES, ...withStub({ "*": [{ status: 200, raw: '{"status":0,"stdout":"a\\ud800b é\\ud83d\\ude00\\n","stderr":"\\udfff\\n"}' }] }) });
native("answer: invalid UTF-8 in the body", ["snapshot"], { ...BYTES, ...withStub({ "*": [{ status: 200, rawBase64: Buffer.concat([Buffer.from('{"status":0,"stdout":"x'), Buffer.from([0xff, 0xc3]), Buffer.from('\\n"}')]).toString("base64") }] }) });
native("answer: existing session, open with a URL becomes goto", ["open", "example.com"], withStub({ open: [ok("", "", 0, { existingSession: true })], goto: [ok("navigated\n")] }));
native("answer: existing session without a URL", ["open"], withStub({ open: [ok("tabs\n", "", 0, { existingSession: true })] }));
native("answer: existing session, open with options but no URL", ["-s=s1", "--raw", "open"], withStub({ open: [ok("tabs\n", "", 0, { existingSession: true })] }));
native("answer: existing session, open with the session behind it", ["open", "-s=s1"], withStub({ open: [ok("tabs\n", "", 0, { existingSession: true })] }));
native("answer: existing session on another command", ["tab-list"], withStub({ "*": [ok("- 0: a\n", "", 0, { existingSession: true })] }));
const usage = "Unknown command: clik\n\nUsage: playwright-cli <command>\n  click <ref>     click\n  close           close\n  snapshot  x\n";
native("answer: an unknown command gets the hint", ["clik", "e1"], withStub({ "*": [ok("", usage, 1)] }));
native("answer: unknown command, status 256 exits 0", ["clik"], withStub({ "*": [ok(usage, "", 256)] }));
native("answer: unknown command, no close match", ["zzzzzzzz"], withStub({ "*": [ok("", "Unknown command: zzzzzzzz\n", 2)] }));
native("answer: unknown command, close to one that only the daemon knows", ["focsu"], withStub({ "*": [ok("", "Unknown command: focsu\n", 1)] }));
native("answer: unknown command in upper case", ["SNAPSHOTT"], withStub({ "*": [ok("", "Unknown command: SNAPSHOTT\n  snapshot  x\n", 1)] }));
native("answer: unknown command, non-ASCII", ["Klick"], { ...BYTES, ...withStub({ "*": [ok("", "Unknown command: Klick\n  click  x\n", 1)] }) });
native("answer: unknown command through pw keeps the output", ["pw", "clik"], withStub({ "*": [ok("", usage, 1)] }));
const missing = "The browser 'default' is not open, please run open first\n\n  playwright-cli -s=a b open [params]\nplaywright-cli open [params]\r\nkeep\n";
native("answer: missing session hint", ["--profile", "me@x.com", "-s=work", "click", "e1"], withStub({ "*": [ok(missing, missing, 1)] }));
native("answer: missing session hint, odd names", ["--profile", "a b", "-s=x'y", "click", "e1"], withStub({ "*": [ok("", "browser 'x' is not open\n", 1)] }));
native("answer: missing session through pw", ["pw", "click", "e1"], withStub({ "*": [ok("", missing, 1)] }));
const timeout = "Error: Extension connection timeout after 5000ms\n";
native("answer: extension timeout on open retries once", ["open", "example.com"], withStub({ open: [ok("", timeout, 1), ok("", timeout, 1)], close: [ok("closed\n")] }));
native("answer: extension timeout, then it works", ["-s=s1", "open", "x.com"], withStub({ open: [ok("", timeout, 1), ok("opened\n")], close: [ok("")] }));
native("answer: extension timeout with a token", ["snapshot"], { env: { PARITY_URL: `http://127.0.0.1:{port}/?profile=p1#key=${KEY}&token=tok`, PARITY_STUB: stub({ "*": [ok("", timeout, 1)] }) } });
native("answer: extension timeout, reload hint", ["snapshot"], withStub({ "*": [ok("", "Extension connection timeout; reload the Playwright extension\n", 1)] }));
native("answer: downloads", ["screenshot"], {
  ...withStub({ "*": [ok("saved\n", "", 0, { files: ["shots/a.png", "missing.png", "b c?.txt", "shots/a.png"] })] }, { "shots/a.png": { status: 200, raw: "PNG" }, "b c?.txt": { status: 200, raw: "text\n" } }),
  after: ["ls -A .rechrome .rechrome/output", "cat .rechrome/.gitignore .rechrome/README.md .rechrome/output/a.png", "find .rechrome -type f -perm -002 | sort"],
});
cases[cases.length - 1].env.PARITY_UMASK = "0";
// bun asks once more by itself when a connection it kept breaks, so how often each side asks is not compared.
const broken = (name, args, opts) => { native(name, args, opts); cases[cases.length - 1].after.splice(-1, 1, LOG_U); };
const png = { status: 200, raw: "PNG" }, drop = { drop: true };
const snapshotOf = (...reply) => withStub({ "*": [ok("done\n", "", 0, { files: ["page.yml", "a.png"] })] }, { "page.yml": reply, "a.png": png });
broken("answer: a download that breaks off once is asked for again", ["click", "e1"], { ...snapshotOf(drop, { status: 200, raw: "yml" }), after: ["ls -A .rechrome/output"] });
broken("answer: a download that breaks off twice: the click is done, the next file still comes", ["click", "e1"], { ...snapshotOf(drop), after: ["ls -A .rechrome/output"] });
broken("answer: a download that breaks off twice: a snapshot failed", ["--raw", "snapshot"], { ...snapshotOf(drop), after: ["ls -A .rechrome/output"] });
// An answer that isn't the file: asked for once more when it may pass (5xx), and never without a word.
const status = (code) => ({ status: code, raw: "no file here" }), saved = { after: ["ls -A .rechrome/output"] };
native("answer: a download fails with 502 for good: a snapshot failed", ["snapshot"], { ...snapshotOf(status(502)), ...saved });
native("answer: a download fails with 502 for good: the click is done", ["click", "e1"], { ...snapshotOf(status(502)), ...saved });
native("answer: a download fails with 503, then comes", ["snapshot"], { ...snapshotOf(status(503), { status: 200, raw: "yml" }), ...saved });
native("answer: a download is gone (404): the click is done", ["click", "e1"], { ...snapshotOf(status(404)), ...saved });
native("answer: a download is gone (404), of a command that failed", ["snapshot"], { ...withStub({ "*": [ok("", "no\n", 3, { files: ["page.yml"] })] }, { "page.yml": status(404) }), ...saved });
broken("answer: a download that breaks off twice: a file that was asked for", ["eval", "() => 1", "--filename", "x.json"], snapshotOf(drop));
broken("answer: a download that breaks off after a failure keeps its status", ["screenshot"], withStub({ "*": [ok("", "no\n", 3, { files: ["a.png"] })] }, { "a.png": drop }));
broken("answer: a download that breaks off in the middle", ["screenshot"], withStub({ "*": [ok("", "", 0, { files: ["a.png"] })] }, { "a.png": { socketBase64: Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nPNG").toString("base64") } }));
const chart = "chart-📈.png";
native("answer: downloads a screenshot with a supplementary Unicode character in its name", ["screenshot", "--filename=" + chart], {
  ...withStub({ "*": [ok("saved\n", "", 0, { files: [chart] })] }, { [chart]: { status: 200, raw: "PNG" } }),
  after: [`cat ".rechrome/output/${chart}"`],
});
native("answer: downloads keep an existing .gitignore", ["pdf"], {
  ...withStub({ "*": [ok("", "", 0, { files: ["x.pdf"] })] }, { "x.pdf": { status: 200, raw: "%PDF" } }),
  files: { ".rechrome/.gitignore": "keep\n" },
  after: ["ls -A .rechrome .rechrome/output", "cat .rechrome/.gitignore"],
});
native("answer: downloads into the repository's .rechrome", ["screenshot"], {
  ...withStub({ "*": [ok("", "", 0, { files: ["s.png"] })] }, { "s.png": { status: 200, raw: "P" } }),
  env: { PARITY_CD: "sub" },
  setup: ["git init -q -b main", commit, "mkdir sub"],
  after: ["ls -A .rechrome/output"],
});
cases[cases.length - 1].env.PARITY_STUB = stub({ "*": [ok("", "", 0, { files: ["s.png"] })] }, { "s.png": { status: 200, raw: "P" } });
native("answer: not JSON, 502", ["snapshot"], withStub({ "*": [{ status: 502, raw: "Bad Gateway" }] }));
native("answer: not JSON, 200 and long", ["snapshot"], withStub({ "*": [{ status: 200, raw: `  <html>${"x".repeat(300)}</html>` }] }));
native("answer: not JSON, empty 404", ["snapshot"], withStub({ "*": [{ status: 404, raw: "" }] }));
native("answer: 401 after an extension retry", ["open", "x.com"], withStub({ open: [ok("", timeout, 1), { status: 401, raw: "Unauthorized" }], close: [ok("")] }));
native("answer: 401, as the daemon sends it", ["snapshot"], withStub({ "*": [{ status: 401, raw: "Unauthorized", headers: { "Content-Type": "text/plain;charset=utf-8" } }] }));
back("answer: connection refused", "nothing was sent: a connection is tried before git runs, and a refused one goes back", ["snapshot"], { env: { PARITY_NO_STUB: "1", PARITY_URL: `http://127.0.0.1:9/#key=${KEY}` } });
native("answer: large output", ["snapshot"], withStub({ "*": [ok("line of output\n".repeat(8000))] }));

// ---- redaction ---------------------------------------------------------------------------
native("redact: clean text goes through", ["snapshot"], withStub({ "*": [ok("- button \"Save\" [ref=e5]\n- link \"Home\" [ref=e6]\n", "done\n")] }));
native("redact: a one-time code", ["snapshot"], withStub({ "*": [ok("Your verification code is 482913.\n", "")] }));
native("redact: a URL parameter", ["snapshot"], withStub({ "*": [ok("", "GET /cb?state=1&Token=abcdefghijkl&x=1\n")] }));
native("redact: keywords but nothing to redact", ["snapshot"], withStub({ "*": [ok("They said the key to the API is patience.\n")] }));
native("redact: RECH_REDACT=0", ["snapshot"], { env: { RECH_REDACT: "0", PARITY_STUB: stub({ "*": [ok("code 123456\n")] }) } });
native("redact: a Kelvin sign", ["snapshot"], withStub({ "*": [ok("KEY=1 and 20K\n")] }));
native("redact: lone surrogates with a keyword", ["snapshot"], { ...BYTES, ...withStub({ "*": [{ status: 200, raw: '{"status":0,"stdout":"pin \\ud800 123456\\n"}' }] }) });
native("redact: a long base64 run", ["snapshot"], withStub({ "*": [ok(`code 654321 ${"QUJD".repeat(1200)} otp 111222\n`)] }));
// rs/src/redact.rs starts redact.ts only where a rule could match: near misses, and what it must not miss.
native("redact: a page full of keywords", ["snapshot"], withStub({ "*": [ok("- link \"API keys\" [ref=e7]:\n  - /url: /settings/api-keys\n- text: tokens, secrets and passwords; Author: Ann. code 1234567, sk-short, eyes. key: something-54\n")] }));
native("redact: a key as an assignment", ["snapshot"], withStub({ "*": [ok("MY_SERVICE_TOKEN = \"q8Zr2mXw7LpT4nKc\"\n", "api_key: 'Lp4Tn8Kc2Yb6Hs0J'\n")] }));
native("redact: a key on the line after its name", ["snapshot"], withStub({ "*": [ok("password:\n\n  q8Zr2mXw7LpT4nKc")] }));
native("redact: letters that fold to ASCII", ["snapshot"], withStub({ "*": [ok("\u0130stanbul \u212aEY: q8Zr2mXw7LpT4nKc \u017fecret=Lp4Tn8Kc2Yb6Hs0J KEY=Yb6Hs0JLp4Tn8Kc2\n")] }));
native("redact: a code cut by a long run", ["snapshot"], withStub({ "*": [ok(`otp 111222${"A".repeat(4096)}\notp ${"-".repeat(4096)}333444 otp 555666\n`)] }));
native("redact: a secret in a long page", ["snapshot"], withStub({ "*": [ok(`${"- link \"API keys and tokens\" [ref=e7]\n".repeat(3000)}?token=abcdefghijkl\n`)] }));

// ---- the 70 s timeout -------------------------------------------------------------------
native("answer: no answer in 70 s", ["snapshot"], { timeout: 110, ...withStub({ "*": [{ status: 200, json: { status: 0 }, delay: 80000 }] }) });

// ---- round 1 of the review of PR #157: the verifier's cases, and more like them ----------
// A leading `--` is bun's (`bun rechrome.ts -- a` gives rechrome.ts ["a"]).
const typoUsage = "Unknown command: clik\n\nUsage: playwright-cli <command>\n  click <ref>     click\n  close           close\n";
native("v1: a leading -- (bun takes it), then a typo", ["--", "clik"], withStub({ "*": [ok("", typoUsage, 1)] }));
local("v1: a leading -- before --version", ["--", "--version"]);
back("v1: a leading -- alone", "rech's help is the JavaScript's", ["--"]);
native("v1: two leading --", ["--", "--", "snapshot"]);
// HOME is path.join()ed: `.` and `..` in it go back. On Windows rechrome's home is
// USERPROFILE (os.homedir()), and HOME only says where bun looks for .bunfig.toml:
// the binary answers these there, and the r8 case of USERPROFILE goes back.
const HOME_WHY = { linux: "a HOME with . or .. parts, which path.join resolves as text", darwin: "a HOME with . or .. parts, which path.join resolves as text" };
back("v1: HOME with a .. through a missing directory", HOME_WHY, ["snapshot"], {
  env: { PARITY_URL: null, HOME: "<ROOT>/missing/../h2", PARITY_FILL: "<ROOT>/h2/.rechrome/.env.local" },
  setup: [`mkdir -p <ROOT>/h2/.rechrome && printf 'RECHROME_URL=http://127.0.0.1:{port}/#key=${KEY}\\n' > <ROOT>/h2/.rechrome/.env.local`],
});
back("v1: HOME with a .. through a missing directory, a profile registry there", HOME_WHY, ["snapshot"], {
  env: { HOME: "<ROOT>/missing/../h4", PLAYWRIGHT_MCP_EXTENSION_ID: "ext-from-shell" },
  setup: ["mkdir -p <ROOT>/h4/.rechrome && printf 'me@example.com:\\n  extensionId: abc\\n  token: t\\n  profileDir: Default\\n' > <ROOT>/h4/.rechrome/profiles.yaml"],
});
back("v1: HOME with a .. after a symbolic link", HOME_WHY, ["snapshot"], {
  env: { PARITY_URL: null, HOME: "<ROOT>/h3/link/..", PARITY_FILL: "<ROOT>/h3/.rechrome/.env.local" },
  setup: ["mkdir -p <ROOT>/h3/.rechrome <ROOT>/deep/inner && ln -s <ROOT>/deep/inner <ROOT>/h3/link", `printf 'RECHROME_URL=http://127.0.0.1:{port}/#key=${KEY}\\n' > <ROOT>/h3/.rechrome/.env.local`],
});
back("v1: HOME with //", HOME_WHY, ["snapshot"], {
  env: { PARITY_URL: null, HOME: "<ROOT>//h5", PARITY_FILL: "<ROOT>/h5/.rechrome/.env.local" },
  setup: [`mkdir -p <ROOT>/h5/.rechrome && printf 'RECHROME_URL=http://127.0.0.1:{port}/#key=${KEY}\\n' > <ROOT>/h5/.rechrome/.env.local`],
});
// The answer as JavaScript reads it: truthiness, typeof, process.exit's rules.
native("v1: an answer without status", ["click", "e1"], withStub({ "*": [reply({ stdout: "clicked\n", stderr: "" })] }));
native("v1: an empty object answer", ["click", "e1"], withStub({ "*": [reply({})] }));
native("v1: a proxy's JSON error", ["click", "e1"], withStub({ "*": [{ status: 403, json: { error: "Forbidden" } }] }));
native("v1: the answer a JSON string", ["click", "e1"], withStub({ "*": [reply("hello")] }));
native("v1: the answer an array", ["click", "e1"], withStub({ "*": [reply([1])] }));
native("v1: status as a string", ["click", "e1"], withStub({ "*": [ok("x\n", "", "2")] }));
native("v1: status \" 0x10 \"", ["click", "e1"], withStub({ "*": [ok("x\n", "", " 0x10 ")] }));
native("v1: status \"0\" with a typo", ["clik"], withStub({ "*": [ok("", typoUsage, "0")] }));
native("v1: status \"\" with a typo", ["clik"], withStub({ "*": [ok("", typoUsage, "")] }));
native("v1: status 2147483648", ["click", "e1"], withStub({ "*": [ok("x\n", "", 2147483648)] }));
native("v1: status -2147483649", ["click", "e1"], withStub({ "*": [ok("x\n", "", -2147483649)] }));
native("v1: status 1e0", ["click", "e1"], withStub({ "*": [{ status: 200, raw: '{"status":1e0,"stdout":"e\\n"}' }] }));
native("v1: the same key twice in the answer", ["click", "e1"], withStub({ "*": [{ status: 200, raw: '{"status":0,"stdout":"a\\n","status":4}' }] }));
native("v1: existingSession 1 on open", ["open", "x.com"], withStub({ open: [ok("", "", 0, { existingSession: 1 })], goto: [ok("went\n")] }));
native("v1: existingSession \"\" (falsy)", ["tab-list"], withStub({ "*": [ok("t\n", "", 0, { existingSession: "" })] }));
native("v1: existingSession {} (truthy)", ["tab-list"], withStub({ "*": [ok("t\n", "", 0, { existingSession: {} })] }));
native("v1: stderr false", ["click", "e1"], withStub({ "*": [reply({ status: 0, stdout: "s\n", stderr: false })] }));
native("v1: stdout false and a typo", ["clik"], withStub({ "*": [reply({ status: 1, stdout: false, stderr: typoUsage })] }));
native("v1: stdout 0", ["click", "e1"], withStub({ "*": [reply({ status: 0, stdout: 0, stderr: "e\n" })] }));
native("v1: files as a string", ["screenshot"], { ...withStub({ "*": [ok("", "", 0, { files: "ab" })] }, { a: { status: 200, raw: "A" }, b: { status: 200, raw: "B" } }), after: ["ls -A .rechrome/output 2>&1 || true"] });
native("v1: files an empty string", ["click", "e1"], withStub({ "*": [reply({ status: 0, stdout: "s\n", files: "" })] }));
native("v1: files an empty array, existingSession false", ["click", "e1"], withStub({ "*": [reply({ status: 0, stdout: "s\n", files: [], existingSession: false })] }));
native("v1: files a number", ["click", "e1"], withStub({ "*": [reply({ status: 0, stdout: "s\n", files: 3 })] }));
native("v1: a file name that is a number, not found", ["screenshot"], { ...withStub({ "*": [ok("s\n", "", 0, { files: [5, null] })] }), after: ["ls -A .rechrome/output 2>&1 || true"] });
// Answers bun's fetch reads: compressed, informational, framed otherwise.
// Fixed bytes: zlib writes its operating system into a gzip header, and a
// compressor's output may change between releases.
const b64 = (text) => Buffer.from(text, "base64");
const encoded = (coding, bytes) => ({ status: 200, rawBase64: bytes.toString("base64"), headers: { "Content-Encoding": coding, "Content-Type": "application/json" } });
native("v1: a gzip-encoded answer (a compressing proxy)", ["snapshot"], withStub({ "*": [encoded("gzip", b64("H4sIAAAAAAAAA6tWKi5JLCktVrIy0AEyU/JLS5SslNKrMgsKUlNi8pTAgqlFRUBBpVoACFT76i0AAAA="))] }));
native("v1: a deflate-encoded answer", ["snapshot"], withStub({ "*": [encoded("deflate", b64("eJyrViouSSwpLVayMtABMlPyS0uUrJRSUtNyEktSU2LylMCiqUVFQFGlWgBySw9h"))] }));
native("v1: a raw deflate answer", ["snapshot"], withStub({ "*": [encoded("Deflate", b64("q1YqLkksKS1WsjLQATJT8ktLlKyUihLLFVJS03ISS1Jj8pTAEqlFRUAJpVoA"))] }));
native("v1: a br-encoded answer", ["snapshot"], withStub({ "*": [encoded("identity, br", b64("ixWAeyJzdGF0dXMiOjAsInN0ZG91dCI6ImJyb3RsaVxuIiwic3RkZXJyIjoiIn0D"))] }));
native("v1: a zstd-encoded answer", ["snapshot"], withStub({ "*": [encoded("zstd", b64("KLUv/SAqUQEAeyJzdGF0dXMiOjAsInN0ZG91dCI6InpzdGRcbiIsInN0ZGVyciI6IiJ9"))] }));
native("v1: gzip members one after another, then other bytes", ["snapshot"], withStub({ "*": [encoded("x-gzip", b64("H4sIAAAAAAAAA6tWKi5JLCktVgIAsAHYoQkAAAAfiwgAAAAAAAADszLQUSouSckvLVGyUiopz4/JUwILpBYVAQWUagFsqo9qIAAAAGp1bms="))] }));
native("v1: a coding bun does not know", ["snapshot"], withStub({ "*": [encoded("foo", Buffer.from(JSON.stringify({ status: 0, stdout: "as is\n", stderr: "" })))] }));
native("v1: a Content-Encoding header that is empty", ["click", "e1"], withStub({ "*": [{ status: 200, raw: JSON.stringify({ status: 0, stdout: "plain\n" }), headers: { "Content-Encoding": "" } }] }));
native("v1: many response headers", ["click", "e1"], withStub({ "*": [{ status: 200, json: { status: 0, stdout: "h\n" }, headers: Object.fromEntries(Array.from({ length: 140 }, (_, i) => [`X-H${i}`, "v"])) }] }));
const HEADERS = "bun 1.4 refuses more than 256 response headers, as the binary does; bun 1.5.0 takes them";
native("v1: more response headers than bun takes", ["click", "e1"], { skip: { linux: HEADERS, darwin: HEADERS, win32: HEADERS }, ...withStub({ "*": [{ status: 200, json: { status: 0, stdout: "h\n" }, headers: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`X-H${i}`, "v"])) }] }) });
native("v1: Transfer-Encoding with two codings", ["click", "e1"], withStub({ "*": [{ status: 200, json: { status: 0, stdout: "te\n" }, headers: { "Transfer-Encoding": "identity, chunked" } }] }));
native("v1: a Transfer-Encoding bun refuses", ["click", "e1"], withStub({ "*": [{ status: 200, json: { status: 0, stdout: "te\n" }, headers: { "Transfer-Encoding": "chunked, identity" } }] }));
native("v1: HTTP 300 with a JSON body", ["click", "e1"], withStub({ "*": [{ status: 300, json: { status: 0, stdout: "three hundred\n", stderr: "" } }] }));
native("v1: HTTP 304", ["click", "e1"], withStub({ "*": [{ status: 304, raw: "" }] }));
native("v1: HTTP 302 without a Location", ["click", "e1"], withStub({ "*": [{ status: 302, json: { status: 0, stdout: "not followed\n", stderr: "" } }] }));
// Connections that end.
native("v1: the daemon closes the connection without an answer", ["snapshot"], withStub({ "*": [{ drop: true }] }));
native("v1: the connection closes on the goto after open", ["open", "x.com"], withStub({ open: [ok("", "", 0, { existingSession: true })], goto: [{ drop: true }] }));
native("v1: the connection closes on the extension retry's close", ["open", "x.com"], withStub({ open: [ok("", timeout, 1)], close: [{ drop: true }] }));
// Downloads.
native("v1: a file download answered with a redirect", ["screenshot"], { ...withStub({ "*": [ok("saved\n", "", 0, { files: ["a.png"] })] }, { "a.png": { status: 302, raw: "", headers: { Location: "/files/b.png" } }, "b.png": { status: 200, raw: "PNG-B" } }), after: ["ls -A .rechrome/output 2>&1 || true", "cat .rechrome/output/a.png 2>&1 || true"] });
native("v1: a file download, gzip-encoded", ["screenshot"], { ...withStub({ "*": [ok("saved\n", "", 0, { files: ["a.txt"] })] }, { "a.txt": { status: 200, rawBase64: "H4sIAAAAAAAAA8tIzcnJ5wIAIDA6NgYAAAA=", headers: { "Content-Encoding": "gzip" } } }), after: ["cat .rechrome/output/a.txt 2>&1 || true"] });
native("v1: a file with a tab in its name", ["screenshot"], { ...withStub({ "*": [ok("", "", 0, { files: ["a\tb.png"] })] }, { "ab.png": { status: 200, raw: "TAB" }, "a\tb.png": { status: 200, raw: "RAW" } }), after: ["ls -A .rechrome/output | od -c | head", "cat .rechrome/output/* 2>&1 || true"] });
native("v1: an empty file", ["screenshot"], { ...withStub({ "*": [ok("", "", 0, { files: ["e.png"] })] }, { "e.png": { status: 200, raw: "" } }), after: ["ls -A .rechrome/output", "wc -c < .rechrome/output/e.png"] });
const odd = "a b\"<>`{}^|'[]%25;=@:$&+,!~*()\\x.png";
native("v1: a file name with every punctuation mark", ["screenshot"], { ...withStub({ "*": [ok("", "", 0, { files: [odd, "d/%2e%2e/up.png", "é/\u0000x"] })] }, { [odd]: { status: 200, raw: "ODD" } }), after: ["ls -A .rechrome/output"] });
// Other inputs.
native("v1: a profile with a quote and U+2028 in the extension hint", ["--profile", "a\"b c", "snapshot"], withStub({ "*": [ok("", timeout, 1)] }));
native("v1: a remote with a trailing newline in the branch name", ["snapshot"], { setup: ["git init -q -b 'main'", "git -c user.name=p -c user.email=p@example.com commit -q --allow-empty -m init", "git remote add origin 'https://example.com/o/r.git'"] });
native("v1: an empty first argument", [""]);
native("v1: an empty Unknown command line then a real one", ["clik"], withStub({ "*": [ok("", "Unknown command: \nUnknown command: clik\n  click <ref>  x\n", 1)] }));

// ---- Round 2 of verification (a): what bun's fetch and stdout make of odd answers.
// Most are ACCEPTED DEVIATIONS (see `deviation` below): not run where the binary
// answers them in its own words.
{
const NO_DEV_FULL = { win32: "no /dev/full on Windows", darwin: "no /dev/full on macOS" };
// The owner's decision of 2026-12-07: where the daemon's HTTP answer is malformed or
// unusual (bad or duplicate Content-Length, odd chunking or Transfer-Encoding,
// Content-Encoding failures, zstd frames, redirects, 204/205/304 bodies, deep nesting
// or other values rechrome's daemon never sends, bun's own fetch error wording), the
// binary may answer in its own words instead of bun's. Everything a well-formed answer
// of rechrome's own daemon produces stays byte for byte the TypeScript's (every other
// case in this file), and every hand-back is still decided before anything is sent.
const ACCEPTED = "accepted deviation (owner, 2026-12-07): a malformed or unusual HTTP answer, which the binary answers in its own words, not bun's";
const deviation = (name, args, opts = {}) => native(name, args, { ...opts, skip: { linux: ACCEPTED, darwin: ACCEPTED, win32: ACCEPTED, ...(opts.skip ?? {}) } });
deviation("answer: a redirect", ["snapshot"], withStub({ "*": [{ status: 302, raw: "", headers: { Location: "/elsewhere" } }] }));
const raw = (text) => ({ socketBase64: Buffer.from(text, "latin1").toString("base64") });
const head = (status, headers, body = BODY) => raw(`${status}\r\n${headers.map((h) => `${h}\r\n`).join("")}Connection: close\r\n\r\n${body}`);
const BODY = JSON.stringify({ status: 0, stdout: "answered\n", stderr: "" });
const L = BODY.length;
const hex = L.toString(16);

// ---- 1. Heads bun's fetch rejects with a message (rechrome.ts prints it, the TCP
// probe, exit 1); the binary says NO_NATIVE instead (Fetch::Unreadable).
deviation("r2a: Content-Length empty (bun: InvalidContentLength)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", ["Content-Length: "])] }));
deviation("r2a: Content-Length +N (bun: InvalidContentLength)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", [`Content-Length: +${L}`])] }));
deviation("r2a: two different Content-Length (bun: InvalidContentLength)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", [`Content-Length: ${L}`, `Content-Length: ${L + 1}`])] }));
deviation("r2a: Content-Length beyond 64 bits (bun: InvalidContentLength)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", ["Content-Length: 99999999999999999999999"])] }));
deviation("r2a: a header name with a space (bun: Malformed_HTTP_Response)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", ["X A: b", `Content-Length: ${L}`])] }));
deviation("r2a: an obs-fold header line (bun: Malformed_HTTP_Response)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", ["X-A: a", " b", `Content-Length: ${L}`])] }));
deviation("r2a: lower-case http/1.1 (bun: Malformed_HTTP_Response)", ["click", "e1"], withStub({ "*": [head("http/1.1 200 OK", [`Content-Length: ${L}`])] }));
deviation("r2a: a control character in the reason phrase (bun: Malformed_HTTP_Response)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 a\x01b", [`Content-Length: ${L}`])] }));
deviation("r2a: DEL in a header value (bun: Malformed_HTTP_Response)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", ["X-A: a\x7fb", `Content-Length: ${L}`])] }));
deviation("r2a: 199 with a body before the answer (bun: Malformed_HTTP_Response)", ["click", "e1"], withStub({ "*": [raw(`HTTP/1.1 199 X\r\nContent-Length: 3\r\n\r\nabcHTTP/1.1 200 OK\r\nContent-Length: ${L}\r\nConnection: close\r\n\r\n${BODY}`)] }));
deviation("r2a: a malformed head on the goto after open (committed)", ["open", "x.com"], withStub({ open: [ok("", "", 0, { existingSession: true })], goto: [head("HTTP/1.1 200 OK", ["X A: b", `Content-Length: ${L}`])] }));
// ---- 2. Heads bun reads that httparse refuses.
deviation("r2a: two spaces after HTTP/1.1 (bun reads it)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1  200 OK", [`Content-Length: ${L}`])] }));
// ---- 3. Bodies bun does not read: 204, 205 and 304 have none, whatever the framing.
deviation("r2a: 204 with a Content-Length and a JSON body", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 204 No Content", [`Content-Length: ${L}`])] }));
deviation("r2a: 304 with a Content-Length and a JSON body", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 304 Not Modified", [`Content-Length: ${L}`])] }));
deviation("r2a: 205 with a JSON body", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 205 Reset Content", [`Content-Length: ${L}`])] }));
deviation("r2a: 205 without framing", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 205 Reset Content", [])] }));
// ---- 4. Chunk sizes bun refuses (res.text() rejects: rechrome.ts dies) and the binary reads.
const chunked = (sizeLine) => head("HTTP/1.1 200 OK", ["Transfer-Encoding: chunked"], `${sizeLine}\r\n${BODY}\r\n0\r\n\r\n`);
deviation("r2a: a chunk size with a trailing space", ["click", "e1"], withStub({ "*": [chunked(`${hex} `)] }));
deviation("r2a: a chunk size with a leading space", ["click", "e1"], withStub({ "*": [chunked(` ${hex}`)] }));
deviation("r2a: a chunk size with a + sign", ["click", "e1"], withStub({ "*": [chunked(`+${hex}`)] }));
deviation("r2a: a chunk size, a tab, then an extension", ["click", "e1"], withStub({ "*": [chunked(`${hex}\t;x=1`)] }));
// ---- 5. The extension retry's close: rechrome.ts ignores a body it cannot read
// (`.catch(() => {})`), including one its Content-Encoding does not decode.
const timeout = "Error: Extension connection timeout after 5000ms\n";
deviation("r2a: the retry's close answers with a broken gzip body", ["open", "x.com"], withStub({ open: [ok("", timeout, 1), ok("opened\n")], close: [{ status: 200, raw: "not gzip at all", headers: { "Content-Encoding": "gzip" } }] }));
deviation("r2a: the retry's close answers with a truncated gzip body", ["open", "x.com"], withStub({ open: [ok("", timeout, 1), ok("opened\n")], close: [{ status: 200, rawBase64: "H4sIAAAAAAAAA6tWKi5JLCktVrIy0AEyU/JLS5SslNKrMgsKUlNi8pTAgqlFRUBBpVoA", headers: { "Content-Encoding": "gzip" } }] }));

// ---- 6. A stdout that fails with an error other than EPIPE: run()'s write
// rejects and rechrome.ts dies (exit 1, before any download). A stdout that is a
// device other than /dev/null goes back before anything is sent (gate::stdout_device);
// --handback cannot see it (the stand-in's marker goes to /dev/full), so the two
// count as answered by the binary, and "stdout a device" below shows it.
native("r2a: stdout is /dev/full", ["snapshot"], { env: { PARITY_STDOUT: "/dev/full" }, skip: NO_DEV_FULL });
native("r2a: stdout is /dev/full, with a download", ["screenshot"], { skip: NO_DEV_FULL, env: { PARITY_STDOUT: "/dev/full", PARITY_STUB: stub({ "*": [ok("saved\n", "", 0, { files: ["a.png"] })] }, { "a.png": { status: 200, raw: "PNG" } }) }, after: ["ls -A .rechrome/output 2>&1 || true"] });
// ---- 7. Redirects after the answer: fetch follows them, the binary says NO_NATIVE.
deviation("r2a: the goto after open is redirected (307)", ["open", "x.com"], withStub({ open: [ok("", "", 0, { existingSession: true })], goto: [{ status: 307, raw: "", headers: { Location: "/v2/run" } }] }));
deviation("r2a: the retry's close is redirected (302)", ["open", "x.com"], withStub({ open: [ok("", timeout, 1), ok("opened\n")], close: [{ status: 302, raw: "", headers: { Location: "/elsewhere" } }] }));
deviation("r2a: a download redirected to a non-ASCII Location", ["screenshot"], { ...withStub({ "*": [ok("saved\n", "", 0, { files: ["a.png"] })] }, { "a.png": { status: 302, raw: "", headers: { Location: "/files/\u00e9.png" } }, "\u00e9.png": { status: 200, raw: "E" } }), after: ["ls -A .rechrome/output 2>&1 || true", "cat .rechrome/output/a.png 2>&1 || true"] });

// ---- 8. stdout/stderr that are not strings, on the paths where rechrome.ts does not
// die: redact() throws on any non-string (text.toLowerCase is not a function) and
// scrub keeps the value, so text that "may redact" changes nothing in the TypeScript.
const typo = "Unknown command: clik\n  click <ref>  x\n";
deviation("r2a: stderr an array, a typo, and a keyword (the hint)", ["clik"], withStub({ "*": [{ status: 200, json: { status: 1, stdout: "", stderr: [typo, "api key token"] } }] }));
deviation("r2a: stdout an array with a keyword, existing session on open (goto)", ["open", "x.com"], withStub({ open: [{ status: 200, json: { status: 0, stdout: ["secret token=abcdefghijkl"], stderr: "", existingSession: true } }], goto: [ok("went\n")] }));
deviation("r2a: stderr an array with the extension timeout and a keyword (the retry)", ["open", "x.com"], withStub({ open: [{ status: 200, json: { status: 1, stdout: "", stderr: ["Error: Extension connection timeout", "password"] } }, ok("opened\n")], close: [ok("")] }));
// ---- 9. Values nested deeper than the stack: the binary's Value::clone recurses.
// The stub's answers are written by a script in the case's directory (too big for the environment).
const deepGen = (open) => [
  'const d = "[".repeat(1e6) + "]".repeat(1e6);',
  open
    ? 'const run = { open: [{ status: 200, raw: `{"status":0,"existingSession":true,"stdout":${d}}` }], goto: [{ status: 200, json: { status: 0, stdout: "went\\n" } }] };'
    : 'const run = { "*": [{ status: 200, raw: `{"status":0,"stdout":${d}}` }] };',
  "process.stdout.write(JSON.stringify({ run }));",
].join("\n") + "\n";
const deep = (open) => ({ env: { PARITY_STUB: "@<ROOT>/deep-stub.json" }, files: { "gen-deep.mjs": deepGen(open) }, setup: ["node gen-deep.mjs > <ROOT>/deep-stub.json"] });
deviation("r2a: stdout an array nested 1,000,000 deep", ["click", "e1"], deep(false));
deviation("r2a: stdout nested 1,000,000 deep, existing session on open (goto)", ["open", "x.com"], deep(true));

// ---- 10. Downloads read with the same framing: a 2xx without a body (204/205)
// writes an empty file in the TypeScript; a chunk size bun refuses kills it.
const shot = (files, after = ["ls -A .rechrome/output 2>&1 || true", "for f in .rechrome/output/*; do printf '%s: ' \"$f\"; cat \"$f\"; echo; done 2>&1 || true"]) => ({ ...withStub({ "*": [ok("saved\n", "", 0, { files: Object.keys(files) })] }, files), after });
deviation("r2a: a download answered 204 with a Content-Length", ["screenshot"], shot({ "a.png": head("HTTP/1.1 204 No Content", ["Content-Length: 3"], "PNG") }));
deviation("r2a: a download answered 205 with a body", ["screenshot"], shot({ "a.png": head("HTTP/1.1 205 Reset Content", [], "PNG") }));
deviation("r2a: a download with a chunk size bun refuses", ["screenshot"], shot({ "a.png": head("HTTP/1.1 200 OK", ["Transfer-Encoding: chunked"], "3 \r\nPNG\r\n0\r\n\r\n") }));

// (Pipes even in the --tty pass: the wrapper replaces stdout with its own pipe,
// and a terminal capture of 300 KB is lossy on macOS runners.)
// ---- 11. A stdout pipe in non-blocking mode (shared with a parent that set O_NONBLOCK,
// read slowly): bun waits for the pipe and writes everything; the binary's write_all
// stops at EAGAIN and the rest of the output is lost (here 64 KiB of 300 KB arrive).
native("r2a: a non-blocking stdout pipe and 300 KB of output", ["snapshot"], { tty: false, handback: "a stdout or stderr in non-blocking mode goes back to the JavaScript (gate.rs)", skip: { win32: "no O_NONBLOCK pipe from python on Windows" }, env: { PARITY_NONBLOCK_STDOUT: "1", PARITY_STUB: "@<ROOT>/big-stub.json" }, files: { "gen-big.mjs": 'process.stdout.write(JSON.stringify({ run: { "*": [{ status: 200, json: { status: 0, stdout: "row\\n".repeat(75000), stderr: "" } }] } }));\n' }, setup: ["node gen-big.mjs > <ROOT>/big-stub.json"], normalize: [["(?:row\\n){1000}", "<1000 rows>\n"], ["(?:row\\n)+", "<fewer rows>\n"]] });

// ---- 12. Transfer-Encoding and Content-Encoding as bun reads them.
deviation("r2a: 204 with Transfer-Encoding: gzip (bun: no body)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 204 No Content", ["Transfer-Encoding: gzip"], "")] }));
deviation("r2a: Transfer-Encoding: gzip with a Content-Length (bun reads the body as it is)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", ["Transfer-Encoding: gzip", `Content-Length: ${L}`])] }));
deviation("r2a: Transfer-Encoding: gzip without a length (bun reads to the end)", ["click", "e1"], withStub({ "*": [head("HTTP/1.1 200 OK", ["Transfer-Encoding: gzip"])] }));
const enc = (coding, base64) => ({ status: 200, rawBase64: base64, headers: { "Content-Encoding": coding, "Content-Type": "application/json" } });
deviation("r2a: zstd with a skippable frame first", ["snapshot"], withStub({ "*": [enc("zstd", "UCpNGAQAAAABAgMEKLUv/SApSQEAeyJzdGF0dXMiOjAsInN0ZG91dCI6ImVuY1xuIiwic3RkZXJyIjoiIn0=")] }));
deviation("r2a: stdout nested 2,000 deep (String() would throw, nothing calls it), existing session on open (goto)", ["open", "x.com"], withStub({ open: [{ status: 200, raw: `{"status":0,"existingSession":true,"stdout":${"[".repeat(2000)}${"]".repeat(2000)}}` }], goto: [ok("went\n")] }));
// Round 2 (b): Transfer-Encoding lists bun refuses, and a 401.
deviation("r2b: Transfer-Encoding: x, chunked", ["snapshot"], withStub({ "*": [head("HTTP/1.1 200 OK", ["Transfer-Encoding: x, chunked"], `${hex}\r\n${BODY}\r\n0\r\n\r\n`)] }));
deviation("r2b: Transfer-Encoding: chunked, chunked", ["snapshot"], withStub({ "*": [head("HTTP/1.1 200 OK", ["Transfer-Encoding: chunked, chunked"], `${hex}\r\n${BODY}\r\n0\r\n\r\n`)] }));
deviation("r2b: Transfer-Encoding: chunked given twice", ["snapshot"], withStub({ "*": [head("HTTP/1.1 200 OK", ["Transfer-Encoding: chunked", "Transfer-Encoding: chunked"], `${hex}\r\n${BODY}\r\n0\r\n\r\n`)] }));
deviation("r2b: Transfer-Encoding: deflate with a Content-Length", ["snapshot"], withStub({ "*": [head("HTTP/1.1 200 OK", ["Transfer-Encoding: deflate", `Content-Length: ${L}`])] }));
native("r2b: a 401 reaches the daemon once", ["snapshot"], withStub({ "*": [{ status: 401, raw: "unauthorized" }] }));
// What stays native, with a stdout that refuses every write.
local("r2b: --version with stdout /dev/full", ["--version"], { env: { PARITY_STDOUT: "/dev/full" }, skip: NO_DEV_FULL });
local("r2b: not connected with stdout /dev/full", ["snapshot"], { env: { PARITY_URL: null, PARITY_STDOUT: "/dev/full" }, skip: NO_DEV_FULL });
// Round 3 (a): a stdout or stderr in non-blocking mode that cannot take the text at
// once (a pipe a parent shares with other writers and reads slowly): bun waits and
// writes all of it; write_all would stop at EAGAIN. gate::startup hands every
// invocation with O_NONBLOCK on fd 1 or 2 back, before anything is printed.
const NONBLOCK = "a stdout or stderr in non-blocking mode goes back to the JavaScript (gate.rs)";
const NB = { tty: false, skip: { win32: "no O_NONBLOCK pipe from python on Windows" }, handback: NONBLOCK };
local("r3a: --version into a full non-blocking stdout pipe", ["--version"], { ...NB, env: { PARITY_NONBLOCK_FULL: "stdout:65536" } });
local("r3a: --version into a nearly full non-blocking stdout pipe", ["--version"], { ...NB, env: { PARITY_NONBLOCK_FULL: "stdout:65520" } });
local("r3a: --version with an empty non-blocking stderr pipe", ["--version"], { ...NB, env: { PARITY_NONBLOCK_FULL: "stderr:0" } });
local("r3a: not connected into a full non-blocking stderr pipe", ["snapshot"], { ...NB, env: { PARITY_URL: null, PARITY_NONBLOCK_FULL: "stderr:65536" } });
local("r3a: not connected into a nearly full non-blocking stderr pipe", ["click", "e1"], { ...NB, env: { PARITY_URL: null, PARITY_NONBLOCK_FULL: "stderr:65450" } });
local("r3a: not connected with an empty non-blocking stdout pipe", ["snapshot"], { ...NB, env: { PARITY_URL: null, PARITY_NONBLOCK_FULL: "stdout:0" } });
local("r3a: --version, a 100 KB version on a non-blocking stdout pipe", ["--version"], { ...NB, env: { PARITY_NONBLOCK_STDOUT: "1", PARITY_PACKAGE_JSON: JSON.stringify({ name: "rechrome", version: `1.0.0-${"x".repeat(100000)}` }) }, normalize: [["x{1000}", "<1000 x>"]] });
}

// ---- Round 4: files that are not regular files (the verifier's cases). Wherever the
// binary reads a file bun or rechrome.ts may also read, it stats it first and hands
// back, before opening it, anything but a regular file: a FIFO's writer is left for
// the JavaScript, and nothing waits on a FIFO without one or reads /dev/zero forever.
{
const POSIX = { skip: { win32: "no FIFO or /dev/zero on Windows" } };
const NOT_REGULAR = "not a regular file: handed back before it is opened";
// On macOS these two timed out in CI at 291dfb8, where the JavaScript is started as the
// package's entry rechrome-cli.mjs (both sides run it: the binary hands back without
// opening the FIFO). They passed with `bun rechrome.ts` at 28f314e: for the owner.
const FIFO_WRITER = { skip: { win32: "no FIFO or /dev/zero on Windows", darwin: "timed out on macOS with rechrome-cli.mjs as the entry, on both sides (the binary hands back without opening the FIFO)" } };
back("r4: .rechrome/.env.local a FIFO with a one-shot writer", NOT_REGULAR, ["snapshot"], {
  ...FIFO_WRITER,
  setup: ["mkdir -p .rechrome && mkfifo .rechrome/.env.local", "(printf 'RECH_IDENTITY=cwd\\n' > .rechrome/.env.local) </dev/null >/dev/null 2>&1 &"],
  // Lets a writer that nobody read go (opening a FIFO for reading and writing does not wait).
  after: ["exec 3<>.rechrome/.env.local; echo released"],
});
// (A .env.local in the current directory goes back by its name alone, unopened: bun
// loads it itself. Under bun, a FIFO there made rechrome.ts wait without end.)
back("r4: ~/.rechrome/.env.local a FIFO with a one-shot writer", NOT_REGULAR, ["snapshot"], {
  ...FIFO_WRITER,
  setup: ["mkdir -p <HOME>/.rechrome && mkfifo <HOME>/.rechrome/.env.local", "(printf 'RECH_IDENTITY=cwd\\n' > <HOME>/.rechrome/.env.local) </dev/null >/dev/null 2>&1 &"],
  after: ["exec 3<><HOME>/.rechrome/.env.local; echo released"],
});
back("r4: package.json a FIFO with no writer", NOT_REGULAR, ["snapshot"], { ...POSIX, setup: ["mkfifo package.json"] });
back("r4: tsconfig.json a link to /dev/zero", NOT_REGULAR, ["snapshot"], { ...POSIX, setup: ["ln -s /dev/zero tsconfig.json"] });
back("r4: jsconfig.json above a directory", NOT_REGULAR, ["snapshot"], { ...POSIX, setup: ["mkdir -p ../jsconfig.json"] });
// Goes back (gate::stdout_device), but --handback cannot see it: the stand-in's
// marker goes to /dev/zero. Marked as /dev/full's cases are.
native("r4: stdout a device (/dev/zero)", ["snapshot"], { ...POSIX, env: { PARITY_STDOUT: "/dev/zero" } });
native("r4: stdout /dev/null stays native", ["snapshot"], { ...POSIX, env: { PARITY_STDOUT: "/dev/null" } });
}

// ---- Round 4: the daemon's own answers, as serve.ts's /run and /files handlers send
// them (Bun.serve: Response.json is application/json;charset=utf-8, text is
// text/plain;charset=utf-8, a file has its length, a download picked up once is
// streamed, i.e. chunked).
{
const J = { "Content-Type": "application/json;charset=utf-8" };
const T = { "Content-Type": "text/plain;charset=utf-8" };
const daemon = (json, status = 200) => ({ status, json, headers: J });
const text = (raw, status) => ({ status, raw, headers: T });
const adminMessage = "This is a management key for the settings page (rechrome.pages.dev/admin); it never opens a browser session. Make a share for that: rech share <profile>.";
native("daemon: a command's answer", ["click", "e3"], withStub({ "*": [daemon({ status: 0, stdout: "### Ran Playwright code\n```js\nawait page.click('e3');\n```\n", stderr: "", files: [] })] }));
native("daemon: the command failed", ["click", "e99"], withStub({ "*": [daemon({ status: 1, stdout: "", stderr: "Error: Ref e99 not found in the current page snapshot.\n", files: [] })] }));
native("daemon: the command timed out", ["snapshot"], withStub({ "*": [daemon({ status: 1, stdout: "", stderr: "Command timed out after 60s\n", files: [] })] }));
native("daemon: bare open on a session with tabs", ["open"], withStub({ open: [daemon({ status: 0, stdout: "- 0: (current) [Example](https://example.com/)\n", stderr: '[rech] session "w-1a2b" already has open tabs:\n', files: [], existingSession: true })] }));
native("daemon: an admin key (403)", ["snapshot"], withStub({ "*": [daemon({ status: 1, stdout: "", stderr: `[rech] ${adminMessage}\n`, error: adminMessage }, 403)] }));
native("daemon: a device waiting for approval (403)", ["snapshot"], withStub({ "*": [daemon({ status: 1, stdout: "", stderr: "[rech] Waiting for the host to approve this device (laptop, d1). On the host: rech share approve team d1\n", error: "Waiting for the host to approve this device (laptop, d1). On the host: rech share approve team d1", pending: true }, 403)] }));
native("daemon: an invite used as a key (403)", ["snapshot"], withStub({ "*": [daemon({ status: 1, stdout: "", stderr: "[rech] This link is an invite: run `rech connect '<link>'` once to register this device.\n", error: "This link is an invite: run `rech connect '<link>'` once to register this device." }, 403)] }));
native("daemon: a profile the share does not cover (403)", ["--profile", "other", "snapshot"], withStub({ "*": [daemon({ status: 1, stdout: "", stderr: "\"other\" is not shared by this link. It shares: me@example.com.\n" }, 403)] }));
native("daemon: an unreadable request (400)", ["snapshot"], withStub({ "*": [daemon({ status: 1, stdout: "", stderr: "Invalid JSON or request exceeds 3 MiB\n" }, 400)] }));
native("daemon: a wrong path prefix (404 text)", ["snapshot"], withStub({ "*": [text("rech server: nothing at this path\n", 404)] }));
native("daemon: a key it does not know (401)", ["click", "e1"], withStub({ "*": [text("Unauthorized", 401)] }));
native("daemon: a snapshot file to download", ["snapshot", "--filename=page.yml"], {
  ...withStub({ "*": [daemon({ status: 0, stdout: "### Snapshot\n- [Snapshot](page.yml)\n", stderr: "", files: ["page.yml"] })] }, { "page.yml": text("- button \"Save\" [ref=e5]\n", 200) }),
  after: ["ls -A .rechrome/output", "cat .rechrome/output/page.yml"],
});
native("daemon: a browser download streamed once, one withheld, one gone", ["click", "e7"], {
  ...withStub({ "*": [daemon({ status: 0, stdout: "clicked\n", stderr: "", files: ["downloads/report.pdf", "downloads/secret.yml", "downloads/old.png"] })] }, {
    "downloads/report.pdf": { status: 200, raw: "%PDF-1.7 report", chunked: true, headers: {} },
    "downloads/secret.yml": text("Forbidden", 403),
    "downloads/old.png": text("Not found", 404),
  }),
  after: ["ls -A .rechrome/output", "cat .rechrome/output/report.pdf"],
});
native("daemon: a screenshot (a file with its length)", ["screenshot"], {
  ...withStub({ "*": [daemon({ status: 0, stdout: "### Result\n- [Screenshot of viewport](.playwright-cli/page-2026-12-08T10-00-00-000Z.png)\n", stderr: "", files: [".playwright-cli/page-2026-12-08T10-00-00-000Z.png"] })] }, { ".playwright-cli/page-2026-12-08T10-00-00-000Z.png": { status: 200, rawBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", headers: { "Content-Type": "image/png" } } }),
  after: ["ls -A .rechrome/output", "od -An -tx1 .rechrome/output/page-2026-12-08T10-00-00-000Z.png | head -2"],
});
native("daemon: a password masked in the answer, a code redacted here", ["snapshot"], withStub({ "*": [daemon({ status: 0, stdout: "- textbox \"Password\" [ref=e2]: ********\n- text: Your code is 482913\n", stderr: "", files: [] })] }));
native("daemon: an answer that takes 2 s", ["snapshot"], withStub({ "*": [{ ...daemon({ status: 0, stdout: "slow\n", stderr: "", files: [] }), delay: 2000 }] }));
}

// ---- Round 5 (fix round 1 of the native browser commands).
{
const shotStub = (stdout = "saved\n", status = 0) => withStub({ "*": [ok(stdout, "", status, { files: ["shot.png"] })] }, { "shot.png": { status: 200, raw: "PNG" } });
const OUT = ["ls -A .rechrome/output 2>&1 || true", "cat .rechrome/output/shot.png 2>&1 || true"];
const POSIX = { win32: "needs a symbolic link, or a git that is a shell script, neither of which Windows has here" };
// 1. stdout's reader goes away and the answer lists a download: run() takes EPIPE as
// no error, and bun's report of it (an 'error' event nothing listened to, printed
// while the download ran) is kept quiet in rechrome.ts now.
native("r5: stdout's reader gone at once, with a download", ["screenshot"], { ...shotStub(), env: { ...shotStub().env, PARITY_STDOUT_GONE: "0" }, after: OUT });
native("r5: stdout's reader gone at once, status 7, with a download", ["screenshot"], { ...shotStub("saved\n", 7), env: { ...shotStub("saved\n", 7).env, PARITY_STDOUT_GONE: "0" }, after: OUT });
native("r5: stdout's reader gone at once, without a download", ["snapshot"], { env: { PARITY_STDOUT_GONE: "0" } });
native("r5: stdout's reader gone after 5 bytes of 300 KB, with a download", ["screenshot"], {
  env: { PARITY_STDOUT_GONE: "5", PARITY_STUB: "@<ROOT>/big-stub.json" },
  files: { "gen-big.mjs": 'process.stdout.write(JSON.stringify({ run: { "*": [{ status: 200, json: { status: 0, stdout: "row\\n".repeat(75000), stderr: "", files: ["shot.png"] } }] }, files: { "shot.png": { status: 200, raw: "PNG" } } }));\n' },
  setup: ["node gen-big.mjs > <ROOT>/big-stub.json"],
  after: OUT,
});
// The large write above can get either EPIPE or ENOTCONN on macOS.
// Exercise the latter on every run, including the file and request checks.
native("r5: stdout gets ENOTCONN on macOS, with a download", ["screenshot"], {
  skip: { linux: "macOS socket behavior", win32: "macOS socket behavior" },
  env: { ...shotStub().env, PARITY_UNCONNECTED_STDOUT: "1" },
  after: OUT,
});
// 2. This machine cannot save a download: rechrome.ts names the failure's code, and
// exits 1 when the file was the point of the command; the binary says the same.
native("r5: a directory where a click's snapshot goes: the click is done, the next file is saved", ["click", "e1"], { ...snapshotOf({ status: 200, raw: "yml" }), setup: ["mkdir -p .rechrome/output/page.yml"], ...saved });
native("r5: .rechrome is a file: the click is done", ["click", "e1"], { ...shotStub(), files: { ".rechrome": "not a directory\n" }, after: ["cat .rechrome"] });
native("r5: a directory where the download goes", ["screenshot"], { ...withStub({ "*": [ok("", "", 0, { files: ["a.png"] })] }, { "a.png": { status: 200, raw: "new" } }), setup: ["mkdir -p .rechrome/output/a.png"], after: ["ls -A .rechrome/output/a.png 2>&1 || true"] });
native("r5: a directory where the second download goes", ["screenshot"], { ...withStub({ "*": [ok("saved\n", "", 3, { files: ["a.png", "b.png"] })] }, { "a.png": { status: 200, raw: "A" }, "b.png": { status: 200, raw: "B" } }), setup: ["mkdir -p .rechrome/output/b.png"], after: ["ls -A .rechrome/output 2>&1 || true"] });
// On Windows a file there that is hidden, a system file or a read-only one: bun
// does not replace it (EPERM). attrib is Windows'; elsewhere these are plain files.
const marked = (flag) => {
  const attrib = (f) => `if command -v attrib.exe >/dev/null; then attrib.exe ${f} '.rechrome\\output\\a.png'; fi`;
  return { ...withStub({ "*": [ok("", "", 0, { files: ["a.png"] })] }, { "a.png": { status: 200, raw: "new" } }), setup: ["mkdir -p .rechrome/output && printf old > .rechrome/output/a.png", attrib(`+${flag}`)], after: ["cat .rechrome/output/a.png", attrib(`-${flag}`)] };
};
native("r5: a hidden file where the download goes", ["screenshot"], marked("h"));
native("r5: a system file where the download goes", ["screenshot"], marked("s"));
native("r5: a read-only file where the download goes", ["screenshot"], marked("r"));
native("r5: .rechrome is a file", ["screenshot"], { ...shotStub(), files: { ".rechrome": "not a directory\n" }, after: ["cat .rechrome"] });
native("r5: .rechrome/output is a file", ["screenshot"], { ...shotStub(), files: { ".rechrome/output": "not a directory\n" }, after: ["ls -A .rechrome", "cat .rechrome/output"] });
native("r5: .rechrome/.gitignore is a dangling link into a missing directory", ["screenshot"], { ...shotStub(), skip: POSIX, setup: ["mkdir -p .rechrome && ln -s missing/x .rechrome/.gitignore"], after: ["ls -A .rechrome"] });
// 3. A stdout that fails otherwise (here a regular file's write is refused: not the
// case on any machine the cases run on; /dev/full, a device, goes back, see r2a).
// 4. Commands main added: rech's own `client-daemon` and the `network` command,
// which rechrome.ts checks and rewrites itself: both go back.
back("r5: rech client-daemon --help", "client-daemon is one of rech's own commands (RECH_COMMANDS)", ["client-daemon", "--help"]);
back("r5: rech CLIENT-DAEMON --help", "client-daemon is one of rech's own commands (RECH_COMMANDS)", ["CLIENT-DAEMON", "--help"]);
// `rech upgrade` itself the binary hands to updates.mjs (it asks the registry: no case);
// its help is rechrome.ts's.
back("r5: rech upgrade --help", "the help of upgrade, one of rech's own commands, is rechrome.ts's", ["upgrade", "--help"]);
back("r5: rech UPGRADE -h", "the help of upgrade, one of rech's own commands, is rechrome.ts's", ["UPGRADE", "-h"]);
back("r5: network --help", "rechrome.ts prints the network usage itself", ["network", "--help"]);
back("r5: network with no action", "rechrome.ts checks the network arguments itself (exit 2)", ["network"]);
back("r5: network with a bad action", "rechrome.ts checks the network arguments itself (exit 2)", ["network", "bogus"]);
back("r5: network start --json", "rechrome.ts rewrites the network arguments for the daemon", ["network", "start", "--json"]);
back("r5: -s=x network dump", "rechrome.ts rewrites the network arguments for the daemon", ["-s=x", "network", "dump"]);
// 5. An answer that says it was not replayed (the client daemon's, for a request it
// could not finish) is not retried, even where it shows the extension timeout.
native("r5: notReplayed with an extension timeout: no retry", ["open", "x.com"], withStub({ open: [ok("", "Error: Extension connection timeout after 5000ms\n", 1, { notReplayed: true }), ok("opened\n")] }));
native("r5: notReplayed false: the retry as before", ["open", "x.com"], withStub({ open: [ok("", "Error: Extension connection timeout after 5000ms\n", 1, { notReplayed: false }), ok("opened\n")] }));
// Nor one that says whether anything was sent (the WebRTC bridge's): shown as it is.
for (const said of ["notSent", "notReplayed"])
  native(`answer: 502 with ${said}`, ["open", "x.com"], withStub({ open: [{ status: 502, json: { status: 1, stdout: "", stderr: "[rech] WebRTC: no answer\n", [said]: true } }, ok("opened\n")] }));
// 6. git slower than the daemon's idle limit (Bun.serve's 10 s, here 1 s against git's
// 1.5 s): no connection waits on the daemon while git runs.
native("r5: git slower than the daemon's idle limit", ["snapshot"], { skip: POSIX, env: { PARITY_IDLE_MS: "1000", PARITY_SLOW_GIT: "1500" } });
native("r5: git slower than the daemon's idle limit, in a repository", ["snapshot"], { skip: POSIX, env: { PARITY_IDLE_MS: "1000", PARITY_SLOW_GIT: "1500" }, setup: ["git init -q -b main", "git -c user.name=p -c user.email=p@example.com commit -q --allow-empty -m init"] });
// 7. Through the JavaScript's persistent client daemon (rechrome.ts's default; every
// other case sets RECH_NO_CLIENT_DAEMON=1, so that no case leaves a daemon behind): a
// well-formed answer comes out the same. The binary sends the request itself.
const CD = { env: { RECH_NO_CLIENT_DAEMON: null, RECH_CLIENT_DAEMON_IDLE_MS: "1" } };
const viaDaemon = (name, args, opts = {}) => native(`r5: through the client daemon: ${name}`, args, { ...opts, skip: CD.skip, env: { ...CD.env, ...(opts.env ?? {}) } });
viaDaemon("a command's answer", ["click", "e3"]);
viaDaemon("the command failed", ["click", "e99"], withStub({ "*": [ok("", "Error: Ref e99 not found in the current page snapshot.\n", 1)] }));
viaDaemon("a download", ["screenshot"], { ...shotStub(), after: OUT });
viaDaemon("open on a session with tabs, then goto", ["open", "x.com"], withStub({ open: [ok("", "", 0, { existingSession: true })], goto: [ok("went\n")] }));
viaDaemon("the extension retry", ["open", "x.com"], withStub({ open: [ok("", "Error: Extension connection timeout after 5000ms\n", 1), ok("opened\n")] }));
viaDaemon("a key it does not know (401)", ["click", "e1"], withStub({ "*": [{ status: 401, raw: "Unauthorized" }] }));
viaDaemon("a wrong path prefix (404 text)", ["snapshot"], withStub({ "*": [{ status: 404, raw: "rech server: nothing at this path\n" }] }));
// 8. A machine with node and no bun: the entry says under node that the command needs
// bun; the binary answers --version alone and hands the rest back.
const NODE = { skip: { win32: "with-stub.mjs takes bun off PATH by POSIX names (bun, not bun.exe)" }, env: { PARITY_NO_BUN: "1" } };
local("r5: node only: --version", ["--version"], NODE);
local("r5: node only: --VERSION", ["--VERSION"], NODE);
local("r5: node only: --version, package.json without a version", ["--version"], { ...NODE, handback: "node prints undefined where rechrome.ts says unknown", env: { ...NODE.env, PARITY_PACKAGE_JSON: '{"name":"rechrome","engines":{"node":">=20"}}' } });
back("r5: node only: -- --version", "node hands the -- to rechrome-cli.mjs", ["--", "--version"], NODE);
back("r5: node only: a browser command", "the entry says under node that the command needs bun", ["snapshot"], NODE);
back("r5: node only: not connected", "the entry says under node that the command needs bun", ["snapshot"], { ...NODE, env: { ...NODE.env, PARITY_URL: null } });
back("r5: node only: help", "the entry serves the help under node", ["--help"], NODE);
}

// ---- Round 6: what this machine does to the output, settled or handed back.
{
const POSIX6 = { win32: "these cases need POSIX files, FIFOs or rlimits" };
const OUT6 = ["ls -A .rechrome 2>&1 || true", "ls -A .rechrome/output 2>&1 || true"];
// 1. A stdout or stderr open for reading only (`1</dev/null`): a write fails with
// EBADF, which Rust's std::io::stdout() takes as success; rechrome.ts names it and
// exits 1, before any download. gate::startup hands it back before anything runs.
// --handback cannot see the stdout ones go back (the stand-in's marker cannot be
// written either): marked as /dev/full's cases are. The stderr one shows it.
const READ_ONLY = "a stdout or stderr open for reading only goes back to the JavaScript (gate.rs)";
const dl = (files = ["page-2026.png"]) => stub({ "*": [ok("ok\n", "", 0, { files })] }, Object.fromEntries(files.map((f) => [f, { status: 200, raw: "PNG" }])));
native("r6: stdout /dev/null open for reading only", ["snapshot"], { skip: POSIX6, env: { PARITY_STDOUT: "/dev/null", PARITY_STDOUT_MODE: "r" } });
native("r6: stdout /dev/null open for reading only, with a download", ["snapshot"], { skip: POSIX6, env: { PARITY_STDOUT: "/dev/null", PARITY_STDOUT_MODE: "r", PARITY_STUB: dl() }, after: OUT6 });
native("r6: stdout a regular file open for reading only, with a download", ["snapshot"], { skip: POSIX6, files: { "ro.txt": "before\n" }, env: { PARITY_STDOUT: "ro.txt", PARITY_STDOUT_MODE: "r", PARITY_STUB: dl() }, after: [...OUT6, "cat ro.txt"] });
native("r6: stderr open for reading only, with a download", ["screenshot"], { skip: POSIX6, handback: READ_ONLY, env: { PARITY_STDERR: "/dev/null", PARITY_STDERR_MODE: "r", PARITY_STUB: dl() }, after: OUT6 });
// 2. The file-size limit (`ulimit -f`): bun ignores SIGXFSZ, so a write past it fails
// with EFBIG, which rechrome.ts names (stdout, a download) or ignores (stderr). The
// binary ignores the signal too while it answers (main.rs), and puts it back before
// it hands back.
const fsize = (bytes) => ({ PARITY_FSIZE: String(bytes) });
native("r6: stdout a file, over the file-size limit", ["snapshot"], { skip: POSIX6, env: { ...fsize(1024), PARITY_STDOUT: "out.txt", PARITY_STUB: stub({ "*": [ok(`${"y".repeat(4096)}\n`)] }) }, after: ["wc -c < out.txt | tr -d ' '"] });
native("r6: stdout a file, over the file-size limit, with a download", ["screenshot"], { skip: POSIX6, env: { ...fsize(1024), PARITY_STDOUT: "out.txt", PARITY_STUB: stub({ "*": [ok(`${"y".repeat(4096)}\n`, "", 0, { files: ["a.png"] })] }, { "a.png": { status: 200, raw: "PNG" } }) }, after: ["wc -c < out.txt | tr -d ' '", ...OUT6] });
native("r6: a download over the file-size limit", ["screenshot"], { skip: POSIX6, env: { ...fsize(4096), PARITY_STUB: stub({ "*": [ok("saved\n", "", 0, { files: ["a.png", "b.png"] })] }, { "a.png": { status: 200, raw: "A".repeat(10000) }, "b.png": { status: 200, raw: "B" } }) }, after: [...OUT6, "wc -c < .rechrome/output/a.png | tr -d ' '"] });
native("r6: the daemon's stderr into a file, over the file-size limit, with a download", ["screenshot"], { skip: POSIX6, env: { ...fsize(4096), PARITY_STDERR: "err.txt", PARITY_STUB: stub({ "*": [ok("saved\n", `${"e".repeat(10000)}\n`, 0, { files: ["a.png"] })] }, { "a.png": { status: 200, raw: "PNG" } }) }, after: ["wc -c < err.txt | tr -d ' '", "tail -c 120 err.txt; echo", ...OUT6] });
// 3. A download whose target is a FIFO or a socket: Bun.write opens it without
// waiting, so a FIFO nothing reads fails at once with ENXIO (a socket: ENXIO on Linux,
// EOPNOTSUPP on macOS); into a FIFO
// with a reader it writes. client.rs write_new opens it the same way.
const fifoStub = (raw = "AAA") => stub({ "*": [ok("", "", 0, { files: ["a.png"] })] }, { "a.png": { status: 200, raw } });
native("r6: the download's target a FIFO nothing reads", ["screenshot"], { skip: POSIX6, setup: ["mkdir -p .rechrome/output && mkfifo .rechrome/output/a.png"], env: { PARITY_STUB: fifoStub() }, after: OUT6 });
native("r6: the second download's target a FIFO nothing reads", ["screenshot"], { skip: POSIX6, setup: ["mkdir -p .rechrome/output && mkfifo .rechrome/output/b.png"], env: { PARITY_STUB: stub({ "*": [ok("", "", 3, { files: ["a.png", "b.png"] })] }, { "a.png": { status: 200, raw: "A" }, "b.png": { status: 200, raw: "B" } }) }, after: [...OUT6, "cat .rechrome/output/a.png; echo"] });
native("r6: the download's target a socket", ["screenshot"], { skip: POSIX6, setup: ["mkdir -p .rechrome/output && python3 -I -c 'import socket; socket.socket(socket.AF_UNIX).bind(\".rechrome/output/a.png\")'"], env: { PARITY_STUB: fifoStub() }, after: OUT6 });
// A FIFO something holds open (for reading and writing, reading nothing): the
// download goes into it, and the after line reads what came.
native("r6: the download's target a FIFO with a reader", ["screenshot"], {
  skip: POSIX6,
  setup: ["mkdir -p .rechrome/output && mkfifo .rechrome/output/a.png", "(sh -c 'echo $$ > holder.pid; exec sleep 60' 3<>.rechrome/output/a.png </dev/null >/dev/null 2>&1 &)", "while [ ! -s holder.pid ]; do sleep 0.1; done"],
  env: { PARITY_STUB: fifoStub() },
  after: ["python3 -I <REPO>/rs/parity/fifo-read.py .rechrome/output/a.png", "kill $(cat holder.pid)", ...OUT6],
});
}

// ---- Round 7: versions (peer-version.ts, rs/src/peer.rs). Every request says which rech
// sent it; a daemon that answers with another version is named once, with what to do, and
// remembered in ~/.rechrome/version-notices.txt. The stub's answers say a version; the
// package (PARITY_PACKAGE_JSON) is this rech's.
{
const NOTICES = "cat <HOME>/.rechrome/version-notices.txt 2>&1 || true";
const at = (version, protocol = 1) => ({ version, protocol });
const pkg = (version) => JSON.stringify({ name: "rechrome", version });
const versioned = (ours, run, opts = {}) => ({ ...opts, env: { PARITY_PACKAGE_JSON: pkg(ours), PARITY_STUB: stub(run), ...(opts.env ?? {}) }, after: [...(opts.after ?? []), NOTICES] });
native("r7: an older daemon is named, with what to do", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("1.2.0"))] }));
native("r7: a newer daemon is named, with what to do", ["click", "e1"], versioned("1.3.0", { "*": [ok("clicked\n", "", 0, at("1.10.0"))] }));
native("r7: a daemon on another protocol", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("2.0.0", 2))] }));
native("r7: a pre-release daemon", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("1.3.0-rc.1"))] }));
native("r7: the same version says nothing", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("1.3.0"))] }));
for (const [label, restarts] of [["the version of this rech", "1.3.0"], ["a newer one", "1.4.0"], ["one that is still older", "1.2.5"], ["nothing readable", { a: 1 }]])
  native(`r7: an older daemon that soon starts ${label}`, ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, { ...at("1.2.0"), restarts })] }));
native("r7: a newer daemon that soon starts a newer one still", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, { ...at("1.4.0"), restarts: "1.5.0" })] }));
native("r7: a daemon that doesn't say says nothing", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n")] }));
native("r7: a checkout's rech says nothing", ["snapshot"], versioned("0.0.0-semantically-released", { "*": [ok("ok\n", "", 0, at("1.2.0"))] }));
native("r7: an unknown version says nothing", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, { version: "1.2.0 <b>", protocol: "1" })] }));
native("r7: a version that is not a string, and a fractional protocol", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, { version: 120, protocol: 1.5 })] }));
native("r7: named once over two requests (open, then goto)", ["open", "x.com"], versioned("1.3.0", { open: [ok("", "", 0, { existingSession: true, ...at("1.2.0") })], goto: [ok("went\n", "", 0, at("1.2.0"))] }));
native("r7: named once over the extension retry", ["open", "x.com"], versioned("1.3.0", { open: [ok("", "Error: Extension connection timeout after 5000ms\n", 1, at("1.2.0")), ok("opened\n", "", 0, at("1.2.0"))], close: [ok("", "", 0, at("1.2.0"))] }));
native("r7: an error answer names it too", ["click", "e99"], versioned("1.3.0", { "*": [{ status: 403, json: { status: 1, stdout: "", stderr: "[rech] nope\n", error: "nope", ...at("1.2.0") } }] }));
native("r7: said before, so not again", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("1.2.0"))] }, {
  env: { PARITY_FILL: "<HOME>/.rechrome/version-notices.txt" },
  setup: ["mkdir -p <HOME>/.rechrome && printf 'elsewhere:1 1.0.0 1.3.0\\n127.0.0.1:{port} 1.2.0 1.3.0\\n' > <HOME>/.rechrome/version-notices.txt"],
}));
native("r7: said for another pair, so said again", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("1.2.1"))] }, {
  env: { PARITY_FILL: "<HOME>/.rechrome/version-notices.txt" },
  setup: ["mkdir -p <HOME>/.rechrome && printf '127.0.0.1:{port} 1.2.0 1.3.0\\n' > <HOME>/.rechrome/version-notices.txt"],
}));
native("r7: the notices file keeps the last 32", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("1.2.0"))] }, {
  setup: ["mkdir -p <HOME>/.rechrome && for i in $(seq 1 40); do echo \"h$i:1 1.0.0 1.3.0\"; done > <HOME>/.rechrome/version-notices.txt"],
}));
native("r7: a notices file that is a directory: said, not remembered", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("1.2.0"))] }, { setup: ["mkdir -p <HOME>/.rechrome/version-notices.txt"], after: ["ls -A <HOME>/.rechrome/version-notices.txt"] }));
native("r7: a lone surrogate in this rech's version goes in the request as an escape", ["snapshot"], versioned("1.3.0-\ud800", { "*": [ok("ok\n", "", 0, at("1.2.0"))] }));
native("r7: a version with a quote in package.json", ["snapshot"], versioned('1.3.0-"x', { "*": [ok("ok\n", "", 0, at("1.2.0"))] }));
back("r7: a version that is not a string in package.json", "JSON.stringify writes it as it is: handed back before anything is sent", ["snapshot"], { env: { PARITY_PACKAGE_JSON: JSON.stringify({ name: "rechrome", version: 5 }) } });
native("r7: through the client daemon", ["snapshot"], versioned("1.3.0", { "*": [ok("ok\n", "", 0, at("1.2.0"))] }, {
  env: { RECH_NO_CLIENT_DAEMON: null, RECH_CLIENT_DAEMON_IDLE_MS: "1" },
}));
}

// ---- Round 8: Windows. The binary answers there too (main.rs); what differs is what
// path.win32 makes of a name, how bun finds git, and how Windows names a variable.
// These run everywhere: where a name means nothing special, it is an ordinary name.
{
const shot = (name) => ({ ...withStub({ "*": [ok("saved\n", "", 0, { files: [name] })] }, { [name]: { status: 200, raw: "PNG" } }), after: ["ls -A .rechrome/output 2>&1 || true"] });
native("r8: a download named with a backslash", ["screenshot"], shot("dir\\shot.png"));
native("r8: a download named with a drive", ["screenshot"], shot("C:shot.png"));
const AS_GIVEN = { skip: { win32: "bun 1.4 leaves the name to Windows, which changes it, as the binary does; bun 1.5.0 writes the name as given" } };
native("r8: a download named with a trailing dot", ["screenshot"], { ...AS_GIVEN, ...shot("shot.png.") });
native("r8: a download named with a question mark", ["screenshot"], shot("a?b.png"));
native("r8: a download named with a colon", ["screenshot"], shot("dir/a:b.png"));
native("r8: a download named with a trailing space", ["screenshot"], { ...AS_GIVEN, ...shot("shot.png ") });
native("r8: a download named NUL", ["screenshot"], { ...AS_GIVEN, ...shot("NUL") });
native("r8: a download named con.png", ["screenshot"], shot("con.png"));
native("r8: identity in a directory whose name has spaces and non-ASCII", ["snapshot"], { env: { PARITY_CD: "my dir \u00e9" }, setup: ["mkdir -p 'my dir \u00e9'"] });
local("r8: USERPROFILE with a ..", ["--version"], { env: { USERPROFILE: "<ROOT>/missing/../home" }, handback: { win32: "a USERPROFILE that is not a drive's plain path (here . or .. parts, and / that the placeholder writes), which path.join would rewrite" } });
const SMALL = { win32: "a variable rech reads, named in other letters: Windows takes it for the same variable, and what bun makes of that is not reproduced" };
local("r8: rechrome_url in small letters", ["snapshot"], { env: { PARITY_URL: null, rechrome_url: `http://127.0.0.1:9/#key=${KEY}` }, handback: SMALL });
native("r8: Rech_Identity in mixed letters", ["snapshot"], { env: { Rech_Identity: "cwd" }, handback: SMALL });
native("r8: a git.cmd in the working directory", ["snapshot"], { files: { "git.cmd": "@echo off\r\necho C:/fake\r\n" }, handback: { win32: "bun starts a git.cmd it finds in the working directory through cmd.exe: handed back before anything runs" } });
}

const file = {
  env: {
    PARITY_ROOT: "<ROOT>",
    // rechrome.ts sends through a persistent client daemon it starts, unless this is
    // set: off, so that no case leaves one running, except in the cases that show it.
    RECH_NO_CLIENT_DAEMON: "1",
  },
  // The stub's port, which the system picks for each run.
  normalize: [["(127\\.0\\.0\\.1|localhost):\\d{2,5}", "$1:<PORT>"]],
  cases,
};
const text = `${JSON.stringify(file, null, 2)}\n`;
if (process.argv.includes("--check")) {
  // A Windows checkout may have turned the line ends into CR LF.
  if (fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") !== text) {
    console.error("rs/parity.json is not what rs/parity/cases.mjs writes: run node rs/parity/cases.mjs");
    process.exit(1);
  }
  console.log(`rs/parity.json: ${cases.length} cases, as cases.mjs writes them`);
} else {
  fs.writeFileSync(out, text);
  console.log(`wrote ${out}: ${cases.length} cases`);
}
