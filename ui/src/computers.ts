// What the Computers tab says and sends, apart from how it looks, so that tests can check it. The words are those of
// `rech computer`.
import { fmtAgo, type OtherComputer, type OthersState } from "./api";

export type Tone = "ok" | "warn" | "bad" | "muted";

/** `more`: what to do about it. */
export function describeState(c: Pick<OtherComputer, "name" | "state" | "lastSeen" | "mayHaveEnded">): { text: string; tone: Tone; more?: string } {
  const anew = "Make a new link there, then remove it here and add it anew.";
  if (c.state === "up") return { text: "up", tone: "ok" };
  if (c.state === "refused") return { text: "refuses this computer", tone: "bad", more: `${c.name} has ended this computer's access. ${anew}` };
  if (c.state === "down") return { text: `no answer${c.lastSeen ? ` (last seen ${fmtAgo(c.lastSeen)})` : ""}`, tone: "bad", ...(c.mayHaveEnded ? { more: `${c.name} is off, or it has ended this computer's access. If it is on: ${anew[0]!.toLowerCase()}${anew.slice(1)}` } : {}) };
  return { text: "not asked yet", tone: "muted" };
}

type Figures = { cores?: number; cpu?: number; memory?: number; pressure?: boolean };
export const cpuText = (f: Figures) => f.cpu === undefined ? undefined : `${Math.round(f.cpu * 100)} % of ${f.cores} cores`;
export const memoryText = (f: Figures) => f.memory === undefined ? undefined : `${f.memory.toFixed(1)} GB free${f.pressure ? ", short" : ""}`;

export const POLICY_TEXT: Record<string, string> = {
  least_time: "the quickest, by delay, CPU and memory", first: "the first that answers, in the order below; this one last",
  least_conn: "the one with the fewest open sessions", random: "any", round_robin: "each in turn",
};

/** A number, or what was typed instead: the daemon says what is wrong with it. */
const number = (text: string) => text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : text.trim();

export type EditForm = { name: string; speed: string };
export const editForm = (c: Pick<OtherComputer, "name" | "speed">): EditForm => ({ name: c.name, speed: String(c.speed) });
/** Only what was changed since the form was opened, or null: `rech computer set` may have changed the rest meanwhile. */
export function editBody(was: EditForm, form: EditForm) {
  const body = { ...(form.name.trim() === was.name ? {} : { name: form.name.trim() }), ...(form.speed.trim() === was.speed ? {} : { speed: number(form.speed) }) };
  return Object.keys(body).length ? body : null;
}

/** The settings with Caddy's names, and this computer's speed. */
export const FINE_TEXT: Record<string, string> = {
  lb_retries: "How many other computers are tried when one doesn't take a new session", lb_try_duration: "How long that may take", dial_timeout: "How long to wait for a connection",
  health_interval: "How often the others are asked how busy they are", health_timeout: "How long to wait for that answer",
  fail_duration: "How long a computer is left out when it couldn't be reached", max_fails: "How many failures it takes for that",
};
export type AdvancedForm = Record<string, string>;
export const advancedForm = (o: OthersState): AdvancedForm => ({ speed: String(o.here?.speed ?? 1), ...Object.fromEntries(Object.entries(o.fine ?? {}).map(([key, { value }]) => [key, String(value)])) });
/** Only what was changed, or null. An empty field is what is usual. */
export function advancedBody(was: AdvancedForm, form: AdvancedForm): { speed?: number | string; fine?: Record<string, number | string | null> } | null {
  const fine: Record<string, number | string | null> = {};
  for (const [key, value] of Object.entries(form)) if (key !== "speed" && value.trim() !== was[key]) fine[key] = value.trim() ? number(value) : null;
  const body = { ...(form.speed!.trim() === was.speed ? {} : { speed: form.speed!.trim() ? number(form.speed!) : 1 }), ...(Object.keys(fine).length ? { fine } : {}) };
  return Object.keys(body).length ? body : null;
}

/** What closes a session: one on another computer can have the id of one that was here before. */
export const sessionPath = (s: { id: string; computerId?: string }) => `sessions/${encodeURIComponent(s.id)}${s.computerId ? `?computer=${encodeURIComponent(s.computerId)}` : ""}`;

/** Those to ask when the tab is opened: nobody has for a while. */
export const toAsk = (o: OthersState, now = Date.now()) => o.computers.filter(c => !c.asked || Math.abs(now - c.asked) > 30_000).map(c => c.id);
