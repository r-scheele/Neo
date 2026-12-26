import { apiUrl, docsUrl, neoCommerceSiteUrl, neoHomesSiteUrl, neoParentSiteUrl, publicSiteUrl, type RuntimeEnv } from "./env";
import { serializeOpenApiDocument } from "../entry/openapi";
import { CAPABILITY_REGISTRY, CAPABILITY_REGISTRY_VERSION } from "./capabilities";

export const DOCUMENTATION_RELEASE = "2026-07-25";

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
const capabilityRegistryTable = () => `<p>This table is generated from <code>${CAPABILITY_REGISTRY_VERSION}</code>. It describes code support and safety boundaries, not current deployment availability. The exact runtime truth is returned by <code>/health</code> and combines flags, immutable release observations, scenario evidence, and provider certification.</p><table class="wide-table"><thead><tr><th>Capability</th><th>Code</th><th>Required controls</th><th>Boundary</th></tr></thead><tbody>${CAPABILITY_REGISTRY.map((capability) => `<tr data-capability-id="${escapeAttr(capability.id)}"><td>${escapeHtml(capability.label)}</td><td>${status(capability.codeSupport === "implemented" ? "Implemented" : capability.codeSupport === "partial" ? "Partial" : "Absent", capability.codeSupport === "implemented" ? "good" : capability.codeSupport === "partial" ? "warn" : "muted")}</td><td>${capability.requiredFlags.length > 0 ? capability.requiredFlags.map((flag) => `<code>${escapeHtml(flag)}</code>`).join("<br>") : "Always available when deployed evidence agrees"}</td><td>${escapeHtml(capability.boundary)}</td></tr>`).join("")}</tbody></table>`;

export const DOCUMENTATION_PAGES: DocumentationPage[] = [
  {
    slug: "overview",
    title: "Start here: What Neo does",
    description: "A simple tour of Neo for someone seeing it for the first time.",
    group: "Start here",
    sections: [
      {
        id: "what-neo-is",
        title: "Neo in one sentence",
        body: `<p>Neo helps people buy and sell products through WhatsApp.</p><p>A buyer chats with Neo to find a product, place an order, pay, follow the delivery, or get help. A seller chats with Neo to list products and handle orders.</p><p>Some longer or private jobs open a secure Neo web page. There is no Neo mobile app to install.</p>`,
      },
      {
        id: "buyer-journey",
        title: "A buyer's journey",
        body: `<ol><li>The buyer tells Neo what they want in WhatsApp.</li><li>Neo shows products that are currently available.</li><li>The buyer chooses a product and checks the seller, price, and delivery details.</li><li>The buyer enters their address and reviews the whole order in WhatsApp.</li><li>Neo gives the buyer payment instructions. The order is confirmed only after the payment company confirms the money arrived.</li><li>The buyer can return to the same chat to track the order or ask for help.</li></ol>`,
      },
      {
        id: "seller-journey",
        title: "A seller's journey",
        body: `<ol><li>The seller chooses <strong>Sell on Neo</strong> in WhatsApp.</li><li>They start a new shop. When the Meta shop connection is switched on, an existing seller can choose to connect that shop instead.</li><li>They add products and decide when each product is ready to be published.</li><li>When a paid order arrives, the seller reviews it before accepting it.</li><li>The seller prepares the order and keeps its delivery status up to date.</li><li>They can return later to see products, orders, customers, earnings, and payout updates.</li></ol><p>Private setup, identity checks, and screens with many records open on a secure web page. Short everyday jobs stay in WhatsApp.</p>`,
      },
      {
        id: "other-people",
        title: "Who else uses Neo?",
        body: `<div class="card-grid"><article><h3>Creators</h3><p>Share Neo links and see which orders earned a commission.</p></article><article><h3>Support staff</h3><p>Help with orders, returns, payment questions, and private evidence.</p></article><article><h3>Operations staff</h3><p>Check problems that need a person, such as a failed payment update or payout review.</p></article><article><h3>Developers</h3><p>Build, test, run, and improve Neo. The rest of this guide is mainly for them.</p></article></div>`,
      },
      {
        id: "status-language",
        title: "What our status words mean",
        body: `<p>A feature can be built without being ready for everyone. These labels make that difference clear.</p><table><thead><tr><th>Label</th><th>Plain meaning</th></tr></thead><tbody><tr><td>Built</td><td>The feature exists in the code.</td></tr><tr><td>Tested</td><td>Automatic checks passed.</td></tr><tr><td>Live</td><td>The feature is on the production website or service.</td></tr><tr><td>Switched on</td><td>People are allowed to use it.</td></tr><tr><td>Approved for this setup</td><td>The exact outside service and production setup passed its safety checks.</td></tr><tr><td>Test only</td><td>No real money moved and no real courier was booked.</td></tr><tr><td>Invite only</td><td>Only selected testers can use it.</td></tr><tr><td>Planned</td><td>It is not available yet.</td></tr></tbody></table>`,
      },
      {
        id: "current-boundary",
        title: "What works today?",
        body: `<p>${status("Working", "good")} Finding products, checkout, payment confirmation, order tracking, reviews, returns, and asking for help have working product paths.</p><p>${status("Invite only", "warn")} Neo is still a private beta. Some payment, refund, delivery, and payout journeys are limited to approved tests.</p><p>${status("Not ready for everyone", "warn")} Live refunds, live seller payouts, and live courier booking still need more production checks before Neo can promise them to everyone.</p><p>See <a href="capability-status">What works today</a> for the full list.</p>`,
      },
      {
        id: "evidence",
        title: "Where to go next",
        body: `<p>If you are new, continue to <a href="repository">Where the code lives</a>. It explains the folders without assuming you already know the project.</p><p>If you only want to know which features are available, open <a href="capability-status">What works today</a>.</p>`,
      },
    ],
  },
  {
    slug: "repository",
    title: "Where the code lives",
    description: "A beginner-friendly map of the folders and the first file to open.",
    group: "Start here",
    sections: [
      {
        id: "layout",
        title: "The app itself",
        body: `<p>A repository is the folder that holds the whole project. Start with these five directories:</p><table><thead><tr><th>Place</th><th>What belongs there</th></tr></thead><tbody><tr><td><code>mobile/</code></td><td>The existing Neo Homes Expo app. Commerce mobile is a README-only placeholder.</td></tr><tr><td><code>whatsapp/</code></td><td>Homes and Commerce channel conversations, replies and Flow bindings.</td></tr><tr><td><code>platform/neo-api/</code></td><td>The one API and worker, canonical business rules, database, migrations and providers.</td></tr><tr><td><code>docs/</code></td><td>Architecture, product decisions and operations guidance.</td></tr><tr><td><code>landing/</code></td><td>The existing static public pages and their landing images, served by the backend.</td></tr></tbody></table>`,
      },
      {
        id: "runtime-modules",
        title: "Start with the question you have",
        body: `<table><thead><tr><th>If you want to understand…</th><th>Start here</th></tr></thead><tbody><tr><td>A WhatsApp conversation</td><td><code>whatsapp/neo-commerce/src/commerce-conversation.ts</code></td></tr><tr><td>A page on the website</td><td><code>platform/neo-api/src/entry/web.ts</code></td></tr><tr><td>Products and stock</td><td><code>platform/neo-api/src/commerce/catalog.ts</code></td></tr><tr><td>Carts and orders</td><td><code>platform/neo-api/src/commerce/orders.ts</code></td></tr><tr><td>Payments</td><td><code>platform/neo-api/src/shared/payments.ts</code></td></tr><tr><td>Delivery and tracking</td><td><code>platform/neo-api/src/shared/shipments.ts</code></td></tr><tr><td>How the app starts</td><td><code>platform/neo-api/src/entry/dev-server.ts</code></td></tr></tbody></table><p>You do not need to understand every file before making a small change. Begin with the user action, follow the files it calls, and read the matching test.</p>`,
      },
      {
        id: "dependency-direction",
        title: "How one action moves through the code",
        body: `${diagram(["flowchart LR", "  Person[Buyer or seller] --> Entry[WhatsApp or a web page]", "  Entry --> Rules[Neo checks the request]", "  Rules --> Records[(Neo saves or reads current records)]", "  Records --> Reply[Neo shows the result]"].join("\n"))}<p>For example, a buyer taps <strong>Pay Now</strong>. The WhatsApp code receives the tap. The order code checks that the order details are still current. The database saves the result. Neo then tells the buyer what happened.</p><p>Code that talks to an outside company, such as Meta or a payment company, is kept behind a separate connection so it can be checked or switched off safely.</p>`,
      },
      {
        id: "investigation-path",
        title: "A simple way to investigate a feature",
        body: `<ol><li>Start with what the person does, such as tapping a button or opening a page.</li><li>Find the file that receives that action.</li><li>Follow the next function until you reach the code that owns the rule.</li><li>Read the test that describes the expected result.</li><li>Before saying a feature is live, check whether it is switched on and approved for production.</li></ol><p><code>whatsapp/neo-commerce/src/commerce-conversation.ts</code> and <code>platform/neo-api/src/entry/web.ts</code> are large because many journeys enter there. The final rules for products, orders, payments, and delivery live in their smaller files.</p>`,
      },
    ],
  },
  {
    slug: "system-architecture",
    title: "How Neo works behind the scenes",
    description: "The simple picture first, followed by the safety rules that hold it together.",
    group: "How Neo works",
    sections: [
      {
        id: "context",
        title: "The simple picture",
        body: `${diagram(["flowchart LR", "  Person[Buyer or seller] --> Entry[WhatsApp or secure web page]", "  Entry --> Neo[Neo]", "  Neo --> Records[(Saved Neo records)]", "  Neo --> Companies[Payment, delivery, and other services]", "  Companies --> Neo", "  Neo --> Person"].join("\n"))}<p>Neo is one app with more than one entrance. Most people use WhatsApp. Some private or detailed jobs open on a secure web page.</p><p>Both entrances use the same saved records. A price, payment, or order should not change just because someone moved from WhatsApp to the web.</p><p>Neo also talks to outside companies for WhatsApp messages, payments, delivery, identity checks, and file storage. It checks their replies before changing an order or telling a person that something happened.</p>`,
      },
      {
        id: "principles",
        title: "What happens after a message arrives",
        body: `<ol><li>Neo saves the message so it is not lost.</li><li>Neo works out what the person is asking for.</li><li>It reads current facts, such as the real price, stock, order owner, or payment status.</li><li>If the action matters, Neo shows the exact details and asks the person to confirm.</li><li>Neo carries out the action once and saves what happened.</li><li>Neo replies using only the result it can prove.</li></ol><p>This is why the AI can help understand a sentence but cannot invent stock, confirm a payment, or move money by itself.</p>`,
      },
      {
        id: "trust-boundaries",
        title: "The five safety rules",
        body: `<ol><li><strong>AI does not decide what is true.</strong> Current product, order, payment, and delivery records do.</li><li><strong>Important actions need a clear confirmation.</strong> Neo shows the current details before publishing a product, creating an order, or sending money.</li><li><strong>People only see what belongs to them.</strong> Neo checks the signed-in person and the record owner.</li><li><strong>Outside companies must provide proof.</strong> A payment or delivery update is checked before Neo trusts it.</li><li><strong>Unsafe connections can be switched off.</strong> If a service is not ready, Neo stops that path instead of pretending it worked.</li></ol>`,
      },
      {
        id: "technical-words",
        title: "Technical words used later",
        body: `<p>The deeper pages use some engineering terms. Here is what they mean in this guide.</p><table><thead><tr><th>Word</th><th>Plain meaning</th></tr></thead><tbody><tr><td>Database</td><td>The place where Neo keeps its current records.</td></tr><tr><td>Provider</td><td>An outside company Neo connects to, such as Meta, a payment company, or a courier.</td></tr><tr><td>Callback</td><td>A message an outside company sends back to Neo with an update.</td></tr><tr><td>Queue</td><td>A saved list of jobs Neo still needs to complete.</td></tr><tr><td>Adapter</td><td>The small part of Neo that knows how to talk to one outside company.</td></tr><tr><td>Kill switch</td><td>A setting that can stop a risky feature quickly.</td></tr></tbody></table>`,
      },
      {
        id: "limitations",
        title: "What is still unfinished",
        body: `<p>Neo still has work to do before every feature can be opened to everyone. This includes fully completing privacy deletion requests across Neo and outside companies, keeping permanent system-health history, automatically warning staff about every serious failure, and finishing production approval for some payment, payout, refund, and delivery paths.</p><p>When one of these checks is missing, Neo should stop the affected action and ask for review. It should not claim the action succeeded.</p>${sourceList(["docs/audits/neo-systemic-product-reliability-audit.md", "docs/NEO_OUTCOME_MESSAGING.md"])}`,
      },
    ],
  },
  {
    slug: "runtime-topology",
    title: "How Neo runs",
    description: "The jobs Neo runs, the web addresses it uses, and how it starts and stops safely.",
    group: "How Neo works",
    sections: [
      {
        id: "process-roles",
        title: "Process roles",
        body: `<p><code>PROCESS_ROLE=all</code> serves HTTP and polls the durable worker. <code>web</code> serves HTTP without worker polling. <code>worker</code> runs the worker without accepting the normal application surface. The current deployment may use one <code>all</code> instance; PostgreSQL claims and advisory locks provide the foundation for later separation.</p>${diagram(["flowchart LR", "  Proxy[HTTPS proxy] --> Web[web or all process]", "  Web --> DB[(PostgreSQL)]", "  Worker[worker or all process] --> DB", "  DB --> Worker", "  Worker --> Providers[Meta, PSP, courier]", "  Web --> Pages[Public and protected pages]"].join("\n"))}`,
      },
      {
        id: "hosts",
        title: "Host routing",
        body: `<table><thead><tr><th>Origin</th><th>Purpose</th></tr></thead><tbody><tr><td><code>withneo.app</code></td><td>Neo parent, shared navigation, and legal pages.</td></tr><tr><td><code>shop.withneo.app</code></td><td>Neo Commerce marketing and commerce legal pages.</td></tr><tr><td><code>homes.withneo.app</code></td><td>Neo Homes public-information page only; it stays unavailable until its separate route qualifies.</td></tr><tr><td><code>app.withneo.app</code></td><td>Protected buyer, seller, creator, and operations pages.</td></tr><tr><td><code>api.withneo.app</code></td><td>Provider callbacks, liveness, readiness, and safe health summaries.</td></tr><tr><td><code>docs.withneo.app</code></td><td>This public engineering and operations guide.</td></tr></tbody></table><p>All origins can route to one container. In production, specialized origins are derived from the public origin when a deployment console leaves them equal. Explicit distinct origins win. The legacy <code>shopwithneo.com</code> host permanently redirects only after the candidate route, DNS, and certificate are healthy. Local development remains one-origin and exposes documentation under <code>/docs</code>.</p>`,
      },
      {
        id: "health-shutdown",
        title: "Health and graceful shutdown",
        body: `<p><code>/health</code> reports liveness and a deliberately limited beta summary. <code>/ready</code> executes a database query. Queue and provider health have separate endpoints. The Docker health check uses readiness.</p><p>On termination, the server stops accepting new work, clears the worker timer, waits for an in-flight worker pass, closes the HTTP listener, and then closes the database. Readiness is the correct deployment gate because a live process without database access cannot serve the system safely.</p>`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["platform/neo-api/src/entry/dev-server.ts", "platform/neo-api/src/shared/env.ts", "Dockerfile", "docs/DEPLOY_COOLIFY.md", "test/web.test.ts", "test/env.test.ts", "test/phase2-postgres-runtime.test.ts"])}`,
      },
    ],
  },
  {
    slug: "request-lifecycle",
    title: "What happens after a request arrives",
    description: "Follow one request from arrival to a saved result and a reply.",
    group: "How Neo works",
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
    title: "How a WhatsApp message moves through Neo",
    description: "How Neo receives a message, keeps it safe, understands it, and sends a reply.",
    group: "WhatsApp and chat",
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
        body: `<p>Buttons and lists are used only when the next step has bounded choices that the response actually presents. Product no-stock outcomes show the exact executed query and attach the live category list directly: only categories with something for sale, largest first with their item counts, at most nine plus Deals, so one tap searches a category that is actually stocked. With nothing listed, the no-stock line is sent as plain text; targeted questions and informational notices remain plain text. Structured checkout, seller-identity, and shop-first discovery tasks use signed WhatsApp Flows.</p><p>A valid native one-store cart opens one buyer checkout Flow for address, a fresh delivery quote, payment method, and review. The returned WhatsApp summary exposes <code>Pay Now</code>, <code>Edit Checkout</code>, and <code>Cancel</code>; only Pay Now creates the awaiting-payment order and payment request, without claiming the order is confirmed. Only provider-confirmed payment produces the buyer's payment and order confirmation plus bound tracking action. A definitive Meta Flow rejection preserves the cart behind <code>Resume Checkout</code> and <code>Get Help</code>, while ambiguous outcomes reconcile without risking a duplicate reply. Pure greetings preserve active workflow state and controls. Outbound messages are persisted with a stable relationship to the inbound event and response sequence.</p>`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["whatsapp/neo-commerce/src/commerce-conversation.ts", "whatsapp/neo-commerce/src/buyer-checkout-flow.ts", "platform/neo-api/src/shared/whatsapp-flow-endpoint.ts", "platform/neo-api/src/shared/provider-runtime.ts", "platform/neo-api/src/shared/durable-queue.ts", "platform/neo-api/src/commerce/meta-commerce.ts", "whatsapp/neo-commerce/test/buyer-checkout-flow.test.ts", "test/whatsapp-flow-endpoint.test.ts", "test/whatsapp.test.ts", "test/provider-runtime.test.ts", "test/phase2-postgres-runtime.test.ts"])}`,
      },
    ],
  },
  {
    slug: "conversation-planner",
    title: "How Neo understands a message",
    description: "How AI helps with language while Neo's own rules stay in control.",
    group: "WhatsApp and chat",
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
        body: `<p>Deterministic planner, policy, composer, compiler, authorization, and transcript tests form the normal gate. The 12-turn benchmark exercises the real isolated WhatsApp/database/catalogue path and asserts persisted evidence plus a zero-write boundary. AQ0–AQ6 are complete. AQ5 stores one redacted integrity-hashed replay envelope per normal decision; <code>ai:replay:conversation</code> uses SELECT-only export and offline validation/diff. <code>neo-conversation-tools-v23</code> covers every supported WhatsApp buyer and seller read/action boundary. <code>neo-conversation-candidate-adapter-v21</code> replays exact frozen results with zero database reads, writes, or provider calls. Governance and buyer actions require HMAC-attested result evidence bound to the exact decision, message, session, and actor; seller actions require independently loaded durable receipts plus authority and checkpoint/fulfilment bindings. Authorization, result, receipt, session, actor, subject, and redaction tampering fail closed. The final AQ6 audit inventories discovery, group deals, cart/checkout, tracking/remedies/reviews, privacy/support, registration/catalogue/publication, orders/fulfilment, payouts/protected handoff, customers/follow-up, and every named resume path.</p><p>Risk grading always selects corrections, repeated failures, low-confidence consequential turns, financial workflows, and support escalation while deterministically sampling ordinary turns. Atomic job claims plus attempt, provider-call, and estimated-cost ceilings bound execution. Human-approved suggestions alone enter regression intake, where the validated redacted replay through the reviewed decision is materialized as a versioned deterministic fixture and exportable bundle. The protected read-only conversation-quality dashboard reports loops, stale constraints, failed no-result recovery, corrections, tool/provider errors, overdue support SLA, escalation eligibility, grading state, alerts, and first-failure-layer clusters.</p>${sourceList(["db/migrations/054_conversation_replay_envelopes.sql", "db/migrations/055_conversation_quality_grading.sql", "whatsapp/neo-commerce/src/commerce-conversation.ts", "platform/neo-api/src/shared/conversation-policy.ts", "platform/neo-api/src/shared/conversation-response.ts", "platform/neo-api/src/shared/conversation-plan.ts", "platform/neo-api/src/shared/conversation-state.ts", "platform/neo-api/src/shared/conversation-replay.ts", "platform/neo-api/src/shared/conversation-replay-runtime.ts", "platform/neo-api/src/shared/conversation-candidate-capture.ts", "platform/neo-api/src/shared/conversation-review.ts", "platform/neo-api/src/shared/conversation-quality-operations.ts", "scripts/replay-conversation.ts", "scripts/conversation-quality-ops.ts", "test/conversation-policy.test.ts", "test/conversation-replay.test.ts", "test/conversation-review.test.ts", "test/conversation-quality-operations.test.ts", "test/assistant-quality-benchmark.test.ts", "test/whatsapp.test.ts"])}`,
      },
    ],
  },
  {
    slug: "conversation-state",
    title: "How Neo remembers unfinished work",
    description: "How a person can pause, return, confirm an action, or ask a human for help.",
    group: "WhatsApp and chat",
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
        body: `${sourceList(["platform/neo-api/src/shared/conversation-state.ts", "platform/neo-api/src/shared/conversation-goals.ts", "platform/neo-api/src/shared/conversation-shadow.ts", "platform/neo-api/src/shared/pending-actions.ts", "platform/neo-api/src/shared/support.ts", "db/migrations/030_goals_tools_cart.sql", "db/migrations/031_support_cases.sql", "db/migrations/050_conversation_shadow_state.sql", "test/whatsapp.test.ts", "test/web.test.ts", "test/pending-actions.test.ts", "test/support.test.ts"])}`,
      },
    ],
  },
  {
    slug: "commerce-language",
    title: "How Neo understands Nigerian shopping language",
    description: "How phrases such as “40k” and “no pass 40k” become clear naira prices.",
    group: "WhatsApp and chat",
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
        body: `${sourceList(["platform/neo-api/src/commerce/commerce-language.ts", "platform/neo-api/src/shared/conversation-state.ts", "whatsapp/neo-commerce/src/commerce-conversation.ts", "test/commerce-language.test.ts", "scripts/conversation-eval-corpus.ts", "scripts/openai-conversation-smoke.ts"])}`,
      },
    ],
  },
  {
    slug: "catalogue",
    title: "How product search works",
    description: "How Neo finds available products and keeps product information honest.",
    group: "Buying and selling",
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
        body: `<p>A provider failure records failed mapping state for safe retry. Native list ordering follows the requested input order. Meta synchronization may be implemented and tested without being certified for a particular production account or credential rotation.</p>${sourceList(["platform/neo-api/src/commerce/catalog.ts", "platform/neo-api/src/commerce/meta-commerce.ts", "scripts/meta-commerce-setup.ts", "test/catalog.test.ts", "test/meta-commerce.test.ts"])}`,
      },
    ],
  },
  {
    slug: "checkout-orders",
    title: "From cart to confirmed order",
    description: "What happens when a buyer chooses products, checks out, pays, and gets an order.",
    group: "Buying and selling",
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
        body: `<p>Advisory locks and guarded updates prevent overselling and duplicate conversion. Revalidation catches changed price, stock, ownership, address, quote, or cart version before consequential writes. A stale summary is invalidated and must be replaced with current facts.</p>${sourceList(["platform/neo-api/src/commerce/orders.ts", "platform/neo-api/src/commerce/catalog.ts", "platform/neo-api/src/shared/pending-actions.ts", "db/migrations/030_goals_tools_cart.sql", "test/orders.test.ts", "test/phase3.e2e.test.ts"])}`,
      },
      {
        id: "retention",
        title: "Guarded post-purchase and retention paths",
        body: `<p>Six default-off flags independently guard seller attention, buyer post-purchase controls, reorder, saved intents, alerts, and personalisation. Seller attention is a zero-write projection of current support, dispute, shipment, order, consent, and inventory records. Address and delivery-window requests create order-bound support subjects and never modify a courier booking.</p><p>Reorder revalidates every original seller, store, product, variant, quantity, price, and stock fact. Unavailable items and changed prices require explicit buyer choices. Success creates only one active cart; it reserves no inventory, creates no order or payment, and requires a fresh quote plus the normal confirmation path.</p><p>Saved-intent alert delivery remains blocked until privacy fulfilment, purpose consent, exact template approval, exact provider-target certification, opt-out, and reconciliation drills pass.</p>${sourceList(["docs/NEO_RETENTION_PLAN.md", "platform/neo-api/src/commerce/seller-attention.ts", "platform/neo-api/src/commerce/buyer-retention.ts", "platform/neo-api/src/shared/saved-intents.ts", "platform/neo-api/src/shared/retention-notifications.ts", "db/migrations/066_retention_foundations.sql", "db/migrations/067_saved_intents_notifications.sql", "test/retention.test.ts"])}`,
      },
    ],
  },
  {
    slug: "payments-logistics",
    title: "Payments, delivery, and tracking",
    description: "How Neo checks payment, arranges delivery safely, and reports the latest status.",
    group: "Buying and selling",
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
        body: `<p>Known transient failures use bounded retry. Unknown checkout, refund, booking, or transfer outcomes enter provider-specific reconciliation. A provider success is never inferred from a timeout. General live refund and courier-booking availability remains gated by exact-target evidence.</p>${sourceList(["platform/neo-api/src/shared/payments.ts", "platform/neo-api/src/shared/shipments.ts", "platform/neo-api/src/shared/provider-runtime.ts", "test/payments.test.ts", "test/shipments.test.ts"])}`,
      },
    ],
  },
  {
    slug: "trust-support",
    title: "Reviews, returns, and support",
    description: "How buyers leave reviews, report a problem, share private evidence, and get help.",
    group: "Buying and selling",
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
        body: `${sourceList(["platform/neo-api/src/commerce/reviews.ts", "platform/neo-api/src/commerce/disputes.ts", "platform/neo-api/src/shared/uploads.ts", "platform/neo-api/src/shared/support.ts", "platform/neo-api/src/shared/privacy.ts", "test/phase5.e2e.test.ts", "test/support.test.ts", "test/security.test.ts"])}`,
      },
    ],
  },
  {
    slug: "authentication-security",
    title: "How Neo protects people and private data",
    description: "How Neo checks identity, ownership, private information, and access to protected pages.",
    group: "Safety and records",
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
        body: `<p>Ordinary WhatsApp chat must not request or store BVN/NIN. Neo does not collect BVN. Seller NIN enters only through the signed, expiring seller-identity Flow; it is encrypted while the Dojah request is queued, matched on legal name and the NIN-registered phone, then purged with the submitted legal name after every terminal attempt. Live identity verification remains unavailable until the exact Dojah account and deployment target are certified.</p><p>Privacy intake creates one open audited request per canonical phone and supports controlled review transitions. A default-on terminal-state guard records redacted category outcomes and returns <code>fulfilment_blocked</code> instead of <code>completed</code> while any postcondition is missing. Automated field-level deletion/anonymization, legal holds, and provider fulfilment are not complete. Public documentation therefore describes request intake and guarded review, not completed erasure.</p>${sourceList(["platform/neo-api/src/shared/nin-verification.ts", "platform/neo-api/src/shared/whatsapp-flow-contracts.ts", "assets/whatsapp-flows/seller-verification.json", "platform/neo-api/src/shared/privacy.ts", "db/migrations/069_privacy_fulfilment_guard.sql", "test/nin-verification.test.ts", "test/phase2-postgres-runtime.test.ts"])}`,
      },
      {
        id: "evidence",
        title: "Evidence and tests",
        body: `${sourceList(["platform/neo-api/src/commerce/buyer-auth.ts", "platform/neo-api/src/commerce/seller-auth.ts", "platform/neo-api/src/shared/creator-auth.ts", "platform/neo-api/src/commerce/admin-auth.ts", "platform/neo-api/src/shared/rate-limit.ts", "platform/neo-api/src/shared/uploads.ts", "platform/neo-api/src/shared/privacy.ts", "platform/neo-api/src/shared/env.ts", "test/security.test.ts"])}`,
      },
    ],
  },
  {
    slug: "database",
    title: "How Neo stores information",
    description: "Where Neo keeps its records and how developers change that structure safely.",
    group: "Safety and records",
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
        body: `${sourceList(["platform/neo-api/src/shared/db.ts", "platform/neo-api/src/shared/migrate.ts", "platform/neo-api/src/shared/postgres-migrations.ts", "platform/neo-api/src/shared/database-copy.ts", "db/migrations/", "test/migration-sql.test.ts", "test/phase2-postgres-runtime.test.ts"])}`,
      },
    ],
  },
  {
    slug: "durable-worker",
    title: "How Neo finishes background jobs",
    description: "How saved jobs are completed once, retried after a problem, or sent for review.",
    group: "Safety and records",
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
        body: `<p>Queue health exposes counts, not payloads. Dead letters and reconciliation items are visible to protected operations and explicit commands. Current process-local counters are useful diagnostics but do not replace durable metrics, alerting, or service-level objectives.</p>${sourceList(["platform/neo-api/src/shared/durable-queue.ts", "platform/neo-api/src/shared/provider-runtime.ts", "scripts/queue-ops.ts", "db/migrations/026_conversation_inbox_outbox.sql", "test/durable-queue.test.ts", "test/provider-runtime.test.ts"])}`,
      },
    ],
  },
  {
    slug: "financial-ledger",
    title: "How Neo records money",
    description: "How Neo records who money belongs to without changing or hiding old entries.",
    group: "Money",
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
        body: `<p>Payout rows derive from funded available ledger balances, not the gross payment. Disputes, refunds, risk, reserves, and financial divergence can hold availability. Provider-confirmed transfers post a separate journal.</p><p>The ledger being implemented, tested, or deployed does not mean live payouts or refunds are enabled. Money movement also requires a verified recipient, exact provider evidence, kill-switch enablement, certification, and clear reconciliation state.</p>${sourceList(["platform/neo-api/src/shared/finance/settlement-policy.ts", "platform/neo-api/src/shared/finance/ledger.ts", "db/migrations/032_financial_ledger.sql", "test/settlement-policy.test.ts", "test/financial-ledger.test.ts"])}`,
      },
    ],
  },
  {
    slug: "payouts-recovery",
    title: "Payouts, refunds, and recovery",
    description: "How Neo handles money going out, reversals, failures, and later corrections.",
    group: "Money",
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
        body: `<p>${status("Implemented and tested", "good")} Recipient, Paystack transfer, signed callback, reconciliation, refund, reserve, negative-balance, and protected operations machinery.</p><p>${status("Disabled or uncertified", "warn")} General live payout transfers and live refunds. Paystack is the selected live payout adapter, but the exact production target is not yet certified and both money-movement switches remain fail-closed. Closed-beta sandbox payout moves no money; test-mode refunds are not live-money evidence.</p>${sourceList(["platform/neo-api/src/shared/payout-provider.ts", "platform/neo-api/src/shared/payout-verification.ts", "platform/neo-api/src/shared/payout-execution.ts", "platform/neo-api/src/shared/payout-reconciliation.ts", "platform/neo-api/src/commerce/payment-adjustments.ts", "test/payout-provider.test.ts", "test/payout-execution.test.ts", "test/payment-adjustments.test.ts"])}`,
      },
    ],
  },
  {
    slug: "providers-certification",
    title: "How Neo connects to outside companies",
    description: "How payment, delivery, identity, and messaging connections are checked and controlled.",
    group: "Money",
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
        body: `<p>Public health exposes capability, provider, whether certification is required, validity, and expiry only. It does not expose credential labels, evidence payloads, provider references, private callback details, or internal deployment identifiers.</p><p>The repository-only certification runbook contains controlled drill requirements. Operators must keep credentials and evidence in protected storage and avoid real customer data.</p>${sourceList(["platform/neo-api/src/shared/provider-certification.ts", "platform/neo-api/src/shared/provider-canary.ts", "docs/PROVIDER_CERTIFICATION.md", "test/provider-certification.test.ts", "test/provider-canary.test.ts"])}`,
      },
    ],
  },
  {
    slug: "development",
    title: "Run Neo on your computer",
    description: "The shortest safe setup guide for a developer working locally.",
    group: "For developers",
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
        body: `${code("npm run db:start\nnpm run env:check\nnpm run typecheck\nnpm test\nnpm audit --omit=dev\nnpm run docs:check", "shell")}<p>Provider canaries and live AI smokes are intentionally not part of routine local setup. They require the correct target, credentials, cost/side-effect approval, and the relevant runbook.</p>${sourceList(["README.md", ".env.example", "platform/neo-api/src/shared/env.ts", "platform/neo-api/src/shared/db.ts", "test/env.test.ts"])}`,
      },
    ],
  },
  {
    slug: "testing-evaluation",
    title: "How to check a change",
    description: "Which checks to run before saying a change is ready.",
    group: "For developers",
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
        body: `<p>AQ5 and AQ6 are complete for their declared exit gates: supported production turns have immutable redacted evidence, offline candidate reproduction/diff, bounded candidate capture, risk-based grading, first-failure clustering, reviewed replay-backed regression fixtures, durable quality signals/alerts, and route-complete read/action replay contracts. The final inventory covers every supported WhatsApp buyer/seller route and named resume workflow. Mandatory live-model CI thresholds, full distributed tracing/OpenTelemetry, privacy post-condition drills, continuous financial scanners, and exact-target live-provider certification remain open programme work. A large deterministic suite does not by itself certify a live provider or prove production operations.</p>${sourceList([".github/workflows/ci.yml", "platform/neo-api/src/shared/conversation-replay.ts", "platform/neo-api/src/shared/conversation-replay-runtime.ts", "platform/neo-api/src/shared/conversation-review.ts", "platform/neo-api/src/shared/conversation-quality-operations.ts", "scripts/replay-conversation.ts", "scripts/conversation-quality-ops.ts", "test/conversation-replay.test.ts", "test/conversation-review.test.ts", "test/conversation-quality-operations.test.ts", "scripts/openai-planner-smoke.ts", "scripts/openai-conversation-smoke.ts", "docs/audits/neo-conversational-commerce-architecture-audit.md"])}`,
      },
    ],
  },
  {
    slug: "deployment-operations",
    title: "How to release or roll back Neo",
    description: "How operators publish a safe release, reverse it, and investigate common problems.",
    group: "For developers",
    sections: [
      {
        id: "deployment",
        title: "Deployment topology",
        body: `${diagram(["flowchart TB", "  Internet --> Proxy[Coolify HTTPS proxy]", "  Proxy --> Parent[withneo.app]", "  Proxy --> Commerce[shop.withneo.app]", "  Proxy --> Homes[homes.withneo.app]", "  Proxy --> App[app.withneo.app]", "  Proxy --> API[api.withneo.app]", "  Proxy --> Docs[docs.withneo.app]", "  Parent --> Container[Neo Node 24 container]", "  Commerce --> Container", "  Homes --> Container", "  App --> Container", "  API --> Container", "  Docs --> Container", "  Container --> PG[(Managed PostgreSQL)]", "  Container --> Object[Private object storage]", "  Container --> Providers[Certified provider adapters]"].join("\n"))}<p>The root Docker image runs as a non-root user, exposes port 3000, and uses <code>/ready</code> for health. All product hostnames may route to the same container. The Homes experience stays unavailable until its distinct route qualifies.</p>`,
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
        body: `<p>Do not publish provider evidence, credentials, customer data, private URLs, internal application identifiers, or raw callback payloads. Do not blindly replay ambiguous financial or courier commands. Keep callback ingestion and reconciliation available during incidents even when new external writes are disabled.</p>${sourceList(["Dockerfile", "docs/DEPLOY_COOLIFY.md", "docs/PROVIDER_CERTIFICATION.md", "platform/neo-api/src/entry/dev-server.ts", "platform/neo-api/src/shared/durable-queue.ts"])}`,
      },
    ],
  },
  {
    slug: "api-reference",
    title: "API reference for integrations",
    description: "The exact routes outside services use to send updates to Neo.",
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
        body: `<p><code>platform/neo-api/src/entry/openapi.ts</code> owns the generated contract. <code>platform/neo-api/src/entry/dev-server.ts</code> remains the runtime source of truth for route behavior, while provider adapters own signature and payload parsing. Contract validation checks path and operation inventory, stable operation IDs, callback security, schemas, branding, and public disclosure safety.</p><p>When an HTTP route, header, callback payload, response, rate limit, provider boundary, or capability status changes, update the runtime, OpenAPI contract, focused tests, this page, and the traceability ledger together.</p>${sourceList(["platform/neo-api/src/entry/openapi.ts", "platform/neo-api/src/entry/dev-server.ts", "platform/neo-api/src/shared/provider-runtime.ts", "test/openapi.test.ts", "test/web.test.ts"])}`,
      },
    ],
  },
  {
    slug: "capability-status",
    title: "What works today",
    description: "A clear list of what works, what is limited to testers, and what is not ready yet.",
    group: "Reference",
    sections: [
      {
        id: "matrix",
        title: "Capability matrix",
        body: capabilityRegistryTable(),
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
        body: `<ul><li>No native mobile app.</li><li>No general live payout, refund, or courier-booking claim.</li><li>Privacy fulfilment execution is default off; provider work requires reviewed evidence or an exact legal hold before completion.</li><li>Durable application lifecycle events and convergence scanners exist, but an external metrics and alert delivery service is not claimed.</li><li>No item-level free-form conversational cart mutation.</li><li>No seller team, broadcast, analytics, subscription, wishlist, gift, negotiation, supplier, or geospatial feature.</li></ul>`,
      },
      {
        id: "maintenance",
        title: "How this matrix changes",
        body: `<p>A runtime status changes only when implementation, reachability, deterministic scenario tests, immutable deployment evidence, enablement, and provider certification support the exact new wording. Roadmap placement and a successful sandbox run are not sufficient. Contradictory or missing evidence fails closed.</p>${sourceList(["AGENTS.md", "docs/NEO_OUTCOME_MESSAGING.md", "docs/audits/neo-systemic-product-reliability-audit.md", "platform/neo-api/src/shared/capabilities.ts", "platform/neo-api/src/shared/capability-runtime.ts", "platform/neo-api/src/shared/provider-certification.ts"])}`,
      },
    ],
  },
  {
    slug: "glossary-contributing",
    title: "Plain-language glossary and writing guide",
    description: "Simple meanings for technical words and rules for keeping this guide understandable.",
    group: "Reference",
    sections: [
      {
        id: "glossary",
        title: "Technical words in plain English",
        body: `<dl class="glossary"><dt>Action digest</dt><dd>A fingerprint of the exact action a person reviewed. If the action changes, the fingerprint no longer matches.</dd><dt>Advisory lock</dt><dd>A database rule that makes one job wait while another job is changing the same conversation, order, or payout.</dd><dt>Available balance</dt><dd>Money recorded for an owner that is no longer waiting for a hold or review.</dd><dt>Certification</dt><dd>Proof that one exact connection to an outside company passed its production checks.</dd><dt>Conversation goal</dt><dd>The job a person is trying to finish in a chat, including where they stopped.</dd><dt>Held balance</dt><dd>Money recorded for an owner that cannot be paid out yet.</dd><dt>Inbox event</dt><dd>An update from an outside company that Neo saves before working on it.</dd><dt>Outbox command</dt><dd>A saved instruction that Neo still needs to send to an outside company.</dd><dt>Reconciliation</dt><dd>Checking Neo's records against an outside company's records and fixing a mismatch safely.</dd><dt>Sandbox</dt><dd>A test setup where no real money moves and no real-world job is completed.</dd></dl>`,
      },
      {
        id: "contribution",
        title: "How to update this guide",
        body: `<ol><li>Check the current code, test, and product journey before changing a claim.</li><li>Write the user's journey first: what they do, what Neo does next, and what result they see.</li><li>Add technical detail only after the simple explanation.</li><li>Say clearly whether a feature is built, live, switched on, test only, or unfinished.</li><li>Never publish secrets, private customer details, or instructions that make an attack easier.</li><li>Run the documentation checks and open the changed pages on desktop and mobile.</li><li>Update the deeper project records when a product rule, safety rule, or release process changed.</li></ol>`,
      },
      {
        id: "style",
        title: "The plain-language rule",
        body: `<p>Assume the reader knows nothing about Neo and has not studied software engineering.</p><ol><li>Start with what the feature helps a person do.</li><li>Tell the story in the order it happens.</li><li>Use everyday words before technical words.</li><li>When a technical word is necessary, explain it the first time.</li><li>Keep paragraphs short and remove details that do not help the current step.</li><li>Put file names, internal controls, and proof after the simple explanation.</li><li>Label future or test-only work clearly.</li></ol><p>Diagrams should use the words a reader already learned on the page. Public claims must still follow <code>docs/NEO_OUTCOME_MESSAGING.md</code>.</p>`,
      },
      {
        id: "verification",
        title: "Documentation verification",
        body: `${code("npm run docs:check\nnpm run typecheck\nnpm test\ngit diff --check", "shell")}<p>Local and deployed browser QA checks navigation, search, tables of contents, Mermaid rendering, internal links, keyboard behavior, 404 pages, responsive layout, and the public/app/API/docs host boundary.</p>${sourceList(["platform/neo-api/src/shared/documentation.ts", "scripts/check-documentation.ts", "test/documentation.test.ts", "docs/audits/documentation-traceability.md"])}`,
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

function marketingHref(env: RuntimeEnv, brandId: "neo" | "commerce" | "homes"): string {
  const explicitlyConfigured = brandId === "commerce"
    ? env.NEO_COMMERCE_SITE_URL
    : brandId === "homes"
      ? env.NEO_HOMES_SITE_URL
      : env.NEO_PARENT_SITE_URL;
  if (explicitlyConfigured) return explicitlyConfigured.replace(/\/$/, "");
  if (env.APP_ENV !== "production") {
    if (brandId === "commerce") return "/commerce";
    if (brandId === "homes") return "/homes";
    return "/";
  }
  if (brandId === "commerce") return neoCommerceSiteUrl(env);
  if (brandId === "homes") return neoHomesSiteUrl(env);
  return neoParentSiteUrl(env);
}

function readinessHref(env: RuntimeEnv): string {
  return env.APP_ENV === "production" ? `${apiUrl(env)}/ready` : "/ready";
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
  const title = page ? `${page.title} | Neo guide` : "Neo guide";
  const description = page?.description ?? "Learn what Neo does and how it works, one step at a time.";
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
  <meta name="theme-color" content="#f3efe5">
  <meta property="og:title" content="${escapeAttr(title)}">
  <meta property="og:description" content="${escapeAttr(description)}">
  <meta property="og:image" content="/assets/brand/neo/neo-logo.png">
  <link rel="canonical" href="${escapeAttr(canonical)}">
  <link rel="icon" type="image/png" href="/assets/brand/neo/neo-mark.png">
  <link rel="stylesheet" href="/assets/web/neo-web-system.css?v=20260810-5">
  ${swaggerHead}
  <title>${escapeHtml(title)}</title>
  <style>${documentationStyles()}${documentationBrandStyles()}${documentationProductStyles()}.brand-mark{width:38px;height:38px;border-radius:0;background:transparent}.brand-mark img{display:block;width:38px;height:38px;filter:none}.swagger-shell{margin-top:18px;overflow:hidden;border:1px solid var(--line);border-radius:16px;background:#fff}.swagger-loading{padding:22px}.swagger-ui{font-family:var(--neo-font-sans);color:var(--ink)}.swagger-ui .info{margin:24px 0}.swagger-ui .info .title,.swagger-ui .opblock-tag{font-family:var(--neo-font-sans);color:var(--ink)}.swagger-ui .scheme-container{display:none}.swagger-ui .auth-wrapper,.swagger-ui .authorization__btn,.swagger-ui .try-out{display:none!important}.swagger-ui .opblock.opblock-get{border-color:#126b8e;background:rgba(18,107,142,.06)}.swagger-ui .opblock.opblock-post{border-color:#ce6d2e;background:rgba(206,109,46,.07)}.swagger-ui .btn{border-radius:999px}.swagger-ui .model-box{background:#f4f5f9}</style>
</head>
<body class="neo-web neo-docs">
  <a class="skip-link" href="#docs-content">Skip to content</a>
  <header class="docs-header">
    <a class="docs-brand neo-web-lockup" href="${escapeAttr(documentationPath(env))}" aria-label="Neo Docs home"><span class="brand-mark"><img src="/assets/brand/neo/neo-mark.png" alt=""></span><span>Neo <small>Docs</small></span></a>
    <div class="header-actions"><button class="search-button" type="button" data-open-search aria-keyshortcuts="/">Search <kbd>/</kbd></button><button class="nav-button" type="button" data-toggle-nav aria-expanded="false" aria-controls="docs-navigation">Menu</button><a href="${escapeAttr(marketingHref(env, "neo"))}">Neo home</a></div>
  </header>
  <div class="docs-shell">
    <nav class="docs-nav" id="docs-navigation" aria-label="Documentation">${navigation}</nav>
    <main class="docs-main" id="docs-content" tabindex="-1">${body}${page ? `<nav class="page-pagination" aria-label="Page navigation">${previous ? `<a href="${escapeAttr(documentationPath(env, previous.slug))}"><span>Previous</span>${escapeHtml(previous.title)}</a>` : "<span></span>"}${next ? `<a class="next" href="${escapeAttr(documentationPath(env, next.slug))}"><span>Next</span>${escapeHtml(next.title)}</a>` : ""}</nav>` : ""}<footer class="docs-footer"><span>Documentation release ${DOCUMENTATION_RELEASE}</span><a href="${escapeAttr(readinessHref(env))}">Service readiness</a><a href="${escapeAttr(marketingHref(env, "commerce"))}">Neo Commerce</a><a href="${escapeAttr(marketingHref(env, "homes"))}">Neo Homes</a></footer></main>
    ${toc}
  </div>
  <dialog class="search-dialog" id="docs-search"><form method="dialog"><div class="search-head"><label for="docs-search-input">Search the guide</label><button value="close" aria-label="Close search">Close</button></div><input id="docs-search-input" type="search" autocomplete="off" placeholder="Try products, payments, delivery, or setup…"><div id="docs-search-results" class="search-results" aria-live="polite"></div></form></dialog>
  <script>window.__NEO_DOCS_INDEX__=${searchIndex};${documentationScript()}</script>
  <script type="module">import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs"; mermaid.initialize({startOnLoad:true,securityLevel:"strict",theme:"base",themeVariables:{primaryColor:"#e8f1f4",primaryTextColor:"#1b1b18",primaryBorderColor:"#126b8e",lineColor:"#6a6962",secondaryColor:"#f7eee3",tertiaryColor:"#f3efe5",fontFamily:"Inter, ui-sans-serif, system-ui"}});</script>
  ${swaggerScripts}
</body>
</html>`;
}

function renderDocumentationHome(env: RuntimeEnv): string {
  const featured = ["overview", "repository", "system-architecture", "checkout-orders", "development", "capability-status"].map((slug) => documentationPageBySlug(slug)!).map((page) => `<a class="feature-card" href="${escapeAttr(documentationPath(env, page.slug))}"><span>${escapeHtml(page.group)}</span><h2>${escapeHtml(page.title)}</h2><p>${escapeHtml(page.description)}</p></a>`).join("");
  return `<section class="docs-hero"><p class="eyebrow">The Neo guide</p><h1>Learn how Neo works.<br>One step at a time.</h1><p>See what Neo offers on WhatsApp, then explore Neo Commerce, Neo Homes, the code, safety, testing, and release guides.</p><div class="hero-actions"><a class="primary-action" href="${escapeAttr(documentationPath(env, "overview"))}">Start with Neo</a><button type="button" data-open-search>Find a topic</button></div><dl class="release-strip"><div><dt>Updated</dt><dd>${DOCUMENTATION_RELEASE}</dd></div><div><dt>Main channel</dt><dd>WhatsApp</dd></div><div><dt>Products</dt><dd>Commerce + Homes</dd></div><div><dt>Start here</dt><dd>What Neo does</dd></div></dl></section><section class="feature-grid" aria-label="Choose where to start">${featured}</section><section class="truth-panel"><div><p class="eyebrow">Read the status</p><h2>Built does not always mean ready for public use.</h2></div><p>The <a href="${escapeAttr(documentationPath(env, "capability-status"))}">What works today</a> page shows what works, what is being tested, and what still needs work.</p></section>`;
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

function documentationBrandStyles(): string {
  return `:root{--ink:#1b1b18;--muted:#66645d;--green:#126b8e;--green-dark:#0a4f69;--mint:#e7f0f3;--cream:#f8eee2;--line:#d6d1c5;--paper:#f3efe5;--code:#20201d;--shadow:0 22px 70px rgba(28,28,24,.13)}body{background:#c9c9c3;color:var(--ink)}a{color:#0d6485}.docs-header{height:76px;padding:0 max(24px,calc((100vw - 1280px)/2 + 24px));border-bottom:1px solid rgba(27,27,24,.12);background:rgba(243,239,229,.94)}.docs-brand{gap:12px;color:var(--ink)}.docs-brand small{color:#68665f}.header-actions{gap:10px}.header-actions>a{display:inline-flex;align-items:center;min-height:40px;padding:0 12px;border-radius:999px;color:var(--ink);text-decoration:none}.header-actions>a:hover{background:rgba(27,27,24,.07)}.search-button,.nav-button{min-height:40px;border-color:rgba(27,27,24,.16);border-radius:999px;background:rgba(255,255,255,.52);color:var(--ink)}.search-button:hover,.nav-button:hover{background:#fff}.search-button kbd{border-color:rgba(27,27,24,.15);background:transparent}.docs-shell{width:min(1280px,calc(100% - 32px));min-height:calc(100vh - 108px);margin:20px auto 44px;grid-template-columns:268px minmax(0,1fr);justify-content:stretch;align-items:stretch;overflow:clip;border:1px solid rgba(27,27,24,.1);border-radius:28px;background:var(--paper);box-shadow:var(--shadow)}.docs-shell:has(.docs-toc){grid-template-columns:268px minmax(0,1fr) 220px}.docs-nav{top:96px;height:calc(100vh - 116px);padding:34px 28px 64px;border-right:0;background:#20201d}.nav-group{margin-bottom:30px}.nav-group h2{color:#aaa79f;font-size:.68rem}.nav-group a{margin:3px -10px;padding:8px 10px;border-radius:9px;color:#dedbd2}.nav-group a:hover{background:rgba(255,255,255,.08);color:#fff}.nav-group a[aria-current="page"]{background:#126b8e;color:#fff}.docs-main{padding:62px 56px 0;background:var(--paper)}.docs-toc{top:96px;max-height:calc(100vh - 116px);padding:38px 24px;background:#e9e4da}.docs-toc a{border-left-color:#c5bfb3;color:#66645d}.docs-toc a:hover{border-color:#126b8e;color:#126b8e}.docs-hero{padding:26px 0 42px}.eyebrow{color:#126b8e}.docs-hero h1,.article-header h1{color:#171714;letter-spacing:-.072em}.docs-hero h1{max-width:900px;font-size:clamp(3.65rem,6.6vw,6.4rem);line-height:.88}.docs-hero>p:not(.eyebrow),.article-header>p{max-width:690px;color:#5f5d57;font-size:1.08rem;line-height:1.62}.hero-actions{margin:30px 0}.primary-action,.hero-actions button{min-height:48px;border-radius:999px;padding:12px 19px}.primary-action{background:#126b8e}.hero-actions button{background:#20201d;color:#fff}.primary-action:hover,.hero-actions button:hover{transform:translateY(-1px)}.release-strip{margin-top:42px;border-color:#cbc5b9;border-radius:18px;background:#cbc5b9}.release-strip div{min-height:100px;padding:18px;background:#faf7ef}.release-strip dt{color:#716f68}.release-strip dd{font-size:.92rem}.feature-grid{gap:16px}.feature-card{min-height:204px;padding:24px;border-color:#d2ccbf;border-radius:20px;background:#faf7ef}.feature-card:hover{border-color:#126b8e;box-shadow:0 16px 40px rgba(28,28,24,.09)}.feature-card span{color:#126b8e}.feature-card h2{margin-top:28px;font-size:1.42rem;letter-spacing:-.035em}.feature-card p{color:#66645d;line-height:1.55}.truth-panel{margin:50px 0;padding:34px;border-radius:22px;background:#20201d}.truth-panel>p{color:#cecbc3}.truth-panel a{color:#8bc7dc}.article-header{padding:6px 0 38px;border-bottom-color:#d6d1c5}.article-header h1{font-size:clamp(3rem,5.3vw,5rem);line-height:.94}.docs-article>section{padding:38px 0;border-bottom-color:#d6d1c5}.docs-article h2{font-size:1.85rem}.docs-article p,.docs-article li,.docs-article dd{color:#55534e}.docs-article code:not(.code-block code),.docs-footer code{background:#e5e0d5;color:#263b43}.docs-article table{border-color:#cec8bc;background:#faf7ef}.docs-article th,.docs-article td{border-bottom-color:#d8d2c7}.docs-article th{background:#e9e4da}.code-block{border-radius:16px;background:#20201d}.diagram-frame{border-color:#cec8bc;border-radius:18px;background:#faf7ef}.card-grid article{border:1px solid #d6d1c5;border-radius:16px;background:#faf7ef}.source-list li code{border-color:#cec8bc;background:#faf7ef!important}.page-pagination a{border-color:#cec8bc;border-radius:16px;background:#faf7ef}.page-pagination a:hover{border-color:#126b8e}.docs-footer{border-top-color:#d6d1c5;color:#68665f}.docs-footer a{color:#1b1b18}.search-dialog{border-radius:24px;background:var(--paper)}.search-dialog::backdrop{background:rgba(24,24,21,.66)}.search-dialog input{border-color:#cbc5b9;background:#faf7ef}.search-dialog input:focus{border-color:#126b8e}.search-results a:hover{background:#e7f0f3}.search-results span{color:#126b8e}@media(max-width:1100px){.docs-shell,.docs-shell:has(.docs-toc){grid-template-columns:240px minmax(0,1fr)}.docs-main{padding:54px 40px 0}.release-strip div{padding:14px 12px}.release-strip dd{font-size:.84rem}}@media(max-width:760px){body{background:var(--paper)}.docs-header{height:66px;padding:0 14px}.brand-mark,.brand-mark img{width:38px!important;height:38px!important}.docs-shell,.docs-shell:has(.docs-toc){display:block;width:100%;min-height:calc(100vh - 66px);margin:0;border:0;border-radius:0;box-shadow:none}.docs-nav{inset:66px 0 0;height:auto;padding:28px 24px 64px;border-radius:0;background:#20201d}.docs-main{padding:40px 20px 0}.docs-hero{padding:10px 0 34px}.docs-hero h1{max-width:350px;font-size:clamp(3rem,15vw,3.8rem);line-height:.88}.docs-hero>p:not(.eyebrow){font-size:1rem;line-height:1.55}.hero-actions{display:grid;grid-template-columns:1fr 1fr}.primary-action,.hero-actions button{width:100%;min-height:48px;padding:10px 12px}.release-strip{margin-top:34px}.release-strip div{min-height:92px;padding:15px}.release-strip dd{font-size:.84rem;line-height:1.35}.feature-grid{gap:12px}.feature-card{min-height:0;padding:22px}.feature-card h2{margin-top:20px}.truth-panel{margin:36px 0;padding:26px}.article-header h1{font-size:clamp(2.7rem,13vw,3.5rem)}.docs-article>section{padding:32px 0}.docs-article h2{font-size:1.55rem}.diagram-frame{padding:12px}.mermaid{min-width:0}.mermaid svg{display:block;max-width:100%!important;height:auto!important}.docs-footer{gap:12px;padding-bottom:28px}.docs-footer a{margin-right:10px}}@media(max-width:390px){.docs-main{padding-inline:18px}.docs-hero h1{font-size:3.05rem}.hero-actions{grid-template-columns:1fr}.release-strip{grid-template-columns:1fr 1fr}}`;
}

function documentationProductStyles(): string {
  return `:root{--ink:var(--neo-ink);--muted:var(--neo-muted);--green:var(--neo-parent);--green-dark:#0a4f69;--mint:var(--neo-surface-soft);--cream:var(--neo-surface-soft);--line:var(--neo-line);--paper:var(--neo-surface);--code:var(--neo-inverse);--shadow:var(--neo-shadow-md)}body{background:var(--neo-surface);font-family:var(--neo-font-sans)}.docs-header{height:72px;padding:0 max(20px,calc((100vw - 1320px)/2 + 20px));border-color:var(--neo-line);background:rgba(255,255,255,.94)}.docs-brand{font-weight:650;letter-spacing:-.02em}.docs-brand small{color:var(--neo-muted);font-weight:550}.header-actions>a,.search-button,.nav-button{min-height:40px;border:1px solid var(--neo-line);border-radius:999px;padding:9px 14px;background:var(--neo-surface);box-shadow:var(--neo-shadow-sm);font-weight:600}.header-actions>a:hover,.search-button:hover,.nav-button:hover{background:var(--neo-surface-soft)}.docs-shell,.docs-shell:has(.docs-toc){width:min(1320px,100%);min-height:calc(100vh - 72px);margin:0 auto;grid-template-columns:248px minmax(0,1fr) 220px;overflow:visible;border:0;border-radius:0;background:var(--neo-surface);box-shadow:none}.docs-shell:not(:has(.docs-toc)){grid-template-columns:248px minmax(0,1fr)}.docs-nav{top:72px;height:calc(100vh - 72px);padding:34px 26px 64px;border-right:1px solid var(--neo-line);background:var(--neo-surface-soft)}.nav-group h2{color:#777887;font-weight:650}.nav-group a{color:var(--neo-muted);font-size:.84rem}.nav-group a:hover{background:var(--neo-surface-hover);color:var(--neo-ink)}.nav-group a[aria-current="page"]{background:var(--neo-inverse);color:#fff;font-weight:600}.docs-main{padding:68px clamp(34px,5vw,70px) 0;background:var(--neo-surface)}.docs-toc{top:72px;max-height:calc(100vh - 72px);padding:38px 24px;background:var(--neo-surface);border-left:1px solid var(--neo-line)}.docs-toc a{border-color:var(--neo-line);color:var(--neo-muted)}.docs-hero{padding:24px 0 42px}.eyebrow{color:var(--neo-parent);font-weight:650;letter-spacing:.1em}.docs-hero h1,.article-header h1{color:var(--neo-ink);font-weight:520;letter-spacing:-.055em}.docs-hero h1{max-width:820px;font-size:clamp(3.4rem,6vw,5.5rem);line-height:.96}.docs-hero>p:not(.eyebrow),.article-header>p{color:var(--neo-muted);font-size:1rem;line-height:1.6}.primary-action,.hero-actions button{min-height:44px;border:1px solid var(--neo-line);border-radius:999px;padding:10px 17px;font-weight:600;box-shadow:var(--neo-shadow-sm)}.primary-action{border-color:var(--neo-inverse);background:var(--neo-inverse)}.hero-actions button{background:var(--neo-surface);color:var(--neo-ink)}.release-strip{border-color:var(--neo-line);border-radius:16px;background:var(--neo-line)}.release-strip div{min-height:94px;background:var(--neo-surface)}.release-strip dt{color:var(--neo-muted)}.release-strip dd{font-weight:600}.feature-grid{gap:14px}.feature-card{border-color:var(--neo-line);border-radius:16px;background:var(--neo-surface);box-shadow:var(--neo-shadow-sm)}.feature-card:hover{border-color:rgba(18,107,142,.45);box-shadow:var(--neo-shadow-md)}.feature-card span{color:var(--neo-parent);font-weight:650}.feature-card h2{font-weight:600;letter-spacing:-.025em}.feature-card p{color:var(--neo-muted)}.truth-panel{border-radius:16px;background:var(--neo-inverse)}.article-header h1{font-size:clamp(2.9rem,5vw,4.6rem);line-height:.98}.article-header,.docs-article>section,.docs-footer{border-color:var(--neo-line)}.docs-article h2{font-weight:600}.docs-article p,.docs-article li,.docs-article dd{color:var(--neo-muted)}.docs-article code:not(.code-block code),.docs-footer code{background:var(--neo-surface-soft);color:#263b43}.docs-article table,.diagram-frame,.card-grid article,.source-list li code,.page-pagination a{border-color:var(--neo-line);border-radius:14px;background:var(--neo-surface)}.docs-article th{background:var(--neo-surface-soft)}.code-block{border-radius:16px;background:var(--neo-inverse)}.page-pagination a{font-weight:600}.search-dialog{border:1px solid var(--neo-line);border-radius:20px;background:var(--neo-surface)}.search-dialog input{border-color:var(--neo-line);border-radius:999px;background:var(--neo-surface)}.search-results a:hover{background:var(--neo-surface-soft)}@media(max-width:1100px){.docs-shell,.docs-shell:has(.docs-toc),.docs-shell:not(:has(.docs-toc)){grid-template-columns:232px minmax(0,1fr)}.docs-main{padding:54px 38px 0}}@media(max-width:760px){.docs-header{height:66px;padding:0 14px}.docs-shell,.docs-shell:has(.docs-toc),.docs-shell:not(:has(.docs-toc)){display:block;width:100%;min-height:calc(100vh - 66px);margin:0}.docs-nav{inset:66px 0 0;height:auto;padding:28px 24px 64px;border:0;background:var(--neo-surface-soft)}.docs-main{padding:42px 20px 0}.docs-hero h1{font-size:clamp(3rem,14vw,3.8rem)}.primary-action,.hero-actions button{width:100%}.article-header h1{font-size:clamp(2.65rem,13vw,3.45rem)}}`;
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
