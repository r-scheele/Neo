import { apiUrl, docsUrl, neoHomeHref, publicSiteUrl, type RuntimeEnv } from "./env";
import { serializeOpenApiDocument } from "../entry/openapi";
import { CAPABILITY_REGISTRY, CAPABILITY_REGISTRY_VERSION } from "./capabilities";
import { PUBLIC_PAGE_HEAD, PUBLIC_PAGE_STYLES } from "./public-page";

export const DOCUMENTATION_RELEASE = "2026-12-24";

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
const diagram = (value: string) => `<div class="diagram-frame" tabindex="0" role="group" aria-label="Diagram"><pre class="mermaid">${escapeHtml(value)}</pre><p class="diagram-fallback">If the diagram does not render, its Mermaid source remains readable above.</p></div>`;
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
        body: `<p>${status("Being tested", "warn")} Finding products, checkout, payment confirmation, order tracking, reviews, returns, and asking for help are built. Nobody has confirmed yet that they work from start to finish.</p><p>${status("Invite only", "warn")} Neo is still a private beta. Some payment, refund, delivery, and payout journeys are limited to approved tests.</p><p>${status("Not ready for everyone", "warn")} Live refunds, live seller payouts, and live courier booking still need more production checks before Neo can promise them to everyone.</p><p>See <a href="capability-status">What works today</a> for the full list.</p>`,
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
        body: `<p>A repository is the folder that holds the whole project. Start with these five directories:</p><table><thead><tr><th>Place</th><th>What belongs there</th></tr></thead><tbody><tr><td><code>mobile/</code></td><td>The existing Neo Homes Expo app. Commerce mobile is a README-only placeholder.</td></tr><tr><td><code>whatsapp/</code></td><td>Homes and Commerce channel conversations, replies and Flow bindings.</td></tr><tr><td><code>platform/neo-api/</code></td><td>The one API and worker, canonical business rules, database, migrations and providers.</td></tr><tr><td><code>docs/</code></td><td>Architecture, product decisions and operations guidance.</td></tr><tr><td><code>landing/</code></td><td>The Neo homepage, the not-found page and their images, served by the backend.</td></tr></tbody></table>`,
      },
      {
        id: "runtime-modules",
        title: "Start with the question you have",
        body: `<table><thead><tr><th>If you want to understand…</th><th>Start here</th></tr></thead><tbody><tr><td>A WhatsApp conversation</td><td><code>whatsapp/neo-commerce/src/commerce-conversation.ts</code></td></tr><tr><td>A page on the website</td><td><code>platform/neo-api/src/entry/web.ts</code></td></tr><tr><td>Products and stock</td><td><code>platform/neo-api/src/commerce/catalog.ts</code></td></tr><tr><td>Carts and orders</td><td><code>platform/neo-api/src/commerce/orders.ts</code></td></tr><tr><td>Payments</td><td><code>platform/neo-api/src/shared/payments.ts</code></td></tr><tr><td>Delivery and tracking</td><td><code>platform/neo-api/src/shared/shipments.ts</code></td></tr><tr><td>How the app starts</td><td><code>platform/neo-api/src/entry/dev-server.ts</code></td></tr></tbody></table><p>You do not need to understand every file before making a small change. Begin with the user action, follow the files it calls, and read the matching test.</p>`,
      },
      {
        id: "dependency-direction",
        title: "How one action moves through the code",
        body: `${diagram(["flowchart TB", "  Person[Buyer or seller] --> Entry[WhatsApp or a web page]", "  Entry --> Rules[Neo checks the request]", "  Rules --> Records[(Neo saves or reads current records)]", "  Records --> Reply[Neo shows the result]"].join("\n"))}<p>For example, a buyer taps <strong>Pay Now</strong>. The WhatsApp code receives the tap. The order code checks that the order details are still current. The database saves the result. Neo then tells the buyer what happened.</p><p>Code that talks to an outside company, such as Meta or a payment company, is kept behind a separate connection so it can be checked or switched off safely.</p>`,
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
        body: `${diagram(["flowchart TB", "  Person[Buyer or seller] --> Entry[WhatsApp or secure web page]", "  Entry --> Neo[Neo]", "  Neo --> Records[(Saved Neo records)]", "  Neo --> Companies[Payment, delivery, and other services]", "  Companies --> Neo", "  Neo --> Person"].join("\n"))}<p>Neo is one app with more than one entrance. Most people use WhatsApp. Some private or detailed jobs open on a secure web page.</p><p>Both entrances use the same saved records. A price, payment, or order should not change just because someone moved from WhatsApp to the web.</p><p>Neo also talks to outside companies for WhatsApp messages, payments, delivery, identity checks, and file storage. It checks their replies before changing an order or telling a person that something happened.</p>`,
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
        body: `<p><code>PROCESS_ROLE=all</code> serves HTTP and polls the durable worker. <code>web</code> serves HTTP without worker polling. <code>worker</code> runs the worker without accepting the normal application surface. The current deployment may use one <code>all</code> instance; PostgreSQL claims and advisory locks provide the foundation for later separation.</p>${diagram(["flowchart TB", "  Proxy[HTTPS proxy] --> Web[web or all process]", "  Web --> DB[(PostgreSQL)]", "  Worker[worker or all process] --> DB", "  DB --> Worker", "  Worker --> Providers[Meta, PSP, courier]", "  Web --> Pages[Public and protected pages]"].join("\n"))}`,
      },
      {
        id: "hosts",
        title: "Host routing",
        body: `<table><thead><tr><th>Origin</th><th>Purpose</th></tr></thead><tbody><tr><td><code>withneo.app</code></td><td>Neo parent, shared navigation, and legal pages.</td></tr><tr><td><code>shop.withneo.app</code></td><td>Shop, product and checkout pages, and the legal pages. Its root redirects to <code>withneo.app</code>.</td></tr><tr><td><code>homes.withneo.app</code></td><td>Home photos and videos. There is no public Homes page, so its root redirects to <code>withneo.app</code>.</td></tr><tr><td><code>app.withneo.app</code></td><td>Protected buyer, seller, creator, and operations pages.</td></tr><tr><td><code>api.withneo.app</code></td><td>Provider callbacks, liveness, readiness, and safe health summaries.</td></tr><tr><td><code>docs.withneo.app</code></td><td>This public engineering and operations guide.</td></tr></tbody></table><p>All origins can route to one container. In production, specialized origins are derived from the public origin when a deployment console leaves them equal. Explicit distinct origins win. The older <code>shopwithneo.com</code> and <code>www.shopwithneo.com</code> addresses permanently redirect to <code>shop.withneo.app</code> and keep the rest of the link. Local development remains one-origin and exposes documentation under <code>/docs</code>.</p>`,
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
        body: `${diagram(["flowchart TB", "  Message[Buyer message] --> Planner[Structured proposal]", "  Planner --> Normalize[Validate and normalize]", "  Normalize --> Compile[Backend tool compiler]", "  Compile --> Reads[Authorized read tools]", "  Reads --> Facts[Grounded facts]", "  Compile --> Gate[Pending action gate]", "  Gate --> Action[One authorized action]", "  Facts --> Reply[Purpose-specific reply]", "  Action --> Reply", "  Compile --> Blocker[Explicit blocker]", "  Blocker --> Reply"].join("\n"))}<p><code>CONVERSATION_TOOL_REGISTRY</code> declares read/action kind, dependencies, authorization, and idempotency. Backend-owned requirements supplement planner output for order status, privacy intake, and digest-bound order/remedy confirmation.</p>`,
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
        body: `${diagram(["flowchart TB", "  Products[(Published products and variants)] --> Project[Deterministic projection]", "  Project --> Fingerprint[Catalogue fingerprint]", "  Fingerprint --> Lock[Per-catalogue advisory lock]", "  Lock --> Pending[(Pending mappings)]", "  Pending --> Meta[Meta Commerce API]", "  Meta --> Final[(Synced or failed mappings)]", "  Cart[Native product/cart payload] --> Resolve[Retailer ID resolution]", "  Resolve --> Final"].join("\n"))}<p>Stable SKU retailer IDs map Meta catalogue items back to Neo variants. Synchronization is serialized per catalogue, writes pending/final batches atomically around provider delivery, and treats an unchanged fingerprint as a no-op. HTTPS image requirements and catalogue scope are enforced.</p>`,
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
        body: `${diagram(["flowchart TB", "  Order[Awaiting payment] --> Hosted[Hosted checkout]", "  Hosted --> Callback[Signed payment callback]", "  Callback --> Paid[Paid order and capture journal]", "  Paid --> Quote[Current courier quote]", "  Quote --> Book[Outbox booking command]", "  Book --> Track[Signed tracking callbacks]", "  Track --> Delivered[Delivered order]", "  Delivered --> Complete[Completion and settlement release]"].join("\n"))}<p>Every arrow is conditional. Disabled providers, missing certification, expired quotes, invalid callbacks, disputes, risk holds, or reconciliation divergence stop forward progress.</p>`,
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
        body: `${diagram(["flowchart TB", "  Request[Buyer refund request] --> Gate[Eligibility and kill switch]", "  Gate --> Command[Stable provider command]", "  Command --> Evidence[Callback, poll, or reviewed evidence]", "  Evidence --> Reverse[Original-owner compensation journal]", "  Reverse --> Hold[Reserve and payout freeze]", "  Hold --> Negative[Visible negative balance if already paid]", "  Future[Future capture] --> Offset[Atomic recovery offset]", "  Negative --> Offset"].join("\n"))}<p>Full and partial adjustments reverse the original allocation, not a guessed split. Already-paid losses remain visible and are recovered from future settlement without editing history. Duplicate and conflicting events are retained as evidence and converge on one legal state.</p>`,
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
        body: `${diagram(["flowchart LR", "  Internet --> Proxy[Coolify HTTPS proxy]", "  Proxy --> Parent[withneo.app]", "  Proxy --> Commerce[shop.withneo.app]", "  Proxy --> Homes[homes.withneo.app]", "  Proxy --> App[app.withneo.app]", "  Proxy --> API[api.withneo.app]", "  Proxy --> Docs[docs.withneo.app]", "  Parent --> Container[Neo Node 24 container]", "  Commerce --> Container", "  Homes --> Container", "  App --> Container", "  API --> Container", "  Docs --> Container", "  Container --> PG[(Managed PostgreSQL)]", "  Container --> Object[Private object storage]", "  Container --> Providers[Certified provider adapters]"].join("\n"))}<p>The root Docker image runs as a non-root user, exposes port 3000, and uses <code>/ready</code> for health. All product hostnames may route to the same container. The Homes experience stays unavailable until its distinct route qualifies.</p>`,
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
        body: `<p>The machine-readable contract covers the configured API host: discovery, liveness, database-backed readiness, public-safe provider and queue health, Meta verification, encrypted Flow data exchange, and signed WhatsApp, payment, logistics, and payout callbacks.</p><p>Neo does not expose buyer, seller, creator, or operator data as a public CRUD API. Those journeys run through WhatsApp or protected server-rendered pages. Callback presence also does not mean that a provider capability is enabled or certified.</p><p><a href="openapi.json">Open the OpenAPI JSON</a></p>`,
      },
      {
        id: "swagger",
        title: "Interactive schema explorer",
        body: `<p>Expand an operation to inspect its parameters, authentication boundary, request schema, response schema, and failure modes. Request execution and credential entry are disabled in this public explorer.</p><div class="swagger-shell" tabindex="0" role="group" aria-label="Neo API operations"><div id="swagger-ui"><p class="swagger-loading">Loading the API reference…</p></div></div><noscript><p>JavaScript is required for the interactive explorer. The <a href="openapi.json">OpenAPI JSON</a> remains available without it.</p></noscript>`,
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
  const next = pageIndex >= 0 ? DOCUMENTATION_PAGES[pageIndex + 1] : undefined;
  const title = page ? `${page.title} | Neo guide` : "Neo guide";
  const description = page?.description ?? "Learn what Neo does and how it works, one step at a time.";
  const canonical = documentationPath(env, page?.slug);
  const hasDiagram = page?.sections.some((section) => section.body.includes('class="mermaid"')) ?? false;
  const pagination = previous || next ? `<nav class="page-pagination" aria-label="Page navigation">${previous ? `<a href="${escapeAttr(documentationPath(env, previous.slug))}"><span>Previous</span>${escapeHtml(previous.title)}</a>` : ""}${next ? `<a class="next" href="${escapeAttr(documentationPath(env, next.slug))}"><span>Next</span>${escapeHtml(next.title)}</a>` : ""}</nav>` : "";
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
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeAttr(description)}">
  <meta property="og:title" content="${escapeAttr(title)}">
  <meta property="og:description" content="${escapeAttr(description)}">
  <meta property="og:image" content="/assets/brand/neo/neo-logo.png">
  <link rel="canonical" href="${escapeAttr(canonical)}">
  ${PUBLIC_PAGE_HEAD}
  ${swaggerHead}
  <style>${PUBLIC_PAGE_STYLES}${DOCUMENTATION_STYLES}
  </style>
</head>
<body class="neo-docs">
  <a class="skip" href="#docs-content">Skip to content</a>
  <header class="site-header"><div class="wrap">
    <a class="brand" href="${escapeAttr(documentationPath(env))}" aria-label="Neo Docs home"><img src="/assets/brand/neo/neo-mark-128.png" alt="" width="30" height="30"><span>Neo <small>Docs</small></span></a>
    <div class="header-actions"><button class="text-button" type="button" data-open-search aria-keyshortcuts="/"><span>Search</span><kbd aria-hidden="true">/</kbd></button>${page ? '<button class="text-button nav-button" type="button" data-toggle-nav aria-expanded="false" aria-controls="docs-navigation"><span>Menu</span></button>' : ""}<a href="${escapeAttr(neoHomeHref(env))}">Neo home</a></div>
  </div></header>
  ${page ? `<div class="docs-shell wrap">
    <nav class="docs-nav" id="docs-navigation" aria-label="Documentation">${navigation}</nav>
    <main class="docs-main" id="docs-content" tabindex="-1">${renderArticle(page)}${pagination}</main>
    ${toc}
  </div>` : `<main class="docs-home wrap" id="docs-content" tabindex="-1">${renderDocumentationHome(env, navigation)}</main>`}
  <footer class="site-footer"><div class="wrap"><p>Documentation release ${DOCUMENTATION_RELEASE}</p><nav aria-label="More"><a href="${escapeAttr(neoHomeHref(env))}">Neo home</a><a href="${escapeAttr(readinessHref(env))}">Service readiness</a></nav></div></footer>
  <dialog class="search-dialog" id="docs-search" aria-labelledby="docs-search-label"><form method="dialog"><div class="search-head"><label id="docs-search-label" for="docs-search-input">Search the docs</label><button class="text-button" value="close"><span>Close</span></button></div><input id="docs-search-input" type="search" autocomplete="off" placeholder="Payments, delivery, setup"><div id="docs-search-results" class="search-results" aria-live="polite"></div></form></dialog>
  <script>window.__NEO_DOCS_INDEX__=${searchIndex};${documentationScript()}</script>
  ${hasDiagram ? `<script type="module">import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs"; mermaid.initialize({startOnLoad:true,securityLevel:"strict",flowchart:{useMaxWidth:false},sequence:{useMaxWidth:false},state:{useMaxWidth:false},theme:"base",themeVariables:{primaryColor:"#ffffff",primaryTextColor:"#13201d",primaryBorderColor:"#6f7e7b",lineColor:"#4b5a57",secondaryColor:"#ffffff",tertiaryColor:"#ffffff",fontFamily:"'Source Sans 3', ui-sans-serif, system-ui"}});</script>` : ""}
  ${swaggerScripts}
</body>
</html>`;
}

function renderDocumentationHome(env: RuntimeEnv, index: string): string {
  return `<h1>Learn how Neo works</h1><p class="lede">One step at a time: what it does, how it is built, and how it is run. Built does not always mean ready for public use, so check <a href="${escapeAttr(documentationPath(env, "capability-status"))}">What works today</a>.</p><nav class="docs-index" aria-label="All pages">${index}</nav>`;
}

function renderArticle(page: DocumentationPage): string {
  return `<article class="docs-article"><header class="article-header"><h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.description)}</p></header>${page.sections.map((section) => `<section id="${escapeAttr(section.id)}"><h2><a href="#${escapeAttr(section.id)}">${escapeHtml(section.title)}</a></h2>${scrollableTables(section.body)}</section>`).join("")}</article>`;
}

/** Wide tables scroll inside their own box on a phone, so the page itself never moves sideways. */
function scrollableTables(body: string): string {
  return body.replace(/<table[\s\S]*?<\/table>/g, (table) => `<div class="table-scroll" tabindex="0" role="group" aria-label="Table">${table}</div>`);
}

function renderDocumentationNotFoundPage(env: RuntimeEnv, slug: string): string {
  const suggestion = DOCUMENTATION_PAGES.find((page) => page.slug.includes(slug.split("-")[0] ?? ""));
  const page: DocumentationPage = {
    slug: "not-found",
    title: "Documentation page not found",
    description: "The requested documentation path does not exist.",
    group: "404",
    sections: [{ id: "next-step", title: "Choose a current page", body: `<p>The path <code>/${escapeHtml(slug)}</code> is not part of this documentation release.</p><p><a href="${escapeAttr(documentationPath(env, suggestion?.slug))}">${suggestion ? `Open ${escapeHtml(suggestion.title)}` : "Return to documentation home"}</a></p>` }],
  };
  return renderDocumentationPage(env, page);
}

function groupPages(): Map<string, DocumentationPage[]> {
  const groups = new Map<string, DocumentationPage[]>();
  for (const page of DOCUMENTATION_PAGES) groups.set(page.group, [...(groups.get(page.group) ?? []), page]);
  return groups;
}

function documentationScript(): string {
  return `(()=>{const body=document.body,nav=document.querySelector('[data-toggle-nav]'),panel=document.getElementById('docs-navigation'),dialog=document.getElementById('docs-search'),input=document.getElementById('docs-search-input'),results=document.getElementById('docs-search-results'),index=window.__NEO_DOCS_INDEX__||[];const setNav=open=>{body.classList.toggle('nav-open',open);nav.setAttribute('aria-expanded',String(open));document.querySelectorAll('.docs-main,.site-footer').forEach(part=>{part.inert=open;});};nav?.addEventListener('click',()=>setNav(!body.classList.contains('nav-open')));if(nav)matchMedia('(max-width: 56em)').addEventListener('change',()=>setNav(false));document.addEventListener('keydown',event=>{if(event.key==='Escape'&&body.classList.contains('nav-open')){setNav(false);nav.focus();}});const current=panel?.querySelector('[aria-current]');if(current)panel.scrollTop=current.offsetTop-panel.clientHeight/2;document.querySelectorAll('[data-open-search]').forEach(button=>button.addEventListener('click',()=>{dialog.showModal();input.focus();render('');}));document.addEventListener('keydown',event=>{if(event.key==='/'&&!/input|textarea/i.test(document.activeElement?.tagName||'')){event.preventDefault();dialog.showModal();input.focus();render('');}});function render(query){const words=query.toLowerCase().trim().split(/\\s+/).filter(Boolean);const matches=index.filter(item=>words.every(word=>(item.title+' '+item.description+' '+item.group+' '+item.terms).toLowerCase().includes(word))).slice(0,12);results.innerHTML=matches.length?matches.map(item=>'<a href="'+item.url+'"><strong>'+item.title+'</strong><p>'+item.description+'</p></a>').join(''):'<p class="empty-search">No matching pages.</p>';}input?.addEventListener('input',()=>render(input.value));document.querySelectorAll('a[href^="#"]').forEach(link=>link.addEventListener('click',()=>history.replaceState(null,'',link.getAttribute('href'))));})();`;
}

const DOCUMENTATION_STYLES = `
    @font-face { font-family: "Geist Mono"; src: url("/assets/fonts/geist/GeistMono-Variable.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }
    :root { --mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace; }
    code { font: 0.86em/1.5 var(--mono); overflow-wrap: anywhere; }
    button, input { font: inherit; color: inherit; }
    .header-actions { display: flex; align-items: center; gap: var(--s4); }
    .header-actions a { display: inline-flex; align-items: center; min-height: var(--target); }
    .text-button { min-height: var(--target); padding: 0 var(--s2); border: 0; border-radius: var(--r1); background: none; cursor: pointer; }
    .text-button span { text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 0.18em; }
    .text-button kbd { margin-left: var(--s2); color: var(--text-muted); font: 0.8em var(--mono); }
    .nav-button { display: none; }

    /* The front page is the list of pages itself. */
    .docs-home { padding-block: var(--s7) var(--s8); }
    .docs-home h1 { font-size: clamp(2.5rem, 1.9rem + 2.6vw, 4rem); line-height: 1.08; }
    .docs-home .lede { max-width: 48ch; margin-top: var(--s5); font-size: 1.25rem; line-height: 1.45; }
    .docs-index { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 18rem), 1fr)); gap: var(--s7) var(--s6); margin-top: var(--s8); }
    .docs-index h2 { margin-bottom: var(--s2); font-size: 1.25rem; }
    .docs-index a { display: block; padding-block: 0.6rem; line-height: 1.35; text-decoration: none; }

    .docs-shell { display: grid; grid-template-columns: 16rem minmax(0, 1fr) 13rem; column-gap: var(--s8); align-items: start; }
    .docs-nav, .docs-toc { position: sticky; top: var(--header); max-height: calc(100vh - var(--header)); overflow: auto; scrollbar-width: thin; scrollbar-color: var(--line) transparent; padding-block: var(--s6) var(--s7); font-size: 1rem; line-height: 1.35; }
    .docs-nav .nav-group + .nav-group { margin-top: var(--s5); }
    .docs-nav h2 { margin-bottom: var(--s2); font-size: 1rem; }
    .docs-nav a, .docs-toc a { display: block; padding-block: 0.3rem; color: var(--text-muted); text-decoration: none; }
    .docs-nav a[aria-current="page"] { color: var(--text); font-weight: 600; text-decoration: underline; text-decoration-thickness: 2px; }
    .docs-toc strong { display: block; margin-bottom: var(--s2); font-weight: 600; }

    .docs-main { padding-block: var(--s6) 0; min-width: 0; }
    .docs-main:focus { outline: none; box-shadow: none; }
    .docs-article h1 { font-size: clamp(2.25rem, 1.8rem + 1.6vw, 3rem); }
    .article-header p { max-width: 48ch; margin-top: var(--s4); font-size: 1.25rem; line-height: 1.45; }
    .docs-article > section { margin-top: var(--s7); scroll-margin-top: calc(var(--header) + var(--s4)); }
    .docs-article h2 { font-size: 1.5rem; }
    .docs-article h2 a { text-decoration: none; }
    .docs-article h3 { font-size: 1.125rem; }
    .docs-article section > * + * { margin-top: var(--s4); }
    .docs-article section > :is(p, ul, ol, dl) { max-width: var(--measure); margin-bottom: 0; }
    .docs-article :is(ul, ol) { padding-left: 1.4em; }
    .docs-article li + li { margin-top: var(--s2); }
    .docs-article li::marker { color: var(--text-muted); }
    .docs-article :not(pre) > code { padding: 0.1em 0.3em; border-radius: var(--r1); background: var(--surface); }

    .table-scroll, .swagger-shell { overflow-x: auto; }
    .docs-article table { width: 100%; border-collapse: collapse; font-size: 1rem; line-height: 1.45; font-variant-numeric: tabular-nums; }
    .docs-article :is(th, td) { padding: var(--s3) var(--s5) var(--s3) 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
    .docs-article :is(th, td):last-child { padding-right: 0; }
    .docs-article th { font-weight: 600; }
    .docs-article .wide-table { min-width: 40rem; }
    .code-block { overflow: auto; padding: var(--s4); border-radius: var(--r2); background: var(--surface); }
    .code-block code { overflow-wrap: normal; }
    .diagram-frame { overflow-x: auto; padding: var(--s4); border-radius: var(--r2); background: var(--surface); }
    .mermaid { margin: 0; font: 0.9rem/1.5 var(--mono); }
    .mermaid svg { display: block; max-width: none; margin-inline: auto; }
    .diagram-fallback { margin-top: var(--s2); color: var(--text-muted); font-size: 1rem; }
    .mermaid[data-processed="true"] + .diagram-fallback { display: none; }
    .card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr)); gap: var(--s5) var(--s6); }
    .docs-article .source-list { padding: 0; list-style: none; font-size: 1rem; }
    .docs-article .source-list code { padding: 0; background: none; color: var(--text-muted); }
    .status { font-weight: 600; white-space: nowrap; }
    .status::before { content: ""; display: inline-block; width: 0.6em; height: 0.6em; margin-right: 0.4em; border: 1.5px solid currentColor; border-radius: 50%; }
    .status-good::before { background: #17633f; border-color: #17633f; }
    .status-warn::before { background: linear-gradient(90deg, #8a5300 50%, transparent 50%); border-color: #8a5300; }
    .status-muted::before { border-color: var(--field); }
    .glossary { display: grid; grid-template-columns: 11rem minmax(0, 1fr); gap: var(--s3) var(--s5); }
    .glossary dt { font-weight: 600; }
    .glossary dd { margin: 0; }

    .page-pagination { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--s4) var(--s6); margin-top: var(--s8); }
    .page-pagination a { display: inline-flex; flex-direction: column; justify-content: center; min-height: var(--target); }
    .page-pagination a span { color: var(--text-muted); font-size: 1rem; }
    .page-pagination .next { margin-left: auto; text-align: right; }

    .search-dialog { width: min(40rem, 100% - 2 * var(--gutter)); max-height: 80vh; margin-top: 12vh; padding: var(--s5); border: 0; border-radius: var(--r2); background: var(--bg); color: var(--text); box-shadow: 0 1.5rem 4rem rgb(19 32 29 / 0.25); }
    .search-dialog::backdrop { background: rgb(19 32 29 / 0.45); }
    .search-head { display: flex; align-items: center; justify-content: space-between; }
    .search-head label { font-size: 1.25rem; font-weight: 700; }
    .search-dialog input { width: 100%; min-height: 3.25rem; margin-top: var(--s3); padding: 0 var(--s4); border: 1px solid var(--field); border-radius: var(--r2); background: var(--bg); }
    .search-dialog input::placeholder { color: var(--text-muted); opacity: 1; }
    .search-results { max-height: 50vh; margin-top: var(--s4); overflow: auto; }
    .search-results a { display: block; padding: var(--s3) var(--s2); text-decoration: none; line-height: 1.4; }
    .search-results strong { display: block; font-weight: 600; text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 0.18em; }
    .search-results p { color: var(--text-muted); font-size: 1rem; }

    .swagger-ui, .swagger-ui :is(.opblock-tag, .info .title, .opblock-summary-description, .btn, table thead tr th, .parameter__name, .response-col_status, label, h4, h5, .tab li, .model-title) { font-family: var(--body); color: var(--text); }
    .swagger-ui :is(a, .link, .info a, .opblock-tag small, .model-toggle, .model-box-control, .models-control, .expand-operation, .opblock-summary-path, .opblock-summary-operation-id, .prop-type, .prop-format, .json-schema-2020-12-accordion, .json-schema-2020-12-expand-deep-button, .json-schema-2020-12__title, .json-schema-2020-12__attribute, .json-schema-2020-12-keyword__name, .json-schema-2020-12-keyword__value) { color: var(--text); }
    .swagger-ui .info .title small { background: var(--text) !important; }
    .swagger-ui .wrapper { padding: 0; }
    .swagger-ui .info { margin: var(--s4) 0; }
    .swagger-ui :is(.scheme-container, .auth-wrapper, .authorization__btn, .try-out) { display: none !important; }
    .swagger-ui .opblock { border-color: var(--line) !important; background: none !important; box-shadow: none; }
    .swagger-ui .opblock .opblock-summary { border-color: var(--line) !important; }
    .swagger-ui .opblock .opblock-summary-method { min-width: 4.5rem; background: var(--text) !important; text-shadow: none; font-family: var(--body); }

    @media (hover: hover) {
      .text-button:hover span { text-decoration-thickness: 3px; }
      .docs-nav a:hover, .docs-toc a:hover, .docs-index a:hover { color: var(--text); text-decoration: underline; }
      .search-results a:hover { background: var(--surface); }
    }
    @media (max-width: 85em) { .docs-shell { grid-template-columns: 15rem minmax(0, 1fr) 12rem; column-gap: var(--s7); } }
    @media (max-width: 72em) { .docs-shell { grid-template-columns: 15rem minmax(0, 1fr); } .docs-toc { display: none; } }
    @media (max-width: 56em) {
      .docs-shell { display: block; }
      .text-button kbd, .header-actions a { display: none; }
      .header-actions { gap: var(--s2); margin-right: calc(-1 * var(--s2)); }
      .nav-button { display: inline-block; }
      .docs-nav { display: none; }
      .nav-open { overflow: hidden; }
      .nav-open .docs-nav { display: block; position: fixed; inset: var(--header) 0 0; z-index: 20; max-height: none; padding: var(--s4) var(--gutter) var(--s8); background: var(--bg); font-size: 1.125rem; }
      .docs-nav a { padding-block: 0.6rem; }
      .glossary { grid-template-columns: minmax(0, 1fr); gap: 0; }
      .glossary dd { margin-bottom: var(--s4); }
    }
    @media (scripting: none) { .header-actions .text-button { display: none; } }`;

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value);
}
