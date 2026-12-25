import { ShareClient } from "./share-client.ts";
import { exchangeKey, makeIdentity, seal, unseal, type Identity } from "./quick-share-crypto.ts";
import { bearerFor } from "./admin-client.ts";
import { parseToken } from "./token.ts";

async function main() {
  const params = new URLSearchParams(location.hash.slice(1));
  const room = params.get("i") ?? "", host = params.get("host") ?? "";
  const token = parseToken(room);
  const direct = params.get("http"), signal = params.get("signal");
  if (!token.ok || token.kind !== "reusable" || !host || !!direct === !!signal) throw Error();
  const endpoint = new URL(direct || signal!);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    !(endpoint.protocol === "https:" || endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))) throw Error();
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  if (direct && new URL("request/", endpoint).href !== location.origin + location.pathname) throw Error();

  const slot = "rech-request/" + room + "/" + host;
  const saved = sessionStorage.getItem(slot);
  const session: { identity: Identity; id?: string } = saved ? JSON.parse(saved) : { identity: await makeIdentity() };
  const key = await exchangeKey(session.identity, host, room);
  sessionStorage.setItem(slot, JSON.stringify(session));
  const rtc = signal ? new ShareClient(room, endpoint.href) : undefined;
  const bearer = direct ? await bearerFor(room) : "";
  const form = document.querySelector<HTMLFormElement>("#request")!;
  const submit = document.querySelector<HTMLButtonElement>("#submit")!;
  const status = document.querySelector("#status")!;
  const link = document.querySelector<HTMLInputElement>("#link")!;
  async function call(route: string, message: unknown) {
    const body = { key: session.identity.publicKey, proof: await seal(key, route, message) };
    if (rtc) return rtc.call("POST", route, body);
    const r = await fetch(new URL(route.slice(1), endpoint), { method: "POST", redirect: "error", credentials: "omit",
      headers: { authorization: "Bearer " + bearer, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  }
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    try {
      const result = await call("/quick/status", { id: session.id });
      if (result.status === 403) { status.textContent = "This request has expired or is unavailable."; rtc?.close(); return; }
      if (result.status !== 200) throw Error();
      if (result.data.state === "denied") { status.textContent = "The host denied this request."; rtc?.close(); return; }
      if (result.data.state === "approved") {
        const grant = await unseal(key, "approved", result.data.reply);
        const url = new URL(grant.url);
        const invite = parseToken(url.hash.slice(1));
        if (!invite.ok || invite.kind !== "invite" || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw Error();
        link.value = url.href;
        document.querySelector<HTMLElement>("#grant")!.hidden = false;
        status.textContent = "Approved. Connect within 15 minutes of approval. Access lasts one hour from approval.";
        rtc?.close(); return;
      }
      status.textContent = "Waiting for approval. Your request ID is " + session.id!.slice(0, 8) + ".";
    } catch { status.textContent = "Waiting to reconnect to the host…"; }
    timer = setTimeout(poll, 2500);
  }
  document.querySelector("#copy")!.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(link.value); status.textContent = "Connection link copied."; }
    catch { link.focus(); link.select(); status.textContent = "Copy the selected connection link."; }
  });
  form.addEventListener("submit", async event => {
    event.preventDefault(); submit.disabled = true; status.textContent = "Sending your request…";
    try {
      const r = await call("/quick/request", { name: document.querySelector<HTMLInputElement>("#name")!.value });
      if (r.status !== 200 && r.status !== 201) { status.textContent = r.status === 429 ? "The host’s request list is full." : "The host could not accept this request. Check your name and invitation."; return; }
      session.id = r.data.id; sessionStorage.setItem(slot, JSON.stringify(session)); form.hidden = true; await poll();
    } catch { status.textContent = "Could not reach the host. Try again when their tray is online."; }
    finally { submit.disabled = false; }
  });
  addEventListener("pagehide", () => { clearTimeout(timer); rtc?.close(); });
  if (session.id) await poll();
  else { form.hidden = false; status.textContent = ""; }
}
main().catch(() => { document.querySelector("#status")!.textContent = "Open the full Quick Share invitation from the host in a browser with secure storage."; });
