import { api, fmtAgo } from "../api";
import type { ViewProps } from "../App";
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
  return (
    <Section title="Browser sessions" hint="Tab groups rechrome is driving since the daemon started. Closing one closes its tabs.">
      {state.sessions.length === 0 ? <Empty>No sessions yet.</Empty> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Session</th><th>Profile</th><th>Who</th><th>rechrome</th><th>Last used</th><th /></tr></thead>
          <tbody>{state.sessions.map(s => (
            <tr key={s.id}>
              <td>{s.name} <span className="muted mono">{s.id}</span> {s.live ? <Badge tone="ok">open</Badge> : <Badge tone="muted">idle</Badge>}</td>
              <td>{s.profile ?? <span className="muted">—</span>}</td>
              <td>{ownerLabel(s.owner, state.shares)} <span className="muted">{s.client}</span></td>
              <td><Version version={s.version} than={state.version} of="this machine's rechrome" /></td>
              <td>{fmtAgo(s.lastUsed)}</td>
              <td className="actions"><ConfirmButton confirm="Close its tabs?" onConfirm={async () => {
                try { await api("DELETE", `sessions/${encodeURIComponent(s.id)}`); notify(`Closed ${s.name}`); await refresh(); }
                catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
              }}>Close</ConfirmButton></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </Section>
  );
}
