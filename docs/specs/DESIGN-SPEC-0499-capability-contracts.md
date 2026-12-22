# DESIGN-SPEC-0499 · Versioned provider capability contracts

**Tracking issue** [#499](https://github.com/r-scheele/Neo/issues/499)

**Path** Spec and implementation. Platform Core in `@neo/api`.

## Scope

Provider conformance extends the #94 descriptor with common value and evidence schemas. Domain owners supply typed input/output codecs, permissions, effect class, policy and idempotency semantics. `defineDomainToolRegistration` projects the descriptor into existing tools. Read and prepare project as reads and may only perform non-mutating provider work. External communication, consequential and financial operations project as actions.

The qualified name is the existing domain tool name, independent of the deployment readiness `CapabilityId` in `capabilities.ts`. #500 stores the qualified name and version. #94 owns scoped discovery. #539 owns selection and fallback. #102 owns spending and must decide delegated grant semantics. #103 owns verified recipient terms, which fit in the reviewed operation parameters. Provider migration, domain pricing rules, new persistence and replacing production handlers are outside this change. No production provider or route uses the capability boundary yet. This change adds an opt-in policy to the existing shared queue.

## Versions and values

Register each contract by canonical qualified name and exact version. The #500 registry calls the read-only `directory.pinned({ id, version })` lookup. A missing pair raises `CapabilityContractNotFoundError`. It never falls through to another version. A qualified alias resolves one hop to an existing canonical tool in the same domain. Aliases cannot shadow a canonical name or target another alias. Resolve aliases before preparing work and persist the canonical name. Keep prior tool projections and codecs available by exact version. Dispatch and reconciliation pin the qualified name, contract version, target, adapter version and connection generation. Different providers can implement the same version. Keep old bindings available for reconciliation through generation changes; only current grants allow new dispatch. Reject duplicate definitions for a version. Use no migration or negotiation of an approved payload. `domain-versioning.ts` remains available for artifacts whose owners explicitly support migration.

A known charge is a safe integer in ISO currency minor units. The adapter converts decimal provider values using the currency exponent in Node ICU, exposed by `Intl.NumberFormat`. No rounding or inferred zero. Missing data uses explicit unknown or unsupported values. A quote has a target, revision, immutable reference, total, expiry, observation time and freshness window. Quote-dependent consequential actions require known total, currency, expiry and freshness. Financial actions always require a quote. Use the server clock at review, claim and dispatch. Approval expires at the earliest of its own expiry, quote expiry and freshness deadline. Address and coverage use references with explicit unknown coverage. Time-sensitive facts carry an ISO instant and IANA zone.

## Approval, dispatch and recovery

The mandatory confirmation payload holds tenant, actor, subject, session, purpose, target and connection generation, canonical capability and version, adapter and policy versions, permissions, exact parameters, revision, idempotency key and explicit quote terms or absence. Undefined and non-JSON values are rejected before projection into the payload. The existing digest covers the envelope and effective approval expiry. Confirm and dispatch recompute the payload digest, and verify the event digest after claim. Domain policy rechecks current grants, evidence and authoritative revision. The outbox key is scoped to tenant and domain. Reusing the key for different terms in the same scope is refused.

The durable queue enables fenced dispatch by command type. Existing types keep their current handlers. An opted-in worker renews only its own live dispatch lease and only through the recorded dispatch deadline. The capability worker yields at the deadline even when the transport hangs. A command only orders opted-in work against related aggregates in the same tenant and domain. Before the marker, known transient PostgreSQL errors and explicitly retryable policy refusals can schedule a retry within the attempt limit. A terminal pre-marker failure releases ordering for later approved work.

Claim confirmation, enqueue the dedicated `neo_provider_capability` command, and record the queued result on the confirmation in one transaction. The outbox keeps the canonical capability, pinned version, target and confirmation ID. Under the current fenced lease, the handler verifies the approval and records a dispatch-start marker in the existing `outbox_commands.response_json`. The marker commits before the first provider call. Existing `provider_reference` stores an acknowledgement or a scoped receipt reference before additional verification. A late reply can fill an empty reference only when its original marker still identifies the attempt and erasure has not run. A worker reclaiming a marked lease sends it to the existing `reconciling` state without invoking the adapter. Settlement failures after the marker also reconcile. No migration is required.

An acknowledgement proves dispatch only. An authoritative receipt requires a separate read-only verifier and must match the stored attempt, tenant, target, connection generation, version and original idempotency key. With a lost reply and no reference, the domain can look up the original attempt read-only by its approved idempotency key, then attach the verified reference. Without evidence the command stays unresolved and blocks related work. Reconciliation requires scoped evidence for success, failure or proof the original attempt was never received. Verified non-receipt observed at or after the deadline, without a conflicting reference, releases ordering and writes an audit event. Generic replay always refuses contract commands. An earlier version must remain deployed until its outstanding commands settle.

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

## Erasure

The Homes participant deletion hook clears the linked confirmation payload and identifiers, the outbox payload and identifiers, and stored provider references and responses. Unsent work is cancelled. Marked unresolved work retains only a non-personal dispatch marker with an unknown outcome, detached from participant ordering. Verification returns an erased and unknown result without looking up personal data.

Commerce bindings remain disabled until the Commerce participant erasure hook resolves approval actor and subject links, scrubs the linked confirmation and outbox rows before severing those links, and retains the same redacted dispatch fact. Personal bindings remain disabled until canonical account privacy fulfilment performs the equivalent sweep for owned personal capability approvals and outbox work. Platform-owned workspace and Homes bindings use their explicit owner classification.

## Checked assumptions and alternatives

The outbox already persists response, provider reference, lease and reconciliation state, and the confirmation API participates in an outer database transaction. Programme messaging already uses a committed dispatch marker and a fenced claim. A separate attempt table would duplicate that durable state. Provider-side idempotency alone cannot prove the outcome after a lost reply or justify another call. A standalone confirmation claim could strand an approval without a queue row.

## Build plan

| Acceptance | Check |
| --- | --- |
| Canonical units, policy and evidence | Run the shared kit against two synthetic adapters and intentionally broken mappings. Count fake transport reads and writes and compare actual normalized values, failures and receipts. |
| Version compatibility | Compile canonical names and a qualified alias, reject collisions and chaining, resolve old and new pinned bindings, and reject duplicate version definitions. |
| Approval | Run projected reads and actions on PostgreSQL 17. Refuse changed tenant, target, adapter, generation, permission, revision, key, parameters and quote terms. Race the approval and prove the outbox row commits with the claim. |
| Recovery | Stop the worker after the provider records the effect and before settlement. Expire the lease and run a second worker. Assert one transport call, one reconciling command, refusal of generic replay and evidence-free failure, then settle the original verified receipt. Verify pre-dispatch failures release ordering, evidence-backed non-receipt, deadline-bounded renewal, and Homes erasure. |
