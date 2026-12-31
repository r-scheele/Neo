# DESIGN-SPEC-0956: Personal items without a shop

**One-line summary** A verified participant can privately prepare, publish and manage one item without opening a shop.

**Tracking issue** [#956](https://github.com/r-scheele/Neo/issues/956), part of #953

**Workflow path** `design-eng-implement`

**Surfaces affected** `platform/neo-api`

**Public-claims impact** None.

## 1. Problem and current state

The two calls to `registerSellerWorkspaceAction` in [Commerce conversations](../../whatsapp/neo-commerce/src/commerce-conversation.ts) create merchant workspaces. Someone selling a used phone needs ownership and a review step without business registration, financial onboarding or a new role.

## 2. Scope and non-goals

This covers the listing service, additive storage, private history, public read contract and PostgreSQL tests. WhatsApp prompts, matching, sending alerts, serving images, offers, checkout and delivery are separate. Existing merchant permissions, orders, payments and disputes stay unchanged. The [engineering workflow](../ENGINEERING_WORKFLOW.md) requires separate design and engineering plan approvals before implementation publication.

## 3. Design

### 3.1 Flow

Save supplied facts privately. Return missing essentials so the caller can ask only for what remains. Never infer storage, battery health or faults from a picture.

```mermaid
flowchart LR
  Draft -->|Review and confirm| Published
  Published -->|Pause| Paused
  Paused -->|Resume| Published
  Published --> End[Sold, withdrawn or expired]
  Paused --> End
```

### 3.2 Service and matching contract

The Commerce service accepts a verified context. Drafts hold name, condition, explicit faults (an empty list means none reported), asking price in kobo, quantity, offer preference, coarse area, pickup or delivery preference and duration. Optional facts include description, variant, storage in GB, battery health percentage and eligible images.

`getPublicPersonalItem(db, reference, expectedVersion?, excludeParticipantId?)` returns only a live item. Matching supplies both the queued version and the intended recipient's canonical user ID immediately before sending. A missing result suppresses the alert. Reject self-matches, inactive owners and version mismatches. Return reference, version, expiry, structured product facts, safe fault labels, pricing, quantity, fulfilment, offer preference, coarse area and version-bound media references. Never return owner identity, contact details, coordinates, private description, raw uploads or review tokens.

### 3.3 Persistence and lifecycle

PostgreSQL migration 196 is reserved against programme base `2e1d44de` (latest migration 193). Recheck numbering before integration. `neo_personal_items` holds a stable random reference, owner, current version, facts, state, expiry and pending review. `neo_personal_item_versions` keeps immutable snapshots keyed by reference and version. Classify both tables. Remove listings and their private history on participant erasure.

Publish once. Price edits, pauses, resumptions, withdrawal and sale each advance the version. Sale covers the whole listing. Expiry is enforced on reads and writes by database time, including while paused. Resuming never extends the deadline. Terminal items cannot reopen.

### 3.4 Security and confirmation

Resolve the owner from server-verified identity on every private operation. Reject forged contexts and foreign references. Lock the listing, bind one short-lived review to its owner, exact revision, action and proposed price, then require explicit confirmation. Edits invalidate prior reviews. Consume the review, update the item, append history and audit the transition in one transaction. Failed writes roll back together. Log only identifiers, action, state and version.

Validate public labels and exclude private prose. Only owner-controlled product images explicitly included in the confirmed review qualify. Exclude receipts, dispute evidence and foreign uploads. Media references grant no storage access. This service never releases contacts or bypasses mutual consent.

### 3.5 Environments

Local verification uses a private test database and mocks. No provider calls, customer route, deployment, credentials or new feature flag are needed.

## 4. Acceptance scenarios

All scenarios belong at the PostgreSQL service boundary in `test/personal-items.test.ts`.

1. Given a verified customer without a shop, saving partial facts returns missing fields and survives reconnect. The draft remains private.
2. Given a reviewed iPhone 13 with 128 GB and 86% battery health, confirming twice publishes once under one reference. Matching sees the specifications and eligible media only.
3. Given another customer or a forged identity, private reads, edits and confirmations fail. The owner is excluded from matches.
4. Given a changed price, pause, withdrawal, sale or expiry, an old alert fails the final eligibility check. Two concurrent sale confirmations produce one transition.
5. Given participant erasure, the item and its private revisions disappear. Existing merchant orders stay intact.

## 5. Verified assumptions and references

[Canonical identity](../../platform/neo-api/src/shared/identity.ts) returns `userId` for Commerce without requiring a Homes participant row. [Notification eligibility](../../platform/neo-api/src/shared/notifications/preferences.ts) also uses the canonical user ID. [Separation rules](../SEPARATION.md) keep channel rendering outside the domain.

## 6. Alternatives and trade-offs

A hidden merchant workspace would impose a business identity. Private version snapshots cost storage but preserve the exact facts reviewed. Read-time expiry requires every consumer to use the eligibility check.

## 7. Rollout and rollback

After separate approvals, verify migration, classification, ownership, concurrency and merchant regression checks on isolated PostgreSQL. Keep consumers disconnected until integration review. Roll back by disabling callers and reverting service changes while retaining additive tables, history and erasure handling. Never drop customer data.
