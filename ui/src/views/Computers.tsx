import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, fmtAgo, type Link, type OtherComputer, type OthersState, type Share } from "../api";
import type { ViewProps } from "../App";
import { FINE_TEXT, POLICY_TEXT, advancedBody, advancedForm, cpuText, describeState, editBody, editForm, memoryText, toAsk, type AdvancedForm, type EditForm } from "../computers";
import { Badge, Button, ConfirmButton, Field, FormEnd, Group, LiveToggle, More, Picker, Section, Toggle, Version } from "../ui";
import { LinksPanel, computerHint } from "./Shares";

const wordsOf = (e: unknown) => e instanceof Error ? e.message : String(e);
const Problem = ({ text }: { text: string | null }) => text ? <p className="problem" role="alert">{text}</p> : null;
const emailsOf = (list: string[]) => list.join(", ");
/** Changes something, says how it went, and reads the state again. False: it didn't work. */
type Act = (method: string, path: string, body?: unknown, done?: string) => Promise<boolean>;

/** The owner's other computers: which there are, and whether rech chooses among them (`rech computer`). */
export function Computers({ state, refresh, notify, go }: ViewProps) {
  const [open, setOpen] = useState<"add" | "invite" | null>(null);
  const [fresh, setFresh] = useState<{ share: Share; links: Link[] } | null>(null);
  const [note, setNote] = useState<ReactNode>(null);
  const [asking, setAsking] = useState<string[]>([]);
  const others = state.computers, isLocal = !!state.can?.computers;

  const check = async (id: string, isQuiet = false) => {
    setAsking(all => [...all, id]);
    try { await api("POST", `computers/${encodeURIComponent(id)}/check`); await refresh(); }
    catch (e) { if (!isQuiet) notify(wordsOf(e), "bad"); }
    finally { setAsking(all => all.filter(x => x !== id)); }
  };
  // Once for each computer, when the tab is opened. Without one, nobody is asked anything. An admin key asks by hand: each
  // time stands in the audit trail.
  const asked = useRef(new Set<string>());
  const wanted = others && isLocal ? toAsk(others).filter(id => !asked.current.has(id)).join(" ") : "";
  useEffect(() => { for (const id of wanted.split(" ").filter(Boolean)) { asked.current.add(id); void check(id, true); } }, [wanted]);

  if (others === undefined) return (
    <Section title="Computers"><p className="hint">This machine's rechrome ({state.version}) is older than this tab, so it can't say anything about other computers. Update it on the machine: <code>rech upgrade</code>, then restart its daemon (Chrome is not touched).</p></Section>
  );
  const act: Act = async (method, path, body, done) => {
    try { await api(method, path, body); if (done) notify(done); await refresh(); return true; }
    catch (e) { notify(wordsOf(e), "bad"); return false; }
  };
  const list = others?.computers ?? [];
  const start = (what: "add" | "invite") => { setNote(null); setFresh(null); setOpen(what); };
  const add = (kind?: "primary") => <Button kind={kind} onClick={() => start("add")}>Add a computer</Button>;
  const invite = <Button onClick={() => start("invite")}>Let another computer use this one</Button>;
  return (
    <>
      {fresh && <LinksPanel title={`Link for another computer ("${fresh.share.label}")`} links={fresh.links} onClose={() => setFresh(null)} hint={<>{computerHint(fresh.share)} The link works within 1 hour. End the access under {go ? <button className="link" onClick={() => go("shares", fresh.share.id)}>Shares</button> : "Shares"}.</>} />}
      <Section title="Computers" hint="With another computer of yours, this one's sessions can open in the Chrome there, in the profile with the same account."
        actions={isLocal && list.length > 0 && !open && <>{add()}{invite}</>}>
        {!isLocal && <p className="hint">Computers are added, changed and removed only on the machine itself: under Computers in its settings window (<code>rech ui</code>), or with <code>rech computer</code> in a terminal. So a lost admin key can't send its sessions elsewhere.</p>}
        {others?.problem && <p className="problem" role="alert">{others.problem}</p>}
        {note && <p className="note" role="status">{note}</p>}
        {isLocal && open === "add" && <AddComputer isOn={!!others?.enabled} onCancel={() => setOpen(null)} onAdded={async (name, accounts) => {
          setOpen(null);
          setNote(<>Added {name}, for {emailsOf(accounts)}. Use it with: <code>rech --on {name} open &lt;url&gt;</code></>);
          await refresh();
        }} />}
        {isLocal && open === "invite" && <InviteComputer state={state} onCancel={() => setOpen(null)} onMade={async made => { setOpen(null); setFresh(made); await refresh(); }} />}
        {list.length === 0 && !others?.problem && (isLocal
          ? !open && <div className="start">
              <div className="card"><p>Use the Chrome of another computer from here. Make a link there, and paste it here.</p>{add("primary")}</div>
              <div className="card"><p>Let another computer of yours use the Chrome here. Make a link here, and paste it there.</p>{invite}</div>
            </div>
          : <p className="empty">There are no other computers.</p>)}
        {list.length === 0 && others?.enabled && (
          <p className="note">Choosing is still on: rech will also choose computers that you add. {isLocal && <Button working="Turning off…" onClick={() => act("PATCH", "computers", { enabled: false }, "Off")}>Turn off</Button>}</p>
        )}
        {list.length > 0 && <div className="cards">{list.map(c => (
          <ComputerCard key={c.id} computer={c} state={state} isLocal={isLocal} isOn={others!.enabled} isAsking={asking.includes(c.id)} act={act} refresh={refresh}
            onCheck={() => check(c.id)} onRemoved={text => setNote(text)} />
        ))}</div>}
      </Section>
      {others && list.length > 0 && <Choosing others={others} isLocal={isLocal} act={act} profiles={state.profiles.filter(p => p.registered && p.key.includes("@")).map(p => p.key)} />}
    </>
  );
}

export type Left = { why: string; next: "close" | "anyway"; open?: { session: string; client: string; profile: string }[] };

function ComputerCard({ computer: c, state, isLocal, isOn, isAsking, act, refresh, onCheck, onRemoved }: {
  computer: OtherComputer; state: ViewProps["state"]; isLocal: boolean; isOn: boolean; isAsking: boolean; act: Act; refresh: () => Promise<void>; onCheck: () => Promise<void>; onRemoved: (text: string) => void;
}) {
  const [edit, setEdit] = useState<{ was: EditForm; form: EditForm } | null>(null);
  const [left, setLeft] = useState<Left | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const path = `computers/${encodeURIComponent(c.id)}`, now = describeState(c), cpu = cpuText(c), memory = memoryText(c);
  const remove = async (how = "") => {
    setProblem(null);
    try {
      const r = await api<{ removed?: string; left?: Left }>("DELETE", path + how);
      if (r.left) { setLeft(r.left); return; }
      onRemoved(`Removed ${c.name}. Its access ends only there: revoke this computer's share under Shares.`);
      await refresh();
    } catch (e) { setProblem(wordsOf(e)); }
  };
  return (
    <article className="card" aria-label={c.name}>
      <header>
        <h3>{c.name}</h3>
        <Badge tone={isAsking ? "muted" : now.tone}>{isAsking ? "asking…" : now.text}</Badge>
        {c.drain && <Badge tone="warn">no new sessions</Badge>}
      </header>
      {now.more && <p className="hint">{now.more}</p>}
      <dl>
        <dt>Accounts</dt>
        <dd><ul className="plain-list">
          {c.accounts.map(a => <li key={a.email}>{a.email}{a.why && <div className="hint">Not chosen yet: {a.why}</div>}</li>)}
          {c.notAccepted.map(email => <li key={email}>{email} <Badge tone="warn">not accepted</Badge> {isLocal
            ? <Button kind="ghost" working="Asking…" title={`Let sessions in ${email} open on ${c.name}`} onClick={() => act("PATCH", path, { accept: [email] }, `Accepted for ${c.name}: ${email}`)}>Accept</Button>
            : <span className="hint">Accept it on the machine itself.</span>}</li>)}
        </ul></dd>
        <dt>Delay</dt><dd>{c.ms === undefined ? "—" : `${c.ms} ms`}{c.asked && <span className="muted"> · asked {fmtAgo(c.asked)}</span>}</dd>
        {isOn && <><dt>CPU</dt><dd>{cpu ?? "—"}</dd><dt>Memory</dt><dd>{memory ?? "—"}</dd></>}
        <dt>Sessions</dt><dd>{c.sessions}{c.owed > 0 && <span className="muted"> · {c.owed} to close when it is back</span>}</dd>
        <dt>rechrome</dt><dd><Version version={c.version} than={state.version} of="this machine's rechrome" /></dd>
        <dt>Speed</dt><dd>{c.speed} <span className="muted">(2 = counts as twice as fast)</span></dd>
      </dl>
      {isLocal && <p className="note"><LiveToggle checked={!c.drain} label="Takes new sessions" onChange={on => act("PATCH", path, { drain: !on }, on ? `${c.name} takes new sessions` : `${c.name}: no new sessions, except with --on. Those that are open go on`)} /></p>}
      {edit && (
        <form className="form" onSubmit={e => e.preventDefault()}>
          <div className="row top-aligned">
            <Field label="Name"><input value={edit.form.name} onChange={e => setEdit({ ...edit, form: { ...edit.form, name: e.target.value } })} spellCheck={false} /></Field>
            <Field label="Speed" hint="2 = counts as twice as fast as measured"><input value={edit.form.speed} onChange={e => setEdit({ ...edit, form: { ...edit.form, speed: e.target.value } })} inputMode="decimal" /></Field>
          </div>
          <FormEnd onCancel={() => setEdit(null)} working="Saving…" disabled={!edit.form.name.trim() || !edit.form.speed.trim()} onGo={async () => { const body = editBody(edit.was, edit.form); if (!body || await act("PATCH", path, body, "Saved")) setEdit(null); }}>Save</FormEnd>
        </form>
      )}
      {left && <NotRemoved left={left} onCancel={() => setLeft(null)} onGo={() => { return remove(`?${left.next}`); }} />}
      <Problem text={problem} />
      <footer className="actions">
        <Button kind="ghost" disabled={isAsking} working="Asking…" onClick={onCheck}>Check</Button>
        {isLocal && !edit && <Button kind="ghost" onClick={() => { const form = editForm(c); setEdit({ was: form, form }); }}>Edit</Button>}
        {isLocal && !left && <ConfirmButton confirm={`Remove ${c.name}?`} working="Asking it…" onConfirm={() => remove()}>Remove</ConfirmButton>}
      </footer>
    </article>
  );
}

/** Why a computer is still there, and what removes it anyway. */
export function NotRemoved({ left, onCancel, onGo }: { left: Left; onCancel: () => void; onGo: () => Promise<void> }) {
  return (
    <div className="form">
      <p className="problem" role="alert">{left.why}</p>
      {left.open && <ul className="plain-list">{left.open.map((s, i) => <li key={i}>{s.session} <span className="muted">{s.profile} · {s.client}</span></li>)}</ul>}
      <FormEnd onCancel={onCancel} cancel="Keep it" kind="danger" working={left.next === "close" ? "Closing…" : "Removing…"} onGo={onGo}>{left.next === "close" ? "Close them and remove it" : "Remove it anyway"}</FormEnd>
    </div>
  );
}

export type Look = { host: string; name: string; profiles: string[]; accounts: string[]; runCode: boolean };

/** `rech computer add`: first who it is, then the yes. */
function AddComputer({ isOn, onCancel, onAdded }: { isOn: boolean; onCancel: () => void; onAdded: (name: string, accounts: string[]) => Promise<void> }) {
  const [link, setLink] = useState("");
  const [name, setName] = useState("");
  const [look, setLook] = useState<Look | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const ask = async <T,>(path: string, body: object): Promise<T | undefined> => {
    setProblem(null);
    try { return await api<T>("POST", path, body); } catch (e) { setProblem(wordsOf(e)); }
  };
  return (
    <form className="card form" onSubmit={e => e.preventDefault()}>
      <h3>Add a computer</h3>
      {!look ? <>
        <p className="hint">On the other computer: Computers → Let another computer use this one, or <code>rech computer invite</code>. Paste its link here.</p>
        <div className="row top-aligned">
          <Field label="Link" hint="It is secret. Nothing is added before you say so.">
            <input type="password" autoFocus autoComplete="off" spellCheck={false} value={link} onChange={e => setLink(e.target.value)} placeholder="https://rechrome.pages.dev/share/#rech1_invite_…" />
          </Field>
          <Field label="Name"><input value={name} onChange={e => setName(e.target.value)} placeholder="as the computer calls itself" spellCheck={false} /></Field>
        </div>
      </> : <LookedAt look={look} isOn={isOn} />}
      <Problem text={problem} />
      {!look
        ? <FormEnd key="look" onCancel={onCancel} canStop working="Asking it…" disabled={!link.trim()} onGo={async () => {
            const r = await ask<{ look: Look }>("computers/look", { link: link.trim(), name: name.trim() || undefined });
            if (r) setLook(r.look);
          }}>Next</FormEnd>
        : <FormEnd key="add" onCancel={onCancel} working="Adding…" onGo={async () => {
            const { host, profiles, accounts } = look;
            const r = await ask<{ added: { name: string; accounts: string[] } }>("computers", { link: link.trim(), name: look.name, seen: { host, profiles, accounts } });
            if (r) await onAdded(r.added.name, r.added.accounts); else setLook(null);
          }}>Add {look.name}</FormEnd>}
    </form>
  );
}

export function LookedAt({ look, isOn }: { look: Look; isOn: boolean }) {
  // The field and the button that had the focus are gone. Here it is read out, and Enter pressed twice adds nothing.
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div ref={box} tabIndex={-1} role="group" aria-labelledby="whose-computer">
      <div id="whose-computer">
        <p>This link leads to <strong>"{look.host}"</strong>, with the Chrome profile{look.profiles.length > 1 ? "s" : ""} {emailsOf(look.profiles)}. You have {look.accounts.length === 1 && look.profiles.length === 1 ? "the same account" : emailsOf(look.accounts)} here{look.accounts.length < look.profiles.length ? " too" : ""}.</p>
        <p><strong>Add only a computer of your own:</strong> what your sessions open, type and upload goes through it.</p>
      </div>
      <p className="hint">Website sign-ins can differ between the two, even with the same account. Not possible there: {look.runCode ? "" : "run-code, "}state-save, state-load, audio, upload --host.</p>
      <p className="hint">{isOn ? "Choosing is on, so rech may also choose this one for new sessions of programs, once one has opened there." : "Everything goes on opening on this computer, unless you say --on, or let rech choose below."}</p>
    </div>
  );
}

/** `rech computer invite`: a link with which one other computer uses this one's Chrome. */
function InviteComputer({ state, onCancel, onMade }: { state: ViewProps["state"]; onCancel: () => void; onMade: (made: { share: Share; links: Link[] }) => Promise<void> }) {
  const registered = state.profiles.filter(p => p.registered).map(p => p.key);
  const [profiles, setProfiles] = useState<string[]>(registered.length === 1 ? registered : []);
  const [name, setName] = useState("");
  const [tailscale, setTailscale] = useState(false);
  const [runCode, setRunCode] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form className="card form" onSubmit={e => e.preventDefault()}>
      <h3>Let another computer use this one</h3>
      <Group label="Profiles" hint={registered.length ? undefined : "No registered profiles. Register one with rech setup <profile>."}>
        <Picker options={registered} value={profiles} onChange={setProfiles} />
      </Group>
      <Field label="Name" hint="What you call the other computer."><input value={name} onChange={e => setName(e.target.value)} placeholder="desk" spellCheck={false} /></Field>
      {state.networks.some(n => n.kind === "tailscale") && <Toggle checked={tailscale} onChange={setTailscale} label="Also over Tailscale, when both are in your tailnet" />}
      <More><Toggle checked={runCode} onChange={setRunCode} label="It may also use run-code, which can run any program on this computer" /></More>
      <p className={runCode ? "problem" : "hint"}>Whoever has the link can do everything in {profiles.length > 1 ? "these Chrome profiles" : "this Chrome profile"}, also on the websites where it is signed in{runCode ? ", run any program on this computer and read every file" : ""}. It works for one computer, within 1 hour.</p>
      <Problem text={problem} />
      <FormEnd onCancel={onCancel} working="Making it…" disabled={!profiles.length} onGo={async () => {
        setProblem(null);
        try { await onMade(await api("POST", "computers/invite", { profiles, name: name.trim() || undefined, tailscale, runCode })); }
        catch (e) { setProblem(wordsOf(e)); }
      }}>Make link</FormEnd>
    </form>
  );
}

/** Whether and how rech chooses. */
function Choosing({ others, isLocal, act, profiles }: { others: OthersState; isLocal: boolean; act: Act; profiles: string[] }) {
  const [policy, setPolicy] = useState<string | null>(null); // while it is being saved
  const isOn = others.enabled, here = others.here, cpu = cpuText(here ?? {}), memory = memoryText(here ?? {}), current = policy ?? others.policy ?? "";
  return (
    <Section title="Let rech choose">
      <div className="card form">
        {isLocal
          ? <LiveToggle checked={isOn} label="Let rech choose the quicker computer for new sessions of programs" onChange={enabled => act("PATCH", "computers", { enabled }, enabled ? "On" : "Off")} />
          : <p className="note">Choosing is {isOn ? "on" : "off"}.</p>}
        <p className="hint">{isOn
          ? "New sessions that a program opens, in every project here. What you open in a terminal stays on this computer. A project goes back to its last computer unless another is clearly quicker."
          : "Every new session opens on this computer, unless --on or RECH_ON says otherwise. Sessions on other computers go on there."}</p>
        {isOn && (cpu || memory) && <p className="note">This computer: CPU {cpu ?? "—"}, {memory ?? "—"}</p>}
        {isLocal
          ? <Field label="Policy" hint={policy ? "Saving…" : undefined}>
              <select value={current} disabled={policy !== null} onChange={async e => { const next = e.target.value; setPolicy(next); await act("PATCH", "computers", { policy: next }, `The policy is ${next}`); setPolicy(null); }}>
                {[...new Set([...others.policies ?? [], current])].map(p => <option key={p} value={p}>{p}{POLICY_TEXT[p] ? `: ${POLICY_TEXT[p]}` : ""}</option>)}
              </select>
            </Field>
          : <p className="note">Policy: {current}{POLICY_TEXT[current] ? `, ${POLICY_TEXT[current]}` : ""}</p>}
        {isLocal && others.fine && <Advanced others={others} act={act} />}
        <Where profiles={profiles} />
      </div>
    </Section>
  );
}

function Advanced({ others, act }: { others: OthersState; act: Act }) {
  // Set by the first key that is typed: until then the fields follow the machine, afterwards they keep what is in them.
  const [edit, setEdit] = useState<{ was: AdvancedForm; form: AdvancedForm } | null>(null);
  const now = advancedForm(others), form = edit?.form ?? now, body = edit && advancedBody(edit.was, edit.form);
  const field = (key: string) => ({ value: form[key] ?? "", spellCheck: false, onChange: (e: { target: { value: string } }) => setEdit({ was: edit?.was ?? now, form: { ...form, [key]: e.target.value } }) });
  return (
    <More label="Advanced">
      <form className="form" onSubmit={e => e.preventDefault()}>
        <div className="fine">
          <Field label="Speed of this computer" hint="2 = counts as twice as fast as measured"><input {...field("speed")} inputMode="decimal" /></Field>
          {Object.entries(others.fine!).map(([key, { usual }]) => <Field key={key} label={key} hint={`${FINE_TEXT[key] ?? ""} (usually ${usual})`}><input {...field(key)} placeholder={String(usual)} /></Field>)}
        </div>
        <FormEnd onCancel={edit ? () => setEdit(null) : undefined} working="Saving…" disabled={!body} onGo={async () => { if (await act("PATCH", "computers", body, "Saved")) setEdit(null); }}>Save</FormEnd>
      </form>
    </More>
  );
}

/** `rech computer why` */
function Where({ profiles }: { profiles: string[] }) {
  const [url, setUrl] = useState("https://example.com/");
  const [profile, setProfile] = useState("");
  const [answer, setAnswer] = useState<string[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const chosen = profiles.includes(profile) ? profile : profiles[0] ?? "";
  return (
    <form className="form" onSubmit={e => e.preventDefault()}>
      <h3>Where would a new session go?</h3>
      <div className="row">
        <Field label="Address"><input value={url} onChange={e => setUrl(e.target.value)} spellCheck={false} inputMode="url" /></Field>
        {profiles.length > 1 && <Field label="Profile"><select value={chosen} onChange={e => setProfile(e.target.value)}>{profiles.map(p => <option key={p}>{p}</option>)}</select></Field>}
        <Button type="submit" working="Asking them…" onClick={async () => {
          setProblem(null); setAnswer(null);
          try { setAnswer((await api<{ lines: string[] }>("GET", `computers/choice?${new URLSearchParams({ url, profile: chosen })}`)).lines); }
          catch (e) { setProblem(wordsOf(e)); }
        }}>Look</Button>
      </div>
      <Problem text={problem} />
      {answer && <pre className="output" role="status">{answer.join("\n")}</pre>}
    </form>
  );
}
