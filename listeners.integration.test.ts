import { expect, test } from "bun:test";
import { mkdtemp, mkdir, copyFile, writeFile, rm, symlink, unlink, stat } from "fs/promises";
import { tmpdir } from "os";
import { join, sep } from "path";
import { profileOutputPrefix, serviceUrl } from "./listeners.ts";

test("multiple sockets enforce profile/file policies and reload without browser restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "rech-listeners-"));
  const reserve = () => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("reserved") });
  const a = reserve(), b = reserve();
  const portA = a.port!, portB = b.port!;
  a.stop(true); b.stop(true);
  await mkdir(join(root, ".rechrome"));
  await mkdir(join(root, "secret-rules"));
  for (const name of ["rechrome.ts", "serve.ts", "manage-api.ts", "admin.ts", "admin-client.ts", "audit.ts", "audio-bridge.ts", "audio-bridge-browser.ts", "audio-bridge-server.ts", "audio-bridge-client.ts", "audio-bridge-files.ts", "audio-stream.ts", "audio-stream-server.ts", "audio-stream-client.ts", "listeners.ts", "extension-token.ts", "daemon-manager.ts", "fill-secret.ts", "network.ts", "client-daemon.ts", "session-tabs.ts", "computer-share.ts", "computers.ts", "computer-load.ts", "extension-link.ts", "extension-update.ts", "onboard.ts", "token-handover.ts", "desktop-apps.ts", "desktop-apps.json", "record.ts", "scoped-upload.ts", "editor-input.ts", "shares.ts", "secret.ts", "token.ts", "rtc-channel.ts", "peer-version.ts", "e2e.ts", "webrtc.ts", "signal-relay.ts", "redact.ts", "updates.mjs", "secret-rules/gitleaks.toml"])
    await copyFile(join(import.meta.dir, name), join(root, name));
  // The copied sources import packages (e.g. yargs); resolve them from the repo's node_modules.
  await symlink(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "fake-cli.ts"), `
    import { mkdirSync, writeFileSync, readFileSync } from 'fs';
    if (process.argv.includes('screenshot')) {
      mkdirSync('.playwright-cli', {recursive:true});
      writeFileSync('.playwright-cli/probe.png', 'fixture');
      console.log('.playwright-cli/probe.png');
    } else if (process.argv.includes('upload')) {
      const path = process.argv[process.argv.indexOf('upload') + 1];
      writeFileSync(${JSON.stringify(join(root, 'last-upload-path'))}, path);
      console.log('uploaded:' + readFileSync(path).toString('hex'));
    } else {
      console.log('Profile: ' + process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY);
      console.log('- 0: (current) [Slack](https://api.slack.com/apps/test)');
    }
  `);
  await writeFile(join(root, ".rechrome", "profiles.json"), JSON.stringify({
    qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "test-token" },
    personal: { profileDir: "Personal", extensionId: "a".repeat(32), token: "other-token" },
  }));
  const qa = { name: "qa", host: "127.0.0.1", port: portA, key: "a".repeat(24), profiles: ["qa"], uploads: { maxBytes: 1024 }, prefix: "/rechrome/" };
  const personal = { name: "personal", host: "127.0.0.1", port: portB, key: "b".repeat(24), profiles: ["personal"], prefix: "/", uploads: false };
  const configPath = join(root, ".rechrome", "listeners.json");
  const save = (listeners: any[]) => writeFile(configPath, JSON.stringify({ version: 1, listeners }));
  await save([qa, personal]);
  const child = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "serve"], {
    cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, RECHROME_URL: `http://${qa.key}@127.0.0.1:${portA}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(root, "fake-cli.ts")}` },
    stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const get = (l: typeof qa, path = "/ping") => fetch(serviceUrl(`http://127.0.0.1:${l.port}${l.prefix}`, path), { headers: { Authorization: `Bearer ${l.key}` } });
  const run = (l: typeof qa, profile: string, args: string[], env = {}, upload?: unknown) => fetch(serviceUrl(`http://127.0.0.1:${l.port}${l.prefix}`, "run"), {
    method: "POST", headers: { Authorization: `Bearer ${l.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ identity: { key: "/test-worktree", profile }, args, env, ...(upload ? { upload } : {}) }),
  });
  const waitFor = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 70; i++) { if (await check().catch(() => false)) return; await Bun.sleep(100); }
    throw new Error("Listener did not reach expected state");
  };
  try {
    await waitFor(async () => (await get(qa)).ok && (await get(personal)).ok);
    // A prefixed listener also answers unprefixed paths (a proxy that strips the mount), still behind the key.
    const direct = (path: string, key = qa.key) => fetch(`http://127.0.0.1:${portA}${path}`, { headers: { Authorization: `Bearer ${key}` } });
    expect((await direct("/ping")).ok).toBe(true);
    expect((await direct("/ping", personal.key)).status).toBe(401);
    // A browser opening a shared URL gets the connect page; the CLI's own root probe gets the plain banner.
    const page = await fetch(`http://127.0.0.1:${portA}/rechrome/`, { headers: { Accept: "text/html,application/xhtml+xml" } });
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("rechrome connect");
    expect(await (await fetch(`http://127.0.0.1:${portA}/rechrome/`)).text()).toBe("rech server\n");
    // A look-alike prefix is not stripped, so it misses /ping: a 404, never a 200 that looks like a live daemon.
    const other = await direct("/rechrome-other/ping");
    expect(other.status).toBe(404);
    expect(await other.text()).toBe("rech server: nothing at this path\n");
    expect((await get({ ...qa, key: personal.key })).status).toBe(401);
    expect((await run(qa, "personal", ["tab-list"])).status).toBe(403);
    expect((await run(qa, "qa", ["run-code", "async page => {}"])).status).toBe(403);
    expect((await run(qa, "qa", ["audio", "install", "https://example.test/live"])).status).toBe(403);
    const result = await (await run(qa, "qa", ["tab-list"], { PLAYWRIGHT_MCP_USER_DATA_DIR: "/personal", PLAYWRIGHT_MCP_EXTENSION_TOKEN: "attacker" })).json();
    expect(result.stdout).toContain("Profile: QA");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
    const upload = { name: "icon.svg", contentType: "image/svg+xml", data: Buffer.from(svg).toString("base64") };
    expect((await run(personal, "personal", ["upload"], {}, upload)).status).toBe(403);
    expect((await run(qa, "qa", ["upload", "/etc/passwd"], {}, upload)).status).toBe(403);
    expect((await run(qa, "qa", ["eval", "() => 1"])).status).toBe(403);
    // Exercise the real configuration CLI and daemon reload, with a fake browser CLI.
    const configureEval = async (flag: string) => {
      const cli = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "listener", "set", "qa", flag], {
        cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, stdout: "pipe", stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
      expect(code, err).toBe(0);
      return out;
    };
    expect(await configureEval("--eval")).toContain("page eval on");
    await waitFor(async () => (await run(qa, "qa", ["eval", "() => 1"])).ok);
    expect((await (await run(qa, "qa", ["eval", "() => 1"])).json()).stdout).toContain("Profile: QA");
    for (const args of [["run-code", "async page => {}"], ["audio", "status"], ["audio", "feed"], ["kill-all"], ["cdp", "Browser.close"],
      ["open", "--profile", "/other"], ["open", "file:///review-only"], ["eval", "() => 1", "--filename=/tmp/review-only"]])
      expect((await run(qa, "qa", args)).status).toBe(403);
    expect((await run(qa, "personal", ["eval", "() => 1"])).status).toBe(403);
    const list = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "listener", "ls"], {
      cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, stdout: "pipe", stderr: "pipe",
    });
    const listing = await new Response(list.stdout).text();
    expect(await list.exited).toBe(0);
    expect(listing).toContain("GRANTS");
    expect(listing).toContain("page-eval");
    expect(await configureEval("--no-eval")).toContain("page eval off");
    await waitFor(async () => (await run(qa, "qa", ["eval", "() => 1"])).status === 403);
    const uploaded = await (await run(qa, "qa", ["upload"], {}, upload)).json();
    expect(uploaded.status).toBe(0);
    expect(uploaded.stdout).toContain('uploaded:' + Buffer.from(svg).toString('hex'));
    const staged = await Bun.file(join(root, 'last-upload-path')).text();
    // Native chooser Files are lazy. They stay readable in a private session directory outside /files.
    expect(staged.startsWith(join(root, ".rechrome", "browser-inputs") + sep)).toBe(true);
    expect(await Bun.file(staged).text()).toBe(svg);
    expect(uploaded.stdout).not.toContain(staged);
    expect(uploaded.files).toEqual([]);
    const invalid = await (await run(qa, "qa", ["upload"], {}, { ...upload, contentType: "image/png" })).json();
    expect(invalid.status).toBe(1);
    // Real caller: stdin bytes are sent across HTTP, never interpreted as a host path.
    for (const uploadArgs of [
      ["upload", "--name", "icon.svg"],
      ["-s=shricon", "upload", "--name", "icon.svg"],
      ["upload", "-s=shricon", "--name", "icon.svg"],
    ]) {
      const uploader = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "--profile", "qa", ...uploadArgs], {
        cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, RECHROME_URL: `http://${qa.key}@127.0.0.1:${portA}/rechrome/?profile=qa` },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      uploader.stdin.write(svg); uploader.stdin.end();
      const [uploadCode, uploadOut, uploadErr] = await Promise.all([uploader.exited, new Response(uploader.stdout).text(), new Response(uploader.stderr).text()]);
      expect(uploadCode).toBe(0);
      expect(uploadOut).toContain('uploaded:' + Buffer.from(svg).toString('hex'));
    }
    const shot = await (await run(qa, "qa", ["screenshot"])).json();
    expect(shot.files).toHaveLength(1);
    expect(await (await get(qa, `/files/${shot.files[0]}`)).text()).toBe("fixture");
    expect((await get(personal, `/files/${shot.files[0]}`)).status).toBe(403);
    // Model a path-mount proxy that strips the mount and restores the target path.
    const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (!pathname.startsWith("/rechrome/")) return new Response("Not found", { status: 404 });
      return fetch(serviceUrl(`http://127.0.0.1:${portA}/rechrome/`, pathname.slice("/rechrome/".length)), {
        method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : req.body,
      });
    } });
    try {
      const publicListener = { ...qa, port: proxy.port! };
      expect((await get(publicListener)).ok).toBe(true);
      const publicShot = await (await run(publicListener, "qa", ["screenshot"])).json();
      expect(await (await get(publicListener, `/files/${publicShot.files[0]}`)).text()).toBe("fixture");
      // Exercise the real client, including the download path, against the proxy.
      const client = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "--profile", "qa", "screenshot"], {
        cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, RECHROME_URL: `http://127.0.0.1:${proxy.port}/rechrome/#?key=${qa.key}&profile=qa` },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      expect(await client.exited).toBe(0);
      // Not a git repo, so the project folder is cwd: <root>/.rechrome/output, git-ignored as a whole.
      expect(await Bun.file(join(root, ".rechrome", "output", "probe.png")).text()).toBe("fixture");
      expect(await Bun.file(join(root, ".rechrome", ".gitignore")).text()).toBe("*\n");
      // `rech connect` checks a shared URL through the proxy, then saves it for the project it runs in.
      const project = join(root, "client-project");
      await mkdir(project);
      const connect = async (url: string) => {
        const proc = Bun.spawn([process.execPath, join(root, "rechrome.ts"), "connect", url], {
          cwd: project, env: { ...process.env, HOME: root, RECHROME_URL: "" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        return { code, output: stdout + stderr };
      };
      const shared = `http://127.0.0.1:${proxy.port}/rechrome/?profile=qa#key=${qa.key}`;
      const saved = join(project, ".rechrome", ".env.local");
      const badKey = await connect(shared.replace(qa.key, "z".repeat(24)));
      expect(badKey.code).toBe(1);
      expect(badKey.output).toContain("rejected this key");
      const wrongProfile = await connect(shared.replace("profile=qa", "profile=personal"));
      expect(wrongProfile.code).toBe(1);
      expect(wrongProfile.output).toContain("does not allow profile");
      expect(await Bun.file(saved).exists()).toBe(false);
      const ok = await connect(shared);
      expect(ok.code).toBe(0);
      expect(await Bun.file(saved).text()).toBe(`RECHROME_URL="${shared}"\n`);   // quoted: Bun would cut an unquoted value at #
      // POSIX permission bits are not reported on Windows (always 0o666).
      if (process.platform !== "win32") expect((await stat(saved)).mode & 0o777).toBe(0o600);
      expect(await Bun.file(join(project, ".rechrome", ".gitignore")).text()).toBe("*\n");
    } finally { proxy.stop(true); }
    await writeFile(join(root, ".rechrome", "output", "secret.png"), "private");
    const link = profileOutputPrefix("qa") + "link.png";
    await symlink(join(root, ".rechrome", "output", "secret.png"), join(root, ".rechrome", "output", link));
    expect((await get(qa, `/files/${link}`)).status).toBe(403);
    const rotated = { ...qa, key: "c".repeat(24), profiles: ["personal"] };
    await save([rotated, personal]);
    await waitFor(async () => (await get(rotated)).ok);
    expect((await get(qa)).status).toBe(401);
    expect((await run(rotated, "qa", ["tab-list"])).status).toBe(403);
    expect((await run(rotated, "personal", ["tab-list"])).status).toBe(200);
    // A failed extra bind must not remove the currently working listeners.
    const occupied = reserve();
    try {
      await save([rotated, personal, { ...qa, name: "blocked", port: occupied.port, key: "d".repeat(24) }]);
      await Bun.sleep(1300);
      expect((await get(rotated)).ok).toBe(true);
      expect((await get(personal)).ok).toBe(true);
    } finally { occupied.stop(true); }
    await save([rotated]);
    await waitFor(async () => {
      const response = await get(personal).catch(() => null);
      return !response || response.status === 403;
    });
    expect((await get(rotated)).ok).toBe(true);
    await unlink(configPath);
    await Bun.sleep(1200);
    expect((await get(rotated)).ok).toBe(true);
    expect((await get(qa)).status).toBe(401); // No fallback to the legacy broad key.
    expect(child.exitCode).toBeNull();
  } finally {
    child.kill(); await child.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
