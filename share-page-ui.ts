// The share page (rechrome.pages.dev/share/#rech1_invite_…), bundled to public/share/app.js by
// `bun run build-share-page`. It says what the link gives, redeems it as a device of the share
// the way `rech connect` does (over the e2e-sealed WebRTC channel, nothing else), and then drives
// the shared profile through the share's normal /run path: a device of the share, with exactly
// the share's own rights. Host data only ever becomes text (textContent), never markup.
import { ConnectError, PROGRESS_TEXT, ShareClient, deriveRoom, describeFailure } from "./share-client.ts";
import { inviteFailure, inviteLines, pingInvite, type PingInfo } from "./invite-page.ts";
import * as P from "./share-page.ts";

const SIGNAL = `${location.origin}/`;
const CONNECTED = "Connected (end-to-end encrypted)";
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const storeOf = (kind: "session" | "local"): Storage | null => { try { return kind === "session" ? sessionStorage : localStorage; } catch { return null; } };
const stores = () => [storeOf("session"), storeOf("local")];

/** An element with text children only: host data never becomes markup. */
function h(tag: string, attrs: Record<string, string | boolean | ((e: Event) => void)> = {}, ...children: (Node | string | null | undefined | false)[]): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "function") e.addEventListener(k, v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false) e.setAttribute(k, v);
  }
  for (const c of children) if (c) e.append(c);
  return e;
}
const button = (label: string, onClick: () => void, attrs: Record<string, string> = {}) => h("button", { type: "button", ...attrs, click: () => onClick() }, label);
const setText = (id: string, text: string) => { $(id).textContent = text; };
const show = (id: string, on = true) => { $(id).hidden = !on; };
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

// ---- before connecting: what the link is ----------------------------------------------------------

function setKind(text: string, bad = false) {
  setText("kind", text);
  $("kind").classList.toggle("bad", bad);
}
const hostStatus = (text: string) => setText("host-status", text);

function showCli(href: string) {
  const full = `bunx rechrome connect '${href}'`;
  const cn = $("cn");
  cn.textContent = full.replace(/(#rech1_(?:(?:invite|reusable|device)_)?[1-9A-HJ-NP-Za-km-z]{4})[1-9A-HJ-NP-Za-km-z]+/, "$1…");
  cn.dataset.full = full;
  show("cli-box");
}

function showSaved(list: { saved: P.Saved; remembered: boolean }[]) {
  const ul = $("saved-list");
  ul.textContent = "";
  for (const { saved, remembered } of list) {
    const where = saved.host ? ` on ${saved.host}` : "";
    ul.append(h("li", {},
      h("span", { class: "name" }, `Share "${saved.share}"${where}, as ${saved.device.name}${remembered ? " (remembered)" : " (this tab)"}${saved.expiresAt ? `, until ${P.when(saved.expiresAt)}` : ""}`),
      button(`Reconnect to ${saved.share}`, () => void connectDevice(saved)),
      button(`Forget ${saved.share}`, () => { P.forget(saved.device.id, stores()); start(); })));
  }
  show("saved-box", list.length > 0);
}

function savedList(): { saved: P.Saved; remembered: boolean }[] {
  return [...P.loadSaved(storeOf("session")).map(saved => ({ saved, remembered: false })), ...P.loadSaved(storeOf("local")).map(saved => ({ saved, remembered: true }))];
}

let inviteClient: ShareClient | undefined;

async function checkInvite(link: Extract<P.Link, { kind: "invite" }>) {
  setKind(link.reusable ? "Reusable invite" : link.labeled ? "One-time invite" : "Invite");
  setText("about", "Checking what this link gives access to…");
  showCli(location.href);
  // This browser may have joined with this very link already (a reload, the link opened again):
  // then it is that device, and the used-up invite doesn't matter.
  let room = "";
  try { room = (await deriveRoom(link.token)).room; } catch {}
  const mine = savedList().find(s => room && s.saved.inviteRoom === room);
  if (mine) {
    history.replaceState(null, "", location.pathname + location.search);
    return connectDevice(mine.saved);
  }
  inviteClient?.close();
  const client = inviteClient = new ShareClient(link.token, SIGNAL, { onProgress: p => hostStatus(PROGRESS_TEXT[p]) });
  show("retry-box", false);
  try { await client.connect(); }
  catch (error) {
    const result = inviteFailure(error, client.diag.hostSeen);
    setText("about", result.state === "offline" ? "The host isn't answering this link right now." : "This browser couldn't reach the host.");
    hostStatus(`${describeFailure(error)}`);
    show("retry-box");
    return;
  }
  const result = await pingInvite(client);
  if (result.state !== "online") {
    hostStatus(inviteLines(result).map(l => l.text).join("\n"));
    show("retry-box");
    return;
  }
  const info = result.info;
  setText("about", P.explainLink(info));
  hostStatus(inviteLines(result).map(l => l.list ? `  • ${l.text}` : l.text).join("\n"));
  if (info.kind === "device") {
    setKind("Device key, not an invite", true);
    setText("about", "This is one machine's own access key, not an invite. It isn't meant to be passed around: tell whoever shared it, so they can remove that device and send you an invite instead.");
    client.close();
    return;
  }
  if (info.invite && info.invite.state !== "open") { client.close(); return; }
  show("connect-box");
  const name = $<HTMLInputElement>("device-name");
  if (!name.value) name.value = P.deviceName(navigator.userAgent, (navigator as any).userAgentData);
  $("connect").onclick = () => void redeem(link, info, room);
}

async function redeem(link: Extract<P.Link, { kind: "invite" }>, info: PingInfo, room: string) {
  const btn = $<HTMLButtonElement>("connect");
  btn.disabled = true;
  hostStatus("Connecting: registering this browser with the host…");
  try {
    const client = inviteClient ?? new ShareClient(link.token, SIGNAL);
    const name = P.cleanName($<HTMLInputElement>("device-name").value) || P.deviceName(navigator.userAgent, (navigator as any).userAgentData);
    const { status, data } = await client.call("POST", "/redeem", { name });
    if (status !== 200 || typeof data?.token !== "string" || !data.device?.id) throw new Error(data?.error ?? `The host refused this invite (${status}).`);
    const saved: P.Saved = {
      token: data.token, signal: SIGNAL, share: data.share ?? info.share ?? "?",
      device: { id: data.device.id, name: data.device.name ?? name },
      profiles: Array.isArray(data.profiles) ? data.profiles : [], host: info.host, expiresAt: info.expiresAt,
      inviteRoom: room || undefined, savedAt: Date.now(),
    };
    keepSaved(saved, $<HTMLInputElement>("remember-first").checked);
    // The invite is used up now; the address bar no longer carries it (nor this device's key).
    history.replaceState(null, "", location.pathname + location.search);
    client.close();
    inviteClient = undefined;
    await connectDevice(saved, data.device.approved === false);
  } catch (error) {
    hostStatus(`Couldn't connect: ${error instanceof ConnectError ? describeFailure(error) : errorText(error)}`);
    btn.disabled = false;
  }
}

// ---- the device credential --------------------------------------------------------------------------

let memorySaved: P.Saved | undefined; // when this browser blocks storage: kept for this page only

function keepSaved(saved: P.Saved, remember: boolean) {
  memorySaved = saved;
  const ok = P.keep(saved, storeOf(remember ? "local" : "session"), stores());
  if (!ok && remember) note("This browser blocks storage, so the access lasts only as long as this page.");
}
const isRemembered = (id: string) => P.loadSaved(storeOf("local")).some(s => s.device.id === id);

// ---- connected: the control panel -------------------------------------------------------------------

type Device = { client: ShareClient; saved: P.Saved; info?: PingInfo; profile: string; approved: boolean; live: boolean };
let dev: Device | undefined;
let queue: Promise<void> = Promise.resolve();
let generation = 0; // bumps on every (re)connect and disconnect: stale callbacks see it changed

function busy(text: string, state: "ready" | "running" | "failed" = "ready") {
  const el = $("busy");
  el.textContent = text;
  el.classList.toggle("running", state === "running");
  el.classList.toggle("failed", state === "failed");
  $("control").setAttribute("aria-busy", state === "running" ? "true" : "false");
}
function note(text: string) { setText("result", text); }

function fillFacts(d: Device) {
  const info = d.info ?? {};
  setText("f-share", d.saved.share);
  setText("f-host", info.host ?? d.saved.host ?? "(not reported by the host)");
  setText("f-device", `${d.saved.device.name} (device ${d.saved.device.id})${d.approved ? "" : ", waiting for the host's approval"}`);
  const end = info.expiresAt ?? d.saved.expiresAt;
  setText("f-expires", end ? `${P.when(end)} (${P.fromNow(end)})` : "No end date; the host can revoke it at any time");
  const profiles = d.saved.profiles.length ? d.saved.profiles : (info.profileInfo ?? []).map(p => p.key);
  const select = $<HTMLSelectElement>("profile");
  if (profiles.length > 1) {
    select.textContent = "";
    for (const p of profiles) select.append(h("option", { value: p }, P.profileLabel(info, p)));
    select.value = d.profile;
    select.hidden = false;
    setText("f-profile", "");
  } else {
    select.hidden = true;
    setText("f-profile", P.profileLabel(info, d.profile));
  }
  $<HTMLInputElement>("remember").checked = isRemembered(d.saved.device.id);
}

async function connectDevice(saved: P.Saved, pending = false) {
  inviteClient?.close();
  inviteClient = undefined;
  dev?.client.close();
  memorySaved = saved;
  const gen = ++generation;
  show("link", false);
  show("control");
  setText("title", "Shared Chrome");
  const client = new ShareClient(saved.token, saved.signal, { onProgress: p => { if (gen === generation) setText("conn", PROGRESS_TEXT[p]); } });
  const d: Device = dev = { client, saved, profile: saved.profiles[0] ?? "", approved: !pending, live: false };
  fillFacts(d);
  client.onDrop = reason => { if (gen === generation) void dropped(reason); };
  show("reconnect", false);
  busy("Connecting…", "running");
  try { await client.connect(); }
  catch (error) {
    if (gen !== generation) return;
    const offline = error instanceof ConnectError && error.code === "offline";
    setText("conn", "Not connected");
    busy(offline
      ? "Nobody is answering for this browser's access: the share may have been revoked or expired, this device removed, or the host's computer is off. Ask the host."
      : `Couldn't connect. ${describeFailure(error)}`, "failed");
    show("reconnect");
    return;
  }
  if (gen !== generation) return;
  await refreshInfo(d);
  if (!d.approved) await waitForApproval(d, gen);
  if (gen !== generation) return;
  d.live = true;
  setText("conn", CONNECTED);
  busy("Ready. Open an address to start.");
  // Back on a session this device already has open: show where it is.
  if (d.info?.sessions?.some(s => s.device === d.saved.device.name)) enqueue("snapshot", () => look());
}

async function refreshInfo(d: Device) {
  const { status, data } = await d.client.call("GET", "/ping").catch(() => ({ status: 0, data: null as any }));
  if (status === 200 && data && !data.error) {
    d.info = data;
    if (data.device) d.approved = data.device.approved !== false;
    if (data.host || data.expiresAt) {
      d.saved = { ...d.saved, host: data.host ?? d.saved.host, expiresAt: data.expiresAt ?? d.saved.expiresAt };
      if (memorySaved?.device.id === d.saved.device.id) memorySaved = d.saved;
      if (dev === d) P.keep(d.saved, storeOf(isRemembered(d.saved.device.id) ? "local" : "session"), stores());
    }
    if (!d.profile) d.profile = data.profileInfo?.[0]?.key ?? (Array.isArray(data.profiles) ? data.profiles[0] : "") ?? "";
  }
  fillFacts(d);
}

async function waitForApproval(d: Device, gen: number) {
  while (!d.approved && gen === generation) {
    setText("conn", "Connected, waiting for approval");
    busy(`Waiting for the host to approve this browser (${d.saved.device.name}, device ${d.saved.device.id}). On the host: rech share approve ${d.saved.share} ${d.saved.device.id}`, "running");
    await new Promise(r => setTimeout(r, 3000));
    if (gen === generation) await refreshInfo(d);
  }
}

async function dropped(reason: string) {
  const d = dev;
  if (!d) return;
  const gen = generation;
  d.live = false;
  setText("conn", "Connection lost; reconnecting…");
  busy(`${reason} Reconnecting…`, "running");
  let why = "Press Reconnect to try again.";
  // The host's daemon says goodbye before it restarts into an update, and is back within seconds.
  for (const wait of [1000, 3000, 8000, 20_000]) {
    await new Promise(r => setTimeout(r, wait));
    if (gen !== generation) return;
    try { await d.client.connect(); if (gen !== generation) return; d.live = true; setText("conn", CONNECTED); busy("Reconnected. Ready."); return; }
    catch (error) {
      if (gen !== generation) return;
      if (error instanceof ConnectError && error.code === "offline") busy(`${why = error.message} Trying again…`, "running");
    }
  }
  if (gen !== generation) return;
  setText("conn", "Not connected");
  show("reconnect");
  busy(`Disconnected. ${why}`, "failed");
}

function disconnect() {
  generation++;
  if (dev) dev.live = false;
  dev?.client.close();
  setText("conn", "Disconnected");
  busy("Disconnected. Press Reconnect to continue, or Forget to remove this browser's access.");
  show("reconnect");
}

// ---- commands -----------------------------------------------------------------------------------

type RunReply = { ok: boolean; http: number; status: number; stdout: string; stderr: string; files: string[]; error?: string; pending?: boolean };

/** One command through the share's /run, as this device. */
async function run(args: string[]): Promise<RunReply> {
  const d = dev!;
  const { status, data } = await d.client.call("POST", "/run", { args, identity: { key: "web-control", label: "web control page", profile: d.profile } });
  const reply: RunReply = {
    ok: status === 200 && data?.status === 0, http: status, status: typeof data?.status === "number" ? data.status : 1,
    stdout: typeof data?.stdout === "string" ? data.stdout : "", stderr: typeof data?.stderr === "string" ? data.stderr : "",
    files: Array.isArray(data?.files) ? data.files : [], error: data?.error, pending: data?.pending === true,
  };
  if (reply.pending && dev) { dev.approved = false; fillFacts(dev); }
  return reply;
}

async function fetchFile(name: string): Promise<Uint8Array | null> {
  const r = await dev!.client.request("GET", P.filePath(name));
  return r.status === 200 ? r.bytes : null;
}

let shotUrl = "";
async function showScreenshot(name: string) {
  const bytes = await fetchFile(name);
  if (!bytes) return;
  if (shotUrl) URL.revokeObjectURL(shotUrl);
  shotUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: /\.jpe?g$/i.test(name) ? "image/jpeg" : "image/png" }));
  const img = $<HTMLImageElement>("shot");
  img.src = shotUrl;
  img.hidden = false;
  setText("shot-note", `Screenshot taken ${new Date().toLocaleTimeString()}.`);
}

let refs: P.Ref[] = [];
function renderElements() {
  const only = $<HTMLInputElement>("interactive-only").checked;
  const shown = only ? refs.filter(r => P.INTERACTIVE.has(r.role)) : refs;
  const ul = $("elements");
  ul.textContent = "";
  const LIMIT = 400;
  for (const r of shown.slice(0, LIMIT)) {
    const label = `${r.role}${r.name ? ` "${r.name}"` : ""}`;
    const li = h("li", { "data-ref": r.ref },
      h("span", { class: "ref" }, r.ref),
      h("span", { class: "role" }, r.role),
      h("span", { class: "name" }, r.name || "(no name)"));
    for (const a of P.actionsFor(r.role)) {
      const title = `${a[0]!.toUpperCase()}${a.slice(1)} ${r.ref}`;
      li.append(button(title, () => {
        const text = $<HTMLInputElement>("text").value;
        if ((a === "fill" || a === "select") && !text) { note(`${title}: type the text into "Text for Fill, Type and Select" first.`); $("text").focus(); return; }
        act(a === "fill" || a === "select" ? [a, r.ref, text] : [a, r.ref]);
      }, { "aria-label": `${title} (${label})` }));
    }
    ul.append(li);
  }
  setText("elements-note", !refs.length ? "No elements yet: open a page." : shown.length > LIMIT ? `Showing the first ${LIMIT} of ${shown.length}; use the Command box for the rest.` : `${shown.length} element${shown.length === 1 ? "" : "s"}${only ? " you can act on" : ""}.`);
}

function renderTabs(tabs: P.Tab[]) {
  const ul = $("tabs");
  ul.textContent = "";
  for (const t of tabs) ul.append(h("li", {},
    h("span", { class: "name" }, `${t.index}: ${t.current ? "(current) " : ""}${t.title || "(no title)"} — ${t.url}`),
    t.current ? null : button(`Select tab ${t.index}`, () => act(["tab-select", String(t.index)])),
    button(`Close tab ${t.index}`, () => act(["tab-close", String(t.index)]))));
  if (!tabs.length) ul.append(h("li", {}, "No tabs."));
}

/** Show what a command printed: page, tabs, snapshot. Returns whether it carried a snapshot. */
async function apply(reply: RunReply): Promise<boolean> {
  const out = P.parseOutput(reply.stdout);
  if (out.url !== undefined) { setText("page-url", out.url || "(none)"); setText("page-title", out.title || "(no title)"); }
  if (out.tabs) renderTabs(out.tabs);
  let snapshot = out.snapshot;
  if (snapshot === undefined && out.snapshotFile) {
    const name = P.pickFile(reply.files, out.snapshotFile, /\.ya?ml$/i);
    const bytes = name ? await fetchFile(name).catch(() => null) : null;
    if (bytes) snapshot = new TextDecoder().decode(bytes);
  }
  if (snapshot !== undefined) {
    refs = P.parseRefs(snapshot);
    setText("snapshot-text", snapshot.trim() || "(empty page)");
    renderElements();
    return true;
  }
  return false;
}

/** Refresh what the page shows: elements (snapshot), then a screenshot if asked for. */
async function look(shot = $<HTMLInputElement>("auto-shot").checked) {
  const snap = await run(["snapshot"]);
  if (snap.ok) await apply(snap);
  if (shot) await screenshot(true);
}

async function screenshot(quiet = false) {
  const reply = await run(["screenshot"]);
  const name = reply.ok ? P.pickFile(reply.files, P.parseOutput(reply.stdout).screenshotFile, /\.(png|jpe?g)$/i) : undefined;
  if (name) await showScreenshot(name);
  else if (!quiet) report(["screenshot"], reply);
  return reply;
}

function report(args: string[], reply: RunReply) {
  const out = P.parseOutput(reply.stdout);
  const failed = !reply.ok || !!out.error;
  const why = out.error ?? reply.error ?? (reply.stderr.trim() || reply.stdout.trim()).split("\n")[0] ?? "";
  const head = `$ ${args.join(" ")}\n${failed ? `Error: ${why || `the host answered ${reply.http}`}` : "OK"}`;
  const body = P.resultText(reply.stdout, reply.stderr, !!out.error);
  note(`${head}${body && body !== why ? `\n\n${body}` : ""}`);
  return failed;
}

const LOOKS = new Set(["snapshot", "screenshot", "tab-list", "console"]);

/** Queue a command; the page runs one at a time, and says which is running. */
function act(args: string[]) {
  const problem = P.checkCommand(args);
  if (problem) { note(`$ ${args.join(" ")}\nError: ${problem}`); return; }
  if (!dev?.live) { note(`$ ${args.join(" ")}\nError: not connected. ${dev ? "Press Reconnect first." : "Press Connect first."}`); return; }
  enqueue(args.join(" "), async () => {
    if (args[0] === "screenshot") { const r = await screenshot(); if (r.ok) report(args, r); return; }
    const reply = await run(args);
    const failed = report(args, reply);
    const hadSnapshot = await apply(reply);
    // 3: the session has ended, but a tab stayed open.
    if (args[0] === "close" && (reply.ok || reply.status === 3)) { refs = []; renderElements(); renderTabs([]); setText("page-url", "(nothing open)"); setText("page-title", ""); $("shot").hidden = true; setText("shot-note", "No screenshot yet."); return; }
    if (reply.pending) { busy(`Waiting for the host to approve this browser. On the host: rech share approve ${dev?.saved.share} ${dev?.saved.device.id}`, "failed"); return; }
    if (failed && !reply.stdout.includes("### Page")) return;
    if (!LOOKS.has(args[0]!)) {
      if (!hadSnapshot) { const snap = await run(["snapshot"]); if (snap.ok) await apply(snap); }
      if ($<HTMLInputElement>("auto-shot").checked) await screenshot(true);
    }
  });
}

function enqueue(label: string, fn: () => Promise<void>) {
  const gen = generation;
  queue = queue.then(async () => {
    if (gen !== generation || !dev?.live) return;
    busy(`Running: ${label}…`, "running");
    try { await fn(); busy(`Ready. Last: ${label}`); }
    catch (error) {
      const message = error instanceof ConnectError ? describeFailure(error) : errorText(error);
      note(`$ ${label}\nError: ${message}`);
      busy(`Failed: ${label}: ${message}`, "failed");
    }
  });
}

// ---- wiring -------------------------------------------------------------------------------------

function wire() {
  $("nav-form").addEventListener("submit", e => {
    e.preventDefault();
    const url = P.normalizeAddress($<HTMLInputElement>("address").value);
    if (!url) { note("Type an address first, e.g. https://example.com"); return; }
    $<HTMLInputElement>("address").value = url;
    act(["open", url]);
  });
  $("back").onclick = () => act(["go-back"]);
  $("forward").onclick = () => act(["go-forward"]);
  $("reload").onclick = () => act(["reload"]);
  $("command-form").addEventListener("submit", e => {
    e.preventDefault();
    const args = P.splitCommand($<HTMLInputElement>("command").value);
    if (args[0] === "open" || args[0] === "goto" || args[0] === "tab-new") { if (args[1]) args[1] = P.normalizeAddress(args[1]); }
    act(args);
  });
  $("screenshot").onclick = () => act(["screenshot"]);
  $("snapshot").onclick = () => act(["snapshot"]);
  $("interactive-only").addEventListener("change", renderElements);
  $("type").onclick = () => { const t = $<HTMLInputElement>("text").value; if (t) act(["type", t]); else note('Type: put the text into "Text for Fill, Type and Select" first.'); };
  $("tab-list").onclick = () => act(["tab-list"]);
  $("tab-new").onclick = () => { const url = P.normalizeAddress($<HTMLInputElement>("address").value); act(url ? ["tab-new", url] : ["tab-new"]); };
  $("key-form").addEventListener("submit", e => { e.preventDefault(); const k = $<HTMLInputElement>("key").value.trim(); if (k) act(["press", k]); });
  for (const k of ["Enter", "Tab", "Escape", "Backspace", "ArrowUp", "ArrowDown", "PageUp", "PageDown"])
    $("quick-keys").append(button(`Press ${k}`, () => act(["press", k])));
  $("dialog-accept").onclick = () => { const t = $<HTMLInputElement>("dialog-text").value; act(t ? ["dialog-accept", t] : ["dialog-accept"]); };
  $("dialog-dismiss").onclick = () => act(["dialog-dismiss"]);
  $("console").onclick = () => act(["console"]);
  $("close-session").onclick = () => act(["close"]);
  $("profile").addEventListener("change", () => { if (dev) { dev.profile = $<HTMLSelectElement>("profile").value; note(`Now controlling ${P.profileLabel(dev.info ?? {}, dev.profile)}.`); } });
  $("disconnect").onclick = disconnect;
  $("reconnect").onclick = () => { const s = dev?.saved ?? memorySaved; if (s) void connectDevice(s, dev ? !dev.approved : false); };
  $("forget").onclick = () => { show("forget-yes"); note("Forgetting removes this browser's access: the invite is used up, so you'd need a new link from the host. Press \"Yes, forget it\" to go on."); };
  $("forget-yes").onclick = () => {
    const s = dev?.saved ?? memorySaved;
    disconnect();
    if (s) P.forget(s.device.id, stores());
    memorySaved = undefined; dev = undefined;
    show("forget-yes", false);
    show("control", false);
    show("link");
    setText("title", "Someone shared a Chrome with you");
    start();
    hostStatus(`Forgot the access to "${s?.share ?? "the share"}". The host can remove the device too: rech share devices ${s?.share ?? "<share>"} --rm ${s?.device.id ?? "<id>"}`);
  };
  $("remember").addEventListener("change", () => {
    const s = dev?.saved ?? memorySaved;
    if (!s) return;
    keepSaved(s, $<HTMLInputElement>("remember").checked);
    note($<HTMLInputElement>("remember").checked ? "This browser now remembers its access (localStorage), until you press Forget." : "This browser keeps its access only while this tab is open.");
  });
  $("retry").onclick = () => start();
  $("paste-form").addEventListener("submit", e => {
    e.preventDefault();
    const hash = P.linkFromText($<HTMLInputElement>("paste").value);
    if (!hash) { hostStatus("That isn't a share link: it should contain #rech1_…"); return; }
    location.hash = hash; // hashchange starts over
  });
  $("copy-cn").onclick = () => {
    const btn = $("copy-cn");
    void navigator.clipboard?.writeText($("cn").dataset.full ?? $("cn").textContent ?? "").then(() => {
      btn.textContent = "Copied";
      setTimeout(() => { btn.textContent = "Copy command"; }, 1400);
    });
  };
  // Another link pasted into this tab changes only the #fragment: start over for it.
  window.addEventListener("hashchange", () => location.reload());
}

function start() {
  for (const id of ["connect-box", "saved-box", "paste-form", "cli-box", "retry-box"]) show(id, false);
  hostStatus("");
  P.pruneExpired(stores());
  const link = P.parseLink(location.hash);
  if (link.kind === "invite") return void checkInvite(link);
  if (link.kind === "device") {
    setKind("Device key, not an invite", true);
    setText("about", "This is one machine's own access key. It isn't meant to be passed around: if you received it, tell whoever shared it so they can remove that device and send you an invite instead.");
    return;
  }
  if (link.kind === "damaged") {
    setKind(link.reason === "checksum" ? "Damaged link" : "Incomplete link", true);
    setText("about", link.reason === "checksum"
      ? "This link is damaged: it was copied incompletely or mistyped. Ask for it again."
      : "This link is missing its key, the part after #rech1_. It was probably cut off when it was copied. Ask for the full link again.");
    show("paste-form");
    return;
  }
  const saved = savedList();
  setKind(saved.length ? "Saved access" : "No link", !saved.length);
  setText("about", saved.length
    ? "This browser has access to a shared Chrome from an earlier visit."
    : "This page opens a rechrome share link. The link was cut off, or the page was opened without one: paste the full link below.");
  showSaved(saved);
  show("paste-form");
  // A reload of a connected tab, or the one remembered access: carry on as that device.
  const thisTab = saved.filter(s => !s.remembered);
  if (thisTab.length === 1) void connectDevice(thisTab[0]!.saved);
  else if (saved.length === 1) void connectDevice(saved[0]!.saved);
}

wire();
start();
