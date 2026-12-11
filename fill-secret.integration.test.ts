// End to end: the real `rech` client, a real `serve`, the vendored playwright-cli and a real
// headless Chromium. A canary secret must reach the page and nowhere else: not the daemon log,
// the client's output, a snapshot taken right after, or anything left on disk.
import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "fs";
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { totpCode } from "./fill-secret.ts";

const CLI = join(import.meta.dir, "vendor/playwright-cli/playwright-cli.js");
const browsersDir = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache/ms-playwright");
const hasBrowser = existsSync(CLI) && existsSync(browsersDir) && readdirSync(browsersDir).some(d => d.startsWith("chromium"));

const CANARY = 'CANARY-7f3a"q-pw';
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
// A password the browser filled itself (autofill), never through fill-secret.
const AUTOFILL = "AUTOFILL-c4n4ry-9e1";
// A password whose "show password" toggle made it type=text; only its name marks it.
const REVEALED = "REVEALED-c4n4ry-5b2";

// Compare field contents by checksum: an eval naming the value would itself put it in the log.
const HASH_JS = "[...v].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)";
const hash = (v: string) => [...v].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);
const fieldHash = (sel: string) => ["eval", `() => { const v = document.querySelector('${sel}').value; return 'H' + ${HASH_JS}; }`];

async function grepTree(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if ((await readFile(path).catch(() => Buffer.alloc(0))).includes(needle)) hits.push(path);
  }
  return hits;
}

test.skipIf(!hasBrowser)("fill-secret fills the page and leaks the value nowhere", async () => {
  const root = await mkdtemp(join(tmpdir(), "rech-fill-secret-"));
  const home = join(root, "home"), work = join(root, "work"), udd = join(root, "udd");
  await Promise.all([mkdir(join(home, ".rechrome"), { recursive: true }), mkdir(work), mkdir(udd)]);
  // The login page embeds a cross-origin iframe ("localhost" is another host than "127.0.0.1").
  const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(new URL(req.url).pathname === "/frame"
    ? `<!doctype html><label>Evil <input id=evil></label>`
    : new URL(req.url).pathname === "/autofill"
    // Set by script, like autofill: not in the markup. A neutral label, so only the live scan
    // (not the label-based fallback) can catch it.
    ? `<!doctype html><title>autofill</title><label>Secret word <input id=apw type=password></label>` +
      `<label>Shown word <input id=shown name=user_password type=text></label>` +
      `<script>document.getElementById("apw").value = ${JSON.stringify(AUTOFILL)};` +
      `document.getElementById("shown").value = ${JSON.stringify(REVEALED)}</script>`
    : `<!doctype html><title>login</title><form onsubmit="event.preventDefault();document.title='submitted'">` +
      `<label>Password <input id=pw type=password></label><label>Code <input id=code></label><button>Log in</button></form>` +
      `<iframe src="http://localhost:${new URL(req.url).port}/frame"></iframe>`,
    { headers: { "content-type": "text/html" } }) });
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = reserve.port!;
  reserve.stop(true);
  const key = "k".repeat(24);
  const url = `http://${key}@127.0.0.1:${port}/?user_data_dir=${encodeURIComponent(udd)}`;
  const env = { ...process.env, HOME: home, USERPROFILE: home, RECHROME_URL: url, PLAYWRIGHT_CLI: `node ${CLI}`, RECH_IDENTITY: "cwd" };
  const serveLog = join(root, "serve.log");
  const serve = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "serve"], {
    cwd: home, env, stdin: "ignore", stdout: Bun.file(serveLog), stderr: Bun.file(join(root, "serve.err")),
  });
  const rech = async (args: string[], extraEnv: Record<string, string> = {}) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), ...args], {
      cwd: work, env: { ...env, ...extraEnv }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [status, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { status, out: stdout + stderr };
  };
  try {
    for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/`).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);
    const opened = await rech(["open", `http://127.0.0.1:${page.port}/`]);
    expect(opened.status).toBe(0);
    // Refs on this fixed page: e3 = Password, e5 = Code.

    // Guard, reject: wrong host, nothing typed.
    const refused = await rech(["fill-secret", "e3", "--from-env", "PW", "--allow-domain", "*.example.com"], { PW: CANARY });
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("fill-secret refused");
    expect((await rech(["eval", "() => document.querySelector('#pw').value.length"])).out).toContain("0");

    // Guard, reject: an allowed page, but the ref points into a cross-origin iframe.
    const tree = (await rech(["snapshot"])).out;
    const evilRef = tree.match(/textbox "Evil" \[ref=(f\d+e\d+)\]/)?.[1];
    expect(evilRef).toBeDefined();
    const framed = await rech(["fill-secret", evilRef!, "--from-env", "PW", "--allow-domain", "127.0.0.1"], { PW: CANARY });
    expect(framed.status).not.toBe(0);
    expect(framed.out).toContain('host "localhost" is not allowed');

    // Guard, accept: the value lands in the field.
    const filled = await rech(["fill-secret", "e3", "--from-env", "PW", "--allow-domain", "127.0.0.1"], { PW: CANARY });
    expect(filled.status).toBe(0);
    expect(filled.out).toContain("filled e3 on 127.0.0.1");
    expect((await rech(fieldHash("#pw"))).out).toContain(`H${hash(CANARY)}`);

    // read-secret: the value comes back raw on a piped stdout, and only there.
    const readRaw = async (args: string[]) => {
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), ...args], { cwd: work, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [status, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { status, stdout, stderr };
    };
    const readBad = await readRaw(["read-secret", "e3", "--allow-domain", "*.example.com"]);
    expect(readBad.status).not.toBe(0);
    expect(readBad.stdout).toBe("");
    expect(readBad.stderr).toContain("read-secret refused");
    const readOk = await readRaw(["read-secret", "e3", "--allow-domain", "127.0.0.1"]);
    expect(readOk.status).toBe(0);
    expect(readOk.stdout).toBe(CANARY);
    expect(readOk.stderr).not.toContain(CANARY);
    // Redirected to a file: refused, nothing written.
    const outFile = join(root, "secret.out");
    const toFile = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "read-secret", "e3", "--allow-domain", "127.0.0.1"], { cwd: work, env, stdin: "ignore", stdout: Bun.file(outFile), stderr: "pipe" });
    expect(await toFile.exited).toBe(2);
    expect(await new Response(toFile.stderr).text()).toContain("must be a pipe");
    expect(await readFile(outFile, "utf8").catch(() => "")).toBe("");

    // TOTP from an env file: the code lands; the seed never leaves the client.
    const envFile = join(root, "secrets.env");
    await writeFile(envFile, `SEED=${SEED}\n`);
    const totp = await rech(["fill-secret", "e5", "--totp-from-env", "SEED", "--env-file", envFile, "--allow-domain", "127.0.0.1", "--submit"]);
    expect(totp.status).toBe(0);
    const typed = (await rech(fieldHash("#code"))).out;
    expect([Date.now(), Date.now() - 30_000].map(t => `H${hash(totpCode(SEED, t))}`).some(h => typed.includes(h))).toBe(true);
    expect((await rech(["eval", "() => document.title"])).out).toContain("submitted");

    // A snapshot taken right after shows the field, redacted per field.
    const snap = await rech(["snapshot"]);
    expect(snap.out).toContain('textbox "Password"');
    expect(snap.out).toMatch(/textbox "Password"[^\n]*: \[redacted\]/);

    // An autofilled password (never passed through fill-secret) is redacted in snapshots too.
    const autofillNav = await rech(["goto", `http://127.0.0.1:${page.port}/autofill`]);
    expect(autofillNav.status).toBe(0);
    expect((await rech(fieldHash("#apw"))).out).toContain(`H${hash(AUTOFILL)}`); // really filled
    const autofillSnap = await rech(["snapshot"]);
    expect(autofillSnap.out).toMatch(/textbox "Secret word"[^\n]*: \[redacted\]/);
    expect(autofillSnap.out).toMatch(/textbox "Shown word"[^\n]*: \[redacted\]/);
    expect(autofillNav.out + autofillSnap.out).not.toContain(AUTOFILL);
    expect(autofillNav.out + autofillSnap.out).not.toContain(REVEALED);
    // A snapshot saved under a binary-looking name is still text and still masked.
    const pngSnap = await rech(["snapshot", "--filename=leak.png"]);
    expect(pngSnap.out).not.toContain(AUTOFILL);

    for (const out of [opened, refused, framed, filled, totp, snap].map(r => r.out)) {
      expect(out).not.toContain(CANARY);
      expect(out).not.toContain(SEED);
    }
    const log = await readFile(serveLog, "utf8") + await readFile(join(root, "serve.err"), "utf8");
    expect(log).toContain("run: rech fill-secret e3");
    expect(log).toContain("read-secret e3 on 127.0.0.1");
    expect(log).not.toContain(CANARY);
    expect(log).not.toContain(SEED);
    expect(log).not.toContain(AUTOFILL);
    expect(log).not.toContain(REVEALED);
    // Nothing on disk: daemon home (snapshots, downloads), the client's project dir, the browser profile.
    for (const dir of [home, work, udd]) expect(await grepTree(dir, CANARY)).toEqual([]);
    for (const dir of [home, work]) for (const v of [AUTOFILL, REVEALED]) expect(await grepTree(dir, v)).toEqual([]);
  } finally {
    await rech(["close"]).catch(() => {});
    serve.kill();
    await serve.exited;
    page.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

// No browser needed: a fake CLI prints a snapshot (inline and as a file) holding a secret value,
// and there is no live session to scan. The daemon must NOT withhold the whole page — it redacts
// the secret field per field (by its accessible name) and returns the rest, on the wire and on disk.
test("a snapshot that can't be scanned is redacted per field, not withheld", async () => {
  const root = await mkdtemp(join(tmpdir(), "rech-redact-"));
  const home = join(root, "home");
  await mkdir(join(home, ".rechrome"), { recursive: true });
  const LEAK = "UNCHECKED-c4n4ry-77";
  // An older file the page merely mentions: redaction must not touch what the command didn't write.
  const bystander = join(home, ".rechrome", "output", "settings.yml");
  await mkdir(join(home, ".rechrome", "output"), { recursive: true });
  await writeFile(bystander, "keep: me\n");
  await utimes(bystander, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
  const fake = join(root, "fake-cli.ts");
  // Two fields: a secret one (name matches), and a benign one that must survive verbatim.
  await writeFile(fake, `
    import { mkdirSync, writeFileSync } from "fs";
    mkdirSync(".playwright-cli", { recursive: true });
    const yaml = '- textbox "Secret word" [ref=e1]: ${LEAK}\\n- textbox "Project name" [ref=e2]: my-project\\n';
    writeFileSync(".playwright-cli/page-1.yml", yaml);
    for (const n of ["custom.yaml", "state.txt", "leak.png"]) if (process.argv.includes("--filename=" + n)) writeFileSync(n, yaml);
    console.log('### Page\\n- Page URL: https://example.com/\\n### Snapshot\\n\`\`\`yaml\\n' + yaml + '\`\`\`\\n### Events\\n- [Snapshot](.playwright-cli/page-1.yml) see settings.yml custom.yaml state.txt leak.png');
  `);
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = reserve.port!;
  reserve.stop(true);
  const key = "k".repeat(24);
  const serveLog = join(root, "serve.log");
  const serve = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "serve"], {
    cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, RECHROME_URL: `http://${key}@127.0.0.1:${port}`, PLAYWRIGHT_CLI: `${process.execPath} ${fake}` },
    stdin: "ignore", stdout: Bun.file(serveLog), stderr: Bun.file(join(root, "serve.err")),
  });
  const run = async (args: string[]) => (await (await fetch(`http://127.0.0.1:${port}/run`, {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ args, identity: { key: "/redact-test" } }),
  })).json()) as { stdout: string; stderr: string; files: string[] };
  try {
    for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/`).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);
    const res = await run(["snapshot"]);
    expect(res.stdout).not.toContain("snapshot withheld");       // no whole-page withholding
    expect(res.stdout).toContain("### Events");                  // the rest of the output survives
    expect(res.stdout).toMatch(/textbox "Secret word"[^\n]*: \[redacted\]/); // the secret field, redacted in place
    expect(res.stdout).toContain("my-project");                  // the benign field is returned verbatim
    expect(JSON.stringify(res)).not.toContain(LEAK);             // the value never leaves
    // The snapshot file IS now published — scrubbed, not 404'd.
    const pub = await fetch(`http://127.0.0.1:${port}/files/.playwright-cli/page-1.yml`, { headers: { Authorization: `Bearer ${key}` } });
    expect(pub.status).toBe(200);
    const pubText = await pub.text();
    expect(pubText).not.toContain(LEAK);
    expect(pubText).toContain("[redacted]");
    expect(pubText).toContain("my-project");
    expect(await readFile(serveLog, "utf8") + await readFile(join(root, "serve.err"), "utf8")).not.toContain(LEAK);
    expect(await grepTree(home, LEAK)).toEqual([]);              // scrubbed on disk too
    expect(await readFile(bystander, "utf8")).toBe("keep: me\n"); // bystander untouched
    // A snapshot written to an explicit --filename is published too, scrubbed, whatever its extension.
    for (const name of ["custom.yaml", "state.txt"]) {
      const out = await run(["snapshot", `--filename=${name}`]);
      expect(JSON.stringify(out)).not.toContain(LEAK);
      const f = await fetch(`http://127.0.0.1:${port}/files/${name}`, { headers: { Authorization: `Bearer ${key}` } });
      expect(f.status).toBe(200);
      expect(await f.text()).not.toContain(LEAK);
    }
    expect(await grepTree(home, LEAK)).toEqual([]);
  } finally {
    serve.kill();
    await serve.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
