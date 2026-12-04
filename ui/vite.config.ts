// The rech share web UI. `bun run ui:dev` serves it with hot reload at http://127.0.0.1:5173/ui/
// and proxies /api to this machine's daemon (its local management listener, from
// ~/.rechrome/listeners.json, or RECH_UI_TARGET). `bun run ui:build` writes ui/dist, which
// `rech serve` serves at /ui/ (open it with `rech ui`).
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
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
        const link = `http://127.0.0.1:${port}/ui/${m.key ? `#key=${m.key}` : ""}`;
        setTimeout(() => {
          console.log(`\n  rech daemon: ${m.target}`);
          console.log(m.key ? `  Open (secret link, holds the management key):\n  ${link}\n` : "  No local management listener found; run rech setup first, or set RECH_UI_TARGET.\n");
        }, 50);
      });
    },
  };
}

const m = management();
const prefix = m.prefix.endsWith("/") ? m.prefix : `${m.prefix}/`;

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/ui/",
  plugins: [react(), printKeyedLink(m)],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": { target: m.target, changeOrigin: true, rewrite: path => prefix === "/" ? path : `${prefix.slice(0, -1)}${path}` },
    },
  },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
});
