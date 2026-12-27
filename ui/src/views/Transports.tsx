import { useState } from "react";
import { api, type Flags, type HttpListener, type Link } from "../api";
import type { ViewProps } from "../App";
import { accessBody, byteSize, limitsBody, limitsForm, opensFolders, type AccessForm } from "../forms";
import { Badge, Button, ConfirmButton, Empty, ExposureBadge, Field, Lines, More, PUBLIC_SIGNAL_NOTE, Picker, Section } from "../ui";
import { LinksPanel } from "./Shares";

type FlagInfo = { flag: keyof Flags; label: string; raises: boolean; detail: string };
const FLAG_INFO: FlagInfo[] = [
  { flag: "uploads", label: "Uploads", raises: false, detail: "Devices may upload files from their machine into pages." },
  { flag: "eval", label: "Page code (eval)", raises: true, detail: "Run JavaScript in pages. Page data can be read and copied out." },
  { flag: "readSecrets", label: "Secrets & storage", raises: true, detail: "read-secret / read-storage: saved secrets and site storage can be taken." },
  { flag: "readCookies", label: "Cookies", raises: true, detail: "read-cookie: signed-in sessions can be taken and keep working after revoke." },
  { flag: "readHeaders", label: "Response headers", raises: true, detail: "read-headers: tokens in response headers can be taken." },
];
const KEEP_DOWNLOADS: FlagInfo = { flag: "keepDownloads", label: "Keep downloads", raises: false, detail: "Files that pages download go to the device. On: a copy also stays on this machine." };
const LOCAL_DOWNLOADS = { ...KEEP_DOWNLOADS, detail: "Files that pages download go to the project's folder. On: a copy also stays with the daemon." };

export function Transports({ state, refresh, notify }: ViewProps) {
  const [adding, setAdding] = useState<"http" | "rtc" | null>(null);
  const [links, setLinks] = useState<{ name: string; links: Link[] } | null>(null);
  const act = async (method: string, path: string, body?: unknown, done?: string) => {
    try { await api(method, path, body); if (done) notify(done); await refresh(); return true; }
    catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); return false; }
  };
  const http = state.listeners.filter(l => !l.management);
  const management = state.listeners.find(l => l.management);
  return (
    <>
      {links && <LinksPanel title={`Links of "${links.name}"`} links={links.links} onClose={() => setLinks(null)}
        hint={<>Secret: these hold the listener's key. Unlike an invite they work on any number of devices, none is listed here, and only a new key ends them. The other machine runs <code>rech connect '&lt;link&gt;'</code>.</>} />}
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
            {state.can?.localDownloads
              ? <div className="flags"><Flag info={LOCAL_DOWNLOADS} listener={management} act={act} /></div>
              : management.flags.keepDownloads && <p className="hint">Downloads: a copy also stays with the daemon.</p>}
          </article>
        )}
        {http.length === 0 && adding !== "http" && <Empty>No HTTP listeners. Shares can still use WebRTC.</Empty>}
        <div className="cards">{http.map(l => <ListenerCard key={l.name} listener={l} state={state} act={act} onLinks={async () => {
          try { setLinks({ name: l.name, links: (await api<{ links: Link[] }>("GET", `listeners/${encodeURIComponent(l.name)}/links`)).links }); }
          catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
        }} />)}</div>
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
              <td><span className="mono">{r.signal}</span>{r.builtin && <div className="hint">{PUBLIC_SIGNAL_NOTE}</div>}</td>
              <td>{r.ice.length ? r.ice.join(", ") : <span className="muted">STUN only</span>}</td>
              <td className="actions">{!r.builtin && <ConfirmButton confirm="Remove?" onConfirm={async () => { await act("DELETE", `rtc/${encodeURIComponent(r.name)}`, undefined, `Removed ${r.name}`); }}>Remove</ConfirmButton>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      </Section>
    </>
  );
}

type Act = (method: string, path: string, body?: unknown, done?: string) => Promise<boolean>;

/** A switch of a listener. `confirm`: what to ask before it is switched on. */
function Flag({ info: f, listener: l, act, confirm }: { info: FlagInfo; listener: HttpListener; act: Act; confirm?: string }) {
  const on = !!l.flags[f.flag], ask = confirm ?? (f.raises ? "Allow? Raises exposure" : undefined);
  const set = async () => { await act("PATCH", `listeners/${encodeURIComponent(l.name)}`, { [f.flag]: !on }, `${f.label} ${on ? "off" : "on"} for ${l.name}`); };
  return (
    <div className="flag" title={f.detail}>
      <span>{f.label}: <strong>{on ? "on" : "off"}</strong></span>
      {on || !ask ? <Button kind="ghost" onClick={set}>{on ? "Turn off" : "Turn on"}</Button> : <ConfirmButton confirm={ask} onConfirm={set}>Turn on</ConfirmButton>}
    </div>
  );
}

function ListenerCard({ listener: l, state, act, onLinks }: { onLinks: () => Promise<void>; listener: HttpListener; state: ViewProps["state"]; act: Act }) {
  // `was`: how it was when Edit was clicked.
  const [edit, setEdit] = useState<{ was: AccessForm; form: AccessForm } | null>(null);
  const change = (part: Partial<AccessForm>) => setEdit(e => e && { ...e, form: { ...e.form, ...part } });
  const path = `listeners/${encodeURIComponent(l.name)}`;
  const registered = state.profiles.filter(p => p.registered).map(p => p.key);
  const usedBy = state.shares.filter(s => !s.revokedAt && s.via.includes(l.name)).map(s => s.label);
  const limits = l.uploadLimits;
  const limited = limits && [limits.contentTypes?.join(", "), limits.maxBytes && `up to ${byteSize(limits.maxBytes)} each`].filter(Boolean).join(", ");
  return (
    <article className="card">
      <header><h3>{l.name}</h3><ExposureBadge exposure={l.exposure} /></header>
      <dl>
        <dt>Address</dt><dd className="mono">{l.address}</dd>
        <dt>Public URL</dt>
        <dd>{edit ? <input aria-label="Public URL" value={edit.form.publicUrl} onChange={e => change({ publicUrl: e.target.value })} placeholder="https://host.example/rechrome/" /> : (l.publicUrl ?? <span className="muted">none (links use the address)</span>)}</dd>
        <dt>Profiles</dt>
        <dd>{edit ? <Picker options={[...new Set([...registered, ...l.profiles, ...edit.was.profiles])]} value={edit.form.profiles} onChange={profiles => change({ profiles })} /> : l.profiles.join(", ")}</dd>
        {usedBy.length > 0 && <><dt>Shares</dt><dd>{usedBy.join(", ")}</dd></>}
        {limited && <><dt>Uploads take</dt><dd>{limited}</dd></>}
        {limits && limits.hostDirs.length > 0 && <><dt>Folders</dt><dd><span className="mono">{limits.hostDirs.join(", ")}</span> <span className="muted">{l.flags.uploads ? "(devices can take files out of them)" : "(open again when uploads are on)"}</span></dd></>}
      </dl>
      <div className="flags">
        {FLAG_INFO.map(f => <Flag key={f.flag} info={f} listener={l} act={act}
          confirm={f.flag === "uploads" && limits?.hostDirs.length ? "Turn on? Opens its folders again" : undefined} />)}
      </div>
      {limits && (
        <More>
          <Limits key={JSON.stringify(limits)} listener={l} limits={limits} usedBy={usedBy} local={!!state.can?.hostFolders} save={body => act("PATCH", path, { uploadLimits: body }, "Upload limits saved")} />
          <div className="flags">
            <Flag info={KEEP_DOWNLOADS} listener={l} act={act} />
            {state.can?.listenerLinks && <div className="flag" title="Without an invite: they hold the listener's key"><span>Links with its key</span><Button kind="ghost" onClick={onLinks}>Show</Button></div>}
          </div>
        </More>
      )}
      <footer className="actions">
        {edit
          ? <><Button kind="primary" disabled={!edit.form.profiles.length} onClick={async () => { const body = accessBody(edit.was, edit.form); if (!body || await act("PATCH", path, body, "Saved")) setEdit(null); }}>Save</Button>
            <Button kind="ghost" onClick={() => setEdit(null)}>Cancel</Button></>
          : <Button kind="ghost" onClick={() => { const now = { profiles: l.profiles, publicUrl: l.publicUrl ?? "" }; setEdit({ was: now, form: now }); }}>Edit</Button>}
        <ConfirmButton confirm="New key? Its old links stop" onConfirm={async () => { await act("POST", `${path}/rotate-key`, undefined, `New key for ${l.name}`); }}>Rotate key</ConfirmButton>
        <ConfirmButton confirm="Remove listener?" onConfirm={async () => { await act("DELETE", path, undefined, `Removed ${l.name}`); }}>Remove</ConfirmButton>
      </footer>
    </article>
  );
}

/** Which files uploads take. With folders of the machine open, the hosted page may only take those away (manage-api.ts). */
function Limits({ listener: l, limits, usedBy, local, save }: { usedBy: string[]; listener: HttpListener; limits: NonNullable<HttpListener["uploadLimits"]>; local: boolean; save: (body: object) => Promise<boolean> }) {
  const [form, setForm] = useState(() => limitsForm(limits));
  const body = limitsBody(limits, form);
  const fixed = !local && form.dirs.length > 0;
  const opens = opensFolders(limits, body, l.flags.uploads);
  const submit = async () => { if (body) await save(body); };
  return (
    <form className="form" onSubmit={e => e.preventDefault()}>
      <div className="row top-aligned">
        <Field label="Upload types" hint="Several with commas: image/*, application/pdf">
          <input value={form.types} disabled={fixed} onChange={e => setForm({ ...form, types: e.target.value })} placeholder="any type" spellCheck={false} />
        </Field>
        <Field label="Largest upload" hint="Each file: 500k, 25m or 2g">
          <input value={form.max} disabled={fixed} onChange={e => setForm({ ...form, max: e.target.value })} placeholder="no limit" spellCheck={false} />
        </Field>
      </div>
      {(local || limits.hostDirs.length > 0) && <Lines label="Folders open to uploads" value={form.dirs} onChange={dirs => setForm({ ...form, dirs })} add="Add a folder" placeholder="full path on this machine" locked={!local}
        hint={local ? "Devices can upload files from these folders of this computer, and so take them out. Only images, unless upload types say otherwise."
          : "Files of that machine that devices can take out. Here you can only take folders away; the rest is set on the machine itself."} />}
      {!l.flags.uploads && <p className="hint">Uploads are off. This applies when they are turned on.</p>}
      {opens.length > 0 && <p className="folders">Saving lets devices take files out of <span className="mono">{opens.join(", ")}</span>. {usedBy.length ? <>These shares use this listener: <strong>{usedBy.join(", ")}</strong></> : "No share uses this listener yet."}</p>}
      <div className="row end">{opens.length > 0
        ? <ConfirmButton confirm="Open to devices?" onConfirm={submit}>Save upload limits</ConfirmButton>
        : <Button kind="primary" type="submit" disabled={!body} onClick={submit}>Save upload limits</Button>}</div>
    </form>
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
  const [turn, setTurn] = useState([""]);
  return (
    <form className="card form" onSubmit={e => e.preventDefault()}>
      <h3>New WebRTC signal server</h3>
      <div className="row">
        <Field label="Signal server URL"><input value={signal} onChange={e => setSignal(e.target.value)} placeholder="https://signal.example.com" /></Field>
        <Field label="Name"><input value={name} onChange={e => setName(e.target.value)} placeholder="derived from the host" /></Field>
      </div>
      <Lines label="TURN servers (optional)" value={turn} onChange={setTurn} add="Add another" secret placeholder="turns://user:pass@turn.example.com:5349"
        hint="STUN and TURN, tried together. Stored in listeners.json on the machine." />
      <div className="row end">
        <Button kind="ghost" onClick={() => onDone(false)}>Cancel</Button>
        <Button kind="primary" type="submit" disabled={!signal} onClick={async () => {
          try { await api("POST", "rtc", { signal, name: name || undefined, turn: turn.map(t => t.trim()).filter(Boolean) }); notify("Signal server added"); await onDone(true); }
          catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
        }}>Add</Button>
      </div>
    </form>
  );
}
