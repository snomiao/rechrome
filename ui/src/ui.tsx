import { useState, type ReactNode } from "react";
import type { Exposure } from "./api";

export function Button(props: { onClick?: () => unknown; children: ReactNode; kind?: "primary" | "ghost" | "danger"; disabled?: boolean; type?: "button" | "submit"; title?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type={props.type ?? "button"}
      className={`btn ${props.kind ?? ""}`}
      disabled={props.disabled || busy}
      title={props.title}
      onClick={props.onClick ? async () => { setBusy(true); try { await props.onClick!(); } finally { setBusy(false); } } : undefined}
    >{props.children}</button>
  );
}

/** A destructive action: the first click arms it, the second (within 4 s) does it. */
export function ConfirmButton(props: { onConfirm: () => Promise<void> | void; children: ReactNode; confirm?: string; title?: string }) {
  const [armed, setArmed] = useState(false);
  return armed
    ? <Button kind="danger" title={props.title} onClick={async () => { setArmed(false); await props.onConfirm(); }}>{props.confirm ?? "Confirm"}</Button>
    : <Button kind="ghost" title={props.title} onClick={() => { setArmed(true); setTimeout(() => setArmed(false), 4000); }}>{props.children}</Button>;
}

export function ExposureBadge({ exposure, compact }: { exposure: Exposure; compact?: boolean }) {
  return <span className={`exposure lvl${exposure.level}`} title={exposure.detail}>{compact ? `L${exposure.level}` : exposure.label}</span>;
}

export function Badge({ children, tone }: { children: ReactNode; tone?: "ok" | "warn" | "bad" | "muted" }) {
  return <span className={`badge ${tone ?? ""}`}>{children}</span>;
}

export function Section({ title, actions, children, hint }: { title: string; actions?: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <section className="section">
      <header><h2>{title}</h2>{actions && <div className="actions">{actions}</div>}</header>
      {hint && <p className="hint">{hint}</p>}
      {children}
    </section>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return <label className="field"><span className="label">{label}</span>{children}{hint && <span className="hint">{hint}</span>}</label>;
}

export function Toggle({ checked, onChange, label, disabled, title }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean; title?: string }) {
  return (
    <label className={`toggle ${disabled ? "disabled" : ""}`} title={title}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button kind="ghost" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard blocked: the text stays selectable */ }
    }}>{done ? "Copied" : label}</Button>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

/** Checkbox chips for picking several names. */
export function Picker({ options, value, onChange, render }: { options: string[]; value: string[]; onChange: (v: string[]) => void; render?: (o: string) => ReactNode }) {
  if (!options.length) return <span className="hint">None available.</span>;
  return (
    <div className="picker">
      {options.map(o => (
        <label key={o} className={`chip ${value.includes(o) ? "on" : ""}`}>
          <input type="checkbox" checked={value.includes(o)} onChange={e => onChange(e.target.checked ? [...value, o] : value.filter(x => x !== o))} />
          {render ? render(o) : o}
        </label>
      ))}
    </div>
  );
}
