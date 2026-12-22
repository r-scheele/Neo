# Engineering plan 0632 · Bounded Firecrawl reads

Part of [#632](https://github.com/r-scheele/Neo/issues/632). Builds on the [design spec](DESIGN-SPEC-0632-firecrawl-reads.md).

## Storage and execution

- Migration 183 adds one PostgreSQL table scoped to a workspace and a published provider revision. Each row links a server-issued task and acquisition key to an input digest, conservative credit and page holds, observed usage, job ID, cursor, lifecycle state and expiry.
- Serialize reservation and enqueue in one transaction. Reuse the platform outbox with opaque IDs for execution and expiry. Commit the starting marker before network I/O. A reclaimed start with no job reference is unknown. A known job resumes with GET, and cursor, counters and projected results commit together before a deferral.
- Keep content and public request inputs for at most 15 minutes of serving time. An outbox cleanup clears them at expiry, or on recovery if the worker is down. Workspace deletion cascades. The adapter accepts only workspace-owned public-source jobs, with no participant ID, participant-derived query or personal profile field. Source policy revocation prevents access and clears the cached content. Metadata without content is retained with the workspace for quota and duplicate reconciliation.
- A server-owned context resolver supplies active policy, task, approved source rules and cost limits. A versioned registry revision binds the provider and operation. Do not add a public endpoint, runtime key setting or an activating registration. The worker is disabled by default. #633 supplies a reviewed caller. #694 qualifies the production resolver, provider controls and usage before any live enablement.

## Failure and verification

- On 403, stop. A 429 may defer a status GET by a bounded Retry-After. Never retransmit a paid POST. Known final usage settles even when content fails validation. Missing usage retains the hold. Unknown starts require operator/provider reconciliation outside the automatic acquisition path.
- Verify all six operations against a port-0 synthetic TLS server. Run PostgreSQL 17 checks in the issue database for idempotency, crash recovery, isolated cache and workspaces, shared caps, expiration and revocation. Test oversize, timeout, redirect, bad cursor, schema invalidity and redaction. Run typecheck, documentation validation and diff checks.
- Keep rollback forward-only. Remove the worker/caller and leave the additive table intact for reconciliation. Drain expiry work or clear expired request and output columns before retiring the worker.
