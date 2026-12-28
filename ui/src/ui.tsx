import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Exposure } from "./api";
import { typedTime } from "./forms";
import { isOlder } from "../../peer-version";

export function Button(props: { onClick?: () => unknown; children: ReactNode; kind?: "primary" | "ghost" | "danger"; disabled?: boolean; type?: "button" | "submit"; title?: string; working?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type={props.type ?? "button"}
      className={`btn ${props.kind ?? ""}`}
      disabled={props.disabled || busy}
      aria-busy={busy || undefined}
      title={props.title}
      onClick={props.onClick ? async () => { setBusy(true); try { await props.onClick!(); } finally { setBusy(false); } } : undefined}
    >{busy && props.working ? props.working : props.children}</button>
  );
}

/**
 * The buttons at the end of a form. While the request runs, "Cancel" is off: it couldn't stop it. `canStop`: the request
 * changes nothing, so it can be left.
 */
export function FormEnd({ onCancel, cancel = "Cancel", canStop, onGo, ...go }: { onCancel?: () => void; cancel?: string; canStop?: boolean; onGo: () => Promise<unknown>; children: ReactNode; kind?: "primary" | "danger"; working: string; disabled?: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="row end">
      {onCancel && <Button kind="ghost" disabled={busy && !canStop} onClick={onCancel}>{cancel}</Button>}
      <Button kind="primary" type="submit" {...go} onClick={async () => { setBusy(true); try { await onGo(); } finally { setBusy(false); } }} />
    </div>
  );
}

/** A click sooner than this after the question appeared belongs to a double click: nobody has read it. */
const READ_MS = 500;
/** A destructive action: the first click arms it, the second (within 4 s) does it. `working`: what it says meanwhile. */
export function ConfirmButton(props: { onConfirm: () => unknown; children: ReactNode; confirm?: string; title?: string; working?: string }) {
  const [armed, setArmed] = useState(false), since = useRef(0);
  return armed
    ? <Button kind="danger" title={props.title} working={props.working} onClick={async () => { if (performance.now() - since.current < READ_MS) return; setArmed(false); await props.onConfirm(); }}>{props.confirm ?? "Confirm"}</Button>
    : <Button kind="ghost" title={props.title} working={props.working} onClick={() => { since.current = performance.now(); setArmed(true); setTimeout(() => setArmed(false), 4000); }}>{props.children}</Button>;
}

const SHORT: Record<number, string> = { 3: "While connected", 4: "Page data readable", 5: "Credentials can leave", 7: "Whole computer" };

export function ExposureBadge({ exposure, compact, short }: { exposure: Exposure; compact?: boolean; short?: boolean }) {
  const text = compact ? `L${exposure.level}` : short ? SHORT[exposure.level] ?? exposure.label : exposure.label;
  return <span className={`exposure lvl${exposure.level}`} title={`${exposure.label}: ${exposure.detail}`}>{text}</span>;
}

/** True while the window is at least `minWidth` wide. */
export function useWide(minWidth = 900): boolean {
  const query = `(min-width: ${minWidth}px)`;
  const [wide, setWide] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia(query);
    const on = () => setWide(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return wide;
}

export function Badge({ children, tone }: { children: ReactNode; tone?: "ok" | "warn" | "bad" | "muted" }) {
  return <span className={`badge ${tone ?? ""}`}>{children}</span>;
}

/** A peer's rechrome version, marked when it is older than `than` (what it is compared with, named by `of`). */
export function Version({ version, than, of }: { version?: string | null; than?: string; of: string }) {
  if (!version) return <span className="muted" title="It hasn't said: a rechrome from before versions were reported, or not seen since">—</span>;
  const older = !!than && isOlder({ version }, than);
  return <span className="mono" title={older ? `Older than ${of} (${than})` : undefined}>{version}{older && <> <Badge tone="warn">older</Badge></>}</span>;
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

/** A switch that is only over when the machine has answered. */
export function LiveToggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => Promise<unknown>; label: ReactNode }) {
  const [wanted, setWanted] = useState<boolean | null>(null);
  return <Toggle checked={wanted ?? checked} disabled={wanted !== null} label={<>{label}{wanted !== null && <span className="muted" role="status"> Saving…</span>}</>}
    onChange={async v => { setWanted(v); try { await onChange(v); } finally { setWanted(null); } }} />;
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

/** A field with several controls: a group, since a <label> belongs to one. */
export function Group({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return <div className="field" role="group" aria-label={label}><span className="label">{label}</span>{children}{hint && <span className="hint">{hint}</span>}</div>;
}

/** Options that few need. */
export function More({ children, label = "More" }: { children: ReactNode; label?: string }) {
  return <details className="more"><summary>{label}</summary><div className="more-body">{children}</div></details>;
}

/** A length of time: one of the usual ones, or any other as the command line takes it. null: Other… is chosen and nothing typed. */
export function Duration({ label, value, onChange, options }: { label: string; value: string | null; onChange: (v: string | null) => void; options: readonly (readonly [string, string])[] }) {
  const [own, setOwn] = useState(false);
  return (
    <Group label={label}>
      <div className="duration">
        <select aria-label={label} value={own ? "own" : value ?? ""} onChange={e => { const other = e.target.value === "own"; setOwn(other); onChange(other ? null : e.target.value); }}>
          {options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          <option value="own">Other…</option>
        </select>
        {own && <input autoFocus required aria-label={`${label}: other`} value={value ?? ""} onChange={e => onChange(typedTime(e.target.value))} placeholder="36h, 10d or 2w" />}
      </div>
    </Group>
  );
}

/** Said wherever the built-in signal server is used, as the command line does (DEFAULT_RTC_NOTE in listeners.ts). */
export const PUBLIC_SIGNAL_NOTE = "Free public server for trying it out, may be slow or down. You can run your own.";

/** Files of the machine that devices can take, on everything that gives access to them. */
export function FolderNote({ folders }: { folders: string[] }) {
  return folders.length ? <p className="folders">Devices can also take files out of these folders of this computer: <span className="mono">{folders.join(", ")}</span></p> : null;
}

/** Several values of one kind, a line each. `locked`: they can only be removed. */
export function Lines({ label, value, onChange, add, placeholder, hint, secret, locked }: { label: string; value: string[]; onChange: (v: string[]) => void; add: string; placeholder?: string; hint?: ReactNode; secret?: boolean; locked?: boolean }) {
  return (
    <Group label={label} hint={hint}>
      {value.map((line, i) => (
        <div key={i} className="line">
          <input aria-label={`${label} ${i + 1}`} type={secret ? "password" : "text"} autoComplete="off" spellCheck={false} readOnly={locked} value={line} placeholder={placeholder}
            onChange={e => onChange(value.map((x, j) => j === i ? e.target.value : x))} />
          <Button kind="ghost" onClick={() => onChange(value.filter((_, j) => j !== i))}>Remove</Button>
        </div>
      ))}
      {!locked && <div><Button kind="ghost" onClick={() => onChange([...value, ""])}>{add}</Button></div>}
    </Group>
  );
}
