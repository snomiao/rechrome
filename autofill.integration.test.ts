// End to end: the real `rech` client, a real `serve`, the vendored playwright-cli and a real
// headless Chromium. `rech autofill` signs in to fixture pages (one step; two steps + a TOTP
// code) from a book on the client, refuses a login form in a cross-origin iframe and a page of
// another host, and the passwords and the seed reach the page and nowhere else.
import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { totpCode } from "./fill-secret.ts";

const CLI = join(import.meta.dir, "vendor/playwright-cli/playwright-cli.js");
const browsersDir = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache/ms-playwright");
const hasBrowser = existsSync(CLI) && existsSync(browsersDir) && readdirSync(browsersDir).some(d => d.startsWith("chromium"));

const ALICE = 'CANARY-alice"q-af1';
const CAROL = "CANARY-carol-af2";
const BOB = "CANARY-bob-af3";
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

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

const PAGES: Record<string, (port: number) => string> = {
  "/one": () => `<!doctype html><title>one</title>
    <form onsubmit="event.preventDefault();document.title='submitted'">
      <label>Email <input id=user type=email autocomplete=username></label>
      <label>Password <input id=pw type=password autocomplete=current-password></label>
      <button>Sign in</button>
    </form>
    <label>Search <input id=q type=search></label>`,
  "/two": () => `<!doctype html><title>two</title>
    <div id=s1><label>Email or phone <input id=user name=identifier></label>
      <button type=button onclick="s1.hidden=true;s2.hidden=false">Next</button></div>
    <form id=s2 hidden onsubmit="event.preventDefault();s2.hidden=true;s3.hidden=false">
      <label>Enter your password <input id=pw type=password></label><button>Sign in</button></form>
    <form id=s3 hidden onsubmit="event.preventDefault();document.title='verified'">
      <label>Verification code <input id=code autocomplete=one-time-code inputmode=numeric maxlength=6></label><button>Verify</button></form>`,
  // The only sign-in form is in a cross-origin iframe ("localhost" is another host than "127.0.0.1").
  "/framed": port => `<!doctype html><title>framed</title><iframe src="http://localhost:${port}/one"></iframe>`,
};

test.skipIf(!hasBrowser)("autofill signs in from a client-side book and leaks nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "rech-autofill-"));
  const home = join(root, "home"), work = join(root, "work"), udd = join(root, "udd"), books = join(root, "books");
  await Promise.all([mkdir(join(home, ".rechrome"), { recursive: true }), mkdir(work), mkdir(udd), mkdir(books)]);
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
    const make = PAGES[new URL(req.url).pathname];
    return make ? new Response(make(site.port!), { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
  } });
  const origin = `http://127.0.0.1:${site.port}`;
  const csv = join(books, "passwords.csv");
  await writeFile(csv, `name,url,username,password,note\n127.0.0.1,${origin}/one,carol@example.com,${CAROL},\n127.0.0.1,${origin}/one,alice@example.com,"${ALICE.replaceAll('"', '""')}",\n`);
  const envBook = join(books, ".env.book");
  await writeFile(envBook, `TWO_URL=${origin}/two\nTWO_USERNAME=bob@example.com\nTWO_PASSWORD=${BOB}\nTWO_TOTP_SECRET=${SEED}\n`);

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
  const outs: string[] = [];
  const rech = async (args: string[]) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), ...args], { cwd: work, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [status, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    outs.push(stdout + stderr);
    return { status, out: stdout + stderr };
  };
  try {
    for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/`).then(r => r.ok).catch(() => false)); i++) await Bun.sleep(100);
    expect((await rech(["open", `${origin}/one`])).status).toBe(0);

    // Two logins for this host: pick one, and the listing shows usernames only.
    const pick = await rech(["autofill", "--book", csv]);
    expect(pick.status).toBe(1);
    expect(pick.out).toContain("2 logins saved for 127.0.0.1: pick one with --user");
    expect(pick.out).toContain("carol@example.com");
    expect(pick.out).toContain("alice@example.com");

    // A dry run names the login and the fields, and types nothing.
    const dry = await rech(["autofill", "--book", csv, "--user", "alice", "--dry-run"]);
    expect(dry.status).toBe(0);
    expect(dry.out).toContain("would use row 3 (alice@example.com)");
    expect(dry.out).toContain("the page has username, password, submit");
    expect((await rech(["eval", "() => document.querySelector('#pw').value.length"])).out).toContain("0");

    // One step: username + password + submit; the search box is left alone.
    const one = await rech(["autofill", "--book", csv, "--user", "alice", "--submit"]);
    expect(one.status).toBe(0);
    expect(one.out).toContain("autofill: username, password, submit on 127.0.0.1");
    expect((await rech(["eval", "() => document.querySelector('#user').value"])).out).toContain("alice@example.com");
    expect((await rech(fieldHash("#pw"))).out).toContain(`H${hash(ALICE)}`);
    expect((await rech(["eval", "() => document.title + '|' + document.querySelector('#q').value"])).out).toContain("submitted|");
    // A snapshot right after shows the field masked.
    const snap = await rech(["snapshot"]);
    expect(snap.out).toMatch(/textbox "Password"[^\n]*: \*\*\*/);

    // Two steps (Next), then a code field: the TOTP code computed on the client.
    expect((await rech(["goto", `${origin}/two`])).status).toBe(0);
    const two = await rech(["autofill", "--book", envBook, "--submit"]);
    expect(two.status).toBe(0);
    expect(two.out).toContain("autofill: username, next, password, submit, otp, submit on 127.0.0.1");
    expect((await rech(fieldHash("#pw"))).out).toContain(`H${hash(BOB)}`);
    const code = (await rech(fieldHash("#code"))).out;
    expect([Date.now(), Date.now() - 30_000].map(t => `H${hash(totpCode(SEED, t))}`).some(h => code.includes(h))).toBe(true);
    expect((await rech(["eval", "() => document.title"])).out).toContain("verified");

    // Another host (localhost is not 127.0.0.1): no login, nothing sent.
    expect((await rech(["goto", `http://localhost:${site.port}/one`])).status).toBe(0);
    const other = await rech(["autofill", "--book", csv, "--user", "alice", "--submit"]);
    expect(other.status).toBe(1);
    expect(other.out).toContain(`no login saved for localhost`);

    // The page is 127.0.0.1, but its only sign-in form is in a localhost iframe: refused.
    expect((await rech(["goto", `${origin}/framed`])).status).toBe(0);
    const framed = await rech(["autofill", "--book", csv, "--user", "alice", "--submit"]);
    expect(framed.status).toBe(1);
    expect(framed.out).toContain("autofill refused: the username field is on localhost, not this login's site\n");

    for (const out of outs) for (const v of [ALICE, CAROL, BOB, SEED]) expect(out).not.toContain(v);
    const log = await readFile(serveLog, "utf8") + await readFile(join(root, "serve.err"), "utf8");
    expect(log).toContain("run: rech autofill");
    for (const v of [ALICE, CAROL, BOB, SEED]) expect(log).not.toContain(v);
    // Nothing on disk: daemon home (snapshots, downloads), the client's project dir, the browser profile.
    for (const dir of [home, work, udd]) for (const v of [ALICE, CAROL, BOB]) expect(await grepTree(dir, v)).toEqual([]);
  } finally {
    await rech(["close"]).catch(() => {});
    serve.kill();
    await serve.exited;
    site.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
