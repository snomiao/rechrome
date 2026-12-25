import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { ViewProps } from "../App";
import { Button, Empty, Field, Section, Toggle } from "../ui";
import { parseRefs, type Ref } from "../refs";

type Result = { status: number; stdout: string; stderr: string; image?: string; text?: string };
const INTERACTIVE = new Set(["link", "button", "textbox", "searchbox", "combobox", "checkbox", "radio", "tab", "menuitem", "option", "switch", "slider", "spinbutton"]);

export function Control({ state, notify }: ViewProps) {
  const registered = state.profiles.filter(p => p.registered).map(p => p.key);
  const [profile, setProfile] = useState(() => { try { const p = localStorage.getItem("rech-ui-profile"); if (p && registered.includes(p)) return p; } catch { /* storage blocked */ } return registered[0] ?? ""; });
  const [session, setSession] = useState("ui");
  const [url, setUrl] = useState("https://");
  const [shot, setShot] = useState<string | null>(null);
  const [refs, setRefs] = useState<Ref[]>([]);
  const [onlyInteractive, setOnlyInteractive] = useState(true);
  const [output, setOutput] = useState("");
  const [live, setLive] = useState(false);
  const [text, setText] = useState("");
  const busy = useRef(false);

  useEffect(() => { try { if (profile) localStorage.setItem("rech-ui-profile", profile); } catch { /* storage blocked */ } }, [profile]);

  const run = async (command: string, args: string[] = [], quiet = false): Promise<Result | null> => {
    if (!profile) { notify("Pick a registered profile first", "bad"); return null; }
    busy.current = true;
    try {
      const r = await api<Result>("POST", "control", { profile, session, command, args });
      if (!quiet || r.status !== 0) setOutput(`$ ${command} ${args.join(" ")}\n${(r.stdout + r.stderr).trim()}`);
      if (r.image) setShot(r.image);
      if (command === "snapshot") {
        if (r.text) setRefs(parseRefs(r.text));
        else setOutput(`$ snapshot\n${(r.stdout + r.stderr).trim()}`); // withheld, or no page yet
      }
      return r;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setOutput(`$ ${command} ${args.join(" ")}\n${message}`);
      if (!quiet) notify(message, "bad");
      return null;
    } finally { busy.current = false; }
  };
  /** After an action, show where it led. */
  const refreshView = async () => { await run("screenshot", [], true); await run("snapshot", [], true); };
  const act = async (command: string, args: string[] = []) => { const r = await run(command, args); if (r && r.status === 0) await refreshView(); };

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { if (!busy.current && document.visibilityState === "visible") void run("screenshot", [], true); }, 2500);
    return () => clearInterval(t);
  }, [live, profile, session]);

  if (!registered.length) return <Section title="Remote control"><Empty>Register a profile first (<code>rech setup &lt;profile&gt;</code>).</Empty></Section>;
  const shown = onlyInteractive ? refs.filter(r => INTERACTIVE.has(r.role)) : refs;
  return (
    <Section title="Remote control" hint={<>Drives the chosen profile in its own tab group (session <code>{session}</code>) in that profile's Chrome window, as any rech command does.</>}>
      <div className="row">
        <Field label="Profile"><select value={profile} onChange={e => { setProfile(e.target.value); setShot(null); setRefs([]); }}>{registered.map(p => <option key={p}>{p}</option>)}</select></Field>
        <Field label="Session"><input value={session} onChange={e => setSession(e.target.value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "ui")} /></Field>
      </div>
      <form className="urlbar" onSubmit={e => { e.preventDefault(); void act(shot ? "goto" : "open", [url]); }}>
        <input value={url} onChange={e => setUrl(e.target.value)} aria-label="URL" />
        <Button kind="primary" type="submit">Go</Button>
        <Button kind="ghost" onClick={() => act("go-back")}>Back</Button>
        <Button kind="ghost" onClick={() => act("go-forward")}>Forward</Button>
        <Button kind="ghost" onClick={() => act("reload")}>Reload</Button>
        <Button kind="ghost" onClick={refreshView}>Refresh view</Button>
        <Button kind="ghost" onClick={async () => { await run("tab-list"); }}>Tabs</Button>
        <Toggle checked={live} onChange={setLive} label="Live" title="Take a screenshot every 2.5 s" />
      </form>
      <div className="control">
        <div className="screen">
          {shot ? <img src={shot} alt="Screenshot of the controlled tab" /> : <Empty>Open a URL, or press Refresh view to see the session's current tab.</Empty>}
        </div>
        <aside className="elements">
          <div className="row between">
            <strong>Elements</strong>
            <Toggle checked={onlyInteractive} onChange={setOnlyInteractive} label="interactive only" />
          </div>
          <div className="type-row">
            <input value={text} onChange={e => setText(e.target.value)} placeholder="Text to fill or type" />
            <Button kind="ghost" disabled={!text} onClick={() => act("type", [text])}>Type</Button>
            <Button kind="ghost" onClick={() => act("press", ["Enter"])}>Enter</Button>
          </div>
          {shown.length === 0 ? <p className="hint">No elements yet; press Refresh view.</p> : (
            <ul>{shown.map(r => (
              <li key={r.ref} style={{ paddingLeft: onlyInteractive ? 0 : r.depth * 8 }}>
                <span className="role">{r.role}</span> <span className="name">{r.name || <span className="muted">(no name)</span>}</span>
                <span className="ref-actions">
                  <button className="link" onClick={() => act("click", [r.ref])}>click</button>
                  {["textbox", "searchbox", "combobox", "spinbutton"].includes(r.role) && <button className="link" disabled={!text} onClick={() => act("fill", [r.ref, text])}>fill</button>}
                </span>
              </li>
            ))}</ul>
          )}
        </aside>
      </div>
      {output && <pre className="output">{output}</pre>}
      <div className="row end"><Button kind="ghost" onClick={async () => { const r = await run("close"); if (r?.status === 0 || r?.status === 3) { setShot(null); setRefs([]); } /* 3: ended, but a tab stayed open */ }}>Close this session</Button></div>
    </Section>
  );
}
