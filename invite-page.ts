// What an invite link gives, before anyone redeems it: the share page (public/share/, see
// share-page-ui.ts) connects like `rech connect` does (same room, same sealed channel), asks for
// /ping and shows the answer as text. Checking never redeems the invite.
import { ConnectError, ShareClient, deriveRoom } from "./share-client.ts";

export { deriveRoom };

export type PingInfo = {
  share?: string; kind?: "invite" | "device"; expiresAt?: number; profiles?: string[] | "*";
  /** The host computer's name (daemons from this page's release on). */
  host?: string;
  /** The host's rechrome and the protocol it speaks (peer-version.ts), from daemons that say. */
  version?: string; protocol?: number;
  device?: { id: string; name: string; approved: boolean };
  invite?: { state: "open" | "used" | "expired"; maxDevices: number; used: number; expiresAt?: number };
  profileInfo?: { key: string; name: string; registered: boolean }[];
  sessions?: { name: string; device: string }[];
  degraded?: boolean; chromeAccessProblem?: string;
};
export type InviteResult =
  | { state: "online"; info: PingInfo }
  | { state: "offline" }                  // nobody holds this link's room
  | { state: "no-path" }                  // a host is there, but no connection from this browser
  | { state: "unknown" }                  // the signal server didn't tell us
  | { state: "failed"; reason: string };  // unverified or refused: nothing from it is shown

const NO_PROOF = "The host couldn't prove it holds this link's secret, so nothing it sent is shown.";

/** What a failed connection means for the invite's status line. */
export function inviteFailure(error: unknown, hostSeen: boolean): InviteResult {
  if (!(error instanceof ConnectError)) return { state: "failed", reason: error instanceof Error ? error.message : String(error) };
  if (error.code === "offline") return { state: "offline" };
  if (error.code === "no-proof") return { state: "failed", reason: NO_PROOF };
  if (error.code === "refused") return { state: "failed", reason: error.step === "signal" && /refused/.test(error.message) ? "The signal server refused this link." : error.message };
  return hostSeen ? { state: "no-path" } : { state: "unknown" };
}

/** /ping over a connected client; the client stays open (the page redeems over it next). */
export async function pingInvite(client: ShareClient): Promise<InviteResult> {
  try {
    const { status, data } = await client.call("GET", "/ping");
    if (status !== 200 || !data || data.error) return { state: "failed", reason: data?.error ?? `The host answered ${status}.` };
    return { state: "online", info: data };
  } catch (error) {
    return { state: "failed", reason: client.connected ? (error instanceof Error ? error.message : String(error)) : "The connection to the host was lost." };
  }
}

export async function fetchInviteInfo(token: string, opts: { signal: string; RTCPeerConnection?: any; timeoutMs?: number; onHost?: () => void }): Promise<InviteResult> {
  const client = new ShareClient(token, opts.signal, { RTCPeerConnection: opts.RTCPeerConnection, timeoutMs: opts.timeoutMs ?? 20_000, onProgress: p => { if (p === "host") opts.onHost?.(); } });
  try {
    await client.connect();
    return await pingInvite(client);
  } catch (error) {
    return inviteFailure(error, client.diag.hostSeen);
  } finally { client.close(); }
}

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** What to show for a result, line by line. Host data, so it only ever becomes text. */
export function inviteLines(r: InviteResult): { text: string; list?: boolean }[] {
  if (r.state === "offline") return [{ text: "○ Host offline: nobody is answering this link. Its rech daemon may be down, or the link expired or was revoked. Ask the host to check." }];
  if (r.state === "no-path") return [{ text: "● Host online, but no direct path from this browser, so no details here. The connect command may still work from your machine." }];
  if (r.state === "unknown") return [{ text: "Couldn't check the host. You can still try the command." }];
  if (r.state === "failed") return [{ text: `Couldn't read this link's details: ${r.reason}` }];
  const { info } = r;
  const out: { text: string; list?: boolean }[] = [{ text: `● Host online${typeof info.version === "string" ? `, rechrome ${info.version}` : ""}` }];
  out.push({ text: `Share: ${info.share ?? "?"}, ${info.expiresAt ? `until ${when(info.expiresAt)}` : "no end date"}` });
  if (info.invite) {
    const { state, used, maxDevices, expiresAt } = info.invite;
    if (state === "open") out.push({ text: `Invite: open, ${used} of ${maxDevices} device${maxDevices === 1 ? "" : "s"} joined${expiresAt ? `, expires ${when(expiresAt)}` : ""}` });
    if (state === "used") out.push({ text: "Invite: already used, so it can't connect anything else. Ask the host for a fresh one; if you didn't use it, tell them, since someone else did." });
    if (state === "expired") out.push({ text: "Invite: expired unused, so it can't connect anything. Ask the host for a fresh one." });
  }
  if (info.device) out.push({ text: `This is the link of device ${info.device.name}${info.device.approved ? "" : ", still waiting for the host's approval"}.` });
  if (info.profileInfo) {
    out.push({ text: "Profiles:" });
    for (const p of info.profileInfo) out.push({ text: `${p.name ? `${p.name} (${p.key})` : p.key}${p.registered ? "" : ": not set up on the host"}`, list: true });
  } else {
    if (Array.isArray(info.profiles)) out.push({ text: `Profiles: ${info.profiles.join(", ")}` });
    out.push({ text: "This host's rech daemon is an older version; updating it shows more here." });
  }
  if (info.sessions) {
    if (info.sessions.length) {
      out.push({ text: "Open sessions:" });
      for (const s of info.sessions) out.push({ text: `${s.name} (device ${s.device})`, list: true });
    } else out.push({ text: "No open sessions." });
  }
  if (info.chromeAccessProblem) out.push({ text: `Host problem: ${info.chromeAccessProblem}` });
  if (info.degraded) out.push({ text: "Recent browser commands on this host timed out." });
  return out;
}

export function renderInvite(el: any, r: InviteResult, doc: any): void {
  el.textContent = "";
  for (const line of inviteLines(r)) {
    const row = doc.createElement("div");
    row.textContent = line.list ? `  • ${line.text}` : line.text;
    el.append(row);
  }
}
