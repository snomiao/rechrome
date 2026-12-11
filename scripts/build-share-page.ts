// Bundle the share page (share-page-ui.ts) to public/share/app.js, stamped with a hash of its
// sources so a test can tell when the committed bundle is stale without depending on the
// bundler's exact output. Committed, since Cloudflare Pages has no build step.
import { createHash } from "crypto";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
export const SOURCES = ["share-page-ui.ts", "share-page.ts", "share-client.ts", "invite-page.ts", "rtc-channel.ts", "e2e.ts", "token.ts", "peer-version.ts", "ui/src/refs.ts"];
export const BUNDLE = join(ROOT, "public", "share", "app.js");

export async function sourceHash(): Promise<string> {
  const hash = createHash("sha256");
  for (const name of SOURCES) hash.update(name).update("\0").update(await Bun.file(join(ROOT, name)).text()).update("\0");
  return hash.digest("hex");
}

if (import.meta.main) {
  const built = await Bun.build({ entrypoints: [join(ROOT, "share-page-ui.ts")], target: "browser", format: "iife", minify: true });
  if (!built.success) throw new AggregateError(built.logs, "share page build failed");
  const code = await built.outputs[0]!.text();
  await Bun.write(BUNDLE, `// Built from share-page-ui.ts by \`bun run build-share-page\`; don't edit. source-sha256: ${await sourceHash()}\n${code}`);
  console.log(`public/share/app.js: ${code.length} bytes`);
}
