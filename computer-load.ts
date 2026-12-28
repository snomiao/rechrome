// How busy a computer is, and which of several gets a new session.
//
// 1. Measuring: `LoadMeter` keeps figures about this computer, and runs only between start() and stop(). A command waits for
//    nothing here: the figures are in memory.
// 2. Choosing: pure functions. The time, random numbers and whose turn it is are passed in.
//
// The cost of a computer is how long one command would take there, in ms. A command needs about 100 ms where a page has 2
// free cores, and twice as long with half of that. Memory only counts once less than 1 GB is available. The way there is
// added, not multiplied: otherwise 0.1 ms here against 5 ms would decide everything.
import { execFile } from "child_process";
import { readFileSync } from "fs";
import { readFile } from "node:fs/promises";
import { availableParallelism, cpus, freemem } from "os";
import { posix } from "path";

/** `cores`: how many programs here can use. `cpu`: how much of them is busy, from 0 to 1. `memory`: what programs can still get, in GB. `at`: when it was measured, by the clock of the reader. */
export type Load = { cores: number; cpu: number; memory: number; pressure: boolean; at: number };
/** What a computer tells another one. An age, not a time: their clocks can differ. */
export type ToldLoad = { cores: number; cpu: number; memory: number; pressure: boolean; ageMs: number };
export type Memory = Pick<Load, "memory" | "pressure">;
/** The counts of all cores since the start, as os.cpus() has them. */
export type CpuTimes = { cores: number; busy: number; total: number };

const GB = 2 ** 30;
const MEASURE_MS = 3_000, SMOOTH_MS = 10_000, TOOL_MS = 5_000;
/** Older figures aren't current, as after sleep. */
export const CURRENT_MS = 15_000;
/** So long a session that has just started doesn't show in the figures yet. */
export const START_MS = 30_000;

// ---- Measuring ----

export function cpuTimes(list: { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]): CpuTimes {
  let idle = 0, total = 0;
  for (const { times: t } of list) { idle += t.idle; total += t.user + t.nice + t.sys + t.irq + t.idle; }
  return { cores: list.length, busy: total - idle, total };
}

/** Linux, from /proc/stat. os.cpus() leaves out two of the columns there: the time in which it only waited for a disk, which is
 *  free, and what a virtual computer didn't get from its host, which isn't. */
export function linuxCpuTimes(stat: string): CpuTimes | undefined {
  const [user, nice, system, idle, iowait, irq, softirq, steal = 0] = stat.match(/^cpu +(.*)$/m)?.[1]!.trim().split(/ +/).map(Number) ?? [];
  const busy = user! + nice! + system! + irq! + softirq! + steal, total = busy + idle! + iowait!, cores = stat.match(/^cpu\d/gm)?.length;
  return cores && Number.isFinite(total) ? { cores, busy, total } : undefined;
}

function readCpu(): CpuTimes {
  if (process.platform === "linux") try { const times = linuxCpuTimes(readFileSync("/proc/stat", "utf8")); if (times) return times; } catch { /* as elsewhere */ }
  return cpuTimes(cpus());
}

/** The share that was busy between two readings. Undefined when they don't tell, as after a core was switched off. */
export function cpuBetween(before: CpuTimes, after: CpuTimes): number | undefined {
  const total = after.total - before.total, busy = after.busy - before.busy;
  return before.cores === after.cores && total > 0 && busy >= 0 && busy <= total ? busy / total : undefined;
}

/** The average of the last 10 s or so. It goes by the time that has passed, because a timer can come late. */
export const smoothed = (before: number | undefined, now: number, passedMs: number) =>
  before === undefined ? now : now + (before - now) * Math.exp(-Math.max(0, passedMs) / SMOOTH_MS);

/** macOS: free pages, and those that only hold a copy of a file. os.freemem() has only the first, which is close to none.
 *  `level`: 1 normal, 2 warning, 4 critical. */
export function macMemory(vmStat: string, level: string): Memory | undefined {
  const pages = (name: string) => Number(vmStat.match(new RegExp(`^${name}:\\s+(\\d+)\\.`, "m"))?.[1] ?? NaN);
  const size = Number(vmStat.match(/page size of (\d+) bytes/)?.[1] ?? NaN);
  // "File-backed" includes the speculative pages, which "free" leaves out.
  const memory = (pages("Pages free") + pages("File-backed pages") + pages("Pages purgeable")) * size / GB;
  // Only critical counts: at "warning", a Mac in normal use stays all day.
  return Number.isFinite(memory) ? { memory, pressure: Number(level) >= 4 } : undefined;
}

/** Linux: MemAvailable of /proc/meminfo, in GB. */
export function linuxMemory(meminfo: string): number | undefined {
  const kb = meminfo.match(/^MemAvailable:\s+(\d+) kB/m)?.[1];
  return kb === undefined ? undefined : Number(kb) * 1024 / GB;
}

/** Where the limits of a process stand, from its /proc/self/cgroup: its own group and those above it, which count too. In a
 *  container the path can be the host's: the folders that aren't there are skipped. */
export function cgroupFolders(cgroup: string, controller: "memory" | "cpu" = "memory"): { version: 1 | 2; folders: string[] } | undefined {
  const lines = cgroup.split("\n").map(line => line.match(/^\d+:([^:]*):(.*)$/)).filter(m => m !== null);
  const v1 = lines.find(m => m[1].split(",").includes(controller)), found = v1 ?? lines.find(m => m[1] === "");
  if (!found) return;
  const root = v1 ? `/sys/fs/cgroup/${controller}` : "/sys/fs/cgroup";
  const parts = found[2].split("/").filter(part => part && part !== "..");
  return { version: v1 ? 1 : 2, folders: Array.from({ length: parts.length + 1 }, (_, i) => posix.join(root, ...parts.slice(0, parts.length - i))) };
}

export const CGROUP_FILES = {
  1: { limits: ["memory.limit_in_bytes"], used: "memory.usage_in_bytes" },
  2: { limits: ["memory.max", "memory.high"], used: "memory.current" },
} as const;

/** What one group still allows, in GB. Undefined when it has no limit. Copies of files count as available, as above. */
export function cgroupMemory(limits: (string | undefined)[], used: string | undefined, stat: string | undefined): number | undefined {
  // Without a limit, version 2 says "max", and version 1 a number larger than any computer: that one never counts anyway.
  const limit = Math.min(...limits.map(text => /^\d+$/.test(text?.trim() ?? "") ? Number(text) : Infinity));
  if (limit === Infinity || !/^\d+$/.test(used?.trim() ?? "")) return;
  // Version 1 has the groups below it only in the lines with "total_".
  const count = (name: string) => Number((stat?.match(new RegExp(`^total_${name} (\\d+)$`, "m")) ?? stat?.match(new RegExp(`^${name} (\\d+)$`, "m")))?.[1] ?? 0);
  return Math.max(0, limit - Number(used) + count("active_file") + count("inactive_file")) / GB;
}

/** How many cores a group may use at once, and how many ms it has used so far. */
export type CpuLimit = { cores: number; usedMs: number };

/** Version 2: cpu.max ("200000 100000") and cpu.stat. Version 1: the quota, the period, and cpuacct.usage. Undefined: no limit. */
export function cgroupCpu(version: 1 | 2, texts: (string | undefined)[]): CpuLimit | undefined {
  const [quota, period] = version === 2 ? (texts[0] ?? "").trim().split(/\s+/).map(Number) : texts.slice(0, 2).map(text => Number(text?.trim() || NaN));
  const used = version === 2 ? Number(texts[1]?.match(/^usage_usec (\d+)$/m)?.[1] ?? NaN) / 1e3 : Number(texts[2]?.trim() || NaN) / 1e6;
  return quota! > 0 && period! > 0 && Number.isFinite(used) ? { cores: quota! / period!, usedMs: used } : undefined;
}

/** Of a computer with `host.cores` cores, programs here may use only some: then these count, and how busy they are. What the
 *  others leave free counts too. `used`: how many of the allowed ones were busy, where that is known. */
export function withinLimit(host: { cores: number; cpu: number }, limits: { cores: number; used?: number }[]): { cores: number; cpu: number } {
  const cores = Math.min(host.cores, ...limits.map(l => l.cores));
  if (cores === host.cores) return host;
  const free = Math.min(cores, host.cores * (1 - host.cpu), ...limits.map(l => l.used === undefined ? Infinity : l.cores - l.used));
  return { cores, cpu: Math.min(1, 1 - Math.max(0, free) / cores) };
}

const textOf = (file: string) => readFile(file, "utf8").catch(() => undefined);
const outputOf = (file: string, args: string[]) => new Promise<string>((done, fail) =>
  execFile(file, args, { timeout: TOOL_MS }, (error, stdout) => error ? fail(error) : done(stdout)));

/** Throws when it can't be found out. */
export async function readMemory(): Promise<Memory> {
  if (process.platform === "darwin") {
    const [vmStat, level] = await Promise.all([
      outputOf("/usr/bin/vm_stat", []),
      outputOf("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).catch(() => ""),
    ]);
    const memory = macMemory(vmStat, level);
    if (!memory) throw new Error("vm_stat said something unknown");
    return memory;
  }
  if (process.platform !== "linux") return { memory: freemem() / GB, pressure: false };
  const [meminfo, cgroup] = await Promise.all([textOf("/proc/meminfo"), textOf("/proc/self/cgroup")]);
  let memory = linuxMemory(meminfo ?? "") ?? freemem() / GB;
  const groups = cgroupFolders(cgroup ?? "");
  if (groups) {
    const { limits, used } = CGROUP_FILES[groups.version];
    for (const left of await Promise.all(groups.folders.map(async folder => {
      const [now, stat, ...most] = await Promise.all([used, "memory.stat", ...limits].map(name => textOf(posix.join(folder, name))));
      return cgroupMemory(most, now, stat);
    }))) if (left !== undefined) memory = Math.min(memory, left);
  }
  return { memory, pressure: false };
}

/** The CPU limits of the container or the service that this runs in, by group. */
async function readCpuLimits(): Promise<Map<string, CpuLimit>> {
  const found = new Map<string, CpuLimit>();
  if (process.platform !== "linux") return found;
  const groups = cgroupFolders(await textOf("/proc/self/cgroup") ?? "", "cpu");
  for (const folder of groups?.folders ?? []) {
    const files = groups!.version === 2 ? ["cpu.max", "cpu.stat"].map(name => posix.join(folder, name))
      : [posix.join(folder, "cpu.cfs_quota_us"), posix.join(folder, "cpu.cfs_period_us"), posix.join(folder.replace("/cgroup/cpu", "/cgroup/cpuacct"), "cpuacct.usage")];
    const limit = cgroupCpu(groups!.version, await Promise.all(files.map(textOf)));
    if (limit) found.set(folder, limit);
  }
  return found;
}

type MeterOptions = {
  log?: (line: string) => void; everyMs?: number; now?: () => number; cpus?: () => CpuTimes; memory?: () => Promise<Memory>;
  limits?: () => Promise<Map<string, CpuLimit>>;
  /** How many cores this process may run on. */
  allowed?: () => number;
};

/** Measures this computer every 3 s, from start() to stop(). The first figures are there after the first 3 s. */
export class LoadMeter {
  #o: Required<MeterOptions>;
  #timer?: ReturnType<typeof setInterval>;
  #load?: Load;
  #problem = "";
  constructor(o: MeterOptions = {}) {
    this.#o = { log: () => {}, everyMs: MEASURE_MS, now: Date.now, cpus: readCpu, memory: readMemory, limits: readCpuLimits, allowed: availableParallelism, ...o };
  }

  /** The last figures, however old. */
  get load() { return this.#load; }
  get isOn() { return !!this.#timer; }

  start() {
    if (this.#timer) return;
    let before: { times: CpuTimes; at: number; limits: Map<string, CpuLimit> } | undefined, cpu: number | undefined, isMeasuring = false;
    const measure = async () => {
      if (isMeasuring) return; // The last one still waits for its tools.
      isMeasuring = true;
      try {
        const limits = await this.#o.limits(), at = this.#o.now(), times = this.#o.cpus(), last = before;
        const host = last && cpuBetween(last.times, times);
        before = { times, at, limits };
        if (!last || host === undefined) return;
        const passed = at - last.at, used = (folder: string, usedMs: number) => { const then = last.limits.get(folder)?.usedMs; return then === undefined || passed <= 0 ? undefined : Math.max(0, usedMs - then) / passed; };
        const now = withinLimit({ cores: times.cores, cpu: host }, [{ cores: this.#o.allowed() }, ...[...limits].map(([folder, l]) => ({ cores: l.cores, used: used(folder, l.usedMs) }))]);
        cpu = smoothed(cpu, now.cpu, passed);
        const load = { cores: now.cores, cpu, ...await this.#o.memory(), at };
        if (this.#timer !== timer) return;
        this.#load = load;
        this.#problem = "";
      } catch (e) {
        // Without figures, this computer counts as free. Said once, not every 3 s.
        const problem = e instanceof Error ? e.message : String(e);
        if (this.#timer === timer && problem !== this.#problem) this.#o.log(`can't measure how busy this computer is: ${this.#problem = problem}`);
      } finally { isMeasuring = false; }
    };
    const timer = this.#timer = setInterval(measure, this.#o.everyMs);
    timer.unref();
    void measure();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = this.#load = undefined;
    this.#problem = "";
  }
}

const isCurrentAge = (ms: number) => Math.abs(ms) <= CURRENT_MS; // Below 0 when the clock was set back.
export const isCurrent = (load: Load | undefined, now: number): load is Load => !!load && isCurrentAge(now - load.at);

/** For another computer: rounded, because it needs no more than that. The CPU only to 0.01 %: of 64 cores, 5 % are 3. */
export const tellLoad = ({ cores, cpu, memory, pressure, at }: Load, now: number): ToldLoad =>
  ({ cores, cpu: Math.round(cpu * 10_000) / 10_000, memory: Math.round(memory * 100) / 100, pressure, ageMs: Math.max(0, now - at) });

/** What another computer told. Undefined when it isn't what it should be: it is another program, maybe of another version. */
export function hearLoad(told: unknown, now: number): Load | undefined {
  const { cores, cpu, memory, pressure, ageMs } = (told ?? {}) as Partial<ToldLoad>;
  const isNumber = (n: unknown, most = Infinity): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= most;
  if (!isNumber(cores) || !isNumber(cpu, 1) || !isNumber(memory) || !isNumber(ageMs) || typeof pressure !== "boolean") return;
  return { cores, cpu, memory, pressure, at: now - ageMs };
}

// ---- Choosing ----

/** This computer. No other one can have this name. */
export const HERE = "here";
export const POLICIES = ["least_time", "first", "least_conn", "random", "round_robin"] as const;
export type Policy = typeof POLICIES[number];
export type Computer = {
  load?: Load;
  /** When sessions were started there. Old ones don't matter. */
  starts?: number[];
  /** Open sessions, for `least_conn`. */
  sessions?: number;
  /** 2 = counts as twice as fast. */
  speed?: number;
};
/** Only those that are up, and that may have this session. `drain`: no new sessions. */
export type OtherComputer = Computer & { id: string; roundTripMs: number; drain?: boolean };
export type Situation = {
  policy: Policy;
  here: Computer;
  /** In the order of the file. */
  others: OtherComputer[];
  /** Where the project's last session was. */
  last?: string;
  now: number;
};

const COMMAND_MS = 100, ENOUGH_CORES = 2, ENOUGH_GB = 1, GB_PER_START = 0.5;
/** The best one has to cost less than this much of the last one. */
const CLEARLY = 0.7;
const ABOUT_THE_SAME = 1.1;

/** How many times longer a command takes than on a free computer. */
export function slow({ load, starts = [] }: Computer, now: number): number {
  if (!isCurrent(load, now)) return 1;
  const started = starts.filter(at => Math.abs(now - at) < START_MS).length; // In the future when the clock was set back.
  const cores = Math.max(0.1, load.cores * (1 - load.cpu) - started);
  const memory = Math.max(0.2, load.memory - GB_PER_START * started);
  return Math.max(1, ENOUGH_CORES / cores, ENOUGH_GB / memory) * (load.pressure ? 2 : 1);
}

/** How long one command would take there, in ms. */
export const cost = (computer: Computer & { roundTripMs?: number }, now: number) =>
  (computer.roundTripMs ?? 0) + COMMAND_MS * slow(computer, now) / (computer.speed ?? 1);

/** Whether the others have to be asked for newer figures. Not when this computer is kept even against a free one without
 *  any delay, and not for a policy that doesn't look at figures. */
export function hasToAsk({ policy, here, others, last = HERE, now }: Situation): boolean {
  const open = others.filter(o => !o.drain);
  if (policy !== "least_time" || !open.length) return false;
  return open.some(o => o.id === last) || Math.min(...open.map(o => COMMAND_MS / (o.speed ?? 1))) < CLEARLY * cost(here, now);
}

/** Where a new session goes: `HERE` or the id of another computer. `random` gives numbers from 0 to below 1, and `turn` goes
 *  up by one with each choice. */
export function choose({ policy, here, others, last = HERE, now }: Situation, { random, turn }: { random: () => number; turn: number }): string {
  const oneOf = (ids: string[]) => ids[Math.floor(random() * ids.length)];
  const open = others.filter(o => !o.drain);
  // This computer comes last: it is always there, so whatever stood behind it would never be the first.
  const all = [...open, { ...here, id: HERE }];
  switch (policy) {
    case "first": return all[0].id;
    case "random": return oneOf(all.map(c => c.id));
    case "round_robin": return all[turn % all.length].id;
    case "least_conn": {
      const least = Math.min(...all.map(c => c.sessions ?? 0));
      return oneOf(all.filter(c => (c.sessions ?? 0) === least).map(c => c.id));
    }
    case "least_time": {
      const costs = all.filter(c => c.id === HERE || isCurrent(c.load, now)).map(c => ({ id: c.id, cost: cost(c, now) }));
      const kept = costs.find(c => c.id === last) ?? costs.at(-1)!, rest = costs.filter(c => c !== kept);
      const best = Math.min(...rest.map(c => c.cost));
      return best < CLEARLY * kept.cost ? oneOf(rest.filter(c => c.cost <= ABOUT_THE_SAME * best).map(c => c.id)) : kept.id;
    }
  }
}
