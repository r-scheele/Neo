# DESIGN-SPEC-0499 · Versioned provider capability contracts

**Tracking issue** [#499](https://github.com/r-scheele/Neo/issues/499)

**Path** Spec and implementation. Platform Core in `@neo/api`.

## Scope

Provider conformance extends the #94 descriptor with common value and evidence schemas. Domain owners supply typed input/output codecs, permissions, effect class, policy and idempotency semantics. `defineDomainToolRegistration` projects the descriptor into existing tools. Read and prepare project as reads and may only perform non-mutating provider work. External communication, consequential and financial operations project as actions.

The qualified name is the existing domain tool name, independent of the deployment readiness `CapabilityId` in `capabilities.ts`. #500 stores the qualified name and version. #94 owns scoped discovery. #539 owns selection and fallback. #102 owns spending and must decide delegated grant semantics. #103 owns verified recipient terms, which fit in the reviewed operation parameters. Provider migration, domain pricing rules, new persistence and replacing production handlers are outside this change.

## Versions and values

Register each contract by canonical qualified name and exact version. The #500 registry calls the read-only `directory.pinned({ id, version })` lookup. A missing pair raises `CapabilityContractNotFoundError`. It never falls through to another version. A qualified alias resolves one hop to an existing canonical tool in the same domain. Aliases cannot shadow a canonical name or target another alias. Resolve aliases before preparing work and persist the canonical name. Keep prior tool projections, codec and delivery bindings available by the same pinned version for review, delivery and reconciliation. Reject duplicate definitions for a version. Use no migration or negotiation of an approved payload. `domain-versioning.ts` remains available for artifacts whose owners explicitly support migration.

A known charge is a safe integer in ISO currency minor units. The adapter converts decimal provider values using the currency exponent in Node ICU, exposed by `Intl.NumberFormat`. No rounding or inferred zero. Missing data uses explicit unknown or unsupported values. A quote has a target, revision, immutable reference, total, expiry, observation time and freshness window. Quote-dependent consequential actions require known total, currency, expiry and freshness. Financial actions always require a quote. Use the server clock at review, claim and dispatch. Approval expires at the earliest of its own expiry, quote expiry and freshness deadline. Address and coverage use references with explicit unknown coverage. Time-sensitive facts carry an ISO instant and IANA zone.

## Approval, dispatch and recovery

The mandatory confirmation payload holds tenant, actor, subject, session, purpose, target and connection generation, canonical capability and version, adapter and policy versions, permissions, exact parameters, revision, idempotency key and explicit quote terms or absence. Undefined and non-JSON values are rejected before projection into the payload. The existing digest covers the envelope. Confirm and dispatch rebuild and compare it. Domain policy rechecks current grants, evidence and authoritative revision. Reusing an idempotency key for different tenant, terms or command is refused.

The durable queue enables fenced dispatch by command type. Existing types keep their current handlers. An opted-in worker renews a live lease during long work. A command only orders opted-in work against related aggregates in the same tenant and domain. Before the marker, only an explicit retryable pre-dispatch error can schedule a retry.

Claim confirmation, enqueue the dedicated `neo_provider_capability` command, and record the queued result on the confirmation in one transaction. The outbox keeps the canonical capability, pinned version, target and confirmation ID. Under the current fenced lease, the handler verifies the approval and records a dispatch-start marker in the existing `outbox_commands.response_json`. The marker commits before the first provider call. Existing `provider_reference` stores a validated acknowledgement or receipt reference for that attempt. A worker reclaiming a marked lease sends it to the existing `reconciling` state without invoking the adapter. Settlement failures after the marker also reconcile. No migration is required.

An acknowledgement proves dispatch only. An authoritative receipt requires a separate read-only verifier and must match the stored attempt, tenant, target, connection generation, version and original idempotency key. With a lost reply and no reference, the domain can look up the original attempt read-only by its approved idempotency key, then attach the verified reference. Without evidence the command stays unresolved. Reconciliation requires scoped evidence for success or failure. Generic replay always refuses contract commands. An earlier version must remain deployed until its outstanding commands settle.

| Error | Dispatch state | Retry and next step |
| --- | --- | --- |
| Unsupported | Unsent | Select a supported operation through policy. |
| Invalid | Unsent | Correct the input. Malformed post-dispatch evidence is uncertain. |
| Not eligible | Unsent | Recheck provider eligibility. |
| Stale | Unsent | Obtain fresh terms and review again. |
| Partial | Unsent or read incomplete | Show known facts and obtain missing data. A possibly sent action is uncertain. |
| Rate limited | Unsent when proven | Retry reads with backoff. An action needs fresh policy and explicit retry authority. |
| Policy denied | Unsent | Stop and report the applicable policy refusal. |
| Retryable pre-dispatch | Unsent when proven | Retry reads with backoff. An action needs explicit retry authority and a fresh policy check. |
| Uncertain outcome | Sent or unknown | No resend. Verify the original attempt or escalate. |

## Checked assumptions and alternatives

The outbox already persists response, provider reference, lease and reconciliation state, and the confirmation API participates in an outer database transaction. Programme messaging already uses a committed dispatch marker and a fenced claim. A separate attempt table would duplicate that durable state. Provider-side idempotency alone cannot prove the outcome after a lost reply or justify another call. A standalone confirmation claim could strand an approval without a queue row.

## Build plan

| Acceptance | Check |
| --- | --- |
| Canonical units, policy and evidence | Run the shared kit against two synthetic adapters and intentionally broken mappings. Count fake transport reads and writes and compare actual normalized values, failures and receipts. |
| Version compatibility | Compile canonical names and a qualified alias, reject collisions and chaining, resolve old and new pinned bindings, and reject duplicate version definitions. |
| Approval | Run projected reads and actions on PostgreSQL 17. Refuse changed tenant, target, adapter, generation, permission, revision, key, parameters and quote terms. Race the approval and prove the outbox row commits with the claim. |
| Recovery | Stop the worker after the provider records the effect and before settlement. Expire the lease and run a second worker. Assert one transport call, one reconciling command, refusal of generic replay and evidence-free failure, then settle the original verified receipt. |
