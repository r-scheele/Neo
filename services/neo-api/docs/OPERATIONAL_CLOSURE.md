# Exact-target operational closure

Operational closure is a read-only release and activation decision. It does not run a provider canary, record certification, resolve a case, approve a closed-beta scope, enable a capability, deploy code, or move money.

`src/operational-closure.ts` evaluates already-reviewed evidence for one exact current target per enabled capability. Missing evidence is a blocker, not an implied pass.

## Required evidence

The integration layer must construct `neo-operational-closure-input-v1` from independent authoritative sources:

| Input | Authoritative source |
|---|---|
| Enabled capabilities | Current deployed feature flags, kill switches, and selected provider configuration |
| Exact target | `providerCertificationTargetsFromEnv` for the deployed environment |
| Certification | Immutable provider-certification run, checks, expiry, and revocation records |
| Closed-beta approval | Protected approval record bound to the exact target hash and a hashed allowlisted scope |
| Critical cases | One complete, fresh snapshot combining financial reconciliation and operations convergence |
| Device subjects | Current Flow, interactive-message, or product-card contract digest selected for activation |
| Device observations | Reviewed physical-device records bound to the exact target, subject digest, platform, client, and expiry |

Do not derive the expected target from the certification, approval, or device artifact being evaluated. Derive it from the deployed configuration and compare the evidence to it.

The evaluator accepts no waiver, override, manual-pass, or partial-success field. Unknown fields fail strict schema validation.

The input inventory must contain exactly one entry for each of Neo's eight provider capabilities. Disabled capabilities remain explicit with `enabled: false`; omitting one makes the entire snapshot incomplete. Only enabled entries require approval, certification, and applicable device evidence.

## Certification boundary

Every enabled target must:

- use a real provider rather than `disabled`, `manual`, `mock`, or `mock-hosted`;
- have a non-`unversioned` credential label;
- match the exact environment, capability, provider, adapter version, credential version, and callback URL;
- have a passed, unrevoked, unexpired certification completed in the last 30 days;
- keep certification expiry after completion and within the existing 90-day maximum;
- contain each applicable passed check exactly once and no inapplicable checks.

WhatsApp, Meta catalogue, payment, refund, logistics, and payout use the complete twelve-check provider matrix. Identity and object storage use their applicable eight-check matrix. This retains the existing provider-certification contract for credential validation/rotation, callback handling where applicable, duplicates, timeouts, retries, ambiguity, reconciliation where applicable, outages, recovery, and rollback.

Deterministic tests prove this evaluator. They do not create operational evidence or certify a provider.

## Critical-case boundary

Qualification needs a case snapshot no more than 15 minutes old that proves both sources were queried:

- `financial-reconciliation`
- `operations-convergence`

An unresolved critical case for the capability, or a global critical case, blocks that enabled target. A missing, stale, future-dated, cross-environment, or incomplete snapshot blocks the complete decision.

The snapshot's `complete: true` assertion must come from a protected integration that actually queried both sources. A caller must not synthesize an empty case list when either source is unavailable.

## Closed-beta boundary

Each enabled capability needs one current protected approval with:

- `mode: closed_beta`;
- the exact target hash from `operationalClosureTargetSha256`;
- a SHA-256 digest of the approved allowlisted scope;
- approval and expiry timestamps;
- reviewer and source references;
- no revocation.

This authorizes only that target and hashed scope. It is not public-launch approval.

## Physical-device boundary

Current fixed device requirements are:

| Capability | Required subject | Platforms |
|---|---|---|
| WhatsApp | `buyer_checkout_flow_rendering` | Android and iOS |
| WhatsApp | `whatsapp_message_delivery` | Android and iOS |
| Meta catalogue | `meta_product_card_rendering` | Android and iOS |

Each observation must be passed, reviewed, unrevoked, unexpired, no older than 30 days, and bound to both the exact target hash and current subject digest. Web previews, provider acceptance responses, local screenshots, and observations copied from an older Flow, message contract, product card, credential, or callback target do not qualify.

Other capabilities currently have no fixed device requirement. Adding one is a source change with tests; callers cannot silently add or remove requirements.

## Conservative snapshot

`evaluateOperationalClosure` returns `neo-operational-closure-snapshot-v1` with:

- the environment and evaluation time;
- enabled and qualified counts;
- per-capability status and blocker codes;
- provider name, exact-target SHA-256, certification ID/expiry, allowlist expiry, and device requirement names.

It deliberately omits credential labels, callback URLs, reviewer identities, source references, device-model identifiers, and raw drill/case evidence. This makes it suitable for a protected control-plane or public-safe projection after the integration owner reviews the exposed fields.

`qualified: true` means only that the supplied authoritative snapshots satisfy this software policy at evaluation time. Activation must still remain one-target, closed-beta, kill-switch protected, and auditable.

## Current integration gaps

This repository slice adds only the pure evaluator and deterministic tests. It does not claim that any current production target qualifies.

Before it can gate activation, the integration owner must:

1. derive enabled targets from the deployed configuration;
2. map immutable provider-certification rows into the strict evidence shape;
3. produce a complete fresh case snapshot from both required case systems;
4. add or connect a protected exact-target closed-beta approval record;
5. add or connect durable reviewed physical-device evidence;
6. expose only the conservative snapshot;
7. make a false or unavailable evaluation block the dependent activation;
8. preserve the existing kill switches, callback ingestion, polling, reconciliation, and cleanup paths during rollback.

Until those sources exist and contain reviewed current evidence, the correct operational-closure result is blocked.
