# 2. System architecture

Neo has one Node.js and TypeScript backend with several logical surfaces and one PostgreSQL source of truth. The parent brand and each product identity are centralized in `platform/neo-api/src/shared/brand.ts`; the shared runtime never treats Commerce and Homes as the same Meta sender or public availability claim.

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

- `whatsapp/neo-commerce/src/commerce-conversation.ts` owns Commerce WhatsApp intake, interpretation and replies.
- `whatsapp/neo-homes/src/` owns Homes conversations, replies, media presentation and notification rendering.
- `mobile/neo-homes/` is the existing Expo app. It uses the authenticated HTTP API; it imports no backend runtime. `mobile/neo-commerce/` is a README-only placeholder.
- `platform/neo-api/src/shared/whatsapp-flow-endpoint.ts` and related Flow modules handle encrypted structured interactions.
- `platform/neo-api/src/entry/web.ts` renders public and protected pages.
- `platform/neo-api/src/entry/dev-server.ts` owns HTTP parsing, host routing, limits, health, and process composition.

Channels may format input and output. They do not own business truth. Both WhatsApp directories are source in the same backend TypeScript project, with no separate server or workspace. The Neo homepage, the not-found page and their images live in `landing/`, and the backend serves them. Repository documentation lives in `docs/`. See [the directory map](../SEPARATION.md).

### 2. Platform Core

`platform/neo-api/src/shared/platform/` contains reusable conversation-execution contracts. Core knows about domains, actors, subjects, goals, policies, tools, confirmations, persistence, queues, replay, responses, versions, and telemetry.

Core does not know what a product, cart, order, payment, shipment, refund, payout, or merchant is.

This separation solves a specific problem: conversation infrastructure should not need to be reinvented for every business domain. The obvious alternative—putting all conversation and commerce rules in one WhatsApp file—makes reuse difficult and lets channel branches bypass shared safety rules.

Core has one production product registration: Commerce. The complete local Neo Homes MVP is also registered behind default-off flags so an exact, entirely separate WhatsApp number can reach separate tools, state, policy, queue, sender, persistence, and response contracts without loading or writing Commerce state. The [Homes product strategy](../NEO_HOMES_PRODUCT_STRATEGY.md) limits it to free supply capture, consented demand, selective matching, and an introduction, with optional urgency access kept separate from relevance. Homes has local business schemas and workflows but no registered number, deployed route, protected qualification evidence, certification, activation, or public availability. Neo does not claim that Finance, Healthcare, or another vertical product exists.

### 3. Vertical adapters

The `platform/neo-api/src/commerce/commerce-conversation-*.ts` modules teach Core what Commerce means. `platform/neo-api/src/homes/` owns all apartment, listing, search, match, consent, introduction, access-grant, privacy, metric, and qualification rules. Channel presentation stays in `whatsapp/neo-homes/` and calls these canonical services.

They register:

- semantic goals and workflow checkpoints;
- typed read and action tools;
- authorization, confirmation, and idempotency requirements;
- deterministic policy;
- grounded response purposes;
- persistence and replay mappings;
- provider event and command handlers.

`platform/neo-api/src/commerce/commerce-conversation-domain.ts` is the composition point. Its registration binds exact versioned contracts for planner, goals, context, workflow, policy, responses, replay, persistence, telemetry, and evaluation.

The WhatsApp boundary resolves the signed receiving Meta business account and `phone_number_id` through `platform/neo-api/src/shared/whatsapp-routing.ts` before durable receipt. The route fixes the tenant, vertical, derived Neo Commerce/Neo Homes identity, event contract, turn contract, display number, credential version, feature/template/Flow/evidence profiles, conversation identity, queue identity, and reply sender. Duplicate display numbers or `phone_number_id` values are invalid even across WABAs. Unknown, disabled, conflicting, or missing-credential routes fail closed. When no explicit route registry is configured, the existing configured Commerce WABA and phone become the one backward-compatible Commerce route; that fallback is never available to Homes. A Commerce conversation is given the configured Meta Flow ids only when its route is on the account that publishes them (`platform/neo-api/src/shared/published-commerce-flows.ts`).

### 4. Domain authorities

Domain services own the facts and state transitions:

| Authority | Main modules |
| --- | --- |
| Identity and merchant workspace | `platform/neo-api/src/commerce/commerce.ts`, `platform/neo-api/src/shared/identity.ts` |
| Catalogue and inventory | `platform/neo-api/src/commerce/catalog.ts` |
| Cart and orders | `platform/neo-api/src/commerce/orders.ts`, `platform/neo-api/src/commerce/seller-orders.ts` |
| Payments and evidence | `platform/neo-api/src/shared/payments.ts` |
| Delivery | `platform/neo-api/src/shared/shipments.ts` |
| Support, returns, and disputes | `platform/neo-api/src/shared/support.ts`, `platform/neo-api/src/commerce/disputes.ts` |
| Privacy | `platform/neo-api/src/shared/privacy.ts`, retention modules |
| Settlement and recovery | `platform/neo-api/src/shared/finance/`, `platform/neo-api/src/shared/payout*.ts`, `platform/neo-api/src/shared/payment-adjustments.ts` |
| Audit | `platform/neo-api/src/shared/audit.ts` and immutable domain evidence |

A channel handler should compose these services. It should not invent a parallel state machine or write feature-specific SQL when an authority already exists.

## Composition and dependency direction

```mermaid
flowchart LR
    Channel["Channel adapter"] --> Turn["Platform turn envelope"]
    Turn --> Core["Platform Core"]
    Core --> Adapter["Registered vertical"]
    Adapter --> Authority["Domain authority"]
    Authority --> PG[("PostgreSQL")]
    Authority --> Outbox[("Outbox command")]
    Outbox --> Provider["External provider"]
    Provider --> Inbox[("Verified inbox event")]
    Inbox --> Channel
```

Commerce and Homes share Core lifecycle machinery, confirmations, protected uploads, and the durable inbox/outbox. They do not share tool registrations or business persistence. Homes cannot execute a Commerce tool; every Homes write lands only in Homes-owned tables and every outbound command retains the exact Homes route.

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

The parent, Commerce, app, API, and documentation hostnames may route to one container. They have different responsibilities:

| Host | Purpose |
| --- | --- |
| `withneo.app` | Neo parent, shared navigation, and legal pages |
| `shop.withneo.app` | Shop, product and checkout pages, and the legal pages; the root redirects to `withneo.app` |
| `app.withneo.app` | Protected buyer, seller, creator, and operations pages |
| `api.withneo.app` | Provider callbacks, health, and readiness |
| `docs.withneo.app` | Public-safe engineering and integration documentation |
| `homes.withneo.app` | Home photos and videos; there is no public Homes page, so the root redirects to `withneo.app` |

`shopwithneo.com` and `www.shopwithneo.com` are older addresses that permanently redirect to `shop.withneo.app`. Local development uses one origin and exposes documentation beneath `/docs`.

## Persistence

PostgreSQL 17 is the only application database for local development, tests, and production. SQLite exists only as the source format for the historical one-way cutover reader.

`platform/neo-api/src/shared/db.ts` exposes an async contract:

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

The large `whatsapp/neo-commerce/src/commerce-conversation.ts` and `platform/neo-api/src/entry/web.ts` facades are still maintainability risks. The approved direction is incremental journey-adapter extraction behind parity tests, not an arbitrary rewrite or premature microservice split.

## Known system-wide gaps

- Platform lifecycle telemetry contracts exist, but production-wide durable emission is incomplete.
- General outcome SLOs do not yet connect release scenarios to production completion and recovery.
- Complete cross-domain privacy deletion and legal-hold execution remain open.
- Some live-provider and real-money paths remain uncertified or disabled.
- Capability state is still partly duplicated across flags, prose, and operational evidence; the long-term fix is a generated capability registry.

Next: [How a message becomes an outcome](03-message-lifecycle.md).
