import { useState } from "react";
import { api, type Flags, type HttpListener } from "../api";
import type { ViewProps } from "../App";
import { Badge, Button, ConfirmButton, Empty, ExposureBadge, Field, Picker, Section } from "../ui";

const FLAG_INFO: { flag: keyof Flags; label: string; raises: boolean; detail: string }[] = [
  { flag: "uploads", label: "Uploads", raises: false, detail: "Devices may upload files from their machine into pages." },
  { flag: "eval", label: "Page code (eval)", raises: true, detail: "Run JavaScript in pages. Page data can be read and copied out." },
  { flag: "readSecrets", label: "Secrets & storage", raises: true, detail: "read-secret / read-storage: saved secrets and site storage can be taken." },
  { flag: "readCookies", label: "Cookies", raises: true, detail: "read-cookie: signed-in sessions can be taken and keep working after revoke." },
  { flag: "readHeaders", label: "Response headers", raises: true, detail: "read-headers: tokens in response headers can be taken." },
  { flag: "fetch", label: "Fetch URLs", raises: true, detail: "rech fetch: the host fetches a URL with these profiles' cookies and sends the body; same-origin as an open tab unless 'any origin' is also on. The cookies themselves are never exposed." },
  { flag: "fetchAnyOrigin", label: "Fetch any origin", raises: true, detail: "With Fetch on, also allow fetching URLs that are not the origin of any open tab." },
  { flag: "pdf", label: "Print to PDF", raises: false, detail: "rech pdf: the host prints the current tab to PDF and sends it." },
];

export function Transports({ state, refresh, notify }: ViewProps) {
  const [adding, setAdding] = useState<"http" | "rtc" | null>(null);
  const act = async (method: string, path: string, body?: unknown, done?: string) => {
    try { await api(method, path, body); if (done) notify(done); await refresh(); return true; }
    catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); return false; }
  };
  const http = state.listeners.filter(l => !l.management);
  const management = state.listeners.find(l => l.management);
  return (
    <>
      <Section
        title="HTTP listeners"
        hint="An address and port other machines connect to (LAN, tailscale, or local behind a proxy). Each has its own key and its own permissions."
        actions={adding !== "http" && <Button kind="primary" onClick={() => setAdding("http")}>Add listener</Button>}
      >
        {adding === "http" && <AddHttp state={state} onDone={async ok => { setAdding(null); if (ok) await refresh(); }} notify={notify} />}
        {management && (
          <article className="card">
            <header><h3>{management.name}</h3><Badge tone="muted">management</Badge><ExposureBadge exposure={management.exposure} /></header>
            <p className="hint">{management.address} · this page and every local <code>rech</code> command use it. It never leaves this machine.</p>
          </article>
        )}
        {http.length === 0 && adding !== "http" && <Empty>No HTTP listeners. Shares can still use WebRTC.</Empty>}
        <div className="cards">{http.map(l => <ListenerCard key={l.name} listener={l} state={state} act={act} />)}</div>
      </Section>
      <Section
        title="WebRTC signal servers"
        hint="Reach this machine from any network. The signal server only introduces the two sides; browser traffic is end-to-end encrypted."
        actions={adding !== "rtc" && <Button kind="primary" onClick={() => setAdding("rtc")}>Add signal server</Button>}
      >
        {adding === "rtc" && <AddRtc onDone={async ok => { setAdding(null); if (ok) await refresh(); }} notify={notify} />}
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Name</th><th>Signal server</th><th>TURN</th><th /></tr></thead>
          <tbody>{state.rtcListeners.map(r => (
            <tr key={r.name}>
              <td>{r.name} {r.builtin && <Badge tone="muted">built in</Badge>}</td>
              <td className="mono">{r.signal}</td>
              <td>{r.ice.length ? r.ice.join(", ") : <span className="muted">STUN only</span>}</td>
              <td className="actions">{!r.builtin && <ConfirmButton confirm="Remove?" onConfirm={async () => { await act("DELETE", `rtc/${encodeURIComponent(r.name)}`, undefined, `Removed ${r.name}`); }}>Remove</ConfirmButton>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      </Section>
    </>
  );
}

function ListenerCard({ listener: l, state, act }: { listener: HttpListener; state: ViewProps["state"]; act: (m: string, p: string, b?: unknown, d?: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [profiles, setProfiles] = useState(l.profiles);
  const [publicUrl, setPublicUrl] = useState(l.publicUrl ?? "");
  const path = `listeners/${encodeURIComponent(l.name)}`;
  const registered = state.profiles.filter(p => p.registered).map(p => p.key);
  const usedBy = state.shares.filter(s => !s.revokedAt && s.via.includes(l.name)).map(s => s.label);
  return (
    <article className="card">
      <header><h3>{l.name}</h3><ExposureBadge exposure={l.exposure} /></header>
      <dl>
        <dt>Address</dt><dd className="mono">{l.address}</dd>
        <dt>Public URL</dt>
        <dd>{editing ? <input value={publicUrl} onChange={e => setPublicUrl(e.target.value)} placeholder="https://host.example/rechrome/" /> : (l.publicUrl ?? <span className="muted">none (links use the address)</span>)}</dd>
        <dt>Profiles</dt>
        <dd>{editing ? <Picker options={[...new Set([...registered, ...l.profiles])]} value={profiles} onChange={setProfiles} /> : l.profiles.join(", ")}</dd>
        {usedBy.length > 0 && <><dt>Shares</dt><dd>{usedBy.join(", ")}</dd></>}
      </dl>
      <div className="flags">
        {FLAG_INFO.map(f => {
          const on = l.flags[f.flag];
          const label = <>{f.label}: <strong>{on ? "on" : "off"}</strong></>;
          return (
            <div key={f.flag} className="flag" title={f.detail}>
              <span>{label}</span>
              {on || !f.raises
                ? <Button kind="ghost" onClick={async () => { await act("PATCH", path, { [f.flag]: !on }, `${f.label} ${on ? "off" : "on"} for ${l.name}`); }}>{on ? "Turn off" : "Turn on"}</Button>
                : <ConfirmButton confirm="Allow? Raises exposure" onConfirm={async () => { await act("PATCH", path, { [f.flag]: true }, `${f.label} on for ${l.name}`); }}>Turn on</ConfirmButton>}
            </div>
          );
        })}
      </div>
      <footer className="actions">
        {editing
          ? <><Button kind="primary" disabled={!profiles.length} onClick={async () => { if (await act("PATCH", path, { profiles, publicUrl: publicUrl || null }, "Saved")) setEditing(false); }}>Save</Button>
            <Button kind="ghost" onClick={() => { setProfiles(l.profiles); setPublicUrl(l.publicUrl ?? ""); setEditing(false); }}>Cancel</Button></>
          : <Button kind="ghost" onClick={() => setEditing(true)}>Edit</Button>}
        <ConfirmButton confirm="New key? Its old links stop" onConfirm={async () => { await act("POST", `${path}/rotate-key`, undefined, `New key for ${l.name}`); }}>Rotate key</ConfirmButton>
        <ConfirmButton confirm="Remove listener?" onConfirm={async () => { await act("DELETE", path, undefined, `Removed ${l.name}`); }}>Remove</ConfirmButton>
      </footer>
    </article>
  );
}

function AddHttp({ state, onDone, notify }: { state: ViewProps["state"]; onDone: (ok: boolean) => Promise<void>; notify: ViewProps["notify"] }) {
  const registered = state.profiles.filter(p => p.registered).map(p => p.key);
  const choices = state.networks.length ? state.networks : [{ kind: "local" as const, address: "127.0.0.1", label: "Local" }];
  const [listen, setListen] = useState(choices.find(c => c.kind === "lan")?.address ?? choices[0]!.address);
  const [name, setName] = useState("");
  const [port, setPort] = useState("");
  const [prefix, setPrefix] = useState("");
  const [profiles, setProfiles] = useState<string[]>(registered.length === 1 ? registered : []);
  return (
    <form className="card form" onSubmit={e => e.preventDefault()}>
      <h3>New HTTP listener</h3>
      <Field label="Reachable from">
        <select value={listen} onChange={e => setListen(e.target.value)}>
          {choices.map(c => <option key={c.address} value={c.address}>{c.label} ({c.address})</option>)}
        </select>
      </Field>
      <div className="row">
        <Field label="Name"><input value={name} onChange={e => setName(e.target.value)} placeholder="derived from the address" /></Field>
        <Field label="Port"><input value={port} onChange={e => setPort(e.target.value)} placeholder="a free one" inputMode="numeric" /></Field>
        <Field label="Path prefix" hint="for a reverse proxy, e.g. /rechrome/"><input value={prefix} onChange={e => setPrefix(e.target.value)} placeholder="/" /></Field>
      </div>
      <Field label="Profiles"><Picker options={registered} value={profiles} onChange={setProfiles} /></Field>
      <p className="hint">New listeners start at "Whole profile, while connected". Turn on more afterwards if you need it.</p>
      <div className="row end">
        <Button kind="ghost" onClick={() => onDone(false)}>Cancel</Button>
        <Button kind="primary" type="submit" disabled={!profiles.length} onClick={async () => {
          try {
            await api("POST", "listeners", { listen, name: name || undefined, port: port || undefined, prefix: prefix || undefined, profiles });
            notify("Listener added; the daemon opens it within a second"); await onDone(true);
          } catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
        }}>Add listener</Button>
      </div>
    </form>
  );
}

function AddRtc({ onDone, notify }: { onDone: (ok: boolean) => Promise<void>; notify: ViewProps["notify"] }) {
  const [signal, setSignal] = useState("");
  const [name, setName] = useState("");
  const [turn, setTurn] = useState("");
  return (
    <form className="card form" onSubmit={e => e.preventDefault()}>
      <h3>New WebRTC signal server</h3>
      <div className="row">
        <Field label="Signal server URL"><input value={signal} onChange={e => setSignal(e.target.value)} placeholder="https://signal.example.com" /></Field>
        <Field label="Name"><input value={name} onChange={e => setName(e.target.value)} placeholder="derived from the host" /></Field>
      </div>
      <Field label="TURN server (optional)" hint="turns://user:pass@turn.example.com:5349. Stored in listeners.json on this machine.">
        <input type="password" autoComplete="off" value={turn} onChange={e => setTurn(e.target.value)} />
      </Field>
      <div className="row end">
        <Button kind="ghost" onClick={() => onDone(false)}>Cancel</Button>
        <Button kind="primary" type="submit" disabled={!signal} onClick={async () => {
          try { await api("POST", "rtc", { signal, name: name || undefined, turn: turn ? [turn] : [] }); notify("Signal server added"); await onDone(true); }
          catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
        }}>Add</Button>
      </div>
    </form>
  );
}
