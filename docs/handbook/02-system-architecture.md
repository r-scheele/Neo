# 2. System architecture

Neo is one Node.js and TypeScript application with several logical surfaces and one PostgreSQL source of truth.

The architecture is a modular monolith. That choice keeps transactions and business rules close while the product is still evolving. The important boundaries are enforced in code even though they run in one deployable process.

## System context

```mermaid
flowchart TB
    Buyer["Buyer"] --> Meta["Meta WhatsApp Cloud API"]
    Seller["Seller"] --> Meta
    Buyer --> Flow["Signed WhatsApp Flow"]
    Seller --> Flow
    Creator["Creator"] --> Web["Protected web"]
    Ops["Support and operations"] --> Web

    Meta --> HTTP["Neo HTTP service"]
    Flow --> HTTP
    Web --> HTTP

    HTTP --> PG[("PostgreSQL 17")]
    HTTP --> OpenAI["OpenAI Responses API"]
    HTTP --> Payment["Payment providers"]
    HTTP --> Courier["Courier providers"]
    HTTP --> Identity["Identity provider"]
    HTTP --> Storage["Private object storage"]
```

The external systems are not trusted as implicit truth. Neo verifies callbacks, binds requests to the configured adapter and environment, and stores durable evidence before processing.

## The four architectural layers

### 1. Channels

Channels translate a person or provider interaction into Neo’s internal contracts.

- `src/whatsapp.ts` is the WhatsApp conversation facade.
- `src/whatsapp-flow-endpoint.ts` and related Flow modules handle encrypted structured interactions.
- `src/web.ts` renders public and protected pages.
- `src/dev-server.ts` owns HTTP parsing, host routing, limits, health, and process composition.

Channels may format input and output. They do not own business truth.

### 2. Platform Core

`src/platform/` contains reusable conversation-execution contracts. Core knows about domains, actors, subjects, goals, policies, tools, confirmations, persistence, queues, replay, responses, versions, and telemetry.

Core does not know what a product, cart, order, payment, shipment, refund, payout, or merchant is.

This separation solves a specific problem: conversation infrastructure should not need to be reinvented for every business domain. The obvious alternative—putting all conversation and commerce rules in one WhatsApp file—makes reuse difficult and lets channel branches bypass shared safety rules.

Core currently has one production domain registration: Commerce. Neutral contract tests prove the boundary, but Neo does not claim that Finance, Healthcare, or another domain product exists.

### 3. Commerce adapters

The `src/commerce-conversation-*.ts` modules teach Core what Commerce means.

They register:

- semantic goals and workflow checkpoints;
- typed read and action tools;
- authorization, confirmation, and idempotency requirements;
- deterministic policy;
- grounded response purposes;
- persistence and replay mappings;
- provider event and command handlers.

`src/commerce-conversation-domain.ts` is the composition point. Its registration binds exact versioned contracts for planner, goals, context, workflow, policy, responses, replay, persistence, telemetry, and evaluation.

### 4. Domain authorities

Domain services own the facts and state transitions:

| Authority | Main modules |
| --- | --- |
| Identity and merchant workspace | `commerce.ts`, `identity.ts` |
| Catalogue and inventory | `catalog.ts` |
| Cart and orders | `orders.ts`, `seller-orders.ts` |
| Payments and evidence | `payments.ts` |
| Delivery | `shipments.ts` |
| Support, returns, and disputes | `support.ts`, `disputes.ts` |
| Privacy | `privacy.ts`, retention modules |
| Settlement and recovery | `finance/`, `payout*.ts`, `payment-adjustments.ts` |
| Audit | `audit.ts` and immutable domain evidence |

A channel handler should compose these services. It should not invent a parallel state machine or write feature-specific SQL when an authority already exists.

## Composition and dependency direction

```mermaid
flowchart LR
    Channel["Channel adapter"] --> Turn["Platform turn envelope"]
    Turn --> Core["Platform Core"]
    Core --> Adapter["Commerce registration"]
    Adapter --> Authority["Domain authority"]
    Authority --> PG[("PostgreSQL")]
    Authority --> Outbox[("Outbox command")]
    Outbox --> Provider["External provider"]
    Provider --> Inbox[("Verified inbox event")]
    Inbox --> Channel
```

Dependencies point inward toward deterministic contracts and domain rules. Provider and UI details stay at the edges.

## Runtime topology

Neo supports three process roles:

- `all`: HTTP plus worker polling;
- `web`: HTTP without polling;
- `worker`: durable queue processing without the normal web surface.

PostgreSQL claims, leases, and advisory locks make role separation possible. Current production operation may still use one `all` instance; scaling is an operational decision, not a reason to change business contracts.

```mermaid
flowchart LR
    Proxy["HTTPS proxy"] --> Web["web or all process"]
    Web --> PG[("PostgreSQL")]
    Worker["worker or all process"] --> PG
    PG --> Worker
    Worker --> Providers["Meta, PSP, courier, identity, storage"]
```

## Host boundaries

The public, app, API, and documentation hostnames may route to one container. They have different responsibilities:

| Host | Purpose |
| --- | --- |
| `shopwithneo.com` | Marketing and legal pages |
| `app.shopwithneo.com` | Protected buyer, seller, creator, and operations pages |
| `api.shopwithneo.com` | Provider callbacks, health, and readiness |
| `docs.shopwithneo.com` | Public-safe engineering and integration documentation |

Local development uses one origin and exposes documentation beneath `/docs`.

## Persistence

PostgreSQL 17 is the only application database for local development, tests, and production. SQLite exists only as the source format for the historical one-way cutover reader.

`src/db.ts` exposes an async contract:

- `query`
- `queryOne`
- `execute`
- `transaction`
- `withAdvisoryLock`
- `close`

Important invariants live in both services and database constraints:

- money is integer minor units plus currency;
- inventory changes are append-only ledger entries;
- important provider and business references are unique;
- one-time actions carry canonical payload digests;
- ownership is derived from authenticated records;
- important transitions create audit evidence;
- private file bytes remain outside public records and routes.

## Why a modular monolith is the current fit

Microservices would add network failure, distributed transaction, deployment, and observability cost before Neo has stable service ownership boundaries.

The current design keeps one transaction available for order, inventory, payment, and outbox creation while still enforcing modular contracts. A future service split should follow proven operational and ownership boundaries, not file size alone.

The large `src/whatsapp.ts` and `src/web.ts` facades are still maintainability risks. The approved direction is incremental journey-adapter extraction behind parity tests, not an arbitrary rewrite or premature microservice split.

## Known system-wide gaps

- Platform lifecycle telemetry contracts exist, but production-wide durable emission is incomplete.
- General outcome SLOs do not yet connect release scenarios to production completion and recovery.
- Complete cross-domain privacy deletion and legal-hold execution remain open.
- Some live-provider and real-money paths remain uncertified or disabled.
- Capability state is still partly duplicated across flags, prose, and operational evidence; the long-term fix is a generated capability registry.

Next: [How a message becomes an outcome](03-message-lifecycle.md).
