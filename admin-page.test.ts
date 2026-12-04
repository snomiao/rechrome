import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { STAMP, sourceHash } from "./scripts/build-admin-page.ts";

// public/admin/ is the hosted settings page (https://rechrome.pages.dev/admin/), built from ui/.

test("the committed page is built from the current sources (bun run build-admin-page)", async () => {
  expect(readFileSync(STAMP, "utf8")).toContain(`source-sha256: ${await sourceHash()}`);
});

test("the page never builds HTML from machine data, and doesn't log", () => {
  const dir = join(import.meta.dir, "ui", "src");
  const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]);
  for (const path of [...files(dir), join(import.meta.dir, "admin-client.ts")])
    expect(readFileSync(path, "utf8")).not.toMatch(/innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|document\.write|console\.|\beval\(/);
});

test("Pages serves it with a strict CSP and no referrer, and the page has no inline script", () => {
  const headers = readFileSync(join(import.meta.dir, "public", "_headers"), "utf8").split("/admin/*")[1] ?? "";
  expect(headers).toMatch(/Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';/);
  expect(headers).toContain("frame-ancestors 'none'");
  expect(headers).toContain("Referrer-Policy: no-referrer");
  const html = readFileSync(join(import.meta.dir, "public", "admin", "index.html"), "utf8");
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  expect(html).not.toMatch(/\sstyle=/);
});
