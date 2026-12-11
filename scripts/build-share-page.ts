// Bundle the share page (share-page-ui.ts) to public/share/app.js, stamped with a hash of its
// sources so a test can tell when the committed bundle is stale without depending on the
// bundler's exact output. Committed, since Cloudflare Pages has no build step.
import { createHash } from "crypto";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
export const SOURCES = ["share-page-ui.ts", "share-page.ts", "share-client.ts", "invite-page.ts", "rtc-channel.ts", "e2e.ts", "token.ts", "peer-version.ts", "ui/src/refs.ts"];
export const BUNDLE = join(ROOT, "public", "share", "app.js");

export const REQUEST_SOURCES = ["quick-share-page.ts", "quick-share-crypto.ts", "share-client.ts", "admin-client.ts", "rtc-channel.ts", "e2e.ts", "token.ts", "peer-version.ts"];
export async function sourceHash(sources = SOURCES): Promise<string> {
  const hash = createHash("sha256");
  for (const name of sources) hash.update(name).update("\0").update(await Bun.file(join(ROOT, name)).text()).update("\0");
  return hash.digest("hex");
}

if (import.meta.main) {
  const request = process.argv.includes("--request");
  const sources = request ? REQUEST_SOURCES : SOURCES;
  const target = request ? join(ROOT, "public/request/app.js") : BUNDLE;
  const entry = sources[0]!;
  const built = await Bun.build({ entrypoints: [join(ROOT, entry)], target: "browser", format: "iife", minify: true });
  if (!built.success) throw new AggregateError(built.logs, "page build failed");
  const code = await built.outputs[0]!.text();
  const command = request ? "build-request-page" : "build-share-page";
  await Bun.write(target, `// Built from ${entry} by \`bun run ${command}\`; don't edit. source-sha256: ${await sourceHash(sources)}\n${code}`);
  console.log(`${target}: ${code.length} bytes`);
}
