import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { accessBody, adminLinkBody, adminLinkReady, byteSize, limitsBody, limitsForm, openFolders, opensFolders, shareBody, shareReady, typedTime, type ShareForm } from "./ui/src/forms.ts";
import { setUploads, uploadPolicy, validateListeners, type Listener } from "./listeners.ts";
import { parseByteSize } from "./scoped-upload.ts";

// The sharing options of the command line in the settings: what the forms send, what the API makes of it, and that
// every option has its place.

const read = (path: string) => readFileSync(join(import.meta.dir, path), "utf8");

// ---- every option of the command line has a field ----------------------------------------------

// Option → the view that has it, and words on its field. A new option fails the test until it has a line here.
const SHARES = "ui/src/views/Shares.tsx", TRANSPORTS = "ui/src/views/Transports.tsx", ADMIN = "ui/src/views/Admin.tsx", COMPUTERS = "ui/src/views/Computers.tsx";
const PLACES: Record<string, Record<string, [string, string]>> = {
  share: {
    name: [SHARES, 'label="Name"'], via: [SHARES, 'label="Transports"'], lan: [SHARES, '"This network"'], tailscale: [SHARES, '"Tailscale"'],
    webrtc: [SHARES, 'label="Another signal server"'], signal: [SHARES, 'label="Another signal server"'], expires: [SHARES, 'label="Share expires"'],
    "invite-ttl": [SHARES, 'label="Invite can be used for"'], reusable: [SHARES, "Reusable invite"], devices: [SHARES, 'label="Devices"'],
    approve: [SHARES, "Approve each new device"], rm: [SHARES, "Remove device?"],
    // A listener's own link, and all profiles in one: a listener with all of them, and its links.
    listener: [TRANSPORTS, "Links with its key"], local: [TRANSPORTS, "Links with its key"], all: [TRANSPORTS, 'label="Profiles"'],
    save: [SHARES, 'label="Project folder"'],
  },
  connect: {
    file: [SHARES, 'label="Link"'], "from-env": [SHARES, 'label="Link"'], project: [SHARES, 'label="Project folder"'], global: [SHARES, "Every project without its own link"],
  },
  "listener add": {
    listen: [TRANSPORTS, 'label="Reachable from"'], profile: [TRANSPORTS, 'label="Profiles"'], port: [TRANSPORTS, 'label="Port"'], prefix: [TRANSPORTS, 'label="Path prefix"'],
    webrtc: [TRANSPORTS, 'label="Signal server URL"'], turn: [TRANSPORTS, 'label="TURN servers (optional)"'], "turn-env": [TRANSPORTS, 'label="TURN servers (optional)"'],
  },
  "listener set": {
    "public-url": [TRANSPORTS, "Public URL"], "clear-public-url": [TRANSPORTS, "Public URL"], uploads: [TRANSPORTS, 'flag: "uploads"'],
    "upload-types": [TRANSPORTS, 'label="Upload types"'], "upload-max-bytes": [TRANSPORTS, 'label="Largest upload"'],
    "host-upload-dir": [TRANSPORTS, 'label="Folders open to uploads"'], "host-uploads": [TRANSPORTS, 'label="Folders open to uploads"'],
    "read-secrets": [TRANSPORTS, 'flag: "readSecrets"'], "read-cookies": [TRANSPORTS, 'flag: "readCookies"'], "read-headers": [TRANSPORTS, 'flag: "readHeaders"'],
    eval: [TRANSPORTS, 'flag: "eval"'], "keep-downloads": [TRANSPORTS, 'flag: "keepDownloads"'],
  },
  admin: {
    webrtc: [ADMIN, "over WebRTC"], local: [ADMIN, 'label="HTTP address"'], listen: [ADMIN, 'label="HTTP address"'], port: [ADMIN, 'label="Port"'],
    "public-url": [ADMIN, 'label="Public address"'], name: [ADMIN, 'label="Name"'], expires: [ADMIN, 'label="Access lasts"'], ttl: [ADMIN, 'label="Link can be opened for"'],
  },
  // --json is for scripts.
  computer: {
    name: [COMPUTERS, 'label="Name"'], profile: [COMPUTERS, 'label="Profiles"'], speed: [COMPUTERS, 'label="Speed"'], drain: [COMPUTERS, "Takes new sessions"], tailscale: [COMPUTERS, "Also over Tailscale"],
    "run-code": [COMPUTERS, "It may also use run-code"], yes: [COMPUTERS, "Remove it anyway"], close: [COMPUTERS, "Close them and remove it"], json: [COMPUTERS, ""],
  },
};

test("every sharing option of the command line has a field in the settings", () => {
  const source = read("rechrome.ts");
  const starts: Record<string, string> = { share: '.command("share [', connect: '.command("connect [', "listener add": '.command("add <name>"', "listener set": '.command("set <name>"', admin: '.command("admin [', computer: '.command(["computer [' };
  for (const [command, start] of Object.entries(starts)) {
    const from = source.indexOf(start);
    expect(from).toBeGreaterThan(0);
    const text = source.slice(from, source.indexOf(".command(", from + 1));
    const options = [...text.matchAll(/\.option\("([\w-]+)"/g)].map(m => m[1]!).sort();
    expect({ command, options }).toEqual({ command, options: Object.keys(PLACES[command]!).sort() });
    for (const [file, words] of Object.values(PLACES[command]!)) expect(read(file)).toContain(words);
  }
});

// ---- what the forms send -------------------------------------------------------------------------

const form = (over: Partial<ShareForm>): ShareForm => ({ profiles: ["a@example.com"], via: ["lan"], signal: "", label: "", expires: "30d", inviteTtl: "", devices: "", approve: true, reusable: false, ...over });

test("a number of devices is sent only when one was typed", () => {
  expect(shareBody(form({ reusable: true })).devices).toBeUndefined();
  expect(shareBody(form({ devices: "5" })).devices).toBe(5);
});

test("a signal server from the share form is one more transport", () => {
  expect(shareBody(form({ signal: " https://signal.example.com " })).via).toEqual(["lan", "webrtc=https://signal.example.com"]);
  expect(shareBody(form({})).via).toEqual(["lan"]);
});

test("the upload form sends only what was changed", () => {
  const limits = { contentTypes: ["image/*", "application/pdf"], maxBytes: 25 * 1024 ** 2, hostDirs: ["/srv/a"] };
  const same = limitsForm(limits);
  expect(same).toEqual({ types: "image/*, application/pdf", max: "25m", dirs: ["/srv/a"] });
  expect(limitsBody(limits, same)).toBeNull();
  expect(limitsBody(limits, { ...same, dirs: ["/srv/a", ""] })).toBeNull(); // an empty line is nothing yet
  expect(limitsBody(limits, { ...same, dirs: [] })).toEqual({ hostDirs: [] });
  expect(limitsBody(limits, { types: "", max: "", dirs: ["/srv/a"] })).toEqual({ contentTypes: null, maxBytes: null });
  for (const n of [1, 1000, 1024, 1536, 25 * 1024 ** 2, 2 * 1024 ** 3]) expect(parseByteSize(byteSize(n))).toBe(n);
});

test("Other… with nothing typed is no time yet, and never the default", () => {
  expect(typedTime(" ")).toBeNull();
  expect(typedTime("36h")).toBe("36h");
  expect(shareReady(form({}))).toBe(true);
  expect(shareReady(form({ inviteTtl: null }))).toBe(false);
  expect(shareReady(form({ expires: null }))).toBe(false);
  expect(shareReady(form({ via: [] }))).toBe(false);
  expect(shareReady(form({ via: [], signal: "https://signal.example.com" }))).toBe(true);
  const link = { label: "", expires: "30d", ttl: "", webrtc: false, signal: "", listen: "", port: "", publicUrl: "" };
  expect(adminLinkReady(link)).toBe(true);
  expect(adminLinkReady({ ...link, ttl: null })).toBe(false);
  expect(adminLinkReady({ ...link, expires: null })).toBe(false);
  // Both forms ask before they send.
  expect(read(SHARES)).toContain("disabled={!shareReady(form)");
  expect(read(ADMIN)).toContain("disabled={!adminLinkReady(form)");
});

test("editing a listener or a share sends only what was changed", () => {
  const was = { profiles: ["a", "b"], publicUrl: "https://host.example/" };
  expect(accessBody(was, was)).toBeNull();
  expect(accessBody(was, { profiles: ["b", "a"], publicUrl: " https://host.example/ " })).toBeNull();
  expect(accessBody(was, { ...was, profiles: ["a"] })).toEqual({ profiles: ["a"] });
  expect(accessBody(was, { ...was, profiles: ["a", "c"] })).toEqual({ profiles: ["a", "c"] });
  expect(accessBody(was, { ...was, publicUrl: "" })).toEqual({ publicUrl: null });
});

test("folders that devices can take files from are named, and asked about before they open", () => {
  const flags = { uploads: true, eval: false, readSecrets: false, readCookies: false, readHeaders: false };
  const limits = (...hostDirs: string[]) => ({ contentTypes: null, maxBytes: null, hostDirs });
  const listeners = [{ name: "lan", flags, uploadLimits: limits("/srv/a", "/srv/b") }, { name: "off", flags: { ...flags, uploads: false }, uploadLimits: limits("/srv/c") }, { name: "other", flags, uploadLimits: limits("/srv/a") }, { name: "older", flags }];
  expect(openFolders(listeners, ["lan", "off", "other", "older", "webrtc-default"])).toEqual(["/srv/a", "/srv/b"]);
  expect(openFolders(listeners, ["off"])).toEqual([]);
  expect(opensFolders(limits("/srv/a"), { hostDirs: ["/srv/a", "/srv/b"] }, true)).toEqual(["/srv/b"]);
  expect(opensFolders(limits("/srv/a"), { hostDirs: ["/srv/b"] }, false)).toEqual([]); // uploads are off: nothing opens yet
  expect(opensFolders(limits("/srv/a"), { hostDirs: [] }, true)).toEqual([]);
});

test("the public signal server is named as one for trying out, wherever it can be used", () => {
  for (const view of [SHARES, TRANSPORTS, ADMIN]) expect(read(view)).toContain("{PUBLIC_SIGNAL_NOTE}");
});

test("an admin link's empty fields are left out", () => {
  const empty = { label: "", expires: "30d", ttl: "", webrtc: false, signal: "", listen: "", port: "", publicUrl: "" };
  expect(JSON.parse(JSON.stringify(adminLinkBody(empty)))).toEqual({ expires: "30d" });
  expect(adminLinkBody({ ...empty, webrtc: true }).webrtc).toBe(true);
  expect(adminLinkBody({ ...empty, webrtc: true, signal: "https://signal.example.com" }).webrtc).toBe("https://signal.example.com");
});

// ---- a listener's uploads ------------------------------------------------------------------------

test("a listener's upload limits outlast switching uploads off, but not being cleared", () => {
  const l: Listener = { name: "lan", host: "127.0.0.1", port: 1, key: "k".repeat(24), profiles: ["p"], uploads: { maxBytes: 5, hostDirs: ["/srv/a"] } };
  setUploads(l, false);
  expect(l.uploads).toBe(false); // what every daemon reads, older ones too
  setUploads(l, false);
  expect(() => validateListeners({ version: 1, listeners: [structuredClone(l)] })).not.toThrow();
  setUploads(l, true);
  expect(l.uploads).toEqual({ maxBytes: 5, hostDirs: ["/srv/a"] });
  expect(l).not.toHaveProperty("uploadsWhenOn");
  setUploads(l, false, {});
  expect(l).not.toHaveProperty("uploadsWhenOn");
  expect(uploadPolicy(l)).toEqual({});
});

// ---- the API -------------------------------------------------------------------------------------

// It reads and writes the files of its HOME, so it runs in a process with one of its own. No daemon, no socket on
// a network: the networks are made up.
const home = realpathSync(mkdtempSync(join(tmpdir(), "rech-options-")));
const shared = join(home, "shared");
const file = (name: string) => JSON.parse(readFileSync(join(home, ".rechrome", name), "utf8"));
const listener = (name: string): Listener => file("listeners.json").listeners.find((l: Listener) => l.name === name);
let child: ReturnType<typeof Bun.spawn>, base = "";
type Caller = "local" | "admin";
const call = async (caller: Caller, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}/api/${path}`, { method, headers: { "x-caller": caller }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() as any };
};
const saveListeners = (over: Partial<Listener> = {}) => writeFileSync(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [
  { name: "local", host: "127.0.0.1", port: 4001, key: "m".repeat(24), profiles: "*" },
  { name: "office", host: "127.0.0.1", port: 4002, key: "l".repeat(24), profiles: ["a@example.com"], ...over },
] }));

beforeAll(async () => {
  mkdirSync(join(home, ".rechrome"));
  mkdirSync(shared);
  symlinkSync("/", join(home, "disk"));
  saveListeners();
  const at = (name: string) => JSON.stringify(join(import.meta.dir, name));
  writeFileSync(join(home, "api.ts"), `
    import { handleManageApi } from ${at("manage-api.ts")};
    const networks = [{ kind: "local", address: "127.0.0.1", label: "Local" }, { kind: "lan", address: "192.0.2.5", label: "LAN" }, { kind: "tailscale", address: "100.64.0.5", label: "Tailscale" }];
    let port = 5000;
    const ctx = {
      hostname: "test", version: "1.0.0", managedProfilesDir: "/none", outputDir: "/none",
      reloadAdmin: async () => {}, reloadShares: async () => {}, freeAdminPort: () => 6000, freeListenerPort: () => ++port,
      readRegistry: async () => ({ "a@example.com": { profileDir: "Default", extensionId: "x", token: "t" } }), writeRegistry: async () => {}, readChromeProfiles: async () => ({}),
      listenChoices: async () => networks,
      chooseListenAddress: (all, s) => all.find(c => c.address === s || c.kind === s).address,
      addRtcListener: (config, o) => { const l = { name: "signal", kind: "webrtc", ...o }; (config.rtcListeners ??= []).push(l); return l; },
      sessions: () => [], closeSession: () => false, run: async () => ({}), chromeAccessProblem: () => undefined,
      listenerLink: (l, direct) => (direct ? "http://" + l.host + ":" + l.port + "/" : l.publicUrl) + "#key=" + l.key,
      connect: async (link, folder) => link.includes("bad") ? { ok: false, text: "No good: " + link } : { ok: true, text: "Connected in " + (folder ?? "all") + " with " + link },
    };
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
      const kind = req.headers.get("x-caller");
      return handleManageApi(req, new URL(req.url).pathname, { ...ctx, caller: kind === "admin" ? { kind, grant: "g" } : { kind } });
    } });
    console.log("http://127.0.0.1:" + server.port);
  `);
  child = Bun.spawn([process.execPath, join(home, "api.ts")], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const { value } = await (child.stdout as ReadableStream<Uint8Array>).getReader().read();
  base = new TextDecoder().decode(value).trim();
});
afterAll(async () => { child.kill(); await child.exited; rmSync(home, { recursive: true, force: true }); });

test("switching uploads off and on keeps their limits", async () => {
  saveListeners({ uploads: { maxBytes: 2097152, contentTypes: ["image/*"] } });
  for (const caller of ["local", "admin"] as const) {
    expect((await call(caller, "PATCH", "listeners/office", { uploads: false })).body.listener).toMatchObject({ flags: { uploads: false }, uploadLimits: { maxBytes: 2097152 } });
    expect(listener("office").uploads).toBe(false);
    expect((await call(caller, "PATCH", "listeners/office", { uploads: true })).status).toBe(200);
    expect(listener("office").uploads).toEqual({ maxBytes: 2097152, contentTypes: ["image/*"] });
  }
});

test("upload limits are read as the command line reads them, and what isn't named stays", async () => {
  saveListeners();
  const patch = (uploadLimits: unknown) => call("local", "PATCH", "listeners/office", { uploadLimits });
  expect((await patch({ contentTypes: ["Image/*", "application/pdf"], maxBytes: "25m" })).body.listener.uploadLimits).toEqual({ contentTypes: ["image/*", "application/pdf"], maxBytes: 25 * 1024 ** 2, hostDirs: [] });
  await patch({ hostDirs: [shared] });
  expect(listener("office").uploads).toEqual({ contentTypes: ["image/*", "application/pdf"], maxBytes: 25 * 1024 ** 2, hostDirs: [shared] });
  await patch({ contentTypes: null, maxBytes: null });
  expect(listener("office").uploads).toEqual({ hostDirs: [shared] });
  for (const [wrong, says] of [[{ contentTypes: ["pictures"] }, /^File types are/], [{ maxBytes: "big" }, /^The largest file is/], [{ hostDirs: ["docs"] }, /full path/], [{ hostDirs: [join(home, "gone")] }, /no folder/], [{ hostDirs: ["/"] }, /^Not the whole disk: name a folder in it$/], [{ hostDirs: [join(home, "disk")] }, /^Not the whole disk/]] as const) {
    const r = await patch(wrong);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(says);
  }
  expect(listener("office").uploads).toEqual({ hostDirs: [shared] });
});

test("an admin key opens no folder of the machine, and lets no more out of an open one", async () => {
  saveListeners({ uploads: { maxBytes: 5 } });
  const patch = async (body: unknown) => (await call("admin", "PATCH", "listeners/office", body)).status;
  expect(await patch({ uploadLimits: { maxBytes: "10" } })).toBe(200); // without a folder the limits are its own to set
  expect(await patch({ uploadLimits: { hostDirs: [shared] } })).toBe(403);
  saveListeners({ uploads: { maxBytes: 5, hostDirs: [shared, "/srv/b"] } });
  expect(await patch({ uploadLimits: { contentTypes: ["*/*"] } })).toBe(403);
  expect(await patch({ uploadLimits: { maxBytes: null } })).toBe(403);
  expect(listener("office").uploads).toEqual({ maxBytes: 5, hostDirs: [shared, "/srv/b"] });
  expect(await patch({ uploadLimits: { hostDirs: ["/srv/b"] } })).toBe(200);
  // Switched off, the folder waits for somebody at the machine, or for being taken away.
  expect(await patch({ uploads: false })).toBe(200);
  expect(await patch({ uploads: true })).toBe(403);
  expect(listener("office").uploads).toBe(false);
  expect(await patch({ uploads: true, uploadLimits: { hostDirs: [] } })).toBe(200);
  expect(listener("office").uploads).toEqual({ maxBytes: 5 });
});

test("an admin key's share reaches a folder that is open already, and the refusals don't say otherwise", async () => {
  saveListeners({ uploads: { hostDirs: [shared] } });
  const made = await call("admin", "POST", "shares", shareBody(form({ label: "reaches", via: ["office"], approve: false })));
  expect(made.status).toBe(200);
  expect(made.body.share.via).toEqual(["office"]);
  const refused = async (uploadLimits: unknown) => (await call("admin", "PATCH", "listeners/office", { uploadLimits })).body.error;
  expect(await refused({ hostDirs: [shared, "/srv/b"] })).toEndWith("so a lost admin key can't open more of them.");
  expect(await refused({ maxBytes: null })).toContain("can't widen what leaves them");
});

test("the local listener takes the one switch that the command line has for it, from the machine itself", async () => {
  saveListeners();
  const patch = (caller: Caller, body: unknown) => call(caller, "PATCH", "listeners/local", body);
  expect((await patch("local", { keepDownloads: true })).body.listener).toMatchObject({ name: "local", management: true, flags: { keepDownloads: true } });
  expect(listener("local").keepDownloads).toBe(true);
  expect((await patch("admin", { keepDownloads: false })).status).toBe(403);
  for (const body of [{}, { keepDownloads: false, eval: true }, { uploads: false }, { profiles: ["a@example.com"] }, { keepDownloads: "no" }]) expect((await patch("local", body)).status).toBe(400);
  expect(listener("local")).toMatchObject({ keepDownloads: true, profiles: "*" });
  expect((await patch("local", { keepDownloads: false })).status).toBe(200);
  expect(listener("local")).not.toHaveProperty("keepDownloads");
});

test("the command line changes the limits of uploads that are off, and says which folders wait", async () => {
  saveListeners({ uploads: { hostDirs: [shared] } });
  const cli = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "listener", ...args], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, text: out + err };
  };
  expect((await cli("ls")).text).toContain(`host-uploads (${shared})`);
  expect((await cli("set", "office", "--no-uploads")).text).toContain(`--uploads allows host-path uploads from ${shared} again`);
  expect((await cli("ls")).text).toContain(`no-uploads (--uploads opens ${shared})`);
  expect((await cli("set", "office", "--upload-max-bytes", "2m", "--upload-types", "image/*")).text).toContain("uploads are off; when they are on, they take image/*, up to 2097152 bytes each");
  expect(listener("office")).toMatchObject({ uploads: false, uploadsWhenOn: { hostDirs: [shared], maxBytes: 2097152, contentTypes: ["image/*"] } });
  const gone = await cli("set", "office", "--no-host-uploads");
  expect(gone).toMatchObject({ code: 0, text: expect.stringContaining("host-path uploads off") });
  expect(listener("office")).toMatchObject({ uploads: false, uploadsWhenOn: { maxBytes: 2097152, contentTypes: ["image/*"] } });
  expect((await cli("set", "office", "--uploads")).text).not.toContain(shared);
  expect(listener("office").uploads).toEqual({ maxBytes: 2097152, contentTypes: ["image/*"] });
}, 30_000);

test("downloads are kept on the machine when that is switched on", async () => {
  saveListeners();
  expect((await call("local", "PATCH", "listeners/office", { keepDownloads: true })).body.listener.flags.keepDownloads).toBe(true);
  expect(listener("office").keepDownloads).toBe(true);
  await call("local", "PATCH", "listeners/office", { keepDownloads: false });
  expect(listener("office")).not.toHaveProperty("keepDownloads");
});

test("a listener's own links are for the machine itself, since they hold its key", async () => {
  saveListeners({ publicUrl: "https://host.example/rechrome/" });
  const key = "l".repeat(24);
  expect((await call("local", "GET", "listeners/office/links")).body.links).toEqual([
    { via: "public URL", link: `https://host.example/rechrome/#key=${key}` }, { via: "address", link: `http://127.0.0.1:4002/#key=${key}` },
  ]);
  const refused = await call("admin", "GET", "listeners/office/links");
  expect(refused.status).toBe(403);
  expect(JSON.stringify(refused.body)).not.toContain(key);
  expect((await call("local", "GET", "listeners/local/links")).status).toBe(400); // the management key, never
});

test("a reusable invite from the form is for 100 devices, another for one", async () => {
  saveListeners();
  const make = async (over: Partial<ShareForm>) => (await call("local", "POST", "shares", shareBody(form({ via: ["office"], ...over })))).body.share;
  expect((await make({ label: "many", reusable: true })).maxDevices).toBe(100);
  expect((await make({ label: "one" })).maxDevices).toBe(1);
  expect((await make({ label: "few", reusable: true, devices: "3" })).maxDevices).toBe(3);
  const share = await make({ label: "short", inviteTtl: "90m", expires: "36h" });
  expect(share.invite.expiresAt - share.createdAt).toBe(90 * 60_000);
  expect(Math.round((share.expiresAt - share.createdAt) / 60_000)).toBe(36 * 60);
});

test("a share makes the listener it needs, once, and only when the share is made", async () => {
  saveListeners();
  const make = (label: string, via: string[], over = {}) => call("admin", "POST", "shares", { ...shareBody(form({ label, via })), ...over });
  const count = () => file("listeners.json").listeners.length;
  expect((await make("Not a name", ["192.0.2.5"])).status).toBe(400);
  expect((await make("nettime", ["192.0.2.5"], { inviteTtl: "soon" })).status).toBe(400);
  expect((await make("nettime", ["198.51.100.1"])).body.error).toContain("Unknown transport");
  expect(count()).toBe(2);
  const first = await make("net", ["192.0.2.5", "webrtc=https://signal.example.com"]);
  expect(first.body.share.via).toEqual(["share-net", "signal"]);
  expect(first.body.links[0].link).toMatch(/^http:\/\/192\.0\.2\.5:\d+\/share\/#rech1_invite_/);
  expect(listener("share-net")).toMatchObject({ host: "192.0.2.5", profiles: ["a@example.com"] });
  expect((await make("net", ["100.64.0.5"])).status).toBe(409); // the name is taken: no listener either
  expect((await make("net2", ["lan", "webrtc=https://signal.example.com/"])).body.share.via).toEqual(["share-net", "signal"]);
  expect(count()).toBe(3);
  expect(file("listeners.json").rtcListeners).toHaveLength(1);
  expect((await make("mine", ["local"])).status).toBe(400); // never the management listener
});

test("a share is renewed for any time", async () => {
  saveListeners();
  const { body } = await call("local", "POST", "shares", shareBody(form({ label: "renewed", via: ["office"] })));
  const again = await call("local", "POST", `shares/${body.share.id}/renew`, { expires: "36h" });
  expect(Math.round((again.body.share.expiresAt - Date.now()) / 3_600_000)).toBe(36);
});

test("an admin link has its own socket options, on the machine itself only", async () => {
  saveListeners();
  const link = { label: "phone", expires: "2w", ttl: "90m", webrtc: false, signal: "", listen: "100.64.0.5", port: "6100", publicUrl: "" };
  expect((await call("admin", "POST", "admin/grants", adminLinkBody(link))).status).toBe(403);
  const { body } = await call("local", "POST", "admin/grants", adminLinkBody(link));
  expect(body.grant.inviteExpiresAt - body.grant.createdAt).toBe(90 * 60_000);
  expect(file("admin.json").transports).toEqual([expect.objectContaining({ kind: "http", host: "100.64.0.5", port: 6100 })]);
  await call("local", "POST", "admin/grants", adminLinkBody({ ...link, label: "proxied", listen: "local", port: "", publicUrl: "https://host.example/admin" }));
  expect(file("admin.json").transports[1]).toMatchObject({ host: "127.0.0.1", port: 6000, publicUrl: "https://host.example/admin/" });
  // Never on a listener's port, nor unencrypted over the LAN.
  expect((await call("local", "POST", "admin/grants", adminLinkBody({ ...link, label: "x", port: "4002" }))).status).toBe(409);
  expect((await call("local", "POST", "admin/grants", adminLinkBody({ ...link, label: "x", listen: "192.0.2.5" }))).body.error).toContain("unencrypted");
});

test("another machine's link is saved from the machine itself only, and never shown", async () => {
  const link = "https://host.example/#key=abcdefgh";
  expect((await call("local", "POST", "connect", { link, folder: shared })).body.text).toBe(`Connected in ${shared} with (the link)`);
  expect((await call("local", "POST", "connect", { link })).body.text).toStartWith("Connected in all");
  expect((await call("local", "POST", "connect", { link: "bad" })).status).toBe(400);
  expect((await call("local", "POST", "connect", { link, folder: "docs" })).status).toBe(400);
  expect((await call("admin", "POST", "connect", { link })).status).toBe(403);
});

test("the page is told what this caller may do", async () => {
  expect((await call("local", "GET", "state")).body.can).toEqual({ newNetworks: true, hostFolders: true, listenerLinks: true, connect: true, adminSocket: true, localDownloads: true, computers: true });
  expect((await call("admin", "GET", "state")).body.can).toEqual({ newNetworks: true, hostFolders: false, listenerLinks: false, connect: false, adminSocket: false, localDownloads: false, computers: false });
});
