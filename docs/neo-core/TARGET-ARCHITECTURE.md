# Neo Core Target Architecture

This is the accepted target architecture for the Neo Core programme. It extends the
current modular monolith described in
[the engineering handbook](../handbook/02-system-architecture.md) and preserves the
Commerce and Homes domain boundaries. It does not introduce microservices.

## Design goals

- Reusable capabilities build and operate many business applications without
  rebuilding identity, messaging, payments, storage, queues or safety controls.
- Customers see a product that solves their problem; internal capability boundaries
  remain explicit.
- AI reasons and proposes validated configuration. Deterministic software executes,
  enforces permissions, records evidence and remains affordable.
- Published programmes survive conversations and process restarts.
- Tenant isolation, ownership and approval decisions are enforced by the backend.

## Layers

```mermaid
flowchart TD
    A["Channels: WhatsApp · secure web · mobile · public links"] --> B["Neo Intelligence: understanding, planning, context"]
    B --> C["Application and workflow engine: definitions, programmes, records, processes"]
    C --> D["Shared capabilities: forms, records, documents, payments, approvals, messaging"]
    D --> E["Infrastructure: PostgreSQL, storage, queues, identity, providers, audit"]
    C --> F["Generated experiences: dashboards, forms, portals"]
    style A fill:#dbeafe,stroke:#2563eb,color:#172554
    style B fill:#ede9fe,stroke:#7c3aed,color:#2e1065
    style C fill:#dcfce7,stroke:#16a34a,color:#14532d
    style D fill:#fef3c7,stroke:#d97706,color:#78350f
    style E fill:#f1f5f9,stroke:#64748b,color:#0f172a
    style F fill:#ccfbf1,stroke:#0d9488,color:#134e4a
```

### 1. Channels

Existing channels remain the entry points: WhatsApp through the signed route registry
and durable inbox/outbox, protected web through the HTTP server and server-rendered
pages, Homes mobile through authenticated HTTP, and WhatsApp Flows for bounded signed
structured interactions.

New public registration pages, applicant upload pages and customer status portals are
secure web surfaces reached from a WhatsApp link or shareable capability token. A
complex form, repeating 18-player roster, dashboard or document upload does not have
to be forced into a chat or a fixed hand-authored WhatsApp Flow.

### 2. Neo Intelligence

Neo Intelligence interprets natural language, retrieves conversation and memory
context, identifies missing information, selects capabilities and composes grounded
responses. It uses the existing Platform Core planner contracts.

For Neo Registrations, a new application-builder planner proposes a structured
application definition. The deterministic compiler validates it, renders a preview,
and requires explicit publication confirmation. Conversational edits produce validated
definition diffs. The planner never emits executable JavaScript, SQL, templates or
unvalidated UI.

Existing dialogue policy, grounded response composition, replay and quality tooling
remain the model-facing safety boundary. Persistent-agent research findings are
recorded in [OPEN-SOURCE-RESEARCH.md](OPEN-SOURCE-RESEARCH.md).

### 3. Application and workflow engine

This is the new domain authority. It owns durable business objects that outlive a
conversation:

- **Workspace / organisation**: canonical business identity, owner, membership, roles,
  scopes and locale/timezone. See [ADRs](ARCHITECTURE-DECISIONS.md).
- **Application definition**: validated, versioned declaration of records, forms,
  rules, capabilities, roles, payments, approvals, schedules and pages.
- **Published version**: immutable definition bound to a programme. Historical
  submissions keep their original version; migrations map only declared compatible
  changes.
- **Programme instance**: a running programme with lifecycle, capacity, registration
  window and closure rules.
- **Participant / submission**: a team, student, applicant, traveller or booking with
  durable state, relationships, documents, payments and audit history.
- **Process state**: workflow/approval transitions, checkpoints and corrections.
- **Scheduled action**: durable reminder, deadline, closure or event-triggered action
  claimed by workers with leases, retries and idempotency.

```mermaid
flowchart LR
    User["Owner or applicant"] --> Definition["Validated definition"]
    Definition --> Version["Immutable published version"]
    Version --> Programme["Programme instance"]
    Programme --> Submission["Submission / participant"]
    Submission --> Records["Records and relationships"]
    Submission --> Docs["Document checklist"]
    Submission --> Pay["Payment requirement and evidence"]
    Submission --> Flow["Approval workflow"]
    Programme --> Schedules["Durable scheduled actions"]
    Records --> UI["Generated interfaces"]
    Pay --> UI
    Flow --> UI
```

Capacity, reservation, payment and acceptance are distinct facts. A submission does
not consume an accepted place merely because it was started, and a payment is not
confirmed merely because a customer says so. The exact relationship between
applications, reserved places, verified payments and accepted places is owned by the
programme-capacity model and enforced in PostgreSQL transactions.

### 4. Shared capabilities

Capabilities are implemented as reusable domain services behind typed contracts:

| Capability | Owner / issue |
|---|---|
| Dynamic forms and conversational edits | [#144](https://github.com/r-scheele/Neo/issues/144) |
| Records, custom fields, relationships, search, import/export | [#142](https://github.com/r-scheele/Neo/issues/142) |
| Document collection, checklists, secure uploads, review | [#148](https://github.com/r-scheele/Neo/issues/148) |
| Approval workflows | [#143](https://github.com/r-scheele/Neo/issues/143) |
| Programme payments, instalments and reconciliation | [#149](https://github.com/r-scheele/Neo/issues/149), [#124](https://github.com/r-scheele/Neo/issues/124) |
| Unified messaging | [#158](https://github.com/r-scheele/Neo/issues/158) |
| Permissions and application scopes | [#135](https://github.com/r-scheele/Neo/issues/135), [#152](https://github.com/r-scheele/Neo/issues/152) |
| Controlled generated interfaces | [#145](https://github.com/r-scheele/Neo/issues/145) |
| Scheduling and automation | [#146](https://github.com/r-scheele/Neo/issues/146), [#159](https://github.com/r-scheele/Neo/issues/159) |
| Reporting, document generation and data intelligence | [#160](https://github.com/r-scheele/Neo/issues/160), [#161](https://github.com/r-scheele/Neo/issues/161), [#165](https://github.com/r-scheele/Neo/issues/165) |
| Identity verification and external integrations | [#163](https://github.com/r-scheele/Neo/issues/163), [#164](https://github.com/r-scheele/Neo/issues/164) |
| Campaigns | [#162](https://github.com/r-scheele/Neo/issues/162) |

Existing Commerce payment, ledger, payout, refund, reconciliation and receipt
infrastructure remains authoritative for money. New programme payment records bind to
verified provider evidence and must not create a parallel wallet or invent paid state.
Existing WhatsApp outbox, consent, private storage, audit and identity primitives are
extended rather than duplicated.

### 5. Infrastructure

PostgreSQL 17 remains the only application database. Existing durable inbox/outbox,
worker leases, idempotency, audit, replay, telemetry, rate limiting and provider
certification remain the base. New requirements:

- server-bound workspace/tenant context on every query, job, upload, notification,
  payment, export and generated interface;
- additive migrations with legacy Commerce/Homes compatibility;
- private object storage keys scoped by tenant and purpose;
- worker-bound scheduled actions with lease renewal, retry, dead-letter and restart
  recovery;
- public capability tokens with expiry, revocation, scope, audit and rate limits;
- tenant-scoped observability and cost/budget evidence.

## Data and security invariants

1. Prices, fees, capacity and availability come from validated definitions and
   authoritative records; models never invent them.
2. Money is integer minor units plus currency. Only verified provider evidence or
   authoritative reconciliation confirms a payment.
3. Approvals and permissions are enforced by the backend; AI cannot grant itself
   permission or bypass a review step.
4. A workspace/tenant or public-token scope is derived server-side. Client-supplied
   tenant, owner, role or capability IDs never establish access.
5. Published definitions are immutable. Existing submissions and historical versions
   remain readable after edits.
6. Generated interfaces use only the controlled component registry and validated
   configuration.
7. Arbitrary model-generated code, SQL, templates and unrestricted application code
   are never executed.
8. Consequential transitions are idempotent, audited and recoverable after restart.
9. Private documents, coordinates, credentials and cross-tenant data never appear in
   public projections, logs, prompts or exports without authorized scope.
10. Existing Commerce and Homes behaviour, tests and provider safety remain intact.

## Non-goals for the foundation

- Splitting into microservices or separate repositories now.
- Building all sixteen capabilities before the first commercial workflow works.
- Letting AI directly modify production data or publish unvalidated definitions.
- Building a new payment processor, wallet, escrow or card-data store.
- Replacing working Platform Core execution, replay or provider safety with an
  external agent framework.
- Production deployment, real money or real customer messaging within local
  engineering verification.
