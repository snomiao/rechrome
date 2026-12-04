import { useCallback, useEffect, useState } from "react";
import { api, ApiError, forgetKey, inApp, takeKeyFromLocation, type State } from "./api";
import { Shares } from "./views/Shares";
import { Transports } from "./views/Transports";
import { Profiles } from "./views/Profiles";
import { Sessions } from "./views/Sessions";
import { Control } from "./views/Control";

const TABS = [
  { id: "shares", label: "Shares" },
  { id: "transports", label: "Transports" },
  { id: "profiles", label: "Profiles" },
  { id: "sessions", label: "Sessions" },
  { id: "control", label: "Remote control" },
] as const;
type Tab = typeof TABS[number]["id"];

export type Notify = (message: string, tone?: "ok" | "bad") => void;
export type ViewProps = { state: State; refresh: () => Promise<void>; notify: Notify };

function initialTab(): Tab {
  try { const t = localStorage.getItem("rech-ui-tab"); if (TABS.some(x => x.id === t)) return t as Tab; } catch { /* storage blocked */ }
  return "shares";
}

export function App() {
  const [hasKey] = useState(() => inApp || !!takeKeyFromLocation());
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [toast, setToast] = useState<{ message: string; tone: "ok" | "bad" } | null>(null);

  const refresh = useCallback(async () => {
    try { setState(await api<State>("GET", "state")); setError(null); }
    catch (e) { setError({ status: e instanceof ApiError ? e.status : 0, message: e instanceof Error ? e.message : String(e) }); }
  }, []);
  const notify: Notify = useCallback((message, tone = "ok") => {
    setToast({ message, tone });
    setTimeout(() => setToast(t => t?.message === message ? null : t), tone === "bad" ? 8000 : 3000);
  }, []);

  useEffect(() => {
    if (!hasKey) return;
    void refresh();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 4000);
    return () => clearInterval(timer);
  }, [hasKey, refresh]);
  useEffect(() => { try { localStorage.setItem("rech-ui-tab", tab); } catch { /* storage blocked */ } }, [tab]);

  if (!inApp && (!hasKey || error?.status === 401)) return <NeedsLink rejected={error?.status === 401} />;

  const pending = state?.shares.reduce((n, s) => n + (s.revokedAt ? 0 : s.devices.filter(d => !d.approved).length), 0) ?? 0;
  return (
    <div className="app">
      <header className="top">
        <div className="brand"><span className="logo" aria-hidden>◐</span> rechrome</div>
        <nav className="tabs" role="tablist">
          {TABS.map(t => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>
              {t.label}{t.id === "shares" && pending > 0 && <span className="count" title="Devices waiting for approval">{pending}</span>}
            </button>
          ))}
        </nav>
        <div className="meta muted">{state ? `v${state.version}` : ""}</div>
      </header>
      {error && <div className="banner bad">Can't reach the daemon: {error.message}. Retrying…</div>}
      {state?.chromeAccessProblem && <div className="banner warn">{state.chromeAccessProblem}</div>}
      <main>
        {!state ? <p className="empty">Loading…</p> : (
          tab === "shares" ? <Shares state={state} refresh={refresh} notify={notify} />
          : tab === "transports" ? <Transports state={state} refresh={refresh} notify={notify} />
          : tab === "profiles" ? <Profiles state={state} refresh={refresh} notify={notify} />
          : tab === "sessions" ? <Sessions state={state} refresh={refresh} notify={notify} />
          : <Control state={state} refresh={refresh} notify={notify} />
        )}
      </main>
      {toast && <div className={`toast ${toast.tone}`} role="status">{toast.message}</div>}
    </div>
  );
}

function NeedsLink({ rejected }: { rejected: boolean }) {
  return (
    <div className="needs-link">
      <h1>rechrome</h1>
      <p>{rejected ? "This page's key was rejected." : "rechrome's settings open in their own window, not in a browser."}</p>
      <p>In a terminal on this machine, run:</p>
      <pre>rech ui</pre>
      <p className="muted">A browser tab is only for developing the page against a throwaway daemon (scripts/ui-dev-daemon.ts). Keeping the panel out of the browser means no browser session, extension or shared profile can reach your management key.</p>
      {rejected && <button className="btn ghost" onClick={() => { forgetKey(); location.reload(); }}>Forget the old key</button>}
    </div>
  );
}
