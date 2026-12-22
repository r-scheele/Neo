import { isIP } from "node:net";
import { createGuardedFetch, GuardedHttpsError } from "../shared/guarded-https";
import { parseProviderOrigin } from "./provider-manifest-egress";

type ScalarType = "string" | "number";
export type ReadRequest =
  | { operation: "search"; query: string; limit: number }
  | { operation: "map"; url: string; limit: number }
  | { operation: "scrape"; url: string }
  | { operation: "extract"; url: string; schemaRevision: string; fields: Record<string, ScalarType> }
  | { operation: "crawl"; url: string; limit: number; depth: number }
  | { operation: "batch"; urls: string[] };
export type ReadOperation = ReadRequest["operation"];
export type ReadPolicy = {
  revision: string;
  sources: readonly { host: string; path: string; standardRate: true }[];
  prices: Partial<Record<ReadOperation, number>>;
  limits: {
    pages: number; depth: number; results: number; bytes: number; timeoutMs: number;
    durationMs: number; polls: number; concurrency: number; taskPages: number;
    taskCredits: number; workspaceCredits: number; providerCredits: number; workspaceCacheHits: number;
    operationCredits: Partial<Record<ReadOperation, number>>;
  };
};
type ReadFault = "policy" | "budget" | "busy" | "disabled" | "conflict" | "denied" | "retry_after"
  | "transport" | "timeout" | "bytes" | "redirect" | "malformed" | "schema" | "cost" | "poll_limit";
export class ReadError extends Error {
  constructor(readonly code: ReadFault, readonly notSent = false, readonly retryMs = 0,
    readonly refusal?: { status: number; empty: boolean; preflight: boolean; jobId?: string }) {
    super(`Public read failed (${code}).`);
  }
}

export const integer = (value: unknown, minimum: number, maximum: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
const storableText = (value: string) => !/[\0\uD800-\uDFFF]/u.test(value);

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ReadError("malformed");
  return value as Record<string, unknown>;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new ReadError("policy", true);
}

export function sourceUrl(value: unknown, policy: ReadPolicy): string {
  check(typeof value === "string" && value.length <= 2_048 && !/[%\\\s?#@]/.test(value));
  const url = URL.parse(value);
  check(url && parseProviderOrigin(url.origin) && !isIP(url.hostname) && !url.port && url.protocol === "https:");
  check(/^\/[A-Za-z0-9/_~.\-]*$/.test(url.pathname) &&
    policy.sources.some(({ host, path }) => host === url.hostname &&
      (path === "/" || url.pathname === path || url.pathname.startsWith(`${path}/`))));
  return url.href;
}

export function prepareRead(input: ReadRequest, policy: ReadPolicy) {
  const { limits } = policy;
  check(integer(limits.pages, 1, 100) && integer(limits.depth, 1, 5) && integer(limits.results, 1, 100)
    && integer(limits.bytes, 128, 1_048_576) && integer(limits.timeoutMs, 1_000, 5_000)
    && integer(limits.durationMs, limits.timeoutMs + 500, 120_000) && integer(limits.polls, 1, 30)
    && integer(limits.concurrency, 1, 10) && integer(limits.taskPages, 1, 10_000)
    && integer(limits.taskCredits, 1, 1_000_000) && integer(limits.workspaceCredits, 1, 1_000_000)
    && integer(limits.providerCredits, 1, 1_000_000) && integer(limits.workspaceCacheHits, 1, 10_000));
  check(policy.sources.length > 0 && policy.sources.every(({ host, path }) =>
    parseProviderOrigin(`https://${host}`)?.hostname === host
    && /^\/[A-Za-z0-9/_~.\-]*$/.test(path) && (path === "/" || !path.endsWith("/"))
    && !path.split("/").some((segment) => segment === "." || segment === "..")));
  if (policy.sources.some(({ standardRate }) => standardRate !== true)) throw new ReadError("cost", true);
  let request: ReadRequest;
  switch (input.operation) {
    case "search": {
      check(typeof input.query === "string" && input.query.trim().length > 0 && input.query.length <= 500
        && storableText(input.query) && !/[\x00-\x1f]/.test(input.query) && integer(input.limit, 1, limits.results));
      request = { operation: "search", query: input.query.trim(), limit: input.limit };
      break;
    }
    case "map":
      check(integer(input.limit, 1, limits.results));
      request = { operation: "map", url: sourceUrl(input.url, policy), limit: input.limit };
      break;
    case "scrape":
      request = { operation: "scrape", url: sourceUrl(input.url, policy) };
      break;
    case "extract": {
      check(typeof input.schemaRevision === "string" && /^[a-z0-9-]{1,64}$/.test(input.schemaRevision));
      check(input.fields && typeof input.fields === "object" && !Array.isArray(input.fields));
      const fields = Object.entries(input.fields);
      check(fields.length > 0 && fields.length <= 20 && fields.every(([name, type]) =>
        /^[a-z][a-z0-9_]{0,63}$/.test(name) && name !== "constructor" && ["string", "number"].includes(type)));
      request = { operation: "extract", url: sourceUrl(input.url, policy), schemaRevision: input.schemaRevision,
        fields: Object.fromEntries(fields.sort(([a], [b]) => a.localeCompare(b))) };
      break;
    }
    case "crawl":
      check(integer(input.limit, 1, Math.min(limits.pages, limits.results)) && integer(input.depth, 1, limits.depth));
      request = { operation: "crawl", url: sourceUrl(input.url, policy), limit: input.limit, depth: input.depth };
      break;
    case "batch":
      check(Array.isArray(input.urls) && integer(input.urls.length, 1, Math.min(limits.pages, limits.results)));
      request = { operation: "batch", urls: input.urls.map((url) => sourceUrl(url, policy)) };
      check(new Set(request.urls).size === request.urls.length);
      break;
    default: throw new ReadError("policy", true);
  }
  const pages = request.operation === "crawl" ? request.limit : request.operation === "batch" ? request.urls.length
    : request.operation === "search" || request.operation === "map" ? 0 : 1;
  const count = "limit" in request ? request.limit : pages;
  // A configured tariff pins the documented standard price for these exact options.
  const unit = request.operation === "extract" ? 5 : request.operation === "search" ? 2 : 1;
  if (policy.prices[request.operation] !== unit || !integer(limits.operationCredits[request.operation], 1, 1_000_000)) {
    throw new ReadError("cost", true);
  }
  const credits = unit * (request.operation === "map" ? 1 : request.operation === "search" ? Math.ceil(count / 10) : count);
  return { request, pages, count, credits };
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function firecrawlRequest(request: ReadRequest, policy: ReadPolicy): { path: string; body: string } {
  const scrape = {
    formats: [{ type: "markdown" }] as object[], proxy: "basic", maxAge: 0, storeInCache: false, skipTlsVerification: false,
    parsers: [], dismissCookies: false, blockAds: false, timeout: policy.limits.timeoutMs,
  };
  let path: string;
  let body: object;
  switch (request.operation) {
    case "search":
      path = "/v2/search";
      body = { query: request.query, limit: request.limit, sources: ["web"], lane: "instant", domainTools: false,
        includeDomains: [...new Set(policy.sources.map(({ host }) => host))],
        timeout: policy.limits.timeoutMs };
      break;
    case "map":
      path = "/v2/map";
      body = { url: request.url, limit: request.limit, includeSubdomains: false, sitemap: "skip", ignoreCache: true,
        ignoreQueryParameters: true, timeout: policy.limits.timeoutMs };
      break;
    case "scrape":
    case "extract":
      path = "/v2/scrape";
      body = { ...scrape, url: request.url };
      if (request.operation === "extract") {
        scrape.formats.push({ type: "json", schema: { type: "object", additionalProperties: false,
          required: Object.keys(request.fields), properties: Object.fromEntries(
            Object.entries(request.fields).map(([name, type]) => [name, { type }])) } });
      }
      break;
    case "crawl": {
      path = "/v2/crawl";
      const host = new URL(request.url).hostname;
      const includePaths = policy.sources.filter((source) => source.host === host).map(({ path }) =>
        path === "/" ? "^/" : `^${escapeRegex(path)}(?:/|$)`);
      body = { url: request.url, includePaths, maxDiscoveryDepth: request.depth, limit: request.limit,
        allowExternalLinks: false, allowSubdomains: false, crawlEntireDomain: false, ignoreRobotsTxt: false,
        ignoreQueryParameters: true, sitemap: "skip", maxConcurrency: 1, scrapeOptions: scrape };
      break;
    }
    case "batch":
      path = "/v2/batch/scrape";
      body = { ...scrape, urls: request.urls, maxConcurrency: 1, ignoreInvalidURLs: false };
      break;
  }
  const json = JSON.stringify(body);
  if (Buffer.byteLength(json) > policy.limits.bytes) throw new ReadError("bytes", true);
  return { path, body: json };
}

export const validReference = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);

export function firecrawlCursor(value: unknown, origin: string, path: string) {
  if (value == null) return null;
  const url = typeof value === "string" && value.length <= 512 ? URL.parse(value) : null;
  if (!url || url.origin !== origin || url.pathname !== path || url.username || url.password || url.hash
    || !/^\?skip=[0-9]{1,4}$/.test(url.search)) throw new ReadError("redirect");
  return url.search;
}

export function firecrawlTransport(origin: string, credential?: string) {
  const url = parseProviderOrigin(origin);
  if (!url || url.origin !== origin || url.port) throw new ReadError("disabled", true);
  return {
    origin,
    async call(path: string, limits: { bytes: number; timeoutMs: number }, body?: string) {
      const fetch = createGuardedFetch({
        allowedHosts: [url.hostname], idleTimeoutMs: limits.timeoutMs, totalTimeoutMs: limits.timeoutMs,
        maxResponseBytes: limits.bytes, maxRequestBytes: limits.bytes,
      });
      try {
        const response = await fetch(`${origin}${path}`, {
          method: body === undefined ? "GET" : "POST", body, redirect: "error",
          headers: { ...(credential ? { authorization: `Bearer ${credential}` } : {}),
            ...(body === undefined ? {} : { "content-type": "application/json" }) },
        });
        if (!response.ok) {
          const retry = response.headers.get("retry-after");
          let details: Record<string, unknown> | undefined;
          try {
            details = object(await response.json());
          } catch (error) {
            if (error instanceof GuardedHttpsError) throw error;
          }
          const status = response.status;
          const empty = Boolean(details && details.success !== true && typeof details.error === "string"
            && !Object.hasOwn(details, "jobId") && !Object.hasOwn(details, "chargeId") && !Object.hasOwn(details, "data"));
          const preflight = empty && ([400, 401, 402, 429].includes(status) ||
            (status === 403 && (details?.error === "Forbidden" || ["UNSUPPORTED_SITE", "THIRD_PARTY_DATA_NOT_ENABLED",
              "THIRD_PARTY_DATA_ENRICHMENT_NOT_ENABLED", "THIRD_PARTY_DATA_TERMS_REQUIRED"].includes(String(details?.code)))));
          const refusal = { status, empty, preflight, jobId: validReference(details?.jobId) ? details.jobId : undefined };
          if (response.status === 429) {
            const millis = retry && /^\d+$/.test(retry) ? Number(retry) * 1_000 : Date.parse(retry ?? "") - Date.now();
            throw new ReadError("retry_after", false, Number.isFinite(millis) ? Math.max(250, millis) : 1_000, refusal);
          }
          if ([400, 401, 402, 403, 451].includes(status)) throw new ReadError("denied", false, 0, refusal);
          throw new ReadError(status === 408 ? "timeout" : "transport", false, 0, refusal);
        }
        const raw = await response.text();
        try {
          return object(JSON.parse(raw));
        } catch {
          throw new ReadError("malformed");
        }
      } catch (error) {
        if (error instanceof ReadError) throw error;
        if (error instanceof GuardedHttpsError) {
          const code = error.code === "redirect" ? "redirect" : error.code.endsWith("_timeout") ? "timeout"
            : error.code.endsWith("_size") ? "bytes" : "transport";
          throw new ReadError(code, error.sendState === "not_sent");
        }
        throw new ReadError("transport");
      }
    },
  };
}

function evidenced(markdown: string, value: unknown): boolean {
  const numericStart = "(?<![\\p{L}\\p{N}_.+−-]|\\d[,\\u00a0\\u202f])";
  const numericEnd = "(?![\\p{L}\\p{N}_]|[.,+−-]\\d)";
  if (typeof value === "number") {
    const numericToken = /[-+−]?(?:(?:\d{1,3}(?:[,\u00a0\u202f]\d{3})+|\d+)(?:\.\d+)?|\.\d+)/u;
    return [...markdown.matchAll(new RegExp(numericStart + numericToken.source + numericEnd, "gu"))]
      .some(([token]) => Number(token.replace(/[,\u00a0\u202f]/g, "").replace("−", "-")) === value);
  }
  if (typeof value !== "string" || !value.trim()) return false;
  const startsNumber = /^(?:[-+−]?\d|[-+−]?\.\d)/.test(value);
  const endsNumber = /\d$/.test(value);
  const start = startsNumber ? numericStart : "(?<![\\p{L}\\p{N}_])";
  const end = endsNumber ? numericEnd : "(?![\\p{L}\\p{N}_])";
  return new RegExp(start + escapeRegex(value) + end, "u").test(markdown);
}

export type ReadEvidence = {
  url: string;
  sourceUrl: string;
  observedAt: string;
  trust: "untrusted";
  kind: "candidate" | "page";
  markdown?: string;
  data?: Record<string, unknown>;
};

export function readEvidence(
  request: ReadRequest, policy: ReadPolicy, data: unknown, now: string,
): ReadEvidence {
  const entry = object(data);
  if (request.operation === "search" || request.operation === "map") {
    const url = sourceUrl(entry.url, policy);
    return { kind: "candidate", url, sourceUrl: url, observedAt: now, trust: "untrusted" };
  }

  const meta = object(entry.metadata);
  const source = sourceUrl(meta.sourceURL, policy);
  const final = sourceUrl(meta.url, policy);
  if (source !== final) throw new ReadError("redirect");
  if (request.operation === "batch" ? !request.urls.includes(source)
    : request.operation === "crawl" ? new URL(source).origin !== new URL(request.url).origin
    : request.url !== source) throw new ReadError("redirect");
  if (integer(meta.statusCode, 300, 599)) throw new ReadError("denied");
  if (!integer(meta.statusCode, 200, 299) || typeof entry.markdown !== "string" || !entry.markdown.trim()
    || !storableText(entry.markdown) || meta.error || entry.warning) {
    throw new ReadError("malformed");
  }

  const evidence: ReadEvidence = { kind: "page", sourceUrl: source, url: final, markdown: entry.markdown,
    observedAt: now, trust: "untrusted" };
  if (request.operation === "extract") {
    if (!entry.json || typeof entry.json !== "object" || Array.isArray(entry.json)) throw new ReadError("schema");
    const data = entry.json as Record<string, unknown>;
    const fields = Object.entries(request.fields);
    if (Object.keys(data).length !== fields.length || fields.some(([name, type]) =>
      !Object.hasOwn(data, name) || typeof data[name] !== type ||
      (type === "number" && !Number.isFinite(data[name])) ||
      !evidenced(entry.markdown as string, data[name]))) throw new ReadError("schema");
    evidence.data = data;
  }
  return evidence;
}
