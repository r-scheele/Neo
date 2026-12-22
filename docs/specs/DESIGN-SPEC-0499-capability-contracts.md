# DESIGN-SPEC-0499 · Versioned provider capability contracts

**Tracking issue** [#499](https://github.com/r-scheele/Neo/issues/499)
**Path** Spec and implementation
**Surface** Platform Core in `@neo/api`

## Decision

A provider operation declares the exact qualified tool name and contract version it implements. A reviewed contract owns input and output validation, required permissions and the effect class. The adapter translates provider data into those types. The Platform Core tool registration projects each contract into a read or action. Read and prepare contracts cannot dispatch a consequential effect. External communication, consequential and financial contracts require the existing one-time confirmation.

Keep old contracts keyed by qualified name and version. A new incompatible contract gets a new version. Deployment includes both versions while old work is pinned. An explicit qualified alias resolves to the same tool at the requested version. Registry #500 stores the qualified name and version. Domain owners supply schemas and policy. #94 owns scoped tool discovery, #539 owns provider selection, and #102/#103 own spending and recipient authority.

## Values and evidence

Use safe integers in currency minor units and ISO currency codes. Carry an explicit unknown or unsupported value where a provider cannot establish a fact. A quote carries its currency, expiry, observation time, freshness window and immutable source reference with target and revision. Address and coverage are scoped references, with unknown coverage explicit. Time-sensitive facts carry an ISO instant and IANA zone. Adapters return validated canonical results and stable error codes. Raw provider responses, metadata, exceptions and credentials stay inside the adapter.

## Review, dispatch and recovery

The existing confirmation digest binds the tenant, actor, subject, session, purpose, exact target, contract, parameters, revision, required permissions and idempotency key. Policy runs on server-resolved authority before review and again at dispatch. The domain policy verifies live grants, authoritative quote evidence and financial terms at that boundary. A rejected or expired request reaches zero provider calls.

An outbound acknowledgement only proves dispatch. An authoritative result also needs matching receipt evidence for the original target, revision and idempotency key. A lost reply, invalid receipt or a crash after the durable confirmation claim produces an uncertain outcome. The original work moves to the existing outbox reconciliation state and retains its target, idempotency key and any known provider reference. A new worker may read the recorded result. It cannot reuse the claim to dispatch again. Domain-owned read-only reconciliation verifies the original reference before a final outcome. Only a proven pre-dispatch failure is safe to consider for retry.

No migration. Existing Commerce and Homes delivery paths retain their versioned registrations during provider-by-provider adoption. Reverting this change needs no schema rollback. A worker must retain the pinned contract until outstanding work has drained or been reconciled.

## Build plan

| Acceptance | Check |
| --- | --- |
| Typed units, errors, evidence and scope | Shared conformance kit with two synthetic adapters using different currencies and error shapes, including mismatched evidence, wrong units, stale quotes and revoked authority. |
| Stable names and pinned versions | Compile existing Commerce tools, compile an alias, resolve a pinned older contract, and reject duplicate definitions at the same version. |
| Approval and external effects | Run projected reads and actions through the existing runtime with PostgreSQL 17. Try changed parameters, actor, revision, key and permissions. Race the same approval. |
| Recovery | Persist an uncertain attempt in the existing outbox, check a later worker cannot resend it, and verify recovery against the original provider evidence. |
