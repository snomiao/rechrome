import { describe, expect, test } from "bun:test";
import {
  buildClearSitePlan,
  executeClearSite,
  parseClearSiteArgs,
  schemefulSite,
  selectCookiesToDelete,
  validateOrigin,
  type BrowserCookie,
  type BrowsingDataRemoveOptions,
  type BrowsingDataTypeSet,
  type ClearSiteBrowserApi,
} from "./clear-site.ts";

interface MockBrowserState {
  storageByOrigin: Map<string, { localStorage: Record<string, string>; cache: string[] }>;
  cookies: BrowserCookie[];
  browsingDataCalls: Array<{ options: BrowsingDataRemoveOptions; dataToRemove: BrowsingDataTypeSet }>;
  removedCookies: Array<{ url: string; name: string; partitionKey?: BrowserCookie["partitionKey"] }>;
}

function createMockApi(
  initial: {
    storageByOrigin?: Record<string, { localStorage: Record<string, string>; cache: string[] }>;
    cookies?: BrowserCookie[];
    supportsPartitionKey?: boolean;
  },
): { api: ClearSiteBrowserApi; state: MockBrowserState } {
  const state: MockBrowserState = {
    storageByOrigin: new Map(Object.entries(initial.storageByOrigin ?? {})),
    cookies: [...(initial.cookies ?? [])],
    browsingDataCalls: [],
    removedCookies: [],
  };

  const api: ClearSiteBrowserApi = {
    capabilities: {
      supportsPartitionKey: initial.supportsPartitionKey ?? true,
    },
    async removeBrowsingData(options, dataToRemove) {
      state.browsingDataCalls.push({ options, dataToRemove });
      for (const origin of options.origins) {
        const entry = state.storageByOrigin.get(origin);
        if (!entry) continue;
        if (dataToRemove.localStorage) entry.localStorage = {};
        if (dataToRemove.cache || dataToRemove.cacheStorage) entry.cache = [];
      }
    },
    async getAllCookies() {
      return [...state.cookies];
    },
    async removeCookie(details) {
      state.removedCookies.push({
        url: details.url,
        name: details.name,
        ...(details.partitionKey ? { partitionKey: details.partitionKey } : {}),
      });
      const targetHost = new URL(details.url).hostname.toLowerCase();
      state.cookies = state.cookies.filter((c) => {
        const sameName = c.name === details.name;
        const sameDomain = c.domain.replace(/^\./, "").toLowerCase() === targetHost;
        const samePartition =
          (c.partitionKey?.topLevelSite ?? "") === (details.partitionKey?.topLevelSite ?? "");
        return !(sameName && sameDomain && samePartition);
      });
    },
  };

  return { api, state };
}

describe("clear-site origin validation and arg parsing", () => {
  test("rejects invalid origins with zero mutations", () => {
    const invalid = [
      "",
      "*",
      "https://*.example.com",
      "example.com",
      "https://example.com/",
      "https://example.com/a",
      "https://example.com?x=1",
      "https://example.com#hash",
      "https://user:pass@example.com",
      "chrome://settings",
      "file:///tmp",
      "javascript:alert(1)",
    ];
    for (const bad of invalid) {
      expect(() => validateOrigin(bad)).toThrow();
      expect(() => parseClearSiteArgs(["clear-site", bad])).toThrow();
    }
  });

  test("parses defaults and explicit flags", () => {
    expect(parseClearSiteArgs(["clear-site", "https://example.com"])).toEqual({
      origin: "https://example.com",
      types: ["storage", "cache", "cookies"],
      cookieScope: "host-only",
    });

    expect(
      parseClearSiteArgs([
        "-s=dev",
        "clear-site",
        "http://127.0.0.1:3001",
        "--types",
        "storage,cookies",
        "--cookie-scope=domain",
      ]),
    ).toEqual({
      origin: "http://127.0.0.1:3001",
      types: ["storage", "cookies"],
      cookieScope: "domain",
    });
  });

  test("computes schemeful site for CHIPS topLevelSite", () => {
    expect(schemefulSite("https://a.b.example.com:8443")).toBe("https://example.com");
    expect(schemefulSite("http://a.localhost:3001")).toBe("http://localhost");
    expect(schemefulSite("http://127.0.0.1:3001")).toBe("http://127.0.0.1");
    expect(schemefulSite("https://sub.site.co.uk")).toBe("https://site.co.uk");
  });
});

describe("clear-site browsingData invariant", () => {
  test("browsingData.remove NEVER sets cookies: true", async () => {
    const req = parseClearSiteArgs(["clear-site", "https://app.example.com"]);
    const plan = buildClearSitePlan(req);
    expect(plan.browsingData).not.toBeNull();
    expect(plan.browsingData?.options).toEqual({ origins: ["https://app.example.com"] });
    expect(plan.browsingData?.dataToRemove.cookies).toBe(false);

    const { api, state } = createMockApi({
      storageByOrigin: {
        "https://app.example.com": { localStorage: { k: "v" }, cache: ["c1"] },
      },
    });
    await executeClearSite(plan, api);
    expect(state.browsingDataCalls).toHaveLength(1);
    expect(state.browsingDataCalls[0].dataToRemove.cookies).toBe(false);
  });
});

describe("clear-site isolation controls", () => {
  test("unrelated origin (originB) storage and HttpOnly/regular cookies remain untouched", async () => {
    const { api, state } = createMockApi({
      storageByOrigin: {
        "https://origin-a.test": { localStorage: { a: "1" }, cache: ["a-cache"] },
        "https://origin-b.test": { localStorage: { b: "2" }, cache: ["b-cache"] },
      },
      cookies: [
        { name: "sid_a", domain: "origin-a.test", path: "/", secure: true, httpOnly: true, hostOnly: true },
        { name: "sid_b", domain: "origin-b.test", path: "/", secure: true, httpOnly: true, hostOnly: true },
        { name: "pref_b", domain: "origin-b.test", path: "/", secure: false, httpOnly: false, hostOnly: true },
      ],
    });

    const plan = buildClearSitePlan(parseClearSiteArgs(["clear-site", "https://origin-a.test"]));
    const result = await executeClearSite(plan, api);

    expect(result.browsingDataRemoved).toBe(true);
    expect(result.cookiesDeleted).toBe(1);
    expect(state.storageByOrigin.get("https://origin-a.test")?.localStorage).toEqual({});
    expect(state.storageByOrigin.get("https://origin-b.test")?.localStorage).toEqual({ b: "2" });
    expect(state.storageByOrigin.get("https://origin-b.test")?.cache).toEqual(["b-cache"]);
    expect(state.cookies.map((c) => c.name)).toEqual(["sid_b", "pref_b"]);
  });

  test("same-host different-port isolates storage to :3001 and documents RFC 6265 cross-port cookie sharing", async () => {
    const { api, state } = createMockApi({
      storageByOrigin: {
        "http://127.0.0.1:3001": { localStorage: { port: "3001" }, cache: ["p1"] },
        "http://127.0.0.1:3002": { localStorage: { port: "3002" }, cache: ["p2"] },
      },
      cookies: [
        { name: "local_sid", domain: "127.0.0.1", path: "/", secure: false, httpOnly: true, hostOnly: true },
      ],
    });

    const plan = buildClearSitePlan(parseClearSiteArgs(["clear-site", "http://127.0.0.1:3001"]));
    const result = await executeClearSite(plan, api);

    expect(state.storageByOrigin.get("http://127.0.0.1:3001")?.localStorage).toEqual({});
    expect(state.storageByOrigin.get("http://127.0.0.1:3002")?.localStorage).toEqual({ port: "3002" });
    expect(state.storageByOrigin.get("http://127.0.0.1:3002")?.cache).toEqual(["p2"]);
    expect(result.warnings.some((w) => w.includes("RFC 6265") && w.includes("not port-scoped"))).toBe(true);
  });

  test("subdomain: host-only default preserves b.localhost and .localhost domain cookies; domain opt-in removes .localhost", () => {
    const cookies: BrowserCookie[] = [
      { name: "a_host", domain: "a.localhost", path: "/", secure: false, httpOnly: true, hostOnly: true },
      { name: "b_host", domain: "b.localhost", path: "/", secure: false, httpOnly: true, hostOnly: true },
      { name: "shared_dom", domain: ".localhost", path: "/", secure: false, httpOnly: false, hostOnly: false },
    ];

    const hostOnlySelected = selectCookiesToDelete(cookies, "http://a.localhost:3000", "host-only", {
      supportsPartitionKey: true,
    });
    expect(hostOnlySelected.map((c) => c.name)).toEqual(["a_host"]);

    const domainSelected = selectCookiesToDelete(cookies, "http://a.localhost:3000", "domain", {
      supportsPartitionKey: true,
    });
    expect(domainSelected.map((c) => c.name)).toEqual(["a_host", "shared_dom"]);
  });

  test("scheme: http:// host-only does not wipe Secure cookies", () => {
    const cookies: BrowserCookie[] = [
      { name: "insecure_cookie", domain: "example.test", path: "/", secure: false, httpOnly: false, hostOnly: true },
      { name: "secure_cookie", domain: "example.test", path: "/", secure: true, httpOnly: true, hostOnly: true },
    ];

    const httpSelected = selectCookiesToDelete(cookies, "http://example.test", "host-only", {
      supportsPartitionKey: true,
    });
    expect(httpSelected.map((c) => c.name)).toEqual(["insecure_cookie"]);

    const httpsSelected = selectCookiesToDelete(cookies, "https://example.test", "host-only", {
      supportsPartitionKey: true,
    });
    expect(httpsSelected.map((c) => c.name)).toEqual(["insecure_cookie", "secure_cookie"]);
  });

  test("CHIPS site-chips removes partitionKey.topLevelSite cookies, never unpartitioned 3P cookies, and fails closed without support", async () => {
    const cookies: BrowserCookie[] = [
      {
        name: "chips_embed",
        domain: "embed.thirdparty.test",
        path: "/",
        secure: true,
        httpOnly: true,
        hostOnly: true,
        partitionKey: { topLevelSite: "https://example.com" },
      },
      {
        name: "chips_other_site",
        domain: "embed.thirdparty.test",
        path: "/",
        secure: true,
        httpOnly: true,
        hostOnly: true,
        partitionKey: { topLevelSite: "https://other.com" },
      },
      {
        name: "unpartitioned_3p",
        domain: "embed.thirdparty.test",
        path: "/",
        secure: true,
        httpOnly: true,
        hostOnly: false,
      },
    ];

    const plan = buildClearSitePlan(
      parseClearSiteArgs(["clear-site", "https://app.example.com", "--cookie-scope", "site-chips"]),
    );

    // Supported: deletes ONLY chips_embed, never unpartitioned_3p or chips_other_site
    const supported = createMockApi({ cookies, supportsPartitionKey: true });
    const res = await executeClearSite(plan, supported.api);
    expect(res.cookiesDeleted).toBe(1);
    expect(supported.state.cookies.map((c) => c.name)).toEqual(["chips_other_site", "unpartitioned_3p"]);

    // Unsupported: fails closed BEFORE any browsingData or cookie mutation
    const unsupported = createMockApi({
      storageByOrigin: {
        "https://app.example.com": { localStorage: { keep: "yes" }, cache: ["c"] },
      },
      cookies,
      supportsPartitionKey: false,
    });
    await expect(executeClearSite(plan, unsupported.api)).rejects.toThrow(/partitionKey/i);
    expect(unsupported.state.browsingDataCalls).toHaveLength(0);
    expect(unsupported.state.removedCookies).toHaveLength(0);
    expect(unsupported.state.cookies).toHaveLength(3);
  });
});
