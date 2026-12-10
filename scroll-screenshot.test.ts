import { expect, test } from "bun:test";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm, symlink } from "fs/promises";
import { existsSync, readdirSync, readFileSync } from "fs";
import { createServer, type Server } from "net";
import { homedir } from "os";
import { join } from "path";
import vm from "vm";
import { deflateSync } from "zlib";
import {
  SCROLL_DEFAULT_DELAY_MS,
  SCROLL_DEFAULT_MAX_FRAMES,
  SCROLL_DEFAULT_OVERLAP,
  SCROLL_MAX_STITCHED_HEIGHT,
  SCROLL_SCREENSHOT_USAGE,
  buildScrollCaptureCode,
  decodePng,
  encodeRgbaPng,
  freeName,
  isScrollScreenshotArgs,
  parseScrollScreenshotArgs,
  scrollScreenshotHelp,
  scrollScreenshotHoldMs,
  stitchPngFrames,
  withPngExt,
  type ScrollCapturePayload,
} from "./scroll-screenshot.ts";
import { authorizeProfileCommand, serviceUrl, type Listener } from "./listeners.ts";
import { auditArgs } from "./audit.ts";

// ---- Synthetic PNG encoder for testing all colorTypes (2=RGB, 6=RGBA) and filters (0..4) ----

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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

function makeChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function makeTestPng(opts: {
  width: number;
  height: number;
  colorType: 2 | 6;
  rowColor: (y: number, x: number) => [number, number, number, number];
  rowFilter?: (y: number) => 0 | 1 | 2 | 3 | 4;
  splitIdatBytes?: number;
}): Buffer {
  const { width, height, colorType, rowColor } = opts;
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = rowColor(y, x);
      const off = y * stride + x * bpp;
      pixels[off] = r;
      pixels[off + 1] = g;
      pixels[off + 2] = b;
      if (bpp === 4) pixels[off + 3] = a;
    }
  }
  const raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const f = opts.rowFilter ? opts.rowFilter(y) : 0;
    const dst = y * (1 + stride);
    raw[dst] = f;
    const curOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const cur = pixels[curOff + x]!;
      const a = x >= bpp ? pixels[curOff + x - bpp]! : 0;
      const b = y > 0 ? pixels[prevOff + x]! : 0;
      const c = y > 0 && x >= bpp ? pixels[prevOff + x - bpp]! : 0;
      if (f === 0) raw[dst + 1 + x] = cur;
      else if (f === 1) raw[dst + 1 + x] = (cur - a) & 0xff;
      else if (f === 2) raw[dst + 1 + x] = (cur - b) & 0xff;
      else if (f === 3) raw[dst + 1 + x] = (cur - ((a + b) >> 1)) & 0xff;
      else raw[dst + 1 + x] = (cur - paeth(a, b, c)) & 0xff;
    }
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw);
  const idatChunks: Buffer[] = [];
  if (opts.splitIdatBytes && opts.splitIdatBytes > 0) {
    for (let i = 0; i < compressed.length; i += opts.splitIdatBytes) {
      idatChunks.push(makeChunk("IDAT", compressed.subarray(i, i + opts.splitIdatBytes)));
    }
  } else {
    idatChunks.push(makeChunk("IDAT", compressed));
  }

  return Buffer.concat([PNG_SIG, makeChunk("IHDR", ihdr), ...idatChunks, makeChunk("IEND", new Uint8Array(0))]);
}

function pixelAt(decoded: ReturnType<typeof decodePng>, x: number, y: number): [number, number, number, number] {
  const off = (y * decoded.width + x) * 4;
  return [decoded.rgba[off]!, decoded.rgba[off + 1]!, decoded.rgba[off + 2]!, decoded.rgba[off + 3]!];
}

// ---- 1. Argument parsing, filename safety, and helpers ----------------------------------------

test("parseScrollScreenshotArgs: defaults, flags, bounds, and filename safety", () => {
  expect(parseScrollScreenshotArgs(["screenshot", "--scroll"])).toEqual({
    scroll: true,
    fullPage: false,
    filename: undefined,
    overlap: SCROLL_DEFAULT_OVERLAP,
    maxFrames: SCROLL_DEFAULT_MAX_FRAMES,
    delayMs: SCROLL_DEFAULT_DELAY_MS,
    selector: undefined,
  });

  expect(
    parseScrollScreenshotArgs([
      "screenshot",
      "--scroll",
      "--full-page",
      "--filename=chat.jpg",
      "--overlap",
      "80",
      "--max-frames=10",
      "--delay=50",
      ".chat-pane",
    ]),
  ).toEqual({
    scroll: true,
    fullPage: true,
    filename: "chat.png",
    overlap: 80,
    maxFrames: 10,
    delayMs: 50,
    selector: ".chat-pane",
  });

  expect(parseScrollScreenshotArgs(["screenshot", "#main", "--scroll", "--overlap=0", "--max-frames=1", "--delay=0"])).toEqual({
    scroll: true,
    fullPage: false,
    filename: undefined,
    overlap: 0,
    maxFrames: 1,
    delayMs: 0,
    selector: "#main",
  });

  // Invalid inputs
  for (const bad of [
    ["open", "--scroll"],
    ["screenshot"],
    ["screenshot", "--full-page"],
    ["screenshot", "--scroll", "--overlap=-1"],
    ["screenshot", "--scroll", "--overlap=601"],
    ["screenshot", "--scroll", "--overlap=12.5"],
    ["screenshot", "--scroll", "--overlap=abc"],
    ["screenshot", "--scroll", "--max-frames=0"],
    ["screenshot", "--scroll", "--max-frames=101"],
    ["screenshot", "--scroll", "--delay=-1"],
    ["screenshot", "--scroll", "--delay=5001"],
    ["screenshot", "--scroll", "--filename=../evil.png"],
    ["screenshot", "--scroll", "--filename=sub/out.png"],
    ["screenshot", "--scroll", "--filename=."],
    ["screenshot", "--scroll", "--filename="],
    ["screenshot", "--scroll", "--eval=1"],
    ["screenshot", "--scroll", "--", "-bad-selector"],
    ["screenshot", "--scroll", ".one", ".two"],
  ]) {
    expect(() => parseScrollScreenshotArgs(bad)).toThrow();
  }
});

test("withPngExt, freeName, scrollScreenshotHelp, scrollScreenshotHoldMs, isScrollScreenshotArgs", () => {
  expect(withPngExt("out")).toBe("out.png");
  expect(withPngExt("out.png")).toBe("out.png");
  expect(withPngExt("out.PNG")).toBe("out.PNG");
  expect(withPngExt("out.jpeg")).toBe("out.png");
  expect(withPngExt("report.v2")).toBe("report.v2.png");

  const taken = new Set(["page.png", "page-2.png", "raw"]);
  expect(freeName("fresh.png", n => taken.has(n))).toBe("fresh.png");
  expect(freeName("page.png", n => taken.has(n))).toBe("page-3.png");
  expect(freeName("raw", n => taken.has(n))).toBe("raw-2");

  expect(isScrollScreenshotArgs(["screenshot", "--scroll"])).toBe(true);
  expect(isScrollScreenshotArgs(["-s=qa", "screenshot", "--scroll", "--filename=x.png"])).toBe(true);
  expect(isScrollScreenshotArgs(["screenshot", "--full-page"])).toBe(false);
  expect(isScrollScreenshotArgs(["screenshot", "--", "--scroll"])).toBe(false);

  expect(scrollScreenshotHelp(["screenshot", "--scroll", "--help"])).toBe(SCROLL_SCREENSHOT_USAGE);
  expect(scrollScreenshotHelp(["-s=qa", "screenshot", "--scroll", "-h"])).toBe(SCROLL_SCREENSHOT_USAGE);
  expect(scrollScreenshotHelp(["screenshot", "--help"])).toBeUndefined();

  expect(scrollScreenshotHoldMs(["screenshot", "--scroll"])).toBe(0);
  expect(scrollScreenshotHoldMs(["screenshot", "--scroll", "--max-frames=100", "--delay=500"])).toBe(100_000);
});

// ---- 2. PNG decoding & stitching unit tests --------------------------------------------------

test("decodePng handles RGBA (colorType 6) and RGB (colorType 2) across all 5 scanline filters and multi-IDAT", () => {
  for (const colorType of [6, 2] as const) {
    const w = 16;
    const h = 15;
    const expectedPixel = (y: number, x: number): [number, number, number, number] => [
      (x * 17 + y * 9) & 0xff,
      (x * 31 + y * 5) & 0xff,
      (x * 7 + y * 23) & 0xff,
      colorType === 6 ? ((x * 11 + y * 13 + 64) & 0xff) : 255,
    ];
    const png = makeTestPng({
      width: w,
      height: h,
      colorType,
      rowColor: expectedPixel,
      rowFilter: y => (y % 5) as 0 | 1 | 2 | 3 | 4,
      splitIdatBytes: 37,
    });
    const decoded = decodePng(png);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        expect(pixelAt(decoded, x, y)).toEqual(expectedPixel(y, x));
      }
    }
  }
});

test("stitchPngFrames stitches whole-page scroll cleanly across RGB & RGBA frames", () => {
  // Virtual page: 20px wide, 220px tall; viewport 20x100.
  const bands: Array<[number, number, number, number]> = Array.from({ length: 220 }, (_, i) => [
    i & 0xff,
    (255 - i) & 0xff,
    ((i * 3) % 256) & 0xff,
    255,
  ]);
  const shoot = (top: number, colorType: 2 | 6, filter: 0 | 1 | 2 | 3 | 4) =>
    makeTestPng({
      width: 20,
      height: 100,
      colorType,
      rowColor: y => bands[top + y]!,
      rowFilter: () => filter,
    }).toString("base64");

  const stitched = stitchPngFrames({
    vpW: 20,
    vpH: 100,
    rect: { left: 0, top: 0, width: 20, height: 100 },
    frames: [
      { pngBase64: shoot(0, 6, 4), deltaCss: 0 },
      { pngBase64: shoot(60, 2, 3), deltaCss: 60 },
      { pngBase64: shoot(120, 6, 1), deltaCss: 60 },
    ],
  });

  expect(stitched.width).toBe(20);
  expect(stitched.height).toBe(220);
  expect(stitched.framesUsed).toBe(3);
  expect(stitched.truncated).toBe(false);

  const out = decodePng(stitched.png);
  expect(out.width).toBe(20);
  expect(out.height).toBe(220);
  for (let y = 0; y < 220; y++) {
    expect(pixelAt(out, 5, y)).toEqual(bands[y]!);
  }
});

test("stitchPngFrames preserves sticky top header and sticky bottom footer without duplication on inner-scroll container", () => {
  // Viewport: 40px wide x 300px tall.
  // Sticky header: y = 0..40 (magenta [250, 10, 180, 255])
  // Inner scroll container: rect { left: 0, top: 40, width: 40, height: 200 } -> rectBottomPx = 240
  // Sticky footer: y = 240..300 (cyan [10, 220, 230, 255])
  // Scroll content: 500px tall, 5 distinct 100px colored blocks (each row uniquely encoded by index)
  const HEADER: [number, number, number, number] = [250, 10, 180, 255];
  const FOOTER: [number, number, number, number] = [10, 220, 230, 255];
  const BLOCKS: Array<[number, number, number, number]> = [
    [220, 40, 40, 255],
    [40, 180, 60, 255],
    [40, 90, 220, 255],
    [230, 190, 30, 255],
    [140, 70, 210, 255],
  ];
  const contentRow = (idx: number): [number, number, number, number] => {
    const base = BLOCKS[Math.floor(idx / 100)]!;
    return [base[0], base[1], idx % 100, 255];
  };

  const shootAt = (scrollTop: number) =>
    makeTestPng({
      width: 40,
      height: 300,
      colorType: 6,
      rowFilter: y => (y % 5) as 0 | 1 | 2 | 3 | 4,
      rowColor: y => {
        if (y < 40) return HEADER;
        if (y >= 240) return FOOTER;
        return contentRow(scrollTop + (y - 40));
      },
    }).toString("base64");

  const stitched = stitchPngFrames({
    vpW: 40,
    vpH: 300,
    rect: { left: 0, top: 40, width: 40, height: 200 },
    frames: [
      { pngBase64: shootAt(0), deltaCss: 0 },
      { pngBase64: shootAt(120), deltaCss: 120 },
      { pngBase64: shootAt(240), deltaCss: 120 },
      { pngBase64: shootAt(300), deltaCss: 60 },
    ],
  });

  expect(stitched.width).toBe(40);
  expect(stitched.height).toBe(40 + 500 + 60);
  expect(stitched.framesUsed).toBe(4);
  expect(stitched.truncated).toBe(false);

  const decoded = decodePng(stitched.png);
  expect(decoded.height).toBe(600);
  // Header: rows 0..39
  for (let y = 0; y < 40; y++) expect(pixelAt(decoded, 10, y)).toEqual(HEADER);
  // Inner content: rows 40..539 -> exact 0..499 content rows without duplicate headers or gaps
  for (let i = 0; i < 500; i++) expect(pixelAt(decoded, 10, 40 + i)).toEqual(contentRow(i));
  // Footer: rows 540..599
  for (let y = 540; y < 600; y++) expect(pixelAt(decoded, 10, y)).toEqual(FOOTER);
});

test("stitchPngFrames handles HiDPI scale=2 and maxHeight truncation cleanly", () => {
  // vpW = 50, image width = 100 => scale = 2
  const f0 = makeTestPng({ width: 100, height: 200, colorType: 6, rowColor: () => [10, 20, 30, 255] }).toString("base64");
  const f1 = makeTestPng({ width: 100, height: 200, colorType: 6, rowColor: () => [40, 50, 60, 255] }).toString("base64");
  const f2 = makeTestPng({ width: 100, height: 200, colorType: 6, rowColor: () => [70, 80, 90, 255] }).toString("base64");

  const res = stitchPngFrames({
    vpW: 50,
    vpH: 100,
    rect: { left: 0, top: 10, width: 50, height: 80 }, // scale=2 -> rectBottomPx=180, bottomChrome=20
    frames: [
      { pngBase64: f0, deltaCss: 0 },
      { pngBase64: f1, deltaCss: 50 }, // deltaPx = 100
      { pngBase64: f2, deltaCss: 50 }, // would make 180 + 100 + 100 + 20 = 400 > maxHeight 320
    ],
    maxHeight: 320,
  });

  expect(res.truncated).toBe(true);
  expect(res.framesUsed).toBe(2);
  expect(res.height).toBe(180 + 100 + 20);
  const out = decodePng(res.png);
  expect(pixelAt(out, 0, 0)).toEqual([10, 20, 30, 255]);
  expect(pixelAt(out, 0, 180)).toEqual([40, 50, 60, 255]);
  expect(pixelAt(out, 0, 299)).toEqual([10, 20, 30, 255]); // preserved bottom chrome from f0
  expect(SCROLL_MAX_STITCHED_HEIGHT).toBe(32768);
});

// ---- 3. Scoped listener authorization & audit tests ------------------------------------------

const scopedListener: Listener = {
  name: "qa",
  host: "100.80.1.2",
  port: 13775,
  key: "a".repeat(24),
  profiles: ["qa"],
};
const scopedReq = (args: string[]) => ({ args, identity: { key: "/worktree", profile: "qa" } });

test("authorizeProfileCommand allows safe screenshot --scroll options and rejects invalid options/paths", () => {
  const ok = authorizeProfileCommand(
    scopedListener,
    scopedReq(["screenshot", "--scroll", "--filename=out.png", "--overlap=80", "--max-frames=10", "--delay=50"]),
  );
  expect(ok.profile).toBe("qa");
  expect(ok.args).toEqual([
    "screenshot",
    "--scroll",
    "--filename=out.png",
    "--overlap=80",
    "--max-frames=10",
    "--delay=50",
  ]);

  // Also works with selector + --full-page
  expect(
    authorizeProfileCommand(scopedListener, scopedReq(["screenshot", "--scroll", "--full-page", ".scroll-pane"])).args,
  ).toEqual(["screenshot", ".scroll-pane", "--full-page", "--scroll"]);

  // Rejects arbitrary/unsafe options and traversal filenames
  for (const bad of [
    ["screenshot", "--scroll", "--eval", "alert(1)"],
    ["screenshot", "--scroll", "--filename=../evil.png"],
    ["screenshot", "--scroll", "--filename=/tmp/evil.png"],
    ["screenshot", "--scroll", "--overlap=999"],
    ["screenshot", "--scroll", "--max-frames=0"],
    ["screenshot", "--scroll", "--delay=9999"],
    ["screenshot", "--filename=../evil.png"],
    ["screenshot", "--overlap=80"],
  ]) {
    expect(() => authorizeProfileCommand(scopedListener, scopedReq(bad))).toThrow();
  }

  expect(
    auditArgs(["screenshot", "--scroll", "--filename=out.png", "--overlap=80", "--max-frames=10", "--delay=50"]).args,
  ).toEqual(["screenshot", "--scroll", "--filename=out.png", "--overlap=80", "--max-frames=10", "--delay=50"]);
});

// ---- 4. VM run-code execution + end-to-end serve integration ---------------------------------

test("buildScrollCaptureCode auto-detects inner scroll container, restores scrollTop in finally, and runs without Buffer global", async () => {
  const HEADER: [number, number, number, number] = [200, 200, 200, 255];
  const COLORS: Array<[number, number, number, number]> = [
    [255, 0, 0, 255],
    [0, 255, 0, 255],
    [0, 0, 255, 255],
  ];
  const innerEl = {
    tagName: "DIV",
    offsetWidth: 400,
    offsetHeight: 200,
    clientHeight: 200,
    scrollHeight: 600,
    scrollTop: 77,
    scrollLeft: 12,
    getBoundingClientRect: () => ({ left: 0, top: 40, right: 400, bottom: 240, width: 400, height: 200 }),
    scrollTo(opts: { top?: number; left?: number }) {
      if (typeof opts.top === "number") this.scrollTop = opts.top;
      if (typeof opts.left === "number") this.scrollLeft = opts.left;
    },
  };
  const docEl = {
    tagName: "HTML",
    offsetWidth: 400,
    offsetHeight: 240,
    clientHeight: 240,
    scrollHeight: 240,
    scrollTop: 0,
    scrollLeft: 0,
  };
  const fakeWin: any = {
    innerWidth: 400,
    innerHeight: 240,
  };
  const fakeDoc = {
    scrollingElement: docEl,
    documentElement: docEl,
    body: docEl,
    querySelector: (sel: string) => (sel === ".inner" ? innerEl : null),
    querySelectorAll: () => [docEl, innerEl],
  };

  const browserCtx: any = {
    window: fakeWin,
    document: fakeDoc,
    getComputedStyle: (el: any) =>
      el === innerEl
        ? { overflowY: "auto", display: "block", visibility: "visible" }
        : { overflowY: "visible", display: "block", visibility: "visible" },
  };
  vm.createContext(browserCtx);

  const page = {
    async evaluate(fn: any, arg: any) {
      return vm.runInContext(`(${fn.toString()})`, browserCtx)(arg);
    },
    waitForTimeout: (ms: number) => new Promise(r => setTimeout(r, ms)),
    async screenshot(opts: { type: string; scale: string }) {
      expect(opts).toEqual({ type: "png", scale: "css" });
      const top = innerEl.scrollTop;
      return makeTestPng({
        width: 400,
        height: 240,
        colorType: 6,
        rowColor: y => {
          if (y < 40) return HEADER;
          const contentY = top + (y - 40);
          return COLORS[Math.min(2, Math.floor(contentY / 200))]!;
        },
      });
    },
  };

  // Evaluate in a clean VM context with NO Buffer global (matching playwright-cli run-code)
  const ctx: any = { page };
  vm.createContext(ctx);
  const code = buildScrollCaptureCode({ overlap: 50, maxFrames: 10, delayMs: 0 });
  const rawJson = await vm.runInContext(`(${code})`, ctx)(page);
  const payload = JSON.parse(rawJson) as ScrollCapturePayload;

  expect(payload.containerTag).toBe("div");
  expect(payload.reachedBottom).toBe(true);
  expect(payload.rect).toEqual({ left: 0, top: 40, width: 400, height: 200 });
  // Scroll position restored in finally
  expect(innerEl.scrollTop).toBe(77);
  expect(innerEl.scrollLeft).toBe(12);
  expect(fakeWin.__rechScrollTarget).toBeUndefined();

  const stitched = stitchPngFrames({
    frames: payload.frames,
    vpW: payload.vpW,
    vpH: payload.vpH,
    rect: payload.rect,
  });
  expect(stitched.width).toBe(400);
  expect(stitched.height).toBe(40 + 600);
  const decoded = decodePng(stitched.png);
  expect(pixelAt(decoded, 10, 0)).toEqual(HEADER);
  expect(pixelAt(decoded, 10, 40)).toEqual(COLORS[0]!);
  expect(pixelAt(decoded, 10, 240)).toEqual(COLORS[1]!);
  expect(pixelAt(decoded, 10, 440)).toEqual(COLORS[2]!);
});

test("serve integration: screenshot --scroll stitches via cliDaemon without clobbering, while plain screenshot still hits playwright-cli", async () => {
  const root = await mkdtemp("/tmp/rech-scrs-");
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("reserved") });
  const port = reserve.port!;
  reserve.stop(true);
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  for (const name of [
    "rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts",
    "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts",
    "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts",
    "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts",
    "client-daemon.ts", "record.ts", "scroll-screenshot.ts", "scoped-upload.ts", "editor-input.ts",
    "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "e2e.ts", "webrtc.ts",
    "signal-relay.ts", "redact.ts", "secret-rules/gitleaks.toml",
  ]) {
    await copyFile(join(import.meta.dir, name), join(root, name));
  }
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  const argvLog = join(root, "argv.log");
  await writeFile(join(root, "fake-cli.ts"), `
    import { appendFileSync } from 'fs';
    appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    console.log('fake-cli ok');
  `);
  await writeFile(
    join(root, ".rechrome", "profiles.json"),
    JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "test-token" } }),
  );
  const key = "s".repeat(24);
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
  const run = (args: string[]) =>
    fetch(serviceUrl(`http://127.0.0.1:${port}/`, "run"), {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ identity: { key: "/test-worktree", profile: "qa" }, args, env: {} }),
    }).then(r => r.json() as Promise<{ status: number; stdout: string; stderr: string; files: string[] }>);

  let browser: Server | undefined;
  try {
    for (
      let i = 0;
      i < 70 &&
      !(await fetch(serviceUrl(`http://127.0.0.1:${port}/`, "ping"), { headers: { Authorization: `Bearer ${key}` } })
        .then(r => r.ok)
        .catch(() => false));
      i++
    ) {
      await Bun.sleep(100);
    }

    // Regular screenshot --full-page still goes straight to playwright-cli
    const plain = await run(["-s=ss", "screenshot", "--full-page"]);
    expect(plain.status).toBe(0);
    expect(plain.stdout).toContain("fake-cli ok");

    const cliLines = (await readFile(argvLog, "utf8")).trim().split("\n").map(l => JSON.parse(l) as string[]);
    const session = cliLines.at(-1)!.find(a => a.startsWith("-s="))!.slice(3);
    const sockets = join(socketsDir, "cli");
    await mkdir(sockets, { recursive: true });

    const f0 = makeTestPng({ width: 30, height: 100, colorType: 6, rowColor: () => [200, 10, 10, 255] }).toString("base64");
    const f1 = makeTestPng({ width: 30, height: 100, colorType: 6, rowColor: () => [10, 200, 10, 255] }).toString("base64");
    const payload = JSON.stringify({
      frames: [
        { pngBase64: f0, deltaCss: 0 },
        { pngBase64: f1, deltaCss: 50 },
      ],
      vpW: 30,
      vpH: 100,
      rect: { left: 0, top: 20, width: 30, height: 80 },
      reachedBottom: true,
      containerTag: "div",
    });

    browser = createServer(sock => {
      sock.once("data", () => {
        sock.end(JSON.stringify({ id: 1, result: { isError: false, text: JSON.stringify({ result: payload }) } }) + "\n");
      });
    }).listen(join(sockets, `${session}.sock`));

    const cliCountBefore = cliLines.length;
    const first = await run(["-s=ss", "screenshot", "--scroll", "--filename=page.png", "--overlap=20"]);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("saved page.png (30x150, 2 frame(s))");
    expect(first.files).toEqual(["page.png"]);

    // Second capture with same filename produces page-2.png (never clobbers)
    const second = await run(["-s=ss", "screenshot", "--scroll", "--filename=page"]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("saved page-2.png (30x150, 2 frame(s))");
    expect(second.files).toEqual(["page-2.png"]);

    // fake-cli was NOT invoked for --scroll requests
    const cliLinesAfter = (await readFile(argvLog, "utf8")).trim().split("\n");
    expect(cliLinesAfter.length).toBe(cliCountBefore);

    // Fetch /files/page.png and decode to verify stitched PNG bytes
    const dl = await fetch(serviceUrl(`http://127.0.0.1:${port}/`, "files/page.png"), {
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(dl.ok).toBe(true);
    const decoded = decodePng(new Uint8Array(await dl.arrayBuffer()));
    expect(decoded.width).toBe(30);
    expect(decoded.height).toBe(150);
    expect(pixelAt(decoded, 5, 0)).toEqual([200, 10, 10, 255]);
    expect(pixelAt(decoded, 5, 100)).toEqual([10, 200, 10, 255]);
  } finally {
    browser?.close();
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

// ---- 5. Real headless Chromium E2E test (when vendored playwright-core + browser are present) --

const PW_CORE = join(import.meta.dir, "vendor/playwright-cli/node_modules/playwright-core");
const browsersDir =
  process.env.PLAYWRIGHT_BROWSERS_PATH ||
  (process.platform === "darwin" ? join(homedir(), "Library/Caches/ms-playwright") : join(homedir(), ".cache/ms-playwright"));
const hasBrowser =
  existsSync(PW_CORE) && existsSync(browsersDir) && readdirSync(browsersDir).some(d => d.startsWith("chromium"));

test.skipIf(!hasBrowser)(
  "headless Chromium E2E: buildScrollCaptureCode + stitchPngFrames on inner-scroll SPA with 40px sticky header and 600px content",
  async () => {
    const { chromium } = await import(PW_CORE);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 400, height: 240 } });
      await page.setContent(`<!doctype html>
        <html>
        <head><style>
          * { margin: 0; padding: 0; box-sizing: border-box; }
          html, body { width: 400px; height: 240px; overflow: hidden; }
          header { position: fixed; top: 0; left: 0; width: 400px; height: 40px; background: rgb(255, 0, 255); }
          main { position: absolute; top: 40px; left: 0; width: 400px; height: 200px; overflow-y: auto; scrollbar-width: none; }
          main::-webkit-scrollbar { display: none; }
          .b1 { height: 200px; background: rgb(220, 30, 30); }
          .b2 { height: 200px; background: rgb(30, 200, 40); }
          .b3 { height: 200px; background: rgb(30, 60, 230); }
        </style></head>
        <body>
          <header></header>
          <main id="pane">
            <div class="b1"></div>
            <div class="b2"></div>
            <div class="b3"></div>
          </main>
        </body></html>`);

      const code = buildScrollCaptureCode({ overlap: 50, maxFrames: 20, delayMs: 20 });
      const fn = eval(`(${code})`) as (p: any) => Promise<string>;
      const payload = JSON.parse(await fn(page)) as ScrollCapturePayload;

      expect(payload.containerTag).toBe("main");
      expect(payload.reachedBottom).toBe(true);
      expect(payload.rect).toEqual({ left: 0, top: 40, width: 400, height: 200 });

      const stitched = stitchPngFrames({
        frames: payload.frames,
        vpW: payload.vpW,
        vpH: payload.vpH,
        rect: payload.rect,
      });
      expect(stitched.width).toBe(400);
      expect(stitched.height).toBe(640); // 40px sticky header + 600px inner scroll content

      const out = decodePng(stitched.png);
      // Sticky header once at top
      expect(pixelAt(out, 200, 20)).toEqual([255, 0, 255, 255]);
      // Block 1 (40..239)
      expect(pixelAt(out, 200, 100)).toEqual([220, 30, 30, 255]);
      // Block 2 (240..439) - no sticky header duplication!
      expect(pixelAt(out, 200, 260)).toEqual([30, 200, 40, 255]);
      expect(pixelAt(out, 200, 340)).toEqual([30, 200, 40, 255]);
      // Block 3 (440..639)
      expect(pixelAt(out, 200, 540)).toEqual([30, 60, 230, 255]);
    } finally {
      await browser.close();
    }
  },
  30_000,
);
