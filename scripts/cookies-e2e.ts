// Does a profile keep its cookies when rech is the one that starts Chrome? Windows only, with the Chrome that is installed and its default
// profile: only for disposable computers (.github/workflows/cookies.yml). `--old` leaves ProgramFiles out, which has to lose them.
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { playwrightCliEnv } from "../serve.ts";

if (process.platform !== "win32" || !process.env.CI) throw new Error("Only for disposable Windows computers (CI)");
const root = join(import.meta.dir, ".."), old = process.argv.includes("--old");
const chrome = join(process.env.ProgramFiles!, "Google\\Chrome\\Application\\chrome.exe");
const data = join(process.env.LOCALAPPDATA!, "Google\\Chrome\\User Data");
const powershell = (script: string) => Bun.spawnSync(["powershell", "-NoProfile", "-Command", script]).stdout.toString().trim();
const running = () => powershell(`Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ? { $_.CommandLine -notmatch '--type=' } | % { $_.CommandLine }`);
const seen: string[] = [];
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  const { pathname } = new URL(request.url);
  if (pathname === "/set" || pathname === "/get") seen.push(request.headers.get("cookie") ?? "");
  return new Response("<title>t</title>ok", { headers: { "content-type": "text/html", ...(pathname === "/set" ? { "set-cookie": "login=yes; Max-Age=8640000; Path=/" } : {}) } });
} });
async function until(what: string, done: () => boolean, seconds = 40) {
  for (const end = Date.now() + seconds * 1000; !done(); await Bun.sleep(500)) if (Date.now() > end) throw new Error(`Timed out: ${what}`);
}
async function quit() {
  await Bun.sleep(2000);
  // Each call closes one window, and there may be several.
  const closed = async (seconds: number, script: string) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(1000)) { if (!running()) return true; powershell(script); }
    return !running();
  };
  if (await closed(15, "Get-Process chrome | ? MainWindowHandle -ne 0 | % { [void]$_.CloseMainWindow() }")) return;
  // Chrome writes changed cookies to the disk every 30 s. After that, it can be ended without losing any.
  console.log("Chrome has no window that closes: ended");
  await Bun.sleep(35_000);
  if (!await closed(20, "Stop-Process -Name chrome -Force")) throw new Error("Chrome doesn't end");
}
async function visit(path: string): Promise<string> {
  seen.length = 0;
  powershell(`Start-Process -FilePath '${chrome}' -ArgumentList '--no-first-run --no-default-browser-check http://127.0.0.1:${server.port}${path}'`);
  await until(`the page ${path}`, () => seen.length > 0);
  await quit();
  return seen[0]!;
}
function stored(): string[] {
  const copy = join(tmpdir(), `cookies-${crypto.randomUUID()}.db`);
  copyFileSync(join(data, "Default\\Network\\Cookies"), copy);
  const db = new Database(copy);
  try { return db.query("select name || ' ' || cast(substr(encrypted_value, 1, 3) as text) as v from cookies where host_key = '127.0.0.1'").all().map((row: any) => row.v); }
  finally { db.close(); try { rmSync(copy); } catch {} }
}
await visit("/set");
const before = stored();
console.log("before:", before);
if (!before.includes("login v20") || !JSON.parse(readFileSync(join(data, "Local State"), "utf8")).os_crypt?.app_bound_encrypted_key) throw new Error("This Chrome has no App-Bound Encryption: nothing is tested");

// The extension isn't there, so `open` ends in a timeout. By then it has started Chrome, as for a user, through all the programs in between.
const env = playwrightCliEnv({ PLAYWRIGHT_MCP_EXTENSION: "1", PLAYWRIGHT_MCP_EXTENSION_TOKEN: "none", PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "Default", PWMCP_TEST_CONNECTION_TIMEOUT: "15000" });
if (old) for (const name of Object.keys(env)) if (/^program(files|w6432)/i.test(name)) delete env[name];
const cli = join(root, "vendor/playwright-cli/playwright-cli.js");
if (!existsSync(cli)) throw new Error("Run scripts/vendor-cli.sh first");
const opened = Bun.spawn(["node", cli, "open", "about:blank", "-s=cookies-e2e"], { cwd: tmpdir(), env, stdout: "inherit", stderr: "inherit" });
await until("rech starts Chrome", () => running().includes("--profile-directory=Default"), 30);
console.log("started by rech");
await opened.exited;
await quit();
const after = stored(), sent = await visit("/get");
console.log("after:", after, "| sent:", sent || "nothing");
const kept = after.includes("login v20") && sent.includes("login=yes");
console.log(kept ? "KEPT" : "LOST");
process.exit(kept === !old ? 0 : 1);
