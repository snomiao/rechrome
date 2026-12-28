// The rules about where a session is (computers.ts), with a clock and another computer that the test holds in its hands.
// Two real daemons are in computers.integration.test.ts.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NoAnswer } from "./client-daemon.ts";
import { Computers, Ways, ago, checkComputerName, deviceKey, hasComputers, idThere, isTailnet, ownAddress, readComputers, sessionIdOf, shortText, updateComputers, wayProblem, type Answer, type Computer, type Message, type Reply, type SessionState, type Way } from "./computers.ts";
import { newToken } from "./secret.ts";

const dirs: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), "rech-places-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const you = "you@example.com";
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

function world(all: Computer[] = [computer("desk"), computer("lap")]) {
  const dir = folder(), clock = fakeClock(), others = fakeOthers(), here = new Map<string, SessionState>(), logs: string[] = [], secrets: string[] = [];
  const write = (file: unknown) => writeFileSync(join(dir, "computers.json"), typeof file === "string" ? file : JSON.stringify({ version: 1, computers: file }));
  write(all);
  const w = {
    dir, clock, others, here, logs, secrets, write, account: you,
    computers: undefined as unknown as Computers,
    /** As after a start of the daemon. */
    start() {
      w.computers = new Computers({
        dir, me: { version: "1.70.0" }, way: others.way, now: clock.now, sleep: clock.sleep, log: l => logs.push(l), here: async s => here.get(s) ?? "none",
        account: async () => w.account, mask: t => secrets.reduce((x, s) => x.replaceAll(s, "***"), t), isSecret: v => { secrets.push(v); },
      });
      w.computers.reload();
    },
    /** `on`: "desk" is --on desk, "RECH_ON=desk" the setting, "address" an exported RECHROME_URL. */
    route(args: string[], o: { on?: string; name?: string; profile?: string; more?: object } = {}) {
      const name = o.name ?? "", session = `0a1b2c3d${name && `-${name}`}`;
      const on = !o.on ? undefined : o.on === "address" ? { computer: "here", from: "address" } : o.on.startsWith("RECH_ON=") ? { computer: o.on.slice(8), from: "setting" } : { computer: o.on, from: "option" };
      return w.computers.route({
        session, name, args, label: "github.com/you/app#app@main", labelThere: "app", arrived: clock.now(), leaves: () => {},
        body: { identity: { key: "/home/you/app", label: "x", profile: o.profile }, env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: "extension-token" }, ...(on ? { on } : {}), ...o.more },
      });
    },
    async run(args: string[], o: Parameters<typeof w.route>[1] = {}): Promise<Answer> {
      const got = await w.route(args, o);
      if ("status" in got) return got;
      got.done(false);
      return { status: 0, stdout: "", stderr: got.note ? `[rech] ${got.note}\n` : "", files: [], isHere: true };
    },
    bound: () => existsSync(join(dir, "computer-sessions.json")) ? JSON.parse(readFileSync(join(dir, "computer-sessions.json"), "utf8")).bindings.map((b: any) => [b.session, b.computer]) : [],
    stored: () => JSON.parse(readFileSync(join(dir, "computer-sessions.json"), "utf8")),
    owed: () => w.stored().owed as any[],
  };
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
  expect(await w.computers.closeAll("desk")).toBe(0);
  expect(w.bound()).toEqual([["0a1b2c3d", "id-lap"]]);
  w.others.instead = lost;
  expect(await w.computers.closeAll("lap")).toBe(1);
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
