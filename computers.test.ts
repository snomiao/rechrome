// The rules about where a session is (computers.ts), with a clock and another computer that the test holds in its hands.
// Two real daemons are in computers.integration.test.ts.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NoAnswer } from "./client-daemon.ts";
import { Computers, Ways, ago, howBusy, leadsHere, checkComputerName, deviceKey, hasComputers, idThere, isTailnet, ownAddress, readComputers, sessionIdOf, shortText, updateComputers, wayProblem, type Answer, type Computer, type Message, type Reply, type SessionState, type Way } from "./computers.ts";
import { newToken } from "./secret.ts";

const dirs: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), "rech-places-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const you = "you@example.com";
const project = process.platform === "win32" ? "C:\\you\\app" : "/home/you/app";
const computer = (name: string, more: Partial<Computer> = {}): Computer => ({
  id: `id-${name}`, name, key: newToken("device"), share: `s-${name}`, device: `d-${name}`, accounts: [{ email: you, remote: you }], routes: [{ webrtc: "https://signal.example/" }], ...more,
});
const tick = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

/** Time that only passes when the test says so. */
function fakeClock() {
  let now = Date.UTC(2026, 0, 5, 12);
  const timers = new Set<{ at: number; go: () => void }>();
  return {
    now: () => now,
    set: (to: number) => { now = to; },
    sleep: (ms: number) => new Promise<void>(go => { timers.add({ at: now + ms, go }); }),
    async pass(ms: number) {
      const end = now + ms;
      await tick();
      for (;;) {
        const next = [...timers].filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        now = Math.max(now, next.at);
        next.go();
        await tick();
      }
      now = end;
      await tick();
    },
  };
}

type Sent = Message & { to: string };
/** Other computers that carry out what they get, unless the test puts something in `instead`. */
function fakeOthers() {
  const states = new Map<string, SessionState>(), got: Sent[] = [];
  const others = {
    states, got,
    runs: () => got.filter(m => m.path === "/run").map(m => (m.body as any).args.join(" ")),
    instead: undefined as ((m: Sent) => Promise<Reply> | Reply | undefined) | undefined,
    profiles: [you],
    /** What each says about itself when it is asked for figures. `ms`: how far away it is. */
    figures: {} as Record<string, { cores?: number; cpu?: number; memory?: number; pressure?: boolean; ageMs?: number; ready?: string[]; allows?: string[]; open?: number; accepting?: boolean; ms?: number; isOld?: boolean }>,
    asked: () => got.filter(m => m.path.includes("figures")).map(m => m.to),
    way: {
      async request(c: Computer, m: Message): Promise<Reply> {
        const sent = { ...m, to: c.name };
        got.push(sent);
        return await others.instead?.(sent) ?? others.answer(c, m);
      },
      async file() { return new Response("x"); },
      close() {},
    } satisfies Way,
    answer(c: Computer, m: Message): Reply {
      const { ms = 5, isOld, ...more } = others.figures[c.name] ?? {};
      if (m.path.includes("figures")) return { status: 200, ms, body: { version: "1.70.0", profiles: others.profiles, sessions: {}, ...(isOld ? {} : { cores: 8, cpu: 0, memory: 8, pressure: false, ageMs: 0, ready: [you], allows: [], open: 0, accepting: true, ...more }) } };
      if (m.path.startsWith("/load")) return { status: 200, body: { version: "1.70.0", profiles: others.profiles, sessions: Object.fromEntries(new URLSearchParams(m.path.split("?")[1]).getAll("session").map(id => [id, states.get(id) ?? "none"])) } };
      const { args, identity } = m.body as any, name = args.find((a: string) => a.startsWith("-s="))?.slice(3) ?? "";
      const id = idThere(c, { session: identity.key, profile: identity.profile, name }), word = args.find((a: string) => !a.startsWith("-"));
      if (word === "open") states.set(id, "open");
      if (word === "close") states.delete(id);
      return { status: 200, body: { status: 0, stdout: `did ${word}\n`, stderr: "", files: [] } };
    },
  };
  return others;
}

const away = () => { throw new NoAnswer(new Error("connect timed out"), false); };
const lost = () => { throw new NoAnswer(new Error("closed"), true); };

function world(all: Computer[] = [computer("desk"), computer("lap")], settings: object = {}) {
  const dir = folder(), clock = fakeClock(), others = fakeOthers(), here = new Map<string, SessionState>(), logs: string[] = [], secrets: string[] = [];
  const write = (file: unknown) => writeFileSync(join(dir, "computers.json"), typeof file === "string" ? file : JSON.stringify({ version: 1, ...w.settings, computers: file }));
  const w = {
    dir, clock, others, here, logs, secrets, write, account: you, settings,
    /** This computer: without anything else, full. `count`: its open sessions. */
    load: { cores: 8, cpu: 1, memory: 8, pressure: false } as { cores: number; cpu: number; memory: number; pressure: boolean } | undefined,
    count: 0, random: 0, onlyHere: undefined as string | undefined,
    /** Whether an `open` here leaves an open session. */
    opensHere: false,
    choice: () => logs.filter(l => l.startsWith("choice:")).at(-1) ?? "",
    computers: undefined as unknown as Computers,
    /** As after a start of the daemon. */
    start() {
      w.computers = new Computers({
        dir, me: { version: "1.70.0" }, way: others.way, now: clock.now, sleep: clock.sleep, log: l => logs.push(l), here: async s => here.get(s) ?? "none",
        account: async () => w.account, onlyHere: async () => w.onlyHere, load: () => w.load && { ...w.load, at: clock.now() }, count: () => w.count, random: () => w.random, mask: t => secrets.reduce((x, s) => x.replaceAll(s, "***"), t), isSecret: v => { secrets.push(v); },
      });
      w.computers.reload();
    },
    /** `on`: "desk" is --on desk, "RECH_ON=desk" the setting, "address" an exported RECHROME_URL. */
    route(args: string[], o: { on?: string; name?: string; profile?: string; more?: object } = {}) {
      const name = o.name ?? "", session = `0a1b2c3d${name && `-${name}`}`;
      const on = !o.on ? undefined : o.on === "address" ? { computer: "here", from: "address" } : o.on.startsWith("RECH_ON=") ? { computer: o.on.slice(8), from: "setting" } : { computer: o.on, from: "option" };
      return w.computers.route({
        session, name, args, label: "github.com/you/app#app@main", labelThere: "app", arrived: clock.now(), leaves: () => {},
        body: { identity: { key: `worktree:${project}`, label: "x", profile: o.profile }, env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: "extension-token" }, ...(on ? { on } : {}), ...o.more },
      });
    },
    async run(args: string[], o: Parameters<typeof w.route>[1] = {}): Promise<Answer> {
      const got = await w.route(args, o);
      if ("status" in got) return got;
      const isOpen = args[0] === "open" && w.opensHere;
      if (isOpen) here.set(`0a1b2c3d${o.name ? `-${o.name}` : ""}`, "open");
      if (args[0] === "close") here.delete(`0a1b2c3d${o.name ? `-${o.name}` : ""}`);
      got.done(false, args[0] === "open");
      return { status: 0, stdout: "", stderr: got.note ? `[rech] ${got.note}\n` : "", files: [], isHere: true };
    },
    bound: () => existsSync(join(dir, "computer-sessions.json")) ? JSON.parse(readFileSync(join(dir, "computer-sessions.json"), "utf8")).bindings.map((b: any) => [b.session, b.computer]) : [],
    stored: () => JSON.parse(readFileSync(join(dir, "computer-sessions.json"), "utf8")),
    owed: () => w.stored().owed as any[],
  };
  write(all);
  w.start();
  return w;
}
const idOf = (name = "", c = "desk") => idThere({ share: `s-${c}`, device: `d-${c}` }, { session: `0a1b2c3d${name && `-${name}`}`, profile: you, name });

test("the session id is the same in every version", () => {
  // Other values orphan the sessions that are open while one of the two computers is updated.
  expect(sessionIdOf("/home/you/app")).toBe("0b9ffda1");
  expect(sessionIdOf("/home/you/app", you)).toBe("f013f59c");
  expect(deviceKey("s1", "d1", "ab12cd34")).toBe("share:s1:d1:ab12cd34");
  expect(idThere({ share: "s1", device: "d1" }, { session: "ab12cd34-login", profile: you, name: "login" })).toBe("745856ba-login");
});

test("computers.json: what is refused, and what is kept", async () => {
  const path = join(folder(), "computers.json");
  expect(await readComputers(path)).toBeUndefined();
  for (const name of ["here", "this", "Desk", "", "-a", "a b", "a".repeat(32)]) expect(() => checkComputerName(name)).toThrow();
  writeFileSync(path, JSON.stringify({ version: 1, later: { a: 1 }, computers: [{ ...computer("desk"), new: true }] }));
  await updateComputers(f => { f.computers.push(computer("lap")); }, path);
  const file = JSON.parse(readFileSync(path, "utf8"));
  expect(file.later).toEqual({ a: 1 });
  expect(file.computers.map((c: any) => [c.name, c.new])).toEqual([["desk", true], ["lap", undefined]]);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  // A change that breaks it is not written.
  await expect(updateComputers(f => { f.computers.push(computer("lap")); }, path)).rejects.toThrow("twice");
  for (const wrong of [{ name: "here" }, { key: "x" }, { routes: [] }, { routes: [{ http: "http://192.168.1.5:13900/" }] }, { routes: [{ http: "http://100.64.0.2:13900/" }] }, { accounts: [{ email: you }] }] as any[]) {
    writeFileSync(path, JSON.stringify({ version: 1, computers: [computer("desk", wrong)] }));
    await expect(readComputers(path)).rejects.toThrow();
  }
  expect(wayProblem("https://desk.example/")).toBeUndefined();
  expect(wayProblem("http://100.64.0.2:13900/", "100.64.0.1")).toBeUndefined();
  expect(wayProblem("http://100.128.0.2:13900/", "100.64.0.1")).toBeString();
});

test("which addresses mean the computer itself", () => {
  for (const a of ["http://localhost:3000", "http://app.localhost/", "http://127.0.0.1", "http://127.9.9.9:1/x", "http://[::1]:3000/", "http://0.0.0.0:3000"]) expect(ownAddress(["open", a])).toBe(a);
  for (const a of ["https://example.com", "https://localhost.example.com", "about:blank"]) expect(ownAddress(["open", a])).toBeUndefined();
  expect(ownAddress(["fill", "http://localhost"])).toBeUndefined();
});

// ---- design, section 3 ----

test("without --on everything is here, and nobody is asked", async () => {
  const w = world();
  for (const args of [["open", "https://example.com"], ["snapshot"], ["close"], ["open"], ["list"]]) expect((await w.run(args)).isHere).toBe(true);
  await w.computers.check();
  expect(w.others.got).toEqual([]);
  expect([w.bound(), w.owed(), JSON.stringify(w.stored()).includes("here")]).toEqual([[], [], false]);
});

test("--on opens it there, and later commands follow without it", async () => {
  const w = world();
  const opened = await w.run(["open", "https://example.com"], { on: "desk" });
  expect(opened).toMatchObject({ status: 0, stdout: "did open\n", stderr: "[rech] this session is on desk\n", computer: "desk" });
  expect(w.bound()).toEqual([["0a1b2c3d", "id-desk"]]);
  const next = await w.run(["snapshot"]);
  expect(next).toMatchObject({ stdout: "did snapshot\n", stderr: "[rech] on desk\n" });
  // Another session of the same folder is here.
  expect((await w.run(["open", "https://example.com"], { name: "b" })).isHere).toBe(true);
  // An exported address or RECH_ON doesn't move it, and that is said.
  for (const on of ["address", "RECH_ON=lap", "RECH_ON=here"]) {
    const r = await w.run(["snapshot"], { on });
    expect(r.computer).toBe("desk");
    expect(r.stderr).toContain("already on desk");
  }
  for (const on of ["lap", "here"]) expect((await w.run(["snapshot"], { on })).stderr).toBe("[rech] This session is on desk. Close it first: `rech close`\n");
  // `close` goes where the session is, whatever is said.
  const n = w.others.got.length;
  expect(await w.run(["close"], { on: "lap" })).toMatchObject({ status: 0, computer: "desk" });
  expect(w.others.got.slice(n).map(m => m.to)).toEqual(["desk"]);
  expect(w.bound()).toEqual([]);
  expect((await w.run(["snapshot"])).isHere).toBe(true);
});

test("`close` with an address, RECH_ON or --on that says otherwise ends the session where it is", async () => {
  for (const on of ["address", "RECH_ON=here", "RECH_ON=lap", "here", "lap", "nobody"]) {
    const w = world();
    await w.run(["open", "https://example.com"], { on: "desk" });
    expect((await w.run(["close"], { on })).computer).toBe("desk");
    expect(w.bound()).toEqual([]);
  }
});

test("a session that is here stays here", async () => {
  for (const state of ["open", "opening", "waiting", "closing"] as const) {
    const w = world();
    w.here.set("0a1b2c3d", state);
    expect((await w.run(["open", "https://example.com"], { on: "desk" })).stderr).toBe("[rech] This session is open on this computer. Close it first: `rech close`\n");
    expect((await w.run(["snapshot"], { on: "desk" })).stderr).toContain("open on this computer");
    expect((await w.run(["open", "https://example.com"], { on: "RECH_ON=desk" })).isHere).toBe(true);
    expect((await w.run(["close"], { on: "desk" })).isHere).toBe(true);
    expect(w.others.got).toEqual([]);
  }
});

test("while it is being opened here, --on doesn't open it elsewhere, also between the two tries of one open", async () => {
  const w = world();
  const first = await w.route(["open", "https://example.com"]) as any;
  expect((await w.run(["open", "https://example.com"], { on: "desk" })).stderr).toContain("open on this computer");
  first.done(true); // Chrome's extension didn't answer: the client sends `close` and `open` again
  await w.clock.pass(1_000);
  expect((await w.run(["close"])).isHere).toBe(true);
  await w.clock.pass(4_500);
  expect((await w.run(["open", "https://example.com"], { on: "desk" })).stderr).toContain("open on this computer");
  await w.clock.pass(6_000);
  expect((await w.run(["open", "https://example.com"], { on: "desk" })).computer).toBe("desk");
});

test("only `open` finds a place: any other command of a session that isn't open is here", async () => {
  const w = world();
  for (const on of ["desk", "RECH_ON=desk"]) expect((await w.run(["snapshot"], { on })).isHere).toBe(true);
  expect(w.others.got).toEqual([]);
});

test("RECH_ON opens new sessions there, and --on here overrides it", async () => {
  const w = world();
  expect((await w.run(["open", "https://example.com"], { on: "RECH_ON=desk" })).computer).toBe("desk");
  expect((await w.run(["open", "https://example.com"], { on: "here", name: "b" })).isHere).toBe(true);
  expect((await w.run(["open", "https://example.com"], { on: "RECH_ON=nobody", name: "c" })).stderr).toContain('There is no computer "nobody" here. There is: desk, lap (RECH_ON=nobody)');
  expect((await w.run(["open", "https://example.com"], { on: "nobody", name: "c" })).stderr).toContain('There is no computer "nobody" here');
});

test("commands about a whole computer are about this one, and refuse --on", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  for (const c of ["close-all", "kill-all", "list"]) {
    expect((await w.run([c])).isHere).toBe(true);
    expect((await w.run([c], { on: "desk" })).stderr).toContain("Nothing was done");
  }
});

test("localhost of the other computer: refused, with the commands in full, unless it was chosen with --on", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "RECH_ON=desk", name: "iso_x", profile: you });
  const n = w.others.runs().length;
  const r = await w.run(["goto", "http://localhost:3000"], { name: "iso_x", profile: you });
  expect(r.stderr).toContain("  rech --profile you@example.com --isolate=x close\n  rech --on here --profile you@example.com --isolate=x open http://localhost:3000\n");
  expect((await w.run(["open", "http://localhost:3000"], { on: "RECH_ON=desk", name: "b" })).stderr).toContain("rech --on here -s=b open http://localhost:3000");
  expect(w.others.runs()).toHaveLength(n);
  await w.run(["open", "http://localhost:3000"], { on: "desk", name: "c" });
  expect((await w.run(["goto", "http://localhost:3001"], { name: "c" })).computer).toBe("desk");
});

test("only accounts that were accepted here go there, whatever it says it has", async () => {
  const w = world();
  w.others.profiles = [you, "work@example.com"];
  w.account = "work@example.com";
  await w.computers.list();
  const n = w.others.got.length;
  expect((await w.run(["open", "https://example.com"], { on: "desk" })).stderr).toContain("work@example.com isn't accepted for desk. If desk has it too: `rech computer set desk --profile work@example.com`");
  expect(w.others.got).toHaveLength(n);
  expect(w.bound()).toEqual([]);
});

test("what the other computer gets: no folder, no token, only what it needs", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk", name: "login", profile: "Profile 2", more: { foreground: true, upload: { a: 1 }, secret: "typed" } });
  const sent = w.others.got.at(-1)!;
  expect(sent.body).toEqual({ args: ["-s=login", "open", "https://example.com"], identity: { key: "0a1b2c3d-login", profile: you, label: "app" }, env: {}, version: "1.70.0", upload: { a: 1 }, secret: "typed" });
  expect(JSON.stringify(sent.body)).not.toMatch(/extension-token|home/);
});

test("wake keeps its address separate on the second hop so an older daemon sees a bare open", async () => {
  const w = world();
  const initialUrl = "https://example.com/";
  w.others.instead = m => m.path === "/run" ? { status: 200, body: { status: 0, stdout: "", stderr: "", startedAtUrl: true } } : undefined;
  const answer = await w.run(["open", initialUrl], { on: "desk", name: "work", more: { initialUrl } });
  expect(w.others.got.at(-1)!.body).toMatchObject({ args: ["-s=work", "open"], initialUrl });
  expect(answer.startedAtUrl).toBe(true);
  await w.run(["tab-new", initialUrl], { name: "work", more: { wake: true } });
  expect(w.others.got.at(-1)!.body).toMatchObject({ args: ["-s=work", "tab-new", initialUrl], wake: true });
  await w.run(["tab-new", initialUrl], { name: "work" });
  expect(w.others.got.at(-1)!.body).not.toHaveProperty("wake");
});

test("what is secret here is masked in what comes back, and only expected fields come back", async () => {
  const w = world();
  w.secrets.push("hunter22");
  w.others.instead = m => m.path === "/run" ? { status: 200, body: { status: 0, stdout: "it says hunter22\n", stderr: "hunter22", files: ["a/b.png", "../x", "/etc/passwd", 7], version: "9", restarting: true, error: "e", existingSession: true, secretOut: "s3cret" } } : undefined;
  const r = await w.run(["open", "https://example.com"], { on: "desk" });
  expect(r).toEqual({ status: 0, stdout: "it says ***\n", stderr: "[rech] this session is on desk\n***", files: ["@id-desk/a/b.png"], computer: "desk", existingSession: true });
  // Only from a command that reads a secret. From any other, a common word would be blanked out in every session here.
  expect(w.secrets).toEqual(["hunter22"]);
  expect((await w.run(["read-secret", "e1", "--allow-domain=example.com"])).secretOut).toBe("s3cret");
  expect(w.secrets).toEqual(["hunter22", "s3cret"]);
});

// ---- one session, many commands ----

test("20 opens at once make one session, also with different wishes", async () => {
  const w = world();
  const all = await Promise.all(Array.from({ length: 20 }, () => w.run(["open", "https://example.com"], { on: "desk" })));
  expect(all.every(r => r.computer === "desk")).toBe(true);
  expect(w.bound()).toHaveLength(1);
  const mixed = world();
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => mixed.run(["open", "https://example.com"], { on: i % 2 ? "desk" : "lap" })));
  expect(new Set(mixed.others.got.filter(m => m.path === "/run").map(m => m.to)).size).toBe(1);
  expect(rs.filter(r => /Close it first/.test(r.stderr))).toHaveLength(10);
  expect(mixed.bound()).toHaveLength(1);
});

test("an open without an answer stays where it was sent, and the next one goes there too", async () => {
  const w = world();
  w.others.instead = m => m.path === "/run" ? lost() : undefined;
  const first = await w.run(["open", "https://example.com"], { on: "desk" });
  expect(first).toMatchObject({ status: 1, notReplayed: true, computer: "desk" });
  expect(first.stderr).toBe("[rech] Sent to desk, but no answer came. It may have run; it was not repeated. Look first: `rech snapshot`\n");
  expect(w.computers.waitsForAnswer).toBe(true);
  w.others.instead = undefined;
  // The other daemon crashed and knows nothing of it. Its Chrome may still be connecting. Also after a crash of this one.
  w.start();
  expect(w.computers.waitsForAnswer).toBe(true);
  await w.clock.pass(30_000);
  expect((await w.run(["open", "https://example.com"])).computer).toBe("desk");
  expect(w.others.runs().filter(r => r.startsWith("open"))).toHaveLength(2);
  // The second was answered. The first may still come up beside it.
  expect(w.computers.waitsForAnswer).toBe(true);
  await w.clock.pass(41_000);
  expect(w.computers.waitsForAnswer).toBe(false);
});

test("after 70 s an open that never came up is a new session", async () => {
  const w = world();
  w.others.instead = m => m.path === "/run" ? lost() : undefined;
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.others.instead = undefined;
  await w.clock.pass(71_000);
  expect((await w.run(["open", "https://example.com"])).isHere).toBe(true);
  expect(w.bound()).toEqual([]);
});

test("close and open cross in every order: never a session there that nobody here can reach", async () => {
  // `first` is sent first. The other computer carries them out, and answers them, in either order.
  for (const first of ["open", "close"]) for (const doneFirst of ["open", "close"]) for (const answeredFirst of ["open", "close"]) {
    const w = world();
    await w.run(["open", "https://example.com"], { on: "desk" });
    const waiting = new Map<string, { m: Sent; go: (r: Reply) => void }>();
    w.others.instead = m => m.path === "/run" ? new Promise<Reply>(go => { waiting.set((m.body as any).args[0], { m, go }); }) : undefined;
    const second = first === "open" ? "close" : "open";
    const runs = [w.run([first, ...first === "open" ? ["https://example.com"] : []], { on: "desk" })];
    await tick();
    runs.push(w.run([second, ...second === "open" ? ["https://example.com"] : []], { on: "desk" }));
    await tick();
    expect(waiting.size).toBe(2);
    const replies = new Map<string, Reply>();
    for (const word of [doneFirst, doneFirst === "open" ? "close" : "open"]) replies.set(word, w.others.answer(computer("desk", {}), waiting.get(word)!.m));
    for (const word of [answeredFirst, answeredFirst === "open" ? "close" : "open"]) { waiting.get(word)!.go(replies.get(word)!); await tick(); }
    await Promise.all(runs);
    const isThere = w.others.states.has(idOf());
    if (isThere) expect(w.bound()).toHaveLength(1);
    // One too many is removed by the next `open`.
    w.others.instead = undefined;
    const again = await w.run(["open", "https://example.com"]);
    expect(isThere ? again.computer === "desk" : again.isHere === true).toBe(true);
  }
});

test("a close between the two tries of one open keeps the session there", async () => {
  const w = world();
  w.others.instead = m => m.path === "/run" && (m.body as any).args.includes("open") ? { status: 200, body: { status: 1, stdout: "", stderr: "Error: Extension connection timeout.\n", files: [] } } : undefined;
  const r = await w.run(["open", "https://example.com"], { on: "desk" });
  expect(r.stderr).toBe("[rech] on desk:\nError: Extension connection timeout.\n"); // the client waits for these words
  expect(r.notReplayed).toBeUndefined();
  await w.run(["close"]);
  expect(w.bound()).toHaveLength(1);
  w.others.instead = undefined;
  await w.clock.pass(4_000);
  expect((await w.run(["open", "https://example.com"])).computer).toBe("desk");
  // Later, a close is a close.
  await w.clock.pass(20_000);
  await w.run(["close"]);
  expect(w.bound()).toEqual([]);
});

test("a close that leaves tabs keeps the binding", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.others.instead = m => m.path === "/run" ? { status: 200, body: { status: 3, stdout: "", stderr: "left open\n", files: [] } } : undefined;
  expect((await w.run(["close"])).status).toBe(3);
  expect(w.bound()).toHaveLength(1);
});

// ---- design, section 7 ----

test("the other computer is away", async () => {
  const w = world();
  w.others.instead = away;
  const fresh = await w.run(["open", "https://example.com"], { on: "desk", name: "a" });
  expect(fresh.stderr).toBe("[rech] desk doesn't answer. Nothing was sent. Wake it, or stay here: `rech --on here -s=a open <url>`\n");
  expect(w.bound()).toEqual([]);
  w.others.instead = undefined;
  await w.run(["open", "https://example.com"], { on: "desk" });
  await w.clock.pass(60_000);
  w.others.instead = away;
  for (const args of [["snapshot"], ["open", "https://example.com"]])
    expect((await w.run(args)).stderr).toMatch(/^\[rech\] desk doesn't answer \(last seen 1 min ago\)\. Nothing was sent\. This session's tabs are there\. Wake it, or give the session up: `rech close`\n$/);
  expect(w.bound()).toHaveLength(1);
  expect(w.logs.filter(l => l.includes("desk: doesn't answer"))).toHaveLength(2); // once for each time it went away
});

test("no text of a failure contains the words that the clients react to", async () => {
  const w = world();
  w.others.instead = () => { throw new NoAnswer(new Error("ECONNREFUSED: Unable to connect"), false); };
  expect((await w.run(["open", "https://example.com"], { on: "desk" })).stderr).not.toMatch(/ECONNREFUSED|Extension connection timeout/i);
});

test("a computer that was there a moment ago gets up to 8 s, and a restarting one too", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  let isBack = false;
  w.others.instead = m => isBack ? undefined : m.path === "/run" ? { status: 503, body: { status: 1, restarting: true } } : undefined;
  const waits = w.run(["click", "e1"]);
  await w.clock.pass(3_000);
  isBack = true;
  await w.clock.pass(1_000);
  expect((await waits).stdout).toBe("did click\n");
  isBack = false;
  const late = w.run(["click", "e2"]), start = w.clock.now();
  await w.clock.pass(8_000);
  expect((await late).stderr).toBe("[rech] desk's daemon is restarting and didn't come back in time. Nothing was sent\n");
  expect(w.clock.now() - start).toBeLessThanOrEqual(8_000);
  expect(w.bound()).toHaveLength(1);
});

test("a refused command says so, and keeps the session", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.others.instead = m => m.path === "/run" ? { status: 403, body: { status: 1, stderr: "run-code isn't allowed. rech computer invite --run-code\n" } } : undefined;
  expect((await w.run(["run-code", "async page => 1"])).stderr).toBe("[rech] Nothing ran: desk doesn't allow run-code like this. To do it on this computer: `rech close`, then `rech --on here open <url>`.\n[rech] On desk:\nrun-code isn't allowed. rech computer invite --run-code\n");
  expect(w.bound()).toHaveLength(1);
});

test("a computer that ended the access isn't asked every 30 s, and close frees the session", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.others.instead = () => ({ status: 401, body: undefined });
  expect((await w.run(["snapshot"])).stderr).toContain("desk refuses this computer. New link: `rech computer invite` there");
  const n = w.others.got.length;
  await w.clock.pass(60_000); await w.computers.check();
  expect(w.others.got).toHaveLength(n);
  expect((await w.run(["close"])).status).toBe(3);
  expect(w.bound()).toEqual([]);
  expect(w.owed()).toEqual([]);
});

test("a proxy's error page isn't taken for an answer", async () => {
  const w = world();
  w.others.instead = m => m.path === "/run" ? { status: 502, body: undefined } : undefined;
  expect((await w.run(["open", "https://example.com"], { on: "desk" })).stderr).toContain("It may have run");
  expect(w.bound()).toHaveLength(1);
});

// ---- when an `open` is still under way, or may be ----

/** Holds back what the other computer answers to these requests, after it was carried out. */
function hold(w: ReturnType<typeof world>, which: (m: Sent) => boolean) {
  const waiting: (() => void)[] = [];
  w.others.instead = m => which(m) ? new Promise<Reply>(go => { const r = w.others.answer(computer(m.to), m); waiting.push(() => go(r)); }) : undefined;
  return { waiting, async release() { for (const go of waiting.splice(0)) go(); await tick(); } };
}
const isLoad = (m: Sent) => m.path.startsWith("/load"), isRun = (m: Sent) => m.path === "/run";
const timeout: Reply = { status: 200, body: { status: 1, stdout: "", stderr: "Error: Extension connection timeout.\n", files: [] } };

test("a close that is answered while an open asks for the session: the open starts anew, and leaves nothing behind there", async () => {
  for (const isKnownThere of [true, false]) for (const on of ["desk", undefined]) {
    const w = world();
    await w.run(["open", "https://example.com"], { on: "desk" });
    if (!isKnownThere) w.others.states.clear();
    const held = hold(w, isLoad), opening = w.run(["open", "https://example.com"], { on });
    await tick();
    expect(held.waiting).toHaveLength(1);
    expect((await w.run(["close"])).status).toBe(0);
    expect(w.bound()).toEqual([]);
    await held.release();
    const r = await opening;
    expect(on ? r.computer === "desk" : r.isHere === true).toBe(true);
    expect(w.bound()).toHaveLength(on ? 1 : 0);
    expect(w.others.states.has(idOf())).toBe(!!on);
  }
});

test("a close after an open without an answer: the session can come up later, so its place stays known", async () => {
  const w = world();
  w.others.instead = m => isRun(m) ? lost() : undefined;
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.others.instead = undefined;
  const closed = await w.run(["close"]);
  expect(closed.status).toBe(3);
  expect(closed.stderr).toContain("may still come up on desk. Close it again in 70 s: `rech close`");
  expect(w.bound()).toHaveLength(1);
  w.others.states.set(idOf(), "open"); // now it does
  await w.clock.pass(10_000);
  expect((await w.run(["snapshot"])).computer).toBe("desk");
  expect((await w.run(["close"])).status).toBe(0);
  expect(w.bound()).toEqual([]);
  expect(w.others.states.size).toBe(0);
});

test("an open that got lost counts, although another one was answered meanwhile", async () => {
  const w = world(), waiting: ((r: Reply | Promise<Reply>) => void)[] = [];
  w.others.instead = m => isRun(m) ? new Promise<Reply>(go => { waiting.push(go); }) : undefined;
  const two = [w.run(["open", "https://example.com"], { on: "desk" }), w.run(["open", "https://example.com"], { on: "desk" })];
  await w.clock.pass(1_000);
  waiting[0]!(Promise.reject(new NoAnswer(new Error("closed"), true)));
  await w.clock.pass(1_000);
  waiting[1]!({ status: 200, body: { status: 0, stdout: "", stderr: "", files: [] } });
  await Promise.all(two);
  w.others.instead = undefined;
  await w.run(["snapshot"]);
  expect((await w.run(["close"])).status).toBe(3);
  expect(w.bound()).toHaveLength(1);
  await w.clock.pass(70_000);
  expect((await w.run(["close"])).status).toBe(0);
  expect(w.bound()).toEqual([]);
});

test("an owed close goes out again as long as the lost open can come up, and a new open takes it over", async () => {
  for (const isReopened of [false, true]) {
    const w = world();
    w.others.instead = m => isRun(m) ? lost() : undefined;
    await w.run(["open", "https://example.com"], { on: "desk" });
    w.others.instead = away;
    expect((await w.run(["close"])).stderr).toContain("desk closes these tabs when it is back");
    // Its daemon is back after a crash and knows nothing, while its Chrome is still connecting.
    w.others.instead = undefined;
    await w.clock.pass(40_000); await w.computers.check();
    expect(w.owed()).toHaveLength(1);
    // Other sessions don't have to wait for it.
    expect((await w.run(["open", "https://example.com"], { on: "desk", name: "b" })).status).toBe(0);
    if (isReopened) {
      expect((await w.run(["open", "https://example.com"], { on: "desk" })).status).toBe(0);
      expect(w.owed()).toEqual([]);
    } else w.others.states.set(idOf(), "open");
    await w.clock.pass(31_000); await w.computers.check();
    expect(w.others.states.has(idOf())).toBe(isReopened);
    expect(w.owed()).toEqual([]);
    expect(w.others.states.has(idOf("b"))).toBe(true);
  }
});

test("an open that takes over an owed close also takes over that the lost one may still come up", async () => {
  for (const answer of ["done", "restarting", "forbidden"]) {
    const w = world();
    w.others.instead = m => isRun(m) ? lost() : undefined;
    await w.run(["open", "https://example.com"], { on: "desk" });
    w.others.instead = away;
    await w.run(["close"]);
    await w.clock.pass(10_000);
    const isOpen = (m: Sent) => isRun(m) && (m.body as any).args.includes("open");
    w.others.instead = m => !isOpen(m) || answer === "done" ? undefined : answer === "restarting" ? { status: 503, body: { restarting: true } } : { status: 403, body: { stderr: "no" } };
    const again = w.run(["open", "https://example.com"], { on: "desk" });
    await w.clock.pass(9_000);
    expect((await again).status).toBe(answer === "done" ? 0 : 1);
    expect(w.owed()).toEqual([]);
    w.others.instead = undefined;
    // Also when this daemon ends now.
    if (answer === "done") w.start();
    expect((await w.run(["close"])).status).toBe(3);
    expect(w.bound()).toEqual([["0a1b2c3d", "id-desk"]]);
    w.others.states.set(idOf(), "open"); // now it does
    expect((await w.run(["open", "https://example.com"])).computer).toBe("desk");
    // The 70 s are those of the lost one.
    await w.clock.pass(52_000);
    expect((await w.run(["close"])).status).toBe(0);
    expect([w.bound(), w.others.states.size]).toEqual([[], 0]);
  }
});

const open = (w: ReturnType<typeof world>) => w.run(["open", "https://example.com"], { on: "desk" });

test("after a crash of this daemon, an open without an answer still counts", async () => {
  const closes = (m: Sent) => (m.body as any)?.args?.includes("close") ? { status: 200, body: { status: 0, stdout: "", stderr: "", files: [], tabs: { closed: 1, left: 0 } } } : undefined;
  // One got lost, another one was answered: the closed tab may be that one's.
  let w = world();
  w.others.instead = m => isRun(m) ? lost() : undefined;
  await open(w);
  w.others.instead = undefined;
  await open(w);
  w.start();
  w.others.instead = closes;
  expect((await w.run(["close"])).status).toBe(3);
  expect(w.bound()).toHaveLength(1);
  // Under way when it crashed, long after the first one.
  w = world();
  await open(w);
  await w.clock.pass(100_000);
  w.others.instead = m => isRun(m) ? new Promise<Reply>(() => {}) : undefined;
  void open(w);
  await tick();
  w.start();
  expect(w.computers.waitsForAnswer).toBe(true);
  w.others.instead = closes;
  expect((await w.run(["close"])).status).toBe(3);
});

test("after a start of this daemon, an open that was answered, or is known to have come up, doesn't count as lost", async () => {
  let w = world();
  w.others.instead = m => isRun(m) ? lost() : undefined;
  await open(w);
  w.others.instead = undefined;
  w.others.states.set(idOf(), "open");
  await w.run(["snapshot"]);
  w.start();
  expect(w.computers.waitsForAnswer).toBe(false);
  w = world();
  await open(w);
  w.start();
  expect(w.computers.waitsForAnswer).toBe(false);
  expect(await w.run(["close", "--keep-tabs"])).toMatchObject({ status: 0, stderr: "[rech] on desk\n" });
  expect(w.bound()).toEqual([]);
});

test("the advice to close again keeps --keep-tabs", async () => {
  const w = world();
  w.others.instead = m => isRun(m) ? lost() : undefined;
  await w.run(["open", "https://example.com"], { on: "desk", name: "k" });
  w.others.instead = undefined;
  expect((await w.run(["close", "--keep-tabs"], { name: "k" })).stderr).toContain("Close it again in 70 s: `rech -s=k close --keep-tabs`\n");
});

test("prune forgets only sessions that weren't opened again meanwhile", async () => {
  const w = world([computer("desk")]);
  for (const name of ["p1", "p2"]) await w.run(["open", "https://example.com"], { on: "desk", name });
  let go!: () => void;
  w.others.instead = m => m.path === "/sessions/prune" ? new Promise<Reply>(answer => {
    w.others.states.clear();
    go = () => answer({ status: 200, body: { pruned: [{ id: idOf("p1"), session: "p1" }, { id: idOf("p2"), session: "p2" }] } });
  }) : undefined;
  const pruned = w.computers.prune(0, false);
  await tick();
  expect((await w.run(["open", "https://example.com"], { on: "desk", name: "p1" })).status).toBe(0);
  go();
  expect((await pruned).rows).toHaveLength(2);
  expect(w.bound()).toEqual([["0a1b2c3d-p1", "id-desk"]]);
});

test("after the second try of an open failed too, the advice works: close, then open it here", async () => {
  const w = world();
  w.others.instead = m => isRun(m) && (m.body as any).args.includes("open") ? timeout : undefined;
  await w.run(["open", "https://example.com"], { on: "desk", name: "e" });
  // The client's own.
  await w.run(["close"], { name: "e" });
  expect(w.bound()).toHaveLength(1);
  const second = await w.run(["open", "https://example.com"], { on: "desk", name: "e" });
  expect(second.advice).toBe("Repair it on desk: `rech setup` there. Or open it here: `rech -s=e close`, then `rech --on here -s=e open <url>`");
  // The user's.
  await w.clock.pass(2_000);
  expect((await w.run(["close"], { name: "e" })).status).toBe(0);
  expect((await w.run(["open", "https://example.com"], { on: "here", name: "e" })).isHere).toBe(true);
});

test("the same on this computer: after two tries it can be opened elsewhere", async () => {
  const w = world(), open = async () => (await w.route(["open", "https://example.com"]) as any).done(true);
  await open();
  await w.run(["close"]);
  await open();
  expect((await w.run(["open", "https://example.com"], { on: "desk" })).computer).toBe("desk");
});

test("when the client's close between two tries can't be sent, the second try still goes to the same computer", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.others.instead = m => isRun(m) ? timeout : undefined;
  await w.run(["open", "https://example.com"]);
  w.others.instead = m => isRun(m) ? { status: 503, body: { restarting: true } } : undefined;
  const closing = w.run(["close"]);
  await w.clock.pass(9_000);
  expect((await closing).stderr).toContain("Nothing was sent");
  expect([w.bound().length, w.owed().length]).toEqual([1, 0]);
  w.others.instead = undefined;
  expect((await w.run(["open", "https://example.com"])).computer).toBe("desk");
});

test("an open that was under way here when this daemon crashed: not opened elsewhere before it can have come up", async () => {
  const w = world();
  await w.route(["open", "https://example.com"], { name: "t7" });
  w.start();
  expect((await w.run(["open", "https://example.com"], { on: "desk", name: "t7" })).stderr).toBe("[rech] This session was being opened on this computer when its rechrome daemon ended, and may still come up. Try again in 70 s\n");
  expect((await w.run(["open", "https://example.com"], { on: "RECH_ON=desk", name: "t7" })).isHere).toBe(true);
  expect((await w.run(["open", "https://example.com"], { on: "desk", name: "other" })).computer).toBe("desk");
  await w.route(["open", "https://example.com"], { name: "t8" });
  w.start();
  await w.clock.pass(70_000);
  expect((await w.run(["open", "https://example.com"], { on: "desk", name: "t8" })).computer).toBe("desk");
});

test("when the clock is set back, nothing waits for the time in between", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  await w.computers.check();
  w.clock.set(w.clock.now() - 6 * 3_600_000);
  w.start();
  expect(w.computers.waitsForAnswer).toBe(false);
  w.others.states.clear();
  expect((await w.run(["open", "https://example.com"])).isHere).toBe(true);
  // The regular check, in a daemon that goes on.
  await w.run(["open", "https://example.com"], { on: "desk", name: "b" });
  await w.computers.check();
  w.clock.set(w.clock.now() - 6 * 3_600_000);
  const n = w.others.got.length;
  await w.computers.check();
  expect(w.others.got.length).toBeGreaterThan(n);
});

// ---- what the other computer says, and what it gets ----

test("text from another computer can't steer the terminal, and one bad row doesn't cost the list", async () => {
  expect(shortText("x\x1b[8m\u009b2J\u202e\r\ny")).toBe("x[8m2Jy");
  expect(shortText("a".repeat(500))).toHaveLength(100);
  const w = world([computer("desk")]);
  const rows = [null, 7, { session: "\x1b[2Ja", lastUsed: 1e300, version: "1\x1b[8m" }, { session: "b", lastUsed: 5, live: true }];
  w.others.instead = m => m.path === "/sessions" ? { status: 200, body: { sessions: rows } } : m.path === "/sessions/prune" ? { status: 200, body: { pruned: rows } } : undefined;
  const want = [{ session: "[2Ja", lastUsed: 0, version: "1[8m" }, { session: "b", lastUsed: 5, live: true }];
  expect((await w.computers.sessions()).rows).toMatchObject(want);
  expect((await w.computers.prune(0, false)).rows).toMatchObject(want);
  w.others.profiles = ["\x1b[8mx", 3 as any];
  expect((await w.computers.list() as any[])[0].profiles).toEqual(["[8mx"]);
});

test("after a crash there, its sessions are still in the list", async () => {
  const w = world([computer("desk")]);
  for (const name of ["a", "b", "gone"]) await w.run(["open", "https://example.com"], { on: "desk", name });
  w.others.states.delete(idOf("gone"));
  w.others.instead = m => m.path === "/sessions" ? { status: 200, body: { sessions: [{ id: idOf("a"), session: "a", lastUsed: 5, live: true, version: "1.70.0" }] } } : undefined;
  expect((await w.computers.sessions()).rows).toMatchObject([{ session: "a", version: "1.70.0" }, { session: "b", live: true, client: "github.com/you/app#app@main", profile: you, computer: "desk" }]);
});

test("a path of this computer isn't sent to one that would refuse it, and a typing error doesn't end the session", async () => {
  const w = world();
  const config = await w.run(["open", "--config=/home/you/c.json", "https://example.com"], { on: "desk", name: "q" });
  expect(config.stderr).toMatch(/^\[rech\] Nothing ran\. open doesn't have these options on another computer\. It has: /);
  expect(w.others.got).toEqual([]);
  expect(w.bound()).toEqual([]);
  await w.run(["open", "https://example.com"], { on: "desk" });
  const n = w.others.got.length;
  for (const args of [["screenshot", "--filename=/home/you/x.png"], ["snapshot", "--unknown"], ["goto", "ftp://example.com"]]) {
    const r = await w.run(args);
    expect(r.stderr).toStartWith("[rech] Nothing ran. ");
    expect(r.stderr).not.toContain("rech close");
  }
  expect((await w.run(["upload"], { more: { upload: { hostPath: "/home/you/x.png" } } })).stderr).toContain("upload --host");
  expect((await w.run(["snpshot"])).stderr).toMatch(/^Unknown command: snpshot\n[\s\S]*^ {2}snapshot /m); // the client's hint is made of this
  expect((await w.run(["state-save", "x.json"])).stderr).toContain("doesn't allow state-save like this. To do it on this computer: `rech close`");
  expect(w.others.got).toHaveLength(n);
  expect(w.bound()).toHaveLength(1);
});

test("nobody at the other end of the link: it may be off, or have ended the access, and both is said", async () => {
  const w = world([computer("desk")]);
  await w.run(["open", "https://example.com"], { on: "desk" });
  await w.clock.pass(60_000);
  w.others.instead = () => { throw new NoAnswer(new Error("nobody is answering this link: the host's rech daemon may be down"), false); };
  expect((await w.run(["snapshot"])).stderr).toContain("If it is on, it may have ended this computer's access: `rech computer invite` there makes a new link");
  expect((await w.run(["close"])).stderr).toContain("closes these tabs when it is back. If it is on, it may have ended");
  expect((await w.computers.list() as any[])[0]).toMatchObject({ state: "down", mayHaveEnded: true });
  for (let i = 0; i < 3; i++) { await w.clock.pass(30_000); await w.computers.check(); }
  expect(w.logs.filter(l => l.includes("nobody is answering"))).toHaveLength(1);
});

test("how long ago", () => {
  expect([0, 59_000, 60_000, 3_599_000, 3_600_000, 47 * 3_600_000, 72 * 3_600_000].map(ago)).toEqual(["less than a minute ago", "less than a minute ago", "1 min ago", "59 min ago", "1 h ago", "47 h ago", "3 days ago"]);
});

// ---- owed closes ----

test("a close while it is away: free here at once, and sent there before anything else", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  await w.clock.pass(60_000);
  w.others.instead = away;
  const closed = await w.run(["close"]);
  expect(closed.status).toBe(3);
  expect(closed.stderr).toContain("This session is free again, and desk closes these tabs when it is back");
  expect(w.owed()).toMatchObject([{ session: "0a1b2c3d", computer: "id-desk", profile: you }]);
  expect((await w.run(["open", "https://example.com"])).isHere).toBe(true);
  await w.run(["close"]);
  // Back again, also after a new start here. The same session, twice at once.
  w.start();
  w.others.instead = undefined;
  const n = w.others.runs().length;
  await Promise.all([w.run(["open", "https://example.com"], { on: "desk" }), w.run(["open", "https://example.com"], { on: "desk", name: "b" })]);
  const runs = w.others.runs().slice(n);
  expect(runs[0]).toBe("close");
  expect(runs.filter(r => r.endsWith("close"))).toHaveLength(1);
  expect(w.owed()).toEqual([]);
  expect(w.others.states.get(idOf())).toBe("open");
});

test("the regular check sends what is owed, and nothing when the session is gone already", async () => {
  for (const isGone of [true, false]) {
    const w = world();
    await w.run(["open", "https://example.com"], { on: "desk" });
    await w.clock.pass(60_000);
    w.others.instead = away;
    await w.run(["close", "--keep-tabs"]);
    w.others.instead = undefined;
    if (isGone) w.others.states.clear();
    const n = w.others.runs().length;
    await w.clock.pass(30_000); await w.computers.check();
    expect(w.others.runs().slice(n)).toEqual(isGone ? [] : ["close --keep-tabs"]);
    expect(w.owed()).toEqual([]);
  }
});

test("a close that may have arrived isn't owed", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.others.instead = m => m.path === "/run" ? lost() : undefined;
  expect((await w.run(["close"])).stderr).toContain("It may have run");
  expect(w.owed()).toEqual([]);
  expect(w.bound()).toHaveLength(1);
});

// ---- what ends by itself ----

test("300 isolate sessions that ended there leave no entries, and are asked about 50 at a time", async () => {
  const w = world();
  for (let i = 0; i < 300; i++) await w.run(["open", "https://example.com"], { on: "desk", name: `iso_${i}` });
  expect(w.bound()).toHaveLength(300);
  w.others.states.delete(idOf("iso_0"));
  await w.clock.pass(60_000); await w.computers.check();
  await w.clock.pass(60_000); await w.computers.check();
  await w.clock.pass(30_000); await w.computers.check();
  expect(w.bound()).toHaveLength(299);
  w.others.states.clear();
  const n = w.others.got.length;
  await w.clock.pass(30_000); await w.computers.check();
  expect(w.others.got.length - n).toBe(6);
  expect(w.bound()).toHaveLength(299); // once isn't enough
  await w.clock.pass(30_000); await w.computers.check();
  expect(w.bound()).toEqual([]);
});

test("`rech computer rm` drops what was there", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.write([computer("lap")]);
  w.computers.reload();
  expect(w.bound()).toEqual([]);
  expect((await w.run(["snapshot"])).isHere).toBe(true);
});

test("closeAll ends every session there, and counts what is left", async () => {
  const w = world();
  for (const name of ["a", "b"]) await w.run(["open", "https://example.com"], { on: "desk", name });
  await w.run(["open", "https://example.com"], { on: "lap" });
  expect(await w.computers.closeAll("id-desk")).toBe(0);
  expect(w.bound()).toEqual([["0a1b2c3d", "id-lap"]]);
  w.others.instead = lost;
  expect(await w.computers.closeAll("lap")).toBe(1);
  // "None left" would let `rm --close` leave them open there.
  await expect(w.computers.closeAll("tower")).rejects.toThrow('no computer "tower"');
});

test("`rech computer` sends what is owed before it counts", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  await w.clock.pass(60_000);
  w.others.instead = away;
  await w.run(["close"]);
  expect((await w.computers.list() as any[])[0]).toMatchObject({ state: "down", owed: 1 });
  w.others.instead = undefined;
  expect((await w.computers.list() as any[])[0]).toMatchObject({ state: "up", owed: 0, open: [] });
  expect(w.others.states.size).toBe(0);
});

test("an error of the other daemon without a command's answer is shown, and a file here may begin with @", async () => {
  const w = world();
  w.others.instead = m => m.path === "/run" ? { status: 500, body: { error: "out of disk" } } : undefined;
  expect(await w.run(["open", "https://example.com"], { on: "desk" })).toMatchObject({ status: 1, stderr: "[rech] on desk:\nout of disk" });
  expect([w.computers.hasFile("@id-desk/a.png"), w.computers.hasFile("@2x.png"), w.computers.hasFile("@other/a.png")]).toEqual([true, false, false]);
});

// ---- damaged files ----

test("a damaged computers.json: the last good one counts, and without one new sessions are here and say why", async () => {
  const w = world();
  await w.run(["open", "https://example.com"], { on: "desk" });
  w.write("{");
  w.computers.reload();
  expect((await w.run(["snapshot"])).computer).toBe("desk");
  w.start();
  expect((await w.run(["snapshot"])).stderr).toContain("computers.json can't be used");
  const fresh = await w.run(["open", "https://example.com"], { name: "b" });
  expect(fresh.isHere).toBe(true);
  expect(fresh.stderr).toContain("computers.json can't be used");
  expect((await w.run(["open", "https://example.com"], { name: "b", on: "desk" })).stderr).toContain("computers.json can't be used");
  expect(w.bound()).toHaveLength(1); // nothing was dropped
});

test("a damaged computer-sessions.json refuses open by name, and isn't overwritten", async () => {
  const w = world(), path = join(w.dir, "computer-sessions.json");
  writeFileSync(path, "{ broken");
  w.start();
  for (const on of [undefined, "desk"]) expect((await w.run(["open", "https://example.com"], { on })).stderr).toContain(path);
  expect((await w.run(["snapshot"])).isHere).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("{ broken");
  rmSync(path);
  expect((await w.run(["open", "https://example.com"], { on: "desk" })).computer).toBe("desk");
});

test("an error in computers.json never shows the key in it, and names the file", async () => {
  const w = world(), path = join(w.dir, "computers.json"), { key } = computer("desk");
  w.write(JSON.stringify({ version: 1, computers: [{ ...computer("desk"), key }] }).replace(`"${key}"`, key));
  w.start();
  const said = [w.logs.join(), (await w.run(["open", "https://example.com"])).stderr, (await w.run(["open", "https://example.com"], { on: "desk", name: "b" })).stderr, await readComputers(path).catch(e => e.message)];
  for (const text of said) { expect(text).toContain("not valid JSON"); expect(text).not.toContain(key.slice(0, 20)); }
  expect(said[3]).toStartWith(`${path} can't be used: `);
});

test("without computers in it, the file counts as none", async () => {
  const w = world([]);
  expect(w.computers.reload()).toBe(false);
  expect(w.computers.reload()).toBe(false);
  const path = join(w.dir, "computers.json");
  expect(hasComputers(path)).toBe(false);
  w.write([computer("desk")]);
  expect([w.computers.reload(), w.computers.reload(), hasComputers(path)]).toEqual([true, true, true]);
  w.write("{");
  expect([w.computers.reload(), hasComputers(path)]).toEqual([true, true]);
  rmSync(path);
  expect([w.computers.reload(), hasComputers(path)]).toEqual([false, false]);
});

// ---- the way there ----

test("only an address is a tailnet address, not a name that begins like one", () => {
  for (const host of ["100.64.0.2", "100.127.255.1", "[fd7a:115c:a1e0::1]", "fd7a:115c:a1e0::1"]) expect(isTailnet(host)).toBe(true);
  for (const host of ["100.64.evil.example", "100.64.0.2.example.com", "100.128.0.1", "100.63.0.1", "[fd7a:115c:a1e1::1]"]) expect(isTailnet(host)).toBe(false);
  expect(wayProblem("http://100.64.evil.example:13900/", "100.64.0.1")).toBeString();
});

test("an answer that is too large is given up, and not asked for again", async () => {
  let asked = 0;
  const part = new Uint8Array(4 * 1024 * 1024);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { asked++; let n = 0; return new Response(new ReadableStream({ async pull(c) { if (n++ > 50) c.close(); else { c.enqueue(part); await Bun.sleep(1); } } })); } });
  const w = world([computer("desk", { routes: [{ http: `http://127.0.0.1:${server.port}/` }] })]);
  const ways = new Ways(() => {}, {});
  try {
    await w.run(["open", "https://example.com"], { on: "desk" });
    w.others.instead = m => isRun(m) ? ways.request(w.computers.all[0]!, { ...m, sendBy: Date.now() + 5_000, until: Date.now() + 20_000 }) : undefined;
    expect((await w.run(["snapshot"])).stderr).toContain("Sent to desk, but its answer is too large to be shown (over 32 MB)");
    expect(asked).toBe(1);
  } finally { ways.close(); server.stop(true); }
});

test("a tailnet address gets nothing while this computer isn't in the tailnet, also on an open connection", async () => {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: r => { seen.push(new URL(r.url).pathname); return Response.json({ ok: 1 }); } });
  try {
    let own = ["100.64.0.1"];
    const ways = new Ways(() => {}, {}, () => new Set(own));
    const c = computer("desk", { routes: [{ http: `http://127.0.0.1:${server.port}/`, from: "100.64.0.1" }] });
    const ask = () => ways.request(c, { method: "GET", path: "/load", sendBy: Date.now() + 3_000, until: Date.now() + 5_000 });
    expect((await ask()).body).toEqual({ ok: 1 });
    // Any other address in that range isn't it.
    own = ["100.64.0.9"];
    const error = await ask().catch(e => e);
    expect(error).toBeInstanceOf(NoAnswer);
    expect(error.sent).toBe(false);
    await expect(ways.file(c, "/files/x")).rejects.toThrow();
    expect(seen).toEqual(["/load"]);
    ways.close();
  } finally { server.stop(true); }
});

test("a way that fails before anything was sent is followed by the next, one that fails later isn't", async () => {
  const good: string[] = [], bad: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { good.push("x"); return Response.json({ ok: 1 }); } });
  const cut = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(s) { bad.push("x"); s.end(); } } });
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), closed = free.port;
  free.stop(true);
  try {
    const ways = new Ways(() => {}, {}), run = (port: number) => ways.request(computer("desk", { routes: [port, server.port!].map(p => ({ http: `http://127.0.0.1:${p}/` })) }), { method: "POST", path: "/run", body: { args: ["click"] }, args: ["click", "e1"], sendBy: Date.now() + 5_000, until: Date.now() + 8_000 });
    expect((await run(closed!)).body).toEqual({ ok: 1 });
    const error = await run(cut.port).catch(e => e);
    expect(error.sent).toBe(true);
    expect([good.length, bad.length]).toEqual([1, 1]);
    ways.close();
  } finally { server.stop(true); cut.stop(true); }
});

// ---- rech chooses (design, sections 3 to 7 and 10) ----

const site = "https://example.com/";
const ON = { enabled: true };
const why = (w: ReturnType<typeof world>, body: object = { balance: true }, args = ["open", site]) => w.computers.why({ session: "0a1b2c3d", name: "", args, body: { identity: { key: `worktree:${project}` }, ...body }, label: "", labelThere: "", arrived: w.clock.now(), leaves: () => {} });
/** An `open` as a program's client sends it, when nothing on its side says where. */
const opens = (w: ReturnType<typeof world>, o: { url?: string; name?: string; profile?: string; more?: object; on?: string } = {}) => w.run(["open", o.url ?? site], { name: o.name, profile: o.profile, on: o.on, more: { ...(o.on ? {} : { balance: true }), ...o.more } });
const placeOf = (r: Answer) => r.computer ?? (r.isHere ? "here" : "error");

test("rule 0: without `rech computer on` every open stays here, and nobody is asked for figures", async () => {
  // Only `true`, which the command writes, counts.
  for (const settings of [{}, { enabled: false }, { enabled: "true" }, { enabled: 1 }, { enabled: "yes" }, { enabled: null }, { enabled: [true] }, { ENABLED: true, lb_policy: "first" }]) {
    const w = world(undefined, settings);
    for (let i = 0; i < 20; i++) expect(await opens(w, { name: `s${i}` })).toMatchObject({ isHere: true, stderr: "" });
    await w.clock.pass(120_000);
    await w.computers.check();
    await w.computers.list();
    expect(await w.computers.why({ session: "0a1b2c3d", name: "", args: ["open", site], body: { balance: true }, label: "", labelThere: "", arrived: w.clock.now(), leaves: () => {} })).toEqual(["Every new session opens on this computer: rech doesn't choose. To turn that on: rech computer on"]);
    expect(w.others.asked()).toEqual([]);
    expect(w.others.runs()).toEqual([]);
    expect(w.computers.isOn).toBe(false);
    expect(w.computers.choosing).toEqual({ enabled: false });
    expect(w.logs.filter(l => l.startsWith("choice"))).toEqual([]);
    expect(w.stored()).toEqual({ version: 1, bindings: [], owed: [] });
  }
});

test("while it is off, --on and what is refused there leave nothing behind for later", async () => {
  const w = world();
  await w.run(["open", site], { on: "desk" });
  expect((await w.run(["state-save"])).stderr).toContain("To do it on this computer");
  await w.run(["close"]);
  expect(w.stored()).toEqual({ version: 1, bindings: [], owed: [] });
  expect(w.others.asked()).toEqual([]);
});

test("a new session of a program goes to the quicker computer, says so once, and its commands follow", async () => {
  const w = world([computer("desk")], ON);
  w.load = { cores: 4, cpu: 0.85, memory: 8, pressure: false };
  const first = await opens(w);
  expect(first.stderr).toBe([
    "[rech] this session runs on desk: about 105 ms per command there, 333 ms here (CPU 85 %)",
    "[rech] this project was on this computer last time: website sign-ins can differ on desk",
    `[rech] to stay here: rech close, then rech --on here open <url>   for good: RECH_ON=here in ${project}/.rechrome/.env.local`, ""].join("\n"));
  expect(w.stored().bindings).toMatchObject([{ session: "0a1b2c3d", computer: "id-desk", on: "policy", profile: you }]);
  expect(w.stored().projects).toMatchObject([{ profile: you, last: "id-desk", needs: [] }]);
  expect(w.choice()).toBe("choice: desk for session 0a1b2c3d: least_time: here 333 ms (CPU 85 % of 4 cores, 8.00 GB free); desk 105 ms (CPU 0 % of 8 cores, 8.00 GB free, 5 ms away); last on this computer");
  expect((await w.run(["snapshot"])).stderr).toBe("[rech] on desk\n");
  await w.run(["close"]);
  // Where it was last time: only where it is.
  expect((await opens(w)).stderr).toBe("[rech] this session runs on desk: about 105 ms per command there, 333 ms here (CPU 85 %)\n");
});

test("a project goes back to its last computer, unless another is clearly quicker", async () => {
  const w = world([computer("desk")], ON);
  await opens(w);
  await w.run(["close"]);
  w.load!.cpu = 0;
  await w.clock.pass(60_000);
  expect((await opens(w)).computer).toBe("desk"); // 105 there, 100 here
  await w.run(["close"]);
  await w.clock.pass(60_000);
  w.others.figures.desk = { cores: 4, cpu: 0.85 };
  const back = await opens(w);
  expect(back.stderr).toBe([
    "[rech] this session runs on this computer: about 100 ms per command here, 338 ms on desk (CPU 85 %)",
    "[rech] this project was on desk last time: website sign-ins can differ here",
    `[rech] to stay on desk: rech close, then rech --on desk open <url>   for good: RECH_ON=desk in ${project}/.rechrome/.env.local`, ""].join("\n"));
  // Now its last one is this one again, and that is as always.
  await w.clock.pass(60_000);
  w.others.figures.desk = {};
  expect(await opens(w)).toMatchObject({ isHere: true, stderr: "" });
  // Another project, and another account of this one, have their own.
  expect(w.stored().projects).toHaveLength(1);
});

test("it is remembered for 30 days, also through a restart, and --on counts", async () => {
  const w = world([computer("desk")], ON);
  w.load!.cpu = 0;
  await w.run(["open", site], { on: "desk" });
  await w.run(["close"]);
  w.start();
  await w.clock.pass(29 * 86_400_000);
  expect((await opens(w)).computer).toBe("desk");
  await w.run(["close"]);
  await w.clock.pass(29 * 86_400_000);
  expect((await opens(w)).computer).toBe("desk"); // used since
  await w.run(["close"]);
  await w.clock.pass(31 * 86_400_000);
  expect((await opens(w)).isHere).toBe(true);
  // --on here is a decision too. An address of this computer isn't.
  await w.run(["open", site], { on: "desk" });
  await w.run(["close"]);
  await opens(w, { url: "http://localhost:3000" });
  expect(w.stored().projects).toMatchObject([{ last: "id-desk" }]);
  await opens(w, { on: "here" });
  expect(w.stored().projects).toMatchObject([{ last: "here" }]);
});

test("what has to be here is here, although another computer is quicker, and nobody is asked", async () => {
  const cases: [string, Parameters<typeof opens>[1] | string[], ((w: ReturnType<typeof world>) => void)?][] = [
    ["RECHROME_URL is exported", { on: "address" }],
    ["its tab comes to the front", { more: { balance: false, foreground: true } }],
    ["its tab comes to the front", { more: { foreground: true } }],
    ["this client doesn't say", { more: { balance: undefined } }], // an older one
    ["--on here", { on: "here" }],
    ["RECH_ON=here", { on: "RECH_ON=here" }],
    ["no address yet", ["open"]],
    ["no address yet", { url: "about:blank" }],
    ["leads to this computer or its network", { url: "http://localhost:3000" }],
    ["leads to this computer or its network", { url: "https://login.example.com/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A8976%2Fcallback" }],
    ["its options", ["open", site, "--config=x.json"]],
    ["its options", ["open", site, "--profile=/home/you/chrome"]],
    ["its options", ["open", site, "--browser=firefox"]],
    ["no account email", {}, w => { w.account = "qa"; }],
    ["a managed one", {}, w => { w.onlyHere = "its profile is a managed one"; }],
  ];
  for (const [why, how, change] of cases) {
    const w = world([computer("desk", { accounts: [{ email: you, remote: you }, { email: "qa", remote: "qa" }] })], ON);
    change?.(w);
    const r = Array.isArray(how) ? await w.run(how, { more: { balance: true } }) : await opens(w, how);
    expect([why, placeOf(r), r.stderr]).toEqual([why, "here", ""]);
    expect(w.choice()).toContain(why);
    expect(w.choice()).not.toMatch(/https?:|localhost|8976/); // no page addresses in the log
    expect(w.others.asked()).toEqual([]);
  }
});

test("which addresses need this computer or its network", () => {
  for (const a of ["http://localhost", "http://LOCALHOST.:3000/", "http://app.localhost/", "http://127.0.0.1", "http://127.1/", "http://2130706433/", "http://0x7f.1/", "http://0.0.0.0:1", "http://[::1]:3000/", "http://[::]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:192.168.1.5]/",
    "http://10.1.2.3", "http://172.16.0.1", "http://172.31.9.9", "http://192.168.1.5:8080/", "http://169.254.1.1", "http://100.64.0.2", "http://100.127.1.1", "http://[fe80::1]/", "http://[fd7a:115c:a1e0::1]/", "http://[fc00::1]/",
    "http://printer.local/", "http://nas/", "http://desk.tail1234.ts.net/", "http://router.home.arpa/", "file:///etc/hosts", "chrome://version", "ftp://example.com/", "example.com", "about:srcdoc",
    "https://a.example/?redirect_uri=http://localhost:8976/cb", "https://a.example/?redirect_uri=http%3A%2F%2F127.0.0.1%3A8976%2Fcb", "https://a.example/#/login?next=http%253A%252F%252Flocalhost%253A1%252F",
    "https://a.example/?continue=https%3A%2F%2Fb.example%2F%3Fr%3Dhttp%25253A%25252F%25252Flocalhost%25253A1", "https://a.example/?state=%7B%22back%22%3A%22http%3A%2F%2Flocalhost%3A1%22%7D", "https://a.example/?host=localhost:3000", "https://a.example/?host=127.0.0.1%3A3000",
    "https://a.example/?return=vscode://x.y/did-authenticate", "https://a.example/?u=http://192.168.0.7/", "https://a.example/?u=http%3A%2F%2F[::1]:9/",
    "https://a.example/?next=//localhost:3000/cb", "https://a.example/?next=%2F%2Flocalhost%3A3000%2Fcb", "https://a.example/?r=app.localhost:3000", "https://a.example/?r=0.0.0.0:3000", "https://a.example/?u=192.168.1.5:80", "https://a.example/?u=//192.168.1.5/", "https://a.example/?u=//nas/", "https://a.example/?r=http%3A%5C%2F%5C%2Flocalhost%3A3000", "https://a.example/?s=%7B%22r%22%3A%22%5C%2F%5C%2Flocalhost%22%7D",
    "https://a.example/?redirect_uri=com.example.app:/oauth2redirect", "https://a.example/?redirect_uri=com.example.app%3A%2Foauth2redirect", "https://a.example/?r=http:/localhost:3000", "https://a.example/?r=mybox.local:3000", "https://a.example/?r=desk.tail1234.ts.net:3000", "https://a.example/?r=desk:3000/cb", "https://a.example/?r=desk%3A3000%2Fcb", "https://a.example/?r=//me@localhost:3000", "https://a.example/?r=//me:x@nas/"]) expect([a, leadsHere(a)]).toEqual([a, true]);
  for (const a of ["https://example.com", "https://example.com/localhost", "https://localhost.example.com/", "https://127.example.com/", "https://10.example.com/", "http://172.32.0.1/", "http://100.128.0.1/", "http://8.8.8.8/", "http://[2001:db8::1]/",
    "https://local.example/", "https://a.example/?q=localhost%20tricks%3F".replace("localhost%20", "mylocalhost%20"), "https://a.example/?next=https%3A%2F%2Fb.example%2F", "https://a.example/?scope=user:email&redirect_uri=urn:ietf:wg:oauth:2.0:oob", "https://a.example/?p=100%", "https://a.example/?version=10.1.2.3", "https://a.example/?u=//b.example/x", "https://a.example/?u=8.8.8.8:53", "https://a.example/?u=mylocalhost:1", "https://a.example/?u=localhost.example.com:1", "https://a.example/#part",
    "https://a.example/?r=http:/b.example/x", "https://a.example/?r=b.example:3000/cb", "https://a.example/?r=//me@b.example/", "https://a.example/?login_hint=me@mybox.local", "https://a.example/?file=my.local", "https://a.example/?at=12:30/x", "https://a.example/?q=line:12", "https://a.example/?q=a:b/c"]) expect([a, leadsHere(a)]).toEqual([a, false]);
  // Only this very computer: its network may be the other one's too.
  for (const [a, is] of [["http://localhost:1", true], ["http://0.0.0.0:1", true], ["http://[::1]/", true], ["https://a.example/?r=http%3A%2F%2Flocalhost%3A1", true], ["http://192.168.1.5/", false], ["http://nas/", false], ["https://a.example/?u=//localhost:1", true], ["https://a.example/?u=192.168.1.5:80", false], ["https://a.example/?r=http:/localhost:1", true], ["https://a.example/?r=//me@localhost:1", true], ["https://a.example/?r=com.example.app:/cb", false], ["https://a.example/?r=desk:3000/cb", false], ["about:blank", false]] as const) expect([a, leadsHere(a, true)]).toEqual([a, is]);
});

test("a session that is here already stays here, whatever the figures say", async () => {
  for (const state of ["open", "opening", "waiting", "closing"] as const) {
    const w = world(undefined, ON);
    w.here.set("0a1b2c3d", state);
    expect(await opens(w)).toMatchObject({ isHere: true, stderr: "" });
    expect(w.others.asked()).toEqual([]);
  }
});

test("20 opens of one session at once, with figures that change between them, make one session", async () => {
  for (const isHereFirst of [true, false]) {
    const w = world(undefined, ON);
    w.opensHere = true;
    w.load!.cpu = isHereFirst ? 0 : 1;
    let n = 0;
    w.others.instead = m => { if (m.path.includes("figures")) w.load!.cpu = n++ % 2; return undefined; };
    const all = await Promise.all(Array.from({ length: 20 }, async (_, i) => { if (i % 3 === 0) w.load!.cpu = (i + (isHereFirst ? 0 : 1)) % 2; return opens(w); }));
    expect(new Set(all.map(placeOf)).size).toBe(1);
    expect(new Set(w.others.got.filter(m => m.path === "/run").map(m => m.to)).size).toBeLessThanOrEqual(1);
  }
});

test("the client's second try after Chrome's extension didn't answer stays on this computer", async () => {
  const w = world(undefined, ON);
  w.load!.cpu = 0;
  const first = await w.route(["open", site], { more: { balance: true } }) as any;
  first.done(true);
  w.load!.cpu = 1;
  expect((await w.run(["close"])).isHere).toBe(true);
  await w.clock.pass(2_000);
  expect((await opens(w)).isHere).toBe(true);
  // A new one, later, gets a new choice.
  await w.clock.pass(10_000);
  expect((await opens(w)).computer).toBeString();
});

test("ten sessions at once are spread: one that has just started counts before the figures show it", async () => {
  const w = world([computer("desk"), computer("lap")], ON);
  w.others.figures = { desk: { cores: 6 }, lap: { cores: 6 } };
  await Promise.all(Array.from({ length: 10 }, (_, i) => opens(w, { name: `s${i}` })));
  const to = (name: string) => w.stored().bindings.filter((b: any) => b.computer === `id-${name}`).length;
  expect([to("desk"), to("lap")].sort()).toEqual([5, 5]);
});

test("a free computer asks nobody, and an open waits at most 0.3 s for the others", async () => {
  const w = world([computer("desk")], ON);
  w.load!.cpu = 0;
  expect((await opens(w)).isHere).toBe(true);
  expect(w.others.asked()).toEqual([]);
  expect(w.choice()).toContain("not asked: it couldn't be clearly quicker");
  w.load!.cpu = 1;
  let answer = () => {};
  w.others.instead = m => m.path.includes("figures") ? new Promise(go => { answer = () => go(w.others.answer(computer("desk"), m)); }) : undefined;
  const slow = opens(w, { name: "a" });
  await w.clock.pass(290);
  expect(await Promise.race([slow, "waits"])).toBe("waits");
  await w.clock.pass(20);
  expect((await slow).isHere).toBe(true);
  expect(w.choice()).toContain("desk: didn't answer in time");
  expect(w.logs.join()).not.toContain("desk: doesn't answer"); // slow isn't away
  // Its answer is for the next one, which asks nobody again for 5 s.
  w.others.instead = undefined;
  answer();
  await tick();
  const n = w.others.asked().length;
  expect((await opens(w, { name: "b" })).computer).toBe("desk");
  expect(w.others.asked()).toHaveLength(n);
});

test("old figures are none, and a computer that can't measure isn't chosen by them", async () => {
  for (const [figures, why] of [[{ ageMs: 16_000 }, "has no current figures"], [{ cpu: 7 }, "has no current figures"], [{ isOld: true }, "too old to say"], [{ accepting: false }, "its daemon is restarting"], [{ ready: [] }, "Try it once: rech --on desk open <url>"]] as const) {
    const w = world([computer("desk")], ON);
    w.others.figures.desk = figures as any;
    expect((await opens(w)).isHere).toBe(true);
    expect(w.choice()).toContain(why);
  }
  // This one without figures counts as free.
  const w = world([computer("desk")], ON);
  w.load = undefined;
  expect((await opens(w)).isHere).toBe(true);
});

// ---- when it doesn't work there ----

const onRun = (name: string, what: (m: Sent) => Reply | never) => (m: Sent) => m.to === name && m.path === "/run" ? what(m) : undefined;
const restarting = () => ({ status: 503, body: { status: 1, restarting: true } });
const best = { desk: { ms: 1 }, lap: { ms: 90 } };

test("an open that certainly didn't run goes to the next computer, and one that may have run doesn't", async () => {
  for (const [what, to] of [[away, "lap"], [restarting, "lap"], [() => ({ status: 403, body: { status: 1, stderr: "not shared" } }), "lap"], [() => ({ status: 401, body: {} }), "lap"], [lost, "desk"], [() => ({ status: 502, body: undefined }), "desk"]] as const) {
    const w = world(undefined, ON);
    w.others.figures = best;
    w.others.instead = onRun("desk", what as any);
    const r = await opens(w);
    expect(placeOf(r)).toBe(to);
    expect(w.others.got.filter(m => m.path === "/run").map(m => m.to)).toEqual(to === "lap" ? ["desk", "lap"] : ["desk"]);
    expect(w.bound()).toEqual([["0a1b2c3d", `id-${to}`]]);
    if (to === "desk") expect(r.stderr).toContain("It may have run; it was not repeated");
    else expect(r.stderr).toContain("this session runs on lap");
  }
});

test("when no other one takes it, it opens here, after the retries of the file", async () => {
  for (const [lb_retries, sent] of [[2, 3], [1, 2], [0, 1]] as const) {
    const w = world(["a", "b", "c", "d"].map(n => computer(n)), { ...ON, lb_retries });
    w.others.instead = m => m.path === "/run" ? away() : undefined;
    expect(await opens(w)).toMatchObject({ isHere: true, stderr: "" });
    expect(w.others.runs()).toHaveLength(sent);
    expect(w.bound()).toEqual([]);
  }
  // The time counts too: each try can take 3 s, and the client waits for 70 s in all.
  const w = world(["a", "b", "c", "d"].map(n => computer(n)), { ...ON, lb_retries: 9 });
  w.others.instead = m => m.path === "/run" ? w.clock.sleep(m.sendBy - w.clock.now()).then(away) : undefined;
  const start = w.clock.now(), r = opens(w);
  await w.clock.pass(20_000);
  expect((await r).isHere).toBe(true);
  expect(w.others.got.filter(m => m.path === "/run").at(-1)!.sendBy - start).toBeLessThanOrEqual(8_000);
  expect(w.others.runs()).toHaveLength(2);
});

test("20 opens of one session while its computer goes away: one session, and no error", async () => {
  const w = world(undefined, ON);
  w.others.figures = best;
  w.others.instead = onRun("desk", away);
  const all = Promise.all(Array.from({ length: 20 }, () => opens(w)));
  await w.clock.pass(3_000);
  expect((await all).map(placeOf)).toEqual(Array(20).fill("lap"));
  expect(w.bound()).toEqual([["0a1b2c3d", "id-lap"]]);
});

test("a session that has been there isn't moved when its computer is away", async () => {
  const w = world(undefined, ON);
  w.others.figures = best;
  await opens(w);
  w.others.instead = m => m.to === "desk" ? away() : undefined;
  const again = opens(w);
  await w.clock.pass(10_000);
  expect((await again).stderr).toContain("desk doesn't answer");
  expect(w.bound()).toEqual([["0a1b2c3d", "id-desk"]]);
});

test("a computer that couldn't be reached is left out for fail_duration, one that refuses until it is added anew", async () => {
  const w = world([computer("desk")], { ...ON, fail_duration: "20s" });
  w.others.instead = away;
  await opens(w);
  const n = w.others.got.length;
  await w.clock.pass(10_000);
  await opens(w, { name: "a" });
  expect(w.others.got).toHaveLength(n);
  expect(w.choice()).toContain("desk: doesn't answer");
  await w.clock.pass(15_000);
  w.others.instead = undefined;
  expect((await opens(w, { name: "b" })).computer).toBe("desk");
  w.others.instead = () => ({ status: 401, body: {} });
  await w.clock.pass(31_000);
  await w.computers.check();
  const m = w.others.got.length;
  for (let i = 0; i < 5; i++) { await w.clock.pass(31_000); await w.computers.check(); expect((await opens(w, { name: "c" })).isHere).toBe(true); }
  expect(w.others.got).toHaveLength(m);
  expect(w.choice()).toContain("desk: refuses this computer");
});

test("a computer whose Chrome doesn't answer costs one open, not one every 30 s", async () => {
  const w = world([computer("desk")], ON);
  w.others.figures.desk = { ready: [you] };
  // As the client does it: `open`, then `close` and `open` again.
  w.others.instead = m => {
    if (m.path !== "/run" || !(m.body as any).args.includes("open")) return;
    w.others.figures.desk = { ready: [] }; // what the daemon there says from then on
    return { status: 200, body: { status: 1, stdout: "", stderr: "Error: Extension connection timeout.\n", files: [] } };
  };
  expect((await opens(w)).advice).toContain("Repair it on desk");
  await w.run(["close"]);
  expect((await opens(w)).computer).toBe("desk");
  const n = w.others.runs().length;
  for (let i = 0; i < 6; i++) { await w.clock.pass(31_000); await w.computers.check(); expect((await opens(w, { name: `s${i}` })).isHere).toBe(true); }
  expect((await opens(w)).isHere).toBe(true); // the failed session itself, too
  expect(w.others.runs()).toHaveLength(n);
  w.others.figures.desk = { ready: [you] };
  await w.clock.pass(31_000);
  expect((await opens(w, { name: "later" })).computer).toBe("desk");
});

test("what changes in computers.json while an open waits for figures counts for it", async () => {
  const desk = computer("desk");
  const cases: [string, (w: ReturnType<typeof world>) => void, string][] = [
    ["off", w => { w.settings = { enabled: false }; w.write([desk]); }, "rech was told meanwhile not to choose"],
    ["drain", w => w.write([{ ...desk, drain: true }]), "desk: drained"],
    ["account", w => w.write([{ ...desk, accounts: [{ email: "me@example.com", remote: "me@example.com" }] }]), `desk: ${you} isn't accepted for it`],
    ["rm", w => w.write([computer("lap")]), "least_time: here"],
    ["rm of the last one", w => w.write([]), "rech was told meanwhile not to choose"],
    ["no file", w => rmSync(join(w.dir, "computers.json")), "rech was told meanwhile not to choose"],
  ];
  for (const [what, change, reason] of cases) {
    const w = world([desk], ON);
    w.others.figures.desk = { ms: 5 };
    // It was there last time, so that a removed one would be named.
    expect((await opens(w, { name: "a" })).computer).toBe("desk");
    await w.clock.pass(60_000);
    let answer = () => {};
    w.others.instead = m => m.path.includes("figures") ? new Promise(go => { answer = () => go(w.others.answer(desk, m)); }) : undefined;
    const n = w.others.runs().length, waiting = opens(w, { name: "b" });
    await tick();
    change(w);
    w.computers.reload();
    answer();
    await tick();
    expect([what, placeOf(await waiting), w.others.runs().length]).toEqual([what, "here", n]);
    expect(w.choice()).toContain(reason);
    if (what !== "drain" && what !== "account") expect(w.choice()).not.toContain("desk");
    expect(w.bound().filter((b: string[]) => b[0]!.endsWith("-b"))).toEqual([]);
  }
});

test("`--on <name> open` ends what was remembered as refused, also while rech doesn't choose", async () => {
  const w = world([computer("desk")], ON);
  await opens(w);
  expect((await w.run(["state-save"])).stderr).toContain("until `rech --on desk open <url>`");
  await w.run(["close"]);
  w.settings = { enabled: false };
  w.write([computer("desk")]);
  w.computers.reload();
  expect((await w.run(["open", site], { on: "desk" })).status).toBe(0);
  await w.run(["close"]);
  expect(w.stored().projects.map((p: any) => p.needs)).toEqual([[]]);
  w.settings = ON;
  w.write([computer("desk")]);
  w.computers.reload();
  await w.clock.pass(60_000);
  expect((await opens(w)).computer).toBe("desk");
});

test("a project that needs run-code fails once, then opens where it is allowed", async () => {
  const w = world(undefined, ON);
  w.others.figures = best;
  await opens(w);
  w.others.instead = m => m.path === "/run" && (m.body as any).args.includes("run-code") ? { status: 403, body: { status: 1, stderr: "run-code needs --run-code\n" } } : undefined;
  const refused = await w.run(["run-code", "async page => 1"]);
  expect(refused.stderr).toBe("[rech] Nothing ran: desk doesn't allow run-code. New sessions of this project now open where that is possible, for 30 days or until `rech --on desk open <url>`. Close this one and open it again: `rech close`, then `rech open <url>`\n[rech] On desk:\nrun-code needs --run-code\n");
  await w.run(["close"]);
  await w.clock.pass(60_000);
  expect((await opens(w)).isHere).toBe(true);
  expect(w.choice()).toContain("desk: doesn't allow run-code, which this project needs");
  await w.clock.pass(60_000);
  w.others.figures.lap = { ms: 90, allows: ["run-code"] } as any;
  expect((await opens(w, { name: "b" })).computer).toBe("lap");
});

test("what no other computer can do keeps the project's next sessions here", async () => {
  for (const [args, need] of [[["state-save"], "state-save"], [["goto", "http://localhost:3000"], "an address of this computer"], [["goto", "https://a.example/?r=http%3A%2F%2Flocalhost%3A1"], "an address of this computer"]] as const) {
    const w = world([computer("desk")], ON);
    await opens(w);
    const n = w.others.runs().length, r = await w.run([...args]);
    expect([args[0], r.status, w.others.runs().length]).toEqual([args[0], 1, n]);
    expect(r.stderr).toContain("New sessions of this project now open");
    await w.run(["close"]);
    await w.clock.pass(60_000);
    expect((await opens(w)).isHere).toBe(true);
    expect(w.choice()).toContain(`this project needs ${need}`);
    expect((await why(w)).join("\n")).toContain(`this project needs ${need}.\nThat it needs ${need} is remembered for 30 days after it was refused. To end that: rech --on <name> open <url>`);
    // Whoever says that it goes there again ends that.
    await w.run(["close"]);
    expect((await w.run(["open", site], { on: "desk" })).status).toBe(0);
    await w.run(["close"]);
    await w.clock.pass(60_000);
    expect((await opens(w)).computer).toBe("desk");
  }
});

test("an option that only has to be written differently keeps no project here", async () => {
  for (const args of [["screenshot", "--filename=/home/you/x.png"], ["click", "e1", "--nonsense"]]) {
    const w = world([computer("desk")], ON);
    await opens(w);
    const r = await w.run(args);
    expect(r.status).toBe(1);
    expect(r.stderr).toStartWith("[rech] Nothing ran. ");
    await w.run(["close"]);
    await w.clock.pass(60_000);
    expect((await opens(w)).computer).toBe("desk");
    expect(w.stored().projects).toMatchObject([{ needs: [] }]);
  }
});

// ---- how far away, and what counts ----

test("until it is known how far away it is, a computer isn't chosen", async () => {
  const w = world([computer("desk")], ON);
  w.load = { cores: 4, cpu: 0.85, memory: 8, pressure: false };
  w.others.figures.desk = { ms: 250 };
  let n = 0, second = () => {};
  w.others.instead = m => {
    if (!m.path.includes("figures")) return;
    const answer = w.others.answer(computer("desk"), m);
    if (n++) return new Promise<Reply>(go => { second = () => go(answer); });
    return { ...answer, ms: undefined }; // it had to connect
  };
  const first = opens(w);
  await tick();
  expect(n).toBe(2);
  await w.clock.pass(310);
  expect((await first).isHere).toBe(true);
  expect(w.choice()).toContain("desk: didn't answer in time");
  second();
  await tick();
  await opens(w, { name: "b" });
  expect(w.choice()).toMatch(/desk 350 ms .*250 ms away/);
});

test("least_conn: opens that waited for the same figures see each other", async () => {
  const w = world(undefined, { ...ON, lb_policy: "least_conn" });
  const all = await Promise.all(Array.from({ length: 21 }, (_, i) => w.route(["open", site], { name: `s${i}`, more: { balance: true, identity: { key: `/p${i}` } } })));
  const count = (name?: string) => all.filter(r => ("status" in r ? r.computer : undefined) === name).length;
  expect([count(), count("desk"), count("lap")]).toEqual([7, 7, 7]);
  expect(w.choice()).toMatch(/here \d+ ms \(.*\d+ open sessions.*desk \d+ ms \(.*\d+ open sessions/);
});

/** Hands on what it gets after `ms`, connecting included. */
function farAway(port: number, ms: number) {
  const made = { count: 0 };
  const server = Bun.listen<{ to?: Bun.Socket; queue: Promise<unknown> }>({ hostname: "127.0.0.1", port: 0, socket: {
    open(s) {
      made.count++;
      s.data = { queue: Bun.sleep(2 * ms).then(() => Bun.connect({ hostname: "127.0.0.1", port, socket: { data: (_, d) => { const copy = Buffer.from(d); setTimeout(() => s.write(copy), ms); }, close: () => { s.end(); } } })).then(to => { s.data.to = to; }) };
    },
    data(s, d) { const copy = Buffer.from(d); s.data.queue = s.data.queue.then(() => Bun.sleep(ms)).then(() => { s.data.to?.write(copy); }); },
    close(s) { s.data.to?.end(); },
  } });
  return { made, port: server.port, stop: () => server.stop(true) };
}

test("on a connection that was silent, a question for figures is the look itself; a command is still looked for first", async () => {
  const seen: string[] = [];
  let isDead = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, async fetch(r) { seen.push(new URL(r.url).pathname + new URL(r.url).search); if (isDead) { isDead = false; await Bun.sleep(4_000); } return Response.json({ ok: 1 }); } });
  const far = farAway(server.port!, 40), ways = new Ways(() => {}, {}), c = computer("desk", { routes: [{ http: `http://127.0.0.1:${far.port}/` }] });
  const ask = (method: "GET" | "POST", path: string) => ways.request(c, { method, path, ...(method === "POST" ? { body: {} } : {}), sendBy: Date.now() + 8_000, until: Date.now() + 8_000 });
  try {
    expect((await ask("GET", "/load?figures=1")).ms).toBeUndefined();
    await Bun.sleep(5_200);
    expect((await ask("GET", "/load?figures=1")).ms).toBeGreaterThan(70);
    expect(seen).toEqual(["/load?figures=1", "/load?figures=1"]);
    expect(far.made.count).toBe(1);
    await Bun.sleep(5_200);
    await ask("POST", "/run");
    expect(seen.slice(2)).toEqual(["/load", "/run"]);
    // One that only looks open is given up after 2 s, and the question goes over a new one.
    await Bun.sleep(5_200);
    isDead = true;
    const start = Date.now();
    expect((await ask("GET", "/load?figures=1")).body).toEqual({ ok: 1 });
    expect(Date.now() - start).toBeLessThan(3_800);
  } finally { ways.close(); far.stop(); server.stop(true); }
}, 40_000);

// ---- settings ----

test("turning it on and off loses no session", async () => {
  const w = world([computer("desk")], ON), set = (settings: object) => { w.settings = settings; w.write([computer("desk", { key: w.computers.all[0]!.key })]); w.computers.reload(); };
  await opens(w, { name: "a" });
  set({ enabled: false });
  expect((await w.run(["snapshot"], { name: "a" })).computer).toBe("desk");
  expect((await opens(w, { name: "b" })).isHere).toBe(true);
  set(ON);
  expect((await w.run(["snapshot"], { name: "a" })).computer).toBe("desk");
  expect((await opens(w, { name: "a" })).computer).toBe("desk");
  expect((await opens(w, { name: "c" })).computer).toBe("desk");
  set({});
  expect((await w.run(["close"], { name: "a" })).computer).toBe("desk");
  expect(w.bound()).toEqual([["0a1b2c3d-c", "id-desk"]]);
});

test("drain, speed and the policies", async () => {
  const at = async (all: Computer[], settings: object, o: { count?: number; figures?: object; cpu?: number; n?: number } = {}) => {
    const w = world(all, { ...ON, ...settings });
    w.count = o.count ?? 0;
    w.load!.cpu = o.cpu ?? 0;
    w.others.figures = (o.figures ?? {}) as any;
    const got: string[] = [];
    for (let i = 0; i < (o.n ?? 1); i++) got.push(placeOf(await opens(w, { name: `s${i}`, more: { identity: { key: `/p${i}` } } })));
    return got;
  };
  const both = [computer("desk"), computer("lap")];
  expect(await at([computer("desk", { drain: true })], {}, { cpu: 1 })).toEqual(["here"]);
  expect(await at([computer("desk", { speed: 2 })], {})).toEqual(["desk"]);
  expect(await at([computer("desk", { speed: 2 })], { here: { speed: 2 } })).toEqual(["here"]);
  expect(await at(both, { lb_policy: "first" })).toEqual(["desk"]);
  expect(await at([computer("desk", { drain: true }), computer("lap")], { lb_policy: "first" })).toEqual(["lap"]);
  expect(await at(both, { lb_policy: "round_robin" }, { n: 4 })).toEqual(["desk", "lap", "here", "desk"]);
  expect(await at(both, { lb_policy: "least_conn" }, { count: 3, figures: { desk: { open: 2 }, lap: { open: 1 } } })).toEqual(["lap"]);
  expect(await at(both, { lb_policy: "least_conn" }, { count: 0, figures: { desk: { open: 2 }, lap: { open: 1 } } })).toEqual(["here"]);
  // --on reaches a drained one.
  const w = world([computer("desk", { drain: true })], ON);
  expect((await w.run(["open", site], { on: "desk" })).computer).toBe("desk");
  // A policy without figures has none to show.
  const f = world([computer("desk")], { ...ON, lb_policy: "first" });
  expect((await opens(f)).stderr).toStartWith("[rech] this session runs on desk (policy first)\n");
});

test("odd settings are errors, unknown ones are named, and the last good file stays in force", async () => {
  const all = [computer("desk")];
  for (const [wrong, says] of [[{ lb_policy: "fastest" }, "There is: least_time, first, least_conn, random, round_robin"], [{ dial_timeout: 3 }, "dial_timeout is a time such as 3s"], [{ health_interval: "0s" }, "health_interval"], [{ lb_retries: -1 }, "lb_retries"], [{ max_fails: 0 }, "max_fails"], [{ here: { speed: 0 } }, "speed is a number"]] as const) {
    const w = world(all, ON);
    w.settings = { ...ON, ...wrong };
    w.write(all);
    expect(w.computers.reload()).toBe(true);
    expect(w.logs.join("\n")).toContain(says);
    expect((await opens(w)).computer).toBe("desk");
    // After a start with it, there is none.
    w.start();
    expect((await opens(w, { name: "b" })).stderr).toContain("computers.json can't be used, so this session is on this computer");
  }
  await expect(updateComputers(f => { f.computers.push(computer("x", { speed: 1000 })); }, join(folder(), "computers.json"))).rejects.toThrow("speed is a number");
  const w = world(all, { ...ON, lb_polcy: "first" });
  expect(w.logs).toContain("computers.json: this version doesn't know lb_polcy");
});

test("while it is on, all computers are asked from time to time, and `rech computer` shows what they say", async () => {
  const w = world(undefined, ON);
  w.others.figures = { desk: { cpu: 0.25, memory: 12.34 }, lap: { ready: [] } };
  await w.computers.check();
  expect(w.others.asked().sort()).toEqual(["desk", "lap"]);
  await w.clock.pass(29_000);
  await w.computers.check();
  expect(w.others.asked()).toHaveLength(2);
  await w.clock.pass(2_000);
  await w.computers.check();
  expect(w.others.asked()).toHaveLength(4);
  expect(await w.computers.list()).toMatchObject([{ name: "desk", state: "up", cores: 8, cpu: 0.25, memory: 12.34, pressure: false, ready: [you] }, { name: "lap", ready: [] }]);
  expect(w.computers.choosing).toMatchObject({ enabled: true, policy: "least_time", here: { cores: 8, cpu: 1, speed: 1 } });
  expect(howBusy({ cores: 8, cpu: 0.834, memory: 0.5, pressure: true, at: 0 })).toBe("CPU 83 %, 0.50 GB free, memory pressure");
});

test("`rech computer why` says what decides, and opens nothing", async () => {
  const w = world(undefined, ON);
  w.others.figures = { desk: {}, lap: { ready: [] } };
  const lines = (await why(w)).join("\n");
  expect(lines).toContain("A new session of a program opens on desk (least_time)");
  expect(lines).toContain("here 2000 ms (CPU 100 % of 8 cores, 8.00 GB free)");
  expect(lines).toContain("lap: no session has opened in you@example.com since its rechrome was started");
  expect(w.others.runs()).toEqual([]);
  expect(w.bound()).toEqual([]);
  expect((await why(w, { on: { computer: "here", from: "setting" } })).join()).toContain("on this computer: RECH_ON=here.");
  expect((await why(w, { on: { computer: "lap", from: "setting" } })).join()).toContain("RECH_ON=lap decides: a new session opens on lap.");
  expect((await why(w, { on: { computer: "here", from: "address" } })).join()).toContain("RECHROME_URL is exported and leads here");
  expect((await why(w, undefined, ["open", "http://localhost:3000"])).join()).toContain("the address leads to this computer or its network");
  await opens(w);
  expect((await why(w))[0]).toBe("This project's session is on desk, and stays there until `rech close`. For a new one:");
});

test("`rech computer why` promises nothing that `open` then refuses", async () => {
  const w = world([computer("desk")], ON), set = (name: string) => ({ on: { computer: name, from: "setting" } });
  for (const [name, args, says] of [["nope", ["open", site], 'There is no computer "nope" here'], ["desk", ["open", "http://localhost:3000"], "http://localhost:3000 would be desk's own (RECH_ON=desk)"], ["desk", ["open", site, "--config=x.json"], "Nothing ran"]] as const) {
    const said = (await why(w, set(name), [...args])).join("\n");
    expect(said).toContain(says);
    expect(said).not.toContain("decides");
    expect((await w.run([...args], { on: `RECH_ON=${name}` })).stderr).toContain(said.split("\n")[0]!);
  }
  w.account = "other@example.com";
  expect((await why(w, set("desk"))).join()).toContain("other@example.com isn't accepted for desk");
  expect(w.bound()).toEqual([]);
});

test("`rech computer why` when the file can't be used, and where chance decides", async () => {
  const broken = world([computer("desk")], { ...ON, lb_policy: "fastest" });
  expect((await why(broken)).join()).toContain('computers.json can\'t be used, so every new session opens on this computer: there is no policy "fastest"');
  const random = world(undefined, { ...ON, lb_policy: "random" });
  expect((await why(random))[0]).toStartWith("A new session of a program opens on one of: desk, lap, this computer (random)");
  const same = world([computer("desk"), computer("lap"), computer("slow")], ON);
  same.others.figures.slow = { ms: 200 };
  expect((await why(same))[0]).toStartWith("A new session of a program opens on one of: desk, lap (least_time)");
  same.others.figures = { desk: { ms: 350 }, lap: { ready: [] }, slow: { ready: [] } };
  await same.clock.pass(60_000);
  for (let i = 0; i < 3; i++) { await why(same); await same.clock.pass(1_000); } // the best of the last three counts
  const said = await why(same);
  expect(said[0]).toStartWith("A new session of a program opens on desk (least_time)");
  expect(said.join("\n")).toContain("350 ms away, and a new session waits only 300 ms for its figures");
});

test("the settings window's view comes from memory: it asks nobody, and holds no key and no address", async () => {
  const w = world([computer("desk", { routes: [{ http: "http://100.64.0.7:4001/", from: "100.64.0.8" }, { webrtc: "https://signal.example/" }] }), computer("lap", { drain: true, speed: 2 })]);
  expect(w.computers.view).toMatchObject({ enabled: false, policy: "least_time", here: { speed: 1 }, computers: [{ name: "desk", state: "unknown", routes: ["http", "webrtc"], speed: 1, drain: false }, { name: "lap", speed: 2, drain: true }] });
  expect(w.others.got).toEqual([]);
  await w.computers.list("id-desk");
  expect(new Set(w.others.got.map(m => m.to))).toEqual(new Set(["desk"])); // only that one
  await opens(w, { on: "desk" });
  const n = w.others.got.length, view = w.computers.view, text = JSON.stringify(view);
  expect(w.others.got).toHaveLength(n);
  expect(view.computers[0]).toMatchObject({ state: "up", version: "1.70.0", offers: [you], sessions: 1, owed: 0 });
  expect(view.sessions).toMatchObject([{ computer: "desk", profile: you, name: "default" }]);
  for (const secret of [...(await readComputers(join(w.dir, "computers.json")))!.computers.map(c => c.key), "100.64.0.7", "signal.example", site]) expect(text).not.toContain(secret);
});

test("the view keeps what was known when the file changes, and says why one isn't chosen", async () => {
  const w = world(undefined, ON);
  w.others.figures = { desk: { cpu: 0.5 }, lap: { ready: [] } };
  await w.computers.check();
  const of = (name: string) => w.computers.view.computers.find(c => c.name === name)!;
  expect(of("desk")).toMatchObject({ state: "up", cpu: 0.5, accounts: [{ email: you }] });
  expect(of("desk").accounts[0]).not.toHaveProperty("why");
  expect(of("lap").accounts[0]!.why).toContain("no session has opened");
  await updateComputers(f => { f.computers[0]!.speed = 3; }, join(w.dir, "computers.json"));
  w.computers.reload();
  expect(of("desk")).toMatchObject({ state: "up", speed: 3 });
  w.write("{ broken");
  w.computers.reload();
  expect(w.computers.view).toMatchObject({ enabled: true, computers: [{ name: "desk" }, { name: "lap" }] });
  expect(w.computers.view.problem).toContain("what it said before counts");
});

test("a session on another computer is closed from the settings window, and only that one", async () => {
  const w = world();
  await opens(w, { on: "desk" });
  const [session] = w.computers.view.sessions;
  expect(await w.computers.closeSession("nope", "id-desk")).toBeUndefined();
  expect((await w.computers.closeSession(session!.id, "id-desk"))?.status).toBe(0);
  expect(w.computers.view.sessions).toEqual([]);
});

test("a session that is on this computer and on another one is closed only where it was asked for", async () => {
  const w = world();
  await opens(w, { on: "desk" });
  const [session] = w.computers.view.sessions;
  expect(session!.computerId).toBe("id-desk");
  expect(await w.computers.closeSession(session!.id, "id-lap")).toBeUndefined();
  expect(w.computers.view.sessions).toHaveLength(1);
});

test("the view says so when a computer that was up gives no answer, until it answers again", async () => {
  for (const file of [undefined, ON]) {
    const w = world(undefined, file), desk = () => w.computers.view.computers[0]!;
    await w.computers.list("id-desk");
    expect(desk()).toMatchObject({ state: "up" });
    const seen = desk().lastSeen;
    await w.clock.pass(60_000);
    w.others.instead = lost; // sent, and then nothing
    await w.computers.list("id-desk");
    expect(desk()).toMatchObject({ state: "down", lastSeen: seen, asked: w.clock.now() });
    expect(desk()).not.toHaveProperty("ms");
    w.others.instead = undefined;
    await w.computers.list("id-desk");
    expect(desk()).toMatchObject({ state: "up", lastSeen: w.clock.now() });
  }
  const never = world();
  never.others.instead = lost;
  await never.computers.list("id-desk");
  expect(never.computers.view.computers[0]).toMatchObject({ state: "down" });
});

test("a key in the wrong field of computers.json is not shown: not in the view, the log or an error", async () => {
  const good = computer("desk"), key = good.key;
  const wrong: [object, object][] = [[{ ...good, name: key, key: "desk" }, {}], [{ ...good, speed: key }, {}], [good, { lb_policy: key }], [good, { health_interval: key }], [{ ...good, id: key }, {}], [{ ...good, accounts: [{ email: key, remote: you }] }, {}]];
  for (const [c, more] of wrong) {
    const w = world([c as any], more), said = [JSON.stringify(w.computers.view), w.logs.join(), (await why(w)).join(), await readComputers(join(w.dir, "computers.json")).then(() => "", e => String(e))];
    expect(w.computers.view.problem).toContain("can't be used");
    for (const text of said) expect(text).not.toContain(key.slice(-28));
  }
  const unknown = world([good], { [key]: 1 });
  expect(unknown.logs.join()).toContain("doesn't know");
  expect(unknown.logs.join()).not.toContain(key.slice(-28));
});
