import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { createServer, type Server } from "net";
import { join } from "path";
import vm from "vm";
import { authorizeProfileCommand, serviceUrl, type Listener } from "./listeners.ts";
import {
  buildPdfCode,
  freeName,
  parsePdfArgs,
  parsePdfWire,
  PDF_FORMATS,
  pdfHelp,
  pdfWireArgs,
  withPdfExt,
} from "./pdf.ts";

test("parsePdfArgs: defaults, format normalization, bounds, validation, and wire roundtrip", () => {
  expect(parsePdfArgs(["pdf"])).toEqual({
    landscape: false,
    printBackground: true,
    preferCssPageSize: false,
  });

  const parsed = parsePdfArgs([
    "pdf",
    "--filename",
    "invoice",
    "--format=A4",
    "--landscape",
    "--no-print-background",
    "--prefer-css-page-size",
    "--scale=0.8",
    "--margin=10mm",
    "--page-ranges=1-3, 5",
  ]);
  expect(parsed).toEqual({
    filename: "invoice",
    format: "a4",
    landscape: true,
    printBackground: false,
    preferCssPageSize: true,
    scale: 0.8,
    margin: "10mm",
    pageRanges: "1-3, 5",
  });

  // Default invocation keeps bare ["pdf"] on the wire (matches Rust client parity)
  expect(pdfWireArgs(parsePdfArgs(["pdf"]))).toEqual(["pdf"]);

  // Wire roundtrip preserves all fields including --no-print-background
  const wire = pdfWireArgs(parsed);
  expect(wire).toContain("--no-print-background");
  expect(parsePdfWire(wire)).toEqual(parsed);

  // Every supported paper format normalizes lowercase
  for (const fmt of PDF_FORMATS) {
    expect(parsePdfArgs(["pdf", `--format=${fmt.toUpperCase()}`]).format).toBe(fmt);
  }
  expect(() => parsePdfArgs(["pdf", "--format=b5"])).toThrow(/--format/);

  // Scale bounds: [0.1, 2]
  expect(parsePdfArgs(["pdf", "--scale=0.1"]).scale).toBe(0.1);
  expect(parsePdfArgs(["pdf", "--scale=2"]).scale).toBe(2);
  for (const bad of ["0.09", "2.01", "-1", "0", "NaN", "abc", "", "1e0"]) {
    expect(() => parsePdfArgs(["pdf", `--scale=${bad}`])).toThrow(/--scale/);
  }

  // Margin validation
  for (const ok of ["0", "0.0", "10mm", "0.5in", ".5in", "1cm", "20px", "10MM"]) {
    expect(parsePdfArgs(["pdf", `--margin=${ok}`]).margin).toBe(ok.toLowerCase());
  }
  for (const bad of ["-5mm", "10pt", "abc", "", "10mm;x"]) {
    expect(() => parsePdfArgs(["pdf", `--margin=${bad}`])).toThrow(/--margin/);
  }

  // Page ranges validation
  for (const ok of ["1", "1-3", "1, 3, 5-7", "2-"]) {
    expect(parsePdfArgs(["pdf", `--page-ranges=${ok}`]).pageRanges).toBe(ok);
  }
  for (const bad of ["", "   ", "---", ",", "1-3;rm"]) {
    expect(() => parsePdfArgs(["pdf", `--page-ranges=${bad}`])).toThrow(/--page-ranges/);
  }

  // Print background toggle order
  expect(parsePdfArgs(["pdf", "--no-print-background", "--print-background"]).printBackground).toBe(true);
  expect(parsePdfArgs(["pdf", "--print-background", "--no-print-background"]).printBackground).toBe(false);

  // Filename safety and traversal rejection
  for (const bad of ["../evil.pdf", "a/b.pdf", "a\\b.pdf", "..", ".hidden.pdf", "-flag.pdf", ""]) {
    expect(() => parsePdfArgs(["pdf", `--filename=${bad}`])).toThrow(/--filename/);
  }

  // Unknown options, missing values, boolean values, unexpected positionals
  expect(() => parsePdfArgs(["pdf", "--unknown"])).toThrow(/unknown option/);
  expect(() => parsePdfArgs(["pdf", "--landscape=true"])).toThrow(/takes no value/);
  expect(() => parsePdfArgs(["pdf", "--filename"])).toThrow(/requires a value/);
  expect(() => parsePdfArgs(["pdf", "extra"])).toThrow(/unexpected argument/);
  expect(() => parsePdfArgs(["pdf", "--", "extra"])).toThrow(/unexpected argument/);
});

test("withPdfExt, freeName, and pdfHelp", () => {
  expect(withPdfExt("page")).toBe("page.pdf");
  expect(withPdfExt("page.pdf")).toBe("page.pdf");
  expect(withPdfExt("page.PDF")).toBe("page.PDF");
  expect(withPdfExt("notes.v2")).toBe("notes.v2.pdf");

  const taken = new Set(["page.pdf", "page-2.pdf"]);
  expect(freeName("page.pdf", (n) => taken.has(n))).toBe("page-3.pdf");
  expect(freeName("other.pdf", (n) => taken.has(n))).toBe("other.pdf");

  expect(pdfHelp(["pdf", "--help"])).toContain("Usage: rech pdf");
  expect(pdfHelp(["-s=qa", "pdf", "-h"])).toContain("Page.printToPDF");
  expect(pdfHelp(["pw", "pdf", "--help"])).toBeUndefined();
  expect(pdfHelp(["pdf", "--", "--help"])).toBeUndefined();
});

test("authorizeProfileCommand allows safe pdf options and blocks escapes and traversal", () => {
  const listener: Listener = { name: "qa", host: "127.0.0.1", port: 13775, key: "a".repeat(24), profiles: ["qa"] };
  const req = (args: string[]) => ({ args, identity: { key: "/wt", profile: "qa" } });

  const auth = authorizeProfileCommand(listener, req([
    "-s=s1",
    "pdf",
    "--filename=report.pdf",
    "--format=A4",
    "--landscape",
    "--no-print-background",
    "--prefer-css-page-size",
    "--scale=0.9",
    "--margin=12mm",
    "--page-ranges=1-2",
  ]));
  expect(auth.profile).toBe("qa");
  expect(auth.args).toContain("-s=s1");
  expect(auth.args).toContain("--no-print-background");
  expect(auth.args).toContain("--format=A4");

  for (const bad of [
    ["pdf", "--unknown"],
    ["pdf", "--eval"],
    ["pdf", "--eval=1"],
    ["pdf", "--filename=../evil.pdf"],
    ["pdf", "--filename", "../evil.pdf"],
    ["pdf", "--filename=dir/evil.pdf"],
    ["pdf", "--scale=5"],
    ["pdf", "--format=invalid"],
    ["pdf", "--margin=10pt"],
    ["pdf", "--page-ranges=abc"],
    ["pdf", "--", "-evil"],
    ["pdf", "positional"],
  ]) {
    expect(() => authorizeProfileCommand(listener, req(bad))).toThrow();
  }
});

test("buildPdfCode runs inside a Buffer-less run-code VM context", async () => {
  let receivedOpts: Record<string, unknown> | undefined;
  const fakePdf = Buffer.from("%PDF-1.4\n%fake\n");
  const fakePage = {
    url: () => "https://example.com/invoice",
    title: async () => "Invoice #42",
    pdf: async (opts: Record<string, unknown>) => {
      receivedOpts = opts;
      return fakePdf;
    },
  };
  const code = buildPdfCode({
    format: "a4",
    landscape: true,
    printBackground: false,
    preferCssPageSize: true,
    scale: 1.25,
    margin: "10mm",
    pageRanges: "1-2",
  });
  const ctx: Record<string, unknown> = { page: fakePage };
  vm.createContext(ctx);
  expect(vm.runInContext("typeof Buffer", ctx)).toBe("undefined");
  const raw = await vm.runInContext(`(${code})`, ctx)(fakePage);
  const parsed = JSON.parse(raw);
  expect(receivedOpts).toEqual({
    printBackground: false,
    landscape: true,
    preferCSSPageSize: true,
    format: "a4",
    scale: 1.25,
    margin: { top: "10mm", right: "10mm", bottom: "10mm", left: "10mm" },
    pageRanges: "1-2",
  });
  expect(Buffer.from(parsed.base64, "base64").toString("ascii")).toBe("%PDF-1.4\n%fake\n");
  expect(parsed.url).toBe("https://example.com/invoice");
  expect(parsed.title).toBe("Invoice #42");
});

const playwrightCorePath = join(import.meta.dir, "vendor/playwright-cli/node_modules/playwright-core/index.mjs");
const hasDisplay = process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

test.skipIf(!hasDisplay || !existsSync(playwrightCorePath))(
  "buildPdfCode produces a real %PDF- document on headed Chromium (CRPage)",
  async () => {
    const { chromium } = await import(playwrightCorePath);
    const exe = chromium.executablePath();
    if (!exe || !existsSync(exe)) return;
    const browser = await chromium.launch({ headless: false, args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.setContent(
        "<!doctype html><html><head><title>PDF Fixture</title><style>body{background:#eef;font-family:sans-serif;}</style></head><body><h1>ReChrome PDF Export</h1><p>CDP Page.printToPDF verification</p></body></html>",
      );
      const code = buildPdfCode(
        parsePdfArgs(["pdf", "--format=A4", "--landscape", "--margin=10mm", "--scale=0.9"]),
      );
      const fn = eval(`(${code})`) as (p: unknown) => Promise<string>;
      const result = JSON.parse(await fn(page));
      const buf = Buffer.from(result.base64, "base64");
      expect(buf.length).toBeGreaterThan(1000);
      expect(buf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      expect(result.title).toBe("PDF Fixture");
    } finally {
      await browser.close();
    }
  },
  30_000,
);

test("serve /run pdf: exports PDF, avoids clobbering existing files, and reports invalid PDF or closed tab", async () => {
  const root = await mkdtemp("/tmp/rech-pdf-");
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("reserved") });
  const port = reserve.port!;
  reserve.stop(true);
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  const modules = [
    "rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts",
    "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts",
    "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts",
    "daemon-manager.ts", "fill-secret.ts", "network.ts", "pdf.ts", "client-daemon.ts", "record.ts", "scoped-upload.ts",
    "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts",
    "redact.ts", "secret-rules/gitleaks.toml",
  ];
  for (const name of modules) await copyFile(join(import.meta.dir, name), join(root, name));
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");

  const argvLog = join(root, "argv.log");
  await writeFile(join(root, "fake-cli.ts"), `
    import { appendFileSync } from 'fs';
    appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    console.log('ok');
  `);
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "test-token" } }));
  const key = "p".repeat(24);
  const socketsDir = join(root, "s");
  await mkdir(socketsDir, { mode: 0o700 });
  const child = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], {
    cwd: root,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLAYWRIGHT_MCP_") && !k.startsWith("RECH"))),
      HOME: root,
      USERPROFILE: root,
      PLAYWRIGHT_SOCKETS_DIR: socketsDir,
      RECHROME_URL: `http://${key}@127.0.0.1:${port}`,
      PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}`,
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });

  const run = (args: string[]) => fetch(serviceUrl(`http://127.0.0.1:${port}/`, "run"), {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ identity: { key: "/test-worktree", profile: "qa" }, args, env: {} }),
  }).then((r) => r.json() as Promise<{ status: number; stdout: string; stderr: string; files: string[] }>);

  const samplePdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
  let mode: "ok" | "bad-header" | "tab-closed" | "socket-closed" = "ok";
  let browser: Server | undefined;

  try {
    for (let i = 0; i < 70 && !(await fetch(serviceUrl(`http://127.0.0.1:${port}/`, "ping"), { headers: { Authorization: `Bearer ${key}` } }).then((r) => r.ok).catch(() => false)); i++) {
      await Bun.sleep(100);
    }
    expect((await run(["-s=pdf1", "tab-list"])).status).toBe(0);
    const session = JSON.parse((await readFile(argvLog, "utf8")).trim().split("\n").at(-1)!).find((a: string) => a.startsWith("-s="))!.slice(3);
    const sockets = join(socketsDir, "cli");
    await mkdir(sockets, { recursive: true });

    browser = createServer((sock) => {
      sock.once("data", () => {
        if (mode === "socket-closed") return sock.destroy();
        if (mode === "tab-closed") {
          return sock.end(JSON.stringify({ id: 1, result: { isError: true, text: "Target page, context or browser has been closed" } }) + "\n");
        }
        const payload = mode === "bad-header" ? Buffer.from("not-a-pdf").toString("base64") : samplePdf.toString("base64");
        const reply = JSON.stringify({ base64: payload, url: "https://example.com/doc?token=secret", title: "Doc" });
        sock.end(JSON.stringify({ id: 1, result: { isError: false, text: JSON.stringify({ result: reply }) } }) + "\n");
      });
    }).listen(join(sockets, `${session}.sock`));

    // First default export -> page.pdf
    const r1 = await run(["-s=pdf1", "pdf", "--format=A4", "--no-print-background"]);
    expect(r1.status).toBe(0);
    expect(r1.stderr).toBe("");
    expect(r1.stdout).toBe(`[rech] pdf: saved page.pdf (${samplePdf.length} bytes)\n`);
    expect(r1.files).toHaveLength(1);
    expect(r1.files[0]).toMatch(/page\.pdf$/);

    // Download via /files/<name> returns exact PDF bytes
    const dl = await fetch(serviceUrl(`http://127.0.0.1:${port}/`, `files/${r1.files[0]}`), {
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(dl.ok).toBe(true);
    expect(Buffer.from(await dl.arrayBuffer())).toEqual(samplePdf);

    // Second default export -> non-clobbering page-2.pdf
    const r2 = await run(["-s=pdf1", "pdf"]);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toBe(`[rech] pdf: saved page-2.pdf (${samplePdf.length} bytes)\n`);
    expect(r2.files[0]).toMatch(/page-2\.pdf$/);

    // Custom name without extension -> report.pdf, then report-2.pdf
    const r3 = await run(["-s=pdf1", "pdf", "--filename=report"]);
    expect(r3.status).toBe(0);
    expect(r3.stdout).toBe(`[rech] pdf: saved report.pdf (${samplePdf.length} bytes)\n`);
    const r4 = await run(["-s=pdf1", "pdf", "--filename=report.pdf"]);
    expect(r4.status).toBe(0);
    expect(r4.stdout).toBe(`[rech] pdf: saved report-2.pdf (${samplePdf.length} bytes)\n`);

    const saved = readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith(".pdf")).map((f) => f.split("/").at(-1)!).sort();
    expect(saved).toEqual(["page-2.pdf", "page.pdf", "report-2.pdf", "report.pdf"]);
    const oneSaved = readdirSync(root, { recursive: true }).map(String).find((f) => f.endsWith("page.pdf"))!;
    expect(readFileSync(join(root, oneSaved))).toEqual(samplePdf);

    // Invalid PDF header rejected
    mode = "bad-header";
    const bad = await run(["-s=pdf1", "pdf"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("did not return a valid PDF");
    expect(bad.files).toEqual([]);

    // Closed tab error reported clearly
    mode = "tab-closed";
    const closed = await run(["-s=pdf1", "pdf"]);
    expect(closed.status).toBe(1);
    expect(closed.stderr).toContain("Target page, context or browser has been closed");

    // Unreachable socket reported clearly
    mode = "socket-closed";
    const dead = await run(["-s=pdf1", "pdf"]);
    expect(dead.status).toBe(1);
    expect(dead.stderr).toContain("could not reach this session's browser");
  } finally {
    browser?.close();
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
