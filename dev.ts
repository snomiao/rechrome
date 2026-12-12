// `rech dev ...`: advanced commands that look beyond the session's own tabs.
//
// They run inside one of the rechrome extension's own pages (chrome-extension://<id>/status.html),
// where the chrome.* extension APIs are available: chrome.tabs sees every tab of the profile, and on
// Chrome Dev/Canary chrome.processes maps each tab to its renderer process (pid, CPU, memory). No
// extension change or relay change is needed: the page is opened in a throwaway tab of the session,
// queried once, and closed. The session's own tabs are never navigated or attached.

export const DEV_USAGE = `Usage: rech dev <tabs|processes> [--json]
  Advanced: reads every tab of the profile (titles and URLs of tabs this session never opened).
  rech dev tabs        all tabs: window, id, title, URL, state; with pid/CPU/memory when Chrome has
                       the processes API (Chrome Dev/Canary and an extension with the "processes"
                       permission)
  rech dev processes   Chrome's own process list with the tabs each process serves (same requirement)
  --json               machine-readable output (default is a table)`;

export type DevAction = "tabs" | "processes";

export function parseDevArgs(args: string[]): { action: DevAction; json: boolean } {
  const [cmd, ...rest] = args;
  if (cmd !== "dev") throw new Error("Expected dev");
  let action: DevAction | undefined;
  let json = false;
  for (const a of rest) {
    if (a === "--json") json = true;
    else if (a.startsWith("-")) throw new Error(`dev: unknown option ${a}`);
    else if (!action && (a === "tabs" || a === "processes")) action = a;
    else throw new Error(`dev: unexpected argument ${a}`);
  }
  if (!action) throw new Error("dev requires one of: tabs, processes");
  return { action, json };
}

export type DevTab = {
  id: number;
  windowId: number;
  index: number;
  title: string;
  url: string;
  active: boolean;
  pinned: boolean;
  audible: boolean;
  discarded: boolean;
  incognito: boolean;
  groupId: number;
  pid?: number;
  cpu?: number; // percent of one core
  memoryMB?: number; // private memory
};
export type DevProcess = { pid: number; type: string; cpu?: number; memoryMB?: number; tabs: { id: number; title: string }[]; tasks: string[] };
export type DevReport = { tabs: DevTab[]; processes: DevProcess[] | null; processesError?: string };

/** The playwright `run-code` function that gathers a DevReport from an extension page. */
export function buildDevCode(extensionId: string): string {
  if (!/^[a-p]{32}$/.test(extensionId)) throw new Error("dev: this profile has no usable rechrome extension id (run `rech setup`)");
  return `async page => {
  const p = await page.context().newPage();
  try {
    await p.goto(${JSON.stringify(`chrome-extension://${extensionId}/status.html`)});
    return await p.evaluate(async () => {
      const MB = 1024 * 1024;
      const tabs = (await chrome.tabs.query({})).map(t => ({
        id: t.id, windowId: t.windowId, index: t.index, title: t.title || '', url: t.url || t.pendingUrl || '',
        active: !!t.active, pinned: !!t.pinned, audible: !!t.audible, discarded: !!t.discarded,
        incognito: !!t.incognito, groupId: t.groupId ?? -1,
      }));
      if (!chrome.processes || !chrome.processes.getProcessInfo)
        return { tabs, processes: null, processesError: 'chrome.processes is not available in this Chrome (it exists only on the Dev channel and newer, and needs the "processes" permission)' };
      try {
        // CPU is a rate Chrome computes only while something listens: take the second
        // onUpdatedWithMemory event (about a second after the first), else a one-off reading
        const sampled = await new Promise(resolve => {
          let n = 0;
          const done = v => { chrome.processes.onUpdatedWithMemory.removeListener(h); clearTimeout(timer); resolve(v); };
          const h = info => { if (++n >= 2) done(info); };
          const timer = setTimeout(() => done(null), 5000);
          chrome.processes.onUpdatedWithMemory.addListener(h);
        });
        const info = sampled || await chrome.processes.getProcessInfo([], true);
        const processes = Object.values(info).map(q => ({
          pid: q.osProcessId, type: q.type,
          cpu: typeof q.cpu === 'number' ? q.cpu : undefined,
          memoryMB: typeof q.privateMemory === 'number' ? Math.round(q.privateMemory / MB) : undefined,
          tabs: (q.tasks || []).filter(k => k.tabId !== undefined).map(k => ({ id: k.tabId, title: k.title })),
          tasks: (q.tasks || []).map(k => k.title),
        }));
        const byTab = new Map();
        for (const q of processes) for (const k of q.tabs) byTab.set(k.id, q);
        for (const t of tabs) {
          const q = byTab.get(t.id);
          if (q) { t.pid = q.pid; t.cpu = q.cpu; t.memoryMB = q.memoryMB; }
        }
        return { tabs, processes };
      } catch (e) {
        return { tabs, processes: null, processesError: String(e && e.message || e) };
      }
    });
  } finally {
    await p.close().catch(() => {});
  }
}`;
}

/** Wire args for the serve daemon: a plain run-code call, so old and new daemons behave alike. */
export function devWireArgs(sessionArgs: string[], extensionId: string): string[] {
  return [...sessionArgs, "--raw", "run-code", buildDevCode(extensionId)];
}

/** The daemon wraps the run-code return as JSON text; unwrap up to twice (string-in-string). */
export function parseDevOutput(stdout: string): DevReport {
  let v: unknown = stdout.trim();
  for (let i = 0; i < 2 && typeof v === "string"; i++) v = JSON.parse(v);
  if (!v || typeof v !== "object" || !Array.isArray((v as DevReport).tabs)) throw new Error("dev: unexpected reply from the browser");
  return v as DevReport;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const pad = (s: string, n: number) => s.padEnd(n);

export function formatDev(action: DevAction, report: DevReport, json: boolean): string {
  if (json) return JSON.stringify(action === "tabs" ? report.tabs : { processes: report.processes, error: report.processesError }, null, 2);
  const lines: string[] = [];
  if (action === "tabs") {
    const havePid = report.processes !== null;
    lines.push(`${report.tabs.length} tabs in ${new Set(report.tabs.map(t => t.windowId)).size} windows` + (havePid ? "" : `  (no process info: ${report.processesError ?? "unavailable"})`));
    lines.push(pad("WIN", 11) + pad("TAB", 11) + (havePid ? pad("PID", 8) + pad("CPU%", 7) + pad("MEM", 8) : "") + pad("STATE", 6) + "TITLE — URL");
    const sorted = [...report.tabs].sort((a, b) => a.windowId - b.windowId || a.index - b.index);
    for (const t of sorted) {
      const state = (t.active ? "A" : "-") + (t.pinned ? "P" : "-") + (t.audible ? "♪" : "-") + (t.discarded ? "z" : "-");
      lines.push(pad(String(t.windowId), 11) + pad(String(t.id), 11) + (havePid ? pad(t.pid ? String(t.pid) : "-", 8) + pad(t.cpu !== undefined ? t.cpu.toFixed(1) : "-", 7) + pad(t.memoryMB !== undefined ? `${t.memoryMB}M` : "-", 8) : "") + pad(state, 6) + clip(t.title, 60) + " — " + clip(t.url, 80));
    }
    lines.push("STATE: A active, P pinned, ♪ audible, z discarded (asleep)");
  } else {
    if (!report.processes) return `No process info: ${report.processesError ?? "unavailable"}.\nOn stable Chrome use \`rech dev tabs\` for the tab list (titles and URLs only).`;
    lines.push(`${report.processes.length} Chrome processes`);
    lines.push(pad("PID", 8) + pad("CPU%", 7) + pad("MEM", 8) + pad("TYPE", 12) + "TABS / TASKS");
    for (const q of [...report.processes].sort((a, b) => (b.memoryMB ?? 0) - (a.memoryMB ?? 0)))
      lines.push(pad(String(q.pid), 8) + pad(q.cpu !== undefined ? q.cpu.toFixed(1) : "-", 7) + pad(q.memoryMB !== undefined ? `${q.memoryMB}M` : "-", 8) + pad(q.type, 12) + clip((q.tabs.length ? q.tabs.map(k => k.title) : q.tasks).join(" | "), 100));
  }
  return lines.join("\n");
}
