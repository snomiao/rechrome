// The rechrome settings page. It ships twice: inside the rechrome app (ui/src-tauri), and as the
// hosted page https://rechrome.pages.dev/admin/, which reaches a machine with an admin link
// (admin.ts). `bun run ui:dev` serves it with hot reload at http://127.0.0.1:5173/ for the app's
// dev window (`bun run ui:app`), and proxies /api to a daemon for browser-based development
// against a throwaway daemon (scripts/ui-dev-daemon.ts). `bun run ui:build` writes ui/dist, which
// the app embeds; `bun run build-admin-page` (vite --mode admin) writes public/admin/ for Pages.
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type Management = { target: string; key?: string; prefix: string };

function management(): Management {
  const home = process.env.HOME || homedir();
  try {
    const config = JSON.parse(readFileSync(join(home, ".rechrome", "listeners.json"), "utf8"));
    const l = config.listeners?.find((x: { profiles: unknown }) => x.profiles === "*");
    if (l) {
      const host = String(l.host).includes(":") ? `[${l.host}]` : l.host;
      return { target: process.env.RECH_UI_TARGET ?? `http://${host}:${l.port}`, key: l.key, prefix: l.prefix ?? "/" };
    }
  } catch { /* no local daemon configured: use RECH_UI_TARGET or the default port */ }
  return { target: process.env.RECH_UI_TARGET ?? "http://127.0.0.1:13775", prefix: "/" };
}

/** Print the dev link with the management key in its #fragment (never sent to any server). */
function printKeyedLink(m: Management): Plugin {
  return {
    name: "rech-keyed-link",
    configureServer(server) {
      server.httpServer?.once("listening", () => {
        const address = server.httpServer?.address();
        const port = typeof address === "object" && address ? address.port : 5173;
        // Only a throwaway daemon's key (scripts/ui-dev-daemon.ts makes its HOME under the temp
        // folder) goes into a browser link; your real one stays in the app.
        const real = (() => { try { return !realpathSync(process.env.HOME || homedir()).startsWith(realpathSync(tmpdir())); } catch { return true; } })();
        setTimeout(() => {
          console.log(`\n  rechrome daemon: ${m.target}`);
          if (real) console.log("  This is your real setup: open the page in the app window (bun run ui:app), not a browser.\n");
          else if (m.key) console.log(`  Throwaway daemon, browser link:\n  http://127.0.0.1:${port}/#key=${m.key}\n`);
          else console.log("  No local management listener found; run rech setup first, or set RECH_UI_TARGET.\n");
        }, 50);
      });
    },
  };
}

const m = management();
const prefix = m.prefix.endsWith("/") ? m.prefix : `${m.prefix}/`;

export default defineConfig(({ mode }) => ({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Relative, so the same build works from the app's embedded assets and from /admin/.
  base: "./",
  plugins: [react(), printKeyedLink(m)],
  define: { __HOSTED__: JSON.stringify(mode === "admin") },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": { target: m.target, changeOrigin: true, rewrite: path => prefix === "/" ? path : `${prefix.slice(0, -1)}${path}` },
    },
  },
  build: mode === "admin"
    // The hosted page is committed (Pages serves public/ as is): stable names keep its diffs small.
    ? { outDir: "../public/admin", emptyOutDir: true, sourcemap: false, rollupOptions: { output: { entryFileNames: "assets/admin.js", chunkFileNames: "assets/[name].js", assetFileNames: "assets/admin[extname]" } } }
    : { outDir: "dist", emptyOutDir: true, sourcemap: false },
}));
