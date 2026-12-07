#!/usr/bin/env node
// Runs one rech command against a stand-in for the rechrome daemon.
//
//   node rs/parity/with-stub.mjs <command> [args...]
//
// The same wrapper goes in front of the TypeScript (`bun rechrome.ts`) and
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
//                            "files": { "<name>": <reply> } }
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
//   PARITY_NONBLOCK_STDOUT  run the command through nonblock-stdout.py (beside
//                        this file): its stdout a non-blocking pipe, read late
//   PARITY_NONBLOCK_FULL <stdout|stderr>:<bytes>  run the command through
//                        nonblock-full.py (beside this file): that stream a
//                        non-blocking pipe another writer has already filled
//                        with <bytes> bytes, read late (the filler is dropped)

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
  if (files) return script.files?.[decodeURIComponent(files[1])] ?? { status: 404, raw: "not found" };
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
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/** A copy of the package next to the case, with its own package.json. */
function packageCopy(text) {
  const entry = programArgs.find((a) => a.endsWith("rechrome.ts")) ?? (program.endsWith("rechrome.ts") ? program : undefined);
  const source = entry ? path.dirname(path.resolve(entry)) : process.env.RECHROME_PACKAGE_ROOT;
  if (!source || !root) throw new Error("PARITY_PACKAGE_JSON needs PARITY_ROOT and a package to copy");
  const copy = path.join(root, "package");
  fs.mkdirSync(copy, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name);
    if (name.endsWith(".ts") && fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(copy, name));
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
for (const name of ["PARITY_NONBLOCK_FULL", "PARITY_NONBLOCK_STDOUT", "PARITY_STDOUT", "PARITY_ROOT", "PARITY_URL", "PARITY_STUB", "PARITY_CD", "PARITY_PACKAGE_JSON", "PARITY_NO_STUB", "PARITY_UMASK", "PARITY_FILL"]) delete env[name];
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
  if (entry) argv = argv.map((a) => (a === entry ? path.join(copy, "rechrome.ts") : a));
  else env.RECHROME_PACKAGE_ROOT = copy;
}
const cwd = process.env.PARITY_CD ? path.resolve(process.env.PARITY_CD) : process.cwd();

if (nonblock) argv = ["python3", "-I", path.join(path.dirname(new URL(import.meta.url).pathname), "nonblock-stdout.py"), ...argv];
if (nonblockFull) argv = ["python3", "-I", path.join(path.dirname(new URL(import.meta.url).pathname), "nonblock-full.py"), ...nonblockFull.split(":"), ...argv];
const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: stdoutPath ? ["inherit", fs.openSync(stdoutPath, "w"), "inherit"] : "inherit" });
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
