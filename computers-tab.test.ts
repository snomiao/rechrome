// The Computers tab (ui/src/views/Computers.tsx): what it shows in each state, and what its forms send. The API behind it,
// with real daemons, is in computers-tab.integration.test.ts.
import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OtherComputer, OthersState } from "./ui/src/api.ts";
import { advancedBody, advancedForm, editBody, editForm, sessionPath, toAsk } from "./ui/src/computers.ts";
import { Button } from "./ui/src/ui.tsx";
import { Computers, LookedAt, NotRemoved } from "./ui/src/views/Computers.tsx";
import { Sessions } from "./ui/src/views/Sessions.tsx";

const you = "you@example.com";
const desk = (more: Partial<OtherComputer> = {}): OtherComputer => ({
  id: "d1", name: "desk", state: "up", asked: Date.now(), lastSeen: Date.now(), version: "1.70.0", ms: 21, accounts: [{ email: you }], notAccepted: [], routes: ["webrtc"], speed: 1, drain: false, sessions: 0, owed: 0, ...more,
});
const others = (computers: OtherComputer[], more: Partial<OthersState> = {}): OthersState => ({
  enabled: false, policy: "least_time", policies: ["least_time", "first"], fine: { lb_retries: { value: 2, usual: 2 }, dial_timeout: { value: "3s", usual: "3s" } }, here: { speed: 1 }, computers, sessions: [], ...more,
});
const state = (computers: OthersState | null | undefined, isLocal = true) => ({
  version: "1.70.0", can: { computers: isLocal }, ...(computers === undefined ? {} : { computers }), networks: [], shares: [], sessions: [], profiles: [{ key: you, registered: true }],
}) as any;
const props = (s: any) => ({ state: s, refresh: async () => {}, notify: () => {}, go: () => {} }) as any;
const page = (computers: OthersState | null | undefined, isLocal = true) => renderToStaticMarkup(createElement(Computers, props(state(computers, isLocal))));
const CHANGES = [">Add a computer<", ">Let another computer use this one<", ">Edit<", ">Remove<", ">Accept<", ">Turn off<", 'type="checkbox"', "Advanced"];

test("without another computer it offers the two ways to start, and nothing to turn on", () => {
  const html = page(null);
  for (const words of CHANGES.slice(0, 2)) expect(html).toContain(words);
  for (const words of ["Let rech choose", 'type="checkbox"', "Policy", "Where would"]) expect(html).not.toContain(words);
});

test("an older daemon doesn't know of it, and the tab says so", () => {
  const html = page(undefined);
  expect(html).toContain("is older than this tab");
  for (const words of CHANGES) expect(html).not.toContain(words);
});

test("off is what it shows until somebody turns it on", () => {
  const off = page(others([desk({ cpu: 0.5, cores: 8, memory: 4 })]));
  expect(off).toContain("Every new session opens on this computer");
  expect(off).not.toContain('checked=""/><span>Let rech choose');
  expect(off).not.toContain("<dt>CPU</dt>"); // nobody measures it
  const on = page(others([desk({ cpu: 0.5, cores: 8, memory: 4 })], { enabled: true, here: { speed: 1, cpu: 0.25, cores: 4, memory: 2, pressure: true } }));
  for (const words of ["50 % of 8 cores", "4.0 GB free", "25 % of 4 cores", "2.0 GB free, short"]) expect(on).toContain(words);
  expect((on.match(/checked=""/g) ?? []).length).toBe((off.match(/checked=""/g) ?? []).length + 1);
});

test("each computer says how it is, and what to do about it", () => {
  const card = (more: Partial<OtherComputer>, isOn = true) => page(others([desk(more)], { enabled: isOn }));
  expect(card({})).toContain("21 ms");
  expect(card({ state: "unknown", asked: undefined, ms: undefined })).toContain("not asked yet");
  expect(card({ state: "down", lastSeen: Date.now() - 600_000 })).toContain("no answer (last seen 10 min ago)");
  expect(card({ state: "down", mayHaveEnded: true })).toContain("is off, or it has ended this computer");
  expect(card({ state: "refused" })).toContain("refuses this computer");
  expect(card({ drain: true })).toContain("no new sessions");
  expect(card({ accounts: [{ email: you, why: "no session has opened there yet" }] })).toContain("Not chosen yet: no session has opened there yet");
  expect(card({ sessions: 2, owed: 1 })).toContain("1 to close when it is back");
  const offered = card({ notAccepted: ["work@example.com"] });
  expect(offered).toContain("not accepted");
  expect(offered).toContain(">Accept<");
});

test("a file that can't be used is said in words, with and without computers", () => {
  for (const list of [[], [desk()]]) expect(page(others(list, { problem: "computers.json can't be used, so every new session opens here: it is no JSON" }))).toContain("it is no JSON");
});

test("left on without computers: it says so and can be turned off", () => {
  const html = page({ enabled: true, computers: [], sessions: [] });
  expect(html).toContain("Choosing is still on");
  expect(html).toContain(">Turn off<");
});

test("the hosted page only shows it, and says where it is changed", () => {
  for (const s of [null, others([desk({ notAccepted: ["work@example.com"] })], { enabled: true }), { enabled: true, computers: [], sessions: [] }]) {
    const html = page(s, false);
    for (const words of CHANGES) expect(html).not.toContain(words);
    expect(html).toContain("only on the machine itself");
  }
  const html = page(others([desk()], { enabled: true }), false);
  for (const words of ["Choosing is on", ">Check<", ">Look<", "Policy: least_time"]) expect(html).toContain(words);
});

test("before the yes, it says whose computer it is and what that means", () => {
  const look = { host: "desk", name: "desk", profiles: [you, "x@example.com"], accounts: [you], runCode: false };
  const html = renderToStaticMarkup(createElement(LookedAt, { look, isOn: false }));
  for (const words of ["Add only a computer of your own", `You have ${you} here too`, "run-code, state-save", "Everything goes on opening on this computer"]) expect(html).toContain(words);
  expect(html).toStartWith('<div tabindex="-1" role="group" aria-labelledby="whose-computer">'); // it takes the focus, so that it is read out
  expect(renderToStaticMarkup(createElement(LookedAt, { look, isOn: true }))).toContain("Choosing is on");
});

test("what keeps a computer from being removed is said, with what would remove it", () => {
  const html = (left: any) => renderToStaticMarkup(createElement(NotRemoved, { left, onCancel: () => {}, onGo: async () => {} }));
  const open = html({ why: "This computer has 1 open session on desk, so nothing was removed.", next: "close", open: [{ session: "default", client: "app", profile: you }] });
  for (const words of ["1 open session on desk", "default", "Close them and remove it", 'role="alert"']) expect(open).toContain(words);
  expect(html({ why: "desk can't be asked", next: "anyway" })).toContain("Remove it anyway");
});

test("a form sends only what was changed", () => {
  const was = editForm(desk());
  expect(editBody(was, was)).toBeNull();
  expect(editBody(was, { ...was, speed: "2" })).toEqual({ speed: 2 });
  expect(editBody(was, { ...was, name: " lap " })).toEqual({ name: "lap" });
  expect(editBody(was, { ...was, speed: "fast" })).toEqual({ speed: "fast" }); // the daemon says what is wrong
  const fine = advancedForm(others([desk()]));
  expect(fine).toEqual({ speed: "1", lb_retries: "2", dial_timeout: "3s" });
  expect(advancedBody(fine, fine)).toBeNull();
  expect(advancedBody(fine, { ...fine, dial_timeout: "4s" })).toEqual({ fine: { dial_timeout: "4s" } });
  expect(advancedBody(fine, { ...fine, lb_retries: "", speed: "" })).toEqual({ speed: 1, fine: { lb_retries: null } });
});

test("opening the tab asks only computers that nobody has asked for a while", () => {
  const now = 1_000_000;
  expect(toAsk(others([]), now)).toEqual([]);
  expect(toAsk(others([desk({ id: "a", asked: now - 5_000 }), desk({ id: "b", asked: now - 60_000 }), desk({ id: "c", asked: undefined })]), now)).toEqual(["b", "c"]);
});

test("every field and card has a name", () => {
  const html = page(others([desk()], { enabled: true }));
  expect(html).toContain('<article class="card" aria-label="desk"');
  for (const [input] of html.matchAll(/<(?:input|select)[^>]*>/g)) expect(html.slice(0, html.indexOf(input)).lastIndexOf("<label")).toBeGreaterThan(html.slice(0, html.indexOf(input)).lastIndexOf("</label>"));
  expect(renderToStaticMarkup(createElement(Button, { onClick: () => {}, children: "x" }))).not.toContain("aria-busy");
});

test("the Sessions tab has a column for the computer once there is another one", () => {
  const sessions = (o: OthersState | null | undefined) => renderToStaticMarkup(createElement(Sessions, props(state(o))));
  for (const o of [undefined, null]) expect(sessions(o)).toContain("No sessions yet");
  const html = sessions(others([desk()], { sessions: [{ id: "0a1b2c3d", name: "default", profile: you, client: "app", computer: "desk", computerId: "d1", since: Date.now() }] }));
  for (const words of ["<th>Computer</th>", "<td>desk</td>", ">Close<"]) expect(html).toContain(words);
});

test("closing a session says on which computer it is", () => {
  expect(sessionPath({ id: "0a1b-x y" })).toBe("sessions/0a1b-x%20y");
  expect(sessionPath({ id: "0a1b", computerId: "d1" })).toBe("sessions/0a1b?computer=d1");
});
