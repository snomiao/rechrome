#!/usr/bin/env bun
// Develop the settings page against your REAL setup without replacing the running daemon: this serves the
// management API (manage-api.ts) on its own loopback port from your real ~/.rechrome files, and
// sends remote-control commands to the running daemon's /run, as the CLI does. The daemon picks up
// file changes by itself, so edits made in the page apply within a second, as CLI edits do.
// Changes are real: the page edits your shares and listeners, and remote control drives your Chrome.
//
//   bun scripts/ui-dev-api.ts                          # prints its port, then keeps running
//   bun run ui:dev & RECH_UI_TARGET=http://127.0.0.1:<port> bun run ui:app   # the app window on it
import { join } from "node:path";
import { hostname } from "node:os";
import {
  readTokenRegistry, writeTokenRegistry, readChromeProfileCache, detectListenChoices, chooseListenAddress,
  freeListenerPort, addRtcListenerTo, listenerLink, rechromeVersion, RECH_DIR,
} from "../rechrome.ts";
import { readListeners, listenerUrl } from "../listeners.ts";
import { handleManageApi, type ManageCtx, type SessionRow } from "../manage-api.ts";

const config = await readListeners();
const management = config?.listeners.find(l => l.profiles === "*");
if (!management) { console.error("No local management listener in ~/.rechrome/listeners.json; run rech setup first."); process.exit(1); }
const daemon = new URL(listenerUrl(management));
daemon.hash = "";
const auth = { authorization: `Bearer ${management.key}` };
const daemonFetch = (path: string, init: RequestInit = {}) => fetch(new URL(path, daemon), { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
if (!(await daemonFetch("ping").then(r => r.ok).catch(() => false))) { console.error(`The daemon at ${daemon} isn't answering; start it with rech serve daemon.`); process.exit(1); }

const ctx: ManageCtx = {
  caller: { kind: "local" },
  hostname: hostname().replace(/\.local$/, ""),
  reloadAdmin: async () => {}, // the daemon reloads admin.json on its own within a second
  freeAdminPort: () => freeListenerPort(config!),
  version: `${rechromeVersion()} (dev API; daemon at ${daemon.host})`,
  readRegistry: () => readTokenRegistry(),
  writeRegistry: registry => writeTokenRegistry(registry),
  readChromeProfiles: () => readChromeProfileCache(),
  listenChoices: () => detectListenChoices(),
  chooseListenAddress,
  freeListenerPort: c => freeListenerPort(c),
  addRtcListener: addRtcListenerTo,
  managedProfilesDir: join(RECH_DIR, "profiles"),
  sessions: () => sessionCache,
  // The running daemon knows its sessions by internal ids this process can't address.
  closeSession: () => false,
  run: async (profile, session, args) => {
    const entry = (await readTokenRegistry())[profile];
    if (!entry) throw new Error(`"${profile}" is not registered`);
    const env: Record<string, string> = {
      PLAYWRIGHT_MCP_PROFILE_DIRECTORY: entry.profileDir, PLAYWRIGHT_MCP_EXTENSION_ID: entry.extensionId, PLAYWRIGHT_MCP_EXTENSION_TOKEN: entry.token,
      ...(entry.userDataDir ? { PLAYWRIGHT_MCP_USER_DATA_DIR: entry.userDataDir } : {}),
      ...(entry.loadExtension ? { PLAYWRIGHT_MCP_LOAD_EXTENSION: entry.loadExtension } : {}),
    };
    const res = await daemonFetch("run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ args: [...args, `-s=${session}`], identity: { key: "rech-ui", label: "web UI", profile }, env }) });
    return await res.json();
  },
  outputDir: join(RECH_DIR, "output"),
  chromeAccessProblem: () => chromeProblem,
  reloadShares: async () => {}, // the daemon reloads shares.json on its own within a second
  listenerLink,
  connect: async () => ({ ok: false, text: "The dev API doesn't connect to other machines. In a terminal: rech connect" }),
};

// Sessions and Chrome access come from the daemon itself, refreshed in the background.
let sessionCache: SessionRow[] = [];
let chromeProblem: string | undefined;
const poll = async () => {
  const sessions = await daemonFetch("sessions").then(r => r.json()).catch(() => null) as { sessions?: any[] } | null;
  if (sessions?.sessions) sessionCache = sessions.sessions.map(s => ({ id: s.session, name: s.session, profile: s.profile, client: s.client, owner: s.owner ?? "", lastUsed: s.lastUsed, live: s.live }));
  const ping = await daemonFetch("ping").then(r => r.json()).catch(() => null) as { chromeAccessProblem?: string } | null;
  chromeProblem = ping?.chromeAccessProblem;
};
await poll();
setInterval(poll, 3000);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.RECH_UI_API_PORT) || 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found\n", { status: 404 });
    if (req.headers.get("authorization") !== auth.authorization) return new Response("Unauthorized", { status: 401 });
    if (url.pathname.startsWith("/api/sessions/") && req.method === "DELETE")
      return Response.json({ error: "Closing a session needs the daemon itself to serve the UI. Close it from a terminal for now: rech session close <name>." }, { status: 501 });
    return handleManageApi(req, url.pathname, ctx);
  },
});
console.log(`rechrome dev API on your real setup: http://127.0.0.1:${server.port}  (daemon: ${daemon.origin})
  App window on it:  bun run ui:dev & RECH_UI_TARGET=http://127.0.0.1:${server.port} bun run ui:app`);
