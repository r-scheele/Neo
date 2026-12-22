# Design spec 0632 · Bounded Firecrawl reads

Part of [#632](https://github.com/r-scheele/Neo/issues/632).

## Decision

Expose an internal typed read contract for search, map, scrape, structured scrape, crawl and batch scrape. Use Firecrawl's documented v2 HTTP API through Neo's guarded HTTPS client (#758). The [adoption register](../neo-core/OPEN-SOURCE-ADOPTION-REGISTER.md#firecrawl-hosted-api-through-neos-own-client) records SDK retransmissions Neo cannot disable. FC-1 permits one POST per acquisition; only status GETs have automatic retries. No dependency or Firecrawl AGPL server code is adopted.

Pin the published provider revision from #500, resolve policy and task context on the server and recheck them before returning a cache hit, submitting a read or polling. Use exact public hosts and reviewed path prefixes, HTTPS only. Search and map return URL candidates, without page content or automatic follows. Reject changed scrape destinations, disallowed crawl/batch results, TLS failures and access denial. Send basic proxy options, no actions, no sessions, no credentials for source sites, no PDF parsing or provider cache, and keep crawler robots checks enabled.

Neo can enforce policy on what it sends, and on returned URLs and evidence. It cannot control or observe the vendor's internal requests. #694 must qualify source redirects, robots and access restrictions, retention, commercial permission and per-operation usage reporting before activation. Scrape and map do not document a total credit field. Missing or unverifiable usage fails closed and retains the reservation. The runtime ships disabled with no live credential or endpoint use.

## State and limits

Before enqueueing, validate source, path, request bytes, time, pages, depth, results and operation entitlement. A PostgreSQL transaction serializes reservations for task, workspace, provider and operation ceilings. Held reservations count against caps until reported usage settles them. Unknown starts stay pending for reconciliation, without creating a second provider job. Record an accepted job ID before polling. Pin pagination to the same provider origin and job route, with bounded pages, bytes, elapsed time and status requests.

Evidence includes source and final URL, provider reference, receipt/freshness times, schema revision and retrieval state. Retain only projected, explicitly untrusted output. Structured results require strict schema validation and source evidence. Failed or partial output cannot pass as complete. Cache across authorized requests only within the same workspace, method, request, schema, configuration, provider revision and policy scope. Cache hits preserve the original observation time and consume zero additional credits.

## Build plan

1. Use migration 183 for acquisition, credit/page holds and short-lived evidence. Existing model metering counts tokens, and the durable queue does not provide expiring evidence storage. Keep queue payloads to opaque acquisition IDs.
2. Implement fail-closed transport and durable worker handler. Verify all operations and refusal paths with synthetic HTTPS and PostgreSQL 17. Cover FC-1, 429, timeout, schema failure, partial/paginated jobs, restart, duplicate and concurrent submissions, stale/revoked evidence and redacted failures.

#529 owns browser sessions and writes, #633 owns watches and their caller, #693 owns replacement evaluation, and #694 owns provider qualification and permission.
