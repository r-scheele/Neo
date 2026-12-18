# 7. How to extend Neo safely

A Neo feature is complete only when the user journey, domain authority, conversation contract, failure recovery, evidence, and documentation agree.

## Start with the outcome

Write one sentence describing what the person can finish.

Good:

> A verified buyer can reorder an owned purchase into a new cart using current price and stock.

Weak:

> Add a reorder tool.

The first statement tells you the actor, authority, result, and freshness requirement. The second names an implementation detail without defining success.

## Step 1: Find the existing authority

Before adding code, answer:

- Which service owns the fact or transition?
- Which table and constraints preserve it?
- Which channel paths already expose adjacent behavior?
- Which tests already prove part of the contract?

Extend the authority that already owns the lifecycle. Do not create a channel-specific copy of order, payment, shipment, or payout state.

## Step 2: Classify the capability

### Read

A read discloses current facts and performs no consequential effect.

Define:

- actor and ownership requirement;
- subject resolution;
- current-state validation;
- disclosed fact shape;
- not-found, ambiguous, stale, and denied behavior;
- replay representation.

### Action

An action changes state or stages an external effect.

Define:

- authorization;
- dependencies;
- confirmation requirement;
- idempotency subject;
- transaction boundary;
- provider command and reconciliation;
- audit and user outcome;
- replay evidence without replayed effects.

If the action can move money, dispatch a courier, publish a product, send a customer message, or change fulfilment, assume explicit review and confirmation are required until the product contract proves otherwise.

## Step 3: Model the state machine

List legal states and transitions before writing handlers.

For each transition, record:

- current state;
- triggering actor or provider;
- required facts;
- database lock or uniqueness requirement;
- state and side effects;
- audit evidence;
- duplicate result;
- stale result;
- recovery owner.

Reject impossible transitions in the domain service, not only in the UI.

## Step 4: Register the conversation contract

If the feature is reachable through conversation:

1. Add or reuse a semantic goal.
2. Add the typed tool to the Commerce registry.
3. Implement the read or action adapter.
4. Declare authorization, confirmation, idempotency, dependencies, and result version.
5. Add grounded response purposes and surfaces.
6. Map durable goal progress and resume behavior.
7. Add zero-effect replay support.

Do not call a domain service from a new WhatsApp branch while skipping the registry.

### Reusable procedures

Compose the [procedure registry](../../platform/neo-api/src/neo-core/procedure-registry.ts)
with server-owned domain tool, policy, confirmation and handler registrations. Pass its
queue registration to the existing worker's `domainQueueRegistrations`. Use the
authenticated actor and session when calling the registry. Domains choose which
workspace permissions, tools and evidence fields they expose.

Published procedure versions are pinned to each run. Keep historical domain
registrations available for runs that need them. List the active registration for each
domain in `current` and prior registrations in `historical`. The active registration
applies its current permissions and policies. Tool handlers use the supplied
transaction and stage provider work through the owning domain's outbox. A retry
can then recover the checkpoint without repeating a committed action. Replay reads
recorded evidence without invoking tools. Consumers explicitly register procedures
for their domains before using them.

## Step 5: Choose the surface from the interaction

Use the smallest surface that completes the next step:

- two or three choices: buttons;
- bounded list: list message;
- short structured form: Flow;
- arbitrary description: chat;
- persistent, multi-record, desktop, private-evidence, or operations work: web;
- provider-owned identity or payment ceremony: approved protected provider surface.

Every Flow needs an expiry, version, actor/subject binding, fallback, and resume policy. Flow completion is transport evidence, not automatic business authority.

## Step 6: Preserve backend authority

Ask these questions in review:

- Can the model invent a fact used by the action?
- Can a client-supplied ID replace ownership lookup?
- Can a stale button or form submit an old state?
- Can a provider timeout cause a duplicate effect?
- Can a response claim success before terminal evidence?
- Can replay or a test double accidentally execute a provider call?

Any “yes” is an architecture bug.

## Step 7: Design failure and recovery first

Cover at least:

- missing and invalid input;
- denied ownership;
- stale subject or version;
- duplicate delivery or confirmation;
- concurrent attempts;
- provider timeout;
- ambiguous provider outcome;
- process restart after claim or provider response;
- support interruption;
- user returns later;
- rollback or feature-disable path.

Preserve safe user work such as carts and drafts where possible. Never preserve old authority after the facts changed.

## Step 8: Add evidence at the right layers

| Layer | What to prove |
| --- | --- |
| Unit | Pure rule, parser, policy, transition, or composition |
| Service | PostgreSQL state, constraint, ownership, transaction, audit |
| Concurrency | Race, lock, unique identity, duplicate convergence |
| Journey | Entry, surface, current facts, effects, terminal response, recovery |
| Replay | Frozen outcome reproduces with zero writes/providers |
| Live canary | Exact external target only when local evidence cannot prove it |

Do not map a capability ID to a broad test file and call that scenario proof. The current persona programme is being tightened to bind each outcome to exact drivers and assertions.

## Step 9: Update documentation by responsibility

Update only the documents whose contracts changed:

- handbook: architecture or engineering mental model;
- user journey: person-visible behavior;
- product specification: product rule or boundary;
- runbook: operational procedure;
- capability status: implementation or promotion boundary;
- OpenAPI/public portal: public HTTP or public-safe integration surface;
- audit/history: decision or finding status.

Do not paste mutable deployment state into architecture prose. Link to the protected evidence source or label it as a dated observation.

## Step 10: Verify the complete slice

Run focused checks during work. Before completion:

```sh
npm run env:check
npm run typecheck
npm run docs:check
npm test
npm run ai:benchmark:baseline
npm audit --omit=dev
git diff --check
```

Add live planner or provider checks only when the changed boundary requires them and the task authorizes the external effect.

## Worked example: add a new seller read

Suppose sellers need to ask, “Which products are low in stock?”

1. Define the outcome: a verified seller sees only current low-stock variants owned by their merchant.
2. Reuse catalogue and inventory as the authority.
3. Make it a read with `verified_seller` authorization and read-only idempotency.
4. Register the tool and result version.
5. Resolve seller workspace from the authenticated phone, not a model-supplied merchant ID.
6. Return current product, variant, available quantity, and threshold facts.
7. Compose a bounded list with a product-detail next step.
8. Test no rows, tenant isolation, hidden products, threshold boundary, stale references, replay, and zero writes.
9. Update the seller journey and capability status only if the product surface is now reachable.

The feature should not send an alert unless a separate consented notification contract is implemented and enabled.

Next: [Capability status and roadmap](08-capability-status-and-roadmap.md).
