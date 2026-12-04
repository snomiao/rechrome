import { api } from "../api";
import type { ViewProps } from "../App";
import { Badge, ConfirmButton, CopyButton, Empty, Section } from "../ui";

export function Profiles({ state, refresh, notify }: ViewProps) {
  const registered = state.profiles.filter(p => p.registered);
  const available = state.profiles.filter(p => !p.registered);
  const usage = (key: string) => [
    ...state.shares.filter(s => !s.revokedAt && s.profiles.includes(key)).map(s => `share ${s.label}`),
    ...state.listeners.filter(l => !l.management && l.profiles.includes(key)).map(l => `listener ${l.name}`),
  ];
  return (
    <>
      <Section title="Registered profiles" hint="Profiles rechrome can drive: the Playwright MCP Bridge extension is installed and its token is saved here.">
        {registered.length === 0 ? <Empty>None yet. Register one with <code>rech setup &lt;profile&gt;</code>.</Empty> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Profile</th><th>Chrome name</th><th>Folder</th><th>Used by</th><th /></tr></thead>
            <tbody>{registered.map(p => (
              <tr key={p.key}>
                <td>{p.key} {p.managed && <Badge tone="muted">managed</Badge>}</td>
                <td>{p.name || <span className="muted">—</span>}</td>
                <td className="mono">{p.dir}</td>
                <td>{usage(p.key).join(", ") || <span className="muted">nothing</span>}</td>
                <td className="actions">
                  {p.managed
                    ? <span className="hint">remove with <code>rech profile rm</code></span>
                    : <ConfirmButton confirm="Unregister?" title="Forget its token here. Chrome and the profile itself are untouched." onConfirm={async () => {
                        try { await api("DELETE", `profiles/${encodeURIComponent(p.key)}`); notify(`Unregistered ${p.key}`); await refresh(); }
                        catch (e) { notify(e instanceof Error ? e.message : String(e), "bad"); }
                      }}>Unregister</ConfirmButton>}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Section>
      <Section title="Other Chrome profiles" hint="Found in Chrome on this computer but not registered. Registering needs the extension, so it runs in a terminal.">
        {available.length === 0 ? <Empty>{state.chromeAccessProblem ? "The daemon can't read Chrome's profile list (see the warning above)." : "Every Chrome profile is registered."}</Empty> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Profile</th><th>Chrome name</th><th>Folder</th><th>Register</th></tr></thead>
            <tbody>{available.map(p => {
              const command = `rech setup ${JSON.stringify(p.email || p.dir)}`;
              return (
                <tr key={p.dir}>
                  <td>{p.email || <span className="muted">(no email)</span>}</td>
                  <td>{p.name}</td>
                  <td className="mono">{p.dir}</td>
                  <td className="actions"><code>{command}</code><CopyButton text={command} /></td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </Section>
    </>
  );
}
