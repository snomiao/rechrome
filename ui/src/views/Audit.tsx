import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, fmtDate, type AuditEntry, type AuditReply, type State } from "../api";
import type { ViewProps } from "../App";
import { Badge, Button, Empty, Section } from "../ui";

// The audit trail (audit.ts on the daemon, GET /api/audit): what each client did with this
// computer's Chrome and what happened to each share and admin link, newest first. Refreshes
// while open; each row links to its share.

type Filters = { share: string; device: string; profile: string; kind: string };
const PAGE = 100;
const REFRESH_MS = 4000;

const SHARE_EVENTS: Record<string, string> = {
  created: "Share created", rotated: "New invite (the old link stopped working)", revoked: "Share revoked", renewed: "Share renewed",
  profiles: "Profiles changed", deleted: "Share deleted", expired: "Share expired", redeemed: "Invite redeemed",
  approved: "Device approved", "device-removed": "Device removed", "invite-refused": "Invite refused",
  "computer-added": "Computer added", "computer-removed": "Computer removed", "computer-changed": "Computer changed", "computer-renamed": "Computer renamed",
  "computer-account": "Account accepted for a computer", "computer-choice": "Choosing among computers",
};
const ADMIN_EVENTS: Record<string, string> = {
  "link-created": "Admin link made", "link-opened": "Admin link opened", "link-refused": "Admin link refused",
  "link-revoked": "Admin key revoked", "link-deleted": "Admin link deleted", "transport-added": "Admin transport added",
  "transport-removed": "Admin transport removed", api: "Admin key changed a setting",
};
const TRANSPORTS: Record<string, string> = { loopback: "this machine", lan: "LAN", tailscale: "Tailscale", webrtc: "WebRTC", proxy: "via a proxy" };

function query(filters: Filters, extra: Record<string, string | number>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) if (v) p.set(k, v);
  for (const [k, v] of Object.entries(extra)) p.set(k, String(v));
  return `audit?${p}`;
}

/** Newer entries on top, each once. */
function merge(newer: AuditEntry[], older: AuditEntry[]): AuditEntry[] {
  const seen = new Set(older.map(e => e.id));
  return [...newer.filter(e => !seen.has(e.id)), ...older];
}

const fmtTime = (t: number) => {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : fmtDate(t);
};

export function Audit({ state, go, focus }: ViewProps) {
  const [filters, setFilters] = useState<Filters>(() => ({ share: focus ?? "", device: "", profile: "", kind: "" }));
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState("~/.rechrome/audit.jsonl");
  const generation = useRef(0); // answers for older filters are dropped
  const newest = useRef<number | undefined>(undefined);
  useEffect(() => { newest.current = entries[0]?.t; }, [entries]);
  useEffect(() => { if (focus) setFilters(f => ({ ...f, share: focus, device: "" })); }, [focus]);

  const key = JSON.stringify(filters);
  useEffect(() => {
    const gen = ++generation.current;
    setLoading(true);
    setEntries([]);
    setMore(false);
    api<AuditReply>("GET", query(filters, { limit: PAGE }))
      .then(r => { if (gen !== generation.current) return; setEntries(r.entries); setMore(r.more); if (r.file) setFile(r.file); setError(null); })
      .catch(e => { if (gen === generation.current) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (gen === generation.current) setLoading(false); });
    const timer = setInterval(async () => {
      if (document.visibilityState !== "visible" || gen !== generation.current) return;
      try {
        const since = newest.current;
        const r = await api<AuditReply>("GET", query(filters, since ? { since, limit: 1000 } : { limit: PAGE }));
        if (gen !== generation.current) return;
        // A gap too large to fill: start over from the newest page.
        if (since && r.more) { setEntries(r.entries.slice(0, PAGE)); setMore(true); }
        else setEntries(old => merge(r.entries, old));
        setError(null);
      } catch (e) { if (gen === generation.current) setError(e instanceof Error ? e.message : String(e)); }
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [key]);

  const older = useCallback(async () => {
    const gen = generation.current;
    const before = entries[entries.length - 1]?.t;
    if (!before) return;
    try {
      const r = await api<AuditReply>("GET", query(filters, { before, limit: PAGE }));
      if (gen !== generation.current) return;
      setEntries(old => { const seen = new Set(old.map(o => o.id)); return [...old, ...r.entries.filter(x => !seen.has(x.id))]; });
      setMore(r.more);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [entries, filters]);

  const set = (k: keyof Filters) => (e: { target: { value: string } }) => setFilters(f => ({ ...f, [k]: e.target.value, ...(k === "share" ? { device: "" } : {}) }));
  const devices = state.shares.filter(s => !filters.share || s.id === filters.share).flatMap(s => s.devices.map(d => ({ id: d.id, label: filters.share ? d.name : `${s.label} / ${d.name}` })));
  const profiles = state.profiles.filter(p => p.registered).map(p => p.key);
  const filtered = Object.values(filters).some(Boolean);

  return (
    <Section
      title="Audit"
      hint={<>What every client did with this computer's Chrome, and what happened to each share and admin link, newest first. Kept only on this machine ({file}); typed text, secrets and keys are never recorded.</>}
    >
      <div className="audit-filters">
        <label className="field"><span className="label">Share</span>
          <select value={filters.share} onChange={set("share")}>
            <option value="">All</option>
            {state.shares.map(s => <option key={s.id} value={s.id}>{s.label}{s.revokedAt ? " (revoked)" : ""}</option>)}
            {filters.share && !state.shares.some(s => s.id === filters.share) && <option value={filters.share}>{filters.share}</option>}
          </select>
        </label>
        <label className="field"><span className="label">Device</span>
          <select value={filters.device} onChange={set("device")} disabled={!devices.length}>
            <option value="">All</option>
            {devices.map(d => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">Profile</span>
          <select value={filters.profile} onChange={set("profile")}>
            <option value="">All</option>
            {profiles.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">Kind</span>
          <select value={filters.kind} onChange={set("kind")}>
            <option value="">All</option>
            <option value="command">Browser commands</option>
            <option value="share">Share events</option>
            <option value="admin">Admin access</option>
          </select>
        </label>
        {filtered && <Button kind="ghost" onClick={() => setFilters({ share: "", device: "", profile: "", kind: "" })}>Clear</Button>}
      </div>
      {error && <div className="banner bad audit-error">Can't read the audit trail: {error}</div>}
      {loading && !entries.length ? <Empty>Loading…</Empty>
        : !entries.length ? <Empty>{filtered ? "Nothing matches these filters." : "Nothing recorded yet. Every command a client sends shows up here."}</Empty>
        : <ol className="audit">{entries.map(e => <Row key={e.id} e={e} state={state} go={go} />)}</ol>}
      {more && <div className="row end audit-more"><Button kind="ghost" onClick={older}>Older entries</Button></div>}
    </Section>
  );
}

function Row({ e, state, go }: { e: AuditEntry; state: State; go?: ViewProps["go"] }) {
  const tone = e.result === "ok" ? "ok" : e.result ? "bad" : undefined;
  const label = e.kind === "share" ? SHARE_EVENTS[e.event ?? ""] ?? e.event : e.kind === "admin" ? ADMIN_EVENTS[e.event ?? ""] ?? e.event : null;
  return (
    <li className={`audit-row ${e.result ?? "event"}`}>
      <div className="audit-head">
        <time dateTime={new Date(e.t).toISOString()} title={new Date(e.t).toLocaleString()}>{fmtTime(e.t)}</time>
        {e.result && <Badge tone={tone}>{e.result}</Badge>}
        {e.secret && <Badge tone="warn">secret</Badge>}
        <span className="audit-who"><Who e={e} state={state} go={go} /></span>
        {e.transport && <span className="muted audit-via">{TRANSPORTS[e.transport] ?? e.transport}{e.listener ? ` · ${e.listener}` : ""}{e.addr ? ` · ${e.addr}` : ""}</span>}
      </div>
      <div className="audit-what">
        {e.kind === "command"
          ? e.cmd ? <code className="mono">{[e.cmd, ...e.args ?? []].join(" ")}</code> : <span className="muted">A command, refused before it was read</span>
          : <><strong>{label}</strong>{e.device && <> · {e.device.name} <span className="muted mono">{e.device.id}</span></>}{e.detail && <span className="muted"> · {e.detail}</span>}</>}
      </div>
      {e.reason && <div className="audit-reason">{e.reason}</div>}
      <Meta e={e} />
    </li>
  );
}

function Who({ e, state, go }: { e: AuditEntry; state: State; go?: ViewProps["go"] }) {
  const parts: ReactNode[] = [];
  if (e.share) {
    const live = state.shares.find(s => s.id === e.share!.id);
    parts.push(live && go
      ? <button key="s" className="link strong" title="Show this share" onClick={() => go("shares", e.share!.id)}>{e.share.label}</button>
      : <strong key="s" title={live ? undefined : "This share was deleted"}>{e.share.label}</strong>);
    if (e.kind === "command" && e.device) parts.push(<span key="d"> / {e.device.name}</span>);
    if (e.auth === "invite" && e.kind === "command") parts.push(<span key="i" className="muted"> (invite)</span>);
  } else if (e.admin) {
    parts.push(<span key="a">admin key <strong>{e.admin.label}</strong>{e.admin.name ? <span className="muted"> ({e.admin.name})</span> : null}</span>);
  } else if (e.auth === "listener") {
    const l = state.listeners.find(x => x.name === e.listener);
    parts.push(l?.management ? <span key="l">this machine's key</span> : <span key="l">listener <strong>{e.listener}</strong> key</span>);
  } else if (e.auth === "unknown") parts.push(<span key="u" className="muted">an unknown key</span>);
  if (e.by && e.kind !== "command") parts.push(<span key="b" className="muted"> by {byLabel(e.by)}</span>);
  return <>{parts}</>;
}

function byLabel(by: NonNullable<AuditEntry["by"]>): string {
  switch (by.kind) {
    case "terminal": return "this machine (terminal)";
    case "settings": return "this machine (settings)";
    case "admin": return `admin key ${by.label}${by.name ? ` (${by.name})` : ""}`;
    case "invite": return "the invite's holder";
    case "daemon": return "rechrome";
    default: return "?";
  }
}

function Meta({ e }: { e: AuditEntry }) {
  const bits: ReactNode[] = [];
  if (e.profile) bits.push(<span key="p">profile {e.profile}</span>);
  if (e.session) bits.push(<span key="s" className="mono">session {e.session}</span>);
  if (e.client && !e.share) bits.push(<span key="c">client {e.client}</span>);
  if (e.url) bits.push(<span key="u" className="audit-url" title={e.url}>{e.url}</span>);
  if (e.host) bits.push(<span key="h">on {e.host}</span>);
  if (e.upload) bits.push(<span key="up">file {e.upload.name ?? "?"}{e.upload.size != null ? ` (${e.upload.size} bytes)` : ""}</span>);
  if (e.files?.length) bits.push(<span key="f">→ {e.files.join(", ")}</span>);
  if (e.ms != null) bits.push(<span key="ms">{e.ms < 1000 ? `${e.ms} ms` : `${(e.ms / 1000).toFixed(1)} s`}</span>);
  if (!bits.length) return null;
  return <div className="audit-meta muted">{bits.map((b, i) => <span key={i}>{i ? " · " : ""}{b}</span>)}</div>;
}
