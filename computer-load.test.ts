import { afterEach, expect, test } from "bun:test";
import { availableParallelism, cpus, totalmem } from "os";
import {
  cgroupCpu, cgroupFolders, cgroupMemory, choose, cost, cpuBetween, cpuTimes, CURRENT_MS, hasToAsk, hearLoad, HERE, isCurrent, linuxCpuTimes, linuxMemory, LoadMeter,
  macMemory, POLICIES, readMemory, slow, smoothed, START_MS, tellLoad, withinLimit, type CpuLimit, type CpuTimes, type Load, type OtherComputer, type Situation,
} from "./computer-load.ts";

const NOW = 1_800_000_000_000, GB = 2 ** 30;
const cleanups: (() => unknown)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

const load = (cores: number, cpu = 0, more: Partial<Load> = {}): Load => ({ cores, cpu, memory: 32, pressure: false, at: NOW, ...more });
const other = (id: string, roundTripMs: number, l: Load | undefined, more: Partial<OtherComputer> = {}): OtherComputer => ({ id, roundTripMs, load: l, ...more });
const none = { random: () => { throw new Error("no random number needed"); }, turn: 0 };
const IDLE = load(8), FULL = load(8, 1);

// ---- The table of the design ----

type Row = { name: string; here: Load; others: OtherComputer[]; last?: string; costs: number[]; chosen: string };
const TABLE: Row[] = [
  { name: "both idle", here: IDLE, others: [other("desk", 3, IDLE)], costs: [100, 103], chosen: HERE },
  { name: "18 cores at 80 %, a far one idle", here: load(18, 0.8), others: [other("far", 60, IDLE)], costs: [100, 160], chosen: HERE },
  { name: "the same at 95 %", here: load(18, 0.95), others: [other("far", 60, IDLE)], costs: [222, 160], chosen: HERE },
  { name: "the same at 97 %", here: load(18, 0.97), others: [other("far", 60, IDLE)], costs: [370, 160], chosen: "far" },
  { name: "full; a busy near one, a free far one", here: FULL, others: [other("near", 4, load(16, 0.85)), other("far", 120, IDLE)], costs: [2000, 104, 220], chosen: "near" },
  { name: "8 GB, 1.2 GB available", here: load(8, 0, { memory: 1.2 }), others: [other("desk", 5, IDLE)], costs: [100, 105], chosen: HERE },
  { name: "0.5 GB available", here: load(8, 0, { memory: 0.5 }), others: [other("desk", 5, IDLE)], costs: [200, 105], chosen: "desk" },
  { name: "3 GB available, but memory pressure", here: load(8, 0, { memory: 3, pressure: true }), others: [other("desk", 5, IDLE)], costs: [200, 105], chosen: "desk" },
  { name: "4 cores at 60 %", here: load(4, 0.6), others: [other("desk", 5, IDLE)], costs: [125, 105], chosen: HERE },
  { name: "4 cores at 85 %", here: load(4, 0.85), others: [other("desk", 5, IDLE)], costs: [333, 105], chosen: "desk" },
  { name: "4 cores at 85 %, the other one 250 ms away", here: load(4, 0.85), others: [other("far", 250, IDLE)], costs: [333, 350], chosen: HERE },
  { name: "both full", here: FULL, others: [other("desk", 60, FULL)], costs: [2000, 2060], chosen: HERE },
  { name: "last on desk, both idle", here: IDLE, others: [other("desk", 5, IDLE)], last: "desk", costs: [100, 105], chosen: "desk" },
  { name: "last on desk, which is busy now", here: IDLE, others: [other("desk", 5, load(4, 0.85))], last: "desk", costs: [100, 338], chosen: HERE },
  { name: "last on the far one, both idle", here: IDLE, others: [other("far", 60, IDLE)], last: "far", costs: [100, 160], chosen: HERE },
  { name: "desk with speed 2", here: IDLE, others: [other("desk", 3, IDLE, { speed: 2 })], costs: [100, 53], chosen: "desk" },
];
for (const { name, here, others, last, costs, chosen } of TABLE) test(`the table: ${name}`, () => {
  const situation: Situation = { policy: "least_time", here: { load: here }, others, last, now: NOW };
  expect([{ load: here }, ...others].map(c => Math.round(cost(c, NOW)))).toEqual(costs);
  expect(choose(situation, { random: () => 0, turn: 0 })).toBe(chosen);
  // Whoever is not here was asked.
  if (chosen !== HERE) expect(hasToAsk(situation)).toBe(true);
});

/** Sessions of new projects, one after the other within the same 30 s. */
function startMany(count: number, random: () => number) {
  const starts: Record<string, number[]> = { here: [], desk: [], far: [] };
  for (let i = 0; i < count; i++) starts[choose({
    policy: "least_time", now: NOW + i,
    here: { load: load(8, 0.3), starts: starts.here },
    others: [other("desk", 4, load(16, 0.1), { starts: starts.desk }), other("far", 60, load(4), { starts: starts.far })],
  }, { random, turn: i })].push(NOW + i);
  return Object.values(starts).map(s => s.length);
}

test("20 sessions at once are spread: 5, 14 and 1", () => {
  expect(startMany(20, () => 0)).toEqual([5, 14, 1]);
  // Near the end desk costs 147 and far 160. That is within 10 %, so chance may give far one more.
  expect(startMany(20, () => 0.999)).toEqual([5, 13, 2]);
});

// ---- The cost ----

test("the worse of CPU and memory counts, and pressure doubles it", () => {
  expect(slow({ load: load(4, 0.75, { memory: 0.8 }) }, NOW)).toBe(2);
  expect(slow({ load: load(4, 0.75, { memory: 0.25 }) }, NOW)).toBe(4);
  expect(slow({ load: load(4, 0.75, { memory: 0.25, pressure: true }) }, NOW)).toBe(8);
  // The least that is counted: 0.1 cores and 0.2 GB.
  expect(slow({ load: load(4, 1) }, NOW)).toBe(20);
  expect(slow({ load: load(4, 0, { memory: 0 }) }, NOW)).toBe(5);
});

test("a session counts as one core and 0.5 GB for 30 s after its start", () => {
  const at = (age: number) => slow({ load: load(4, 0.5), starts: [NOW - age] }, NOW);
  expect(at(0)).toBe(2);
  expect(at(START_MS - 1)).toBe(2);
  expect(at(START_MS)).toBe(1);
  expect(at(-3_600_000)).toBe(1); // the clock was set back
  expect(slow({ load: load(64, 0, { memory: 1.5 }), starts: [NOW, NOW] }, NOW)).toBe(2);
});

test("the speed doesn't shorten the way there", () => {
  expect(cost({ roundTripMs: 60, load: IDLE, speed: 2 }, NOW)).toBe(110);
  expect(cost({ load: FULL, speed: 0.5 }, NOW)).toBe(4000);
});

test("old figures are none", () => {
  expect([CURRENT_MS, START_MS]).toEqual([15_000, 30_000]);
  expect(isCurrent(load(8, 0, { at: NOW - CURRENT_MS }), NOW)).toBe(true);
  expect(isCurrent(load(8, 0, { at: NOW - CURRENT_MS - 1 }), NOW)).toBe(false);
  expect(isCurrent(load(8, 0, { at: NOW + 3_600_000 }), NOW)).toBe(false); // the clock was set back
  expect(isCurrent(undefined, NOW)).toBe(false);

  const old = { at: NOW - CURRENT_MS - 1 };
  // Another computer isn't a candidate then, and this one counts as free.
  expect(choose({ policy: "least_time", here: { load: FULL }, others: [other("desk", 5, load(8, 0, old)), other("lab", 5, undefined)], now: NOW }, none)).toBe(HERE);
  expect(cost({ load: load(8, 1, old), starts: [NOW] }, NOW)).toBe(100);
  expect(choose({ policy: "least_time", here: { load: load(8, 1, old) }, others: [other("desk", 5, IDLE)], now: NOW }, none)).toBe(HERE);
});

// ---- The choice ----

test("without another computer, everything is here", () => {
  for (const policy of POLICIES) {
    expect(choose({ policy, here: { load: FULL }, others: [], last: "desk", now: NOW }, { random: () => 0.999, turn: 7 })).toBe(HERE);
    expect(hasToAsk({ policy, here: { load: FULL }, others: [], last: "desk", now: NOW })).toBe(false);
  }
});

test("the last computer is kept unless the best one costs less than 0.7 of it", () => {
  // Here: 2 free cores with speed 1 is 100.
  const at = (roundTripMs: number) => choose({ policy: "least_time", here: { load: load(8, 0.5), speed: 0.5 }, others: [other("desk", roundTripMs, IDLE)], now: NOW }, { random: () => 0, turn: 0 });
  expect(at(41)).toBe(HERE); // 141 of 200
  expect(at(39)).toBe("desk"); // 139 of 200
});

test("a last computer that is no candidate gives its place to this one", () => {
  const situation = (desk: Partial<OtherComputer>): Situation => ({ policy: "least_time", here: { load: IDLE }, last: "desk", now: NOW,
    others: [other("desk", 5, IDLE, desk), other("lab", 3, IDLE, { speed: 1.4 })] });
  expect(choose(situation({}), none)).toBe("desk"); // 105 and 74.4
  expect(choose(situation({ drain: true }), none)).toBe(HERE); // 100 and 74.4
  expect(choose(situation({ load: undefined }), none)).toBe(HERE);
  expect(choose({ ...situation({}), last: "gone" }, none)).toBe(HERE);
});

test("among those within 10 % of the best, chance decides", () => {
  const others = [other("a", 9, IDLE), other("b", 0, IDLE), other("c", 11, IDLE), other("d", 5, IDLE)];
  const at = (n: number, last?: string) => choose({ policy: "least_time", here: { load: FULL }, others, last, now: NOW }, { random: () => n, turn: 0 });
  expect([0, 0.34, 0.67, 0.999].map(n => at(n))).toEqual(["a", "b", "d", "d"]);
  // The one that is kept isn't left to chance.
  expect([0, 0.999].map(n => at(n, "c"))).toEqual(["c", "c"]);
});

test("a drained computer gets nothing, whatever the policy", () => {
  const others = [other("desk", 1, IDLE, { drain: true, speed: 10, sessions: 0 }), other("lab", 1, IDLE, { sessions: 3 })];
  for (const policy of POLICIES) for (let turn = 0; turn < 4; turn++)
    expect(choose({ policy, here: { load: FULL, sessions: 1 }, others, last: "desk", now: NOW }, { random: () => turn / 4, turn })).not.toBe("desk");
});

test("the policies of Caddy don't look at figures", () => {
  const others = [other("desk", 5, undefined, { sessions: 2 }), other("lab", 5, FULL, { sessions: 1 })];
  const at = (policy: Situation["policy"], n = 0, turn = 0, sessions = 4) => choose({ policy, here: { load: IDLE, sessions }, others, now: NOW }, { random: () => n, turn });
  expect(at("first")).toBe("desk");
  expect([0, 0.5, 0.999].map(n => at("random", n))).toEqual(["desk", "lab", HERE]);
  expect([0, 1, 2, 3].map(turn => at("round_robin", 0, turn))).toEqual(["desk", "lab", HERE, "desk"]);
  expect(at("least_conn")).toBe("lab");
  expect([0, 0.999].map(n => at("least_conn", n, 0, 1))).toEqual(["lab", HERE]);
  for (const policy of POLICIES.filter(p => p !== "least_time")) expect(hasToAsk({ policy, here: { load: FULL }, others, now: NOW })).toBe(false);
});

test("nobody is asked when no answer could change the choice", () => {
  const at = (here: Load | undefined, speed = 1, more: Partial<Situation> = {}, desk: Partial<OtherComputer> = {}) =>
    hasToAsk({ policy: "least_time", here: { load: here }, others: [other("desk", 0, undefined, { speed, ...desk })], now: NOW, ...more });
  expect(at(load(2, 0, { memory: 1 }))).toBe(false);
  expect(at(undefined)).toBe(false);
  expect(at(IDLE, 1.4)).toBe(false);
  expect(at(IDLE, 1.5)).toBe(true);
  expect(at(IDLE, 1.5, {}, { drain: true })).toBe(false);
  expect(at(load(8, 0.85))).toBe(true);
  expect(at(IDLE, 1, { last: "desk" })).toBe(true);
  expect(at(IDLE, 1, { last: "desk" }, { drain: true })).toBe(false);
  expect(at(IDLE, 1, { last: "gone" })).toBe(false);
});

test("when nobody is asked, the choice is this computer with any figures", () => {
  let seed = 1, asked = 0;
  const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  const some = () => load(1 + Math.floor(random() * 16), random(), { memory: random() * 4, pressure: random() < 0.2 });
  for (let i = 0; i < 5_000; i++) {
    const situation: Situation = {
      policy: "least_time", now: NOW, here: { load: some(), speed: 0.5 + random() }, last: ["a", HERE, undefined, "gone"][Math.floor(random() * 4)],
      others: ["a", "b"].map(id => other(id, random() * 50, some(), { speed: 0.5 + random() * 2, drain: random() < 0.2 })),
    };
    if (hasToAsk(situation)) asked++;
    else expect(choose(situation, { random, turn: i })).toBe(HERE);
  }
  expect(asked).toBeGreaterThan(500);
  expect(asked).toBeLessThan(4_500);
});

// ---- Measuring ----

const core = (user: number, sys: number, idle: number, nice = 0, irq = 0) => ({ times: { user, nice, sys, idle, irq } });

test("the CPU is the busy share of all cores between two readings", () => {
  const before = cpuTimes([core(100, 50, 850), core(0, 0, 1000)]), after = cpuTimes([core(160, 70, 850, 10, 10), core(0, 0, 1100)]);
  expect(before).toEqual({ cores: 2, busy: 150, total: 2000 });
  expect(cpuBetween(before, after)).toBe(0.5);
  expect(cpuBetween(before, before)).toBeUndefined();
  expect(cpuBetween(after, before)).toBeUndefined();
  expect(cpuBetween(before, { ...after, cores: 1 })).toBeUndefined();
});

test("the CPU is smoothed over about 10 s", () => {
  expect(smoothed(undefined, 0.4, 3000)).toBe(0.4);
  let cpu = 0;
  for (let i = 0; i < 3; i++) cpu = smoothed(cpu, 1, 3000);
  expect(cpu).toBeCloseTo(1 - Math.exp(-0.9), 10);
  expect(smoothed(0, 1, 9000)).toBeCloseTo(cpu, 10); // One late reading counts as much as three in time.
  expect(smoothed(0, 1, 3_600_000)).toBeCloseTo(1, 10); // After sleep, the old figure is forgotten.
});

// From a Mac with 36 GB: os.freemem() said 0.07 GB there.
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     6829.
Pages active:                                 442388.
Pages inactive:                               442454.
Pages speculative:                               362.
Pages throttled:                                   0.
Pages wired down:                             386449.
Pages purgeable:                                 100.
"Translation faults":                   199176089685.
Pages copy-on-write:                      5744872796.
Pages zero filled:                       37189577559.
Pages reactivated:                       68404733240.
Pages purged:                             3065187390.
File-backed pages:                            270678.
Anonymous pages:                              614526.
Pages stored in compressor:                  2091532.
Pages occupied by compressor:                1024853.
`;
test("macOS: free pages and copies of files, and the pressure level", () => {
  const memory = (6829 + 270678 + 100) * 16384 / GB;
  expect(macMemory(VM_STAT, "1\n")).toEqual({ memory, pressure: false });
  expect(macMemory(VM_STAT, "2\n")).toEqual({ memory, pressure: false }); // a Mac in normal use is there all day
  expect(macMemory(VM_STAT, "4\n")).toEqual({ memory, pressure: true });
  expect(macMemory(VM_STAT, "")).toEqual({ memory, pressure: false });
  expect(macMemory("vm_stat: something else", "1")).toBeUndefined();
  expect(macMemory(VM_STAT.replace(/^File.*\n/m, ""), "1")).toBeUndefined();
});

// From a container with 512 MB (Linux 7.2, cgroup 2).
const MEMINFO = "MemTotal:       16422380 kB\nMemFree:        15016444 kB\nMemAvailable:   15580700 kB\nBuffers:             120 kB\nCached:           191084 kB\n";
const STAT_2 = "anon 258048\nfile 1126400\nkernel 0\nshmem 0\nfile_mapped 593920\ninactive_anon 0\nactive_anon 225280\ninactive_file 1126400\nactive_file 0\nunevictable 0\nslab_reclaimable 0\nworkingset_activate_file 0\n";

test("Linux: what is available, not what is free", () => {
  expect(linuxMemory(MEMINFO)).toBeCloseTo(14.859, 3);
  expect(linuxMemory("MemTotal: 16422380 kB\nMemFree: 15016444 kB\n")).toBeUndefined();
});

test("Linux: the groups of a process, and those above it", () => {
  expect(cgroupFolders("0::/\n")).toEqual({ version: 2, folders: ["/sys/fs/cgroup"] });
  expect(cgroupFolders("0::/user.slice/user-1000.slice/session-3.scope\n")).toEqual({ version: 2, folders: [
    "/sys/fs/cgroup/user.slice/user-1000.slice/session-3.scope", "/sys/fs/cgroup/user.slice/user-1000.slice", "/sys/fs/cgroup/user.slice", "/sys/fs/cgroup"] });
  // A systemd that uses both has the memory in version 1.
  expect(cgroupFolders("12:cpu,cpuacct:/docker/0f3a\n9:memory:/docker/0f3a\n1:name=systemd:/docker/0f3a\n0::/system.slice\n")).toEqual({ version: 1, folders: [
    "/sys/fs/cgroup/memory/docker/0f3a", "/sys/fs/cgroup/memory/docker", "/sys/fs/cgroup/memory"] });
  // A name may have a colon, and a path may start above what the container sees.
  expect(cgroupFolders("0::/../app:1.scope\n")?.folders).toEqual(["/sys/fs/cgroup/app:1.scope", "/sys/fs/cgroup"]);
  expect(cgroupFolders("")).toBeUndefined();
});

test("Linux: what a group still allows", () => {
  expect(cgroupMemory(["536870912\n", "max\n"], "2215936\n", STAT_2)! * GB).toBe(536870912 - 2215936 + 1126400);
  expect(cgroupMemory(["536870912\n", "268435456\n"], "2215936\n", STAT_2)! * GB).toBe(268435456 - 2215936 + 1126400);
  expect(cgroupMemory(["max\n", "max\n"], "2215936\n", STAT_2)).toBeUndefined();
  expect(cgroupMemory([undefined, undefined], undefined, undefined)).toBeUndefined(); // the topmost group has no such files
  expect(cgroupMemory(["1000\n"], "5000\n", undefined)).toBe(0);
  // Version 1: the lines with "total_" include the groups below.
  const stat1 = "cache 4096\nrss 8192\ninactive_file 4096\nactive_file 0\nhierarchical_memory_limit 1073741824\ntotal_cache 104857600\ntotal_inactive_file 73400320\ntotal_active_file 31457280\n";
  expect(cgroupMemory(["1073741824\n"], "314572800\n", stat1)! * GB).toBe(1073741824 - 314572800 + 104857600);
  expect(cgroupMemory(["9223372036854771712\n"], "314572800\n", stat1)).toBeGreaterThan(1e6); // no limit
});

test("Linux: how many cores a group may use", () => {
  expect(cgroupCpu(2, ["200000 100000\n", "usage_usec 5000000\nuser_usec 1\n"])).toEqual({ cores: 2, usedMs: 5000 });
  expect(cgroupCpu(2, ["50000 100000\n", "usage_usec 0\n"])).toEqual({ cores: 0.5, usedMs: 0 });
  expect(cgroupCpu(2, ["max 100000\n", "usage_usec 5\n"])).toBeUndefined();
  expect(cgroupCpu(2, [undefined, "usage_usec 5\n"])).toBeUndefined(); // the topmost group
  expect(cgroupCpu(1, ["150000\n", "100000\n", "3000000000\n"])).toEqual({ cores: 1.5, usedMs: 3000 });
  expect(cgroupCpu(1, ["-1\n", "100000\n", "3000000000\n"])).toBeUndefined();
  expect(cgroupFolders("4:cpu,cpuacct:/docker/0f3a\n0::/x\n", "cpu")).toEqual({ version: 1, folders: ["/sys/fs/cgroup/cpu/docker/0f3a", "/sys/fs/cgroup/cpu/docker", "/sys/fs/cgroup/cpu"] });
});

test("in a container, its own cores count, and how busy those are", () => {
  // Half of 16 cores is free, and of its 2 it uses 1.5.
  expect(withinLimit({ cores: 16, cpu: 0.5 }, [{ cores: 16 }, { cores: 2, used: 1.5 }])).toEqual({ cores: 2, cpu: 0.75 });
  // It uses none, but the others leave only half a core.
  expect(withinLimit({ cores: 16, cpu: 1 - 0.5 / 16 }, [{ cores: 2, used: 0 }]).cpu).toBeCloseTo(0.75, 10);
  // The group above it allows less, and is full.
  expect(withinLimit({ cores: 16, cpu: 0 }, [{ cores: 4, used: 0 }, { cores: 1, used: 1.2 }])).toEqual({ cores: 1, cpu: 1 });
  // Only some cores are allowed: what is busy on them isn't known.
  expect(withinLimit({ cores: 16, cpu: 0.5 }, [{ cores: 4 }])).toEqual({ cores: 4, cpu: 0 });
  expect(withinLimit({ cores: 8, cpu: 0.3 }, [{ cores: 8 }, { cores: 32, used: 2 }])).toEqual({ cores: 8, cpu: 0.3 });
});

test("the meter counts what the container used between two readings", async () => {
  let at = NOW, ms = 0;
  const { meter } = startMeter({ now: () => at += 1000, limits: async () => new Map([["/sys/fs/cgroup", { cores: 2, usedMs: ms += 1500 }]]), allowed: () => 4 });
  meter.start();
  await until(() => meter.load);
  expect(meter.load).toMatchObject({ cores: 2, cpu: 0.75 });
});

function startMeter(o: { cpus?: () => CpuTimes; memory?: () => Promise<{ memory: number; pressure: boolean }>; now?: () => number; limits?: () => Promise<Map<string, CpuLimit>>; allowed?: () => number } = {}) {
  let ms = 0;
  const lines: string[] = [], clock = { now: NOW };
  const meter = new LoadMeter({ log: line => lines.push(line), everyMs: 5, now: () => clock.now, memory: async () => ({ memory: 4, pressure: false }), limits: async () => new Map(), allowed: () => 4,
    cpus: () => { ms += 1000; return { cores: 4, busy: ms / 4, total: ms }; }, ...o });
  cleanups.push(() => meter.stop());
  return { meter, lines, clock };
}
async function until(check: () => unknown) {
  for (const end = Date.now() + 5000; !check();) { if (Date.now() > end) throw new Error("waited for 5 s"); await Bun.sleep(2); }
}

test("nothing is measured before start() and after stop()", async () => {
  let readings = 0;
  const { meter } = startMeter({ cpus: () => ({ cores: 4, busy: ++readings, total: readings * 4 }) });
  await Bun.sleep(30);
  expect([readings, meter.load]).toEqual([0, undefined]);
  meter.start();
  meter.start();
  await until(() => meter.load);
  expect(meter.load).toEqual({ cores: 4, cpu: 0.25, memory: 4, pressure: false, at: NOW });
  meter.stop();
  const then = readings;
  await Bun.sleep(30);
  expect([readings, meter.load]).toEqual([then, undefined]);
  meter.start();
  await until(() => meter.load);
});

test("a slow tool isn't started twice, and what it says after stop() is dropped", async () => {
  let asked = 0, answer = (_: { memory: number; pressure: boolean }) => {};
  const { meter } = startMeter({ memory: () => { asked++; return new Promise(done => { answer = done; }); } });
  meter.start();
  await until(() => asked);
  await Bun.sleep(30);
  expect(asked).toBe(1);
  meter.stop();
  answer({ memory: 4, pressure: false });
  await Bun.sleep(10);
  expect(meter.load).toBeUndefined();
});

test("a missing tool is said once, and the last figures only get older", async () => {
  let isMissing = true, failed = 0;
  const { meter, lines, clock } = startMeter({ memory: async () => { if (isMissing) { failed++; throw new Error("no vm_stat"); } return { memory: 4, pressure: false }; } });
  meter.start();
  await until(() => failed > 3);
  expect(meter.load).toBeUndefined();
  expect(lines).toEqual(["can't measure how busy this computer is: no vm_stat"]);
  isMissing = false;
  await until(() => meter.load);
  isMissing = true;
  const then = failed;
  await until(() => failed > then + 1);
  clock.now += CURRENT_MS + 1;
  expect(isCurrent(meter.load, clock.now)).toBe(false);
  expect(lines.length).toBe(2);
});

test("Linux: waiting for a disk is free time, and what the host kept back isn't", () => {
  // user nice system idle iowait irq softirq steal guest guest_nice
  const stat = (all: string) => `cpu  ${all}\ncpu0 1 0 0 0 0 0 0 0 0 0\ncpu1 1 0 0 0 0 0 0 0 0 0\nintr 5 cpu7\n`;
  const share = (all: string) => cpuBetween(linuxCpuTimes(stat("100 0 0 0 0 0 0 0 50 0"))!, linuxCpuTimes(stat(all))!);
  expect(share("130 0 20 50 900 0 0 0 80 0")).toBeCloseTo(0.05);
  expect(share("200 0 0 100 0 0 0 800 50 0")).toBeCloseTo(0.9);
  expect(linuxCpuTimes(stat("1 2 3 4 5 6 7 8 9 9"))).toEqual({ cores: 2, busy: 27, total: 36 });
  expect(linuxCpuTimes("")).toBeUndefined();
});

test("a running meter doesn't keep the process alive", async () => {
  const child = Bun.spawn([process.execPath, "-e", `const { LoadMeter } = await import(${JSON.stringify(`${import.meta.dir}/computer-load.ts`)}); new LoadMeter({ everyMs: 60000 }).start();`], { stderr: "pipe" });
  cleanups.push(() => child.kill());
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toBe("");
});

test("the figures of the computer that runs this test", async () => {
  const { memory } = await readMemory();
  expect(memory).toBeGreaterThan(0);
  expect(memory).toBeLessThan(totalmem() / GB);
  const meter = new LoadMeter({ everyMs: 300 });
  cleanups.push(() => meter.stop());
  meter.start();
  await until(() => meter.load);
  expect(meter.load!.cores).toBeGreaterThan(0);
  expect(meter.load!.cores).toBeLessThanOrEqual(Math.min(cpus().length, availableParallelism()));
  expect(meter.load!.cpu).toBeGreaterThanOrEqual(0);
  expect(meter.load!.cpu).toBeLessThanOrEqual(1);
});

/** What the system's own tools say: the busy share of all cores during about 5 s, and the memory in GB that is certainly free or, if a tool says it, available. */
async function toolsFigures(): Promise<{ cpu: number; free: number; available?: number }> {
  const run = async (...command: string[]) => {
    const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } });
    cleanups.push(() => child.kill());
    return await new Response(child.stdout).text();
  };
  if (process.platform === "win32") {
    const said = await run("powershell", "-NoProfile", "-Command", `$c = 1..5 | % { Start-Sleep -Milliseconds 700; (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime }
      @{ cpu = ($c | Measure-Object -Average).Average; free = (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory } | ConvertTo-Json`);
    const { cpu, free } = JSON.parse(said);
    return { cpu: cpu / 100, free: free * 1024 / GB, available: free * 1024 / GB };
  }
  if (process.platform === "darwin") {
    const [top, pages] = await Promise.all([run("/usr/bin/top", "-l", "2", "-n", "0", "-s", "5"), run("/usr/bin/vm_stat")]);
    const size = Number(/page size of (\d+)/.exec(pages)![1]), free = Number(/Pages free: +(\d+)/.exec(pages)![1]);
    return { cpu: 1 - Number([...top.matchAll(/([\d.]+)% idle/g)].at(-1)![1]) / 100, free: free * size / GB };
  }
  const times = async () => (await run("head", "-1", "/proc/stat")).trim().split(/ +/).slice(1, 9).map(Number), before = await times();
  await Bun.sleep(5_000);
  const passed = (await times()).map((n, i) => n - before[i]!), [, free, , , , available] = (await run("free", "-b")).split("\n")[1]!.trim().split(/ +/).slice(1).map(Number);
  return { cpu: 1 - (passed[3]! + passed[4]!) / passed.reduce((a, b) => a + b), free: free! / GB, available: available! / GB };
}

test("the figures agree with the system's own tools", async () => {
  const meter = new LoadMeter({ everyMs: 1_000, limits: async () => new Map(), allowed: () => 1e6 }); // the whole computer: that is what the tools show
  cleanups.push(() => meter.stop());
  meter.start();
  const { cpu, free, available } = await toolsFigures(), load = meter.load!;
  expect(load.cores).toBe(cpus().length);
  // Both change all the time, and the two don't look at the same moment.
  expect(Math.abs(load.cpu - cpu)).toBeLessThan(0.3);
  const slack = 0.1 * totalmem() / GB;
  expect(load.memory).toBeGreaterThan(free - slack);
  if (available !== undefined) expect(Math.abs(load.memory - available)).toBeLessThan(slack);
}, 60_000);

test("another computer hears rounded figures and their age", () => {
  const told = tellLoad({ cores: 8, cpu: 0.834937, memory: 3.14159, pressure: false, at: NOW - 2000 }, NOW);
  expect(JSON.parse(JSON.stringify(told))).toEqual({ cores: 8, cpu: 0.8349, memory: 3.14, pressure: false, ageMs: 2000 });
  // The other clock may be an hour ahead.
  expect(hearLoad({ ...told, version: "1.70.0" }, NOW + 3_600_000)).toEqual({ cores: 8, cpu: 0.8349, memory: 3.14, pressure: false, at: NOW + 3_598_000 });
  for (const bad of [undefined, null, "busy", {}, { ...told, cpu: 3 }, { ...told, cores: "8" }, { ...told, memory: -1 }, { ...told, ageMs: null }, { ...told, pressure: 1 }])
    expect(hearLoad(bad, NOW)).toBeUndefined();
});

test("a nearly full computer costs about the same by what it told, however many cores it has", () => {
  for (const cores of [4, 18, 64]) for (let cpu = 0.9; cpu <= 1; cpu += 0.0007) {
    const exact = load(cores, cpu), told = hearLoad(tellLoad(exact, NOW), NOW);
    expect(Math.abs(cost({ load: told }, NOW) / cost({ load: exact }, NOW) - 1)).toBeLessThan(0.05);
  }
  // 64 cores at 98 % still have more than one free, and 4 cores at 85 % don't.
  const desk = hearLoad(tellLoad(load(64, 0.98), NOW), NOW);
  expect(choose({ policy: "least_time", here: { load: load(4, 0.85) }, others: [other("desk", 5, desk)], now: NOW }, { random: () => 0, turn: 0 })).toBe("desk");
});
