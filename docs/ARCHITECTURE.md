# Neo architecture

The canonical architecture is now the [Neo engineering handbook](handbook/README.md).

This compatibility page exists because older links and audits reference `docs/ARCHITECTURE.md`.

## Current mental model

Neo is a WhatsApp-first conversational commerce platform implemented as a TypeScript modular monolith on PostgreSQL 17.

```mermaid
flowchart LR
    Person["Buyer or seller"] --> Channel["WhatsApp, Flow, or web"]
    Channel --> Core["Platform Core"]
    Core --> Commerce["Commerce adapters"]
    Commerce --> Domain["Deterministic domain services"]
    Domain --> PG[("PostgreSQL")]
    Domain --> Outbox[("Durable outbox")]
    Outbox --> Provider["External provider"]
    Provider --> Inbox[("Verified inbox")]
    Inbox --> Core
    Domain --> Response["Grounded response"]
    Response --> Person
```

The language model proposes meaning. Deterministic policy, typed tools, ownership checks, action-bound confirmation, database transactions, and provider evidence authorize and describe outcomes.

## Read the architecture in order

1. [What Neo is](handbook/01-what-neo-is.md)
2. [System architecture](handbook/02-system-architecture.md)
3. [Message lifecycle](handbook/03-message-lifecycle.md)
4. [Conversation engine](handbook/04-conversation-engine.md)
5. [Commerce workflows](handbook/05-commerce-workflows.md)
6. [Reliability, safety, and operations](handbook/06-reliability-safety-operations.md)
7. [Extending Neo](handbook/07-extending-neo.md)
8. [Capability status and roadmap](handbook/08-capability-status-and-roadmap.md)

## Durable boundaries

- `src/platform/` owns domain-neutral conversation execution contracts.
- Commerce registrations own business vocabulary, tools, policy, responses, replay, and provider meaning.
- Domain services own catalogue, inventory, order, payment, shipment, support, privacy, and finance state.
- PostgreSQL owns durable truth, ordering, locks, constraints, inbox, outbox, and audit evidence.
- Channels render and collect interactions; they do not own commerce truth.
- External capability claims require exact deployed evidence in addition to code and tests.

## Current open system work

SPR-00, the fail-closed privacy terminal-state guard, is complete. The open systemic programme covers full privacy fulfilment, exact journey evidence, durable lifecycle telemetry, a capability/profile truth registry, exact-target operational closure, continuous provider/financial scanners, and gradual journey-adapter extraction.

See the [systemic reliability audit](audits/neo-systemic-product-reliability-audit.md) for the dated findings and [capability status](handbook/08-capability-status-and-roadmap.md) for the conservative current boundary.
