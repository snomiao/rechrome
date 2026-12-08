import { runCodeOnSession } from "./fill-secret.ts";

export type NetworkAction = "start" | "stop" | "dump";

export type NetworkRequestEntry = {
  requestId: string;
  frameId: string | null;
  method: string;
  url: string;
  type: string | null;
  initiator: unknown;
  timestamp: number | null;
  hasPostData: boolean;
  postData: string | null;
  truncated: boolean;
};

export const NETWORK_USAGE = `Usage: rech network <start|stop|dump> [--json]
  Captures CDP Network.requestWillBeSent events (with OOPIF auto-attach) on the active session.
  Calls Network.getRequestPostData when postData >= 64KB or omitted, and flags truncated bodies.`;

export function parseNetworkArgs(args: string[]): { action: NetworkAction; json: boolean } {
  const [cmd, ...rest] = args;
  if (cmd !== "network") throw new Error("Expected network");
  let action: NetworkAction | undefined;
  let json = false;
  for (const a of rest) {
    if (a === "--json") json = true;
    else if (a.startsWith("-")) throw new Error(`network: unknown option ${a}`);
    else if (!action && (a === "start" || a === "stop" || a === "dump")) action = a;
    else throw new Error(`network: unexpected argument ${a}`);
  }
  if (!action) throw new Error("network requires one of: start, stop, dump");
  return { action, json };
}

export function networkWireArgs(req: { action: NetworkAction; json: boolean }): string[] {
  return ["network", req.action, ...(req.json ? ["--json"] : [])];
}

export function parseNetworkWire(args: string[]): { action: NetworkAction; json: boolean } {
  return parseNetworkArgs(args);
}

/**
 * Playwright `run-code` script executed inside the live cliDaemon process for a session.
 * Maintains a persistent CDP Network capture state on `globalThis.__rechNetworkState`.
 */
export function buildNetworkCode(action: NetworkAction): string {
  return `async page => {
  const KEY = "__rechNetworkState";
  const POST_INLINE_LIMIT = 65536;
  const MAX_BUFFER = 5000;
  const MAX_POST_DATA_CHARS = 2 * 1024 * 1024;
  const g = globalThis;
  const ctx = page.context();

  async function flushPending(state) {
    if (!state || !state.pending.length) return;
    const batch = state.pending.splice(0, state.pending.length);
    await Promise.race([
      Promise.allSettled(batch),
      new Promise(r => setTimeout(r, 3000)),
    ]);
  }

  async function attachTarget(state, target) {
    if (!state.running || state.attachedTargets.has(target)) return;
    let cdp;
    try {
      cdp = await ctx.newCDPSession(target);
    } catch {
      return; // same-process frames throw until they swap to an OOPIF
    }
    if (!state.running) {
      try { cdp.detach().catch(() => {}); } catch {}
      return;
    }
    state.attachedTargets.add(target);
    state.sessions.push(cdp);
    try { await cdp.send("Network.enable"); } catch {}
    try {
      await cdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
    } catch {}
    const onReq = (ev) => {
      if (!state.running || !ev || !ev.request) return;
      const req = ev.request;
      const evKey = String(ev.requestId) + "\\0" + String(ev.timestamp ?? "") + "\\0" + String(req.url || "");
      if (state.seenEvents.has(evKey)) return;
      state.seenEvents.add(evKey);
      const hasPostData = Boolean(req.hasPostData);
      let postData = typeof req.postData === "string" ? req.postData : null;
      let truncated = false;
      const entriesTruncated = Array.isArray(req.postDataEntries) && req.postDataEntries.some(e => !e || !e.bytes);
      const needsFull = hasPostData && (postData === null || postData.length >= POST_INLINE_LIMIT || entriesTruncated);
      if (needsFull && postData !== null && postData.length >= POST_INLINE_LIMIT) {
        truncated = true; // flagged if inline payload hit 64KB before/unless getRequestPostData succeeds
      }
      const item = {
        requestId: ev.requestId,
        frameId: ev.frameId ?? null,
        method: req.method || "",
        url: req.url || "",
        type: ev.type ?? null,
        initiator: ev.initiator ?? null,
        timestamp: typeof ev.timestamp === "number" ? ev.timestamp : null,
        hasPostData,
        postData,
        truncated,
      };
      if (state.requests.length >= MAX_BUFFER) state.requests.shift();
      state.requests.push(item);
      if (needsFull) {
        const p = cdp.send("Network.getRequestPostData", { requestId: ev.requestId })
          .then((res) => {
            if (res && typeof res.postData === "string") {
              if (res.postData.length > MAX_POST_DATA_CHARS) {
                item.postData = res.postData.slice(0, MAX_POST_DATA_CHARS);
                item.truncated = true;
              } else {
                item.postData = res.postData;
                item.truncated = false;
              }
            } else {
              item.truncated = true;
            }
          })
          .catch(() => {
            item.truncated = true;
          });
        state.pending.push(p);
      }
    };
    cdp.on("Network.requestWillBeSent", onReq);
    state.cleanups.push(() => {
      try { cdp.off("Network.requestWillBeSent", onReq); } catch {}
      try { cdp.detach().catch(() => {}); } catch {}
    });
  }

  async function detachAll(state) {
    if (!state) return;
    state.running = false;
    await flushPending(state);
    for (const fn of state.cleanups.splice(0)) {
      try { fn(); } catch {}
    }
    state.sessions.length = 0;
  }

  let state = g[KEY];
  if (${JSON.stringify(action)} === "start") {
    if (state && state.running) await detachAll(state);
    state = {
      running: true,
      startedAt: Date.now(),
      requests: [],
      pending: [],
      sessions: [],
      cleanups: [],
      attachedTargets: new WeakSet(),
      seenEvents: new Set(),
    };
    g[KEY] = state;
    await attachTarget(state, page);
    for (const f of page.frames()) {
      if (f !== page.mainFrame()) await attachTarget(state, f);
    }
    const onFrame = (f) => { if (f !== page.mainFrame()) void attachTarget(state, f); };
    const onPage = (p) => {
      void attachTarget(state, p);
      try {
        for (const f of p.frames()) {
          if (f !== p.mainFrame()) void attachTarget(state, f);
        }
        p.on("frameattached", onFrame);
        p.on("framenavigated", onFrame);
        state.cleanups.push(() => {
          try { p.off("frameattached", onFrame); } catch {}
          try { p.off("framenavigated", onFrame); } catch {}
        });
      } catch {}
    };
    page.on("frameattached", onFrame);
    page.on("framenavigated", onFrame);
    ctx.on("page", onPage);
    state.cleanups.push(() => {
      try { page.off("frameattached", onFrame); } catch {}
      try { page.off("framenavigated", onFrame); } catch {}
    });
    state.cleanups.push(() => { try { ctx.off("page", onPage); } catch {} });
    return JSON.stringify({ started: true, count: state.requests.length });
  }

  if (!state) {
    return JSON.stringify({
      running: false,
      stopped: ${JSON.stringify(action === "stop")},
      count: 0,
      requests: [],
    });
  }

  if (${JSON.stringify(action)} === "dump") {
    await flushPending(state);
    return JSON.stringify({
      running: state.running,
      count: state.requests.length,
      requests: state.requests,
    });
  }

  // stop
  await detachAll(state);
  return JSON.stringify({
    running: false,
    stopped: true,
    count: state.requests.length,
    requests: state.requests,
  });
}`;
}

export function unwrapRunCodeJson(text: string): any {
  let raw: unknown;
  try {
    raw = JSON.parse(text).result;
  } catch {
    raw = text.match(/### Result\n([^\n]*)/)?.[1];
  }
  let out: any = raw;
  for (let i = 0; i < 2 && typeof out === "string"; i++) {
    try {
      out = JSON.parse(out);
    } catch {
      out = undefined;
    }
  }
  return out;
}

export async function networkOnSession(opts: {
  socketRoot: string;
  session: string;
  cwd: string;
  action: NetworkAction;
}): Promise<Record<string, unknown>> {
  const { isError, text } = await runCodeOnSession({
    socketRoot: opts.socketRoot,
    session: opts.session,
    cwd: opts.cwd,
    code: buildNetworkCode(opts.action),
    json: true,
    timeoutMs: 15_000,
  });
  if (isError) {
    throw new Error(
      /no browser is open|could not reach/.test(text)
        ? text.trim().split("\n")[0]!
        : `network ${opts.action}: ${text.trim().split("\n")[0] || "failed"}`,
    );
  }
  const parsed = unwrapRunCodeJson(text);
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`network ${opts.action}: invalid browser response`);
  }
  return parsed;
}
