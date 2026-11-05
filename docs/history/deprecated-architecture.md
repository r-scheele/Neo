# Deprecated Neo architecture

This document preserves the reasoning behind designs that no longer describe the current runtime.

Historical code and audit evidence are useful when they explain a migration or compatibility boundary. They are dangerous when presented as current architecture.

## 1. Synchronous SQLite application runtime

### Why it existed

SQLite made the first deterministic commerce services easy to build and test inside one process.

### Why it changed

One shared synchronous connection could not safely support concurrent callbacks, durable workers, multiple process roles, or production scale. Concurrent turns could collide inside one transaction.

### Replacement

PostgreSQL 17 is the only local, test, and production application database. `src/db.ts` exposes an async query, execute, transaction, advisory-lock, and close contract. Tests use disposable PostgreSQL schemas.

### What remains

SQLite remains only as the source format for the historical one-way cutover reader. It must not be restored as a runtime or isolated test adapter.

## 2. Planning before durable receipt

### Why it existed

The first webhook path handled a complete turn synchronously because it was simple to reason about on one instance.

### Why it changed

Planner timeout, quota, malformed output, or process failure could happen before any durable evidence existed. Meta’s response time was coupled to OpenAI and business processing.

### Replacement

Verified callbacks commit to `inbox_events` before acknowledgment. Workers claim, order, and process them asynchronously.

## 3. Provider calls inside local transactions

### Why it existed

Calling the provider from the workflow handler appeared to keep the code path linear.

### Why it changed

A provider could succeed while the database transaction later rolled back. Retrying could duplicate WhatsApp messages, payment attempts, or courier bookings.

### Replacement

Transactional outbox commands commit with stable keys before delivery. Ambiguous outcomes reconcile instead of blind retry.

## 4. Address completion as checkout confirmation

### Why it existed

The early checkout treated successful address capture as sufficient momentum to create an order and payment.

### Why it changed

Entering data is not consent to a consequential effect. Price, stock, cart, address, quote, and total may change between steps.

### Replacement

Address and Flow completion stage data only. A canonical pending action displays the exact current summary. Only the action-specific `Continue to pay` confirmation can create the payment-pending checkout after revalidation.

## 5. One flat conversation snapshot

### Why it existed

A small `CommerceSessionState` was sufficient for early single-goal discovery and checkout.

### Why it changed

People interrupt tasks, switch goals, refer to old results, return later, and need seller or support work to resume independently. A flat snapshot blurred active work, memory, and authority.

### Replacement

Durable execution goals, tool runs, bounded references, shadow checkpoint memory, parent/child interruptions, and workflow-specific resume policies complement the current session state. Durable business records remain authoritative.

## 6. Tool execution inferred after the handler

### Why it existed

The first structured planner recorded desired tools while legacy intent handlers performed the real work.

### Why it changed

Post-handler inference could overstate what actually ran, hide missing dependencies, and make replay unreliable.

### Replacement

The versioned Commerce tool registry compiles dependencies and records explicit typed executions, blockers, authorization, confirmation, and idempotency.

## 7. Model-authored commerce claims

### Why it existed

Allowing the model to draft the final response made early conversation behavior flexible.

### Why it changed

The model could describe stock, seller trust, delivery, or success without the exact backend evidence.

### Replacement

Grounded response purposes compose from typed facts, blockers, policies, transitions, and goal state. The surface follows the actual next step.

## 8. Status-only payout model

### Why it existed

Early payout rows were useful for showing expected seller or creator value before real transfer execution existed.

### Why it changed

The buyer’s payment is not the recipient’s net payout. Refunds, creator commission, courier proceeds, Neo fees, PSP costs, holds, reserves, and chargebacks require auditable ownership and recovery.

### Replacement

Immutable settlement policy, balanced journals, funded held/available balances, protected recipient verification, stable transfer attempts, callbacks, polling, reserves, and negative-balance recovery.

### Current boundary

Implementation still does not imply enabled or certified real-money transfer.

## 9. Web-first fallback whenever an app URL exists

### Why it existed

Web pages were easier to build for structured or persistent tasks.

### Why it changed

Automatically sending users to web weakened the WhatsApp-first product and created unnecessary authentication steps for simple reads.

### Replacement

Buttons and lists handle bounded choices, Flows handle short structured mobile tasks, chat handles arbitrary input, and web handles persistent, multi-record, protected, shareable, or operational work.

## 10. Documentation prose as deployment truth

### Why it existed

Handoff and plan documents were the fastest place to record a promotion or canary result.

### Why it changed

Copied snapshots drifted. The same Flow was described as unactivated, default-off, published, and enabled in different documents.

### Replacement

Architecture defines the meaning of gates. Runbooks define procedures. Protected runtime configuration and certification evidence prove current deployment state. The planned capability/profile registry will generate audience-specific status views.

## Historical documents

- `docs/audits/neo-conversational-commerce-architecture-audit.md` records the original safety findings and phased remediation.
- `docs/NEO_ASSISTANT_ARCHITECTURE_PLAN.md` records the AQ0–AQ6 quality programme.
- `docs/NEO_PLATFORM_EXTRACTION_PLAN.md` records the PX-00–PX-14 Platform Core extraction.
- `docs/NEO_WHATSAPP_FLOWS_PLAN.md` records Flow implementation slices and operational activation history.

Use the [engineering handbook](../handbook/README.md) for the current mental model.
