import { expect, test } from "bun:test";
import { parseNetworkArgs, networkWireArgs, parseNetworkWire, buildNetworkCode, unwrapRunCodeJson } from "./network.ts";
import { authorizeProfileRequest, type Listener } from "./listeners.ts";

test("parseNetworkArgs and wire roundtrip", () => {
  expect(parseNetworkArgs(["network", "start"])).toEqual({ action: "start", json: false });
  expect(parseNetworkArgs(["network", "dump", "--json"])).toEqual({ action: "dump", json: true });
  expect(parseNetworkArgs(["network", "stop", "--json"])).toEqual({ action: "stop", json: true });
  expect(parseNetworkWire(networkWireArgs({ action: "dump", json: true }))).toEqual({ action: "dump", json: true });
  expect(() => parseNetworkArgs(["network"])).toThrow();
  expect(() => parseNetworkArgs(["network", "bogus"])).toThrow();
  expect(() => parseNetworkArgs(["network", "dump", "--bad"])).toThrow();
});

test("buildNetworkCode captures requestWillBeSent, OOPIF frames, and >=64KB getRequestPostData", async () => {
  const listeners = new Map<string, Array<(ev: any) => void>>();
  const cdpSent: Array<{ method: string; params: any }> = [];
  const bigBody = "x".repeat(70_000);
  const cdp = {
    async send(method: string, params?: any) {
      cdpSent.push({ method, params });
      if (method === "Network.getRequestPostData") {
        if (params?.requestId === "req-big-ok") return { postData: bigBody };
        if (params?.requestId === "req-big-fail") throw new Error("not found");
      }
      return {};
    },
    on(event: string, fn: (ev: any) => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    off(event: string, fn: (ev: any) => void) {
      const list = listeners.get(event) ?? [];
      listeners.set(event, list.filter((x) => x !== fn));
    },
    async detach() {},
  };

  const pageHandlers = new Map<string, Array<(v: any) => void>>();
  const mockPage: any = {
    frames: () => [],
    on(ev: string, fn: (v: any) => void) {
      const l = pageHandlers.get(ev) ?? [];
      l.push(fn);
      pageHandlers.set(ev, l);
    },
    off() {},
    context: () => ({
      newCDPSession: async () => cdp,
      on() {},
      off() {},
    }),
  };

  const runAction = async (action: "start" | "dump" | "stop") => {
    const fn = eval(`(${buildNetworkCode(action)})`) as (p: any) => Promise<string>;
    return JSON.parse(await fn(mockPage));
  };

  const started = await runAction("start");
  expect(started.started).toBe(true);
  expect(cdpSent.some((c) => c.method === "Network.enable")).toBe(true);
  expect(cdpSent.some((c) => c.method === "Target.setAutoAttach" && c.params?.flatten === true)).toBe(true);

  const emit = (ev: any) => {
    for (const fn of listeners.get("Network.requestWillBeSent") ?? []) fn(ev);
  };

  emit({
    requestId: "req-small",
    frameId: "frame-1",
    type: "XHR",
    timestamp: 123.456,
    initiator: { type: "script" },
    request: { method: "POST", url: "https://www.google-analytics.com/g/collect", hasPostData: true, postData: "v=2&en=page_view" },
  });
  emit({
    requestId: "req-big-ok",
    frameId: "frame-oopif",
    type: "Fetch",
    timestamp: 124.5,
    initiator: { type: "script" },
    request: { method: "POST", url: "https://example.com/big", hasPostData: true },
  });
  emit({
    requestId: "req-big-fail",
    frameId: "frame-1",
    type: "Fetch",
    timestamp: 125.0,
    initiator: { type: "other" },
    request: { method: "POST", url: "https://example.com/lost", hasPostData: true, postData: "z".repeat(65536) },
  });

  const dumped = await runAction("dump");
  expect(dumped.count).toBe(3);
  expect(dumped.requests[0]).toEqual({
    requestId: "req-small",
    frameId: "frame-1",
    method: "POST",
    url: "https://www.google-analytics.com/g/collect",
    type: "XHR",
    initiator: { type: "script" },
    timestamp: 123.456,
    hasPostData: true,
    postData: "v=2&en=page_view",
    truncated: false,
  });
  expect(dumped.requests[1].requestId).toBe("req-big-ok");
  expect(dumped.requests[1].frameId).toBe("frame-oopif");
  expect(dumped.requests[1].postData.length).toBe(70_000);
  expect(dumped.requests[1].truncated).toBe(false);
  expect(dumped.requests[2].requestId).toBe("req-big-fail");
  expect(dumped.requests[2].truncated).toBe(true);

  const stopped = await runAction("stop");
  expect(stopped.stopped).toBe(true);
  expect(stopped.count).toBe(3);
  expect(unwrapRunCodeJson(JSON.stringify({ result: JSON.stringify(stopped) }))).toEqual(stopped);
});

test("scoped listener gates network behind readHeaders and permits --json only", () => {
  const base: Listener = { name: "qa", host: "127.0.0.1", port: 13775, key: "a".repeat(24), profiles: ["qa"] };
  const req = (args: string[]) => ({ args, identity: { key: "/wt", profile: "qa" } });
  expect(() => authorizeProfileRequest(base, req(["network", "start"]))).toThrow(/--read-headers/);
  const enabled: Listener = { ...base, readHeaders: true };
  expect(authorizeProfileRequest(enabled, req(["network", "dump", "--json"]))).toBe("qa");
  expect(() => authorizeProfileRequest(enabled, req(["network", "dump", "--eval"]))).toThrow(/option overrides/);
});
