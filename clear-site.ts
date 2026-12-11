/**
 * Issue #163 prototype: Per-site clear (origin-scoped storage/cache + bounded cookie deletion).
 *
 * Design constraints (Chrome Extensions API):
 * - `chrome.browsingData.remove({ origins: [origin] }, dataToRemove)` is origin-scoped for
 *   storage/cache, but passing `cookies: true` clears cookies for the ENTIRE registrable domain
 *   (eTLD+1). Therefore `cookies` MUST ALWAYS be `false` in `browsingData.remove`.
 * - Cookies are deleted separately via `chrome.cookies` with explicit, default-deny scoping:
 *   - `host-only` (default): only `hostOnly` cookies on exact hostname (unpartitioned), never
 *     wiping `Secure` cookies from an `http://` origin. RFC 6265 cookies are not port-scoped.
 *   - `domain` (opt-in): also removes non-`hostOnly` domain cookies matching hostname.
 *   - `site-chips` (opt-in): removes CHIPS partitioned cookies for `partitionKey.topLevelSite`
 *     (schemeful site). Fails closed when Chrome lacks `partitionKey` support.
 *   - Unpartitioned third-party cookies are NEVER deleted.
 * - Prototype status: `extension/manifest.json` does NOT yet declare `browsingData` or `cookies`
 *   permissions; this module exposes an injectable `ClearSiteBrowserApi` for offline/disposable
 *   verification until live extension permissions are approved.
 */

export type ClearSiteType = "storage" | "cache" | "cookies";
export type CookieScope = "host-only" | "domain" | "site-chips";

export interface ClearSiteRequest {
  origin: string;
  types: ClearSiteType[];
  cookieScope: CookieScope;
}

export interface BrowsingDataRemoveOptions {
  origins: [string];
}

export interface BrowsingDataTypeSet {
  /** MUST always be false: Chrome's browsingData.remove clears entire eTLD+1 for cookies. */
  cookies: false;
  localStorage?: boolean;
  indexedDB?: boolean;
  serviceWorkers?: boolean;
  fileSystems?: boolean;
  cacheStorage?: boolean;
  cache?: boolean;
}

export interface ClearSitePlan {
  origin: string;
  url: URL;
  types: ClearSiteType[];
  cookieScope: CookieScope;
  browsingData: {
    options: BrowsingDataRemoveOptions;
    dataToRemove: BrowsingDataTypeSet;
  } | null;
  clearCookies: boolean;
  warnings: string[];
}

export interface CookiePartitionKey {
  topLevelSite?: string;
  hasCrossSiteAncestor?: boolean;
}

export interface BrowserCookie {
  name: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  hostOnly: boolean;
  storeId?: string;
  partitionKey?: CookiePartitionKey;
}

export interface ClearSiteCapabilities {
  supportsPartitionKey: boolean;
}

export interface ClearSiteBrowserApi {
  capabilities: ClearSiteCapabilities;
  removeBrowsingData(
    options: BrowsingDataRemoveOptions,
    dataToRemove: BrowsingDataTypeSet,
  ): Promise<void>;
  getAllCookies(details: {
    url?: string;
    partitionKey?: CookiePartitionKey;
  }): Promise<BrowserCookie[]>;
  removeCookie(details: {
    url: string;
    name: string;
    storeId?: string;
    partitionKey?: CookiePartitionKey;
  }): Promise<void>;
}

export interface ClearSiteAuditResult {
  origin: string;
  types: ClearSiteType[];
  cookieScope: CookieScope;
  browsingDataRemoved: boolean;
  cookiesDeleted: number;
  warnings: string[];
}

export const CLEAR_SITE_USAGE = `Usage: rech clear-site <origin> [--types storage,cache,cookies] [--cookie-scope host-only|domain|site-chips]

Clear storage, cache, and/or cookies for a single strict http(s) origin.
Local-only (default-deny on profile-scoped shares).

Options:
  --types <list>           Comma-separated subset of: storage, cache, cookies
                           (default: storage,cache,cookies)
  --cookie-scope <scope>   Cookie deletion scope (default: host-only):
                           - host-only   exact hostOnly cookies only (RFC 6265: shared across ports)
                           - domain      also remove matching domain cookies (affects subdomains)
                           - site-chips  CHIPS partitioned cookies for schemeful site (fails closed
                                         if Chrome lacks partitionKey support; never removes
                                         unpartitioned third-party cookies)

Note: Prototype only — live extension execution requires adding 'browsingData' and 'cookies'
permissions to extension/manifest.json.`;

const VALID_TYPES = new Set<ClearSiteType>(["storage", "cache", "cookies"]);
const VALID_SCOPES = new Set<CookieScope>(["host-only", "domain", "site-chips"]);

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au",
  "co.jp", "ne.jp", "or.jp",
  "com.cn", "net.cn", "org.cn",
  "com.br", "com.mx", "co.nz", "co.kr", "co.in",
]);

/**
 * Strictly validate a single http:// or https:// origin.
 * Rejects wildcards, paths, queries, hashes, userinfo, trailing slashes, and non-http(s) schemes.
 */
export function validateOrigin(input: string): URL {
  if (!input || typeof input !== "string") {
    throw new Error("clear-site: origin is required (e.g. https://example.com)");
  }
  if (input !== input.trim() || input.includes("*")) {
    throw new Error(`clear-site: invalid origin "${input}" (wildcards and whitespace are not allowed)`);
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`clear-site: invalid origin "${input}" (must be a full http:// or https:// origin)`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`clear-site: unsupported scheme "${url.protocol}" (only http:// and https:// are allowed)`);
  }
  if (url.username || url.password) {
    throw new Error(`clear-site: origin must not contain credentials`);
  }
  if (url.origin !== input) {
    throw new Error(`clear-site: "${input}" is not a bare origin (expected "${url.origin}" with no path, query, hash, or trailing slash)`);
  }
  return url;
}

/**
 * Compute the schemeful site (`scheme://eTLD+1`, no port, no subdomain) for CHIPS `topLevelSite`.
 */
export function schemefulSite(originOrUrl: string | URL): string {
  const url = typeof originOrUrl === "string" ? validateOrigin(originOrUrl) : originOrUrl;
  const host = url.hostname.toLowerCase();
  // IPv6 (bracketed in URL.hostname), IPv4, or single-label host (e.g. localhost)
  if (host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host) || !host.includes(".")) {
    return `${url.protocol}//${host}`;
  }
  const labels = host.split(".");
  if (labels.length === 2 && labels[1] === "localhost") {
    return `${url.protocol}//localhost`;
  }
  if (labels.length >= 3) {
    const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
    if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
      return `${url.protocol}//${labels.slice(-3).join(".")}`;
    }
  }
  return `${url.protocol}//${labels.slice(-2).join(".")}`;
}

export function parseClearSiteArgs(rawArgs: string[]): ClearSiteRequest {
  const args = rawArgs.filter((a) => !/^-s=[a-zA-Z0-9_-]{1,64}$/.test(a));
  const start = args[0] === "clear-site" ? 1 : 0;

  let origin: string | undefined;
  let types: ClearSiteType[] = ["storage", "cache", "cookies"];
  let cookieScope: CookieScope = "host-only";

  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--types" || arg.startsWith("--types=")) {
      const val = arg === "--types" ? args[++i] : arg.slice("--types=".length);
      if (!val) throw new Error("clear-site: --types requires a comma-separated list (storage,cache,cookies)");
      const parsed = val.split(",").map((s) => s.trim()).filter(Boolean);
      if (!parsed.length) throw new Error("clear-site: --types cannot be empty");
      const deduped: ClearSiteType[] = [];
      for (const t of parsed) {
        if (!VALID_TYPES.has(t as ClearSiteType)) {
          throw new Error(`clear-site: unknown type "${t}" (allowed: storage, cache, cookies)`);
        }
        if (!deduped.includes(t as ClearSiteType)) deduped.push(t as ClearSiteType);
      }
      types = deduped;
    } else if (arg === "--cookie-scope" || arg.startsWith("--cookie-scope=")) {
      const val = arg === "--cookie-scope" ? args[++i] : arg.slice("--cookie-scope=".length);
      if (!val || !VALID_SCOPES.has(val as CookieScope)) {
        throw new Error(`clear-site: invalid --cookie-scope "${val ?? ""}" (allowed: host-only, domain, site-chips)`);
      }
      cookieScope = val as CookieScope;
    } else if (arg.startsWith("-")) {
      throw new Error(`clear-site: unknown option "${arg}"`);
    } else if (!origin) {
      origin = arg;
    } else {
      throw new Error(`clear-site: unexpected extra argument "${arg}"`);
    }
  }

  if (!origin) {
    throw new Error("clear-site: missing required <origin> argument");
  }
  const url = validateOrigin(origin);
  return { origin: url.origin, types, cookieScope };
}

export function buildClearSitePlan(req: ClearSiteRequest): ClearSitePlan {
  const url = validateOrigin(req.origin);
  const includeStorage = req.types.includes("storage");
  const includeCache = req.types.includes("cache");
  const clearCookies = req.types.includes("cookies");

  const warnings: string[] = [];
  if (clearCookies) {
    warnings.push(
      "RFC 6265: cookies are not port-scoped; deleting cookies for this host also affects other ports on the same host.",
    );
    if (req.cookieScope === "domain") {
      warnings.push(
        "cookie-scope=domain: non-hostOnly domain cookies matching this host will be removed, affecting sibling subdomains.",
      );
    } else if (req.cookieScope === "site-chips") {
      warnings.push(
        `cookie-scope=site-chips: CHIPS partitionKey.topLevelSite (${schemefulSite(url)}) is a schemeful site and spans all subdomains and ports of that site.`,
      );
    }
  }

  let browsingData: ClearSitePlan["browsingData"] = null;
  if (includeStorage || includeCache) {
    const dataToRemove: BrowsingDataTypeSet = { cookies: false };
    if (includeStorage) {
      dataToRemove.localStorage = true;
      dataToRemove.indexedDB = true;
      dataToRemove.serviceWorkers = true;
      dataToRemove.fileSystems = true;
    }
    if (includeCache) {
      dataToRemove.cacheStorage = true;
      dataToRemove.cache = true;
    }
    browsingData = {
      options: { origins: [url.origin] },
      dataToRemove,
    };
  }

  return {
    origin: url.origin,
    url,
    types: [...req.types],
    cookieScope: req.cookieScope,
    browsingData,
    clearCookies,
    warnings,
  };
}

function cookieDomainMatchesHost(cookieDomain: string, hostname: string): boolean {
  const normalizedDomain = cookieDomain.replace(/^\./, "").toLowerCase();
  const normalizedHost = hostname.toLowerCase();
  return normalizedHost === normalizedDomain || normalizedHost.endsWith(`.${normalizedDomain}`);
}

/**
 * Filter candidate cookies according to the bounded, default-deny cookie scope contract.
 */
export function selectCookiesToDelete(
  cookies: BrowserCookie[],
  origin: string,
  scope: CookieScope,
  caps: ClearSiteCapabilities,
): BrowserCookie[] {
  const url = validateOrigin(origin);
  const host = url.hostname.toLowerCase();
  const isHttps = url.protocol === "https:";

  if (scope === "site-chips") {
    if (!caps.supportsPartitionKey) {
      throw new Error(
        "clear-site: --cookie-scope site-chips is unsupported because this Chrome version lacks CHIPS partitionKey support (refusing to fall back to unpartitioned cookie deletion)",
      );
    }
    const targetSite = schemefulSite(url);
    return cookies.filter(
      (c) => Boolean(c.partitionKey?.topLevelSite) && c.partitionKey?.topLevelSite === targetSite,
    );
  }

  if (scope === "host-only") {
    return cookies.filter(
      (c) =>
        c.hostOnly === true &&
        c.domain.toLowerCase() === host &&
        !c.partitionKey &&
        (isHttps || !c.secure),
    );
  }

  // scope === "domain"
  return cookies.filter((c) => {
    if (c.partitionKey) return false;
    if (!isHttps && c.secure) return false;
    if (c.hostOnly) return c.domain.toLowerCase() === host;
    return cookieDomainMatchesHost(c.domain, host);
  });
}

function cookieRemovalUrl(cookie: BrowserCookie, fallbackUrl: URL): string {
  const scheme = cookie.secure ? "https:" : fallbackUrl.protocol;
  const host = cookie.domain.replace(/^\./, "");
  const path = cookie.path?.startsWith("/") ? cookie.path : `/${cookie.path || ""}`;
  return `${scheme}//${host}${path}`;
}

/**
 * Execute a clear-site plan against an injectable browser API.
 * Fails closed before any mutation if CHIPS is requested without `partitionKey` support.
 */
export async function executeClearSite(
  plan: ClearSitePlan,
  api: ClearSiteBrowserApi,
): Promise<ClearSiteAuditResult> {
  if (plan.clearCookies && plan.cookieScope === "site-chips" && !api.capabilities.supportsPartitionKey) {
    throw new Error(
      "clear-site: --cookie-scope site-chips is unsupported because this Chrome version lacks CHIPS partitionKey support (refusing to fall back to unpartitioned cookie deletion)",
    );
  }

  let browsingDataRemoved = false;
  if (plan.browsingData) {
    if ((plan.browsingData.dataToRemove as { cookies: boolean }).cookies !== false) {
      throw new Error("clear-site: invariant violation — browsingData.remove must never set cookies: true");
    }
    await api.removeBrowsingData(plan.browsingData.options, plan.browsingData.dataToRemove);
    browsingDataRemoved = true;
  }

  let cookiesDeleted = 0;
  if (plan.clearCookies) {
    const query =
      plan.cookieScope === "site-chips"
        ? { partitionKey: { topLevelSite: schemefulSite(plan.url) } }
        : { url: plan.origin };
    const candidates = await api.getAllCookies(query);
    const toDelete = selectCookiesToDelete(
      candidates,
      plan.origin,
      plan.cookieScope,
      api.capabilities,
    );
    for (const cookie of toDelete) {
      await api.removeCookie({
        url: cookieRemovalUrl(cookie, plan.url),
        name: cookie.name,
        ...(cookie.storeId ? { storeId: cookie.storeId } : {}),
        ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
      });
      cookiesDeleted++;
    }
  }

  return {
    origin: plan.origin,
    types: [...plan.types],
    cookieScope: plan.cookieScope,
    browsingDataRemoved,
    cookiesDeleted,
    warnings: [...plan.warnings],
  };
}
