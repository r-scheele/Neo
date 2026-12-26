import { createHash } from "node:crypto";

import { insertAuditLogAsync } from "./audit";
import { asksAboutWebAccess, webSearchTarget } from "./conversation-about-neo";
import type { AppDatabase } from "./db";


const WEB_LOOKUP_TOTAL_DEADLINE_MS = 8_000;
const WEB_LOOKUP_MAX_SOURCES = 3;
const WEB_LOOKUP_MAX_QUERY_LENGTH = 500;

export type WebLookupRequest = {
  query: string;
  url?: string;
  participantUserId?: string;
  chatSessionId?: string;
  messageEventId: string;
  now: string;
};

export type WebLookupSource = {
  sourceUrl: string;
  /** Untrusted page text. Read by the assistant model only, never sent to the chat as it stands. */
  title?: string;
  snippet?: string;
};

export type WebLookupUnavailableReason =
  | "unconfigured"
  | "disabled"
  | "denied"
  | "budget"
  | "busy"
  | "timeout"
  | "link"
  | "empty"
  | "provider_error";

export type WebLookupResult =
  | {
      status: "ok";
      query: string;
      sources: readonly WebLookupSource[];
    }
  | {
      status: "unavailable";
      reason: WebLookupUnavailableReason;
    };

export type WebLookupProvider = {
  name: string;
  lookup(request: WebLookupRequest): Promise<WebLookupResult>;
};

export type WebLookupReplyResult = {
  body: string;
  source: "sources" | "unavailable";
  reason?: WebLookupUnavailableReason;
  sourceUrls: readonly string[];
  latencyMs?: number;
};

export type DetectedWebLookupRequest = {
  query: string;
  url?: string;
  explicit: boolean;
};

const LIVE_ASSISTANT_WEB_QUERY_PATTERN = /\b(?:weather\s+in\b|forecast\s+(?:for|in)\b|exchange\s+rate\b|usd\s+to\s+ngn\b|dollar\s+(?:to\s+naira|rate)\b|(?:latest|most recent|current|live|today['’]s|breaking)\s+(?:news|updates?|scores?|prices?|rates?)\b|news\s+(?:in|about|today)\b|who\s+won\b|live\s+score\b|match\s+result\b|best\s+(?:restaurants?|hotels?|cafes?|clinics?|hospitals?|pharmacies|schools?|places?)\s+in\b|compare\s+[a-z0-9][^?\n]{2,60}\s+(?:and|vs\.?|versus)\s+[a-z0-9])/i;

const EXPLICIT_NEO_COMMERCE_PATTERN = /\b(?:sell\s+on\s+neo|open\s+a\s+shop|become\s+a\s+seller|browse\s+categories|add\s+product\s*:|show\s+my\s+payouts?|my\s+payouts?|track\s+my\s+order|my\s+neo\s+order|cancel\s+my\s+order|verify\s+my\s+shop|my\s+cart|NEO-\d{8}-[A-Z0-9]+)\b/i;

const HTTPS_URL_PATTERN = /https:\/\/[^\s<>()[\]{}"'`]+/i;

const CONTROL_AND_FORMAT_CHARS = /(?!\u200D)\p{Cf}|[\u2028\u2029]|(?!\n)\p{Cc}/gu;
/** Detects when a WhatsApp message asks for a live public web lookup without hijacking forwarded text or Commerce workflows. */
export function detectWebLookupRequest(input: {
  body?: string;
  commerceEnabled: boolean;
  webLookupEnabled: boolean;
  forwarded?: boolean;
  hasMedia?: boolean;
}): DetectedWebLookupRequest | undefined {
  if ((input.commerceEnabled && !input.webLookupEnabled) || input.forwarded || input.hasMedia) return undefined;
  const raw = input.body?.replace(CONTROL_AND_FORMAT_CHARS, " ").replace(/\s+/g, " ").trim() ?? "";
  if (!raw || raw.length > 1_000) return undefined;
  if (asksAboutWebAccess(raw) || EXPLICIT_NEO_COMMERCE_PATTERN.test(raw)) return undefined;

  const urlMatch = raw.match(HTTPS_URL_PATTERN);
  const extractedUrl = urlMatch?.[0]?.replace(/[.,!?;:]+$/, "");
  const target = webSearchTarget(raw);
  const explicitCommand = Boolean(target);
  const explicit = explicitCommand || Boolean(extractedUrl && (!input.commerceEnabled || input.webLookupEnabled));
  const liveAssistantQuery = !input.commerceEnabled && input.webLookupEnabled && LIVE_ASSISTANT_WEB_QUERY_PATTERN.test(raw);

  if (!explicit && !liveAssistantQuery) return undefined;

  const stripped = target ?? raw;
  const query = Array.from(stripped || raw).slice(0, WEB_LOOKUP_MAX_QUERY_LENGTH).join("").trim();
  if (!query) return undefined;

  return {
    query,
    ...(extractedUrl ? { url: extractedUrl } : {}),
    explicit,
  };
}

/** Firecrawl charges 2 credits for a search of up to 10 results. */
const SEARCH_CREDITS = 2;
const DEFAULT_MONTHLY_CREDITS = 500;
const SEARCH_ACTION = "web_lookup.search";

/**
 * One bounded Firecrawl search. The links-only reply never shows page text or titles. Every attempt is counted before it is sent, which keeps the monthly cap when calls fail or race.
 */
export function createFirecrawlSearchProvider(db: AppDatabase, config: {
  apiKey: string;
  monthlyCredits?: number;
  fetch?: typeof fetch;
}): WebLookupProvider {
  const cap = config.monthlyCredits ?? DEFAULT_MONTHLY_CREDITS;
  const send = config.fetch ?? fetch;

  async function reserve(request: WebLookupRequest): Promise<boolean> {
    const month = `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`;
    return db.withAdvisoryLock("web-lookup-budget", async () => {
      const used = await db.queryOne<{ count: number | string }>(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE action = $1 AND created_at >= $2", [SEARCH_ACTION, month]);
      if ((Number(used?.count ?? 0) + 1) * SEARCH_CREDITS > cap) return false;
      // The query itself is not recorded here: it already sits in the chat history, which erasure covers.
      await insertAuditLogAsync(db, {
        actor: { actorType: "system", actorId: "web-lookup" }, action: SEARCH_ACTION,
        entityType: "web_lookup", entityId: createHash("sha256").update(request.messageEventId).digest("hex"), before: null, after: null,
      });
      return true;
    });
  }

  return {
    name: "firecrawl",
    async lookup(request) {
      if (!request.participantUserId) return { status: "unavailable", reason: "denied" };
      if (request.url) return { status: "unavailable", reason: "link" };
      // Emails and phone, account or ID numbers never leave Neo in a search. Prices and years stay.
      const query = request.query.replace(/\S+@\S+/gu, " ").replace(/\p{Nd}(?:[\s.()+_\/\p{Pd}-]*\p{Nd}){9,}/gu, " ").replace(/\s+/g, " ").trim();
      if (!query) return { status: "unavailable", reason: "empty" };
      if (!await reserve(request)) return { status: "unavailable", reason: "budget" };
      try {
        const response = await send("https://api.firecrawl.dev/v2/search", {
          method: "POST",
          headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ query, limit: WEB_LOOKUP_MAX_SOURCES }),
          redirect: "error",
          signal: AbortSignal.timeout(WEB_LOOKUP_TOTAL_DEADLINE_MS),
        });
        if (!response.ok) return { status: "unavailable", reason: response.status === 429 ? "busy" : "provider_error" };
        const payload = await response.json() as { data?: { web?: Array<{ url?: unknown; title?: unknown; description?: unknown }> } };
        const sources = (payload.data?.web ?? []).flatMap(({ url, title, description }) => typeof url === "string" ? [{
          sourceUrl: url,
          ...(typeof title === "string" ? { title: title.slice(0, 200) } : {}),
          ...(typeof description === "string" ? { snippet: description.slice(0, 500) } : {}),
        }] : []);
        return sources.length ? { status: "ok", query, sources } : { status: "unavailable", reason: "empty" };
      } catch {
        return { status: "unavailable", reason: "provider_error" };
      }
    },
  };
}

export function formatWebLookupUnavailableReply(reason: WebLookupUnavailableReason): string {
  switch (reason) {
    case "unconfigured":
    case "disabled":
      return "I can’t search the web in this chat right now because live web lookup isn’t enabled yet.";
    case "link":
      return "I can search the web, but I can’t open a specific link yet. Tell me what you want to find and I’ll search for it.";
    case "denied":
      return "I couldn’t run that web lookup right now because access was not permitted for this request.";
    case "empty":
      return "I checked the web for that, but I couldn’t find any matching results right now.";
    case "budget":
      return "I’ve used up this month’s web searches, so I can’t check that right now.";
    case "busy":
    case "timeout":
    case "provider_error":
      return "I couldn’t reach the web right now to check that. Please try again in a moment.";
  }
}

function verifiedSourceUrls(sources: readonly WebLookupSource[]): string[] {
  const urls: string[] = [];
  for (const source of sources) {
    if (urls.length >= WEB_LOOKUP_MAX_SOURCES) break;
    const parsed = URL.parse(source.sourceUrl);
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) continue;
    if (!urls.includes(parsed.href)) urls.push(parsed.href);
  }
  return urls;
}

async function withinDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("deadline")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs a bounded web lookup and replies with the links found, or says honestly why it could not. */
export async function composeWebLookupReply(input: {
  provider?: WebLookupProvider;
  webLookupEnabled: boolean;
  request: WebLookupRequest;
}): Promise<WebLookupReplyResult> {
  if (!input.webLookupEnabled || !input.provider) {
    return {
      body: formatWebLookupUnavailableReply("unconfigured"),
      source: "unavailable",
      reason: "unconfigured",
      sourceUrls: [],
    };
  }
  const startedAt = performance.now();
  let lookupResult: WebLookupResult;
  try {
    lookupResult = await withinDeadline(input.provider.lookup(input.request), WEB_LOOKUP_TOTAL_DEADLINE_MS + 1_000);
  } catch {
    return {
      body: formatWebLookupUnavailableReply("timeout"),
      source: "unavailable",
      reason: "timeout",
      sourceUrls: [],
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }
  if (lookupResult.status !== "ok") {
    return {
      body: formatWebLookupUnavailableReply(lookupResult.reason),
      source: "unavailable",
      reason: lookupResult.reason,
      sourceUrls: [],
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  const urls = verifiedSourceUrls(lookupResult.sources);
  if (!urls.length) {
    return {
      body: formatWebLookupUnavailableReply("empty"),
      source: "unavailable",
      reason: "empty",
      sourceUrls: [],
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  // Only links: a retrieved sentence is untrusted, whoever selects it.
  return {
    body: ["Here’s what I found on the web. Open a link to check the details.", ...urls.map((url) => `• ${url}`)].join("\n"),
    source: "sources",
    sourceUrls: urls,
    latencyMs: Math.round(performance.now() - startedAt),
  };
}
