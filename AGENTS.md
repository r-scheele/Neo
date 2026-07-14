# Neo Agent Handoff

This file tracks implementation decisions for future Codex runs. Keep it updated whenever a new phase changes architecture, stack, provider boundaries, schema strategy, testing gates, or product scope.

## How To Continue

- Start from `docs/NEO_CODEX_PHASE_PROMPTS.md`.
- Read the docs in this order:
  1. `docs/NEO_CODEX_PHASE_PROMPTS.md`
  2. `docs/NEO_SPEC.md`
  3. `docs/NEO_PHASED_IMPLEMENTATION_PLAN.md`
  4. `docs/deep-research-report.md`
  5. `docs/ARCHITECTURE.md`
  6. `AGENTS.md`
- Pick the earliest incomplete phase or micro-phase from real repo state, not from a checklist alone.
- Implement only that slice, then stop and name the next slice.
- Do not build a native mobile app in this repo during MVP phases.
- Build toward production-ready provider adapters as each slice touches a provider boundary. Use local/test provider doubles only for automated tests, local development, or a clearly documented live-provider gap; production must reject those fallbacks.
- For UI-bearing phases, first generate or update image references under `assets/ui-references/`, then generate/update Toolcraft code in `neo-ui-reference/`, then port only the relevant UI pattern into the normal Neo app implementation.
- Treat `neo-ui-reference/` as a design/code reference workspace, not as production Neo runtime code.
- Update `docs/ARCHITECTURE.md` and this file when a decision changes.

## Current Status

- Phase 0 is complete.
- Phase 1 is complete.
- Phase 2.1 is complete.
- Phase 2.2 is complete.
- Phase 2.3 is complete.
- Phase 2.4 is complete.
- Phase 2.5 is complete.
- Phase 2.6 is complete.
- Phase 2 is complete.
- Phase 3.1 is complete.
- Phase 3.2 is complete.
- Phase 3.3 is complete.
- Phase 3.4 is complete.
- Phase 3 is complete.
- Phase 4.1 is complete.
- Phase 4.2 is complete.
- Phase 4.3 is complete.
- Phase 4.4 is complete.
- Phase 4.5 is complete.
- Phase 4 is complete.
- Phase 5.1 is complete.
- Phase 5.2 is complete.
- Phase 5.3 is complete.
- Phase 5.4 is complete.
- Phase 5.5 is complete.
- Phase 5 is complete.
- Phase 6.1 is complete.
- Phase 6.2 is complete.
- Phase 6.3 is complete.
- Phase 6.4 is complete.
- Phase 6 is complete.
- Phase 7.1 is complete.
- Phase 7.2 security pass is in progress; production dashboard cookies, shared POST body limits, auth/webhook rate limiting, ops-only admin route gates, seller/admin CSRF protection, payment webhook WhatsApp notification retry hardening, seller-side permission review, buyer order-tracking privacy/auth, payment-proof review, and private receipt/dispute upload storage are complete.
- Public/app/API/docs domain separation is implemented without splitting the service. `PUBLIC_SITE_URL`, `APP_URL`, `API_URL`, and `DOCS_URL` are normalized with backward-compatible fallbacks; `shopwithneo.com` remains marketing/legal, `app.shopwithneo.com` is canonical for protected commerce links, `api.shopwithneo.com` is canonical for callbacks and service health, and `docs.shopwithneo.com` serves a public guide. Legacy deep routes remain available on the root origin while provider dashboards migrate.
- Product-claim validation on 12 July 2026 is documented in `docs/PRODUCT_VALIDATION_2026-07-12.md`. The repository passed 204/204 automated tests, typecheck, env validation, dependency audit, the live 18/18 OpenAI planner smoke matrix, and the live 341/341 messy-input evaluation, but the current landing-page promise set is not approved for unrestricted public testing. Comparison/delivery labels, seller-verification criteria, live catalogue-media drafting, group-deal payment/notifications, multi-product bundles, and payout transfer execution are partial or missing.
- Attribute-aware catalogue search is complete for the current deterministic search path. Product eligibility requires a normalized whole-word/stem match against product data; store/merchant delivery and location copy can rank eligible products but cannot introduce another category. Budget phrases and conversational filler are removed before scoring, and the regression matrix includes the reported `cloth ... less than 40k` query plus multi-category/budget variants and native Meta product-list coverage.
- WhatsApp discovery now uses native, compact UI instead of text dumps: broad shopping opens a category list; matched products are sent as native image previews with short captions followed by one tappable recommendation list. Raw catalogue image URLs are never printed in the chat body, and a failed image preview does not block the selection list.
- Meta product-enquiry context is preserved end to end. `context.referred_product` is mapped from the synced catalogue retailer ID to the exact in-stock Neo variant, stored as the active buyer selection, and reused for referential quantity, colour, size, delivery, and image follow-ups. If the user says “this”, supplies only an attribute/delivery detail, or asks for an order image without selecting an option, Neo asks them to choose the exact listed product instead of running the fragment as a new search. Native catalogue results send image previews before the product list, selected-product/order image requests return the catalogue image, and a real new catalogue match can start a fresh search even while an older order awaits payment.
- Recommendation selection no longer creates a production fallback order before quantity and delivery are known. Native Meta buyers add the exact SKU and quantity to the catalogue cart and complete the address Flow; fallback-list buyers open the protected web checkout with quantity and delivery fields before Neo reserves stock or initiates payment. Unverified progressive-activation names such as `WhatsApp Shop 7402` are rendered to buyers as `Seller on Neo`, repeated tracking claims within two minutes reuse the already-sent order-specific magic link, and `npm run catalog:repair-titles -- --apply` safely removes only trailing currency amounts that exactly duplicate a product's stored price.
- Signed Meta WhatsApp callbacks that contain delivery/status or other non-message WABA updates are acknowledged with HTTP 200 and recorded as ignored provider events; they do not enter conversation planning or create chat/message rows. Invalid signatures and malformed inbound message events remain rejected.
- Meta Commerce Catalog and WhatsApp Flow runtime support is implemented behind optional live configuration. `db/migrations/023_meta_commerce_flows.sql` stores SKU mappings, redacted Flow submissions, and pending identity-review references; `src/meta-commerce.ts` idempotently syncs published Neo variants by their existing SKU, waits for Meta's asynchronous batch result, and rejects validation or per-item failures before recording success. Native product lists activate only when every shown SKU is confirmed synced. Catalog carts are SKU-mapped, single-product guarded, and require the delivery-address Flow before order/payment creation. Seller verification stores only an HMAC reference for the NIN; merchants remain pending and never receive a badge until an independent review succeeds. On 13 July 2026 the production token was confirmed with `business_management`, `catalog_management`, and WhatsApp permissions; Meta catalog `Neo products` (`2152444332284173`) was linked to the WABA, cart and catalog visibility were enabled, and all 500 production SKUs synced successfully. `META_COMMERCE_CATALOG_ID` is active in production. The two live Flow drafts still have zero JSON validation errors but remain unpublished because business portfolio `976338521976067` has not passed business verification; keep the two Flow ID activation gates unset until Meta allows publication.
- Neo's deterministic WhatsApp responses are visual and tappable for bounded actions. Buyer/seller orientation, no-result recovery, product draft confirmation, payments, confirmations, tracking, reviews, seller orders, payout summaries, customer follow-up, verification, privacy, magic links, and admin notifications use native reply buttons, lists, image previews, or CTA URL buttons. Prompts that require unbounded input stay text-only; product name, price, and stock collection must never inherit an unrelated buyer/seller action menu. Plain conversational fallback copy is promoted to a role-aware action menu before delivery, and response-level tests audit both bounded widgets and typed-input prompts.
- Seller product drafting treats the recommended message as an example, not a grammar. Name, price, and stock may arrive in any readable order with labels or separators; common Nigerian formats such as `2k`, `#45,000`, `stock 10`, `10 packs`, and `price 45k` normalize into the confirmation draft. A failed draft names only the genuinely missing fields instead of repeating an unexplained generic prompt.
- Seller activation is progressive. The first seller action silently creates or reuses a merchant/store tied to the already-known WhatsApp phone number, delivery is the default fulfilment method, and Neo does not ask the seller to register or repeat their phone number. NIN/BVN must never be requested in ordinary chat; any legally required identity check belongs in a separate protected, consent-based provider flow.
- Publishing an unverified seller's product offers optional shop verification without blocking the listing. Choosing verification records a pending, audited request and promises a future secure verification link; it never asks for identity numbers in WhatsApp. An 11-digit NIN/BVN sent with an identity label is redacted before conversation planning, message persistence, and raw-payload persistence. Catalogue image captions, recommendation lists, payment instructions, and verified group-deal replies place `✓` immediately beside a verified shop name; unverified/pending shops never receive that marker.
- Buyer WhatsApp order tracking replies are complete.
- Conversational seller catalogue seeding is complete. `npm run seed:sellers` replays the real seller-registration and product-publish state machines through signed mock inbound webhooks while using the configured live conversation planner; it never writes merchants, stores, products, variants, inventory, sessions, or messages directly. The committed manifest contains 100 sellers and 500 listings backed by 100 generated square WebP product assets under `assets/seed/catalogue/`. The final local audit passed 100 sellers, 100 stores, 500 published products/images/variants/initial-stock entries, 100 sessions, and 1,500 inbound plus 1,500 outbound events. The run also fixed full-title preservation, false `N5` currency matches in names such as `Golden 5L`, and nondeterministic size matches against SKU fragments.
- Seller waitlist capture is complete on the existing server-rendered web stack.
- The production landing page is sourced from root `landing.html` at `GET /`. It deliberately renders only two optimized, edge-free WhatsApp proofs, each beside its matching conversion button: `Start buying` shows the exact native category-list response to `I want to buy`, while `Start selling` shows the exact reply-button response to `I want to sell a product`. Buyers have no onboarding; sellers begin by sending one product's photo, price, and quantity, which silently creates their phone-linked shop. Deeper catalogue, publish, group-deal, tracking, review, and order screenshots remain source assets but are not rendered because they dilute the first-action explanation. The hero is copy-only, the visual treatment is flat, public legal links remain live, and the primary conversions send visitors straight to WhatsApp. The durable seller acquisition form remains at `GET /waitlist` and submits to `POST /waitlist`.
- Shared Nigerian WhatsApp phone normalization is complete for buyer checkout, group deals, seller/admin claims, buyer order claims, disputes, and waitlist inputs.
- WhatsApp customer follow-up product slice is complete.
- Buyer reviews/trust metrics are complete on the existing buyer web stack: delivered/completed authenticated buyers can leave one review per order, public store/product pages show rating summaries and recent comments, and review creation is audited.
- Private receipt/dispute upload storage is complete with SQLite metadata, local private file storage for tests/local mock mode, MinIO-compatible object storage when `MOCK_UPLOAD_PROVIDER=false`, and authenticated buyer/admin readback routes.
- Postgres migration readiness is complete: `POSTGRES_DATABASE_URL` and `npm run db:migrate:postgres` apply existing SQL migrations through `pg`; runtime service queries still use SQLite.
- Production env readiness for local `.env` reuse is complete.
- Coolify/VPS deployment foundation is complete: the non-root Node 24 image built successfully as `neo-app:local`; configurable `HOST`/`PORT`, database-backed `/ready`, graceful SIGTERM/SIGINT shutdown, persistent SQLite volume guidance, and `docs/DEPLOY_COOLIFY.md` are in place.
- OpenAI `gpt-5.4-nano` remains the conversation-planner default. The last complete broad live baseline is 440/440; the corpus is now 443 cases after adding compound colour/delivery/trust, availability/delivery, and different-size cart changes. Those three new cases passed live on 14 July 2026. A same-day full 443-case rerun could not complete because the configured OpenAI project exhausted its current quota after returning 208 additional successes; no semantic failure was observed before quota exhaustion. Planner output is constrained to concise Nigerian English, fulfilment defaults to delivery unless the user explicitly requests pickup/collection, and safe model-written single-question clarifications are used when appropriate.
- Flexible conversation-state hardening is complete. The planner now returns multiple decision intents, extracted buyer/cart entities, allowlisted proposed state changes, required tools, missing information, confirmation requirements, and a response plan. `src/conversation-state.ts` validates and merges those proposals into resumable `commerceState` metadata without giving the model authority over prices, inventory, delivery promises, payments, orders, refunds, or permissions. `db/migrations/024_conversation_decisions.sql` persists per-turn decisions, before/after state, tool results, automatic failure signals, processing failures, and pending quality reviews. `npm run ai:review:conversations` can grade redacted failed turns through a separate OpenAI reviewer, but review suggestions stay pending for human approval and never rewrite production prompts automatically.
- WhatsApp conversation recovery is hardened: incomplete conversational workflows expire after 30 minutes, greetings/help/capability questions clear incomplete flow metadata and return one fixed concise buyer-or-seller orientation, and the latest explicit intent can switch away from an active buyer or seller flow. The capability response never appends a second model-written clarification, and response-level tests cover 50 direct/indirect phrasings plus 15 specific-commerce near misses. Active buyer context lets the planner distinguish generic suggestions/alternatives from concrete product replies; Neo preserves that dynamic clarification decision, while a real in-stock catalogue match overrides unnecessary clarification. Broad, misspelled, or short contextual follow-ups therefore open discovery instead of becoming literal catalogue queries. Deterministic commerce services still own required-field collection and durable actions, and durable ordered/paid buyer context plus completed setup metadata are preserved.
- Meta publication legal surfaces are implemented at `/privacy`, `/terms`, and `/data-deletion`. Sending `Delete my Neo data` through WhatsApp creates one audited, idempotent `privacy_requests` record and returns a confirmation reference. Ops admins review and close requests at `/admin/privacy` through the existing step-up session, role gate, CSRF protection, required notes, terminal-state guard, and audit trail.
- Meta WhatsApp display-name status was checked live on 12 July 2026: the phone quality is `GREEN`, but Graph API still returns verified name `Habeeb Abdulrahman`. WhatsApp Manager records a name-verification request at 06:57 Africa/Lagos as `In review` and disables editing until Meta decides it; do not claim `Neo` is the active display name before a later live check confirms it.
- Toolcraft UI reference wiring is complete for current buyer web, support/dispute, trust, buyer-reviews, group-deal, seller-dashboard-shell, catalogue-studio, orders-inbox, payout-ledger, customer-CRM, and operations-admin reference pages.
- Next hardening slice: shared/proxy rate limiting if Neo runs multiple app instances; otherwise continue the live-provider backlog.
- Paystack bank-destination verification and the first Kwik live-logistics adapter are implemented: sellers confirm a resolved masked payout account, while dispatch persists an expiring quote and books only after seller confirmation; signed Kwik tracking webhooks reuse the existing idempotent shipment state machine.
- Flutterwave hosted checkout and signed webhook confirmation are implemented alongside Paystack. `PAYMENT_PROVIDER=paystack|flutterwave` selects the live collection adapter when `MOCK_PAYMENT_PROVIDER=false`; Flutterwave validates provider reference, amount, currency, current HMAC signatures, legacy secret-hash headers, and duplicate event IDs before payment/order state changes.
- Sendbox quote, booking, and tracking callbacks are implemented alongside Kwik. `LOGISTICS_PROVIDER=kwik|sendbox` selects the live logistics adapter when `MOCK_LOGISTICS_PROVIDER=false`; Sendbox uses order value and catalogue weight, selects the least expensive enabled quote, books only after seller confirmation, rejects draft/price-mismatched bookings, and authenticates the documented callback URL with a derived secret token before the shared idempotent shipment state machine. A future regulated identity slice must be provider-hosted and consent-based; Neo chat must not collect BVN/NIN directly.
- Production deployment remains single-instance until the Postgres runtime adapter and shared rate limiter exist. Meta, OpenAI, Paystack, Flutterwave, MinIO, Paystack bank resolution, Kwik, and Sendbox have live adapters. Real provider calls still require deployed callback URLs and active credentials. `LOGISTICS_PROVIDER=manual` is the production-safe disabled boundary when no courier credentials are deployed: it rejects automated quote/booking calls and never falls back to the mock courier.
- Current backend also has protected `POST /webhooks/kwik`, `POST /webhooks/sendbox`, and seller payout-account `GET/POST /seller/payout-account` routes in addition to the previously recorded commerce, dashboard, admin, and buyer routes.
- Frontend is minimal server-rendered buyer web fallback pages until a larger web stack is justified.

## Commands

```sh
npm run dev
npm run env:check
npm run db:migrate
npm run db:migrate:postgres
npm test
npm run typecheck
npm run ai:smoke:openai
npm run ai:review:conversations
npm run seed:sellers -- --validate-only
npm audit --omit=dev
curl http://localhost:3000/health
```

There is no lint command yet.

## Decisions Made

| Area | Decision |
| --- | --- |
| App shape | One TypeScript application for now, not microservices. |
| Runtime | Node.js with TypeScript. |
| API style | Minimal Node HTTP server with health, webhook, and buyer web fallback routes. |
| Local database | SQLite using Node built-in `node:sqlite`. |
| Production database | Postgres is the production target; runtime service queries currently support SQLite only, while Postgres schema migration is available through `POSTGRES_DATABASE_URL` and `npm run db:migrate:postgres`. |
| Migrations | Plain SQL files in `db/migrations/`, applied to SQLite by `src/migrate.ts` and to Postgres by `src/migrate-postgres.ts`. |
| ORM | No Prisma/ORM yet. Add only when query complexity justifies it. |
| Tests | Use Node `node:test`; no heavier runner yet. |
| Env | Typed validation in `src/env.ts`; production requires `APP_URL` and `DATABASE_URL`; `PUBLIC_SITE_URL`, `API_URL`, and `DOCS_URL` fall back to `APP_URL`; local `.env` is loaded automatically with shell env taking precedence. |
| Secrets | Never hardcode secrets; real provider credentials must come from env or deployed provider secret stores. Supabase can list secret names but not read values back for `.env` copying. |
| Local/test provider fallbacks | Tests use local/test WhatsApp, payment, logistics, AI, identity, and upload provider doubles. Local `.env` may disable the WhatsApp fallback for live Meta API testing or disable the upload fallback for local MinIO testing. |
| Provider shape | External services enter through adapter interfaces; WhatsApp now has Meta Cloud API plus a local/test fallback implementation. |
| Domain constants | Shared statuses, roles, providers, currencies, and helpers live in `src/domain.ts`. |
| Money | Store money as integer minor units, default currency `NGN`. |
| Orders | Generate order references as `NEO-YYYYMMDD-SUFFIX`; web checkout orders store a delivery-address link for later seller fulfilment. |
| Group deals | Lightweight product group deals store threshold, discounted price, deadline, participant joins, success/expiry state, and convert successful groups into awaiting-payment orders through the existing order service. WhatsApp group-buy requests search active deals and return a direct deal CTA; joining and address capture remain on the protected web deal page. |
| Persistence boundary | Feature code should use service modules, not scattered SQL. |
| Audit | Important state transitions write audit logs. |
| Observability | Structured JSON logs and in-process provider health counters live in `src/observability.ts`; the dev server exposes `GET /health/providers` and records HTTP/webhook/provider outcomes. |
| Private uploads | Receipt proof and dispute evidence store metadata in `private_uploads`. `MOCK_UPLOAD_PROVIDER=true` writes local private files for tests/local fallback; `MOCK_UPLOAD_PROVIDER=false` uses MinIO-compatible object storage through `MINIO_*` env values. Readback stays behind authenticated order/admin routes. |
| Reviews | Delivered/completed order buyers can leave one published review per order through the protected order page or by sending a 1–5 star review after securely tracking that order in WhatsApp. Public store/product pages show verified review summary and recent comments; moderation/admin responses are deferred. |
| HTTP security | POST bodies are capped at 6 MB in the shared dev server before webhook, checkout, seller, admin, or upload parsing; individual uploads are capped at 5 MB. Production seller/admin/buyer-order session cookies include `Secure`; local HTTP cookies stay usable. Seller/admin claim and verify routes plus WhatsApp/Paystack webhook routes have in-process fixed-window rate limits. Merchant verification, payment reconciliation, and risk pages require `ops_admin` or `super_admin`; `support_admin` keeps dispute-centre access. Authenticated seller/admin POST actions require session-bound CSRF tokens. Buyer order tracking and dispute routes require an order-scoped WhatsApp magic-link session. |
| Inventory | Inventory changes are append-only through `inventory_ledger`. |
| Payments | Paystack and Flutterwave use hosted checkout plus signed server-side webhooks; `PAYMENT_PROVIDER` selects the live adapter. Neo does not collect or store raw card details. Provider reference, amount, currency, and duplicate webhook identity are checked before Flutterwave confirmation. WhatsApp notification retries send missing buyer/seller confirmations without duplicating confirmations already stored in `message_events`, and buyer payment proof uses private uploads plus audited ops review. |
| Payouts | Confirmed order payments create merchant payout rows; delivery makes merchant payouts eligible, completed attributed orders make creator payouts eligible, disputes/refund review hold payouts with reasons, and payout account changes require a later verification workflow. |
| Shipments | Test-provider tracking webhooks are idempotent by provider event ID; shipment booking links an order without regressing later seller fulfilment statuses. |
| WhatsApp | Local/test and Meta WhatsApp webhooks are signature-checked, idempotent by provider event/message ID, link inbound sessions to phone-number users, and support progressive seller activation, product creation, buyer discovery, native Meta product lists, catalog cart intake, delivery-address Flow completion, optional seller-verification Flow completion, WhatsApp order creation, payment instruction, buyer/seller payment confirmation state, buyer order tracking, guided seller order processing, seller payout lookup, and seller customer follow-up. The first seller action silently creates/reuses a phone-linked workspace; Neo does not ask the user to register, repeat the known phone number, or provide NIN/BVN in ordinary chat. Live AI mode uses an OpenAI structured-output conversation planner for natural-language intent selection; backend services still execute durable actions and collect only required fields. Buyer discovery combines the planner's contextual broad-versus-specific decision with actual in-stock catalogue matching, so generic typo/shorthand follow-ups open discovery and concrete catalogue matches search without needless clarification. Neo replies in concise Nigerian English, uses safe model-written single-question clarification copy, assumes delivery unless pickup/collection is explicit, expires incomplete flows after 30 minutes, treats greeting/help messages as a neutral restart, and lets the latest explicit buying/selling request replace an incompatible active flow. `scripts/conversation-eval-corpus.ts` and `npm run ai:eval:openai` provide the broad live regression gate. Native catalog/Flow UI is configuration-gated and falls back to the existing working image/list/buttons when external Meta resources are unavailable. |
| Shipment quotes | Quotes are returned by the provider and persisted only when shipment is booked. Add quote rows only when quote expiry/selection is needed. |
| Web UI | Server-render simple buyer fallback pages in the existing Node app; defer Next.js until page complexity justifies it. |
| Landing page | Serve root `landing.html` from `GET /`; keep the hero copy-only; pair `Start buying` and `Start selling` with only their exact first-response WhatsApp proofs; state that buyers have no onboarding and sellers start by sending one product; preserve the flat no-glass treatment; keep legal links public; and send both conversions directly to WhatsApp. Keep waitlist capture on the separate `GET/POST /waitlist` surface. |
| Product surface | WhatsApp agent flows are the primary surface. Add dashboard/UI only when the action needs richer review, tabular control, upload affordances, or admin oversight that WhatsApp cannot handle cleanly. |
| Marketing copy | Public acquisition copy leads with certainty, convenience, speed, trust, savings, and reduced stress. Do not market partial/planned features as working; use `docs/NEO_OUTCOME_MESSAGING.md` as the claim gate. |
| Disputes | Buyer dispute intake stores `return_cases`, requires an order-scoped buyer session plus buyer WhatsApp phone match, requires private photo/video evidence uploads, and marks paid/delivered orders as disputed. |
| UI reference workflow | Use imagegen boards plus the generated Toolcraft app in `neo-ui-reference/` at the start of UI-bearing phases. Port the selected generated UI code/patterns into `src/web.ts` or the relevant production app module; do not embed Toolcraft in the production Neo app unless explicitly requested. |
| Auth | Seller dashboard auth shell uses first-party WhatsApp-phone magic links, signed HTTP-only cookies, server-side seller sessions, and merchant ownership checks. Admin access uses first-party WhatsApp step-up links, signed HTTP-only cookies, server-side admin sessions, and existing user roles. Do not add Clerk. |
| Live integrations | Meta WhatsApp Cloud API, Paystack and Flutterwave hosted checkout/webhooks, Paystack bank-account resolution, Kwik and Sendbox quote/booking/tracking, MinIO uploads, and OpenAI Responses conversation planning are wired. `LOGISTICS_PROVIDER=manual` explicitly disables automated dispatch without enabling a mock provider when courier credentials are absent. Defer consent-based provider-hosted regulated identity, payout transfer execution, and live catalogue drafting until their provider slices are implemented; do not collect NIN/BVN in WhatsApp chat. |
| Dev server handoff | Leave the dev server running for user inspection unless asked to stop it. |
| Container deployment | Coolify builds the root `Dockerfile`, exposes port 3000, probes `/ready`, supplies secrets at runtime, mounts `/app/data`, and routes the public/app/API/docs hostnames to the same process; run one replica while runtime persistence is SQLite. |
| Privacy requests | Public policy, terms, and deletion instructions live on the app. Verified WhatsApp deletion requests are recorded and audited; ops admins review scope and retained legal records at `/admin/privacy` before fulfilment. |

## Completed Phase Decisions

### Phase 0

- Neo-specific docs live in `docs/`.
- Root implementation guidance lives in `AGENTS.md`.
- `.env.example` documents local/test/production config.
- Production rejects local/test provider fallback flags.

### Phase 1

- Commerce core is the durable source of truth.
- Implemented service modules:
  - `src/commerce.ts`
  - `src/catalog.ts`
  - `src/orders.ts`
  - `src/payments.ts`
  - `src/shipments.ts`
- Implemented migrations:
  - `001_identity_core.sql`
  - `002_catalogue_inventory.sql`
  - `003_orders.sql`
  - `004_payments.sql`
  - `005_shipments.sql`
- Phase 1 backend E2E exists at `test/phase1.e2e.test.ts`.
- E2E proves buyer -> merchant/store -> product/variant -> order -> payment -> shipment -> tracking -> completed order.

### Phase 2.1

- WhatsApp channel baseline is implemented in `src/whatsapp.ts`.
- Implemented migration:
  - `006_whatsapp_channel.sql`
- Implemented test:
  - `test/whatsapp.test.ts`
- The dev server exposes `GET /webhooks/whatsapp` for Meta challenge verification and `POST /webhooks/whatsapp` for inbound messages.
- Inbound webhooks require the local/test signature helper in tests and are persisted only after verification.
- Message persistence tables:
  - `chat_sessions`
  - `message_events`
  - `whatsapp_webhook_events`
- Duplicate inbound webhook provider event IDs are idempotent.
- Outbound messages go through the configured WhatsApp provider and persist message events.

### Phase 2.2

- User lookup by phone number is implemented in `src/commerce.ts`.
- Basic intent routing is implemented in `src/whatsapp.ts`.
- Inbound WhatsApp messages now identify or create a user by phone number.
- Repeated inbound messages from the same phone number reuse the same chat session and user.
- Session state now tracks:
  - `role_context`
  - `current_intent`
  - `state`
- Buyer and seller intent labels can change the session context.
- This phase does not create merchants, stores, products, orders, or payment notifications.

### Phase 2.3

- The original explicit seller-registration state machine has been replaced by progressive activation in `src/whatsapp.ts`.
- A seller's first catalogue, orders, customers, or payout action silently creates or reuses a merchant and store tied to the known WhatsApp phone number.
- The workspace begins with neutral defaults and delivery as the fulfilment default; later actions request only information required for that action.
- Neo does not ask the seller to register, repeat their phone number, or submit NIN/BVN in ordinary chat.
- Repeated activation is idempotent and preserves the existing merchant/store.

### Phase 2.4

- Product creation conversation is implemented in `src/whatsapp.ts`.
- Product creation state is stored in `chat_sessions.metadata_json`.
- A registered seller/store is required before product drafting.
- The local/test catalogue AI adapter turns seller text/photo/audio metadata into:
  - title
  - category
  - description
  - price
  - stock
- Seller confirmation publishes the product through `src/catalog.ts`.
- Publishing creates the product, default variant, initial inventory ledger row, and published product state.
- This phase does not search catalogue, recommend products, create orders, or send payment notifications.

### Phase 2.5

- Buyer discovery conversation is implemented in `src/whatsapp.ts`.
- Catalogue search is implemented in `src/catalog.ts`.
- Recommendations only include published products with active in-stock variants.
- Search now parses simple buyer constraints from natural-language queries: color, `size ...`, budget/price ceiling, verified-seller preference, plus delivery/location words through existing product/store/merchant text.
- Recommendation replies return up to three options.
- Recommendation replies include variant attributes or variant name, seller verification status, delivery cues from existing catalogue/store/merchant text, and product image URLs when present.
- Recommendation labels are:
  - best value
  - fastest delivery
  - popular
- Buyer selection stores the chosen product and variant in `chat_sessions.metadata_json`.
- This phase does not create orders, initiate payments, or send payment confirmation notifications.

### Phase 2.6

- Buyer order creation is implemented in `src/whatsapp.ts`.
- Phase 2.6 originally let local/test numeric selection create a quantity-one order from the selected recommendation. Current production fallback selection instead opens checkout for explicit quantity and delivery; native Meta ordering uses the exact catalogue cart quantity plus address Flow.
- Order creation uses `src/orders.ts` and reserves the explicitly submitted quantity.
- Payment initiation uses the existing local/test payment provider in `src/payments.ts`.
- WhatsApp payment instructions include:
  - order number
  - exact amount
  - local/test bank/account details
  - payment reference
  - payment window
- `processWhatsAppPaymentWebhook` wraps the existing payment webhook processor and sends one buyer confirmation message for new confirmed payments.
- Duplicate test-provider payment webhooks do not send duplicate WhatsApp confirmations.
- `runInTransaction` in `src/db.ts` lets order/payment service transactions compose inside the WhatsApp webhook transaction.
- This phase does not build public web checkout, live PSP integrations, seller-side payment notifications, shipments from WhatsApp, payouts, or disputes.

### Phase 2 phase-level E2E

- Phase 2 phase-level E2E is implemented in `test/phase2.e2e.test.ts`.
- The E2E covers seller registration, product publishing, buyer discovery, WhatsApp order creation, test-provider payment confirmation, and buyer/seller WhatsApp updates.
- `processWhatsAppPaymentWebhook` now sends one buyer confirmation and one seller paid-order update for new confirmed payments.
- Duplicate test-provider payment webhooks still do not send duplicate WhatsApp updates.
- Outbound WhatsApp commerce steps now use interactive widgets where bounded: seller category lists, payout buttons, product publish/edit buttons, buyer recommendation lists, and payment action buttons.
- This completes Phase 2.

### Phase 3.1

- Public buyer web fallback pages are implemented without adding a frontend framework.
- Public data helpers live in `src/catalog.ts`.
- HTML rendering and route matching live in `src/web.ts`.
- The dev server exposes:
  - `GET /stores/:slug`
  - `GET /stores/:slug/products/:productId`
- Pages show published, active, in-stock products only.
- Pages include seller trust signals, price, stock, delivery estimate, return terms, "Continue in WhatsApp", and "Order now".
- Web tests live in `test/web.test.ts`.
- This phase does not create web checkout, payment pages, tracking pages, disputes, auth, or live provider integrations.

### Phase 3.2

- Checkout is implemented on the existing server-rendered buyer web fallback stack.
- Checkout routes:
  - `GET /stores/:slug/products/:productId/checkout`
  - `POST /stores/:slug/products/:productId/checkout`
- Checkout captures buyer name, WhatsApp phone, street address, city, state, and bank-transfer payment choice.
- Checkout creates/reuses a buyer user, stores the delivery address, validates the requested quantity against available stock, creates the order, reserves that quantity, and initiates payment through the configured provider contract.
- The confirmation page shows order number, transfer amount, provider bank/account details when available, payment reference, tracking link, and a WhatsApp handoff.
- This phase does not build shipment booking, disputes, auth, live PSP integrations, or native mobile.

### Phase 3.3

- Order tracking is implemented on the existing server-rendered buyer web fallback stack.
- Tracking route:
  - `GET /orders/:orderNumber`
- Tracking reads existing order, payment, shipment, and tracking-event state.
- Tracking pages show order reference, payment status, order total, shipment tracking number/link, shipment milestones when present, and a WhatsApp support path.
- Checkout confirmation now links to the order tracking page.
- Phase 7.2 later protected tracking behind an order-scoped buyer WhatsApp magic-link session.
- Web tests live in `test/web.test.ts`.
- This phase did not build dispute/return intake, shipment booking from the web, live PSP/logistics integrations, or native mobile.

### Phase 3.4

- Dispute/return intake is implemented on the existing server-rendered buyer web fallback stack.
- Dispute routes:
  - `GET /orders/:orderNumber/dispute`
  - `POST /orders/:orderNumber/dispute`
- Implemented migration:
  - `007_return_cases.sql`
- Dispute service logic lives in `src/disputes.ts`.
- The intake page starts from the Toolcraft dispute intake/status reference.
- Buyers choose an issue type, enter their WhatsApp phone, explain the issue, and attach evidence; Phase 3.4 originally used URL placeholders.
- Phase 7.2 later protected dispute pages behind the same order-scoped buyer WhatsApp magic-link session and replaced URL placeholders with private upload storage; dispute submit still checks the submitted WhatsApp phone against the order buyer.
- Opening a case writes `return_cases`, audits `return_case.opened`, and marks paid or delivered orders as `disputed`.
- This phase did not build real file uploads, seller/admin dispute queues, automated refunds, or external notifications; later phases added private uploads and admin dispute queues.

### Phase 3 phase-level E2E

- Phase 3 phase-level E2E is implemented in `test/phase3.e2e.test.ts`.
- The E2E covers product link, checkout, test-provider payment confirmation, tracking page, test-provider shipment delivery update, dispute page, and private evidence submission.
- This completes Phase 3.

### Toolcraft UI reference workflow

- Imagegen UI boards live under `assets/ui-references/`.
- The generated Toolcraft reference app lives under `neo-ui-reference/`.
- `neo-ui-reference/` currently covers store catalogue, product detail, checkout, payment instruction, order tracking, dispute intake, dispute status, seller trust, group deal, and shared loading/empty/error/payment/shipment/delivery/dispute states.
- Before a UI-bearing phase or grouped UI phase, update the relevant image board and Toolcraft coded reference first.
- Then implement the phase normally in the parent Node app, using the Toolcraft output as a reference for layout, hierarchy, copy, states, and component structure.
- Do not count Toolcraft wiring itself as completing a product phase; Phase 3.4 has now ported the dispute/return reference into the parent app.
- Toolcraft verification for this reference app passed with `pnpm verify:final` and `pnpm verify:perf`.

### Production env readiness

- `/Users/Abdul/Desktop/code/neo/.env` was copied into this repo's untracked `.env` for local reuse.
- `src/env.ts` now loads local `.env` automatically and lets shell environment variables override file values.
- `RUN_LIVE_INTEGRATION_TESTS` is the explicit opt-in for tests that can touch real systems.
- Public old-app values such as `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_API_BASE_URL`, and PostHog keys are accepted as optional env values. Clerk is no longer part of the planned auth path.
- Server-side live provider names for Meta WhatsApp and AI draft providers are documented in `.env.example`.
- Supabase secrets for the old Neo project can be listed by name with `supabase secrets list --project-ref xtalfjnmxnwtogxgtlxn`, but their values cannot be downloaded from Supabase into `.env`.
- This slice created the local config/readiness boundary for live provider work.

### Live WhatsApp readiness

- Meta WhatsApp Cloud API is implemented in `src/whatsapp.ts`.
- `createMetaWhatsAppProviderFromEnv` reads Meta app secret, access token, phone number ID, and Graph API version from env.
- The Meta provider verifies `x-hub-signature-256` with `META_APP_SECRET`.
- The Meta provider parses Cloud API inbound `entry[].changes[].value.messages[]` payloads.
- The Meta provider sends outbound text and interactive messages through `POST https://graph.facebook.com/{version}/{phone-number-id}/messages`.
- The dev server chooses Meta when `MOCK_WHATSAPP_PROVIDER=false`; tests still inject local/test provider doubles.
- `GET /webhooks/whatsapp` implements the Meta webhook challenge using `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN`.
- Local `.env` contains the Meta App ID, Business ID, WABA ID, phone-number ID, Graph API version, access token, app secret, generated webhook verify token, and dashboard test recipient phone.
- `MOCK_WHATSAPP_PROVIDER=false` now requires Meta WhatsApp secrets during `npm run env:check`.
- A public HTTPS tunnel was verified against `GET /webhooks/whatsapp` for Meta challenge handling. The deployed Meta token passed a live phone-number Graph API read on 12 July 2026; re-check it before later outbound or subscription work because token validity can change.
- Local `.env` has `AUTH_SESSION_SECRET` for seller dashboard sessions. It still has blank placeholders for `AUTH_OTP_PEPPER`, Sendbox, Kwik, AI draft provider/OpenAI credentials, and Flutterwave webhook hash. Paystack and Flutterwave test API secrets are present locally for adapter work.
- Meta dashboard webhook configuration still needs a public HTTPS callback URL. A localhost URL will not be accepted by Meta.
- Paystack and Flutterwave hosted checkout plus signed webhook confirmation are implemented for server checkout and WhatsApp order paths when `MOCK_PAYMENT_PROVIDER=false`; `PAYMENT_PROVIDER` selects the adapter. OpenAI structured-output conversation planning is implemented for WhatsApp when `MOCK_AI_PROVIDER=false`. Kwik and Sendbox live logistics are implemented behind `LOGISTICS_PROVIDER`; live catalogue drafting, consent-based provider-hosted identity/liveness verification, payout transfer execution, and Postgres runtime queries are still pending.

### Phase 4.1

- Seller dashboard shell is implemented on the existing server-rendered web stack.
- Implemented migration:
  - `008_seller_dashboard_auth.sql`
- Seller auth logic lives in `src/seller-auth.ts`.
- Seller dashboard routes:
  - `GET /seller`
  - `GET/POST /seller/claim`
  - `GET /seller/verify?token=...`
- Sellers claim access with the WhatsApp phone linked to their merchant.
- Magic links are delivered through the configured WhatsApp provider; tests use the local/test provider double.
- Dashboard sessions use signed HTTP-only cookies backed by `seller_sessions`.
- The dashboard shell shows owned merchant/store data, sidebar navigation, onboarding checklist, verification state, WhatsApp connection, catalogue summary, and payout setup state.
- `AUTH_SESSION_SECRET` is required in production once dashboard sessions exist.
- Toolcraft seller dashboard shell reference was added under `assets/ui-references/neo-seller-dashboard-shell.svg` and `neo-ui-reference/`.
- This phase does not implement catalogue editing, order inbox actions, payout ledger, CRM, staff roles, admin auth, or buyer auth.

### Phase 4.2

- Seller catalogue studio is implemented on the existing server-rendered web stack.
- Toolcraft catalogue studio reference was added under `assets/ui-references/neo-catalogue-studio.svg` and `neo-ui-reference/`.
- Seller catalogue routes:
  - `GET /seller/catalogue`
  - `POST /seller/catalogue`
- Seller-scoped catalogue helpers live in `src/catalog.ts`.
- Catalogue studio rendering and submit handling live in `src/web.ts`.
- Sellers can list their store products, create draft or published products, edit the first/default variant, adjust available stock through the inventory ledger, and publish/hide products.
- Dashboard writes reuse the Phase 4.1 signed seller session and enforce store ownership before product or variant mutation.
- The AI suggestion panel is deterministic local/test AI only until live AI drafting is wired; it stores `ai_generated_fields_json` with `provider: "mock"` and `source: "seller_dashboard"` on product create/edit.
- Tests cover catalogue ownership, inventory ledger updates, protected route access, and authenticated create/publish.
- This phase does not implement live AI, real media upload, multi-variant bulk editing, order inbox actions, payout ledger, CRM, staff roles, admin auth, or buyer auth.

### Phase 4.3

- Seller orders inbox is implemented on the existing server-rendered web stack.
- Implemented migration:
  - `009_order_delivery_address.sql`
- Toolcraft orders inbox reference was added under `assets/ui-references/neo-orders-inbox.svg` and `neo-ui-reference/`.
- Seller orders routes:
  - `GET /seller/orders`
  - `GET /seller/orders/:orderNumber`
  - `POST /seller/orders/:orderNumber`
- Seller-scoped order listing and detail helpers live in `src/orders.ts`.
- Orders inbox rendering and submit handling live in `src/web.ts`.
- Web checkout now stores `delivery_address_id` on orders so seller dispatch requests can book a local/test shipment later.
- Sellers can filter orders by status, open order detail, view payment and shipment status, confirm stock, mark preparing, mark ready for dispatch, and request dispatch when ready.
- Dashboard reads and writes reuse the Phase 4.1 signed seller session and enforce merchant ownership before order detail or action access.
- Shipment creation now links shipments without regressing later seller fulfilment status; paid orders booked directly still advance to `accepted`.
- Tests cover seller order rendering, merchant ownership, status transitions, protected HTTP access, and dispatch request booking.
- This phase does not implement CRM, staff roles, seller/admin dispute queues, live logistics adapters, buyer auth, WhatsApp address capture, or admin tooling.

### Phase 4.4

- Seller payout ledger is implemented on the existing server-rendered web stack.
- Implemented migration:
  - `010_payouts.sql`
- Payout service logic lives in `src/payouts.ts`.
- Toolcraft payout ledger reference was added under `assets/ui-references/neo-payout-ledger.svg` and `neo-ui-reference/`.
- Seller payout route:
  - `GET /seller/payouts`
- Confirmed order payments create merchant payout rows.
- Paid-but-undelivered orders show as `pending`; delivered/completed orders show as `eligible`; disputed or refund-review orders show as `held` with a reason.
- Existing `processing`, `paid`, and `failed` payout rows are displayed but not overwritten by automatic status sync.
- The dashboard shows pending, eligible, paid, and held totals and links every payout row back to its order.
- Payout account changes are intentionally not available from this slice; they require a later verification workflow.
- Dashboard reads reuse the Phase 4.1 signed seller session and enforce merchant ownership before payout visibility.
- Tests cover payout visibility, merchant ownership, held reasons, and authenticated HTTP access.
- This phase does not implement transfer execution, payout account changes, live PSP payout adapters, reserve rules, creator payouts, CRM, staff roles, admin auth, or seller/admin dispute queues.

### Phase 4.5

- Seller customer CRM and follow-ups are implemented on the existing server-rendered web stack.
- Toolcraft customer CRM reference was added under `assets/ui-references/neo-customer-crm.svg` and `neo-ui-reference/`.
- Customer CRM routes:
  - `GET /seller/customers`
  - `POST /seller/customers`
- Seller customer aggregation lives in `src/customers.ts`.
- Customers are derived from existing merchant orders; no CRM table exists yet.
- Segments are:
  - unpaid
  - repeat
  - inactive
- Sellers can see buyer phone/name, order history, totals, segment filters, and draft follow-up messages.
- Follow-up sends use the configured WhatsApp provider, falling back to the local/test provider only when `MOCK_WHATSAPP_PROVIDER=true`, and persist outbound `message_events`.
- Dashboard reads and writes reuse the Phase 4.1 signed seller session and enforce merchant ownership through order-derived customer lookup.
- Tests cover customer segmentation, merchant ownership, authenticated HTTP follow-up send, and the Meta provider route when the local/test WhatsApp fallback is disabled.
- This phase does not implement saved campaigns, broadcast lists, staff roles, buyer opt-out preferences, live WhatsApp templates, analytics, or admin tooling.

### WhatsApp seller order processing

- Sellers can ask for orders through WhatsApp with phrases like "orders", "sales", or "dispatch".
- Seller order action rules live in `src/seller-orders.ts` and are shared by the dashboard and WhatsApp agent flow.
- The WhatsApp flow lists up to five actionable paid/fulfilment orders as an interactive list, lets the seller select an order, then guides the next allowed action with buttons.
- Supported WhatsApp actions are confirm stock, mark preparing, mark ready, and request dispatch when the order has both merchant pickup and buyer delivery addresses.
- If dispatch prerequisites are missing, WhatsApp returns clear unblock guidance instead of exposing a failing action button.
- `createShipment` now uses `runInTransaction` so shipment booking writes compose safely with callers that already own a transaction.
- Tests cover seller order intent routing and the WhatsApp list/select/action progression through ready-for-dispatch.
- This slice does not implement WhatsApp customer follow-up, WhatsApp address capture, or live logistics dispatch.

### WhatsApp payout lookup

- Sellers can ask for payouts through WhatsApp with phrases like "payouts", "settlements", or "earnings".
- The flow reuses `payoutLedgerForMerchant` in `src/payouts.ts`, so WhatsApp and the seller dashboard read the same payout rows and totals.
- The WhatsApp reply shows pending, eligible, held, processing, paid, and failed totals plus up to five recent order-linked payout rows.
- Payout lookup is read-only; payout account changes and transfer execution remain out of scope.
- Tests cover seller payout intent routing and a paid WhatsApp order flowing into a payout summary.

### WhatsApp customer follow-up

- Sellers can ask for customer follow-up through WhatsApp using the `seller_customers` conversation intent.
- The flow reuses order-derived customer context from `src/customers.ts`, so dashboard and WhatsApp follow-ups read the same buyer/order history.
- Sellers receive an interactive customer list, select one buyer, then send a bounded follow-up button: payment nudge, thank-you note, or fresh stock note.
- Follow-up copy now lives in `sellerFollowUpBody`, shared by the dashboard and WhatsApp.
- The flow is one-to-one only; saved campaigns, broadcast lists, opt-outs, and template management remain out of scope.
- Tests cover a seller selecting an unpaid customer and sending a payment nudge into the buyer WhatsApp thread.

### WhatsApp buyer order tracking

- Buyers can ask to track an order through WhatsApp using the `order_tracking` conversation intent.
- The flow accepts an order reference in the message or reuses the current buyer discovery thread's stored order number.
- If the WhatsApp sender matches the order buyer phone, Neo sends a concise order/payment/shipment status summary with a native CTA button to the order-scoped protected tracking link; raw secure URLs are not printed in the chat body.
- If no order reference is available, Neo asks for one; if the reference is missing or belongs to another buyer phone, Neo returns a generic response and does not reveal status, payment, shipment, or token details.
- Tests cover same-thread tracking, secure link creation, and wrong-phone privacy behavior in `test/whatsapp.test.ts`.

### Seller waitlist capture

- Sellers can join early access at `GET/POST /waitlist` on the existing server-rendered web stack.
- Waitlist persistence lives in `waitlist_leads` via `db/migrations/018_waitlist_leads.sql`.
- Waitlist service logic lives in `src/waitlist.ts`.
- The form captures WhatsApp number, source, consent copy, and status.
- Nigerian WhatsApp numbers are normalized to `+234...`; duplicate submissions update the existing lead metadata without creating another row.
- Tests cover GET render, successful capture, duplicate idempotency, invalid phone rejection, and fresh migration application in `test/web.test.ts`.

### Shared Nigerian phone normalization

- Nigerian WhatsApp phone normalization lives in `src/phone.ts`.
- `src/waitlist.ts` and the shared `src/web.ts` phone parser use the same helper, so local `080...` and already-normalized `+234...` inputs resolve to canonical `+234...` phone numbers.
- The shared web parser covers buyer checkout, group deals, seller/admin claims, buyer order claims, and dispute submissions.
- Tests cover local-format checkout, buyer order claim, dispute submission, seller claim, admin claim, waitlist duplicate handling, and invalid waitlist phone rejection in `test/web.test.ts`.

### LLM conversation planner

- `src/whatsapp.ts` now has a `ConversationPlanner` provider boundary for natural-language WhatsApp intent selection.
- `MOCK_AI_PROVIDER=false` wires `createOpenAiConversationPlanner` through the dev server and requires `OPENAI_API_KEY` or `AI_DRAFT_API_KEY`.
- The OpenAI planner uses strict structured JSON output for the primary route plus multiple semantic intents, extracted product/cart/delivery entities, allowlisted proposed state changes, required backend tools, missing information, confirmation requirements, and a response plan.
- Planning runs before the SQLite write transaction and duplicate webhook events skip the LLM call.
- Backend service modules still execute orders, payments, payouts, inventory, delivery, and shipments; the model only interprets language and proposes validated changes. Low-confidence structured decisions preserve commerce facts and ask a targeted clarification. Consequential actions require explicit confirmation from the current message or deterministic cart/Flow state.
- `chat_sessions.metadata_json.commerceState` keeps buyer constraints, active products, requested variants, cart items, active goals, unresolved questions, and the last confirmed action. Compound turns can update colour/location/delivery questions without losing an established size or quantity; multiple requested sizes remain separate requested variants and do not bypass Neo's single-product order boundary.
- `conversation_decisions`, `conversation_failures`, `conversation_processing_failures`, and `conversation_quality_reviews` provide reproducible traces and a controlled improvement loop. Automatic signals cover low confidence, repeated requests, user corrections, human escalation, missing/failed tools, unsafe confirmation, and state loss. The reviewer consumes redacted cases and stores proposed tests/prompt changes as `pending` only.
- Transient OpenAI 408/409/429/5xx responses receive bounded retry. Quota/billing 429s fail fast. The live eval runner defaults to concurrency 2 to stay below the current structured-request TPM ceiling.
- The old lexical router has been removed. Tests inject explicit fake planner outputs, while live AI mode is the production natural-language path.

### Phase 4 phase-level E2E

- Phase-level seller dashboard E2E is implemented in `test/phase4.e2e.test.ts`.
- The E2E covers seller magic-link login, current onboarding checklist progress, product create/publish, buyer checkout, payment confirmation via the test provider path, seller order processing, payout ledger visibility, and customer follow-up through the configured test WhatsApp provider.
- The phase fixture reaches 4 of 5 because it does not submit a payout account; real sellers can now complete payout setup through `/seller/payout-account`.
- This completes Phase 4.

### Paystack hosted checkout

- Paystack hosted checkout is implemented in `src/payments.ts`.
- `MOCK_PAYMENT_PROVIDER=false` requires `PAYMENT_PROVIDER=paystack|flutterwave` and that provider's secret/webhook settings.
- Public web checkout creates Paystack payment links and stores `payments.checkout_url`.
- WhatsApp buyer order creation uses Paystack when a live payment provider is passed by the server and sends a CTA URL button for secure checkout.
- `POST /webhooks/paystack` verifies `x-paystack-signature` over the raw body with HMAC-SHA512 before calling `processWhatsAppPaymentWebhook`.
- Confirmed Paystack webhooks update payment/order state and fan out buyer/seller WhatsApp updates through the configured WhatsApp provider.
- Full production deployment is still blocked on the Postgres runtime query adapter; Postgres schema migrations can run with `POSTGRES_DATABASE_URL`, but `npm run env:check` still rejects Postgres `DATABASE_URL` values until runtime queries are wired.

### Phase 5.1

- Admin dashboard and RBAC are implemented on the existing server-rendered web stack.
- Toolcraft operations admin reference was added under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`.
- Implemented migration:
  - `011_admin_auth.sql`
- Admin auth logic lives in `src/admin-auth.ts`.
- Admin read model lives in `src/admin.ts`.
- Admin routes:
  - `GET /admin`
  - `GET/POST /admin/claim`
  - `GET /admin/verify?token=...`
- Admin users must have `support_admin`, `ops_admin`, or `super_admin` in existing `users.roles_json`.
- Admin sessions use signed HTTP-only cookies backed by `admin_sessions`.
- The admin dashboard is read-only and searches merchants, orders, payments, shipments, and audit logs.
- Tests cover admin role permission checks and authenticated HTTP search.
- This phase does not implement merchant verification decisions, manual payment reconciliation, dispute operations, risk rules, payout holds, staff management, or buyer auth.

### Phase 5.2

- Merchant verification queue is implemented on the existing server-rendered admin stack.
- Toolcraft operations admin reference was updated under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`.
- Admin verification routes:
  - `GET /admin/verification`
  - `POST /admin/verification`
- Verification queue read model and decision helpers live in `src/admin.ts`.
- Queue rendering and submit handling live in `src/web.ts`.
- Admins reuse the Phase 5.1 signed admin session/RBAC shell before reviewing merchants.
- Admins can approve, reject, or suspend non-verified merchants and add a decision note.
- Decisions update `merchants.verification_status`, write `merchant.verification_status_changed` audit logs, and send the merchant a WhatsApp notification through the configured provider.
- Decision notes are stored in the audit snapshot for this slice; add a dedicated verification-review table only when structured reviewer history, attachments, or multi-step evidence review is needed.
- Tests cover audit-note capture, authenticated approve flow, WhatsApp notification persistence, and unauthenticated POST rejection.
- This phase does not implement dispute operations, risk rules, payout holds, staff management, buyer auth, identity-provider verification, or payout-account verification.

### Phase 5.3

- Payment reconciliation admin is implemented on the existing server-rendered admin stack.
- Toolcraft operations admin reference was updated under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`.
- Admin reconciliation routes:
  - `GET /admin/reconciliation`
  - `POST /admin/reconciliation`
- Payment reconciliation read models live in `src/admin.ts`.
- Manual reconciliation guardrails and writes live in `src/payments.ts`.
- Queue rendering and submit handling live in `src/web.ts`.
- Admins reuse the Phase 5.1 signed admin session/RBAC shell before reviewing payments.
- The queue lists initiated, pending, failed, and expired payments with order, buyer, merchant, provider, and reference context.
- Admins can mark a payment confirmed or failed only with a reason.
- Manual confirmation can repair failed/expired provider states without loosening provider webhook transition rules, but only while the order is still awaiting payment or payment pending.
- Phase 7.2 later added buyer private receipt submission on the protected order-tracking page and ops review inside the same reconciliation queue.
- Reconciliation writes `payment.reconciled_by_admin` audit logs with the reason and moves eligible confirmed orders to `paid` with an audited order status change.
- Tests cover guardrails, manual confirmation after a failed provider event, authenticated HTTP reconciliation, and audit reason capture.
- This phase does not implement risk rules, payout holds, staff management, buyer auth, payout transfer execution, PSP refund workflows, or seller-entered dispute responses.

### Phase 5.4

- Admin dispute centre is implemented on the existing server-rendered admin stack.
- Toolcraft operations admin reference was updated under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`.
- Admin dispute routes:
  - `GET /admin/disputes`
  - `POST /admin/disputes`
- Dispute queue read models live in `src/admin.ts`.
- Return-case transition guardrails and resolution writes live in `src/disputes.ts`.
- Queue rendering, submit handling, and buyer/seller WhatsApp notifications live in `src/web.ts`.
- Admins reuse the Phase 5.1 signed admin session/RBAC shell before reviewing disputes.
- The queue lists return cases with order, buyer, merchant, issue type, buyer claim, evidence file links, merchant response, resolution, and status context.
- Admins can request a seller response, approve, reject, or escalate a case with a required resolution note.
- Decisions write `return_case.status_changed` audit logs and send WhatsApp updates to both buyer and merchant through the configured provider.
- Tests cover dispute transition guardrails, audited resolution, authenticated HTTP resolution, buyer/seller notifications, and unauthenticated POST rejection.
- This phase does not implement seller-entered dispute responses, automated refunds, payout release/hold rules, risk scoring, staff roles, buyer auth, or PSP refund execution.

### Phase 5.5

- Risk flags and payout holds are implemented on the existing admin and payout ledger stack.
- Toolcraft operations admin reference was updated under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`.
- Risk rule logic lives in `src/risk.ts`.
- Admin risk route:
  - `GET /admin/risk`
- Admin risk read models live in `src/admin.ts`.
- Risk rendering lives in `src/web.ts`.
- The first rules flag merchant status review, non-verified merchants, repeated open disputes, paid refund/cancellation review, failed/expired payment clusters, and recent order spikes.
- Payout holds are applied through the existing `payoutLedgerForMerchant` sync-on-read path before eligible payout release.
- Seller payout pages show hold reasons when merchant-level risk flags are holding payouts.
- WhatsApp seller payout lookup reuses the same ledger, so risk-held payouts and reasons appear there too.
- Monitor-only flags stay visible to admins without automatically holding payouts.
- Tests cover pure risk rules, delivered payout hold integration, and authenticated admin risk page visibility.
- This phase does not implement persistent risk-event history, background risk jobs, ML scoring, staff roles, buyer auth, PSP refund execution, or payout transfer execution.

### Phase 5 phase-level E2E

- Phase-level operations E2E is implemented in `test/phase5.e2e.test.ts`.
- The E2E covers admin step-up, merchant verification approval, a failed payment repaired through manual reconciliation, buyer dispute intake, admin dispute resolution with captured merchant response, dispute-held payout state, risk-held payout state, and a normal verified delivered order becoming payout-eligible.
- This completes Phase 5.

### Phase 6.1

- Creator profiles and payout-account review state are implemented in the existing Node app.
- Implemented migration:
  - `013_creators.sql`
- Creator service logic lives in `src/creators.ts`.
- Creator status constants live in `src/domain.ts`.
- Creator profiles link one-to-one to existing users, add the `creator` role, normalize unique handles, and do not require a merchant/store.
- Creator verification starts as `unverified`.
- Creator payout-account state starts as `unsubmitted`; submission stores only an opaque payout account id and moves review to `pending`.
- Only the creator owner or an admin can submit payout-account details for the profile.
- Only admins can change creator verification or payout-account review status.
- Creator creation and state changes write audit logs.
- Tests cover creation, role linking, merchant independence, payout review state, audits, handle validation, and permission checks.
- This phase does not implement campaign tables, affiliate links, attribution events, commission calculation, group deals, creator dashboard UI, or payout transfer execution.

### Phase 6.2

- Campaigns, creator affiliate links/codes, and basic attribution events are implemented in the existing Node app.
- Implemented migration:
  - `014_campaigns_affiliates.sql`
- Affiliate campaign service logic lives in `src/affiliates.ts`.
- Campaign/link/attribution status constants live in `src/domain.ts`.
- Merchant owners or admins can create affiliate campaigns for selected published in-stock merchant products.
- Campaign commission values are stored for later payout calculation: percentage uses basis points, fixed uses integer minor units.
- Creators can receive normalized public affiliate codes and relative `/r/:code` links unless the creator is rejected or suspended.
- `GET /r/:code` records a click event and redirects to the first public campaign product with `?ref=code`.
- Web checkout carries the referral code and writes `orders.attribution_id`, an `order_created` attribution event, and a `creator_order_attributed` audit log.
- Attribution rejects orders that do not contain a product from the affiliate campaign.
- Tests cover campaign commission validation, merchant product scoping, creator code generation, click tracking, service-level attribution, and an HTTP creator-link-to-order-attribution flow.
- This phase does not implement creator commission payout calculation, dispute/return impact on commissions, group deals, creator dashboard UI, campaign approval workflows, or payout transfer execution.

### Phase 6.3

- Creator payout calculations are implemented in the existing payout service.
- Creator commission helpers live in `src/payouts.ts`.
- Confirmed attributed orders can create creator payout rows in the existing `payouts` table with `recipient_type = 'creator'`.
- Percentage commissions use campaign basis points against matching campaign-product order lines; fixed commissions use the configured integer minor-unit amount.
- Creator payouts remain `pending` after payment confirmation while the return window is open.
- Creator payouts become `eligible` only after the order reaches `completed`.
- Creator payouts become `held` when a return case exists or the order enters dispute/refund review.
- Creator payout creation and status changes write the existing `payout.created` and `payout.status_changed` audit logs.
- Tests cover commission calculation, attributed paid-order payout creation, completion eligibility, creator payout lookup, and dispute holds.
- This phase does not implement group deals, creator dashboard UI, campaign approval workflows, payout transfer execution, or automatic background payout jobs.

### Phase 6.4

- Lightweight product group deals are implemented in the existing Node app.
- Implemented migration:
  - `015_group_deals.sql`
- Group deal service logic lives in `src/group-deals.ts`.
- Group deal status constants live in `src/domain.ts`.
- Public group deal routes:
  - `GET /deals/:code`
  - `POST /deals/:code`
- The existing group-deal image board and Toolcraft coded reference were reused as the UI source for the buyer web surface.
- Merchants can create product group deals through the service layer for a published active product variant with available stock, threshold, discounted price, deadline, and normalized public code.
- Buyers join through the public group-deal page with WhatsApp phone and delivery address.
- Buyer joins are idempotent per group deal and buyer.
- Active deals expire on read after their deadline, so late joins are rejected without a background job.
- When the threshold is reached, the deal becomes `successful` and creates one awaiting-payment order per participant at the group price through the existing order service.
- Successful group deal conversion reserves inventory through the normal inventory ledger path.
- Group deal creation, joining, completion, and expiry write audit logs.
- Tests cover threshold/deadline behavior, success conversion to discounted orders, public share/join rendering, and expiry rejection.
- This phase does not implement seller dashboard group-deal creation UI, group payment collection, payment initiation for group-created orders, WhatsApp group-deal routing, Pinduoduo-style mechanics, dynamic pricing tiers, team chat, or automatic background expiry jobs.

### Phase 6 phase-level E2E

- Phase-level growth-loop E2E is implemented in `test/phase6.e2e.test.ts`.
- The E2E covers merchant campaign creation, creator referral redirect, buyer checkout with referral attribution, mock payment confirmation, creator payout creation and completion eligibility, group deal success through `/deals/:code`, and group deal expiry with rejected late joins.
- This completes Phase 6.

### Phase 7.1

- Launch-readiness observability baseline is implemented.
- Observability helper lives in `src/observability.ts`.
- `GET /health/providers` exposes configured providers and observed provider/webhook outcomes.
- The dev server records structured HTTP request logs and provider events for WhatsApp webhook verification/ingest and Paystack webhook ingest.
- Tests cover provider failure recording and structured log capture.
- This phase does not implement an admin provider-health page, external log shipping, metrics backend, alerting, tracing, or persistent observability tables.

### Phase 7.2 security hardening slice

- Phase 7.2 has started but is not complete.
- Production seller/admin dashboard verify responses now set `Secure` on session cookies.
- The shared HTTP server caps POST request bodies at 6 MB before webhook, checkout, seller, admin, or upload parsing; individual upload files are capped at 5 MB.
- Seller/admin claim and verify routes plus WhatsApp/Paystack webhook routes now have in-process fixed-window rate limits.
- Merchant verification, payment reconciliation, and risk pages now require `ops_admin` or `super_admin`; `support_admin` keeps dispute-centre access.
- Authenticated seller/admin POST actions require session-bound CSRF tokens rendered into protected dashboard forms.
- Receipt proof and dispute evidence now require private uploads stored through `src/uploads.ts` and `db/migrations/019_private_uploads.sql`.
- Local/test upload fallback stores private files locally; setting `MOCK_UPLOAD_PROVIDER=false` uses MinIO-compatible object storage through `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, and `MINIO_BUCKET`.
- Buyers submit payment proof and dispute evidence as multipart forms from authenticated order routes, while buyers/admins read uploaded files back only through authenticated order/admin upload routes.
- Payment webhook retries now ensure missing buyer/seller WhatsApp payment confirmations are sent even when the original webhook event is already recorded, without duplicating confirmations already stored in `message_events`.
- Seller-side permission review confirmed seller dashboard routes derive merchant scope from the signed seller session and added regression coverage for valid-session, valid-CSRF cross-merchant attempts against orders, catalogue, and customers.
- Buyer order tracking and dispute pages now require an order-scoped WhatsApp magic-link session backed by `buyer_order_auth_challenges` and `buyer_order_sessions`; wrong-phone claims return a generic response and send no link.
- Buyer payment proof is represented by `payment_receipts`: buyers submit private JPG/PNG/WEBP/PDF receipt files from authenticated tracking, ops admins confirm or reject them from payment reconciliation, confirmation reuses manual reconciliation, and every submit/review is audited.
- Postgres migration readiness uses `pg` in `src/postgres-migrations.ts`, accepts migration-only `POSTGRES_DATABASE_URL`, and adds `npm run db:migrate:postgres`; runtime app queries still require SQLite `DATABASE_URL`.
- Security coverage lives in `test/security.test.ts`.
- Remaining Phase 7.2 work: shared/proxy rate limiting if Neo runs multiple app instances.

### Buyer reviews trust slice

- Reviews are represented by `reviews` in `db/migrations/020_reviews.sql` and service logic in `src/reviews.ts`.
- Delivered/completed buyers with an order-scoped session can submit one review per order at `POST /orders/:orderNumber/review`; review POSTs require CSRF and write `review.created` audit logs.
- Public store and product pages show verified review summaries and recent buyer comments through `src/catalog.ts` and `src/web.ts`.
- The UI reference board lives at `assets/ui-references/neo-buyer-reviews.svg`, with a matching `buyer-reviews` Toolcraft page in `neo-ui-reference/`.
- Tests in `test/web.test.ts` cover delivered-only review creation, public review rendering, authenticated review submit, CSRF protection, and duplicate review rejection.
- This slice does not add moderation queues, seller responses, review removal workflows, or review analytics.

## Next Phase Notes

The buyer WhatsApp tracking, richer recommendation, seller waitlist, shared Nigerian phone-normalization, private receipt/dispute upload, and buyer reviews/trust-metrics gaps from the audit are complete.

Before feature-flagging for a public pilot, follow the launch gates in `docs/PRODUCT_VALIDATION_2026-07-12.md`. The smallest recommended implementation slice is trustworthy comparison and structured delivery promises. If the landing page retains “get paid” or “list from a photo” as literal end-to-end promises, payout transfer execution or live catalogue-media drafting becomes the higher-priority slice. Multi-product bundles should remain outside MVP unless the school-bundle proof stays public.

Next hardening slice: shared/proxy rate limiting if Neo runs multiple app instances. If prioritising live-provider work instead, start with the Postgres runtime query adapter behind service modules, then logistics, AI, or identity one adapter boundary at a time. Do not treat Supabase as the production database; production persistence target is Postgres. Do not build native mobile in this repo.
