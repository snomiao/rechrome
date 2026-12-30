#!/usr/bin/env bun
// A throwaway rechrome daemon for developing the share web UI (ui/) without touching your real setup:
// a temporary HOME with example profiles, listeners and shares, on free loopback ports, and a fake
// browser CLI (no Chrome is opened; screenshots are a generated image). Nothing here contacts a
// signal server: the example shares use HTTP listeners only.
//
//   bun scripts/ui-dev-daemon.ts          # prints the HOME to run Vite with, then keeps running
//   HOME=<that dir> bun run ui:dev         # in another terminal: hot-reloading UI against it
import { mkdirSync, writeFileSync } from "node:fs";
import { temporaryDirectory } from "./temporary-directory.ts";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { newToken } from "../secret.ts";
import { appendAudit, type NewAuditEntry } from "../audit.ts";

const repo = join(import.meta.dir, "..");
const home = await temporaryDirectory("rech-ui-dev-");
const rech = join(home, ".rechrome");
mkdirSync(rech, { recursive: true });
mkdirSync(join(home, "Shared"));

const freePort = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") }); const p = s.port!; s.stop(true); return p; };
const key = () => crypto.getRandomValues(new Uint8Array(18)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
const [mgmtPort, lanPort, proxyPort] = [freePort(), freePort(), freePort()];
const management = { name: "local", host: "127.0.0.1", port: mgmtPort, key: key(), profiles: "*" };

writeFileSync(join(rech, "profiles.json"), JSON.stringify({
  "work@example.com": { profileDir: "Profile 1", extensionId: "a".repeat(32), token: "dev-token-work" },
  "home@example.com": { profileDir: "Default", extensionId: "a".repeat(32), token: "dev-token-home" },
}), { mode: 0o600 });
writeFileSync(join(rech, "listeners.json"), JSON.stringify({
  version: 1,
  listeners: [
    management,
    { name: "office-lan", host: "127.0.0.1", port: lanPort, key: key(), profiles: ["work@example.com"], prefix: "/", uploads: { contentTypes: ["image/*", "application/pdf"], maxBytes: 25 * 1024 ** 2, hostDirs: [join(home, "Shared")] } },
    { name: "proxied", host: "127.0.0.1", port: proxyPort, key: key(), profiles: ["home@example.com"], prefix: "/rechrome/", publicUrl: "https://host.example.ts.net/rechrome/", eval: true },
  ],
}, null, 2), { mode: 0o600 });
const now = Date.now(), day = 86_400_000;
writeFileSync(join(rech, "shares.json"), JSON.stringify({
  version: 1,
  shares: [
    { id: "a1b2c3d4", label: "alice", invite: newToken("invite"), inviteExpiresAt: now + day, inviteTtlMs: day, profiles: ["work@example.com"], via: ["office-lan"], createdAt: now - 3 * day, expiresAt: now + 27 * day, maxDevices: 2, approve: true,
      devices: [
        { id: "dev1", name: "alice-laptop", token: newToken("device"), addedAt: now - 2 * day, lastSeen: now - 3600_000, approved: true },
        { id: "dev2", name: "alice-phone", token: newToken("device"), addedAt: now - 600_000, approved: false },
      ] },
    { id: "e5f6a7b8", label: "ci-bot", invite: newToken("reusable"), inviteExpiresAt: now + 7 * day, inviteTtlMs: 7 * day, reusable: true, redeemed: 0, profiles: ["home@example.com"], via: ["proxied"], createdAt: now - day, maxDevices: 100, approve: false, devices: [] },
  ],
}, null, 2), { mode: 0o600 });

// An audit trail to look at in the Audit tab: what alice's laptop did, a refusal, lifecycle events.
const lan = { listener: "office-lan", transport: "lan" as const, addr: "192.0.2.10" };
const laptop = { auth: "device" as const, share: { id: "a1b2c3d4", label: "alice" }, device: { id: "dev1", name: "alice-laptop" }, profile: "work@example.com", session: "3f9a1c2e-review", client: "repo#review@main" };
const seed: NewAuditEntry[] = [
  { t: now - 3 * day, kind: "share", event: "created", share: laptop.share, by: { kind: "terminal" }, detail: "profiles work@example.com; via office-lan; expires in 30 days" },
  { t: now - 2 * day, kind: "share", event: "redeemed", share: laptop.share, device: laptop.device, by: { kind: "invite" }, ...lan, detail: "device added, waiting for approval" },
  { t: now - 2 * day + 60_000, kind: "share", event: "approved", share: laptop.share, device: laptop.device, by: { kind: "settings" } },
  { t: now - 3600_000, kind: "command", ...lan, ...laptop, cmd: "open", args: ["https://mail.example.com/?tab=…"], url: "https://mail.example.com/inbox", result: "ok", ms: 1840 },
  { t: now - 3590_000, kind: "command", ...lan, ...laptop, cmd: "snapshot", args: [], url: "https://mail.example.com/inbox", result: "ok", ms: 420, files: ["page-2026-12-05T10-00-00.yml"] },
  { t: now - 3580_000, kind: "command", ...lan, ...laptop, cmd: "fill", args: ["e14", "[typed: 18 chars]"], url: "https://mail.example.com/inbox", result: "ok", ms: 260 },
  { t: now - 3570_000, kind: "command", ...lan, ...laptop, cmd: "fill-secret", args: ["e21", "--allow-domain=login.example.com"], secret: true, result: "ok", ms: 610 },
  { t: now - 3560_000, kind: "command", ...lan, ...laptop, cmd: "eval", args: ["() => document.cookie"], result: "refused", reason: "Command is unavailable on profile-scoped listeners; use the local management listener for arbitrary code or host access", ms: 3 },
  { t: now - 3550_000, kind: "command", ...lan, ...laptop, cmd: "click", args: ["e99"], url: "https://mail.example.com/inbox", result: "error", reason: "Ref e99 not found in the current page snapshot. Try capturing new snapshot.", ms: 190 },
  { t: now - 600_000, kind: "share", event: "redeemed", share: laptop.share, device: { id: "dev2", name: "alice-phone" }, by: { kind: "invite" }, ...lan, detail: "device added, waiting for approval" },
  { t: now - 300_000, kind: "command", listener: "office-lan", transport: "lan", addr: "198.51.100.7", auth: "unknown", result: "refused", reason: "a key this machine doesn't know (revoked, rotated or wrong)" },
  { t: now - 120_000, kind: "admin", event: "api", listener: "admin-local", transport: "loopback", auth: "admin", admin: { id: "g1", label: "phone", name: "Safari on iPhone" }, detail: "POST /api/shares/e5f6a7b8/rotate", result: "ok" },
  { t: now - 119_000, kind: "share", event: "rotated", share: { id: "e5f6a7b8", label: "ci-bot" }, by: { kind: "admin", id: "g1", label: "phone", name: "Safari on iPhone" }, detail: "a new invite link; the old one stopped working" },
];
for (const e of seed) appendAudit(e, { path: join(rech, "audit.jsonl") });

// Chrome's profile list, so the Profiles page shows an unregistered one too.
const chrome = join(home, "Library/Application Support/Google/Chrome");
mkdirSync(chrome, { recursive: true });
writeFileSync(join(chrome, "Local State"), JSON.stringify({ profile: { info_cache: {
  "Default": { user_name: "home@example.com", name: "Home" },
  "Profile 1": { user_name: "work@example.com", name: "Work" },
  "Profile 2": { user_name: "", name: "Guest-ish" },
} } }));

// A fake browser CLI: answers like playwright-cli, opens nothing.
const png = (w: number, h: number) => {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const rows: Buffer[] = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) {
      const bar = y < 56, card = x > 80 && x < w - 80 && y > 120 && y < 360;
      const [r, g, b] = bar ? [47, 111, 219] : card ? [255, 255, 255] : [236, 240, 246];
      row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b;
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
};
writeFileSync(join(home, "screenshot.png"), png(960, 540));
writeFileSync(join(home, "fake-cli.ts"), `
  import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
  const args = process.argv.slice(2).filter(a => !a.startsWith("-s="));
  const cmd = args[0];
  const stamp = Date.now();
  mkdirSync(".playwright-cli", { recursive: true });
  if (cmd === "screenshot") {
    copyFileSync(${JSON.stringify(join(home, "screenshot.png"))}, \`.playwright-cli/page-\${stamp}.png\`);
    console.log(\`### Result\\n- [Screenshot of viewport](.playwright-cli/page-\${stamp}.png)\`);
  } else if (cmd === "snapshot") {
    writeFileSync(\`.playwright-cli/page-\${stamp}.yml\`, [
      '- banner [ref=e1]:', '  - link "Example Domain" [ref=e2]', '- main [ref=e3]:', '  - heading "Example Domain" [level=1] [ref=e4]',
      '  - textbox "Search" [ref=e5]', '  - button "Go" [ref=e6]', '  - link "More information..." [ref=e7]',
    ].join("\\n"));
    console.log(\`### Snapshot\\n- [Snapshot](.playwright-cli/page-\${stamp}.yml)\`);
  } else if (cmd === "tab-list") {
    console.log("### Open tabs\\n- 0: (current) [Example Domain](https://example.com/)");
  } else {
    console.log(\`### Ran Playwright code\\n\\\`\\\`\\\`js\\n// \${args.join(" ")}\\n\\\`\\\`\\\`\\n### Page\\n- Page URL: https://example.com/\`);
  }
`);

const child = Bun.spawn([process.execPath, join(repo, "rechrome.ts"), "serve"], {
  cwd: home,
  env: { ...process.env, HOME: home, USERPROFILE: home, RECHROME_URL: `http://${management.key}@127.0.0.1:${mgmtPort}`, PLAYWRIGHT_CLI: `${process.execPath} ${join(home, "fake-cli.ts")}`, RECH_TRAY: "0", RECH_SETUP_AGENT: "none", RECH_SERVE_MANAGED: "1" },
  stdin: "ignore", stdout: "inherit", stderr: "inherit",
});
for (let i = 0; i < 100; i++) {
  if (await fetch(`http://127.0.0.1:${mgmtPort}/ping`, { headers: { authorization: `Bearer ${management.key}` } }).then(r => r.ok).catch(() => false)) break;
  await Bun.sleep(100);
}
console.log(`
rechrome UI dev daemon (throwaway, fake browser) — HOME=${home}
  Vite dev:  HOME=${home} bun run ui:dev     (prints a browser link for this throwaway daemon)
  App:       HOME=${home} bun run ui:app     (with ui:dev running)
Ctrl-C stops it.`);
// Let the daemon finish writing before the helper removes its HOME.
process.on("SIGINT", () => child.kill());
process.on("SIGTERM", () => child.kill());
await child.exited;
