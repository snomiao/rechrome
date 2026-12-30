#!/usr/bin/env node
// Runs one rech command against a stand-in for the rechrome daemon.
//
//   node rs/parity/with-stub.mjs <command> [args...]
//
// The same wrapper goes in front of the TypeScript (`bun rechrome-cli.mjs`) and
// the Rust binary, so both talk to the same stand-in and nothing can reach a
// real daemon: the stub listens on 127.0.0.1 on a port the system picks
// (never 13775, never a listener port of the machine), and RECHROME_URL is
// set from PARITY_URL with `{port}` replaced by that port. The JavaScript a
// binary hands back to inherits the same variable, so it reaches the stub too.
//
// Every request the stub receives is appended to $PARITY_ROOT/requests.log
// (request metadata, a tab, and the original body), and a case's `after`
// line prints it, so that the cases compare what each side asked as well
// as what it printed.
//
// Variables (all optional, from the case):
//   PARITY_ROOT          where the log goes (the cases file sets it to <ROOT>)
//   PARITY_URL           RECHROME_URL to set, `{port}` the stub's port
//   PARITY_STUB          what the stub answers, JSON:
//                          { "run": { "<command>": [<reply>, ...], "*": [...] },
//                            "files": { "<name>": <reply> or [<reply>, ...] } }
//                        A /run request is answered by the list of its
//                        command (the first argument that is not -s=…), else
//                        "*", replies in turn, the last one repeating. A reply
//                        is { "status": 200, "json": <value> } or
//                        { "chunked": true, ... } (sent in two chunks) or
//                        { "status": 502, "raw": "<text>", "headers": {...} },
//                        with "delay": <ms> before it, or { "drop": true },
//                        which closes the connection without an answer, or
//                        { "socketBase64": "<bytes>" }, a whole answer (status
//                        line, head and body) written raw to the socket, for
//                        answers node's http module will not write.
//                        Without PARITY_STUB every /run gets
//                        {"status":0,"stdout":"ok\n","stderr":""}.
//                        PARITY_STUB=@<file> reads it from that file.
//   PARITY_FILL          files (comma-separated) in which `{port}` is replaced
//                        by the stub's port before the command runs
//   PARITY_UMASK         the umask to run the command with (octal)
//   PARITY_CD            run the command in this directory (relative to the
//                        case's directory), for cases about the directories
//                        above it
//   PARITY_PACKAGE_JSON  run against a copy of the package whose package.json
//                        is this text (for `rech --version`)
//   PARITY_NO_STUB       do not start a stub (connection refused cases use a
//                        port nothing listens on)
//   PARITY_STDOUT        a file to give the command as its stdout (/dev/full)
//   PARITY_STDOUT_MODE   how PARITY_STDOUT is opened: w (the default) or r (for
//                        reading only: a write to it fails with EBADF)
//   PARITY_STDERR        a file to give the command as its stderr
//   PARITY_STDERR_MODE   how PARITY_STDERR is opened: w (the default) or r
//   PARITY_FSIZE         <bytes>: run the command through fsize.py (beside this
//                        file), with that file-size limit (RLIMIT_FSIZE, as
//                        `ulimit -f` sets it) and SIGXFSZ at its default
//   PARITY_NONBLOCK_STDOUT  run the command through nonblock-stdout.py (beside
//                        this file): its stdout a non-blocking pipe, read late
//   PARITY_NONBLOCK_FULL <stdout|stderr>:<bytes>  run the command through
//                        nonblock-full.py (beside this file): that stream a
//                        non-blocking pipe another writer has already filled
//                        with <bytes> bytes, read late (the filler is dropped)
//   PARITY_STDOUT_GONE   <bytes>: the command's stdout is a pipe whose reader
//                        reads that many bytes (0: none) and then goes away
//   PARITY_UNCONNECTED_STDOUT  use an unconnected Unix socket as stdout
//   PARITY_IDLE_MS       the stub closes a connection that has sent nothing
//                        for this long, as the daemon (Bun.serve, 10 s) does
//   PARITY_SLOW_GIT      <ms>: every git command the command runs waits this
//                        long first (a git wrapper first on PATH)
//   PARITY_NO_BUN        bun is not on PATH (a machine with node only); the
//                        TypeScript side runs `bun <entry>` as `node <entry>`

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const [program, ...programArgs] = process.argv.slice(2);
if (!program) {
  console.error("usage: with-stub.mjs <command> [args...]");
  process.exit(2);
}

const root = process.env.PARITY_ROOT;
const logFile = root ? path.join(root, "requests.log") : null;
const stubText = process.env.PARITY_STUB?.startsWith("@") ? fs.readFileSync(process.env.PARITY_STUB.slice(1), "utf8") : process.env.PARITY_STUB;
const script = stubText ? JSON.parse(stubText) : {};
const turns = new Map();

function next(list, key) {
  const at = turns.get(key) ?? 0;
  turns.set(key, at + 1);
  return list[Math.min(at, list.length - 1)];
}

function commandOf(body) {
  try {
    const args = JSON.parse(body).args;
    return Array.isArray(args) ? args.find((a) => typeof a !== "string" || !a.startsWith("-s=")) : undefined;
  } catch {
    return undefined;
  }
}

function replyFor(req, body) {
  const url = req.url ?? "";
  const files = url.match(/\/files\/(.*)$/);
  if (files) {
    const name = decodeURIComponent(files[1]);
    const reply = script.files?.[name] ?? { status: 404, raw: "not found" };
    return Array.isArray(reply) ? next(reply, `file:${name}`) : reply;
  }
  if (!url.endsWith("/run")) return { status: 404, raw: "not found" };
  const command = commandOf(body);
  const run = script.run ?? { "*": [{ status: 200, json: { status: 0, stdout: "ok\n", stderr: "" } }] };
  const key = command !== undefined && run[command] ? command : "*";
  const list = run[key];
  if (!list) return { status: 500, raw: "the stub has no reply for this command" };
  return next(list, `run:${key}`);
}

async function startStub() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (logFile) {
        const metadata = { method: req.method, path: req.url, authorization: req.headers.authorization ?? null, contentType: req.headers["content-type"] ?? null };
        // The body already contains JSON. A second encoding would double
        // its backslashes again, hiding Windows fixture paths from parity.
        fs.appendFileSync(logFile, `${JSON.stringify(metadata)}\t${body}\n`);
      }
      const reply = replyFor(req, body);
      const answer = () => {
        if (reply.drop) {
          req.socket.destroy();
          return;
        }
        // A whole HTTP answer as raw bytes.
        if (reply.socketBase64 !== undefined) {
          req.socket.end(Buffer.from(reply.socketBase64, "base64"));
          return;
        }
        const text = reply.json !== undefined ? JSON.stringify(reply.json) : reply.rawBase64 !== undefined ? Buffer.from(reply.rawBase64, "base64") : String(reply.raw ?? "");
        res.writeHead(reply.status ?? 200, { "Content-Type": reply.json !== undefined ? "application/json" : "text/plain", ...(reply.headers ?? {}) });
        if (reply.chunked) {
          const bytes = Buffer.from(text);
          res.write(bytes.subarray(0, bytes.length >> 1));
          setTimeout(() => res.end(bytes.subarray(bytes.length >> 1)), 20);
        } else res.end(text);
      };
      if (reply.delay) setTimeout(answer, reply.delay);
      else answer();
    });
  });
  const idle = Number(process.env.PARITY_IDLE_MS || 0);
  if (idle) {
    server.on("connection", (socket) => {
      const timer = setTimeout(() => socket.destroy(), idle);
      socket.once("data", () => clearTimeout(timer));
      socket.once("close", () => clearTimeout(timer));
    });
  }
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/** A copy of the package next to the case, with its own package.json. */
function packageCopy(text) {
  const isEntry = (a) => a.endsWith("rechrome.ts") || a.endsWith("rechrome-cli.mjs");
  const entry = programArgs.find(isEntry) ?? (isEntry(program) ? program : undefined);
  const source = entry ? path.dirname(path.resolve(entry)) : process.env.RECHROME_PACKAGE_ROOT;
  if (!source || !root) throw new Error("PARITY_PACKAGE_JSON needs PARITY_ROOT and a package to copy");
  const copy = path.join(root, "package");
  fs.mkdirSync(copy, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name);
    if ((name.endsWith(".ts") || name.endsWith(".mjs") || name === "cli-help.txt" || name === "desktop-apps.json") && fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(copy, name));
    else if (["node_modules", "vendor", "secret-rules", "extension"].includes(name)) fs.symlinkSync(from, path.join(copy, name), "junction");
  }
  fs.writeFileSync(path.join(copy, "package.json"), text);
  return { copy, entry };
}

let server = null;
const env = { ...process.env };
const stdoutPath = process.env.PARITY_STDOUT;
const nonblock = process.env.PARITY_NONBLOCK_STDOUT;
const nonblockFull = process.env.PARITY_NONBLOCK_FULL;
const stdoutMode = process.env.PARITY_STDOUT_MODE || "w";
const stderrPath = process.env.PARITY_STDERR;
const stderrMode = process.env.PARITY_STDERR_MODE || "w";
const fsize = process.env.PARITY_FSIZE;
for (const name of ["PARITY_STDOUT_MODE", "PARITY_STDERR", "PARITY_STDERR_MODE", "PARITY_FSIZE", "PARITY_STDOUT_GONE", "PARITY_IDLE_MS", "PARITY_SLOW_GIT", "PARITY_NO_BUN", "PARITY_NONBLOCK_FULL", "PARITY_NONBLOCK_STDOUT", "PARITY_STDOUT", "PARITY_ROOT", "PARITY_URL", "PARITY_STUB", "PARITY_CD", "PARITY_PACKAGE_JSON", "PARITY_NO_STUB", "PARITY_UMASK", "PARITY_FILL"]) delete env[name];
if (process.env.PARITY_UMASK) process.umask(parseInt(process.env.PARITY_UMASK, 8));
if (!process.env.PARITY_NO_STUB) server = await startStub();
const port = server ? server.address().port : 9;
if (process.env.PARITY_URL !== undefined) env.RECHROME_URL = process.env.PARITY_URL.replaceAll("{port}", String(port));

for (const file of (process.env.PARITY_FILL ?? "").split(",").filter(Boolean)) {
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("{port}", String(port)));
}

let argv = [program, ...programArgs];
if (process.env.PARITY_PACKAGE_JSON !== undefined) {
  const { copy, entry } = packageCopy(process.env.PARITY_PACKAGE_JSON);
  if (entry) argv = argv.map((a) => (a === entry ? path.join(copy, path.basename(entry)) : a));
  else env.RECHROME_PACKAGE_ROOT = copy;
}
const cwd = process.env.PARITY_CD ? path.resolve(process.env.PARITY_CD) : process.cwd();

if (nonblock) argv = ["python3", "-I", path.join(path.dirname(new URL(import.meta.url).pathname), "nonblock-stdout.py"), ...argv];
if (fsize) argv = ["python3", "-I", path.join(path.dirname(new URL(import.meta.url).pathname), "fsize.py"), fsize, ...argv];
if (nonblockFull) argv = ["python3", "-I", path.join(path.dirname(new URL(import.meta.url).pathname), "nonblock-full.py"), ...nonblockFull.split(":"), ...argv];
if (env.PARITY_UNCONNECTED_STDOUT) {
  delete env.PARITY_UNCONNECTED_STDOUT;
  argv = ["python3", "-I", path.join(import.meta.dirname, "unconnected-stdout.py"), ...argv];
}
/** The file `name` in the directories of PATH, as a shell finds it. */
function which(name, searchPath = env.PATH ?? "") {
  for (const dir of searchPath.split(path.delimiter)) {
    const file = path.join(dir || ".", name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}
/** A directory of its own under PARITY_ROOT (or the system's temporary one). */
function binDir(label) {
  const dir = path.join(root ?? fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "with-stub-")), label);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
if (process.env.PARITY_NO_BUN) {
  // node, git and the shell's tools stay; every directory with a bun in it goes.
  const dir = binDir("node-only-bin");
  for (const name of ["node", "git"]) {
    const found = name === "node" ? process.execPath : which(name);
    if (found && !fs.existsSync(path.join(dir, name))) fs.symlinkSync(found, path.join(dir, name));
  }
  env.PATH = [dir, ...(env.PATH ?? "").split(path.delimiter).filter((d) => !fs.existsSync(path.join(d || ".", "bun")))].join(path.delimiter);
  if (argv[0] === "bun") argv[0] = process.execPath;
}
if (process.env.PARITY_SLOW_GIT) {
  const git = which("git");
  const dir = binDir("slow-git-bin");
  const wrapper = path.join(dir, "git");
  fs.writeFileSync(wrapper, `#!/bin/sh\nsleep ${Number(process.env.PARITY_SLOW_GIT) / 1000}\nexec '${git}' "$@"\n`, { mode: 0o755 });
  env.PATH = `${dir}${path.delimiter}${env.PATH ?? ""}`;
}
const gone = process.env.PARITY_STDOUT_GONE;
const stdio = ["inherit", stdoutPath ? fs.openSync(stdoutPath, stdoutMode) : gone !== undefined ? "pipe" : "inherit", stderrPath ? fs.openSync(stderrPath, stderrMode) : "inherit"];
const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio });
if (gone !== undefined) {
  // Read that many bytes, then close the pipe's only reader.
  let left = Number(gone);
  if (left <= 0) child.stdout.destroy();
  else
    child.stdout.on("data", (chunk) => {
      left -= chunk.length;
      if (left <= 0) child.stdout.destroy();
    });
}
child.on("error", (error) => {
  console.error(`with-stub: cannot start ${argv[0]}: ${error.message}`);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  server?.close();
  server?.closeAllConnections?.();
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
