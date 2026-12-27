import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXTENSION_ID, syncExtensionDist } from "./rechrome.ts";

const root = mkdtempSync(join(tmpdir(), "rech-dist-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const shipped = JSON.parse(readFileSync(join(import.meta.dir, "extension", "manifest.json"), "utf8")) as { name: string; version: string };
const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

let home: string, installed: string;
beforeEach(() => {
  home = mkdtempSync(join(root, "home-"));
  installed = join(home, ".rechrome", "extension");
});

test("extension files that changed or went missing are replaced, whatever the manifest says", () => {
  const src = join(home, "package"), worker = join(installed, "lib", "background.mjs");
  write(join(src, "manifest.json"), "{}");
  write(join(src, "lib", "background.mjs"), "old");
  expect(syncExtensionDist(src, installed)).toBe(true);
  expect(syncExtensionDist(src, installed)).toBe(false);
  write(join(installed, "chrome-made-this"), "keep");

  write(join(src, "lib", "background.mjs"), "new");
  if (process.platform !== "win32") chmodSync(worker, 0o444); // as copied from a read-only package
  expect(syncExtensionDist(src, installed)).toBe(true);
  expect(readFileSync(worker, "utf8")).toBe("new");

  unlinkSync(worker);
  expect(syncExtensionDist(src, installed)).toBe(true);
  expect(readFileSync(worker, "utf8")).toBe("new");

  const before = statSync(worker, { bigint: true }).ctimeNs;
  expect(syncExtensionDist(src, installed)).toBe(false);
  expect(statSync(worker, { bigint: true }).ctimeNs).toBe(before);
  expect(readFileSync(join(installed, "chrome-made-this"), "utf8")).toBe("keep");
});

test.skipIf(process.platform === "win32")("extension files behind symlinks are copied as files", () => {
  const store = join(home, "store"), src = join(home, "package");
  write(join(store, "lib", "background.mjs"), "worker");
  mkdirSync(src);
  symlinkSync(join(store, "lib"), join(src, "lib"));
  symlinkSync(join(store, "lib", "background.mjs"), join(src, "page.js"));
  expect(syncExtensionDist(src, installed)).toBe(true);
  rmSync(store, { recursive: true });
  expect(readFileSync(join(installed, "lib", "background.mjs"), "utf8")).toBe("worker");
  expect(readFileSync(join(installed, "page.js"), "utf8")).toBe("worker");
});

/** Chrome's own records: which worker it runs in each profile, from which folder, and when it loaded that. */
function chromeProfiles(profiles: Record<string, { worker: string; loadedAt: number; path?: string; state?: number }>) {
  const chrome = join(home, ".config", "google-chrome");
  write(join(chrome, "Local State"), JSON.stringify({ profile: { info_cache: Object.fromEntries(Object.keys(profiles).map(dir => [dir, { user_name: `${dir}@example.com`, name: dir }])) } }));
  for (const [dir, { worker, loadedAt, path = installed, state }] of Object.entries(profiles))
    write(join(chrome, dir, "Secure Preferences"), JSON.stringify({ extensions: { settings: { [EXTENSION_ID]: {
      path, state, location: 4, last_update_time: String((loadedAt + 11_644_473_600_000) * 1000), service_worker_registration_info: { version: worker },
    } } } }));
}

async function rech(args: string[], opts: { stdin?: string; env?: Record<string, string>; onOutput?: (stdout: string) => void } = {}) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), ...args], {
    cwd: home,
    env: {
      ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PLAYWRIGHT_BROWSERS_PATH: join(home, "none"),
      RECHROME_URL: "", RECH_NO_CLIENT_DAEMON: "1", NO_UPDATE_NOTIFIER: "1", ...opts.env,
    },
    stdin: new Blob([opts.stdin ?? ""]), stdout: "pipe", stderr: "pipe",
  });
  let stdout = "";
  const read = async () => { for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) { stdout += chunk; opts.onOutput?.(stdout); } };
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text(), read()]);
  return { code, stdout, stderr };
}

// provision-profile refreshes the same folder as setup. Without a Chromium to be found it stops right after.
const refresh = async () => {
  const { stdout, stderr } = await rech(["provision-profile", "qa", "--experimental"]);
  expect(stderr).toContain("Chrome for Testing not found");
  return stdout;
};

test("the profiles that still run the old extension are named, until each is reloaded", async () => {
  const minuteAgo = Date.now() - 60_000, soon = Date.now() + 600_000;
  write(join(installed, "manifest.json"), JSON.stringify({ name: "Old", version: "0.0.1" }));
  chromeProfiles({
    Behind: { worker: "0.0.1", loadedAt: minuteAgo },
    Restarted: { worker: "0.0.1", loadedAt: soon }, // Chrome keeps the old worker over a restart
    Changed: { worker: shipped.version, loadedAt: minuteAgo }, // the same version, from before the files changed
    Reloaded: { worker: shipped.version, loadedAt: soon },
    Disabled: { worker: "0.0.1", loadedAt: minuteAgo, state: 0 },
    Checkout: { worker: "0.0.1", loadedAt: minuteAgo, path: join(home, "checkout") },
  });
  let out = await refresh();
  expect(out).toContain(`Extension files updated (0.0.1 → ${shipped.version})`);
  expect(out).toContain(`Reload "${shipped.name}" at chrome://extensions in Behind@example.com [Behind], Restarted@example.com [Restarted], Changed@example.com [Changed].`);
  expect(out).toContain(`Checkout@example.com [Checkout]: ${join(home, "checkout")}`);
  expect(out).not.toMatch(/Reloaded@|Disabled@|reloads itself/);

  // The files are up to date now, but Chrome isn't.
  out = await refresh();
  expect(out).not.toContain("Extension files updated");
  expect(out).toContain("Behind@example.com");

  chromeProfiles({ Behind: { worker: "0.2.6", loadedAt: minuteAgo } });
  expect(await refresh()).toMatch(/Behind@example\.com.* In a global install that updates itself, the extension \(from 0\.2\.6 on\) also reloads itself once its sessions are idle/);

  chromeProfiles({ Behind: { worker: shipped.version, loadedAt: Date.now() } });
  await Bun.sleep(20);
  write(join(installed, ".DS_Store"), "Finder was here");
  out = await refresh();
  expect(out).not.toContain("chrome://extensions");
}, 30_000);

test("a damaged manifest is replaced, and a first install asks for no reload", async () => {
  expect(await refresh()).not.toMatch(/Extension files updated|chrome:\/\/extensions/);
  expect(existsSync(join(installed, "lib", "background.mjs"))).toBe(true);
  write(join(installed, "manifest.json"), "{ damaged");
  expect(await refresh()).toContain(`Extension files updated (? → ${shipped.version})`);
}, 30_000);

/** Setup waits until its guide, which would be open in Chrome, has shown that all is done. */
function watchGuide(stdout: string) {
  const url = stdout.match(/Live setup guide: (\S+)/)?.[1];
  if (!url || watched.has(url)) return;
  watched.add(url);
  void (async () => { while ((await (await fetch(`${url}/status`)).json()).phase !== "ready") await Bun.sleep(20); })().catch(() => {});
}
const watched = new Set<string>();

// Elsewhere setup looks for Chrome in fixed places, so it would open its guide in the real one.
test.skipIf(process.platform !== "linux")("setup after an update says what to reload, and leaves shared listeners alone", async () => {
  const daemon = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async req => new URL(req.url).pathname === "/run"
    ? Response.json({ status: 0, stdout: "", stderr: "" })
    : Response.json({ multiListener: true }) });
  try {
    const local = { name: "local", host: "127.0.0.1", port: daemon.port, key: "local-key-for-the-test", profiles: "*" };
    const shared = { name: "team", host: "127.0.0.1", port: 1, key: "team-key-for-the-test", profiles: ["Default@example.com", "other@example.com"] };
    const listeners = join(home, ".rechrome", "listeners.json");
    write(listeners, JSON.stringify({ version: 1, listeners: [local, shared] }));
    write(join(installed, "manifest.json"), JSON.stringify({ name: "Old", version: "0.0.1" }));
    chromeProfiles({ Default: { worker: "0.0.1", loadedAt: Date.now() - 60_000 } });
    const setup = (...args: string[]) => rech(["setup", "--profile", "Default", "--token", "t".repeat(43), ...args], { stdin: "4\nn\n", env: { PATH: "" }, onOutput: watchGuide });

    const { code, stdout, stderr } = await setup();
    expect({ code, stderr }).toMatchObject({ code: 0 });
    expect(stdout).toContain(`Extension files updated (0.0.1 → ${shipped.version})`);
    expect(stdout).toContain("Live setup guide: http://127.0.0.1:");
    expect(stdout.trim().split("\n").at(-1)).toContain(`Reload "${shipped.name}" at chrome://extensions in Default@example.com [Default].`);
    expect(JSON.parse(readFileSync(listeners, "utf8")).listeners[1].profiles).toEqual(shared.profiles);

    chromeProfiles({ Default: { worker: shipped.version, loadedAt: Date.now() + 600_000 } });
    const again = await setup("--listen", "local");
    expect(again.code).toBe(0);
    expect(again.stdout).not.toMatch(/Reload|setup guide/); // all is there: nothing opens
    expect(JSON.parse(readFileSync(listeners, "utf8")).listeners[1].profiles).toEqual(["other@example.com"]); // as asked

    // Chrome would make a new profile.
    rmSync(join(home, ".config", "google-chrome", "Default"), { recursive: true });
    const gone = await setup();
    expect(gone.code).toBe(1);
    expect(gone.stderr).toContain("Chrome has no folder for this profile: Default");
    expect(gone.stdout).not.toContain("setup guide");
  } finally {
    daemon.stop(true);
  }
}, 60_000);
