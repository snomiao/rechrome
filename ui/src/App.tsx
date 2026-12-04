import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, forgetKey, inApp, setConnection, takeKeyFromLocation, type State } from "./api";
import { openAdmin, parseAdminBase, formatAdminBase, describeAdminBase, redeemAdmin } from "../../admin-client";
import { loadMachines, saveMachines, currentMachine, rememberCurrent, linkFromLocation, showBase, browserName, newId, type Machine } from "./machines";
import { Shares } from "./views/Shares";
import { Transports } from "./views/Transports";
import { Profiles } from "./views/Profiles";
import { Sessions } from "./views/Sessions";
import { Control } from "./views/Control";
import { Admin } from "./views/Admin";
import { Machines } from "./views/Machines";

const TABS = [
  { id: "shares", label: "Shares" },
  { id: "transports", label: "Transports" },
  { id: "profiles", label: "Profiles" },
  { id: "sessions", label: "Sessions" },
  { id: "control", label: "Remote control" },
  { id: "admin", label: "Admin access" },
] as const;
type Tab = typeof TABS[number]["id"];

export type Notify = (message: string, tone?: "ok" | "bad") => void;
export type ViewProps = { state: State; refresh: () => Promise<void>; notify: Notify };
type Failure = { status: number; message: string };

function initialTab(): Tab {
  try { const t = localStorage.getItem("rech-ui-tab"); if (TABS.some(x => x.id === t)) return t as Tab; } catch { /* storage blocked */ }
  return "shares";
}

function useToast() {
  const [toast, setToast] = useState<{ message: string; tone: "ok" | "bad" } | null>(null);
  const notify: Notify = useCallback((message, tone = "ok") => {
    setToast({ message, tone });
    setTimeout(() => setToast(t => t?.message === message ? null : t), tone === "bad" ? 8000 : 3000);
  }, []);
  return { notify, toastView: toast && <div className={`toast ${toast.tone}`} role="status">{toast.message}</div> };
}

export function App() {
  // The app window (Tauri), a development tab with #key=…, or the hosted page.
  const [mode] = useState(() => inApp ? "app" : takeKeyFromLocation() ? "dev" : "hosted");
  if (mode === "hosted") return <Hosted />;
  return <Panel failure={(f, retry) => mode === "dev" && f.status === 401 ? <NeedsKey /> : <div className="banner bad">Can't reach the daemon: {f.message}. {retry}</div>} />;
}

/** The settings themselves, for whatever machine api() currently talks to. */
function Panel({ switcher, failure }: { switcher?: ReactNode; failure: (f: Failure, retry: ReactNode) => ReactNode }) {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<Failure | null>(null);
  const [tab, setTab] = useState<Tab>(initialTab);
  const { notify, toastView } = useToast();

  const refresh = useCallback(async () => {
    try { setState(await api<State>("GET", "state")); setError(null); }
    catch (e) { setError({ status: e instanceof ApiError ? e.status : 0, message: e instanceof Error ? e.message : String(e) }); }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 4000);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => { try { localStorage.setItem("rech-ui-tab", tab); } catch { /* storage blocked */ } }, [tab]);

  const banner = error && failure(error, state ? "Retrying…" : "");
  if (banner && !state && error?.status === 401 && !switcher && !inApp) return <>{banner}</>;
  const pending = state?.shares.reduce((n, s) => n + (s.revokedAt ? 0 : s.devices.filter(d => !d.approved).length), 0) ?? 0;
  return (
    <div className="app">
      <header className="top">
        <div className="brand"><span className="logo" aria-hidden>◐</span> rechrome</div>
        {switcher}
        <nav className="tabs" role="tablist">
          {TABS.map(t => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>
              {t.label}{t.id === "shares" && pending > 0 && <span className="count" title="Devices waiting for approval">{pending}</span>}
            </button>
          ))}
        </nav>
        <div className="meta muted">{state ? `v${state.version}` : ""}</div>
      </header>
      {banner}
      {state?.chromeAccessProblem && <div className="banner warn">{state.chromeAccessProblem}</div>}
      <main>
        {!state ? <p className="empty">{error ? "Not connected." : "Loading…"}</p> : (
          tab === "shares" ? <Shares state={state} refresh={refresh} notify={notify} />
          : tab === "transports" ? <Transports state={state} refresh={refresh} notify={notify} />
          : tab === "profiles" ? <Profiles state={state} refresh={refresh} notify={notify} />
          : tab === "sessions" ? <Sessions state={state} refresh={refresh} notify={notify} />
          : tab === "admin" ? <Admin state={state} refresh={refresh} notify={notify} />
          : <Control state={state} refresh={refresh} notify={notify} />
        )}
      </main>
      {toastView}
    </div>
  );
}

function NeedsKey() {
  return (
    <div className="needs-link">
      <h1>rechrome</h1>
      <p>This page's key was rejected.</p>
      <p className="muted">This tab is for developing the page against a throwaway daemon (scripts/ui-dev-daemon.ts). To manage a machine from a browser, open an admin link from it: <code>rech admin link</code>.</p>
      <button className="btn ghost" onClick={() => { forgetKey(); location.reload(); }}>Forget the old key</button>
    </div>
  );
}

// ---- the hosted page: several machines, each with this browser's own admin key ---------------

export type Joining = { base: string; state: "working" | "failed"; message?: string; retry?: () => void };
const attempted = new Set<string>(); // a link's invite is single-use: never try one twice

/** Revoke this browser's key on its machine (best effort: the machine may be off). */
export async function revokeOwn(m: Machine): Promise<void> {
  const base = parseAdminBase(m.base);
  if (!base || !m.grant) return;
  const conn = openAdmin(base, m.token, { timeoutMs: 8000 });
  try { await Promise.race([conn.request("POST", `admin/grants/${encodeURIComponent(m.grant)}/revoke`, {}), new Promise(r => setTimeout(r, 10_000))]); }
  catch { /* unreachable: it still expires on its own */ }
  finally { conn.close(); }
}

function Hosted() {
  const [machines, setMachines] = useState<Machine[]>(loadMachines);
  const [current, setCurrent] = useState<string | null>(null);
  const [view, setView] = useState<"panel" | "machines">("panel");
  const [joining, setJoining] = useState<Joining | null>(null);
  const [wanted, setWanted] = useState<string | null>(null); // a ?base= this browser has no key for
  const [connected, setConnected] = useState<string | null>(null);
  const { notify, toastView } = useToast();

  const update = useCallback((list: Machine[]) => { saveMachines(list); setMachines(list); }, []);
  const select = useCallback((id: string | null) => {
    const list = loadMachines();
    const m = list.find(x => x.id === id) ?? null;
    setCurrent(m?.id ?? null);
    rememberCurrent(m?.id ?? null);
    showBase(m?.base);
    setWanted(null);
    if (m) { setView("panel"); update(list.map(x => x === m ? { ...x, lastUsed: Date.now() } : x)); }
    else setView("machines");
  }, [update]);

  const join = useCallback(async (baseText: string | undefined, invite: string) => {
    if (attempted.has(invite)) return;
    attempted.add(invite);
    const base = baseText ? parseAdminBase(baseText) : null;
    setView("machines");
    if (!base) { setJoining({ base: baseText ?? "", state: "failed", message: "This link doesn't say where the machine answers (its base). Make a new one on the machine: rech admin link" }); return; }
    const formatted = formatAdminBase(base);
    setJoining({ base: formatted, state: "working" });
    try {
      const r = await redeemAdmin(base, invite, browserName());
      const list = loadMachines();
      // One key per machine and way in: a newer link replaces this browser's older key for it.
      const replaced = list.filter(m => m.base === formatted && m.host === r.host);
      const m: Machine = { id: newId(), base: formatted, token: r.token, label: r.label, grant: r.id, host: r.host, addedAt: Date.now() };
      update([m, ...list.filter(x => !replaced.includes(x))]);
      for (const old of replaced) void revokeOwn(old);
      setJoining(null);
      select(m.id);
      notify(`Added ${r.host ?? describeAdminBase(formatted)}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // fetch says only "Failed to fetch" when Chrome's Local Network Access permission was refused.
      const network = base.kind === "http" && /failed to fetch|networkerror|load failed/i.test(message);
      // Nothing reached the machine, so the invite is unspent: it can be tried again from here.
      setJoining({
        base: formatted, state: "failed", message: network ? `${message}. ${unreachableHint(formatted)}` : message,
        ...(network ? { retry: () => { attempted.delete(invite); void join(baseText, invite); } } : {}),
      });
    }
  }, [notify, select, update]);

  // The address bar: a link's invite is redeemed (and removed at once); a bare base focuses that machine.
  useEffect(() => {
    const follow = () => {
      const { base, token } = linkFromLocation();
      if (token) { showBase(base && parseAdminBase(base) ? base : undefined); void join(base, token); return; }
      const list = loadMachines();
      if (base) {
        const parsed = parseAdminBase(base);
        const formatted = parsed ? formatAdminBase(parsed) : base;
        const m = list.filter(x => x.base === formatted).sort((a, b) => (b.lastUsed ?? b.addedAt) - (a.lastUsed ?? a.addedAt))[0];
        if (m) return select(m.id);
        setWanted(formatted);
        setView("machines");
        return;
      }
      const remembered = currentMachine();
      select(list.find(m => m.id === remembered)?.id ?? list[0]?.id ?? null);
    };
    follow();
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, [join, select]);

  const machine = machines.find(m => m.id === current) ?? null;
  useEffect(() => {
    if (!machine) { setConnection(null); setConnected(null); return; }
    const base = parseAdminBase(machine.base);
    if (!base) return;
    const conn = openAdmin(base, machine.token);
    setConnection(conn);
    setConnected(machine.id);
    return () => { conn.close(); setConnection(null); };
  }, [machine?.id, machine?.token, machine?.base]);

  const forget = async (m: Machine) => {
    await revokeOwn(m);
    const list = loadMachines().filter(x => x.id !== m.id);
    update(list);
    if (current === m.id) select(list[0]?.id ?? null);
    notify(`Forgot ${m.host ?? describeAdminBase(m.base)}`);
  };

  const switcher = (
    <select className="switcher" aria-label="Machine" value={current ?? ""} onChange={e => e.target.value === "+" ? setView("machines") : select(e.target.value)}>
      {machines.map(m => <option key={m.id} value={m.id}>{machineName(m)}</option>)}
      <option value="+">Machines…</option>
    </select>
  );

  if (view === "machines" || !machine) {
    return (
      <div className="app">
        <header className="top">
          <div className="brand"><span className="logo" aria-hidden>◐</span> rechrome</div>
          <div className="tabs"><button className="on" aria-selected>Machines</button></div>
          {machine && <button className="btn ghost" onClick={() => setView("panel")}>Back to {machineName(machine)}</button>}
        </header>
        <main>
          <Machines machines={machines} current={current} joining={joining} wanted={wanted}
            onOpen={m => select(m.id)} onForget={forget} onLink={link => {
              const parsed = /#/.test(link) ? link.slice(link.indexOf("#")) : "";
              if (!parsed) { notify("Paste the whole admin link (it has #?base=…&token=…)", "bad"); return; }
              location.hash = parsed; // the hashchange handler redeems it, as if the link was opened
            }} />
        </main>
        {toastView}
      </div>
    );
  }
  if (connected !== machine.id) return null;
  return (
    <Panel key={machine.id} switcher={switcher} failure={(f, retry) => (
      <div className="banner bad">
        {f.status === 401 || f.status === 403
          ? <>This browser's key for {machineName(machine)} no longer works: {f.message} <button className="link" onClick={() => void forget(machine)}>Forget it</button>, then open a new link from that machine (<code>rech admin link</code>).</>
          : <>Can't reach {machineName(machine)}: {f.message} {unreachableHint(machine.base)} {retry}</>}
      </div>
    )} />
  );
}

export function machineName(m: Machine): string {
  return `${m.host ?? "machine"}${m.label && m.label !== "admin" ? ` (${m.label})` : ""} · ${describeAdminBase(m.base)}`;
}

function unreachableHint(baseText: string): string {
  const base = parseAdminBase(baseText);
  if (base?.kind !== "http") return "";
  const host = new URL(base.url).hostname;
  const local = /^(127\.|localhost$|\[::1\]$)/.test(host);
  return local
    ? "Is rech serve running on this computer (rech status)? Chrome also asks once whether this page may reach apps on your device: allow it (if you blocked it: the icon left of the address → Site settings → Local network access, then open the link again)."
    : "Is rech serve running there, and is this address reachable from here? Chrome asks once whether this page may reach your local network: allow it (site settings → Local network access).";
}
