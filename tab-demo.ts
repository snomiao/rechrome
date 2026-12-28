// A look at the Computers tab with made-up states: bun tab-demo.ts, then open one of the printed addresses.
// It serves the built page (public/admin) on a free loopback port. Nothing here talks to a real daemon or changes anything.
import { join } from "path";
import { newToken } from "./secret.ts";

const PAGE = join(import.meta.dir, "public", "admin"), you = "you@example.com", work = "work@example.com";
const now = Date.now(), ago = (s: number) => now - s * 1000;
const computer = (name: string, more: object = {}) => ({ id: name, name, state: "up", asked: Date.now(), lastSeen: Date.now(), version: "1.70.0", ms: 21, accounts: [{ email: you }], notAccepted: [], routes: ["webrtc"], speed: 1, drain: false, sessions: 0, owed: 0, ...more });
const TIMES = { lb_retries: 2, max_fails: 1, lb_try_duration: "5s", dial_timeout: "3s", health_interval: "30s", health_timeout: "5s", fail_duration: "30s" };
const others = (computers: object[], more: object = {}) => ({ enabled: false, policy: "least_time", policies: ["least_time", "first", "least_conn", "random", "round_robin"], fine: Object.fromEntries(Object.entries(TIMES).map(([k, v]) => [k, { value: v, usual: v }])), here: { speed: 1 }, computers, sessions: [], ...more });
const three = [
  computer("desk", { cores: 10, cpu: 0.23, memory: 11.4, sessions: 1, notAccepted: [work] }),
  computer("tower", { state: "down", lastSeen: ago(7200), ms: undefined, version: "1.69.0", mayHaveEnded: true, sessions: 1, owed: 1 }),
  computer("attic", { state: "refused", ms: undefined, drain: true }),
];
const session = [{ id: "0a1b2c3d", name: "default", profile: you, client: "app", computer: "desk", computerId: "desk", since: ago(600) }];
const figures = { speed: 1, cores: 8, cpu: 0.81, memory: 1.2, pressure: true };
const STATES: Record<string, { computers?: any; local?: boolean; fails?: boolean }> = {
  none: { computers: null },
  one: { computers: others([computer("desk")]) },
  three: { computers: others(three, { sessions: session }) },
  on: { computers: others([computer("desk", { cores: 10, cpu: 0.23, memory: 11.4 }), computer("tower", { cores: 24, cpu: 0.05, memory: 40, ms: 48, speed: 2, accounts: [{ email: you, why: `no session has opened in ${you} since its rechrome was started` }] })], { enabled: true, here: figures, sessions: session }) },
  error: { computers: others([computer("desk")], { problem: 'computers.json can\'t be used, so what it said before counts: there is no policy "fastest". There is: least_time, first, least_conn, random, round_robin' }), fails: true },
  "left-on": { computers: { enabled: true, computers: [], sessions: [] } },
  hosted: { computers: others(three, { enabled: true, here: figures, sessions: session }), local: false },
  "older-daemon": {},
};
const profile = (key: string) => ({ key, dir: key, name: key, email: key, managed: false, registered: true });
const state = (s: typeof STATES[string]) => ({
  version: "1.70.0", protocol: 1, host: "laptop", machine: "demo", caller: s.local === false ? "admin" : "local", chromeAccessProblem: null, profiles: [profile(you), profile(work)], listeners: [], rtcListeners: [], shares: [], levels: [],
  networks: [{ kind: "tailscale", address: "100.64.0.5", label: "Tailscale" }], sessions: [{ id: "f00dcafe", name: "default", profile: you, label: "app", owner: "listener:local", live: true, lastSeen: ago(20) }], admin: { page: "", transports: [], grants: [] },
  can: Object.fromEntries(["newNetworks", "hostFolders", "listenerLinks", "connect", "adminSocket", "localDownloads", "computers"].map(k => [k, s.local !== false])), ...(s.computers === undefined ? {} : { computers: s.computers }),
});
const token = newToken("admin"); // of no computer
const slowly = () => Bun.sleep(900);

const server = Bun.serve({
  hostname: "127.0.0.1", port: Number(process.env.PORT ?? 0),
  async fetch(req) {
    const url = new URL(req.url), [, name = "", ...rest] = url.pathname.split("/"), path = rest.join("/"), s = Object.hasOwn(STATES, name) ? STATES[name] : undefined;
    if (!s) return new Response(`<!doctype html><title>Computers tab</title>${Object.keys(STATES).map(n => `<p><a href="/${n}/">${n}</a>`).join("")}`, { headers: { "content-type": "text/html" } });
    if (path.startsWith("api/")) {
      const what = path.slice(4);
      if (what === "state") return Response.json(state(s));
      await slowly();
      if (s.fails) return Response.json({ error: "desk doesn't answer, so rech can't see which profiles it lets this computer use. Nothing was changed." }, { status: 400 });
      if (what === "computers/choice") return Response.json({ lines: ["A new session of a program opens on desk (least_time). About one command:", "  desk 105 ms (21 ms away, CPU 23 % of 10 cores, 11.4 GB free)", "  here 333 ms (CPU 81 % of 8 cores, 1.20 GB free)", "What a person opens in a terminal is always on this computer."] });
      if (what === "computers/look") return Response.json({ look: { host: "desk", name: "desk", profiles: [you, work], accounts: [you], runCode: false } });
      if (what === "computers/invite") return Response.json({ share: { id: "s", label: "computer", profiles: [you], via: ["webrtc-default"], computer: true, runCode: false }, links: [{ via: "webrtc-default", link: "https://rechrome.pages.dev/share/#made-up-link-for-this-demo" }] });
      if (what === "computers" && req.method === "POST") return Response.json({ added: { id: "desk", name: "desk", accounts: [you] } });
      if (what.startsWith("computers/") && req.method === "DELETE") return Response.json(url.search ? { removed: "desk" } : { left: { why: "This computer has 1 open session on desk, so nothing was removed.", next: "close", open: [{ session: "default", client: "app", profile: you }] } });
      return Response.json({ ok: true, closed: "x" });
    }
    const file = Bun.file(join(PAGE, path.replaceAll("..", "") || "index.html"));
    if (!await file.exists()) return new Response("not found", { status: 404 });
    if (path && path !== "index.html") return new Response(file);
    // The hosted page asks for a link first. Here it finds a made-up key for this address, so that it starts at the tab.
    const base = `${url.origin}/${name}/api/`;
    return new Response((await file.text()).replace("<head>", `<head><script>for (const [k, v] of ${JSON.stringify([["rech-admin-machines", JSON.stringify([{ id: name, base, token, label: name, addedAt: now }])], ["rech-admin-current", name], ["rech-ui-tab", "computers"]])}) localStorage.setItem(k, v);</script>`), { headers: { "content-type": "text/html" } });
  },
});
for (const name of ["", ...Object.keys(STATES)]) console.log(`http://127.0.0.1:${server.port}/${name && `${name}/`}`);
