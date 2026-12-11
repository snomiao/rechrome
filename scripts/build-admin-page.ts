// Build the hosted settings page (ui/, vite --mode admin) into public/admin/, which Cloudflare
// Pages serves at https://rechrome.pages.dev/admin/. The output is committed, stamped with a hash
// of its sources so a test can tell when it is stale without depending on the bundler's output.
import { createHash } from "crypto";
import { readdirSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(import.meta.dir, "..");
export const OUT = join(ROOT, "public", "admin");
export const STAMP = join(OUT, "SOURCE");
const SHARED = ["admin-client.ts", "rtc-channel.ts", "e2e.ts", "token.ts", "peer-version.ts", "ui/index.html", "ui/vite.config.ts", "ui/tsconfig.json"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

export async function sourceHash(): Promise<string> {
  const hash = createHash("sha256");
  const sources = [...SHARED.map(f => join(ROOT, f)), ...files(join(ROOT, "ui", "src"))].sort();
  for (const path of sources) hash.update(relative(ROOT, path).replaceAll("\\", "/")).update("\0").update(await Bun.file(path).text()).update("\0");
  return hash.digest("hex");
}

if (import.meta.main) {
  const proc = Bun.spawn(["bunx", "vite", "build", "--config", "ui/vite.config.ts", "--mode", "admin", "--logLevel", "warn"], { cwd: ROOT, env: { ...process.env, NODE_ENV: "production" }, stdout: "inherit", stderr: "inherit" });
  if (await proc.exited !== 0) process.exit(1);
  await Bun.write(STAMP, `Built from ui/ by \`bun run build-admin-page\`; don't edit. source-sha256: ${await sourceHash()}\n`);
  console.log(`public/admin: ${files(OUT).map(f => relative(OUT, f)).join(", ")}`);
}
