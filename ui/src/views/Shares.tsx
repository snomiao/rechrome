import { Fragment, useEffect, useMemo, useState } from "react";
import { api, fmtAgo, fmtDate, fmtDay, type Exposure, type Link, type Share, type State } from "../api";
import type { ViewProps } from "../App";
import { Badge, Button, ConfirmButton, CopyButton, Empty, ExposureBadge, Field, Picker, Section, Toggle, Version, useWide } from "../ui";

const EXPIRY = [["1d", "1 day"], ["7d", "7 days"], ["30d", "30 days"], ["90d", "90 days"], ["never", "Never"]] as const;

/** What a share over these transports really exposes (mirrors manage-api.ts shareExposure). */
export function previewExposure(state: State, via: string[]): Exposure {
  const levels = new Map(state.levels.map(l => [l.level, l]));
  let worst = levels.get(3)!;
  for (const name of via) {
    const l = state.listeners.find(x => x.name === name);
    if (l && l.exposure.level > worst.level) worst = l.exposure;
  }
  return worst;
}

export function Shares({ state, refresh, notify, go, focus }: ViewProps) {
  const [creating, setCreating] = useState(false);
  const [fresh, setFresh] = useState<{ label: string; links: Link[] } | null>(null);
  const wide = useWide();
  // Another tab (Audit) asked to show one share: open it and bring it into view.
  const focused = focus?.split("@")[0] ?? null;
  useEffect(() => {
    if (!focused) return;
    const t = setTimeout(() => document.getElementById(`share-${focused}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
    return () => clearTimeout(t);
  }, [focus]);
  const active = state.shares.filter(s => !s.revokedAt);
  const revoked = state.shares.filter(s => s.revokedAt);
  const list = (shares: Share[]) => wide
    ? <SharesTable shares={shares} state={state} refresh={refresh} notify={notify} go={go} focused={focused} onLinks={(label, links) => setFresh({ label, links })} />
    : <div className="cards">{shares.map(s => <ShareCard key={s.id} share={s} state={state} refresh={refresh} notify={notify} go={go} focused={focused === s.id} onLinks={(label, links) => setFresh({ label, links })} />)}</div>;
  return (
    <>
      {fresh && <LinksPanel title={`Invite for "${fresh.label}"`} links={fresh.links} onClose={() => setFresh(null)} />}
      <Section
        title="Shares"
        hint="A share lets other machines use some of this computer's Chrome profiles. Each one is labelled by what it really exposes."
        actions={!creating && <Button kind="primary" onClick={() => setCreating(true)}>New share</Button>}
      >
        {creating && <NewShare state={state} onCancel={() => setCreating(false)} onCreated={async (label, links) => { setCreating(false); setFresh({ label, links }); notify(`Share "${label}" created`); await refresh(); }} notify={notify} />}
        {active.length === 0 && !creating && <Empty>Nothing is shared yet.</Empty>}
        {active.length > 0 && list(active)}
      </Section>
      {revoked.length > 0 && (
        <Section title="Revoked" hint="These no longer work. Remove them to tidy up.">
          {list(revoked)}
        </Section>
      )}
    </>
  );
}

function NewShare({ state, onCancel, onCreated, notify }: { state: State; onCancel: () => void; onCreated: (label: string, links: Link[]) => Promise<void>; notify: ViewProps["notify"] }) {
  const registered = state.profiles.filter(p => p.registered).map(p => p.key);
  const transports = [...state.listeners.filter(l => !l.management).map(l => l.name), ...state.rtcListeners.map(l => l.name)];
  const [profiles, setProfiles] = useState<string[]>(registered.length === 1 ? registered : []);
  const [via, setVia] = useState<string[]>(state.rtcListeners.some(l => l.builtin) && transports.length === 1 ? transports : []);
  const [label, setLabel] = useState("");
  const [expires, setExpires] = useState<string>("30d");
  const [devices, setDevices] = useState("1");
  const [approve, setApprove] = useState(true);
  const [reusable, setReusable] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const exposure = useMemo(() => previewExposure(state, via), [state, via]);
  const needsConsent = exposure.level >= 4;
  const describe = (name: string) => {
    const l = state.listeners.find(x => x.name === name);
    if (l) return <>{name} <span className="muted">{l.publicUrl ?? l.address}</span> <ExposureBadge exposure={l.exposure} compact /></>;
    const r = state.rtcListeners.find(x => x.name === name);
    return <>{name} <span className="muted">WebRTC · {r ? new URL(r.signal).host : ""}</span></>;
  };
  return (
    <form className="card form" onSubmit={e => e.preventDefault()}>
      <h3>New share</h3>
      <Field label="Profiles" hint={registered.length ? undefined : "No registered profiles. Register one with rech setup <profile>."}>
        <Picker options={registered} value={profiles} onChange={setProfiles} />
      </Field>
      <Field label="Transports" hint="How the other machine reaches this one. Add more under Transports.">
        <Picker options={transports} value={via} onChange={setVia} render={describe} />
      </Field>
      <div className="row">
        <Field label="Name"><input value={label} onChange={e => setLabel(e.target.value)} placeholder="derived from the profile" pattern="[a-z0-9][a-z0-9_-]{0,39}" /></Field>
        <Field label="Share expires">
          <select value={expires} onChange={e => setExpires(e.target.value)}>{EXPIRY.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
        </Field>
        <Field label="Devices"><input type="number" min={1} max={1000} value={devices} onChange={e => setDevices(e.target.value)} /></Field>
      </div>
      <div className="row">
        <Toggle checked={approve} onChange={setApprove} label="Approve each new device here first" />
        <Toggle checked={reusable} onChange={setReusable} label="Reusable invite (many devices redeem one link)" />
      </div>
      <div className={`exposure-preview lvl${exposure.level}`}>
        <div><strong>This share exposes:</strong> <ExposureBadge exposure={exposure} /></div>
        <p>{exposure.detail}{profiles.length > 1 ? ` This applies to each of the ${profiles.length} profiles.` : ""}</p>
        {needsConsent && <Toggle checked={understood} onChange={setUnderstood} label="I understand: what is copied keeps working after I revoke." />}
      </div>
      <div className="row end">
        <Button kind="ghost" onClick={onCancel}>Cancel</Button>
        <Button kind="primary" type="submit" disabled={!profiles.length || !via.length || (needsConsent && !understood)} onClick={async () => {
          try {
            const r = await api<{ share: Share; links: Link[] }>("POST", "shares", { profiles, via, label: label || undefined, expires, devices: Number(devices) || 1, approve, reusable });
            await onCreated(r.share.label, r.links);
          } catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
        }}>Create share</Button>
      </div>
    </form>
  );
}

type ShareProps = { share: Share; state: State; refresh: () => Promise<void>; notify: ViewProps["notify"]; onLinks: (label: string, links: Link[]) => void; embedded?: boolean; go?: ViewProps["go"]; focused?: boolean };

/** When a device of the share last used it (devices report at most every 10 minutes). */
export function lastUsed(share: Pick<Share, "devices">): number | null {
  return share.devices.reduce<number | null>((m, d) => d.lastSeen && (!m || d.lastSeen > m) ? d.lastSeen : m, null);
}

const statusTone = (s: Share) => s.revokedAt ? "muted" : s.status.includes("waiting") ? "warn" : s.active ? "ok" : "bad";

type SortKey = "label" | "status" | "exposure" | "devices" | "lastUsed" | "expires";
const SORT_VALUE: Record<SortKey, (s: Share) => string | number> = {
  label: s => s.label,
  status: s => s.status,
  exposure: s => s.exposure.level,
  devices: s => s.devices.length,
  lastUsed: s => lastUsed(s) ?? 0,
  expires: s => s.expiresAt ?? Number.MAX_SAFE_INTEGER,
};

function SharesTable({ shares, focused, ...props }: Omit<ShareProps, "share" | "focused"> & { shares: Share[]; focused: string | null }) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "lastUsed", dir: -1 });
  const [open, setOpen] = useState<string | null>(focused);
  useEffect(() => { if (focused && shares.some(s => s.id === focused)) setOpen(focused); }, [focused]);
  const rows = [...shares].sort((a, b) => {
    const x = SORT_VALUE[sort.key](a), y = SORT_VALUE[sort.key](b);
    return (x < y ? -1 : x > y ? 1 : a.label.localeCompare(b.label)) * sort.dir;
  });
  const th = (key: SortKey, label: string) => (
    <th aria-sort={sort.key === key ? (sort.dir === 1 ? "ascending" : "descending") : undefined}>
      <button className="sort" onClick={() => setSort(s => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : key === "label" ? 1 : -1 }))}>
        {label}<span className="arrow">{sort.key === key ? (sort.dir === 1 ? "▲" : "▼") : ""}</span>
      </button>
    </th>
  );
  const links = async (s: Share) => {
    try { const r = await api<{ links: Link[] }>("GET", `shares/${s.id}/links`); props.onLinks(s.label, r.links); }
    catch (e) { props.notify(e instanceof Error ? e.message : String(e), "bad"); }
  };
  return (
    <div className="table-wrap">
      <table className="table shares-table">
        <thead><tr>
          {th("label", "Share")}{th("status", "Status")}{th("exposure", "Exposes")}<th>Profiles</th><th>Transports</th>
          {th("devices", "Devices")}{th("lastUsed", "Last used")}{th("expires", "Expires")}<th />
        </tr></thead>
        <tbody>{rows.map(s => {
          const used = lastUsed(s), pending = s.devices.filter(d => !d.approved).length, isOpen = open === s.id;
          return (
            <Fragment key={s.id}>
              <tr id={`share-${s.id}`} className={`share-row ${isOpen ? "open" : ""} ${focused === s.id ? "focused" : ""}`} onClick={e => { if (!(e.target as HTMLElement).closest("button")) setOpen(isOpen ? null : s.id); }}>
                <td><button className="link strong" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : s.id)}>{s.label}</button></td>
                <td><Badge tone={statusTone(s)}>{s.status}</Badge></td>
                <td><ExposureBadge exposure={s.exposure} short /></td>
                <td className="clip" title={s.profiles.join(", ")}>{s.profiles.join(", ")}</td>
                <td className="clip" title={s.via.join(", ")}>{s.via.join(", ")}</td>
                <td className="nowrap">{s.devices.length}/{s.maxDevices}{pending > 0 && <span className="pending" title="waiting for approval"> · {pending} waiting</span>}</td>
                <td className="nowrap" title={used ? fmtDate(used) : "No device has used it yet"}>{fmtAgo(used)}</td>
                <td className="nowrap" title={fmtDate(s.expiresAt)}>{fmtDay(s.expiresAt)}</td>
                <td className="actions">{!s.revokedAt && <Button kind="ghost" title="Each link holds the invite secret" onClick={() => links(s)}>Links</Button>}</td>
              </tr>
              {isOpen && <tr className="detail"><td colSpan={9}><ShareCard share={s} {...props} embedded /></td></tr>}
            </Fragment>
          );
        })}</tbody>
      </table>
    </div>
  );
}

function ShareCard({ share, state, refresh, notify, onLinks, embedded, go, focused }: ShareProps) {
  const [editing, setEditing] = useState(false);
  const [profiles, setProfiles] = useState(share.profiles);
  const act = async (method: string, path: string, body?: unknown, done?: string) => {
    try { const r = await api<{ links?: Link[] }>(method, path, body); if (r?.links) onLinks(share.label, r.links); if (done) notify(done); await refresh(); }
    catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
  };
  const registered = state.profiles.filter(p => p.registered).map(p => p.key);
  return (
    <article id={embedded ? undefined : `share-${share.id}`} className={`card share ${share.revokedAt ? "dim" : ""} ${embedded ? "embedded" : ""} ${focused ? "focused" : ""}`}>
      {embedded
        ? <p className="hint exposure-line"><ExposureBadge exposure={share.exposure} /> {share.exposure.detail}</p>
        : <header>
            <h3>{share.label}</h3>
            <Badge tone={statusTone(share)}>{share.status}</Badge>
            <ExposureBadge exposure={share.exposure} />
          </header>}
      <dl>
        <dt>Profiles</dt>
        <dd>{editing
          ? <><Picker options={[...new Set([...registered, ...share.profiles])]} value={profiles} onChange={setProfiles} />
            <div className="row"><Button kind="primary" disabled={!profiles.length} onClick={async () => { await act("PATCH", `shares/${share.id}`, { profiles }, "Profiles updated"); setEditing(false); }}>Save</Button><Button kind="ghost" onClick={() => { setProfiles(share.profiles); setEditing(false); }}>Cancel</Button></div></>
          : <>{share.profiles.join(", ")} {!share.revokedAt && <button className="link" onClick={() => setEditing(true)}>edit</button>}</>}
        </dd>
        <dt>Transports</dt><dd>{share.via.join(", ")}</dd>
        <dt>Invite</dt>
        <dd>{share.reusable ? `reusable, ${share.redeemed} of ${share.maxDevices} redeemed` : `single-use, ${share.invite.used} of ${share.invite.maxDevices} devices`} · {share.invite.state}{share.invite.expiresAt ? ` (unused until ${fmtDate(share.invite.expiresAt)})` : ""}</dd>
        <dt>Last used</dt><dd>{fmtAgo(lastUsed(share))}</dd>
        <dt>Expires</dt><dd>{fmtDate(share.expiresAt)}</dd>
        {share.approve && <><dt>Approval</dt><dd>each new device waits for you</dd></>}
      </dl>
      {share.devices.length > 0 && (
        <table className="devices">
          <thead><tr><th>Device</th><th>Status</th><th>rechrome</th><th>Added</th><th>Last used</th><th /></tr></thead>
          <tbody>{share.devices.map(d => (
            <tr key={d.id}>
              <td>{d.name} <span className="muted mono">{d.id}</span></td>
              <td>{d.approved ? <Badge tone="ok">approved</Badge> : <Badge tone="warn">waiting</Badge>}</td>
              <td><Version version={d.version} than={state.version} of="this machine's rechrome" /></td>
              <td>{fmtDate(d.addedAt)}</td>
              <td>{fmtAgo(d.lastSeen)}</td>
              <td className="actions">
                {!d.approved && !share.revokedAt && <Button kind="primary" onClick={() => act("POST", `shares/${share.id}/devices/${d.id}/approve`, undefined, `Approved ${d.name}`)}>Approve</Button>}
                <ConfirmButton confirm="Remove device?" onConfirm={() => act("DELETE", `shares/${share.id}/devices/${d.id}`, undefined, `Removed ${d.name}`)}>Remove</ConfirmButton>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <footer className="actions">
        {go && <Button kind="ghost" title="What its devices did, in the Audit tab" onClick={() => go("audit", share.id)}>Activity</Button>}
        {!share.revokedAt && <>
          <Button kind="ghost" onClick={() => act("GET", `shares/${share.id}/links`)} title="Each link holds the invite secret">Show invite links</Button>
          <ConfirmButton confirm="New invite? Old link stops" onConfirm={() => act("POST", `shares/${share.id}/rotate`, undefined, "New invite made; the old link no longer works")}>New invite</ConfirmButton>
          <Button kind="ghost" onClick={() => act("POST", `shares/${share.id}/renew`, { expires: "30d" }, "Renewed for 30 days")}>Renew 30 days</Button>
          <ConfirmButton confirm="Revoke? Devices stop now" onConfirm={() => act("POST", `shares/${share.id}/revoke`, undefined, `Revoked "${share.label}"`)}>Revoke</ConfirmButton>
        </>}
        {share.revokedAt && <ConfirmButton confirm="Delete for good?" onConfirm={() => act("DELETE", `shares/${share.id}`, undefined, `Removed "${share.label}"`)}>Delete</ConfirmButton>}
      </footer>
    </article>
  );
}

export function LinksPanel({ title, links, onClose, hint }: { title: string; links: Link[]; onClose: () => void; hint?: string }) {
  return (
    <div className="card links-panel" role="dialog" aria-label={title}>
      <header><h3>{title}</h3><Button kind="ghost" onClick={onClose}>Hide</Button></header>
      <p className="hint">{hint ?? <>Secret: anyone with a link can join until it is used or expires. Send it privately. The other machine opens it, or runs <code>rech connect '&lt;link&gt;'</code>.</>}</p>
      {links.map(l => (
        <div key={l.via} className="link-row">
          <span className="muted">{l.via}</span>
          {l.link ? <><code className="secret">{l.link}</code><CopyButton text={l.link} /></> : <span className="muted">transport removed</span>}
        </div>
      ))}
    </div>
  );
}
