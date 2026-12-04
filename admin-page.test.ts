import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { OUT, STAMP, sourceHash } from "./scripts/build-admin-page.ts";

// public/admin/ is the hosted settings page (https://rechrome.pages.dev/admin/), built from ui/.
// Pages serves it as committed, and it reads every admin key the browser stores, so the committed
// bytes must be exactly what the sources build to.
const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]);

test("the committed page is built from the current sources (bun run build-admin-page)", async () => {
  expect(readFileSync(STAMP, "utf8")).toContain(`source-sha256: ${await sourceHash()}`);
});

test("the committed bundle is byte for byte what the sources build to", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rech-admin-build-"));
  try {
    const proc = Bun.spawn(["bunx", "vite", "build", "--config", "ui/vite.config.ts", "--mode", "admin", "--outDir", dir, "--emptyOutDir", "--logLevel", "silent"], { cwd: import.meta.dir, env: { ...process.env, NODE_ENV: "production" }, stdout: "ignore", stderr: "pipe" }); // bun test sets NODE_ENV=test
    expect(await proc.exited).toBe(0);
    const built = files(dir).map(f => relative(dir, f)).sort();
    expect(files(OUT).map(f => relative(OUT, f)).filter(f => f !== "SOURCE").sort()).toEqual(built);
    for (const f of built) expect(readFileSync(join(OUT, f), "utf8") === readFileSync(join(dir, f), "utf8")).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 120_000);

test("the page never builds HTML from machine data, and doesn't log", () => {
  for (const path of [...files(join(import.meta.dir, "ui", "src")), join(import.meta.dir, "admin-client.ts")])
    expect(readFileSync(path, "utf8")).not.toMatch(/innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|document\.write|console\.|\beval\(/);
});

test("Pages serves it with a strict CSP and no referrer, and the page has no inline script", () => {
  const headers = readFileSync(join(import.meta.dir, "public", "_headers"), "utf8").split("/admin/*")[1] ?? "";
  expect(headers).toMatch(/Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';/);
  expect(headers).toContain("frame-ancestors 'none'");
  expect(headers).toContain("Referrer-Policy: no-referrer");
  const html = readFileSync(join(OUT, "index.html"), "utf8");
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  expect(html).not.toMatch(/\sstyle=/);
});

test("the hosted build has no development #key= mode", () => {
  // __HOSTED__ folds the dev branch away: nothing reads a #key= from the address bar.
  expect(readFileSync(join(OUT, "assets", "admin.js"), "utf8")).not.toContain('get("key")');
});
