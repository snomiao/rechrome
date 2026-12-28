import { api, fmtAgo } from "../api";
import type { ViewProps } from "../App";
import { sessionPath } from "../computers";
import { Badge, ConfirmButton, Empty, Section, Version } from "../ui";

function ownerLabel(owner: string, shares: ViewProps["state"]["shares"]) {
  if (owner.startsWith("share:")) {
    const [, shareId, deviceId] = owner.split(":");
    const share = shares.find(s => s.id === shareId);
    const device = share?.devices.find(d => d.id === deviceId);
    return <>share <strong>{share?.label ?? shareId}</strong>{device ? ` / ${device.name}` : ""}</>;
  }
  if (owner.startsWith("listener:")) return <>listener <strong>{owner.slice("listener:".length)}</strong></>;
  return owner;
}

export function Sessions({ state, refresh, notify }: ViewProps) {
  // Those that this computer has opened on another one, which alone knows when they were last used.
  const elsewhere = state.computers?.sessions ?? [], hasOthers = !!state.computers?.computers.length;
  const close = (s: { id: string; name: string; computerId?: string }) => <ConfirmButton confirm="Close its tabs?" working="Closing…" onConfirm={async () => {
    try { const { note } = await api<{ note?: string }>("DELETE", sessionPath(s)); notify(note ?? `Closed ${s.name}`); await refresh(); }
    catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
  }}>Close</ConfirmButton>;
  return (
    <Section title="Browser sessions" hint="Tab groups rechrome is driving since the daemon started. Closing one closes its tabs.">
      {state.sessions.length + elsewhere.length === 0 ? <Empty>No sessions yet.</Empty> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Session</th>{hasOthers && <th>Computer</th>}<th>Profile</th><th>Who</th><th>rechrome</th><th>Last used</th><th /></tr></thead>
          <tbody>{state.sessions.map(s => (
            <tr key={s.id}>
              <td>{s.name} <span className="muted mono">{s.id}</span> {s.live ? <Badge tone="ok">open</Badge> : <Badge tone="muted">idle</Badge>}</td>
              {hasOthers && <td>here</td>}
              <td>{s.profile ?? <span className="muted">—</span>}</td>
              <td>{ownerLabel(s.owner, state.shares)} <span className="muted">{s.client}</span></td>
              <td><Version version={s.version} than={state.version} of="this machine's rechrome" /></td>
              <td>{fmtAgo(s.lastUsed)}</td>
              <td className="actions">{close(s)}</td>
            </tr>
          ))}{elsewhere.map(s => (
            <tr key={`${s.computer} ${s.id}`}>
              <td>{s.name} <span className="muted mono">{s.id}</span></td>
              <td>{s.computer}</td>
              <td>{s.profile}</td>
              <td><span className="muted">{s.client}</span></td>
              <td><Version version={state.computers?.computers.find(c => c.name === s.computer)?.version} than={state.version} of="this machine's rechrome" /></td>
              <td>opened {fmtAgo(s.since)}</td>
              <td className="actions">{close(s)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </Section>
  );
}
