# Bounded public reads

[#632](https://github.com/r-scheele/Neo/issues/632) provides an internal read service and a durable outbox handler. Default workers refuse acquisition commands and clear expired evidence. Even with an injected resolver, acquisitions require a synthetic `.test` provider origin and the local or test environment.

## Recovery and cost

- A known crawl or batch job resumes through its stored outbox command and cursor. The worker sends a paid POST once. An uncertain start keeps an active hold and an opaque acquisition ID for reconciliation. Search query text, result content and cursors are cleared from an unknown acquisition. Source addresses, the submission time, operation and any provider job ID are available to operators until settlement or erasure.
- The internal `createFirecrawlSettlement` service accepts a current super-admin session. Use `list` for open holds and audited `inspect` for reconciliation details. Verify the original charge in provider records before using `settle`. Charges above the reservation require explicit `confirmOverageCredits` matching the verified amount. Use version-checked `correct` to amend an operator settlement in its original booking month. Audits contain amounts and opaque IDs. Erased participant addresses require full reserved cost. Workspace deletion removes acquisition details and leaves the provider's anonymous held total. Use `listDetached` to find that total and `bookDetached` to record the exact outstanding amount.
- Neo uses UTC calendar months for task, workspace, operation and provider credit caps. Outstanding holds carry into the next month and book in the month of settlement. Provider billing may renew on another day. Measured credits come from the provider's total. Where the API does not report a total, the documented fixed price for the approved options is recorded as estimated. Missing tariff approval stops the request. The policy must qualify standard-rate sources because third-party routing and unusual document types can have different rates. [Firecrawl billing](https://docs.firecrawl.dev/billing)
- Evidence is unavailable after 15 minutes. Due outbox expiry commands clear content and cursors, and settled detail is pruned after 30 days. Workspace deletion cascades scoped rows. Provider-level totals survive without workspace data. Cache hits preserve the original evidence expiry, and the workspace has a monthly cache-hit limit.
- Crawl runs check the provider's errors endpoint once before reporting complete results. A failed or indeterminate error check yields partial evidence and cannot populate the cache. The vendor's endpoint can omit some classes of internal failure. [Get Crawl Errors](https://docs.firecrawl.dev/api-reference/endpoint/crawl-get-errors)

## Activation gates

[#633](https://github.com/r-scheele/Neo/issues/633) owns watch state and the reviewed caller. Resolve workspace, task, participant ownership where applicable, public input and source policy on the server. Public source output remains untrusted. Search and map return candidates and do not schedule further reads.

[#694](https://github.com/r-scheele/Neo/issues/694) owns commercial permission, production credential binding, vendor robots and redirect controls, retention, and measured charges. The HTTPS guard controls Neo's request to Firecrawl. Qualification must cover the vendor's separate request to the source site. [#529](https://github.com/r-scheele/Neo/issues/529) owns sessions and writes. [#693](https://github.com/r-scheele/Neo/issues/693) owns replacement evaluation.


## Local bounded read path (#810)

The route decision for [#693](https://github.com/r-scheele/Neo/issues/693) is to read official feeds and permitted static pages locally first, and only use a hosted provider where an observed coverage or reliability gap justifies it after the commercial gate in [#694](https://github.com/r-scheele/Neo/issues/694). The local path is implemented in `platform/neo-api/src/neo-core/public-read.ts` and does not call Firecrawl or any other provider. HTML and feed XML are parsed by a strict linear bounded scanner internal to that module; the only runtime decoder dependency is `entities` 8.1.0 (BSD-2-Clause, zero transitive dependencies).

| Route | What it covers | Provider fee | Evidence / gate |
| --- | --- | --- | --- |
| Official APIs, RSS 2.0, Atom 1.0 and JSON Feed 1.1 | Published structured sources | $0 provider fee | `public-read.ts` `readFeed`; local fixtures in `test/public-read.test.ts` |
| Direct bounded HTTPS page read | Permitted static HTML (`text/html`, `application/xhtml+xml`) | $0 provider fee | `readPage` through the #758 guarded client; conditional reads, bounded fields and fingerprints; local TLS fixtures |
| Isolated browser rendering | JavaScript-rendered or interactive pages | Not a free path; own worker cost | #171 / #529; not part of #810 |
| Hosted Firecrawl | Managed discovery/crawl fallback where permitted | Paid; commercial permission unconfirmed | #694 remains a hard gate; no live call in #810; SDK avoided (redirect/repeat risk) |

The local reader never renders JavaScript, follows redirects, uses cookies/authentication or bypasses a denial. A `401` or `403` returns `denied` with no fallback; `429` returns a bounded `retryAfterMs` without retrying; redirects, non-allowed hosts, IP literals, credentials, non-default ports, private DNS answers and oversized bodies fail before an unsafe effect. It returns bounded untrusted fields (`canonicalUrl`, `title`, `description`, `text`, same-policy `links`, bounded `jsonLd`) and `fetchedAt`/`ETag`/`Last-Modified`/`contentHash` so callers can reuse unchanged reads. Feed XML is validated by a strict internal scanner (no `DOCTYPE`, entity declarations or external references; bounded depth, element/attribute counts and entries) before normalisation. HTML parsing uses one linear bounded scanner (`scanHtml`) that enforces element/depth/attribute caps while scanning and fails closed on malformed markup; inert template and raw-text content is never extracted and bypass/malformed fixtures cover these paths.

**Fixture evidence (2026-12-23, Node 24.16.0, no live network):**

- `cd platform/neo-api && node --test --test-concurrency=1 --import tsx --test-reporter=spec test/public-read.test.ts` — All focused fixture tests pass on Node 24.16.0 (exact count and run log in the #810 evidence; local TLS doubles only). It covers bounded page extraction, conditional `304` preservation, stable/changeable fingerprints, denial/rate-limit/redirect/unsolicited-304/server-failure classification with one request, policy/DNS/oversize refusal, policy snapshotting, JSON-LD prototype safety/depth, HTML/template nesting and element bounds, malformed markup, Unicode/comments/raw-tag input, and RSS/Atom/JSON Feed fixtures, XML entity safety, malformed/oversized feeds and XML element-flood limits.
- `cd platform/neo-api && node --test --test-concurrency=1 --import tsx --test-reporter=spec test/guarded-https.test.ts` — the #758 guard suite includes the new bodyless `304` conditional-response case; the existing checkout-flow test that needs PostgreSQL is exercised by the full suite.
- `npm audit --omit=dev --audit-level=high` in `platform/neo-api` — 0 vulnerabilities. The initially tried Cheerio 1.2.0 dependency was rejected after audit showed 8 high and 1 moderate advisories with no non-breaking fix; `node-html-parser` 9.0.22 was also rejected after independent reviews found tokenizer/scanner divergence and quadratic malformed-input CPU; the candidate uses an internal linear bounded parser plus `entities` 8.1.0 (BSD-2-Clause, no transitive dependencies; adoption register).

**Costs:** the local path has no per-read provider fee. Local fixture pass counts and run times are recorded in the #810 evidence logs; production p50/p95 latency and CPU per page are **not yet measured** and must be recorded during a synthetic benchmark before a rollout. Hosted Firecrawl pricing/terms were not re-verified in this slice and remain blocked by #694; direct HTTP must not be used to circumvent a source's refusal or terms.

**Follow-up wiring (do not duplicate in this slice):**

- #633 watch routing: call `createPublicReader` only for approved source hosts after #688 source-rights approval, persist `fetchedAt`, `etag`, `lastModified` and `contentHash`, and make conditional requests instead of repeated full reads.
- #523 shared public discovery: reuse normalised feed/page results with canonical URL and content fingerprint; keep customer-specific profiles, CVs and application data separate; schedule source refreshes rather than per-customer crawls.
- #694: keep hosted Firecrawl disabled outside qualified synthetic/local gates until commercial permission, retention and measured charges are approved.
