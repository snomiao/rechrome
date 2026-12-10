// rech pdf: export the active tab as a PDF via Playwright's page.pdf() (CDP Page.printToPDF).
//
// Why this lives on serve rather than forwarding to playwright-cli's built-in `pdf`:
// - playwright-cli `pdf` is absent from SCOPED_COMMANDS and lacks print parameters
//   (--format, --landscape, --print-background, --prefer-css-page-size, --scale, --margin,
//   --page-ranges).
// - Over the extension relay, page.pdf() issues Page.printToPDF + IO.read + IO.close cleanly.
// - Inside run-code's fresh VM context, Buffer may not exist, while page.pdf() returns a Buffer
//   whose .toString("base64") works directly without referencing global Buffer.

import { existsSync } from "fs";
import { writeFile } from "node:fs/promises";
import { join } from "path";
import { sessionArgs } from "./editor-input.ts";
import { runCodeOnSession } from "./fill-secret.ts";
import { unwrapRunCodeJson } from "./network.ts";
import { freeName } from "./record.ts";

export { freeName } from "./record.ts";

export const PDF_USAGE = [
  "Usage: rech pdf [--filename=<name.pdf>] [--format=<A4|Letter|...>] [--landscape] [--print-background|--no-print-background] [--prefer-css-page-size] [--scale=<0.1-2>] [--margin=<size>] [--page-ranges=<ranges>]",
  "",
  "Export the active tab as a PDF via CDP Page.printToPDF.",
  "Defaults: print-background on, saved as page.pdf (non-clobbering: page-2.pdf, ...).",
  "Formats: letter, legal, tabloid, ledger, a0, a1, a2, a3, a4, a5, a6.",
].join("\n");

export const PDF_FORMATS = [
  "letter",
  "legal",
  "tabloid",
  "ledger",
  "a0",
  "a1",
  "a2",
  "a3",
  "a4",
  "a5",
  "a6",
] as const;
export type PdfFormat = (typeof PDF_FORMATS)[number];

export type PdfOptions = {
  filename?: string;
  format?: PdfFormat;
  landscape: boolean;
  printBackground: boolean;
  preferCssPageSize: boolean;
  scale?: number;
  margin?: string;
  pageRanges?: string;
};

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const MARGIN_RE = /^(?:0(?:\.0+)?|(?:\d+(?:\.\d+)?|\.\d+)(?:px|in|cm|mm))$/i;
const SCALE_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const PAGE_RANGES_RE = /^[0-9,\s-]+$/;

const BOOLEAN_FLAGS = new Set([
  "--landscape",
  "--print-background",
  "--no-print-background",
  "--prefer-css-page-size",
]);

const STRING_FLAGS = new Set([
  "--filename",
  "--format",
  "--scale",
  "--margin",
  "--page-ranges",
]);

/** Ensure `name` ends with `.pdf` (case-insensitive check). */
export function withPdfExt(name: string): string {
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

/** Return PDF help text when `rech pdf --help` / `-h` is invoked directly. */
export function pdfHelp(argv: readonly string[]): string | undefined {
  const [command, ...rest] = sessionArgs(argv).args;
  if (command !== "pdf") return;
  for (const arg of rest) {
    if (arg === "--") return;
    if (arg === "--help" || arg === "-h") return PDF_USAGE;
  }
}

/** Parse and validate `pdf ...` arguments. */
export function parsePdfArgs(args: readonly string[]): PdfOptions {
  if (args[0] !== "pdf") throw new Error("Expected `pdf`");

  let filename: string | undefined;
  let format: PdfFormat | undefined;
  let landscape = false;
  let printBackground = true;
  let preferCssPageSize = false;
  let scale: number | undefined;
  let margin: string | undefined;
  let pageRanges: string | undefined;

  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-") || a === "-" || a === "--") {
      throw new Error(`pdf: unexpected argument ${a}`);
    }
    const eq = a.indexOf("=");
    const flag = eq >= 0 ? a.slice(0, eq) : a;
    const inlineVal = eq >= 0 ? a.slice(eq + 1) : undefined;

    if (BOOLEAN_FLAGS.has(flag)) {
      if (eq >= 0) throw new Error(`pdf: ${flag} takes no value`);
      if (flag === "--landscape") landscape = true;
      else if (flag === "--print-background") printBackground = true;
      else if (flag === "--no-print-background") printBackground = false;
      else if (flag === "--prefer-css-page-size") preferCssPageSize = true;
      continue;
    }

    if (!STRING_FLAGS.has(flag)) {
      throw new Error(`pdf: unknown option ${a}`);
    }

    const rawVal = eq >= 0 ? inlineVal : args[++i];
    if (rawVal === undefined) {
      throw new Error(`pdf: ${flag} requires a value`);
    }

    if (flag === "--filename") {
      if (!rawVal || !SAFE_NAME.test(rawVal) || rawVal.includes("..") || rawVal.startsWith(".") || rawVal.startsWith("-")) {
        throw new Error("pdf: --filename must be a plain name like page.pdf (no path separators)");
      }
      filename = rawVal;
    } else if (flag === "--format") {
      const normalized = rawVal.trim().toLowerCase() as PdfFormat;
      if (!PDF_FORMATS.includes(normalized)) {
        throw new Error(`pdf: --format must be one of ${PDF_FORMATS.join(", ")}`);
      }
      format = normalized;
    } else if (flag === "--scale") {
      const trimmed = rawVal.trim();
      const n = Number(trimmed);
      if (!SCALE_RE.test(trimmed) || !Number.isFinite(n) || n < 0.1 || n > 2) {
        throw new Error("pdf: --scale must be a number between 0.1 and 2");
      }
      scale = n;
    } else if (flag === "--margin") {
      const trimmed = rawVal.trim().toLowerCase();
      if (!trimmed || !MARGIN_RE.test(trimmed)) {
        throw new Error("pdf: --margin must be 0 or a CSS print unit (px, in, cm, mm), e.g. 10mm");
      }
      margin = trimmed;
    } else if (flag === "--page-ranges") {
      const trimmed = rawVal.trim();
      if (!trimmed || !PAGE_RANGES_RE.test(trimmed) || !/\d/.test(trimmed)) {
        throw new Error("pdf: --page-ranges must be page numbers or ranges like 1-3,5");
      }
      pageRanges = trimmed;
    }
  }

  return {
    ...(filename !== undefined ? { filename } : {}),
    ...(format !== undefined ? { format } : {}),
    landscape,
    printBackground,
    preferCssPageSize,
    ...(scale !== undefined ? { scale } : {}),
    ...(margin !== undefined ? { margin } : {}),
    ...(pageRanges !== undefined ? { pageRanges } : {}),
  };
}

/** Serialize parsed PDF options to canonical wire args. */
export function pdfWireArgs(opts: PdfOptions): string[] {
  const out = ["pdf"];
  if (opts.filename !== undefined) out.push(`--filename=${opts.filename}`);
  if (opts.format !== undefined) out.push(`--format=${opts.format}`);
  if (opts.landscape) out.push("--landscape");
  out.push(opts.printBackground ? "--print-background" : "--no-print-background");
  if (opts.preferCssPageSize) out.push("--prefer-css-page-size");
  if (opts.scale !== undefined) out.push(`--scale=${opts.scale}`);
  if (opts.margin !== undefined) out.push(`--margin=${opts.margin}`);
  if (opts.pageRanges !== undefined) out.push(`--page-ranges=${opts.pageRanges}`);
  return out;
}

/** Validate canonical daemon-side `pdf` wire args. */
export function parsePdfWire(args: readonly string[]): PdfOptions {
  return parsePdfArgs(args);
}

/** Build the `run-code` function executed inside the session's Playwright VM context. */
export function buildPdfCode(opts: PdfOptions): string {
  const pdfOptions: Record<string, unknown> = {
    printBackground: opts.printBackground,
    landscape: opts.landscape,
    preferCSSPageSize: opts.preferCssPageSize,
  };
  if (opts.format !== undefined) pdfOptions.format = opts.format;
  if (opts.scale !== undefined) pdfOptions.scale = opts.scale;
  if (opts.margin !== undefined) {
    pdfOptions.margin = {
      top: opts.margin,
      right: opts.margin,
      bottom: opts.margin,
      left: opts.margin,
    };
  }
  if (opts.pageRanges !== undefined) pdfOptions.pageRanges = opts.pageRanges;

  return `async page => {
  const b = await page.pdf(${JSON.stringify(pdfOptions)});
  return JSON.stringify({
    base64: b.toString("base64"),
    url: page.url(),
    title: await page.title().catch(() => ""),
  });
}`;
}

/** Export the active page of `session` to a non-clobbering PDF file inside `cwd`. */
export async function exportPdfOnSession(opts: {
  socketRoot: string;
  session: string;
  cwd: string;
  options: PdfOptions;
}): Promise<{ file: string; bytes: number; url: string; title: string }> {
  const { isError, text } = await runCodeOnSession({
    socketRoot: opts.socketRoot,
    session: opts.session,
    cwd: opts.cwd,
    code: buildPdfCode(opts.options),
    json: true,
    timeoutMs: 60_000,
  });
  if (isError) {
    throw new Error(
      /no browser is open|could not reach/.test(text)
        ? text.trim().split("\n")[0]!
        : `pdf: ${text.trim().split("\n")[0] || "failed"}`,
    );
  }
  const parsed = unwrapRunCodeJson(text);
  if (!parsed || typeof parsed !== "object" || typeof parsed.base64 !== "string") {
    throw new Error("pdf: invalid browser response");
  }
  const buf = Buffer.from(parsed.base64, "base64");
  if (buf.length < 5 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error("pdf: browser did not return a valid PDF");
  }

  const requested = withPdfExt(opts.options.filename ?? "page.pdf");
  for (;;) {
    const savedName = freeName(requested, (n) => existsSync(join(opts.cwd, n)));
    try {
      await writeFile(join(opts.cwd, savedName), buf, { flag: "wx" });
      return {
        file: savedName,
        bytes: buf.length,
        url: typeof parsed.url === "string" ? parsed.url : "",
        title: typeof parsed.title === "string" ? parsed.title : "",
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }
}
