# Engineering plan 0632 · Bounded Firecrawl reads

Part of [#632](https://github.com/r-scheele/Neo/issues/632). Builds on the [design spec](DESIGN-SPEC-0632-firecrawl-reads.md).

## Storage and execution

- Migration 183 adds acquisitions and indexed credit buckets. A transaction reserves the provider, workspace, task and operation amounts before enqueueing. Monthly buckets book settled credits, while a persistent bucket carries holds across months. Provider-only totals survive workspace deletion. A deleted workspace leaves an anonymous held amount for full-cost booking.
- Use the platform outbox with opaque IDs. Commit the starting marker before sending once. Resume known jobs with bounded status GETs. Check crawl errors before releasing complete evidence.
- Clear request content and evidence after 15 minutes. Keep settled duplicate markers for 30 days and purge them through the outbox. Limit cache hits per workspace/month. Retain only the source address and minimal operator reconciliation fields for unresolved starts. Participant erasure clears source details. Workspace deletion cascades scoped data.
- Require a current super-admin session for settlement and audit only credits and an opaque receipt. No activating registration or public endpoint. #633 supplies a reviewed caller and #694 qualifies the live provider.

- Take participant or operator locks before workspace locks, then reserve or book detached amounts under a provider `FOR NO KEY UPDATE` lock. Finish, settle, erase and delete take acquisition rows before credit buckets, standing before monthly and provider before scoped. Provider foreign-key checks use compatible key-share locks.

## Failure and verification

- On 403, stop. A 429 may defer a status GET by a bounded Retry-After. Never retransmit a paid POST. Known final usage settles even when content fails validation. Use the documented fixed rate when available and label it estimated. Unknown costs defer to operator reconciliation. An errors-endpoint failure leaves crawl completeness unknown and prevents caching.
- Read a bounded refusal body and release only a documented zero-charge refusal without a job ID. A documented no-document scrape timeout books estimated zero. Keep an ambiguous hold and any verified job ID.

- Verify all six operations against a port-0 synthetic TLS server. Run PostgreSQL 17 checks in the issue database for idempotency, crash recovery, isolated cache and workspaces, shared caps, expiration and revocation. Test oversize, timeout, redirect, bad cursor, schema invalidity and redaction. Run typecheck, documentation validation and diff checks.
- Keep rollback forward-only. Remove the worker/caller and leave the additive table intact for reconciliation. Drain expiry work or clear expired request and output columns before retiring the worker.
