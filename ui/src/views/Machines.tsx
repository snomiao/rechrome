import { useState } from "react";
import { fmtAgo, fmtDate } from "../api";
import { describeAdminBase } from "../../../admin-client";
import { newestVersion, type Machine } from "../machines";
import type { Joining } from "../App";
import { Badge, Button, ConfirmButton, Empty, Field, Section, Version } from "../ui";

type Props = {
  machines: Machine[]; current: string | null; joining: Joining | null; wanted: string | null;
  onOpen: (m: Machine) => void; onForget: (m: Machine) => Promise<void>; onLink: (link: string) => void;
};

/** The hosted page's list of machines this browser manages, and how to add one. */
export function Machines({ machines, current, joining, wanted, onOpen, onForget, onLink }: Props) {
  const [link, setLink] = useState("");
  const newest = newestVersion(machines);
  return (
    <>
      {joining && (
        <div className={`card status-card ${joining.state === "failed" ? "join-failed" : ""}`} role="status">
          {joining.state === "confirm"
            ? <>
              <p><strong>Add the machine at {joining.base ? describeAdminBase(joining.base) : "this link"} to this browser?</strong></p>
              <p className="muted">This admin link gives this browser whole-computer access to that machine's rechrome: every share, listener and profile. It works once; only add it if you made it, on a machine you manage.</p>
              <div className="row end"><Button kind="ghost" onClick={joining.cancel}>Cancel</Button><Button kind="primary" onClick={joining.accept}>Add machine</Button></div>
            </>
            : joining.state === "working"
            ? <p>Connecting to {describeAdminBase(joining.base)}… <span className="muted">(over WebRTC this can take a few seconds)</span></p>
            : <><p><strong>Couldn't add {joining.base ? describeAdminBase(joining.base) : "this machine"}.</strong></p><p className="muted">{joining.message}</p>
              {joining.retry && <div className="row end"><Button kind="primary" onClick={joining.retry}>Try again</Button></div>}</>}
        </div>
      )}
      {wanted && !joining && (
        <div className="card status-card" role="status">
          <p>This browser has no key for <strong>{describeAdminBase(wanted)}</strong> yet. Open an admin link made on that machine, or paste it below.</p>
        </div>
      )}
      <Section title="Machines" hint="The computers this browser manages with rechrome. Each has its own key for this browser, kept in this browser only.">
        {machines.length === 0 ? <Empty>No machines yet. Add one below.</Empty> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Machine</th><th>Reached via</th><th>rechrome</th><th>Added</th><th>Last opened</th><th /></tr></thead>
            <tbody>{machines.map(m => (
              <tr key={m.id}>
                <td><strong>{m.host ?? "machine"}</strong>{m.label !== "admin" && <span className="muted"> ({m.label})</span>} {m.id === current && <Badge tone="ok">open</Badge>}</td>
                <td className="mono">{describeAdminBase(m.base)}</td>
                <td><Version version={m.version} than={newest} of="your newest machine" /></td>
                <td title={fmtDate(m.addedAt)}>{fmtAgo(m.addedAt)}</td>
                <td>{fmtAgo(m.lastUsed)}</td>
                <td className="actions">
                  <Button kind="primary" onClick={() => onOpen(m)}>Open</Button>
                  <ConfirmButton confirm="Forget it?" title="Revokes this browser's key on that machine (if it is reachable) and removes it here" onConfirm={() => onForget(m)}>Forget</ConfirmButton>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Section>
      <Section title="Add a machine" hint="Make an admin link on the machine, then open it here (or paste it). A link works once: this browser trades it for its own key.">
        <form className="card form" onSubmit={e => { e.preventDefault(); if (link.trim()) { onLink(link.trim()); setLink(""); } }}>
          <Field label="Admin link">
            <input value={link} onChange={e => setLink(e.target.value)} placeholder="https://rechrome.pages.dev/admin/#?base=…&token=rech1_admin_…" autoComplete="off" spellCheck={false} />
          </Field>
          <div className="row end"><Button kind="primary" type="submit" disabled={!link.trim()}>Add</Button></div>
        </form>
        <div className="card help">
          <p>On the machine, in a terminal:</p>
          <pre>rech admin link            # to open it from a browser on that machine{"\n"}rech admin link --webrtc   # to open it from anywhere: no public IP or open port</pre>
          <p className="muted">A link to <code>http://127.0.0.1</code> makes Chrome ask once whether this page may reach apps on your device: allow it. Over WebRTC the page and the machine connect directly, end-to-end encrypted; the signal server only introduces them.</p>
          <p className="muted">An admin key can change everything rechrome does on that machine, including making shares that run code there. Forget machines here when you leave a shared computer; on the machine, <code>rech admin ls</code> lists every browser that has one and <code>rech admin revoke &lt;name&gt;</code> ends it.</p>
        </div>
      </Section>
    </>
  );
}
