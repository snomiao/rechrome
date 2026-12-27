// Which drops does Chrome's Extensions page take on a Mac? A panel offers a folder with different operations; the page says what it hears.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const dir = mkdtempSync(join(tmpdir(), "lab-")), here = import.meta.dir, out = join(process.cwd(), "lab-out"); mkdirSync(out, { recursive: true });
const hands = join(dir, "hands"), built = Bun.spawnSync(["/usr/bin/swiftc", "-swift-version", "5", join(here, "../scripts/guide-e2e-mac.swift"), "-o", hands]);
if (built.exitCode) throw new Error(built.stderr.toString());
const port = 9333, data = join(dir, "data"); mkdirSync(data); writeFileSync(join(data, "First Run"), "");
const chrome = Bun.spawn(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", `--user-data-dir=${data}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--window-position=20,40", "--window-size=1100,800", "about:blank"], { stdout: "ignore", stderr: "ignore" });
let page: any; for (let i = 0; i < 120 && !page; i++) { await Bun.sleep(500); try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json() as any[]).find(p => p.type === "page"); } catch {} }
const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
let id = 0; const waiting = new Map<number, (v: any) => void>(); ws.onmessage = e => { const m = JSON.parse(String(e.data)); waiting.get(m.id)?.(m.result ?? m); };
const cdp = (method: string, params = {}) => new Promise<any>(r => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expression: string) => (await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.value;
await cdp("Page.enable"); await cdp("Page.navigate", { url: "chrome://extensions/" }); await Bun.sleep(5000);
const say = (o: object) => console.log(JSON.stringify({ lab: 1, ...o }));
say({ version: await js("navigator.userAgent"), dev: await js("chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true}).then(()=>true)") });
const helper = Bun.spawn([hands], { stdin: "pipe", stdout: "pipe", stderr: "inherit" }), reader = helper.stdout.getReader();
const ask = async (o: object) => { helper.stdin.write(JSON.stringify(o) + "\n"); helper.stdin.flush(); return new TextDecoder().decode((await reader.read()).value).slice(0, 200); };
const variants: [string, number][] = [["copy+link", 3], ["copy+link+generic", 7], ["copy", 1], ["every", 0xffffffff], ["copy+link+private", 11], ["copy+link again", 3]];
for (const [i, [name, mask]] of variants.entries()) {
  const folder = join(dir, `ext${i}`), status = join(dir, `s${i}`), events = join(dir, `e${i}`); mkdirSync(folder);
  writeFileSync(join(folder, "manifest.json"), JSON.stringify({ manifest_version: 3, name: `lab ${i}`, version: "1" })); writeFileSync(status, "waiting");
  await cdp("Page.reload"); await Bun.sleep(4000);
  await js(`(() => { window.seen = []; const add = t => { if (seen.at(-1)?.[0] === t) seen.at(-1)[1]++; else seen.push([t, 1]); };
    for (const kind of ["dragenter","dragover","drop","dragleave"]) window.addEventListener(kind, e => add([kind, e.defaultPrevented, e.dataTransfer.effectAllowed, e.dataTransfer.dropEffect, [...(e.dataTransfer.types||[])].join("+"), document.querySelector(".drag-target") ? "target" : ""].join(" "))); return 1; })()`);
  const at = await js("({x: screenX + innerWidth / 2, y: screenY + outerHeight - innerHeight / 2, vis: document.visibilityState})");
  const panel = Bun.spawn(["/usr/bin/osascript", "-l", "JavaScript", join(here, "panel.js"), folder, status, events, String(mask)], { stdout: "ignore", stderr: "inherit" }); await Bun.sleep(4000);
  const all = Bun.spawnSync(["/usr/bin/osascript", "-l", "JavaScript", "-e", `ObjC.import('CoreGraphics'); JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1,0))).filter(w => w.kCGWindowOwnerPID === ${panel.pid}).map(w => w.kCGWindowBounds))`]).stdout.toString(), box = JSON.parse(all || "[]")[0];
  const from = box && { x: box.X + 190, y: box.Y + box.Height - 140 };
  const done = from ? await ask({ do: "drag", ...from, toX: at.x, toY: at.y }) : "no panel";
  await Bun.sleep(3000);
  const loaded = await js(`chrome.developerPrivate.getExtensionsInfo().then(l => l.some(e => e.name === "lab ${i}"))`);
  Bun.spawnSync(["/usr/sbin/screencapture", "-x", join(out, `${i}.png`)]);
  let told = ""; try { told = readFileSync(events, "utf8").trim().replaceAll("\n", " | "); } catch {}
  say({ name, mask, from, at, done: done.trim(), loaded, seen: await js("JSON.stringify(seen)"), told });
  writeFileSync(status, "close"); await Bun.sleep(1500); panel.kill();
}
helper.kill(); chrome.kill(); process.exit(0);
