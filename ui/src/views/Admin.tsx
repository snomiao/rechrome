import { useState } from "react";
import { api, fmtAgo, fmtDate, fmtDay, type AdminGrant, type Link } from "../api";
import type { ViewProps } from "../App";
import { adminLinkBody, adminLinkReady, EXPIRY, linkLifetimes } from "../forms";
import { Badge, Button, ConfirmButton, Duration, Empty, Field, More, PUBLIC_SIGNAL_NOTE, Section, Toggle } from "../ui";
import { LinksPanel } from "./Shares";

const tone = (g: AdminGrant) => g.revokedAt ? "muted" : !g.active ? "bad" : g.browser ? "ok" : "warn";

/** Admin links: which browsers can open these settings (https://rechrome.pages.dev/admin/). */
export function Admin({ state, refresh, notify }: ViewProps) {
  const [creating, setCreating] = useState(false);
  const [fresh, setFresh] = useState<{ label: string; links: Link[] } | null>(null);
  if (!state.admin) return <Empty>This machine's rech daemon is older than admin links. Update it: bun add -g rechrome, then oxmgr restart rechrome.</Empty>;
  const { grants, transports } = state.admin;
  const local = state.caller !== "admin";
  const act = async (method: string, path: string, done: string) => {
    try { await api(method, path, method === "POST" ? {} : undefined); notify(done); await refresh(); }
    catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
  };
  return (
    <>
      {fresh && <LinksPanel title={`Admin link "${fresh.label}"`} links={fresh.links} onClose={() => setFresh(null)}
        hint="Secret, and whole computer: open one of these once, in the browser you'll manage this machine from. That browser keeps its own key and the link stops working." />}
      <Section
        title="Admin access"
        hint={<>Browsers that can open these settings at <a href={state.admin.page} target="_blank" rel="noreferrer">{state.admin.page.replace(/^https:\/\//, "")}</a>. Each is <strong>whole computer</strong> access: it can change every share and listener here, and a share it makes can run code. It is never itself a way into a browser profile.</>}
        actions={local && !creating && <Button kind="primary" onClick={() => setCreating(true)}>New admin link</Button>}
      >
        {creating && <NewLink state={state} hasRtc={transports.some(t => t.kind === "webrtc")} onCancel={() => setCreating(false)} notify={notify}
          onCreated={async (label, links) => { setCreating(false); setFresh({ label, links }); await refresh(); }} />}
        {!local && <p className="hint">New admin links are made on the machine itself (its settings window, or <code>rech admin link</code>), so a lost key can't make itself new ones.</p>}
        {grants.length === 0 ? <Empty>No admin links yet.{local ? " Make one to manage this machine from a browser." : ""}</Empty> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Link</th><th>Status</th><th>Browser</th><th>Last used</th><th>Expires</th><th /></tr></thead>
            <tbody>{grants.map(g => (
              <tr key={g.id} className={g.revokedAt ? "dim" : ""}>
                <td><strong>{g.label}</strong> {g.self && <Badge tone="ok">this browser</Badge>}</td>
                <td><Badge tone={tone(g)}>{g.status}</Badge></td>
                <td>{g.browser ? <span title={`since ${fmtDate(g.browser.addedAt)}`}>{g.browser.name}</span> : <span className="muted" title={g.inviteExpiresAt ? `The link can be opened until ${fmtDate(g.inviteExpiresAt)}` : undefined}>not opened yet</span>}</td>
                <td title={fmtDate(g.browser?.lastSeen)}>{g.browser ? fmtAgo(g.browser.lastSeen) : "—"}</td>
                <td title={fmtDate(g.expiresAt)}>{fmtDay(g.expiresAt)}</td>
                <td className="actions">
                  {!g.revokedAt && g.active && <ConfirmButton confirm={g.self ? "Revoke this browser?" : "Revoke?"} onConfirm={() => act("POST", `admin/grants/${encodeURIComponent(g.id)}/revoke`, `Revoked "${g.label}"`)}>Revoke</ConfirmButton>}
                  {(!g.active || g.revokedAt) && <ConfirmButton confirm="Remove?" onConfirm={() => act("DELETE", `admin/grants/${encodeURIComponent(g.id)}`, `Removed "${g.label}"`)}>Remove</ConfirmButton>}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Section>
      <Section title="Admin transports" hint="Where the hosted page reaches this machine. They never carry a share or a browser session: only these settings.">
        {transports.length === 0 ? <Empty>None yet: making an admin link adds one.</Empty> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Name</th><th>Kind</th><th>Base</th><th /></tr></thead>
            <tbody>{transports.map(t => (
              <tr key={t.name}>
                <td><strong>{t.name}</strong></td>
                <td>{t.kind === "webrtc" ? "WebRTC" : "HTTP"}</td>
                <td className="mono">{t.base}{t.kind === "http" && !t.publicUrl && <span className="muted"> ({t.address})</span>}</td>
                <td className="actions">{local && <ConfirmButton confirm="Remove it?" title="Links over it stop working" onConfirm={() => act("DELETE", `admin/transports/${encodeURIComponent(t.name)}`, `Removed ${t.name}`)}>Remove</ConfirmButton>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Section>
    </>
  );
}

function NewLink({ state, hasRtc, onCancel, onCreated, notify }: { state: ViewProps["state"]; hasRtc: boolean; onCancel: () => void; onCreated: (label: string, links: Link[]) => Promise<void>; notify: ViewProps["notify"] }) {
  const [label, setLabel] = useState("");
  const [expires, setExpires] = useState<string | null>("30d");
  const [webrtc, setWebrtc] = useState(hasRtc);
  const [ttl, setTtl] = useState<string | null>("");
  const [signal, setSignal] = useState("");
  const [listen, setListen] = useState("");
  const [port, setPort] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const form = { label, expires, ttl, webrtc, signal, listen, port, publicUrl };
  return (
    <form className="card form" onSubmit={e => e.preventDefault()}>
      <h3>New admin link</h3>
      <div className="row top-aligned">
        <Field label="Name"><input value={label} onChange={e => setLabel(e.target.value)} placeholder="admin" pattern="[a-z0-9][a-z0-9_-]{0,39}" /></Field>
        <Duration label="Access lasts" value={expires} onChange={setExpires} options={EXPIRY} />
      </div>
      <Toggle checked={webrtc} onChange={setWebrtc} label="Also reachable from anywhere over WebRTC (no public IP or open port)" />
      {webrtc && !signal.trim() && <p className="hint">Over rechrome.pages.dev. {PUBLIC_SIGNAL_NOTE}</p>}
      <More>
        <div className="row top-aligned">
          <Duration label="Link can be opened for" value={ttl} onChange={setTtl} options={linkLifetimes("24 hours")} />
          {webrtc && <Field label="Signal server"><input value={signal} onChange={e => setSignal(e.target.value)} placeholder="https://rechrome.pages.dev/" /></Field>}
        </div>
        {state.can?.adminSocket && (
          <div className="row top-aligned">
            <Field label="HTTP address">
              <select value={listen} onChange={e => setListen(e.target.value)}>
                <option value="">Only if needed</option>
                <option value="local">This computer (127.0.0.1)</option>
                {state.networks.filter(n => n.kind === "tailscale").map(n => <option key={n.address} value={n.address}>Tailscale ({n.address})</option>)}
              </select>
            </Field>
            <Field label="Port"><input value={port} onChange={e => setPort(e.target.value)} placeholder="a free one" inputMode="numeric" /></Field>
            <Field label="Public address" hint="Where an HTTPS proxy on this computer passes it on."><input value={publicUrl} onChange={e => setPublicUrl(e.target.value)} placeholder="https://host.example/" /></Field>
          </div>
        )}
      </More>
      <div className="row end">
        <Button kind="ghost" onClick={onCancel}>Cancel</Button>
        <Button kind="primary" type="submit" disabled={!adminLinkReady(form)} onClick={async () => {
          try {
            const r = await api<{ grant: AdminGrant; links: { via: string; link: string }[] }>("POST", "admin/grants", adminLinkBody(form));
            await onCreated(r.grant.label, r.links);
          } catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
        }}>Make link</Button>
      </div>
    </form>
  );
}
