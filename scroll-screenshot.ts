import { existsSync } from "fs";
import { join } from "path";
import { deflateSync, inflateSync } from "zlib";
import { runCodeOnSession } from "./fill-secret.ts";
import { unwrapRunCodeJson } from "./network.ts";
import { freeName } from "./record.ts";

export { freeName };

export const SCROLL_DEFAULT_OVERLAP = 120;
export const SCROLL_MIN_OVERLAP = 0;
export const SCROLL_MAX_OVERLAP = 600;

export const SCROLL_DEFAULT_MAX_FRAMES = 30;
export const SCROLL_MIN_FRAMES = 1;
export const SCROLL_MAX_FRAMES = 100;

export const SCROLL_DEFAULT_DELAY_MS = 150;
export const SCROLL_MIN_DELAY_MS = 0;
export const SCROLL_MAX_DELAY_MS = 5000;

export const SCROLL_MAX_STITCHED_HEIGHT = 32768;

export const SCROLL_SCREENSHOT_USAGE = `Usage: rech screenshot --scroll [<selector>] [options]

Capture a full-page stitched PNG by scrolling either the page or the primary
inner scroll container (or an explicit CSS <selector>).

Options:
  --scroll            enable scroll-and-stitch capture (required)
  --full-page         accepted alongside --scroll
  --filename <name>   output filename (plain name, forced to .png; never overwrites)
  --overlap <px>      overlap between consecutive frames in CSS px (${SCROLL_MIN_OVERLAP}-${SCROLL_MAX_OVERLAP}, default ${SCROLL_DEFAULT_OVERLAP})
  --max-frames <n>    maximum frames to capture (${SCROLL_MIN_FRAMES}-${SCROLL_MAX_FRAMES}, default ${SCROLL_DEFAULT_MAX_FRAMES})
  --delay <ms>        wait after each scroll in ms (${SCROLL_MIN_DELAY_MS}-${SCROLL_MAX_DELAY_MS}, default ${SCROLL_DEFAULT_DELAY_MS})`;

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

export type ScrollScreenshotArgs = {
  scroll: true;
  fullPage: boolean;
  filename?: string;
  overlap: number;
  maxFrames: number;
  delayMs: number;
  selector?: string;
};

export type CapturedScrollFrame = {
  pngBase64: string;
  deltaCss: number;
};

export type ScrollRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type ScrollCapturePayload = {
  frames: CapturedScrollFrame[];
  vpW: number;
  vpH: number;
  rect: ScrollRect;
  reachedBottom: boolean;
  containerTag: string;
};

export type DecodedPng = {
  width: number;
  height: number;
  rgba: Uint8Array;
};

export type StitchPngResult = {
  png: Buffer;
  width: number;
  height: number;
  framesUsed: number;
  truncated: boolean;
};

function intOpt(value: string | undefined, name: string, min: number, max: number): number {
  if (value === undefined || !/^-?\d+$/.test(value)) {
    throw new Error(`screenshot --scroll: ${name} must be an integer ${min}-${max}`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`screenshot --scroll: ${name} must be an integer ${min}-${max}`);
  }
  return n;
}

/** Force `.png` extension while preserving safe plain filenames. */
export function withPngExt(name: string): string {
  const m = /^(.+)\.(png|jpe?g|webp|gif|bmp)$/i.exec(name);
  if (m && m[2]!.toLowerCase() === "png") return name;
  return `${m ? m[1] : name}.png`;
}

/** True when `args` represents `screenshot ... --scroll` (ignoring `--` literal tail). */
export function isScrollScreenshotArgs(args: readonly string[]): boolean {
  const rest = args.filter(a => !/^-s=[a-zA-Z0-9_-]{1,64}$/.test(a));
  if (rest[0] !== "screenshot") return false;
  for (const a of rest.slice(1)) {
    if (a === "--") return false;
    if (a === "--scroll") return true;
  }
  return false;
}

/** Help text for `rech screenshot --scroll --help`. Leaves plain `rech screenshot --help` to playwright-cli. */
export function scrollScreenshotHelp(argv: readonly string[]): string | undefined {
  const rest = argv.filter(a => !/^-s=[a-zA-Z0-9_-]{1,64}$/.test(a));
  if (rest[0] !== "screenshot") return;
  let hasScroll = false;
  let hasHelp = false;
  for (const a of rest.slice(1)) {
    if (a === "--") break;
    if (a === "--scroll") hasScroll = true;
    else if (a === "--help" || a === "-h") hasHelp = true;
  }
  return hasScroll && hasHelp ? SCROLL_SCREENSHOT_USAGE : undefined;
}

/** Extra client HTTP timeout needed when `--max-frames` and `--delay` exceed the default window. */
export function scrollScreenshotHoldMs(args: readonly string[]): number {
  const at = args.findIndex(a => !a.startsWith("-"));
  if (at < 0 || args[at] !== "screenshot") return 0;
  try {
    const parsed = parseScrollScreenshotArgs(args.slice(at));
    const estMs = parsed.maxFrames * (parsed.delayMs + 500);
    return estMs > 20_000 ? estMs : 0;
  } catch {
    return 0;
  }
}

/** Parse `screenshot --scroll ...` CLI / wire args. */
export function parseScrollScreenshotArgs(args: readonly string[]): ScrollScreenshotArgs {
  if (args[0] !== "screenshot") throw new Error("Expected `screenshot`");
  let scroll = false;
  let fullPage = false;
  let filename: string | undefined;
  let overlap = SCROLL_DEFAULT_OVERLAP;
  let maxFrames = SCROLL_DEFAULT_MAX_FRAMES;
  let delayMs = SCROLL_DEFAULT_DELAY_MS;
  let selector: string | undefined;
  let afterEnd = false;

  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (!afterEnd && a === "--") {
      afterEnd = true;
      continue;
    }
    if (!afterEnd && a.startsWith("-")) {
      const eq = a.indexOf("=");
      const flag = eq >= 0 ? a.slice(0, eq) : a;
      const val = (): string | undefined => (eq >= 0 ? a.slice(eq + 1) : args[++i]);
      if (flag === "--scroll") {
        if (eq >= 0) throw new Error(`screenshot --scroll: ${flag} takes no value`);
        scroll = true;
      } else if (flag === "--full-page") {
        if (eq >= 0) throw new Error(`screenshot --scroll: ${flag} takes no value`);
        fullPage = true;
      } else if (flag === "--filename") {
        const raw = val();
        if (!raw || raw === "." || !SAFE_NAME.test(raw) || raw.includes("..")) {
          throw new Error("screenshot --scroll: --filename must be a plain name like page.png (no path separators)");
        }
        filename = withPngExt(raw);
      } else if (flag === "--overlap") {
        overlap = intOpt(val(), "--overlap", SCROLL_MIN_OVERLAP, SCROLL_MAX_OVERLAP);
      } else if (flag === "--max-frames") {
        maxFrames = intOpt(val(), "--max-frames", SCROLL_MIN_FRAMES, SCROLL_MAX_FRAMES);
      } else if (flag === "--delay") {
        delayMs = intOpt(val(), "--delay", SCROLL_MIN_DELAY_MS, SCROLL_MAX_DELAY_MS);
      } else {
        throw new Error(`screenshot --scroll: unknown option ${a}`);
      }
      continue;
    }

    if (a.startsWith("-")) {
      throw new Error(`screenshot --scroll: selector cannot start with '-': ${a}`);
    }
    if (!a.trim()) {
      throw new Error("screenshot --scroll: selector cannot be empty");
    }
    if (selector !== undefined) {
      throw new Error(`screenshot --scroll: unexpected argument ${a}`);
    }
    selector = a;
  }

  if (!scroll) throw new Error("screenshot --scroll: --scroll is required");
  return { scroll: true, fullPage, filename, overlap, maxFrames, delayMs, selector };
}

/**
 * Playwright `run-code` script executed inside the live cliDaemon VM context.
 * Note: `Buffer` global may not exist in the VM, though `page.screenshot()` returns a Buffer
 * whose `.toString("base64")` works directly (same pattern as `record.ts`).
 */
export function buildScrollCaptureCode(opts: {
  overlap: number;
  maxFrames: number;
  delayMs: number;
  selector?: string;
}): string {
  const overlap = Math.max(SCROLL_MIN_OVERLAP, Math.min(SCROLL_MAX_OVERLAP, Math.round(opts.overlap)));
  const maxFrames = Math.max(SCROLL_MIN_FRAMES, Math.min(SCROLL_MAX_FRAMES, Math.round(opts.maxFrames)));
  const delayMs = Math.max(SCROLL_MIN_DELAY_MS, Math.min(SCROLL_MAX_DELAY_MS, Math.round(opts.delayMs)));
  const selector = opts.selector ?? null;

  return `async page => {
  const selector = ${JSON.stringify(selector)};
  const overlap = ${overlap};
  const maxFrames = ${maxFrames};
  const delayMs = ${delayMs};

  const setup = await page.evaluate(sel => {
    const docScroller = document.scrollingElement || document.documentElement || document.body;
    let el = null;
    if (sel) {
      el = document.querySelector(sel);
      if (!el) return { error: "scroll-screenshot: selector not found: " + sel };
    } else {
      let best = null;
      let bestRange = 0;
      if (docScroller) {
        const docOv = getComputedStyle(docScroller).overflowY;
        const docRange = docScroller.scrollHeight - docScroller.clientHeight;
        if (docRange > 2 && docOv !== "hidden") {
          best = docScroller;
          bestRange = docRange;
        }
      }
      const all = document.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const cand = all[i];
        if (cand === docScroller || cand === document.documentElement) continue;
        if (cand.offsetWidth < 200 || cand.offsetHeight < 150) continue;
        const cs = getComputedStyle(cand);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        if (cs.overflowY !== "auto" && cs.overflowY !== "scroll" && cs.overflowY !== "overlay") continue;
        const range = cand.scrollHeight - cand.clientHeight;
        if (range > 2 && range > bestRange) {
          best = cand;
          bestRange = range;
        }
      }
      el = best || docScroller;
    }
    if (!el) return { error: "scroll-screenshot: no scroll container found" };
    const vpW = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vpH = window.innerHeight || document.documentElement.clientHeight || 720;
    const isRoot = el === docScroller || el === document.documentElement;
    let rect;
    let containerH;
    if (isRoot) {
      rect = { left: 0, top: 0, width: vpW, height: vpH };
      containerH = vpH;
    } else {
      const br = el.getBoundingClientRect();
      const left = Math.max(0, Math.min(vpW, br.left));
      const top = Math.max(0, Math.min(vpH, br.top));
      const right = Math.max(left, Math.min(vpW, br.right));
      const bottom = Math.max(top, Math.min(vpH, br.bottom));
      rect = { left, top, width: right - left, height: bottom - top };
      if (rect.width <= 0 || rect.height <= 0) {
        return { error: "scroll-screenshot: target container is outside viewport" };
      }
      containerH = Math.min(rect.height, el.clientHeight || rect.height);
    }
    window.__rechScrollTarget = el;
    return {
      error: null,
      vpW,
      vpH,
      rect,
      containerH,
      origTop: el.scrollTop || 0,
      origLeft: el.scrollLeft || 0,
      maxTop: Math.max(0, el.scrollHeight - el.clientHeight),
      containerTag: el.tagName ? el.tagName.toLowerCase() : "unknown",
    };
  }, selector);

  if (!setup || setup.error) {
    throw new Error((setup && setup.error) || "scroll-screenshot: failed to inspect page");
  }

  const frames = [];
  let reachedBottom = setup.maxTop <= 1;
  try {
    await page.evaluate(() => {
      const el = window.__rechScrollTarget;
      if (!el) return;
      if (typeof el.scrollTo === "function") el.scrollTo({ top: 0, behavior: "instant" });
      if (el.scrollTop !== 0) el.scrollTop = 0;
    });
    if (delayMs > 0) await page.waitForTimeout(delayMs);

    const b0 = await page.screenshot({ type: "png", scale: "css" });
    frames.push({ pngBase64: b0.toString("base64"), deltaCss: 0 });

    let prevTop = await page.evaluate(() => {
      const el = window.__rechScrollTarget;
      return el ? el.scrollTop : 0;
    });
    const minStep = Math.max(1, Math.min(50, Math.round(setup.containerH)));
    const step = Math.max(minStep, Math.round(setup.containerH) - overlap);

    for (let k = 1; k < maxFrames; k++) {
      await page.evaluate(({ prevTop, step }) => {
        const el = window.__rechScrollTarget;
        if (!el) return;
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        const target = Math.min(maxTop, prevTop + step);
        if (typeof el.scrollTo === "function") el.scrollTo({ top: target, behavior: "instant" });
        if (Math.abs(el.scrollTop - target) > 1 && el.scrollTop === prevTop) {
          el.scrollTop = target;
        }
      }, { prevTop, step });
      if (delayMs > 0) await page.waitForTimeout(delayMs);

      const after = await page.evaluate(() => {
        const el = window.__rechScrollTarget;
        return el
          ? { actualTop: el.scrollTop, maxTop: Math.max(0, el.scrollHeight - el.clientHeight) }
          : { actualTop: 0, maxTop: 0 };
      });
      const deltaCss = after.actualTop - prevTop;
      if (deltaCss <= 0) {
        reachedBottom = true;
        break;
      }
      const bk = await page.screenshot({ type: "png", scale: "css" });
      frames.push({ pngBase64: bk.toString("base64"), deltaCss });
      prevTop = after.actualTop;
      if (after.actualTop >= after.maxTop - 1) reachedBottom = true;
    }
  } finally {
    await page.evaluate(({ origTop, origLeft }) => {
      const el = window.__rechScrollTarget;
      if (el) {
        if (typeof el.scrollTo === "function") el.scrollTo({ top: origTop, left: origLeft, behavior: "instant" });
        if (el.scrollTop !== origTop) el.scrollTop = origTop;
        if (el.scrollLeft !== origLeft) el.scrollLeft = origLeft;
      }
      delete window.__rechScrollTarget;
    }, { origTop: setup.origTop, origLeft: setup.origLeft }).catch(() => {});
  }

  return JSON.stringify({
    frames,
    vpW: setup.vpW,
    vpH: setup.vpH,
    rect: setup.rect,
    reachedBottom,
    containerTag: setup.containerTag,
  });
}`;
}

// ---- Pure TypeScript PNG decode / stitch / encode (zero npm deps) ------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode an 8-bit non-interlaced PNG (colorType 6 RGBA or 2 RGB) into tight RGBA rows. */
export function decodePng(buf: Uint8Array): DecodedPng {
  if (buf.length < 8) throw new Error("scroll-screenshot: truncated PNG");
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) throw new Error("scroll-screenshot: invalid PNG signature");
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let seenIhdr = false;
  const idats: Uint8Array[] = [];

  while (pos + 12 <= buf.length) {
    const len = view.getUint32(pos, false);
    const type = String.fromCharCode(buf[pos + 4]!, buf[pos + 5]!, buf[pos + 6]!, buf[pos + 7]!);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error(`scroll-screenshot: truncated PNG chunk ${type}`);
    const data = buf.subarray(dataStart, dataEnd);
    pos = dataEnd + 4;

    if (type === "IHDR") {
      if (len !== 13) throw new Error("scroll-screenshot: invalid IHDR length");
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0, false);
      height = dv.getUint32(4, false);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filter = data[11]!;
      const interlace = data[12]!;
      if (!width || !height) throw new Error("scroll-screenshot: empty PNG dimensions");
      if (bitDepth !== 8) throw new Error(`scroll-screenshot: unsupported PNG bit depth ${bitDepth}`);
      if (colorType !== 6 && colorType !== 2) throw new Error(`scroll-screenshot: unsupported PNG colorType ${colorType}`);
      if (compression !== 0 || filter !== 0 || interlace !== 0) {
        throw new Error("scroll-screenshot: unsupported PNG compression/filter/interlace mode");
      }
      seenIhdr = true;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (!seenIhdr || idats.length === 0) throw new Error("scroll-screenshot: PNG missing IHDR or IDAT");
  const compressed = idats.length === 1 ? idats[0]! : Buffer.concat(idats);
  const raw = inflateSync(compressed);
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expected = height * (1 + stride);
  if (raw.length < expected) {
    throw new Error(`scroll-screenshot: PNG scanline data shorter than expected (${raw.length} < ${expected})`);
  }

  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * (1 + stride);
    const f = raw[rowOffset]!;
    const scan = raw.subarray(rowOffset + 1, rowOffset + 1 + stride);

    if (f === 0) {
      cur.set(scan);
    } else if (f === 1) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? cur[x - bpp]! : 0;
        cur[x] = (scan[x]! + a) & 0xff;
      }
    } else if (f === 2) {
      for (let x = 0; x < stride; x++) {
        cur[x] = (scan[x]! + prev[x]!) & 0xff;
      }
    } else if (f === 3) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? cur[x - bpp]! : 0;
        const b = prev[x]!;
        cur[x] = (scan[x]! + ((a + b) >> 1)) & 0xff;
      }
    } else if (f === 4) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? cur[x - bpp]! : 0;
        const b = prev[x]!;
        const c = x >= bpp ? prev[x - bpp]! : 0;
        cur[x] = (scan[x]! + paethPredictor(a, b, c)) & 0xff;
      }
    } else {
      throw new Error(`scroll-screenshot: unsupported PNG filter type ${f}`);
    }

    const dstOffset = y * width * 4;
    if (bpp === 4) {
      rgba.set(cur, dstOffset);
    } else {
      for (let x = 0, d = dstOffset, s = 0; x < width; x++, d += 4, s += 3) {
        rgba[d] = cur[s]!;
        rgba[d + 1] = cur[s + 1]!;
        rgba[d + 2] = cur[s + 2]!;
        rgba[d + 3] = 255;
      }
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }

  return { width, height, rgba };
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  if (data.length > 0) Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

/** Encode tight RGBA pixel rows into a valid 8-bit RGBA PNG buffer. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const rowBytes = width * 4;
  if (width <= 0 || height <= 0 || rgba.length !== rowBytes * height) {
    throw new Error("scroll-screenshot: invalid RGBA buffer dimensions for PNG encoding");
  }
  const raw = Buffer.allocUnsafe(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + rowBytes);
    raw[dst] = 0; // None filter
    const srcStart = y * rowBytes;
    Buffer.from(rgba.buffer, rgba.byteOffset + srcStart, rowBytes).copy(raw, dst + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** Stitch captured viewport PNG frames using CSS pixel scroll deltas and container bounds. */
export function stitchPngFrames(opts: {
  frames: CapturedScrollFrame[];
  vpW: number;
  vpH: number;
  rect: ScrollRect;
  maxHeight?: number;
}): StitchPngResult {
  if (!opts.frames.length) throw new Error("scroll-screenshot: no frames to stitch");
  const maxHeight = opts.maxHeight ?? SCROLL_MAX_STITCHED_HEIGHT;
  const f0 = decodePng(Buffer.from(opts.frames[0]!.pngBase64, "base64"));
  const rawScale = opts.vpW > 0 ? f0.width / opts.vpW : 1;
  const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;

  const rectBottomPx = Math.min(f0.height, Math.max(1, Math.round((opts.rect.top + opts.rect.height) * scale)));
  const rectTopPx = Math.max(0, Math.min(rectBottomPx - 1, Math.round(opts.rect.top * scale)));
  const rectHpx = Math.max(1, rectBottomPx - rectTopPx);
  const bottomChromeRows = Math.max(0, f0.height - rectBottomPx);

  type Strip = { rgba: Uint8Array; startRow: number; rowCount: number };
  const strips: Strip[] = [];

  const firstRows = Math.min(rectBottomPx, maxHeight);
  strips.push({ rgba: f0.rgba, startRow: 0, rowCount: firstRows });
  let totalRows = firstRows;
  let framesUsed = 1;
  let truncated = firstRows < rectBottomPx;

  for (let k = 1; k < opts.frames.length && !truncated; k++) {
    const frame = opts.frames[k]!;
    if (!(frame.deltaCss > 0)) continue;
    const decoded = decodePng(Buffer.from(frame.pngBase64, "base64"));
    if (decoded.width !== f0.width) {
      throw new Error(`scroll-screenshot: frame ${k} width (${decoded.width}) differs from frame 0 (${f0.width})`);
    }
    const deltaPx = Math.min(rectHpx, Math.max(1, Math.round(frame.deltaCss * scale)));
    const srcEnd = Math.min(rectBottomPx, decoded.height);
    const srcStart = Math.max(0, srcEnd - deltaPx);
    const takeRows = srcEnd - srcStart;
    if (takeRows <= 0) continue;
    if (totalRows + takeRows + bottomChromeRows > maxHeight) {
      truncated = true;
      break;
    }
    strips.push({ rgba: decoded.rgba, startRow: srcStart, rowCount: takeRows });
    totalRows += takeRows;
    framesUsed++;
  }

  if (bottomChromeRows > 0) {
    const avail = Math.min(bottomChromeRows, Math.max(0, maxHeight - totalRows));
    if (avail > 0) {
      strips.push({ rgba: f0.rgba, startRow: rectBottomPx, rowCount: avail });
      totalRows += avail;
    }
    if (avail < bottomChromeRows) truncated = true;
  }

  const rowBytes = f0.width * 4;
  const outRgba = new Uint8Array(rowBytes * totalRows);
  let dstRow = 0;
  for (const s of strips) {
    const srcByteStart = s.startRow * rowBytes;
    const srcByteEnd = (s.startRow + s.rowCount) * rowBytes;
    outRgba.set(s.rgba.subarray(srcByteStart, srcByteEnd), dstRow * rowBytes);
    dstRow += s.rowCount;
  }

  return {
    png: encodeRgbaPng(f0.width, totalRows, outRgba),
    width: f0.width,
    height: totalRows,
    framesUsed,
    truncated,
  };
}

export async function captureScrollScreenshotOnSession(opts: {
  socketRoot: string;
  session: string;
  cwd: string;
  runWorkDir: string;
  filename?: string;
  overlap: number;
  maxFrames: number;
  delayMs: number;
  selector?: string;
}): Promise<{
  file: string;
  width: number;
  height: number;
  frames: number;
  truncated: boolean;
  reachedBottom: boolean;
}> {
  const timeoutMs = Math.max(60_000, opts.maxFrames * (opts.delayMs + 1000) + 15_000);
  const { isError, text } = await runCodeOnSession({
    socketRoot: opts.socketRoot,
    session: opts.session,
    cwd: opts.cwd,
    code: buildScrollCaptureCode({
      overlap: opts.overlap,
      maxFrames: opts.maxFrames,
      delayMs: opts.delayMs,
      selector: opts.selector,
    }),
    json: true,
    timeoutMs,
  });

  if (isError) {
    throw new Error(
      /no browser is open|could not reach/.test(text)
        ? text.trim().split("\n")[0]!
        : `screenshot --scroll: ${text.trim().split("\n")[0] || "capture failed"}`,
    );
  }

  const payload = unwrapRunCodeJson(text) as ScrollCapturePayload | undefined;
  if (!payload || !Array.isArray(payload.frames) || !payload.frames.length || !payload.rect) {
    throw new Error("screenshot --scroll: invalid browser capture response");
  }

  const stitched = stitchPngFrames({
    frames: payload.frames,
    vpW: payload.vpW,
    vpH: payload.vpH,
    rect: payload.rect,
  });

  const baseName = opts.filename ?? `screenshot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
  const savedName = freeName(baseName, n => existsSync(join(opts.runWorkDir, n)));
  await Bun.write(join(opts.runWorkDir, savedName), stitched.png);

  return {
    file: savedName,
    width: stitched.width,
    height: stitched.height,
    frames: stitched.framesUsed,
    truncated: stitched.truncated,
    reachedBottom: Boolean(payload.reachedBottom),
  };
}
