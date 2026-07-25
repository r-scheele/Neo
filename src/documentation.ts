import { apiUrl, applicationUrl, docsUrl, publicSiteUrl, type RuntimeEnv } from "./env";
import { serializeOpenApiDocument } from "./openapi";

export const DOCUMENTATION_RELEASE = "2026-07-22";

export const DOCUMENTATION_COVERAGE: Record<string, string> = {
  "Documentation home and orientation": "overview",
  "Product and capability overview": "overview",
  "Repository and module map": "repository",
  "System architecture": "system-architecture",
  "Runtime topology": "runtime-topology",
  "End-to-end request lifecycle": "request-lifecycle",
  "WhatsApp ingestion and delivery": "whatsapp",
  "Conversation planner and structured decision model": "conversation-planner",
  "Conversation state, goals, tools, and pending actions": "conversation-state",
  "Nigerian commerce-language handling": "commerce-language",
  "Product discovery and catalogue search": "catalogue",
  "Meta Commerce synchronization": "catalogue",
  "Cart, checkout, order, and inventory lifecycle": "checkout-orders",
  "Payment architecture": "payments-logistics",
  "Shipment and logistics architecture": "payments-logistics",
  "Reviews, disputes, returns, and uploads": "trust-support",
  "Authentication and authorization": "authentication-security",
  "Security and privacy boundaries": "authentication-security",
  "Database architecture and migration guide": "database",
  "Durable inbox/outbox and worker processing": "durable-worker",
  "Settlement policy and financial ledger": "financial-ledger",
  "Merchant and creator payout architecture": "payouts-recovery",
  "Refunds, chargebacks, reserves, and recovery": "payouts-recovery",
  "Provider adapters and integration boundaries": "providers-certification",
  "Provider certification and feature gating": "providers-certification",
  "Closed-beta architecture and limitations": "capability-status",
  "Public, app, API, and docs routing": "runtime-topology",
  "OpenAPI contract and Swagger API reference": "api-reference",
  "Local-development guide": "development",
  "Environment-variable reference": "development",
  "Testing strategy and commands": "testing-evaluation",
  "OpenAI evaluation and smoke-test guide": "testing-evaluation",
  "Deployment and rollback runbook": "deployment-operations",
  "Operations and troubleshooting guide": "deployment-operations",
  "Capability/status matrix": "capability-status",
  "Known limitations and roadmap boundaries": "capability-status",
  Glossary: "glossary-contributing",
  "Documentation contribution and maintenance guide": "glossary-contributing",
};

type DocumentationSection = {
  id: string;
  title: string;
  body: string;
};

export type DocumentationPage = {
  slug: string;
  title: string;
  description: string;
  group: string;
  sections: DocumentationSection[];
};

export type DocumentationResponse = {
  status: number;
  contentType: string;
  body: string;
};

const code = (value: string, language = "text") => `<pre class="code-block"><code data-language="${escapeAttr(language)}">${escapeHtml(value)}</code></pre>`;
const diagram = (value: string) => `<div class="diagram-frame"><pre class="mermaid">${escapeHtml(value)}</pre><p class="diagram-fallback">If the diagram does not render, its Mermaid source remains readable above.</p></div>`;
const sourceList = (items: string[]) => `<ul class="source-list">${items.map((item) => `<li><code>${escapeHtml(item)}</code></li>`).join("")}</ul>`;
const status = (label: string, tone: "good" | "warn" | "muted" = "muted") => `<span class="status status-${tone}">${escapeHtml(label)}</span>`;

export const DOCUMENTATION_PAGES: DocumentationPage[] = [
  {
    slug: "overview",
    title: "Product and capability overview",
    description: "What Neo is, who it serves, and how to read capability claims safely.",
    group: "Start here",
    sections: [
      {
        id: "what-neo-is",
        title: "What Neo is",
        body: `<p>Neo is a WhatsApp-first commerce service for Nigeria. Buyers use one conversation to discover products, review seller trust signals, confirm an order, receive Paystack transfer instructions, track fulfilment, and ask for support. Sellers use the same channel plus protected web pages to manage their shop, catalogue, orders, customers, verification, and financial status.</p><p>WhatsApp is the primary interaction surface. The web application is a task-specific fallback for work that needs more space or stronger authentication; WhatsApp payment does not redirect to Neo web. Neo does not currently ship a native buyer or seller mobile application.</p>`,
      },
      {
        id: "people-and-surfaces",
        title: "People and surfaces",
        body: `<div class="card-grid"><article><h3>Buyer</h3><p>Searches, compares, checks out, tracks, reviews, and raises an issue.</p></article><article><h3>Seller</h3><p>Creates a store and catalogue, fulfils orders, follows up with customers, and reviews settlement state.</p></article><article><h3>Creator</h3><p>Shares tracked campaign links and reviews attributed commission records.</p></article><article><h3>Support and operations</h3><p>Own protected queues for verification, payment reconciliation, disputes, support, risk, payouts, and financial divergence.</p></article></div><p>The runtime exposes public marketing/legal pages, protected application pages, provider/API endpoints, WhatsApp callbacks and sends, a durable worker, and this public documentation surface.</p>`,
      },
      {
        id: "status-language",
        title: "Status language",
        body: `<p>Neo uses explicit status words because code, deployment, enablement, and provider certification are separate facts.</p><table><thead><tr><th>Term</th><th>Meaning</th></tr></thead><tbody><tr><td>Implemented</td><td>The code path exists.</td></tr><tr><td>Tested</td><td>Deterministic checks cover the stated path.</td></tr><tr><td>Deployed</td><td>The code exists in the running production release.</td></tr><tr><td>Enabled</td><td>Runtime configuration permits the capability.</td></tr><tr><td>Certified</td><td>Reviewed evidence exists for the exact provider, environment, adapter, credential rotation, and callback.</td></tr><tr><td>Sandbox only</td><td>The flow exercises state without real money movement or courier fulfilment.</td></tr><tr><td>Beta only</td><td>Access is limited to invited testers.</td></tr><tr><td>Planned</td><td>The capability is not available.</td></tr></tbody></table>`,
      },
      {
        id: "current-boundary",
        title: "Current boundary",
        body: `<p>${status("Implemented and deployed", "good")} Core catalogue, checkout, payment confirmation, order tracking, reviews, disputes, support intake, durable queues, and financial accounting foundations.</p><p>${status("Beta or sandbox", "warn")} Private enrollment, test-mode checkout/refund, sandbox logistics, and sandbox payouts.</p><p>${status("Disabled or uncertified", "warn")} General live refunds, live payout transfers, and live courier booking. Provider contracts and recovery machinery do not make these capabilities generally available.</p><p>${status("Partial", "warn")} Automated privacy fulfilment, durable telemetry, complete risk-triggered escalation, and continuous reconciliation scanners.</p><p>${status("Planned", "muted")} Seller teams, broadcasts, analytics, subscriptions, wishlists, gifts, negotiation, supplier discovery, and geospatial discovery.</p>`,
      },
      {
        id: "evidence",
        title: "Repository evidence",
        body: `<p>Start with the product specification, then verify current behavior in the implementation and tests.</p>${sourceList(["docs/NEO_SPEC.md", "docs/NEO_OUTCOME_MESSAGING.md", "src/dev-server.ts", "src/web.ts", "src/whatsapp.ts", "test/phase6.e2e.test.ts"])}`,
      },
    ],
  },
  {
    slug: "repository",
    title: "Repository and module map",
    description: "How the single TypeScript service is organized and where to begin an investigation.",
    group: "Start here",
    sections: [
      {
        id: "layout",
        title: "Top-level layout",
        body: `<table><thead><tr><th>Path</th><th>Responsibility</th></tr></thead><tbody><tr><td><code>src/</code></td><td>HTTP runtime, web rendering, domain services, provider adapters, queues, authentication, and finance.</td></tr><tr><td><code>db/migrations/</code></td><td>Ordered PostgreSQL-compatible schema history and invariants.</td></tr><tr><td><code>test/</code></td><td>Unit, integration, security, concurrency, end-to-end, and PostgreSQL parity coverage.</td></tr><tr><td><code>scripts/</code></td><td>Explicit migration, evaluation, queue, certification, repair, and seeding commands.</td></tr><tr><td><code>docs/</code></td><td>Repository-only product, architecture, deployment, provider, audit, and traceability documents.</td></tr><tr><td><code>landing.html</code></td><td>Public acquisition page served by the Node process.</td></tr></tbody></table>`,
      },
      {
        id: "runtime-modules",
        title: "Runtime modules",
        body: `<p><code>src/dev-server.ts</code> composes the application and provider boundaries. <code>src/web.ts</code> owns public and protected web routes. <code>src/whatsapp.ts</code> owns conversation orchestration. Focused services such as <code>catalog.ts</code>, <code>orders.ts</code>, <code>payments.ts</code>, and <code>shipments.ts</code> own deterministic rules and persistence.</p><p>Durability is separated into <code>durable-queue.ts</code> and <code>provider-runtime.ts</code>. Finance is separated into settlement policy, ledger, payout, adjustment, certification, and reconciliation modules. Authentication is split by buyer, seller, creator, and administrator scope.</p>`,
      },
      {
        id: "dependency-direction",
        title: "Dependency direction",
        body: `${diagram(["flowchart LR", "  HTTP[dev-server and web] --> Orchestration[WhatsApp and page handlers]", "  Orchestration --> Domain[Deterministic domain services]", "  Domain --> DB[(AppDatabase)]", "  Domain --> Queue[Inbox and outbox]", "  Queue --> Providers[Provider adapters]", "  HTTP --> Auth[Scoped auth modules]", "  Domain --> Audit[Audit and finance evidence]"].join("\n"))}<p>New behavior should normally enter through a route or conversation handler, call a domain service, and use the async database contract. Feature-specific SQL in presentation handlers is a warning sign.</p>`,
      },
      {
        id: "investigation-path",
        title: "Practical investigation path",
        body: `<ol><li>Find the route or conversation intent.</li><li>Trace the called service and its authorization input.</li><li>Inspect the migration that defines the durable invariant.</li><li>Find direct service tests and the nearest end-to-end journey.</li><li>Check environment gates and provider certification before describing production availability.</li></ol><p>The largest modules are <code>src/whatsapp.ts</code> and <code>src/web.ts</code>. Treat them as orchestration boundaries, not the authoritative home of every business rule.</p>`,
      },
    ],
  },
  {
    slug: "system-architecture",
    title: "System architecture",
    description: "Context, containers, trust boundaries, and design principles.",
    group: "Architecture",
    sections: [
      {
        id: "context",
        title: "System context",
        body: `${diagram(["flowchart TB", "  Buyer[Buyer] --> Meta[Meta WhatsApp Cloud API]", "  Seller[Seller] --> Meta", "  Creator[Creator] --> Web[Protected web pages]", "  Ops[Support and operations] --> Web", "  Meta --> Neo[Neo Node service]", "  Web --> Neo", "  Neo --> Postgres[(PostgreSQL)]", "  Neo --> OpenAI[OpenAI Responses API]", "  Neo --> PSP[Hosted payment provider]", "  Neo --> Courier[Courier adapter]", "  Neo --> Storage[Private object storage]"].join("\n"))}<p>Neo is one TypeScript application with multiple logical surfaces. PostgreSQL is the durable source of truth. External systems are adapters behind verified callbacks, explicit delivery modes, kill switches, and exact-target certification gates.</p>`,
      },
      {
        id: "principles",
        title: "Architecture principles",
        body: `<ul><li>The model interprets language; deterministic services authorize and execute commerce.</li><li>Provider callbacks are durably received before asynchronous processing.</li><li>Provider commands are committed before delivery when outbox mode is selected.</li><li>Consequential buyer actions require a canonical, expiring, one-time confirmation.</li><li>Money uses integer minor units and balanced immutable journals.</li><li>Authorization is derived from the authenticated actor and owned resource, never from a browser or model claim.</li><li>Runtime status and public claims fail closed when provider or reconciliation evidence is incomplete.</li></ul>`,
      },
      {
        id: "trust-boundaries",
        title: "Trust boundaries",
        body: `<table><thead><tr><th>Boundary</th><th>Control</th></tr></thead><tbody><tr><td>Provider to Neo</td><td>Signature or verification-token checks, size limits, durable deduplication.</td></tr><tr><td>Model to domain</td><td>Strict structured output, allowlisted state paths, typed tool registry, backend facts.</td></tr><tr><td>User to protected web</td><td>Phone-bound challenge, signed cookie, server session, ownership, role, CSRF.</td></tr><tr><td>Domain to provider</td><td>Stable command key, outbox delivery, certification gate, kill switch, reconciliation.</td></tr><tr><td>Finance</td><td>Balanced entries, immutable triggers, evidence-gated corrections and transfers.</td></tr></tbody></table>`,
      },
      {
        id: "limitations",
        title: "Known architectural limitations",
        body: `<p>Process-local observability is not a durable telemetry system. Privacy intake and a fail-closed completion assessment are implemented, but complete cross-domain deletion, anonymisation, legal-hold handling, and provider fulfilment remain open. Automatic risk/failure escalation, external staff notification, exact-target provider closure, and continuous financial scanners are also incomplete.</p>${sourceList(["docs/handbook/README.md", "src/dev-server.ts", "src/provider-runtime.ts", "src/privacy.ts", "src/finance/ledger.ts", "docs/audits/neo-systemic-product-reliability-audit.md"])}`,
      },
    ],
  },
  {
    slug: "runtime-topology",
    title: "Runtime topology and routing",
    description: "Process roles, host separation, readiness, shutdown, and deployment shape.",
    group: "Architecture",
    sections: [
      {
        id: "process-roles",
        title: "Process roles",
        body: `<p><code>PROCESS_ROLE=all</code> serves HTTP and polls the durable worker. <code>web</code> serves HTTP without worker polling. <code>worker</code> runs the worker without accepting the normal application surface. The current deployment may use one <code>all</code> instance; PostgreSQL claims and advisory locks provide the foundation for later separation.</p>${diagram(["flowchart LR", "  Proxy[HTTPS proxy] --> Web[web or all process]", "  Web --> DB[(PostgreSQL)]", "  Worker[worker or all process] --> DB", "  DB --> Worker", "  Worker --> Providers[Meta, PSP, courier]", "  Web --> Pages[Public and protected pages]"].join("\n"))}`,
      },
      {
        id: "hosts",
        title: "Host routing",
        body: `<table><thead><tr><th>Origin</th><th>Purpose</th></tr></thead><tbody><tr><td><code>shopwithneo.com</code></td><td>Marketing, legal pages, and early access.</td></tr><tr><td><code>app.shopwithneo.com</code></td><td>Protected buyer, seller, creator, and operations pages.</td></tr><tr><td><code>api.shopwithneo.com</code></td><td>Provider callbacks, liveness, readiness, and safe health summaries.</td></tr><tr><td><code>docs.shopwithneo.com</code></td><td>This public engineering and operations guide.</td></tr></tbody></table><p>All four origins can route to one container. In production, specialized origins are derived from the public origin when a deployment console leaves them equal. Explicit distinct origins win. Local development remains one-origin and exposes documentation under <code>/docs</code>.</p>`,
      },
      {
        id: "health-shutdown",
        title: "Health and graceful shutdown",
        body: `<p><code>/health</code> reports liveness and a deliberately limited beta summary. <code>/ready</code> executes a database query. Queue and provider health have separate endpoints. The Docker health check uses readiness.</p><p>On termination, the server stops accepting new work, clears the worker timer, waits for an in-flight worker pass, closes the HTTP listener, and then closes the database. Readiness is the correct deployment gate because a live process without database access cannot serve the system safely.</p>`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["src/dev-server.ts", "src/env.ts", "Dockerfile", "docs/DEPLOY_COOLIFY.md", "test/web.test.ts", "test/env.test.ts", "test/phase2-postgres-runtime.test.ts"])}`,
      },
    ],
  },
  {
    slug: "request-lifecycle",
    title: "End-to-end request lifecycle",
    description: "How HTTP requests, callbacks, worker claims, domain writes, and provider commands connect.",
    group: "Architecture",
    sections: [
      {
        id: "http-lifecycle",
        title: "HTTP lifecycle",
        body: `<p>The server applies a shared body cap and database-backed rate limits before routing. Host-aware root handling separates public, application, API, and docs behavior. Provider callbacks have dedicated verified routes. Remaining requests are passed to the web router, which resolves authentication, loads domain state, and renders HTML.</p><p>Errors are converted to bounded public responses. Structured observability records method, path, status, and duration without publishing secrets.</p>`,
      },
      {
        id: "callback-lifecycle",
        title: "Callback lifecycle",
        body: `${diagram(["sequenceDiagram", "  participant P as Provider", "  participant H as HTTP service", "  participant D as PostgreSQL", "  participant W as Durable worker", "  participant S as Domain service", "  P->>H: Signed callback", "  H->>H: Verify and normalize", "  H->>D: Insert inbox event", "  D-->>H: Committed or duplicate", "  H-->>P: HTTP 200", "  W->>D: Claim event with lease", "  W->>S: Process typed event", "  S->>D: Commit state and outbox", "  W->>D: Complete, retry, or dead-letter"].join("\n"))}<p>The HTTP response does not wait for OpenAI planning or provider delivery. Duplicate provider event IDs converge on the existing inbox record.</p>`,
      },
      {
        id: "command-lifecycle",
        title: "Outbound command lifecycle",
        body: `<p>When a workflow selects outbox delivery, the domain transaction stores the command with a stable idempotency key. A worker claims it with a lease, revalidates sensitive finance or fulfilment state where required, calls the provider, then records success, retryable failure, reconciliation state, or a terminal dead letter.</p><p>Unknown outcomes are not treated as ordinary failures. Meta, courier, payout, refund, and payment paths preserve provider references and use status or callback evidence to converge without blind duplication.</p>`,
      },
      {
        id: "failure-recovery",
        title: "Failure and recovery",
        body: `<table><thead><tr><th>Failure</th><th>Recovery</th></tr></thead><tbody><tr><td>Duplicate callback</td><td>Unique provider identity returns the existing receipt.</td></tr><tr><td>Worker crash</td><td>Lease expiry makes the item claimable again.</td></tr><tr><td>Transient provider error</td><td>Bounded retry with backoff and jitter.</td></tr><tr><td>Unknown provider outcome</td><td>Reconciliation rather than blind resend.</td></tr><tr><td>Terminal failure</td><td>Dead letter or owned operations queue with audit evidence.</td></tr><tr><td>Late conversation event</td><td>Read-only recording and fresh-confirmation recovery.</td></tr></tbody></table>`,
      },
    ],
  },
  {
    slug: "whatsapp",
    title: "WhatsApp ingestion and delivery",
    description: "Signed receipt, identity, ordering, native payloads, reply surfaces, and outbound delivery.",
    group: "Conversations",
    sections: [
      {
        id: "inbound",
        title: "Inbound receipt",
        body: `<p>Meta verification uses the configured verification token. Message callbacks require the provider signature. The adapter parses a normalized event, redacts sensitive invite or identity text, and commits a durable inbox envelope before acknowledging Meta.</p>${diagram(["sequenceDiagram", "  participant M as Meta", "  participant A as API", "  participant Q as inbox_events", "  participant W as Worker", "  participant C as Conversation", "  M->>A: Signed webhook", "  A->>A: Verify, parse, redact", "  A->>Q: Durable receipt", "  A-->>M: 200", "  W->>Q: Ordered claim", "  W->>C: Process one conversation turn", "  C->>Q: State, decision, and outbox"].join("\n"))}`,
      },
      {
        id: "identity-ordering",
        title: "Session identity and ordering",
        body: `<p>A WhatsApp session is unique by channel and canonical phone identity. The database stores state/schema versions, automation status, and the latest provider marker. PostgreSQL worker claims and advisory locks serialize one conversation. Compare-and-swap state updates reject stale writes.</p><p>Late messages are retained as read-only evidence; they cannot execute an old confirmation against newer state.</p>`,
      },
      {
        id: "native-payloads",
        title: "Native payload precedence",
        body: `<p>Signed native product selection, catalogue cart, Flow completion, and interactive reply payloads carry stronger transport meaning than a model guess about their text representation. They bypass irrelevant clarification and run deterministic handlers.</p><p>The default-off dynamic buyer checkout chooses one shop before products and prevents cross-shop composition. Its completion stages only the cart, quote, and pending confirmation. Native referred products and store-scoped carts remain compatibility fallbacks.</p>`,
      },
      {
        id: "reply-surfaces",
        title: "Reply surfaces",
        body: `<p>Buttons and lists are used only when the next step has bounded choices that the response actually presents. Product no-stock outcomes show the exact executed query and attach the six-row category list directly, so one tap opens Fashion, Beauty, Food, Gadgets, Home, and Deals; targeted questions and informational notices remain plain text. Structured checkout, seller-identity, and shop-first discovery tasks use signed WhatsApp Flows.</p><p>A valid native one-store cart opens one buyer checkout Flow for address, a fresh delivery quote, payment method, and review. The returned WhatsApp summary exposes <code>Pay Now</code>, <code>Edit Checkout</code>, and <code>Cancel</code>; only Pay Now creates the awaiting-payment order and payment request, without claiming the order is confirmed. Only provider-confirmed payment produces the buyer's payment and order confirmation plus bound tracking action. A definitive Meta Flow rejection preserves the cart behind <code>Resume Checkout</code> and <code>Get Help</code>, while ambiguous outcomes reconcile without risking a duplicate reply. Pure greetings preserve active workflow state and controls. Outbound messages are persisted with a stable relationship to the inbound event and response sequence.</p>`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["src/whatsapp.ts", "src/buyer-checkout-flow.ts", "src/whatsapp-flow-endpoint.ts", "src/provider-runtime.ts", "src/durable-queue.ts", "src/meta-commerce.ts", "test/buyer-checkout-flow.test.ts", "test/whatsapp-flow-endpoint.test.ts", "test/whatsapp.test.ts", "test/provider-runtime.test.ts", "test/phase2-postgres-runtime.test.ts"])}`,
      },
    ],
  },
  {
    slug: "conversation-planner",
    title: "Conversation planner and decision model",
    description: "OpenAI structured output, normalization, deterministic tools, and grounded response composition.",
    group: "Conversations",
    sections: [
      {
        id: "planner-contract",
        title: "Planner contract",
        body: `<p>The OpenAI Responses API returns a strict structured proposal: role context, intents, entities, confidence, missing information, constrained state changes, required tools, reply mode, proposed action, and an AQ2 semantic turn delta. The delta names dialogue acts, a buyer-discovery or public group-deal goal operation, constraint operations, a bounded outcome reference, and clarification intent. The response is validated and normalized before it can influence state. Backend grounding gives public group-deal language its own intent, semantic goal, and typed read instead of treating it as generic catalogue search.</p><p>The planner is an interpreter. It cannot write the database, reserve inventory, confirm payment, promise delivery, or authorize a refund.</p>`,
      },
      {
        id: "tool-plan",
        title: "Typed tool plan",
        body: `${diagram(["flowchart LR", "  Message[Buyer message] --> Planner[Structured proposal]", "  Planner --> Normalize[Validate and normalize]", "  Normalize --> Compile[Backend tool compiler]", "  Compile --> Reads[Authorized read tools]", "  Reads --> Facts[Grounded facts]", "  Compile --> Gate[Pending action gate]", "  Gate --> Action[One authorized action]", "  Facts --> Reply[Purpose-specific reply]", "  Action --> Reply", "  Compile --> Blocker[Explicit blocker]", "  Blocker --> Reply"].join("\n"))}<p><code>CONVERSATION_TOOL_REGISTRY</code> declares read/action kind, dependencies, authorization, and idempotency. Backend-owned requirements supplement planner output for order status, privacy intake, and digest-bound order/remedy confirmation.</p>`,
      },
      {
        id: "facts-and-blockers",
        title: "Facts and blockers",
        body: `<p>Read tools return typed facts for catalogue results, exact product details, inventory, seller reputation, and buyer-owned order status. Missing, unauthorized, or failed requirements produce blockers; the response cannot infer successful execution from a handler result shape.</p><p>Delivery answers fail closed without an exact address and current quote. Payment status comes from stored provider-confirmed state. Catalogue availability comes from published, active, in-stock backend results.</p>`,
      },
      {
        id: "clarification-recovery",
        title: "Clarification and recovery",
        body: `<p>A complete product request is searched even at moderate confidence. Low confidence asks a question only when the product identity is genuinely unresolved or the buyer expresses uncertainty. Obvious spelling mistakes may be corrected; uncertain corrections receive one targeted question.</p><p>With the AQ2 feature flag enabled, <code>neo-dialogue-policy-v2</code> validates read-only buyer discovery and authenticated order tracking. Discovery keeps the grounded constraint/outcome rules; tracking is limited to the <code>buyer_order_tracking</code> goal, no shopping constraints, and <code>get_order_status</code>. Consequential turns remain outside this policy.</p><p>AQ3 independently gates <code>neo-grounded-response-v5</code>. It binds recommendations and group deals to registered reads, checkout guidance to current cart/pending-action/tool facts, tracking results to a typed verified-buyer fact whose actor and order buyer IDs match, and support copy to the exact automation scope. Missing or denied tracking reads disclose no order facts. Purpose, facts, recovery, next step, copy, and the actual WhatsApp surface are recorded without changing confirmation or action authorization.</p>`,
      },
      {
        id: "verification",
        title: "Verification",
        body: `<p>Deterministic planner, policy, composer, compiler, authorization, and transcript tests form the normal gate. The 12-turn benchmark exercises the real isolated WhatsApp/database/catalogue path and asserts persisted evidence plus a zero-write boundary. AQ0–AQ6 are complete. AQ5 stores one redacted integrity-hashed replay envelope per normal decision; <code>ai:replay:conversation</code> uses SELECT-only export and offline validation/diff. <code>neo-conversation-tools-v23</code> covers every supported WhatsApp buyer and seller read/action boundary. <code>neo-conversation-candidate-adapter-v21</code> replays exact frozen results with zero database reads, writes, or provider calls. Governance and buyer actions require HMAC-attested result evidence bound to the exact decision, message, session, and actor; seller actions require independently loaded durable receipts plus authority and checkpoint/fulfilment bindings. Authorization, result, receipt, session, actor, subject, and redaction tampering fail closed. The final AQ6 audit inventories discovery, group deals, cart/checkout, tracking/remedies/reviews, privacy/support, registration/catalogue/publication, orders/fulfilment, payouts/protected handoff, customers/follow-up, and every named resume path.</p><p>Risk grading always selects corrections, repeated failures, low-confidence consequential turns, financial workflows, and support escalation while deterministically sampling ordinary turns. Atomic job claims plus attempt, provider-call, and estimated-cost ceilings bound execution. Human-approved suggestions alone enter regression intake, where the validated redacted replay through the reviewed decision is materialized as a versioned deterministic fixture and exportable bundle. The protected read-only conversation-quality dashboard reports loops, stale constraints, failed no-result recovery, corrections, tool/provider errors, overdue support SLA, escalation eligibility, grading state, alerts, and first-failure-layer clusters.</p>${sourceList(["db/migrations/054_conversation_replay_envelopes.sql", "db/migrations/055_conversation_quality_grading.sql", "src/whatsapp.ts", "src/conversation-policy.ts", "src/conversation-response.ts", "src/conversation-plan.ts", "src/conversation-state.ts", "src/conversation-replay.ts", "src/conversation-replay-runtime.ts", "src/conversation-candidate-capture.ts", "src/conversation-review.ts", "src/conversation-quality-operations.ts", "scripts/replay-conversation.ts", "scripts/conversation-quality-ops.ts", "test/conversation-policy.test.ts", "test/conversation-replay.test.ts", "test/conversation-review.test.ts", "test/conversation-quality-operations.test.ts", "test/assistant-quality-benchmark.test.ts", "test/whatsapp.test.ts"])}`,
      },
    ],
  },
  {
    slug: "conversation-state",
    title: "Conversation state, goals, tools, and pending actions",
    description: "Durable state, resumable work, tool evidence, confirmation, and human handoff.",
    group: "Conversations",
    sections: [
      {
        id: "state",
        title: "Constrained state",
        body: `<p>Conversation state stores buyer constraints, selected product/cart context, checkout progress, active goals, and the most recent grounded facts. Only allowlisted paths and operations can be applied. Every decision records previous and next state snapshots plus intents, entities, tools, and failure categories.</p>`,
      },
      {
        id: "goals-tools",
        title: "Goals and tool runs",
        body: `<p><code>conversation_goals</code> preserves executable checkpoints and blockers across unrelated turns. <code>conversation_tool_runs</code> records planned, completed, blocked, or deferred tool progress for a decision and optional goal. Open goals hydrate the next turn from backend records.</p><p>AQ1 adds a shadow buyer-commerce goal plus lifecycle-aware accepted constraints, search and blocker outcomes, result references, and exact source-message/tool provenance. AQ2 can consume the latest grounded search outcome for feature-flagged read-only buyer discovery and records the accepted semantic delta or rejection reasons.</p><p>AQ3 decisions can additionally persist a versioned grounded response composition. Completed AQ4 resolves fresh session-bounded product, active-cart, order, and named seller workflow references. Tracking and support are parent-linked child goals. Structured seller checkpoints preserve pending verification, product drafts, and payout views across interruptions, but resume revalidates current ownership and restores UI context only: it cannot publish a product, start verification, change an order, message a customer, or queue money movement. Pending-action confirmation, secure tracking access, and the support pause remain authoritative. The operations-only exact-session trace shows redacted goals, checkpoint data, dependencies, facts, recovery, copy, and surfaces. Historical backfill still copies only exact recorded search outcomes and never invents old intent or composition. General compensation and complete legacy reply migration remain partial.</p>`,
      },
      {
        id: "pending-actions",
        title: "Digest-bound pending actions",
        body: `${diagram(["stateDiagram-v2", "  [*] --> Pending: canonical payload and summary", "  Pending --> Executing: matching action ID and digest", "  Pending --> Cancelled: buyer cancels", "  Pending --> Expired: time limit", "  Pending --> Invalidated: facts changed", "  Executing --> Completed: domain transaction commits", "  Executing --> Pending: safe recovery before write", "  Completed --> [*]"].join("\n"))}<p>Order placement, unpaid cancellation, and refund requests use action-specific identifiers and a SHA-256-bound canonical payload. Free-form agreement cannot execute them. Execution revalidates ownership and the exact price, stock, address, quote, order, or payment snapshot before writing.</p>`,
      },
      {
        id: "support-handoff",
        title: "Human support handoff",
        body: `<p>A direct request for a person creates one open support case per conversation, appends a bounded transcript, and stores a resume checkpoint plus an explicit automation scope. Routine support is reviewed in parallel while shopping, tracking, and seller work remain usable. Order-specific support pauses only its typed subject. Only mandatory risk, security, legal, or system holds pause the whole conversation and require an assigned administrator to release them.</p><p>Automatic high-risk and repeated-failure escalation plus external staff notification remain incomplete.</p>`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["src/conversation-state.ts", "src/conversation-goals.ts", "src/conversation-shadow.ts", "src/pending-actions.ts", "src/support.ts", "db/migrations/030_goals_tools_cart.sql", "db/migrations/031_support_cases.sql", "db/migrations/050_conversation_shadow_state.sql", "test/whatsapp.test.ts", "test/web.test.ts", "test/pending-actions.test.ts", "test/support.test.ts"])}`,
      },
    ],
  },
  {
    slug: "commerce-language",
    title: "Nigerian commerce-language handling",
    description: "Deterministic interpretation of naira budgets and local shopping language.",
    group: "Conversations",
    sections: [
      {
        id: "responsibility",
        title: "Why normalization is backend-owned",
        body: `<p>Nigerian buyers naturally mix English, Pidgin, shorthand, and implied naira values. The planner records interpreted entities for observability, but deterministic parsing of the original message protects price constraints from being dropped or altered before catalogue search.</p>`,
      },
      {
        id: "price-forms",
        title: "Supported price forms",
        body: `<table><thead><tr><th>Buyer phrase</th><th>Canonical constraint</th></tr></thead><tbody><tr><td><code>30k to 40k</code></td><td>₦30,000 minimum and ₦40,000 maximum</td></tr><tr><td><code>30 to 40k</code></td><td>Shared scale produces the same range</td></tr><tr><td><code>30k reach 40k</code></td><td>Inclusive range</td></tr><tr><td><code>no pass 40k</code></td><td>₦40,000 maximum</td></tr><tr><td><code>my budget na 40k</code></td><td>₦40,000 maximum</td></tr></tbody></table><p>Bounds become integer minor units before database filtering. The model cannot replace or discard a deterministic budget.</p>`,
      },
      {
        id: "search-behavior",
        title: "Search and failure behavior",
        body: `<p>If the model omits the product entity, the original message remains the product-query fallback. A complete request with no matching product in range returns the same truthful any-seller no-stock outcome. Price language never invents availability or seller suitability.</p>`,
      },
      {
        id: "tests",
        title: "Evidence and tests",
        body: `${sourceList(["src/commerce-language.ts", "src/conversation-state.ts", "src/whatsapp.ts", "test/commerce-language.test.ts", "scripts/conversation-eval-corpus.ts", "scripts/openai-conversation-smoke.ts"])}`,
      },
    ],
  },
  {
    slug: "catalogue",
    title: "Product discovery and Meta Commerce",
    description: "Published catalogue search, relevance, reputation facts, and Meta SKU projection.",
    group: "Commerce",
    sections: [
      {
        id: "discovery",
        title: "Published discovery",
        body: `<p><code>searchPublishedProducts()</code> searches published products from active stores with active, in-stock variants. Buyer price constraints are enforced in integer minor units. Meaningful product terms must match, one variant per product is returned, and ordering is deterministic.</p><p>Recommendations reuse the executed search result. They cannot invent price, stock, delivery speed, or seller verification.</p>`,
      },
      {
        id: "relevance-repair",
        title: "Relevance and title repair",
        body: `<p>Search normalization handles safe spelling correction and prevents partial-word false positives such as treating a requested named wearable as an air fryer. The title-repair command selects price-matched catalogue records and writes an audit record; it is an explicit operational command, not automatic mutation during buyer search.</p>`,
      },
      {
        id: "meta-projection",
        title: "Meta Commerce projection",
        body: `${diagram(["flowchart LR", "  Products[(Published products and variants)] --> Project[Deterministic projection]", "  Project --> Fingerprint[Catalogue fingerprint]", "  Fingerprint --> Lock[Per-catalogue advisory lock]", "  Lock --> Pending[(Pending mappings)]", "  Pending --> Meta[Meta Commerce API]", "  Meta --> Final[(Synced or failed mappings)]", "  Cart[Native product/cart payload] --> Resolve[Retailer ID resolution]", "  Resolve --> Final"].join("\n"))}<p>Stable SKU retailer IDs map Meta catalogue items back to Neo variants. Synchronization is serialized per catalogue, writes pending/final batches atomically around provider delivery, and treats an unchanged fingerprint as a no-op. HTTPS image requirements and catalogue scope are enforced.</p>`,
      },
      {
        id: "failure-boundary",
        title: "Failure and certification boundary",
        body: `<p>A provider failure records failed mapping state for safe retry. Native list ordering follows the requested input order. Meta synchronization may be implemented and tested without being certified for a particular production account or credential rotation.</p>${sourceList(["src/catalog.ts", "src/meta-commerce.ts", "scripts/meta-commerce-setup.ts", "test/catalog.test.ts", "test/meta-commerce.test.ts"])}`,
      },
    ],
  },
  {
    slug: "checkout-orders",
    title: "Cart, checkout, order, and inventory lifecycle",
    description: "Normalized carts, quotation, confirmation, reservation, conversion, and order transitions.",
    group: "Commerce",
    sections: [
      {
        id: "cart",
        title: "Normalized cart",
        body: `<p>One active cart exists per buyer, merchant, and channel. Cart items reference exact variants and keep quantity, title, price, and weight snapshots. Each mutation increments a version and recomputes subtotal/currency. Buyer ownership and merchant/store consistency are checked before any write.</p>`,
      },
      {
        id: "checkout",
        title: "Native cart to checkout",
        body: `${diagram(["sequenceDiagram", "  participant B as Buyer", "  participant W as WhatsApp", "  participant D as Domain", "  participant DB as PostgreSQL", "  B->>W: Native same-shop cart", "  W->>D: Replace active cart", "  D->>DB: Versioned cart and audit", "  W-->>B: Request address", "  B->>W: Address Flow", "  W->>D: Quote aggregate weight", "  D-->>W: Current quote with expiry", "  W-->>B: Canonical order summary", "  B->>W: Action-specific confirmation", "  W->>D: Revalidate every item and quote", "  D->>DB: Address, order, items, reservations, cart conversion", "  D->>DB: Queue payment initialization"].join("\n"))}<p>Cross-seller or cross-shop carts fail without writes. Confirmation binds the exact cart version, address, delivery quote, total, currency, and expiry.</p>`,
      },
      {
        id: "inventory-order",
        title: "Inventory and order state",
        body: `${diagram(["stateDiagram-v2", "  [*] --> awaiting_payment", "  awaiting_payment --> paid: provider confirmation", "  awaiting_payment --> cancelled: buyer cancellation", "  paid --> accepted", "  accepted --> preparing", "  preparing --> ready_for_dispatch", "  ready_for_dispatch --> dispatched", "  dispatched --> in_transit", "  in_transit --> delivered", "  delivered --> completed", "  paid --> disputed", "  paid --> refund_requested", "  refund_requested --> refunded"].join("\n"))}<p>Inventory changes use an append-only ledger. Reservation, order items, totals, and cart conversion commit atomically. Cancellation releases reserved stock once. Dispatch and return paths add new ledger entries rather than editing history.</p>`,
      },
      {
        id: "concurrency",
        title: "Concurrency and recovery",
        body: `<p>Advisory locks and guarded updates prevent overselling and duplicate conversion. Revalidation catches changed price, stock, ownership, address, quote, or cart version before consequential writes. A stale summary is invalidated and must be replaced with current facts.</p>${sourceList(["src/orders.ts", "src/catalog.ts", "src/pending-actions.ts", "db/migrations/030_goals_tools_cart.sql", "test/orders.test.ts", "test/phase3.e2e.test.ts"])}`,
      },
      {
        id: "retention",
        title: "Guarded post-purchase and retention paths",
        body: `<p>Six default-off flags independently guard seller attention, buyer post-purchase controls, reorder, saved intents, alerts, and personalisation. Seller attention is a zero-write projection of current support, dispute, shipment, order, consent, and inventory records. Address and delivery-window requests create order-bound support subjects and never modify a courier booking.</p><p>Reorder revalidates every original seller, store, product, variant, quantity, price, and stock fact. Unavailable items and changed prices require explicit buyer choices. Success creates only one active cart; it reserves no inventory, creates no order or payment, and requires a fresh quote plus the normal confirmation path.</p><p>Saved-intent alert delivery remains blocked until privacy fulfilment, purpose consent, exact template approval, exact provider-target certification, opt-out, and reconciliation drills pass.</p>${sourceList(["docs/NEO_RETENTION_PLAN.md", "src/seller-attention.ts", "src/buyer-retention.ts", "src/saved-intents.ts", "src/retention-notifications.ts", "db/migrations/066_retention_foundations.sql", "db/migrations/067_saved_intents_notifications.sql", "test/retention.test.ts"])}`,
      },
    ],
  },
  {
    slug: "payments-logistics",
    title: "Payment and shipment architecture",
    description: "Hosted checkout, signed confirmation, quote and booking boundaries, tracking, and reconciliation.",
    group: "Commerce",
    sections: [
      {
        id: "payments",
        title: "Hosted payment lifecycle",
        body: `<p>Neo initializes a hosted Paystack or Flutterwave checkout from a server-owned order total and stable reference. The browser redirect is not proof of payment. Signed callbacks are durably received and must match provider reference, allowed status, amount, currency, order ID, and order number before confirmation.</p><p>Provider or administrator confirmation commits payment/order state with the capture allocation journal. Duplicate callbacks converge on one event and one financial posting. Manual receipt upload is evidence for operations review, not automatic payment confirmation.</p>`,
      },
      {
        id: "logistics",
        title: "Quote, booking, and tracking",
        body: `<p>Delivery quotes bind provider, service, fee, route, promised window, and expiry. A quote does not book a courier. Booking uses the accepted quote and a stable command key. Tracking callbacks are signature-verified, durable, idempotent, and synchronize legal shipment/order transitions.</p><p><code>manual</code> explicitly disables automated courier calls. Sandbox logistics may exercise booking and tracking state without contacting a courier; it is not live fulfilment.</p>`,
      },
      {
        id: "state-progression",
        title: "Combined progression",
        body: `${diagram(["flowchart LR", "  Order[Awaiting payment] --> Hosted[Hosted checkout]", "  Hosted --> Callback[Signed payment callback]", "  Callback --> Paid[Paid order and capture journal]", "  Paid --> Quote[Current courier quote]", "  Quote --> Book[Outbox booking command]", "  Book --> Track[Signed tracking callbacks]", "  Track --> Delivered[Delivered order]", "  Delivered --> Complete[Completion and settlement release]"].join("\n"))}<p>Every arrow is conditional. Disabled providers, missing certification, expired quotes, invalid callbacks, disputes, risk holds, or reconciliation divergence stop forward progress.</p>`,
      },
      {
        id: "failure-reconciliation",
        title: "Failure and reconciliation",
        body: `<p>Known transient failures use bounded retry. Unknown checkout, refund, booking, or transfer outcomes enter provider-specific reconciliation. A provider success is never inferred from a timeout. General live refund and courier-booking availability remains gated by exact-target evidence.</p>${sourceList(["src/payments.ts", "src/shipments.ts", "src/provider-runtime.ts", "test/payments.test.ts", "test/shipments.test.ts"])}`,
      },
    ],
  },
  {
    slug: "trust-support",
    title: "Reviews, disputes, returns, uploads, and support",
    description: "Post-purchase trust controls and their ownership boundaries.",
    group: "Commerce",
    sections: [
      {
        id: "reviews",
        title: "Verified reviews",
        body: `<p>Only the buyer who owns a delivered or completed order can create its review, and the database permits one review per order. Public aggregates include published reviews only and use deterministic ordering. Hidden reviews do not affect public summaries.</p>`,
      },
      {
        id: "disputes-returns",
        title: "Disputes and return cases",
        body: `<p>A buyer-authenticated order can open one of the supported return/dispute types when its state is eligible. Legal transitions, evidence requirements, buyer/order/merchant scope, order changes, and audit snapshots commit together. Operations records a resolution; provider money movement remains a separate gated workflow.</p>`,
      },
      {
        id: "uploads",
        title: "Private evidence uploads",
        body: `<p>Private uploads validate purpose, owner, order, content type, extension, and size. Objects are not public assets. A failed metadata transaction cleans up the object; deletion removes metadata with best-effort object cleanup. Protected readback rechecks ownership or administrative authority.</p>`,
      },
      {
        id: "support",
        title: "Conversation support",
        body: `<p>Support cases preserve a transcript/resume checkpoint and declare whether they affect no automation, one typed subject, or the whole conversation. The operations queue exposes that scope with severity, SLA, assignee, and bounded transcript. Cross-admin ownership is rejected. Resolution requires notes; only mandatory conversation holds need an explicit automation release.</p><p>Privacy-request intake is a separate audited queue. Completion is fail-closed: the default-on guard records an append-only versioned category assessment and keeps the request non-terminal when any deletion or anonymisation postcondition is unproved. Full automated fulfilment is not implemented.</p>`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["src/reviews.ts", "src/disputes.ts", "src/uploads.ts", "src/support.ts", "src/privacy.ts", "test/phase5.e2e.test.ts", "test/support.test.ts", "test/security.test.ts"])}`,
      },
    ],
  },
  {
    slug: "authentication-security",
    title: "Authentication, authorization, security, and privacy",
    description: "Scoped sessions, ownership, CSRF, signatures, encryption, redaction, and privacy boundaries.",
    group: "Trust and data",
    sections: [
      {
        id: "auth-model",
        title: "Phone-bound authentication",
        body: `${diagram(["flowchart TB", "  WhatsApp[Verified phone identity] --> Challenge[One-time challenge]", "  Challenge --> Buyer[Order-scoped buyer session]", "  Challenge --> Seller[Merchant-bound seller session]", "  Challenge --> Creator[Creator-bound session]", "  Challenge --> Admin[Role-revalidated admin session]", "  Buyer --> Ownership[Resource ownership checks]", "  Seller --> Ownership", "  Creator --> Ownership", "  Admin --> Role[Role and step-up checks]", "  Ownership --> CSRF[CSRF on state-changing forms]", "  Role --> CSRF"].join("\n"))}<p>Challenges are hashed, expiring, and one-time. Session cookies are signed and HTTP-only; production cookies are secure. Verification revalidates the expected phone, user, role, merchant, creator, or order binding.</p>`,
      },
      {
        id: "authorization",
        title: "Authorization and ownership",
        body: `<p>Buyer pages are order scoped. Seller pages resolve the owner and merchant from the server session. Creator pages resolve the creator record. Administrative pages require support, operations, or super-admin roles depending on the action. State-changing forms require a session-bound CSRF token.</p><p>Provider callbacks do not use user sessions; they require their provider signature or verification token and then pass through durable idempotent receipt.</p>`,
      },
      {
        id: "defence-in-depth",
        title: "Defence in depth",
        body: `<ul><li>Shared request-body and stricter upload limits.</li><li>Database-backed rate limits for authentication and callbacks.</li><li>Hosted payment pages; no raw card storage.</li><li>Private object storage and protected readback.</li><li>Encryption or masking for sensitive provider recipient references.</li><li>Redaction for identity-number text, beta invite secrets, logs, audits, and evidence.</li><li>PostgreSQL constraints, advisory locks, and immutable financial triggers.</li><li>Production environment validation rejects mocks and unsafe delivery combinations.</li></ul>`,
      },
      {
        id: "privacy",
        title: "Privacy boundary",
        body: `<p>Ordinary WhatsApp chat must not request or store BVN/NIN. Neo does not collect BVN. Seller NIN enters only through the signed, expiring seller-identity Flow; it is encrypted while the Dojah request is queued, matched on legal name and the NIN-registered phone, then purged with the submitted legal name after every terminal attempt. Live identity verification remains unavailable until the exact Dojah account and deployment target are certified.</p><p>Privacy intake creates one open audited request per canonical phone and supports controlled review transitions. A default-on terminal-state guard records redacted category outcomes and returns <code>fulfilment_blocked</code> instead of <code>completed</code> while any postcondition is missing. Automated field-level deletion/anonymization, legal holds, and provider fulfilment are not complete. Public documentation therefore describes request intake and guarded review, not completed erasure.</p>${sourceList(["src/nin-verification.ts", "src/whatsapp-flow-contracts.ts", "assets/whatsapp-flows/seller-verification.json", "src/privacy.ts", "db/migrations/069_privacy_fulfilment_guard.sql", "test/nin-verification.test.ts", "test/phase2-postgres-runtime.test.ts"])}`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["src/buyer-auth.ts", "src/seller-auth.ts", "src/creator-auth.ts", "src/admin-auth.ts", "src/rate-limit.ts", "src/uploads.ts", "src/privacy.ts", "src/env.ts", "test/security.test.ts"])}`,
      },
    ],
  },
  {
    slug: "database",
    title: "Database architecture and migration guide",
    description: "PostgreSQL runtime contract, schema milestones, constraints, locks, and migration safety.",
    group: "Trust and data",
    sections: [
      {
        id: "runtime-contract",
        title: "Runtime contract",
        body: `<p>PostgreSQL is required for local development, every automated test, and production. <code>AppDatabase</code> exposes async <code>query</code>, <code>queryOne</code>, <code>execute</code>, <code>transaction</code>, <code>withAdvisoryLock</code>, and <code>close</code>. Tests use disposable PostgreSQL schemas and application SQL uses PostgreSQL-numbered parameters.</p><p>SQLite is not an application or test database. It remains available only to the historical one-way migration-source reader.</p>`,
      },
      {
        id: "schema-domains",
        title: "Schema domains",
        body: `<table><thead><tr><th>Domain</th><th>Representative tables</th></tr></thead><tbody><tr><td>Identity and audit</td><td><code>users</code>, <code>addresses</code>, <code>merchants</code>, <code>stores</code>, <code>audit_logs</code></td></tr><tr><td>Commerce</td><td><code>products</code>, <code>product_variants</code>, <code>inventory_ledger</code>, <code>carts</code>, <code>cart_items</code>, <code>orders</code>, <code>order_items</code></td></tr><tr><td>Conversation</td><td><code>chat_sessions</code>, <code>message_events</code>, <code>conversation_decisions</code>, <code>conversation_goals</code>, <code>pending_actions</code></td></tr><tr><td>Durability</td><td><code>inbox_events</code>, <code>outbox_commands</code>, sequence and rate-limit tables</td></tr><tr><td>Trust</td><td>Reviews, return cases, private uploads, privacy requests, and support cases/events</td></tr><tr><td>Finance</td><td>Accounts, journals, payouts, recipients, attempts, evidence, reserves, negative balances, and reconciliation periods/cases</td></tr><tr><td>Provider safety</td><td>Certification runs, checks, revocations, catalogue mappings, and callback evidence</td></tr></tbody></table>`,
      },
      {
        id: "invariants",
        title: "Important invariants",
        body: `<ul><li>Unique provider event and business idempotency keys.</li><li>One active cart per buyer/merchant/channel.</li><li>One open pending action by type and conversation.</li><li>One open support case per conversation and one open privacy deletion request per phone.</li><li>One active payout recipient/account where required.</li><li>Append-only inventory, audit, certification, reconciliation evidence, and financial journals.</li><li>Partial indexes express active/open uniqueness without deleting history.</li><li>Advisory locks serialize conversations, inventory-sensitive workflows, recipients, payouts, certification, and reconciliation.</li></ul>`,
      },
      {
        id: "migration-guide",
        title: "Migration guide",
        body: `${code("npm run db:start\nnpm run db:migrate\nnpm test\nPOSTGRES_DATABASE_URL=postgresql://... npm run db:migrate:postgres", "shell")}<p>Migrations are ordered SQL files in <code>db/migrations</code>. New migrations target PostgreSQL, preserve existing data, and add deterministic tests. Never rewrite a migration that has shipped; add a later migration.</p><p>The SQLite-to-PostgreSQL copy command is a historical controlled cutover tool with dry-run and apply modes. It validates counts, checksums, foreign keys, money, inventory, and queue sequencing. It is not a runtime or synchronization service.</p>`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["src/db.ts", "src/migrate.ts", "src/postgres-migrations.ts", "src/database-copy.ts", "db/migrations/", "test/migration-sql.test.ts", "test/phase2-postgres-runtime.test.ts"])}`,
      },
    ],
  },
  {
    slug: "durable-worker",
    title: "Durable inbox, outbox, and worker processing",
    description: "Claims, leases, ordering, retry, dead letters, replay, and reconciliation.",
    group: "Trust and data",
    sections: [
      {
        id: "records",
        title: "Durable records",
        body: `<p><code>inbox_events</code> stores verified callback envelopes, provider identity, conversation key, occurrence marker, payload hash, status, attempts, lease, result, and error. <code>outbox_commands</code> stores command type, aggregate/action identity, stable key, canonical payload, provider, delivery status, attempts, lease, provider reference, and reconciliation state.</p>`,
      },
      {
        id: "worker-loop",
        title: "Worker loop",
        body: `${diagram(["stateDiagram-v2", "  [*] --> Pending", "  Pending --> Processing: claim with SKIP LOCKED and lease", "  Processing --> Completed: handler succeeds", "  Processing --> Pending: retryable failure and backoff", "  Processing --> Reconciling: outcome unknown", "  Processing --> DeadLetter: terminal or exhausted", "  Reconciling --> Completed: provider evidence", "  Reconciling --> Pending: proven not delivered", "  DeadLetter --> Pending: audited safe replay"].join("\n"))}<p>The application runs bounded worker passes and prevents overlapping passes within one process. PostgreSQL claim ordering, leases, and advisory conversation locks protect multi-process behavior.</p>`,
      },
      {
        id: "replay-policy",
        title: "Replay and reconciliation policy",
        body: `<p>Generic queue operations can inspect, show, replay, and reconcile ordinary commands. Financial commands fail closed in generic replay/resolution paths and must use provider-specific evidence services. An operator must never convert an ambiguous timeout into another transfer or refund without proving the provider state.</p>`,
      },
      {
        id: "operations",
        title: "Operational signals",
        body: `<p>Queue health exposes counts, not payloads. Dead letters and reconciliation items are visible to protected operations and explicit commands. Current process-local counters are useful diagnostics but do not replace durable metrics, alerting, or service-level objectives.</p>${sourceList(["src/durable-queue.ts", "src/provider-runtime.ts", "scripts/queue-ops.ts", "db/migrations/026_conversation_inbox_outbox.sql", "test/durable-queue.test.ts", "test/provider-runtime.test.ts"])}`,
      },
    ],
  },
  {
    slug: "financial-ledger",
    title: "Settlement policy and financial ledger",
    description: "Ownership allocation, balanced journals, held and available balances, and immutable evidence.",
    group: "Finance",
    sections: [
      {
        id: "policy",
        title: "Settlement policy",
        body: `<p>Immutable policy <code>platform-collected-ngn-v1</code> supports NGN platform-collected settlement. The merchant owns merchandise proceeds after seller-funded discounts and creator commission. The creator owns attributed commission. The courier owns the delivery fee. Neo owns service revenue and bears PSP charges.</p><p>Values are integer minor units. Percentage commission rounds down. Non-zero tax and unsupported currency fail closed. Policy changes require a new version rather than mutation.</p>`,
      },
      {
        id: "capture-allocation",
        title: "Capture allocation",
        body: `${diagram(["flowchart LR", "  Capture[Buyer captured total] --> Clearing[Provider clearing asset]", "  Capture --> Merchant[Merchant held payable]", "  Capture --> Creator[Creator held payable]", "  Capture --> Courier[Courier payable]", "  Capture --> Neo[Neo revenue]", "  PSP[PSP charge] --> NeoCost[Neo expense]", "  Complete[Completed order] --> Available[Merchant and creator available payables]"].join("\n"))}<p>Every captured minor unit is assigned exactly once. Payment confirmation and its capture journal commit atomically. Completion reclassifies eligible merchant and creator ownership from held to available; a hold changes availability, not ownership.</p>`,
      },
      {
        id: "ledger-model",
        title: "Ledger model",
        body: `<p>Currency-scoped accounts carry owner type, owner ID, account class, and purpose. A journal header has a unique source and idempotency key, policy version, optional reversal link, and immutable metadata. Entries carry debit or credit direction and must balance per currency before commit.</p><p>Database triggers reject updates and deletes. Corrections use an explicit reversing journal. Changed replay of an existing idempotency key is rejected.</p>`,
      },
      {
        id: "balances-limits",
        title: "Balances and limitations",
        body: `<p>Payout rows derive from funded available ledger balances, not the gross payment. Disputes, refunds, risk, reserves, and financial divergence can hold availability. Provider-confirmed transfers post a separate journal.</p><p>The ledger being implemented, tested, or deployed does not mean live payouts or refunds are enabled. Money movement also requires a verified recipient, exact provider evidence, kill-switch enablement, certification, and clear reconciliation state.</p>${sourceList(["src/finance/settlement-policy.ts", "src/finance/ledger.ts", "db/migrations/032_financial_ledger.sql", "test/settlement-policy.test.ts", "test/financial-ledger.test.ts"])}`,
      },
    ],
  },
  {
    slug: "payouts-recovery",
    title: "Payouts, refunds, chargebacks, reserves, and recovery",
    description: "Recipient verification, transfer attempts, compensation, negative balances, and convergence.",
    group: "Finance",
    sections: [
      {
        id: "recipient",
        title: "Payout recipient lifecycle",
        body: `<p>Seller and creator owners give consent and enter a provider-hosted protected verification flow. Neo stores encrypted or masked provider references, not raw identity documents. Operations reviews eligibility and one active recipient. Replacement introduces a cooling period. Bank-name resolution alone is not payout eligibility.</p>`,
      },
      {
        id: "transfer",
        title: "Transfer lifecycle",
        body: `${diagram(["stateDiagram-v2", "  [*] --> Eligible: funded, available, verified", "  Eligible --> Queued: stable attempt and outbox", "  Queued --> Processing: delivery-time revalidation", "  Processing --> Paid: provider-confirmed evidence", "  Processing --> Reconciling: ambiguous outcome", "  Processing --> Failed: terminal rejection", "  Reconciling --> Paid: callback or poll success", "  Reconciling --> Failed: confirmed provider failure"].join("\n"))}<p>Queueing and delivery revalidate owner scope, recipient, risk, cooling, funded balance, policy, provider limits, kill switch, certification, and financial reconciliation. Generic replay cannot execute a transfer.</p>`,
      },
      {
        id: "refund-recovery",
        title: "Refund and chargeback recovery",
        body: `${diagram(["flowchart LR", "  Request[Buyer refund request] --> Gate[Eligibility and kill switch]", "  Gate --> Command[Stable provider command]", "  Command --> Evidence[Callback, poll, or reviewed evidence]", "  Evidence --> Reverse[Original-owner compensation journal]", "  Reverse --> Hold[Reserve and payout freeze]", "  Hold --> Negative[Visible negative balance if already paid]", "  Future[Future capture] --> Offset[Atomic recovery offset]", "  Negative --> Offset"].join("\n"))}<p>Full and partial adjustments reverse the original allocation, not a guessed split. Already-paid losses remain visible and are recovered from future settlement without editing history. Duplicate and conflicting events are retained as evidence and converge on one legal state.</p>`,
      },
      {
        id: "availability",
        title: "Production availability",
        body: `<p>${status("Implemented and tested", "good")} Recipient, Paystack transfer, signed callback, reconciliation, refund, reserve, negative-balance, and protected operations machinery.</p><p>${status("Disabled or uncertified", "warn")} General live payout transfers and live refunds. Paystack is the selected live payout adapter, but the exact production target is not yet certified and both money-movement switches remain fail-closed. Closed-beta sandbox payout moves no money; test-mode refunds are not live-money evidence.</p>${sourceList(["src/payout-provider.ts", "src/payout-verification.ts", "src/payout-execution.ts", "src/payout-reconciliation.ts", "src/payment-adjustments.ts", "test/payout-provider.test.ts", "test/payout-execution.test.ts", "test/payment-adjustments.test.ts"])}`,
      },
    ],
  },
  {
    slug: "providers-certification",
    title: "Provider adapters, certification, and feature gating",
    description: "Adapter contracts, exact-target evidence, kill switches, and safe public status.",
    group: "Finance",
    sections: [
      {
        id: "adapters",
        title: "Adapter inventory",
        body: `<table><thead><tr><th>Concern</th><th>Runtime adapters</th><th>Safe fallback</th></tr></thead><tbody><tr><td>WhatsApp</td><td>Meta Cloud API</td><td>Signed deterministic provider double</td></tr><tr><td>Planning</td><td>OpenAI Responses API</td><td>Deterministic planner</td></tr><tr><td>Payment</td><td>Paystack direct transfer, Paystack/Flutterwave hosted web checkout</td><td>Provider double; WhatsApp hosted fallback is disabled</td></tr><tr><td>Seller identity</td><td>Dojah NIN lookup</td><td>Disabled until exact certification; no BVN/chat fallback</td></tr><tr><td>Logistics</td><td>Kwik, Sendbox</td><td>Explicit manual disablement or sandbox beta</td></tr><tr><td>Uploads</td><td>MinIO-compatible storage</td><td>Private local test storage</td></tr><tr><td>Payout</td><td>Paystack recipients and transfers</td><td>Disabled production switch or sandbox double</td></tr></tbody></table>`,
      },
      {
        id: "certification-model",
        title: "Exact-target certification",
        body: `<p>Certification binds a capability to the exact environment, provider, adapter version, credential-rotation label, callback URL, time window, and reviewed checks. Runs, checks, and revocations are immutable. Missing, expired, revoked, mismatched, or failed evidence blocks new external side effects while leaving callbacks, status reads, reconciliation, and cleanup available.</p><p>Deterministic tests prove the gate. They cannot certify a deployment. A provider API read or a successful sandbox flow is not certification.</p>`,
      },
      {
        id: "feature-gates",
        title: "Feature gates",
        body: `<ul><li><code>AUTOMATED_COMMERCE_WRITES_ENABLED</code> controls consequential automated commerce writes.</li><li><code>PAYOUT_TRANSFERS_ENABLED</code> independently controls payout delivery.</li><li><code>PAYMENT_REFUNDS_ENABLED</code> independently controls provider refund delivery.</li><li>Delivery modes select direct or durable outbox behavior; production automated writes require outbox.</li><li>Closed-beta provider writes are phone scoped and do not waive certification for public launch.</li><li>Unresolved critical financial reconciliation blocks payout queueing and delivery.</li></ul>`,
      },
      {
        id: "public-private",
        title: "Public and private evidence",
        body: `<p>Public health exposes capability, provider, whether certification is required, validity, and expiry only. It does not expose credential labels, evidence payloads, provider references, private callback details, or internal deployment identifiers.</p><p>The repository-only certification runbook contains controlled drill requirements. Operators must keep credentials and evidence in protected storage and avoid real customer data.</p>${sourceList(["src/provider-certification.ts", "src/provider-canary.ts", "docs/PROVIDER_CERTIFICATION.md", "test/provider-certification.test.ts", "test/provider-canary.test.ts"])}`,
      },
    ],
  },
  {
    slug: "development",
    title: "Local development and environment reference",
    description: "Supported local runtime, configuration groups, migrations, and safe provider defaults.",
    group: "Build and operate",
    sections: [
      {
        id: "quickstart",
        title: "Quick start",
        body: `${code("cp .env.example .env\nnpm ci\nnpm run env:check\nnpm run db:migrate\nnpm run dev", "shell")}<p>Node.js 24, npm, and a local PostgreSQL database are required. Mock providers are the safe local default. Do not enable a live adapter merely to make local development work.</p>`,
      },
      {
        id: "environment-groups",
        title: "Environment-variable groups",
        body: `<table><thead><tr><th>Group</th><th>Variables</th><th>Purpose</th></tr></thead><tbody><tr><td>Origins/runtime</td><td><code>APP_ENV</code>, public/app/API/docs URLs, host, port, process role</td><td>Environment, host separation, and process topology.</td></tr><tr><td>Database</td><td><code>DATABASE_URL</code>, <code>POSTGRES_DATABASE_URL</code></td><td>Runtime and explicit migration/test target.</td></tr><tr><td>Provider selection</td><td>Mock flags and provider names</td><td>Select a reviewed adapter or safe double.</td></tr><tr><td>Delivery/gates</td><td>Delivery modes, commerce, payout, refund, and beta flags</td><td>Control external writes and sandbox boundaries.</td></tr><tr><td>Certification</td><td>Environment and credential-version labels</td><td>Bind non-secret deployment identity to evidence.</td></tr><tr><td>Secrets</td><td>Provider tokens, webhook secrets, session secret, OTP pepper, AI key</td><td>Server-only secret store values; never public or committed.</td></tr><tr><td>Uploads</td><td>MinIO endpoint, keys, bucket, region, private directory</td><td>Private object storage.</td></tr></tbody></table><p><code>.env.example</code> is the authoritative field-level reference. It contains placeholders only.</p>`,
      },
      {
        id: "validation",
        title: "Validation behavior",
        body: `<p>Production rejects mock providers. Automated commerce writes require outbox delivery. Payout and refund gates fail closed when their provider or certification boundary is missing. Runtime database configuration accepts PostgreSQL only. Live tests are opt-in.</p><p>Environment errors are startup failures, not warnings. Fix the configuration rather than bypassing validation.</p>`,
      },
      {
        id: "safe-commands",
        title: "Safe commands",
        body: `${code("npm run db:start\nnpm run env:check\nnpm run typecheck\nnpm test\nnpm audit --omit=dev\nnpm run docs:check", "shell")}<p>Provider canaries and live AI smokes are intentionally not part of routine local setup. They require the correct target, credentials, cost/side-effect approval, and the relevant runbook.</p>${sourceList(["README.md", ".env.example", "src/env.ts", "src/db.ts", "test/env.test.ts"])}`,
      },
    ],
  },
  {
    slug: "testing-evaluation",
    title: "Testing, evaluation, and release gates",
    description: "Deterministic PostgreSQL coverage, concurrency, provider contracts, and OpenAI smoke tests.",
    group: "Build and operate",
    sections: [
      {
        id: "test-layers",
        title: "Test layers",
        body: `<table><thead><tr><th>Layer</th><th>Purpose</th></tr></thead><tbody><tr><td>Pure/unit</td><td>Money allocation, state transitions, parsing, rendering, and validation.</td></tr><tr><td>Service integration</td><td>PostgreSQL writes, ownership, idempotency, callbacks, and audits.</td></tr><tr><td>End-to-end</td><td>Buyer, seller, creator, support, admin, payment, shipment, and finance journeys.</td></tr><tr><td>Concurrency</td><td>Two-connection claims, one-time challenges, inventory, carts, recipients, payouts, and support cases.</td></tr><tr><td>PostgreSQL</td><td>Runs the complete corpus, including race and lock cases, with zero database-specific skips.</td></tr><tr><td>Provider contracts</td><td>Deterministic adapters, signature checks, retry, ambiguity, and certification gates.</td></tr></tbody></table>`,
      },
      {
        id: "baseline",
        title: "Baseline gate",
        body: `${code("npm run db:start\nnpm run env:check\nnpm run typecheck\nnpm test\nnpm audit --omit=dev\nnpm run docs:check\ngit diff --check", "shell")}<p>CI runs environment validation, type checking, a dependency audit, PostgreSQL migrations, and the complete PostgreSQL test suite. Documentation checks validate page inventory, internal links, anchors, diagrams, and required disclosure vocabulary.</p>`,
      },
      {
        id: "ai-evaluation",
        title: "OpenAI evaluation and smoke tests",
        body: `<p>The recorded conversation corpus covers buyer and seller intent, Nigerian English/Pidgin, spelling, role changes, unsafe requests, price ranges, and regressions. <code>ai:smoke:openai</code> exercises structured planner scenarios. <code>ai:smoke:conversation</code> seeds an isolated catalogue and runs the real session, router, tool plan, search, clarification, correction, and no-stock path.</p><p>Run paid live checks only when the planner, prompt, schema, tools, or conversation runtime changes. Documentation-only changes do not consume model quota.</p>`,
      },
      {
        id: "limitations",
        title: "Remaining quality gaps",
        body: `<p>AQ5 and AQ6 are complete for their declared exit gates: supported production turns have immutable redacted evidence, offline candidate reproduction/diff, bounded candidate capture, risk-based grading, first-failure clustering, reviewed replay-backed regression fixtures, durable quality signals/alerts, and route-complete read/action replay contracts. The final inventory covers every supported WhatsApp buyer/seller route and named resume workflow. Mandatory live-model CI thresholds, full distributed tracing/OpenTelemetry, privacy post-condition drills, continuous financial scanners, and exact-target live-provider certification remain open programme work. A large deterministic suite does not by itself certify a live provider or prove production operations.</p>${sourceList([".github/workflows/ci.yml", "src/conversation-replay.ts", "src/conversation-replay-runtime.ts", "src/conversation-review.ts", "src/conversation-quality-operations.ts", "scripts/replay-conversation.ts", "scripts/conversation-quality-ops.ts", "test/conversation-replay.test.ts", "test/conversation-review.test.ts", "test/conversation-quality-operations.test.ts", "scripts/openai-planner-smoke.ts", "scripts/openai-conversation-smoke.ts", "docs/audits/neo-conversational-commerce-architecture-audit.md"])}`,
      },
    ],
  },
  {
    slug: "deployment-operations",
    title: "Deployment, rollback, operations, and troubleshooting",
    description: "Coolify topology, safe release sequence, rollback boundary, and operator triage.",
    group: "Build and operate",
    sections: [
      {
        id: "deployment",
        title: "Deployment topology",
        body: `${diagram(["flowchart TB", "  Internet --> Proxy[Coolify HTTPS proxy]", "  Proxy --> Public[shopwithneo.com]", "  Proxy --> App[app.shopwithneo.com]", "  Proxy --> API[api.shopwithneo.com]", "  Proxy --> Docs[docs.shopwithneo.com]", "  Public --> Container[Neo Node 24 container]", "  App --> Container", "  API --> Container", "  Docs --> Container", "  Container --> PG[(Managed PostgreSQL)]", "  Container --> Object[Private object storage]", "  Container --> Providers[Certified provider adapters]"].join("\n"))}<p>The root Docker image runs as a non-root user, exposes port 3000, and uses <code>/ready</code> for health. All product hostnames may route to the same container.</p>`,
      },
      {
        id: "release-sequence",
        title: "Release sequence",
        body: `<ol><li>Run the deterministic baseline and inspect the diff.</li><li>Push the reviewed commit and wait for CI.</li><li>Deploy the exact commit through the existing Coolify application.</li><li>Confirm readiness and each host boundary.</li><li>Run browser QA on public and protected-safe pages.</li><li>Inspect logs for route, rendering, worker, database, and provider errors.</li><li>Run live model/provider checks only when the change requires them and the runbook authorizes side effects.</li></ol>`,
      },
      {
        id: "rollback",
        title: "Rollback boundary",
        body: `<p>Application rollback is safe only when the target code understands the current schema and durable queue records. Database migrations are forward-only; do not edit shipped migrations. If a release introduces external side effects, disable the relevant kill switch before rollback and reconcile ambiguous commands.</p><p>The historical SQLite cutover has a stricter rule: after PostgreSQL accepts writes, a stale SQLite backup cannot become the runtime without an explicitly reviewed reverse reconciliation.</p>`,
      },
      {
        id: "troubleshooting",
        title: "Troubleshooting by symptom",
        body: `<table><thead><tr><th>Symptom</th><th>First checks</th></tr></thead><tbody><tr><td>Container unhealthy</td><td><code>/ready</code>, database connectivity, migration completion, startup validation.</td></tr><tr><td>Callback rejected</td><td>Canonical API URL, selected adapter, signature secret, request size, provider configuration.</td></tr><tr><td>Message or command stuck</td><td>Queue counts, lease age, retry/dead-letter state, worker role, provider reconciliation.</td></tr><tr><td>Payment not confirmed</td><td>Signed callback receipt, reference/amount/currency/order match, provider status.</td></tr><tr><td>Payout blocked</td><td>Kill switch, recipient, held/available balance, certification, reconciliation case, provider limits.</td></tr><tr><td>Wrong public claim</td><td>Capability matrix, runtime flags, certification, production evidence, outcome-messaging rules.</td></tr></tbody></table>`,
      },
      {
        id: "safe-operations",
        title: "Operational safety",
        body: `<p>Do not publish provider evidence, credentials, customer data, private URLs, internal application identifiers, or raw callback payloads. Do not blindly replay ambiguous financial or courier commands. Keep callback ingestion and reconciliation available during incidents even when new external writes are disabled.</p>${sourceList(["Dockerfile", "docs/DEPLOY_COOLIFY.md", "docs/PROVIDER_CERTIFICATION.md", "src/dev-server.ts", "src/durable-queue.ts"])}`,
      },
    ],
  },
  {
    slug: "api-reference",
    title: "API reference",
    description: "OpenAPI 3.1 contract and read-only Swagger UI for Neo's monitoring and signed provider callbacks.",
    group: "Reference",
    sections: [
      {
        id: "scope",
        title: "Contract scope",
        body: `<p>The machine-readable contract covers the configured API host: discovery, liveness, database-backed readiness, public-safe provider and queue health, Meta verification, encrypted Flow data exchange, and signed WhatsApp, payment, logistics, and payout callbacks.</p><p>Neo does not expose buyer, seller, creator, or operator data as a public CRUD API. Those journeys run through WhatsApp or protected server-rendered pages. Callback presence also does not mean that a provider capability is enabled or certified.</p><p><a class="primary-action" href="openapi.json">Open the OpenAPI JSON</a></p>`,
      },
      {
        id: "swagger",
        title: "Interactive schema explorer",
        body: `<p>Expand an operation to inspect its parameters, authentication boundary, request schema, response schema, and failure modes. Request execution and credential entry are disabled in this public explorer.</p><div class="swagger-shell"><div id="swagger-ui" aria-label="Neo API operations"><p class="swagger-loading">Loading the API reference…</p></div></div><noscript><p>JavaScript is required for the interactive explorer. The <a href="openapi.json">OpenAPI JSON</a> remains available without it.</p></noscript>`,
      },
      {
        id: "authentication",
        title: "Authentication and delivery safety",
        body: `<p>Provider callbacks authenticate the exact raw request with adapter-specific HMAC headers or callback tokens. Neo validates the selected adapter, durably stores a normalized inbox event, reports duplicates explicitly, and processes work asynchronously. Never paste a real verification token, signature, credential, or raw customer payload into this public page.</p><p>Read-only health endpoints require no credential. Their responses intentionally exclude secrets, private certification evidence, queue payloads, and customer data.</p>`,
      },
      {
        id: "maintenance",
        title: "Source of truth and maintenance",
        body: `<p><code>src/openapi.ts</code> owns the generated contract. <code>src/dev-server.ts</code> remains the runtime source of truth for route behavior, while provider adapters own signature and payload parsing. Contract validation checks path and operation inventory, stable operation IDs, callback security, schemas, branding, and public disclosure safety.</p><p>When an HTTP route, header, callback payload, response, rate limit, provider boundary, or capability status changes, update the runtime, OpenAPI contract, focused tests, this page, and the traceability ledger together.</p>${sourceList(["src/openapi.ts", "src/dev-server.ts", "src/provider-runtime.ts", "test/openapi.test.ts", "test/web.test.ts"])}`,
      },
    ],
  },
  {
    slug: "capability-status",
    title: "Capability status and roadmap boundaries",
    description: "A public matrix separating working paths from beta, disabled, partial, and planned work.",
    group: "Reference",
    sections: [
      {
        id: "matrix",
        title: "Capability matrix",
        body: `<table class="wide-table"><thead><tr><th>Capability</th><th>Status</th><th>Boundary</th></tr></thead><tbody><tr><td>Published catalogue discovery</td><td>${status("Implemented", "good")}</td><td>Published, active, in-stock variants and grounded seller facts.</td></tr><tr><td>Shop-first buyer checkout Flow</td><td>${status("Closed-beta documented", "warn")}</td><td>Implemented and locally verified; the repository records publication and allowlist enablement, while current asset, flag, device, fallback, and exact-target state require protected live verification.</td></tr><tr><td>Native multi-item cart compatibility</td><td>${status("Implemented", "good")}</td><td>Same shop only; seller-first fallback and digest-bound confirmation.</td></tr><tr><td>Hosted payment and confirmation</td><td>${status("Implemented", "good")}</td><td>Provider callback and exact value checks; beta may use test mode.</td></tr><tr><td>Order tracking, reviews, disputes</td><td>${status("Implemented", "good")}</td><td>Buyer/order scoped protected paths.</td></tr><tr><td>Human support queue</td><td>${status("Implemented foundation", "good")}</td><td>Direct handoff; automatic risk/failure routing remains partial.</td></tr><tr><td>Settlement and immutable ledger</td><td>${status("Implemented", "good")}</td><td>Accounting machinery is not live money movement.</td></tr><tr><td>Refund execution</td><td>${status("Disabled / beta test", "warn")}</td><td>Provider path exists behind kill switch and certification.</td></tr><tr><td>Payout transfer</td><td>${status("Implemented / disabled", "warn")}</td><td>Paystack adapter exists; the exact target remains disabled or uncertified and sandbox moves no money.</td></tr><tr><td>Courier booking</td><td>${status("Closed-beta / uncertified", "warn")}</td><td>The repository records a selected beta adapter; no general public live-fulfilment claim.</td></tr><tr><td>Privacy deletion fulfilment</td><td>${status("Guarded incomplete", "warn")}</td><td>Intake and fail-closed assessment exist; full deletion, anonymisation, legal-hold, and provider execution remain open.</td></tr><tr><td>Continuous telemetry and alerting</td><td>${status("Partial", "warn")}</td><td>Structured logs, queues, replay, and quality evidence exist; durable lifecycle SLOs remain open.</td></tr><tr><td>Seller teams, analytics, broadcasts, billing</td><td>${status("Planned", "muted")}</td><td>Later seller-operations programme.</td></tr><tr><td>Wishlists, gifts, negotiation, suppliers, nearby search</td><td>${status("Planned", "muted")}</td><td>Later marketplace expansion.</td></tr></tbody></table>`,
      },
      {
        id: "beta",
        title: "Closed-beta boundary",
        body: `<p>Invite-only testers may be enrolled through an emergency phone allowlist or private signed share link. The secret-bearing first message is redacted before conversation storage. Access is phone scoped.</p><p>Sandbox logistics exercises state without a rider. Sandbox payouts exercise verification, review, transfer attempts, reconciliation, journals, and notifications without moving money. Test-mode checkout/refund does not prove live-money readiness.</p>`,
      },
      {
        id: "retention-status",
        title: "Retention capability boundary",
        body: `<table><thead><tr><th>Capability</th><th>Status</th><th>Boundary</th></tr></thead><tbody><tr><td>Seller attention</td><td>${status("Implemented / default off", "warn")}</td><td>Authoritative read only; closed-beta promotion is separate.</td></tr><tr><td>Post-purchase controls</td><td>${status("Implemented / default off", "warn")}</td><td>Typed support requests cannot mutate a courier.</td></tr><tr><td>One-message reorder</td><td>${status("Implemented / default off", "warn")}</td><td>Cart only; current price/stock and explicit reduced-cart choices.</td></tr><tr><td>Saved intents</td><td>${status("Implemented / blocked", "warn")}</td><td>Cannot activate before complete privacy fulfilment.</td></tr><tr><td>Restock, price, and checkout alerts</td><td>${status("Implemented / uncertified", "warn")}</td><td>Consent, template, target, opt-out, and reconciliation gates remain.</td></tr><tr><td>Personalisation</td><td>${status("Implemented / default off", "warn")}</td><td>Current request dominates; no sensitive inference or model-created preference.</td></tr></tbody></table><p>These implementation states are not public acquisition claims. Loyalty, broad broadcasts, automatic recurring purchase, inferred refills, and automatic courier changes are excluded.</p>`,
      },
      {
        id: "known-limitations",
        title: "Known limitations",
        body: `<ul><li>No native mobile app.</li><li>No general live payout, refund, or courier-booking claim.</li><li>No completed automated privacy fulfilment.</li><li>No durable distributed tracing, complete metrics, or alert platform.</li><li>No complete automatic risk/failure escalation.</li><li>No item-level free-form conversational cart mutation.</li><li>No seller team, broadcast, analytics, subscription, wishlist, gift, negotiation, supplier, or geospatial feature.</li></ul>`,
      },
      {
        id: "maintenance",
        title: "How this matrix changes",
        body: `<p>A status changes only when implementation, reachability, deterministic tests, deployment evidence, enablement, and provider certification support the exact new wording. Roadmap placement and a successful sandbox run are not sufficient.</p>${sourceList(["AGENTS.md", "docs/NEO_OUTCOME_MESSAGING.md", "docs/audits/neo-conversational-commerce-architecture-audit.md", "src/env.ts", "src/provider-certification.ts"])}`,
      },
    ],
  },
  {
    slug: "glossary-contributing",
    title: "Glossary and documentation maintenance",
    description: "Shared terminology, contribution rules, verification, and ownership.",
    group: "Reference",
    sections: [
      {
        id: "glossary",
        title: "Glossary",
        body: `<dl class="glossary"><dt>Action digest</dt><dd>SHA-256 binding of a canonical pending-action payload to the summary the buyer confirmed.</dd><dt>Advisory lock</dt><dd>A PostgreSQL lock used to serialize a business subject such as a conversation, merchant, order, or payout.</dd><dt>Available balance</dt><dd>Funded owner balance released from holds and eligible for a later payout attempt.</dd><dt>Certification</dt><dd>Reviewed immutable evidence for one exact deployed provider target.</dd><dt>Conversation goal</dt><dd>A durable checkpoint and blocker for resumable user work.</dd><dt>Held balance</dt><dd>Owned value that is not currently spendable because completion, dispute, risk, reserve, or review conditions remain.</dd><dt>Inbox event</dt><dd>A verified provider callback durably stored before asynchronous processing.</dd><dt>Outbox command</dt><dd>A provider side effect committed with a stable key before delivery.</dd><dt>Reconciliation</dt><dd>Evidence-based convergence between provider and Neo state after delay, ambiguity, or divergence.</dd><dt>Sandbox</dt><dd>A test boundary that does not create the real-world effect being simulated.</dd></dl>`,
      },
      {
        id: "contribution",
        title: "Documentation contribution workflow",
        body: `<ol><li>Read <code>docs/handbook/README.md</code>, the relevant product contract, and the relevant runbook.</li><li>Trace the current implementation, migration, tests, environment gates, and deployment evidence.</li><li>Update architecture, product, operations, status, and public-safe projections only where their responsibility changed.</li><li>Use explicit evidence language; separate implemented, runtime-wired, verified, deployed, enabled, certified, and monitored.</li><li>Keep secrets, production records, private identifiers, and exploit detail out of public pages.</li><li>Run documentation and repository gates, then QA local host routing on desktop and mobile.</li><li>Update traceability and the handoff when architecture or coverage changes.</li></ol>`,
      },
      {
        id: "style",
        title: "Writing and diagram standard",
        body: `<p>Explain responsibility, repository location, inputs/outputs, state changes, trust boundary, idempotency, failure recovery, tests, and limitations. Prefer short evidence-backed explanations and diagrams over copied source. Use repository-relative references and stable symbol names.</p><p>Every diagram must reflect current code. A future design must be labelled planned. Public capability claims follow <code>docs/NEO_OUTCOME_MESSAGING.md</code>.</p>`,
      },
      {
        id: "verification",
        title: "Documentation verification",
        body: `${code("npm run docs:check\nnpm run typecheck\nnpm test\ngit diff --check", "shell")}<p>Local and deployed browser QA checks navigation, search, tables of contents, Mermaid rendering, internal links, keyboard behavior, 404 pages, responsive layout, and the public/app/API/docs host boundary.</p>${sourceList(["src/documentation.ts", "scripts/check-documentation.ts", "test/documentation.test.ts", "docs/audits/documentation-traceability.md"])}`,
      },
    ],
  },
];

export function documentationPageBySlug(slug: string | undefined): DocumentationPage | undefined {
  if (!slug) return undefined;
  return DOCUMENTATION_PAGES.find((page) => page.slug === slug);
}

export function documentationPath(env: RuntimeEnv, slug?: string): string {
  const docsOrigin = new URL(docsUrl(env));
  const publicOrigin = new URL(publicSiteUrl(env));
  const distinct = docsOrigin.origin !== publicOrigin.origin;
  if (distinct) return slug ? new URL(`/${slug}`, docsOrigin).toString() : docsOrigin.toString().replace(/\/$/, "");
  return slug ? `/docs/${slug}` : "/docs";
}

export function documentationResponseForPath(env: RuntimeEnv, pathname: string, options: { localPrefix?: boolean } = {}): DocumentationResponse {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  const localPath = options.localPrefix || normalized === "/docs" || normalized.startsWith("/docs/");
  const path = localPath ? normalized.replace(/^\/docs\/?/, "/") : normalized;
  const slug = path === "/" ? undefined : decodeURIComponent(path.slice(1));
  if (slug === "openapi.json") {
    return { status: 200, contentType: "application/json; charset=utf-8", body: serializeOpenApiDocument(env) };
  }
  const page = documentationPageBySlug(slug);
  if (slug && !page) return { status: 404, contentType: "text/html; charset=utf-8", body: renderDocumentationNotFoundPage(env, slug) };
  return { status: 200, contentType: "text/html; charset=utf-8", body: renderDocumentationPage(env, page) };
}

export function renderDocumentationHomePage(env: RuntimeEnv): string {
  return renderDocumentationPage(env);
}

export function renderDocumentationPage(env: RuntimeEnv, page?: DocumentationPage): string {
  const pageIndex = page ? DOCUMENTATION_PAGES.indexOf(page) : -1;
  const previous = pageIndex > 0 ? DOCUMENTATION_PAGES[pageIndex - 1] : undefined;
  const next = pageIndex >= 0 ? DOCUMENTATION_PAGES[pageIndex + 1] : DOCUMENTATION_PAGES[0];
  const title = page ? `${page.title} | Neo documentation` : "Neo engineering documentation";
  const description = page?.description ?? "Architecture, commerce, security, finance, operations, and development documentation for Neo.";
  const canonical = documentationPath(env, page?.slug);
  const body = page ? renderArticle(page) : renderDocumentationHome(env);
  const grouped = groupPages();
  const navigation = [...grouped.entries()].map(([group, pages]) => `<section class="nav-group"><h2>${escapeHtml(group)}</h2>${pages.map((item) => `<a href="${escapeAttr(documentationPath(env, item.slug))}"${item.slug === page?.slug ? ' aria-current="page"' : ""}>${escapeHtml(item.title)}</a>`).join("")}</section>`).join("");
  const toc = page ? `<aside class="docs-toc" aria-label="On this page"><strong>On this page</strong>${page.sections.map((section) => `<a href="#${escapeAttr(section.id)}">${escapeHtml(section.title)}</a>`).join("")}</aside>` : "";
  const searchIndex = JSON.stringify(DOCUMENTATION_PAGES.map((item) => ({ title: item.title, description: item.description, group: item.group, url: documentationPath(env, item.slug), terms: item.sections.map((section) => `${section.title} ${stripHtml(section.body)}`).join(" ") }))).replace(/</g, "\\u003c");
  const rendersSwagger = page?.slug === "api-reference";
  const swaggerSpecUrl = JSON.stringify(documentationPath(env, "openapi.json")).replace(/</g, "\\u003c");
  const swaggerHead = rendersSwagger ? '<link rel="stylesheet" href="/assets/swagger-ui/swagger-ui.css">' : "";
  const swaggerScripts = rendersSwagger ? `<script src="/assets/swagger-ui/swagger-ui-bundle.js"></script><script>window.addEventListener("DOMContentLoaded",function(){var target=document.querySelector(".swagger-loading");if(typeof SwaggerUIBundle!=="function"){if(target)target.textContent="The interactive explorer could not load. Open the OpenAPI JSON link above.";return;}SwaggerUIBundle({url:${swaggerSpecUrl},dom_id:"#swagger-ui",deepLinking:true,displayOperationId:true,displayRequestDuration:true,docExpansion:"list",filter:true,defaultModelsExpandDepth:1,persistAuthorization:false,tryItOutEnabled:false,supportedSubmitMethods:[],layout:"BaseLayout",presets:[SwaggerUIBundle.presets.apis]});});</script>` : "";
  return `<!doctype html>
<html lang="en-NG">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="${escapeAttr(description)}">
  <meta name="theme-color" content="#0f6b4f">
  <link rel="canonical" href="${escapeAttr(canonical)}">
  <link rel="icon" type="image/svg+xml" href="/assets/neo-logo.svg">
  ${swaggerHead}
  <title>${escapeHtml(title)}</title>
  <style>${documentationStyles()}.brand-mark{width:40px;height:40px;border-radius:0;background:transparent}.brand-mark img{display:block;width:40px;height:40px;filter:none}.swagger-shell{margin-top:18px;overflow:hidden;border:1px solid #d8e3dd;border-radius:18px;background:#fff}.swagger-loading{padding:22px}.swagger-ui{font-family:Inter,ui-sans-serif,system-ui;color:#10251d}.swagger-ui .info{margin:24px 0}.swagger-ui .info .title,.swagger-ui .opblock-tag{font-family:Inter,ui-sans-serif,system-ui;color:#10251d}.swagger-ui .scheme-container{display:none}.swagger-ui .auth-wrapper,.swagger-ui .authorization__btn,.swagger-ui .try-out{display:none!important}.swagger-ui .opblock.opblock-get{border-color:#0f6b4f;background:rgba(15,107,79,.06)}.swagger-ui .opblock.opblock-post{border-color:#d39d23;background:rgba(211,157,35,.07)}.swagger-ui .btn{border-radius:8px}.swagger-ui .model-box{background:#f6f8f7}</style>
</head>
<body>
  <a class="skip-link" href="#docs-content">Skip to content</a>
  <header class="docs-header">
    <a class="docs-brand" href="${escapeAttr(documentationPath(env))}" aria-label="Neo documentation home"><span class="brand-mark"><img src="/assets/neo-logo.svg" alt=""></span><span>Neo <small>Engineering docs</small></span></a>
    <div class="header-actions"><button class="search-button" type="button" data-open-search aria-keyshortcuts="/">Search <kbd>/</kbd></button><button class="nav-button" type="button" data-toggle-nav aria-expanded="false" aria-controls="docs-navigation">Menu</button><a href="${escapeAttr(publicSiteUrl(env))}">Neo home</a></div>
  </header>
  <div class="docs-shell">
    <nav class="docs-nav" id="docs-navigation" aria-label="Documentation">${navigation}</nav>
    <main class="docs-main" id="docs-content" tabindex="-1">${body}${page ? `<nav class="page-pagination" aria-label="Page navigation">${previous ? `<a href="${escapeAttr(documentationPath(env, previous.slug))}"><span>Previous</span>${escapeHtml(previous.title)}</a>` : "<span></span>"}${next ? `<a class="next" href="${escapeAttr(documentationPath(env, next.slug))}"><span>Next</span>${escapeHtml(next.title)}</a>` : ""}</nav>` : ""}<footer class="docs-footer"><span>Documentation release ${DOCUMENTATION_RELEASE}</span><a href="${escapeAttr(apiUrl(env))}/ready">Service readiness</a><a href="${escapeAttr(applicationUrl(env))}">Protected app</a></footer></main>
    ${toc}
  </div>
  <dialog class="search-dialog" id="docs-search"><form method="dialog"><div class="search-head"><label for="docs-search-input">Search documentation</label><button value="close" aria-label="Close search">Close</button></div><input id="docs-search-input" type="search" autocomplete="off" placeholder="Search architecture, payouts, queues…"><div id="docs-search-results" class="search-results" aria-live="polite"></div></form></dialog>
  <script>window.__NEO_DOCS_INDEX__=${searchIndex};${documentationScript()}</script>
  <script type="module">import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs"; mermaid.initialize({startOnLoad:true,securityLevel:"strict",theme:"base",themeVariables:{primaryColor:"#edf8f2",primaryTextColor:"#10251d",primaryBorderColor:"#0f6b4f",lineColor:"#587066",secondaryColor:"#fff7dc",tertiaryColor:"#f6f8f7",fontFamily:"Inter, ui-sans-serif, system-ui"}});</script>
  ${swaggerScripts}
</body>
</html>`;
}

function renderDocumentationHome(env: RuntimeEnv): string {
  const featured = ["system-architecture", "whatsapp", "checkout-orders", "financial-ledger", "deployment-operations", "capability-status"].map((slug) => documentationPageBySlug(slug)!).map((page) => `<a class="feature-card" href="${escapeAttr(documentationPath(env, page.slug))}"><span>${escapeHtml(page.group)}</span><h2>${escapeHtml(page.title)}</h2><p>${escapeHtml(page.description)}</p></a>`).join("");
  return `<section class="docs-hero"><p class="eyebrow">Neo engineering documentation</p><h1>Understand the system.<br>Operate it safely.</h1><p>Evidence-backed guidance for the WhatsApp channel, deterministic commerce, PostgreSQL runtime, provider boundaries, financial controls, testing, and deployment.</p><div class="hero-actions"><a class="primary-action" href="${escapeAttr(documentationPath(env, "overview"))}">Start with the overview</a><button type="button" data-open-search>Search all pages</button></div><dl class="release-strip"><div><dt>Release</dt><dd>${DOCUMENTATION_RELEASE}</dd></div><div><dt>Runtime</dt><dd>Node 24 + PostgreSQL</dd></div><div><dt>Primary surface</dt><dd>WhatsApp</dd></div><div><dt>Production stance</dt><dd>Invite-only beta</dd></div></dl></section><section class="feature-grid" aria-label="Featured documentation">${featured}</section><section class="truth-panel"><div><p class="eyebrow">Read status precisely</p><h2>Implemented is not the same as enabled or certified.</h2></div><p>Neo contains guarded payout, refund, courier, and reconciliation machinery. General live money movement and courier fulfilment remain disabled or uncertified. The <a href="${escapeAttr(documentationPath(env, "capability-status"))}">capability matrix</a> is the public source for that boundary.</p></section>`;
}

function renderArticle(page: DocumentationPage): string {
  return `<article class="docs-article"><header class="article-header"><p class="eyebrow">${escapeHtml(page.group)}</p><h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.description)}</p><div class="article-meta"><span>Last updated ${DOCUMENTATION_RELEASE}</span><span>${page.sections.length} sections</span></div></header>${page.sections.map((section) => `<section id="${escapeAttr(section.id)}"><h2><a href="#${escapeAttr(section.id)}" aria-label="Link to ${escapeAttr(section.title)}">${escapeHtml(section.title)}</a></h2>${section.body}</section>`).join("")}</article>`;
}

function renderDocumentationNotFoundPage(env: RuntimeEnv, slug: string): string {
  const suggestion = DOCUMENTATION_PAGES.find((page) => page.slug.includes(slug.split("-")[0] ?? ""));
  const page: DocumentationPage = {
    slug: "not-found",
    title: "Documentation page not found",
    description: "The requested documentation path does not exist.",
    group: "404",
    sections: [{ id: "next-step", title: "Choose a current page", body: `<p>The path <code>/${escapeHtml(slug)}</code> is not part of this documentation release.</p><p><a class="primary-action" href="${escapeAttr(documentationPath(env, suggestion?.slug))}">${suggestion ? `Open ${escapeHtml(suggestion.title)}` : "Return to documentation home"}</a></p>` }],
  };
  return renderDocumentationPage(env, page);
}

function groupPages(): Map<string, DocumentationPage[]> {
  const groups = new Map<string, DocumentationPage[]>();
  for (const page of DOCUMENTATION_PAGES) groups.set(page.group, [...(groups.get(page.group) ?? []), page]);
  return groups;
}

function documentationScript(): string {
  return `(()=>{const body=document.body,nav=document.querySelector('[data-toggle-nav]'),panel=document.getElementById('docs-navigation'),dialog=document.getElementById('docs-search'),input=document.getElementById('docs-search-input'),results=document.getElementById('docs-search-results'),index=window.__NEO_DOCS_INDEX__||[];nav?.addEventListener('click',()=>{const open=body.classList.toggle('nav-open');nav.setAttribute('aria-expanded',String(open));});document.querySelectorAll('[data-open-search]').forEach(button=>button.addEventListener('click',()=>{dialog.showModal();input.focus();render('');}));document.addEventListener('keydown',event=>{if(event.key==='/'&&!/input|textarea/i.test(document.activeElement?.tagName||'')){event.preventDefault();dialog.showModal();input.focus();render('');}});function render(query){const words=query.toLowerCase().trim().split(/\\s+/).filter(Boolean);const matches=index.filter(item=>words.every(word=>(item.title+' '+item.description+' '+item.group+' '+item.terms).toLowerCase().includes(word))).slice(0,12);results.innerHTML=matches.length?matches.map(item=>'<a href="'+item.url+'"><span>'+item.group+'</span><strong>'+item.title+'</strong><p>'+item.description+'</p></a>').join(''):'<p class="empty-search">No matching pages.</p>';}input?.addEventListener('input',()=>render(input.value));document.querySelectorAll('a[href^="#"]').forEach(link=>link.addEventListener('click',()=>history.replaceState(null,'',link.getAttribute('href'))));})();`;
}

function documentationStyles(): string {
  return `:root{--ink:#10251d;--muted:#587066;--green:#0f6b4f;--green-dark:#084735;--mint:#edf8f2;--cream:#fffaf0;--yellow:#f2c94c;--line:#d8e2dd;--paper:#fff;--code:#15231d;--shadow:0 18px 50px rgba(16,37,29,.08)}*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--paper);color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;line-height:1.6}.skip-link{position:fixed;left:12px;top:-60px;z-index:20;background:var(--ink);color:#fff;padding:10px 14px;border-radius:8px}.skip-link:focus{top:12px}a{color:var(--green);text-underline-offset:3px}.docs-header{position:sticky;top:0;z-index:10;height:72px;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:0 24px;border-bottom:1px solid var(--line);background:rgba(255,255,255,.94);backdrop-filter:blur(16px)}.docs-brand{display:flex;align-items:center;gap:10px;color:var(--ink);font-weight:850;text-decoration:none;letter-spacing:-.02em}.docs-brand small{display:block;color:var(--muted);font-size:.7rem;font-weight:650;letter-spacing:.04em;text-transform:uppercase}.brand-mark{width:36px;height:36px;border-radius:11px;background:var(--green);display:grid;place-items:center}.brand-mark img{width:24px;height:24px;filter:brightness(0) invert(1)}.header-actions{display:flex;align-items:center;gap:14px}.header-actions>a{font-size:.9rem;font-weight:750}.header-actions button,.hero-actions button,.search-head button{font:inherit;cursor:pointer}.search-button,.nav-button{border:1px solid var(--line);border-radius:10px;background:#fff;padding:9px 12px;color:var(--muted);font-weight:750}.search-button kbd{margin-left:16px;border:1px solid var(--line);border-bottom-width:2px;border-radius:5px;padding:1px 6px;background:#f7f8f7}.nav-button{display:none}.docs-shell{display:grid;grid-template-columns:260px minmax(0,780px) 220px;justify-content:center;align-items:start;min-height:calc(100vh - 72px)}.docs-nav{position:sticky;top:72px;height:calc(100vh - 72px);overflow:auto;padding:28px 24px 60px;border-right:1px solid var(--line)}.nav-group{margin-bottom:26px}.nav-group h2{margin:0 0 8px;color:var(--muted);font-size:.72rem;letter-spacing:.1em;text-transform:uppercase}.nav-group a{display:block;margin:2px -10px;padding:7px 10px;border-radius:8px;color:#365147;font-size:.88rem;text-decoration:none;line-height:1.35}.nav-group a:hover{background:var(--mint);color:var(--green)}.nav-group a[aria-current="page"]{background:var(--mint);color:var(--green-dark);font-weight:800}.docs-main{min-width:0;padding:54px 48px 0}.docs-toc{position:sticky;top:72px;max-height:calc(100vh - 72px);overflow:auto;padding:32px 22px}.docs-toc strong{display:block;margin-bottom:10px;font-size:.78rem;text-transform:uppercase;letter-spacing:.08em}.docs-toc a{display:block;padding:5px 0 5px 12px;border-left:1px solid var(--line);color:var(--muted);font-size:.82rem;text-decoration:none;line-height:1.35}.docs-toc a:hover{border-color:var(--green);color:var(--green)}.docs-hero{padding:46px 0 36px}.eyebrow{margin:0 0 12px;color:var(--green);font-size:.76rem;font-weight:850;letter-spacing:.12em;text-transform:uppercase}.docs-hero h1,.article-header h1{margin:0;max-width:820px;font-size:clamp(2.5rem,6vw,4.7rem);line-height:.98;letter-spacing:-.065em}.docs-hero>p:not(.eyebrow),.article-header>p{max-width:700px;color:var(--muted);font-size:1.1rem}.hero-actions{display:flex;flex-wrap:wrap;gap:10px;margin:28px 0}.primary-action,.hero-actions button{display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:10px;padding:12px 16px;background:var(--green);color:#fff;font-weight:800;text-decoration:none}.hero-actions button{background:var(--mint);color:var(--green-dark)}.release-strip{display:grid;grid-template-columns:repeat(4,1fr);gap:1px;margin:38px 0 0;border:1px solid var(--line);border-radius:14px;overflow:hidden;background:var(--line)}.release-strip div{padding:16px;background:#fff}.release-strip dt{color:var(--muted);font-size:.7rem;text-transform:uppercase;letter-spacing:.08em}.release-strip dd{margin:4px 0 0;font-weight:780;font-size:.9rem}.feature-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:14px}.feature-card{min-height:190px;padding:22px;border:1px solid var(--line);border-radius:16px;color:var(--ink);text-decoration:none;transition:.18s ease}.feature-card:hover{transform:translateY(-2px);border-color:#9bc3b3;box-shadow:var(--shadow)}.feature-card span{color:var(--green);font-size:.72rem;font-weight:850;text-transform:uppercase;letter-spacing:.08em}.feature-card h2{margin:20px 0 8px;font-size:1.3rem;line-height:1.15}.feature-card p{margin:0;color:var(--muted);font-size:.9rem}.truth-panel{display:grid;grid-template-columns:1fr 1fr;gap:32px;margin:48px 0;padding:30px;border-radius:18px;background:var(--ink);color:#fff}.truth-panel h2{margin:0;font-size:1.7rem;line-height:1.12}.truth-panel>p{margin:20px 0 0;color:#bdd2c9}.truth-panel a{color:#9ce0c4}.article-header{padding-bottom:32px;border-bottom:1px solid var(--line)}.article-header h1{font-size:clamp(2.4rem,5vw,4rem)}.article-meta{display:flex;gap:18px;color:var(--muted);font-size:.8rem}.docs-article>section{padding:34px 0;border-bottom:1px solid var(--line);scroll-margin-top:88px}.docs-article h2{margin:0 0 16px;font-size:1.7rem;letter-spacing:-.035em}.docs-article h2 a{color:var(--ink);text-decoration:none}.docs-article h3{font-size:1.05rem}.docs-article p,.docs-article li,.docs-article dd{color:#365147}.docs-article code:not(.code-block code),.docs-footer code{padding:.12em .35em;border-radius:5px;background:#edf2ef;color:#183d2f;font-size:.88em}.docs-article table{width:100%;border-collapse:separate;border-spacing:0;margin:18px 0;border:1px solid var(--line);border-radius:12px;overflow:hidden;font-size:.88rem}.docs-article th,.docs-article td{padding:12px 14px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}.docs-article th{background:#f4f7f5;color:var(--ink);font-size:.76rem;text-transform:uppercase;letter-spacing:.05em}.docs-article tr:last-child td{border-bottom:0}.code-block{overflow:auto;margin:18px 0;padding:18px;border-radius:12px;background:var(--code);color:#e8f3ed;box-shadow:inset 0 0 0 1px rgba(255,255,255,.06)}.code-block code{font:500 .84rem/1.65 ui-monospace,SFMono-Regular,Menlo,monospace}.diagram-frame{overflow:auto;margin:22px 0;padding:20px;border:1px solid var(--line);border-radius:14px;background:#fbfdfc}.mermaid{min-width:520px;text-align:center}.diagram-fallback{margin:8px 0 0!important;color:var(--muted)!important;font-size:.75rem}.mermaid[data-processed="true"]+.diagram-fallback{display:none}.card-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}.card-grid article{padding:16px;border-radius:12px;background:var(--cream)}.card-grid h3{margin:0 0 5px}.card-grid p{margin:0;font-size:.9rem}.source-list{display:flex;flex-wrap:wrap;gap:8px;padding:0;list-style:none}.source-list li code{display:block;padding:7px 9px!important;border:1px solid var(--line);background:#fff!important}.status{display:inline-flex;align-items:center;border-radius:999px;padding:3px 8px;font-size:.72rem;font-weight:850;white-space:nowrap}.status-good{background:#dff4e8;color:#075238}.status-warn{background:#fff0c7;color:#6d4a00}.status-muted{background:#edf0ee;color:#4f5e58}.glossary{display:grid;grid-template-columns:150px 1fr;gap:12px 20px}.glossary dt{font-weight:850}.glossary dd{margin:0}.page-pagination{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:42px 0}.page-pagination a{display:flex;flex-direction:column;padding:16px;border:1px solid var(--line);border-radius:12px;color:var(--ink);font-weight:750;text-decoration:none}.page-pagination a:hover{border-color:var(--green)}.page-pagination a span{color:var(--muted);font-size:.72rem;text-transform:uppercase;letter-spacing:.08em}.page-pagination .next{text-align:right}.docs-footer{display:flex;flex-wrap:wrap;gap:16px;margin-top:28px;padding:22px 0 34px;border-top:1px solid var(--line);color:var(--muted);font-size:.8rem}.docs-footer span{margin-right:auto}.search-dialog{width:min(700px,calc(100% - 28px));padding:0;border:0;border-radius:16px;box-shadow:0 24px 90px rgba(0,0,0,.24)}.search-dialog::backdrop{background:rgba(8,28,21,.58);backdrop-filter:blur(3px)}.search-dialog form{padding:18px}.search-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}.search-head label{font-weight:850}.search-head button{border:0;background:none;color:var(--muted)}.search-dialog input{width:100%;border:2px solid var(--line);border-radius:10px;padding:13px;font:inherit;outline:none}.search-dialog input:focus{border-color:var(--green)}.search-results{display:grid;gap:6px;max-height:60vh;overflow:auto;margin-top:12px}.search-results a{display:block;padding:12px;border-radius:10px;color:var(--ink);text-decoration:none}.search-results a:hover{background:var(--mint)}.search-results span{color:var(--green);font-size:.68rem;font-weight:850;text-transform:uppercase}.search-results strong{display:block}.search-results p{margin:2px 0 0;color:var(--muted);font-size:.82rem}.empty-search{color:var(--muted)}@media(max-width:1100px){.docs-shell{grid-template-columns:240px minmax(0,780px)}.docs-toc{display:none}.docs-main{padding-right:30px}}@media(max-width:760px){.docs-header{height:64px;padding:0 14px}.docs-brand small,.header-actions>a,.search-button kbd{display:none}.header-actions{gap:8px}.search-button,.nav-button{display:inline-flex;padding:8px 10px}.docs-shell{display:block}.docs-nav{position:fixed;inset:64px 0 0 0;z-index:9;height:auto;padding:22px;background:#fff;transform:translateX(-105%);transition:transform .2s ease}.nav-open .docs-nav{transform:translateX(0)}.docs-main{padding:34px 18px 0}.release-strip{grid-template-columns:repeat(2,1fr)}.feature-grid,.truth-panel,.card-grid{grid-template-columns:1fr}.truth-panel{gap:8px}.docs-article table{display:block;overflow-x:auto}.mermaid{min-width:620px}.glossary{grid-template-columns:1fr;gap:3px}.glossary dd{margin-bottom:12px}.page-pagination{grid-template-columns:1fr}.page-pagination span:empty{display:none}.docs-footer span{width:100%}}@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{transition:none!important}}`;
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value);
}
