# Neo Architecture Notes

Status: Phase 7.2 security pass is in progress. Production dashboard cookies now use `Secure`, shared HTTP POST body limits are implemented, auth/webhook rate limiting is in place, ops-only admin route gates and seller/admin CSRF protection are complete, payment webhook WhatsApp notification retries are hardened, seller-side and buyer-order access reviews are covered, payment-proof review and private receipt/dispute storage are complete, Postgres migration readiness is complete, buyer reviews/trust metrics are complete, attribute-aware catalogue search and buyer WhatsApp tracking are complete, and seller acquisition uses outcome-first messaging; remaining hardening is shared/proxy rate limiting if Neo runs multiple app instances. The 12 July 2026 product-claim audit is recorded in `docs/PRODUCT_VALIDATION_2026-07-12.md`; it found the automated baseline green but the unrestricted public pilot blocked by narrower-than-rendered comparison, verification, catalogue-media, group-payment, bundle, delivery-promise, and payout-transfer behavior.

## Current Repository Audit

The current repository is greenfield with a minimal TypeScript configuration baseline:

- `.env.example`
- `.gitignore`
- `AGENTS.md`
- `db/migrations/001_identity_core.sql`
- `db/migrations/002_catalogue_inventory.sql`
- `db/migrations/003_orders.sql`
- `db/migrations/004_payments.sql`
- `db/migrations/005_shipments.sql`
- `db/migrations/006_whatsapp_channel.sql`
- `db/migrations/007_return_cases.sql`
- `db/migrations/008_seller_dashboard_auth.sql`
- `db/migrations/009_order_delivery_address.sql`
- `db/migrations/010_payouts.sql`
- `db/migrations/011_admin_auth.sql`
- `db/migrations/012_payment_checkout_url.sql`
- `db/migrations/013_creators.sql`
- `db/migrations/014_campaigns_affiliates.sql`
- `db/migrations/015_group_deals.sql`
- `db/migrations/016_buyer_order_auth.sql`
- `db/migrations/017_payment_receipts.sql`
- `db/migrations/018_waitlist_leads.sql`
- `db/migrations/019_private_uploads.sql`
- `db/migrations/020_reviews.sql`
- `docs/NEO_CODEX_PHASE_PROMPTS.md`
- `docs/NEO_SPEC.md`
- `docs/NEO_PHASED_IMPLEMENTATION_PLAN.md`
- `docs/deep-research-report.md`
- `docs/ARCHITECTURE.md`
- `assets/ui-references/`
- `neo-ui-reference/`
- `package.json`
- `package-lock.json`
- `src/audit.ts`
- `src/admin.ts`
- `src/admin-auth.ts`
- `src/affiliates.ts`
- `src/catalog.ts`
- `src/commerce.ts`
- `src/creators.ts`
- `src/customers.ts`
- `src/db.ts`
- `src/domain.ts`
- `src/env.ts`
- `src/dev-server.ts`
- `src/disputes.ts`
- `src/group-deals.ts`
- `src/migrate.ts`
- `src/migrate-postgres.ts`
- `src/orders.ts`
- `src/observability.ts`
- `src/payments.ts`
- `src/phone.ts`
- `src/payouts.ts`
- `src/postgres-migrations.ts`
- `src/risk.ts`
- `src/reviews.ts`
- `src/shipments.ts`
- `src/uploads.ts`
- `src/web.ts`
- `src/waitlist.ts`
- `src/whatsapp.ts`
- `test/catalog.test.ts`
- `test/commerce.test.ts`
- `test/affiliates.test.ts`
- `test/creators.test.ts`
- `test/domain.test.ts`
- `test/env.test.ts`
- `test/group-deals.test.ts`
- `test/orders.test.ts`
- `test/observability.test.ts`
- `test/payments.test.ts`
- `test/postgres-migrations.test.ts`
- `test/phase1.e2e.test.ts`
- `test/phase2.e2e.test.ts`
- `test/phase3.e2e.test.ts`
- `test/phase4.e2e.test.ts`
- `test/phase5.e2e.test.ts`
- `test/phase6.e2e.test.ts`
- `test/security.test.ts`
- `test/shipments.test.ts`
- `test/web.test.ts`
- `test/whatsapp.test.ts`
- `tsconfig.json`

Current stack:

- Frontend: minimal server-rendered buyer web fallback pages
- UI reference generation: imagegen boards in `assets/ui-references/` plus generated Toolcraft app in `neo-ui-reference/`
- Backend/API: minimal Node HTTP server with `/health`, `/health/providers`, WhatsApp webhook, buyer web fallback routes, seller dashboard routes, and admin operations routes
- Database/schema: SQLite locally, with migration SQL under `db/migrations/`; Postgres migration runner exists for `POSTGRES_DATABASE_URL`, but runtime queries still use SQLite
- Auth: first-party seller magic-link sessions, admin step-up sessions, and order-scoped buyer tracking sessions exist; full buyer accounts are still pending
- Landing and waitlist: root `landing.html` is served at `GET /` with explicit optimized asset routes and shared `assets/brand/neo-logo.svg` branding. The hero is copy-only. The page renders only two edge-free WhatsApp proofs, paired directly with the matching links: the buyer screen reproduces Neo's native `Browse categories` response to `I want to buy`; the seller screen reproduces Neo's `Add product` and `View orders` response to `I want to sell a product`. This keeps progressive activation explicit without a gallery: buyers have no onboarding, while a seller begins by sending one product's photo, price, and quantity and the first action silently creates the phone-linked shop. Deeper commerce screenshots are intentionally not rendered. The page uses a flat no-glass treatment, keeps public legal links live, and sends both primary conversions directly to WhatsApp. The separate `GET /waitlist` page continues to post to the normalized, consent/source-aware `POST /waitlist` service.
- Phone normalization: `src/phone.ts` canonicalizes Nigerian WhatsApp numbers to `+234...` for waitlist and web form inputs
- Private uploads: receipt proof and dispute evidence store metadata in SQLite and files through local private storage in mock mode or MinIO-compatible object storage when `MOCK_UPLOAD_PROVIDER=false`
- Reviews: delivered/completed buyers can submit one authenticated order review; public store/product pages show verified rating summaries and recent comments
- Test catalogue: `scripts/seed-conversational-sellers.ts` drives 100 synthetic sellers and 500 product publishes through the real WhatsApp orchestration and service boundaries; 100 reusable category/product WebP photographs live under `assets/seed/catalogue/` and are served from `/assets/seed/catalogue/...` with immutable caching
- Test runner: Node `node:test`
- Linting/formatting: none
- Type checking: TypeScript
- Env management: `src/env.ts` plus `.env.example`
- Deployment: a non-root Node 24 container is defined in `Dockerfile`; Coolify should expose port 3000, use `/ready`, terminate through SIGTERM, and mount `/app/data` for the current single-instance SQLite runtime
- Git repository metadata: not initialized in this folder

## Architecture Decision

Neo should start as one TypeScript application, not separate services.

Current baseline:

- Language: TypeScript
- API style: Node HTTP routes for health, webhooks, and lightweight buyer web pages
- Persistence: Node built-in SQLite for local development and current runtime queries
- Migrations: SQL files applied to SQLite by `src/migrate.ts`; the same files can be applied to Postgres by `src/migrate-postgres.ts`
- Env validation: typed validation in `src/env.ts`
- Domain conventions: shared constants and helpers in `src/domain.ts`
- Audit service layer: `src/audit.ts`
- Commerce service layer: `src/commerce.ts`
- Catalogue/inventory service layer: `src/catalog.ts`
- Order service layer: `src/orders.ts`
- Payment service layer with provider adapters and local/test double: `src/payments.ts`
- Shipment service layer with provider adapters and local/test logistics double: `src/shipments.ts`
- Group deal service layer for lightweight threshold/deadline deal mechanics: `src/group-deals.ts`
- WhatsApp channel service layer with provider adapters, including Meta Cloud API and local/test double: `src/whatsapp.ts`
- Private upload storage helper for receipt/dispute files: `src/uploads.ts`
- Observability helper for structured JSON logs and in-process provider health counters: `src/observability.ts`
- Unit tests: Node `node:test`
- UI reference tests: Toolcraft/Vite/Playwright inside `neo-ui-reference/`

Recommended additions when the relevant phase needs them:

- Web app: Next.js App Router once server-rendered Node pages become too large to maintain comfortably
- Production database target: Postgres; schema migrations can run through `POSTGRES_DATABASE_URL`, but the current runtime query adapter is SQLite-only and `DATABASE_URL` still rejects Postgres URLs
- ORM/migrations: add only when query complexity justifies it
- Schema validation dependency: add only if env/config shape outgrows the small local validator
- Unit/integration tests: keep `node:test` until a richer runner is justified
- Browser E2E tests: Playwright when web surfaces exist
- Formatting/linting: Prettier plus ESLint

Reason: Neo needs web fallback pages, seller/admin dashboards, WhatsApp/payment/logistics webhooks, and a commerce backend. Keep this in one app until traffic or operational proof creates a real service-boundary need.

Do not build a native mobile app in this repository during MVP phases.

## UI Reference Workflow

Neo production UI still ships through the main TypeScript app. The generated Toolcraft app is a reference workspace for phase design and code, not the production web runtime.

For any UI-bearing phase or grouped UI phase:

1. Generate or update image references in `assets/ui-references/`.
2. Generate or update the coded Toolcraft reference in `neo-ui-reference/`.
3. Verify the Toolcraft reference with its own checks.
4. Port the relevant layout, component structure, copy, and state handling into the normal Neo app surface.
5. Test the parent app phase with the existing Node test stack, adding browser tests only when the production surface needs them.

The current Toolcraft reference covers catalogue, product detail, checkout, payment instruction, order tracking, dispute intake, dispute status, seller dashboard shell, catalogue studio, orders inbox, payout ledger, customer CRM, operations admin, seller trust, buyer reviews, group deal, and shared loading/empty/error/payment/shipment/delivery/dispute states.

Phase 3.4 used the Toolcraft dispute intake/status reference as the starting UI source, then implemented the actual lightweight buyer web page in `src/web.ts` with supporting service/schema/tests.

## Product Boundaries

The backend remains the source of truth for:

- users and roles
- merchants and stores
- catalogue and inventory
- orders and order items
- payments and payouts
- shipments and tracking events
- disputes and returns
- reviews and public trust summaries
- chat sessions and message events
- audit logs
- creator attribution and commissions

WhatsApp is a channel, not the state store. Payment, stock, shipment, payout, and dispute state must be read from Neo backend data, not inferred from chat messages.

Public acquisition messaging is outcome-first. `docs/NEO_OUTCOME_MESSAGING.md` is the claim gate: a current-tense marketing promise must map to an implemented, reachable, tested product path. AI/provider terminology stays out of public acquisition copy and remains available for internal product, operations, configuration, and engineering contexts where it is useful.

## Provider Strategy

All external services should enter through adapters:

- WhatsApp provider
- payment provider
- logistics provider
- AI provider
- identity/KYC provider

Each adapter should be production-shaped from the start: a typed contract, validated environment for live credentials, signature/idempotency handling where relevant, and a local/test provider double only for deterministic automated tests or explicit local development gaps.

Conversation planning uses `AI_DRAFT_PROVIDER=openai` through OpenAI's Responses API and defaults to `gpt-5.4-nano`. Its live buyer/seller smoke matrix covers all planner intents, actions, selection, clarification, Nigerian Pidgin, and guarded payment/refund behavior.

## Auth Strategy

Neo should use first-party auth when dashboard/admin phases need login:

- WhatsApp phone number remains the primary customer and seller identity anchor.
- Sellers claim dashboard access through a Neo-owned OTP/magic-link flow sent to the WhatsApp phone linked to their merchant.
- Dashboard sessions should use signed, HTTP-only cookies backed by server-side session records.
- Merchant ownership and staff permissions should be checked against Neo's commerce tables, not a hosted identity provider.
- Admin access should use first-party login with MFA or step-up verification before sensitive actions.

Do not add Clerk. Keep auth inside the existing Node app until the dashboard surface is large enough to justify a separate auth service.

## Shared Domain Conventions

`src/domain.ts` owns the shared MVP constants and pure helpers:

- roles: buyer, merchant owner, merchant staff, creator, support admin, ops admin, super admin
- merchant, store, product, and product variant statuses
- cart statuses and source channels
- order statuses from draft through completed plus terminal dispute/refund/cancel states
- payment providers and payment methods
- payment statuses
- logistics providers
- shipment statuses
- dispute statuses
- inventory ledger types
- supported currency: `NGN`
- money formatting from integer minor units
- order reference generation as `NEO-YYYYMMDD-SUFFIX`
- ISO timestamp and audit stamp helpers

Keep these values centralized. Do not scatter raw status strings through feature code.

## Persistence

Local development uses SQLite:

```sh
DATABASE_URL=file:./data/neo-dev.sqlite
npm run db:migrate
```

The Phase 1 schema includes:

- `users`
- `addresses`
- `merchants`
- `stores`
- `audit_logs`
- `products`
- `product_variants`
- `inventory_ledger`
- `carts`
- `orders`
- `order_items`
- `payments`
- `payment_webhook_events`
- `payment_receipts`
- `private_uploads`
- `payouts`
- `shipments`
- `tracking_events`
- `shipment_webhook_events`
- `chat_sessions`
- `message_events`
- `whatsapp_webhook_events`
- `return_cases`
- `seller_auth_challenges`
- `seller_sessions`
- `admin_auth_challenges`
- `admin_sessions`
- `creators`
- `campaigns`
- `campaign_products`
- `waitlist_leads`
- `affiliate_links`
- `attribution_events`

`src/audit.ts`, `src/affiliates.ts`, `src/commerce.ts`, `src/catalog.ts`, `src/creators.ts`, `src/customers.ts`, `src/orders.ts`, `src/payments.ts`, `src/payouts.ts`, `src/shipments.ts`, and `src/uploads.ts` are the access layers for these slices. `src/phone.ts` owns shared Nigerian WhatsApp phone normalization. Feature code should call service functions instead of writing SQL across the codebase.

Inventory rules currently enforced:

- products cannot be published without at least one active in-stock variant
- only published products can reserve stock
- reservation cannot exceed available stock
- stock adjustments cannot reduce stock below reserved quantity
- dispatch consumes reserved stock and can move variants/products to `out_of_stock`
- inventory ledger rows are append-only

Order rules currently enforced:

- orders can be created from published in-stock variants
- order creation reserves stock
- web checkout orders store `delivery_address_id` so later seller fulfilment can request dispatch
- order totals use integer minor units
- invalid status jumps are blocked
- seller-scoped order inbox reads are filtered by merchant ownership
- cancelling unpaid orders releases reserved stock
- order creation and status changes write audit logs

Payment rules currently enforced:

- local/test payment provider implements the same internal interface as live PSP adapters
- payment initiation links a payment to an order and moves the order to `payment_pending`
- confirmed test-provider webhooks move payment to `confirmed` and order to `paid`
- failed/expired webhooks do not mark orders paid
- duplicate provider webhook event IDs are idempotent
- authenticated buyers can submit private JPG/PNG/WEBP/PDF receipt files for open payments
- ops admins can confirm or reject receipt proof from the reconciliation queue
- receipt confirmation reuses manual reconciliation and moves eligible orders to `paid`
- payment and order state changes write audit logs

Private upload rules currently enforced:

- upload metadata lives in `private_uploads`
- `MOCK_UPLOAD_PROVIDER=true` stores local private files for tests/local fallback
- `MOCK_UPLOAD_PROVIDER=false` uses MinIO-compatible object storage configured by `MINIO_*` env values
- receipt files are limited to JPG, PNG, WEBP, or PDF; dispute evidence files are limited to supported photo/video types
- individual files are capped at 5 MB and shared POST bodies at 6 MB
- buyer readback requires an order-scoped session; admin readback requires an admin session

Payout rules currently enforced:

- merchant payout rows are created from confirmed order payments
- pending payouts wait for delivery or return review
- delivered/completed orders become eligible for payout review
- disputed/refund-review orders are held with a visible reason
- creator payout rows are created for confirmed attributed orders and use the same payout table/audit path
- creator commissions are calculated from campaign products only; percentage campaigns use basis points and fixed campaigns use integer minor units
- creator payouts stay pending through the return window, become eligible after order completion, and become held during dispute/refund review
- seller payout ledger reads are filtered by merchant ownership
- payout creation and automatic status changes write audit logs

Creator rules currently enforced:

- creator profiles link to existing users without requiring merchant ownership
- creating a creator profile adds the `creator` role to the linked user
- creator handles are normalized, validated, and unique
- creators start with `unverified` verification and `unsubmitted` payout-account state
- creator payout-account submission stores only an opaque payout account id and moves the account to `pending`
- only the creator owner or an admin can submit payout-account state for that profile
- only admins can change creator verification or payout-account review status
- creator creation and state changes write audit logs

Affiliate campaign rules currently enforced:

- merchant owners or admins can create affiliate campaigns for a merchant
- campaign products must belong to the merchant and be published with active available stock
- percentage commissions are stored as basis points and capped at 10000; fixed commissions are stored as integer minor units
- creator affiliate links store a normalized public code and relative `/r/:code` URL
- rejected or suspended creators cannot receive affiliate links
- active creator links redirect buyers to the first public campaign product and persist click attribution events
- checkout can carry a creator `ref` code and writes `orders.attribution_id` plus an `order_created` attribution event
- service-layer attribution rejects orders that do not contain a campaign product
- campaign/link creation and order attribution write audit logs

Shipment rules currently enforced:

- local/test logistics provider implements the internal logistics provider interface
- paid, accepted, preparing, and ready-for-dispatch orders can receive a shipment quote or create a shipment
- shipment creation links the order to the shipment; paid orders move to `accepted`, while later fulfilment statuses are not regressed
- tracking webhooks update shipment state and buyer-visible order state
- duplicate provider webhook event IDs are idempotent
- tracking events are stored, and shipment/order state changes write audit logs

Return/dispute rules currently enforced:

- return cases are stored in `return_cases`
- buyer issue types use the shared `DISPUTE_TYPES` constants in `src/domain.ts`
- dispute intake requires an order-scoped buyer session and still checks the submitted WhatsApp phone number against the order buyer
- evidence is stored as private upload paths in `evidence_urls_json`; uploaded files are read back only through authenticated buyer/admin routes
- opening a case marks paid or delivered orders as `disputed`
- return case creation and order status changes write audit logs

WhatsApp channel and session rules currently enforced:

- local/test WhatsApp provider implements the internal WhatsApp provider interface
- Meta WhatsApp provider implements signed inbound parsing plus outbound text and interactive message delivery through Cloud API
- live AI mode uses the OpenAI conversation planner to turn natural-language WhatsApp messages into structured backend intents before any DB write transaction starts
- duplicate inbound webhook events skip conversation planning and return the already-persisted message/session
- the model selects intent, role context, confidence, reply mode, bounded follow-up action, recommendation selection index, clarification need/question, language, and reason; backend services still execute durable actions and choose final bounded widgets. Buyer discovery preserves the model's broad-versus-specific clarification decision, then grounds it against the live in-stock catalogue: a real catalogue match proceeds to search even if the planner was overly cautious, while a broad, misspelled, or short contextual follow-up with no match opens discovery instead of becoming a literal search query.
- deterministic buyer context overrides planner uncertainty when WhatsApp supplies `context.referred_product` or the active session already has shown/selected recommendations. Neo resolves the Meta catalogue/retailer IDs to the exact synced in-stock variant, preserves it for referential quantity/attribute/delivery/image follow-ups, and asks the buyer to select a listed option when that anchor is missing. A selected product does not silently create an order: the buyer still adds the exact option and quantity to the native cart, then the existing address Flow/order boundary continues. Payment-pending context returns the selected product image when asked, while a different query with a live catalogue match starts a new search instead of repeating old payment copy.
- when native catalogue UI is unavailable, choosing a fallback recommendation stores the exact selection and sends a CTA to the server-rendered checkout. Checkout collects quantity and delivery details before stock reservation, order creation, or payment initiation. Generated unverified store placeholders are normalized to `Seller on Neo` on buyer-facing surfaces.
- WhatsApp interaction design is visual-first for bounded actions: Neo uses image previews, reply buttons, lists, or CTA URL buttons when the user can choose from known options. Prompts for genuinely unbounded input remain explicit text messages; product name, price, and stock collection is text-only so the role-aware fallback cannot attach an unrelated action menu. A final role-aware normalization guard promotes only remaining conversational string fallbacks to a buyer, seller, or neutral action menu before delivery.
- Meta Cloud API remains the provider of record. Neo's production products/SKUs are synchronized into a connected Meta Commerce Catalog, enabling native product cards when the selected SKUs have confirmed mappings. WhatsApp Flows remain the next structured-input upgrade for delivery addresses, consent-based verification, dispute intake, and similar multi-screen tasks once Meta permits publication. Twilio, 360dialog, and Gupshup can simplify BSP operations or visual Flow/catalog management, but they expose WhatsApp's same client primitives and are not required to unlock richer in-chat UI.
- signed Meta WABA callbacks without an inbound `messages` item, including delivery/status updates, are acknowledged with HTTP 200 and recorded as ignored provider events. They never enter the planner or persistence path; invalid signatures and malformed message events still fail closed.
- Current outbound widgets include payout buttons, product publish/edit buttons, buyer category/recommendation lists, native product image previews, and payment action buttons
- inbound webhooks require a verified signature before parsing or persistence
- Meta webhook challenge verification is exposed at `GET /webhooks/whatsapp`
- inbound messages create or reuse a WhatsApp chat session
- inbound messages identify or create a user by WhatsApp phone number
- inbound sessions are linked to the identified user
- basic intent labels update `role_context`, `current_intent`, and `state`
- seller activation is progressive: the first seller catalogue, order, customer, or payout action silently creates or reuses a merchant/store linked to the already-known WhatsApp phone
- the automatically created workspace uses neutral defaults and assumes delivery; later actions request only the minimum fields needed for that operation
- Neo never asks the user to register, repeat their WhatsApp phone, or provide NIN/BVN in ordinary chat; a future regulated identity check must be protected, consent-based, and provider-hosted
- publishing for an unverified shop offers optional verification without blocking the product; choosing it records an audited `pending` review request, while an 11-digit NIN/BVN sent with an identity label is redacted before the planner and before message/raw-payload persistence
- only `verified` shops receive the `✓` marker next to the shop name in catalogue image captions, recommendation lists, payment instructions, and verified group-deal replies; unverified and pending shops receive no badge
- repeat seller activation for an owner reuses the existing merchant/store
- product creation is a small WhatsApp state machine stored in `chat_sessions.metadata_json`
- product creation automatically provisions the seller workspace before drafting when one does not yet exist
- the local/test catalogue AI adapter turns seller text/photo/audio metadata into title, category, description, price, and stock. Text parsing is field-based rather than order-dependent: it accepts readable name/price/stock permutations, labelled fields, common separators and Nigerian price shorthand (`2k`, `45k`, `#45,000`), plus common or trailing stock units such as pieces and packs. Recovery copy identifies only missing fields.
- seller confirmation creates a draft product, default variant, initial inventory ledger row, and published product
- the conversational seed runner uses signed mock inbound webhook payloads and the configured live planner, but injects the mock outbound WhatsApp transport so bulk test data never sends real Meta messages; its audit verifies exact requested title, price, stock, image URL, message direction counts, variants, and initial inventory entries
- product-title extraction preserves up to 12 words and Naira shorthand only treats `N` as currency at a token boundary, preventing measurements such as `Golden 5L` from becoming a false `N5` amount
- buyer discovery searches published, active, in-stock catalogue variants through `src/catalog.ts`
- size constraints match explicit variant size attributes or whole tokens in variant names, never incidental digits inside SKUs
- colour constraints accept explicit variant data and conversational catalogue titles/descriptions, so photo-listing captions remain discoverable without a separate colour field
- broad buyer requests open a native WhatsApp category list instead of looping on a free-text product question
- buyer recommendations are limited to the top three and labeled as best value, fastest delivery, or popular where possible
- each matched product with a public image is sent as a native image preview with a short caption, followed by one compact native selection list containing variant, trust, and delivery cues
- raw product-image URLs are never printed in the recommendation body; an image delivery failure is isolated so the actionable list still reaches the buyer
- a native catalogue cart plus address Flow, or a submitted fallback web checkout, creates an order using the buyer's explicit quantity and delivery details
- order creation initiates payment through the configured provider contract and stores order/payment references in `chat_sessions.metadata_json`; recommendation selection alone does not initiate payment in production
- buyer payment instructions include the order number, exact amount, provider account details when available, reference, and payment window
- buyer order tracking accepts an order reference or current-thread order metadata, verifies the WhatsApp sender matches the order buyer, then replies with order/payment/shipment status and a native CTA to the order-scoped magic link; wrong-phone or unknown-order requests return a generic button-based recovery response without status or token details. Repeated claims within two minutes do not create or send another challenge, and every link message names its order and 15-minute expiry.
- catalogue title repair is an explicit audited maintenance boundary: `npm run catalog:repair-titles` previews published titles ending in a currency amount equal to the stored base price, and `-- --apply` removes only those exact duplicate suffixes.
- confirmed test-provider payment webhooks can send WhatsApp payment updates to the buyer and seller threads
- sellers can list order-derived customers and send one-to-one follow-ups from WhatsApp using bounded customer/template widgets
- inbound and outbound messages are stored as message events
- duplicate WhatsApp webhook event IDs are idempotent
- the HTTP server exposes `GET /webhooks/whatsapp` for Meta challenge verification and `POST /webhooks/whatsapp` for inbound messages

Production storage uses Postgres as the target architecture. Postgres schema migration readiness exists through `POSTGRES_DATABASE_URL` and `npm run db:migrate:postgres`, but the runtime query adapter is not wired yet. `npm run env:check` still rejects Postgres `DATABASE_URL` values so the app cannot accidentally pass config validation and then fail during startup. Keep the same service-level behavior covered by tests when replacing the current local SQLite adapter.

## Environment Variables

Documented in `.env.example`:

- `APP_ENV`: `local`, `test`, or `production`; defaults to `local`.
- `PUBLIC_SITE_URL`: marketing and legal origin; falls back to `APP_URL`.
- `APP_URL`: protected buyer, seller, admin, and checkout origin; defaults to `http://localhost:3000` outside production.
- `API_URL`: provider callback and service-health origin; falls back to `APP_URL`.
- `DOCS_URL`: public service-documentation origin; falls back to `APP_URL`.
- `DATABASE_URL`: local SQLite URL; defaults to `file:./data/neo-dev.sqlite` outside production.
- `POSTGRES_DATABASE_URL`: optional migration-only Postgres URL used by `npm run db:migrate:postgres` while runtime queries are still SQLite-backed.
- `MOCK_WHATSAPP_PROVIDER`: defaults to `true` outside production.
- `MOCK_PAYMENT_PROVIDER`: defaults to `true` outside production.
- `MOCK_LOGISTICS_PROVIDER`: defaults to `true` outside production.
- `MOCK_AI_PROVIDER`: defaults to `true` outside production.
- `MOCK_IDENTITY_PROVIDER`: defaults to `true` outside production.
- `MOCK_UPLOAD_PROVIDER`: defaults to `true` outside production. Set to `false` for MinIO-compatible private upload storage.
- `META_APP_ID`: Meta app identifier for dashboard/API correlation.
- `META_APP_SECRET`: app secret used to verify `x-hub-signature-256`.
- `META_BUSINESS_ID`: Meta business portfolio ID.
- `META_GRAPH_API_VERSION`: Graph API version; local dashboard setup currently uses `v25.0`.
- `META_WHATSAPP_ACCESS_TOKEN`: Cloud API access token for outbound sends.
- `META_WHATSAPP_BUSINESS_ACCOUNT_ID`: WhatsApp Business Account ID.
- `META_WHATSAPP_PHONE_NUMBER_ID`: Cloud API sender phone-number ID.
- `META_WHATSAPP_TEST_RECIPIENT_PHONE`: dashboard test recipient phone number.
- `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN`: shared token for Meta webhook challenge verification.
- `AUTH_SESSION_SECRET` and `AUTH_OTP_PEPPER`: first-party auth secrets required once dashboard/admin auth routes exist.
- `PAYSTACK_SECRET_KEY`, `PAYSTACK_WEBHOOK_SECRET`, `FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_WEBHOOK_SECRET`: payment-provider credentials when live PSP adapters are added.
- `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET`, `MINIO_REGION`: private upload storage credentials when `MOCK_UPLOAD_PROVIDER=false`.
- `PRIVATE_UPLOAD_DIR`: optional local private upload directory when `MOCK_UPLOAD_PROVIDER=true`; defaults to a temp-directory path.
- `IDENTITY_PROVIDER=paystack` uses Paystack account resolution when `MOCK_IDENTITY_PROVIDER=false`; `PAYSTACK_SECRET_KEY` is required.
- `LOGISTICS_PROVIDER=kwik`, `KWIK_API_BASE_URL`, `KWIK_CLIENT_ID`, `KWIK_CLIENT_SECRET`, and `KWIK_WEBHOOK_SECRET` configure live Kwik quote, booking, and signed tracking webhooks when `MOCK_LOGISTICS_PROVIDER=false`.
- `LOGISTICS_PROVIDER=sendbox`, `SENDBOX_API_BASE_URL`, `SENDBOX_API_KEY`, and `SENDBOX_WEBHOOK_SECRET` configure live Sendbox quote, booking, and authenticated tracking callbacks. The base URL must explicitly select staging or production. `LOGISTICS_PROVIDER=manual` is a production-safe disabled provider that rejects automated quotes/bookings and does not fall back to mock logistics while courier credentials are unavailable.
- `AI_DRAFT_PROVIDER`, `AI_DRAFT_API_KEY`, `AI_DRAFT_BASE_URL`, `AI_DRAFT_MODEL`, `OPENAI_API_KEY`: OpenAI Responses conversation-planner configuration. The API key can be supplied through `OPENAI_API_KEY` or `AI_DRAFT_API_KEY`.

Production rejects local/test provider fallbacks and requires `APP_URL` and `DATABASE_URL`. Until the runtime Postgres query adapter lands, `DATABASE_URL` must still be a SQLite `file:` URL; this is a deployment blocker, not the final production database choice.

## Domain Boundaries

Neo keeps one TypeScript process and one persistence boundary while exposing four hostnames through the deployment proxy:

- `shopwithneo.com` serves the landing page, waitlist, privacy, terms, and deletion instructions.
- `app.shopwithneo.com` is the canonical origin for protected checkout, order, seller, and admin links. Its root redirects to the public site because there is no general app dashboard home yet.
- `api.shopwithneo.com` receives signed provider callbacks and exposes health/readiness. Its root returns a small JSON service descriptor.
- `docs.shopwithneo.com` serves a public service guide; it deliberately does not expose repository docs, secrets, or unauthenticated admin APIs.

Host-aware root behavior is implemented in `src/dev-server.ts`; all existing deep routes remain reachable on the legacy root hostname during provider migration. Host-only, path-scoped cookies keep buyer, seller, and admin sessions isolated to the origin where a user authenticated. Sendbox-generated callbacks use `API_URL`; WhatsApp links, hosted-payment browser returns, and magic links continue to use `APP_URL`.

## Baseline Commands

Current commands:

```sh
npm run dev
npm run env:check
npm run db:migrate
npm run db:migrate:postgres
npm test
npm run typecheck
npm run ai:smoke:openai
npm run ai:eval:openai
npm run ai:review:conversations
npm audit --omit=dev
curl http://localhost:3000/health
```

Expected result at this phase:

- local app boots with explicit local/test provider fallbacks when live credentials are absent
- `/health` returns `ok: true`
- env validation errors are explicit
- env tests pass
- domain tests pass
- commerce integration tests pass
- catalogue/inventory integration tests pass
- order integration tests pass
- payment integration and idempotency tests pass
- shipment quote/create and tracking idempotency tests pass
- WhatsApp provider contract, inbound/outbound persistence, webhook idempotency, and invalid-signature tests pass
- OpenAI conversation planner structured multi-intent request/parse, state preservation, confidence recovery, confirmation, and retry tests pass
- redacted conversation failure cases, clustering, processing-failure persistence, and pending post-conversation reviewer tests pass
- WhatsApp user identification, same-phone session resume, and role context change tests pass
- WhatsApp seller registration partial recovery, completion, and idempotency tests pass
- WhatsApp product creation registration guard, draft confirmation, validation retry, media metadata, and publish tests pass
- WhatsApp buyer discovery search, recommendation labels, richer recommendation cues, order creation, payment instructions, payment confirmation notification, and no unpublished/out-of-stock recommendation tests pass
- WhatsApp buyer order tracking status, secure-link creation, and wrong-phone privacy tests pass
- WhatsApp seller order processing and payout lookup intent/flow tests pass
- WhatsApp customer follow-up flow tests pass
- buyer web checkout and order tracking tests pass
- seller waitlist render, capture, duplicate, and invalid-phone tests pass
- shared phone normalization tests pass for local-format checkout, buyer order claim, dispute submission, seller claim, and admin claim inputs
- buyer web dispute/return intake tests pass
- Phase 3 buyer web fallback E2E test passes from product link through dispute submission
- seller dashboard catalogue studio tests pass for authenticated product create/edit/publish and stock adjustment
- seller customer CRM tests pass for segmentation, ownership, authenticated follow-up send, and the Meta provider route when the local/test WhatsApp fallback is disabled
- admin dashboard tests pass for role-gated step-up access, authenticated core-record search, and merchant verification decisions
- Phase 1 backend E2E test passes from buyer creation through completed order
- Phase 4 seller dashboard E2E test passes through login, catalogue, order processing, payout visibility, and customer follow-up
- Phase 5 operations E2E test passes through admin step-up, merchant verification, payment reconciliation, dispute resolution, risk-held payout, and a normal eligible-payout path
- creator profile tests pass for creation, user-role linking, payout-account review state, audits, and permission checks
- affiliate campaign tests pass for commission validation, merchant product scoping, creator code generation, click tracking, order attribution, creator payout calculation, dispute holds, and completion eligibility
- buyer web tests pass for `/r/:code` creator referral redirects into checkout and attributed order creation
- SQLite migration is idempotent
- typecheck passes
- production dependency audit has no known vulnerabilities
- no existing lint command

## Documentation Location

Neo-specific documentation lives in `docs/`.

The current source-of-truth order is:

1. `docs/NEO_CODEX_PHASE_PROMPTS.md`
2. `docs/NEO_SPEC.md`
3. `docs/NEO_PHASED_IMPLEMENTATION_PLAN.md`
4. `docs/deep-research-report.md`
5. `docs/ARCHITECTURE.md`
6. `AGENTS.md`

UI reference artifacts are supporting sources:

- `assets/ui-references/` for imagegen boards
- `neo-ui-reference/` for generated Toolcraft code references

They guide UI implementation but do not replace the parent app phase docs or acceptance criteria.

## Completed Phase 2.1 Decisions

Micro-phase 2.1 added the WhatsApp channel baseline:

- `src/whatsapp.ts`
- `db/migrations/006_whatsapp_channel.sql`
- `test/whatsapp.test.ts`
- `GET /webhooks/whatsapp` for Meta challenge verification
- `POST /webhooks/whatsapp` for inbound messages

This slice deliberately stops at channel ingestion/persistence. It does not identify users, route intents, register sellers, create products, search catalogue, create WhatsApp orders, or send payment notifications.

## Completed Phase 2.2 Decisions

Micro-phase 2.2 added the smallest user/session baseline:

- `findUserByPhoneNumber` in `src/commerce.ts`
- session intent state in `src/whatsapp.ts`; current natural-language routing is handled by the LLM conversation planner
- inbound user identification by phone number
- session-user linking
- role context updates for buyer vs seller intent
- `current_intent` and `state` updates on inbound messages
- session/user resume for repeated messages from the same phone number

This slice deliberately stops at labeling and state tracking. It does not collect onboarding fields, create merchants/stores, create products, search catalogue, create WhatsApp orders, or send payment notifications.

## Completed Phase 2.3 Decisions

Micro-phase 2.3 added the smallest seller-registration baseline:

- seller onboarding state in `chat_sessions.metadata_json`
- business name/category/pickup-area/payout-intent capture
- outbound onboarding prompts through the local/test WhatsApp provider
- merchant/store creation after required fields are collected
- repeated registration reuses the existing merchant/store
- pickup area and payout intent are retained in merchant description for now because there is no payout-account or pickup-address flow yet

This slice deliberately stops at merchant/store setup. It does not create products, search catalogue, create WhatsApp orders, or send payment notifications.

## Completed Phase 2.4 Decisions

Micro-phase 2.4 added the smallest product-creation baseline:

- product creation state in `chat_sessions.metadata_json`
- local/test catalogue AI adapter in `src/whatsapp.ts`
- text/photo/audio metadata intake through inbound WhatsApp events
- registered-seller guard before product drafting
- seller draft confirmation before publish
- product, default variant, and initial stock creation through `src/catalog.ts`
- product publish through the existing catalogue lifecycle

This slice deliberately stops at product publishing. It does not search catalogue, recommend products to buyers, create WhatsApp orders, or send payment notifications.

## Completed Phase 2.5 Decisions

Micro-phase 2.5 added the smallest buyer-discovery baseline:

- `searchPublishedProducts` in `src/catalog.ts`
- buyer discovery state in `chat_sessions.metadata_json`
- top-three WhatsApp recommendations from published, active, in-stock variants only
- simple labels for best value, fastest delivery, and popular fallback
- buyer numeric selection state for a recommended product/variant

The audit follow-up expanded `searchPublishedProducts` without adding a new dependency or migration. It parses simple buyer constraints from free text: color, `size ...`, budget/price ceilings, verified-seller preference, and delivery/location words through existing product/store/merchant copy. Product relevance now requires a normalized whole-word/stem match against product, category, description, or variant data; store, merchant, delivery, and location copy can improve ranking but cannot make an unrelated product eligible. Budget phrases and conversational filler are removed before relevance scoring, preventing collisions such as `less` matching `wireless`. A committed multi-category query matrix plus a native Meta product-list integration test cover conversational and budget variants. This is still deterministic in-memory ranking; add SQLite FTS or a semantic/vector search layer only when catalogue size or query quality proves the need.

This slice deliberately stops at selection. It does not create orders, send payment instructions, or notify on payment confirmation.

## Completed Phase 2.6 Decisions

Micro-phase 2.6 added the smallest WhatsApp order/payment baseline:

- buyer numeric selection creates an order through `src/orders.ts`
- order creation reserves one unit of the selected variant
- payment initiation uses the existing local/test payment provider in `src/payments.ts`
- WhatsApp payment instructions are persisted as outbound message events
- `processWhatsAppPaymentWebhook` wraps the existing payment webhook processor and sends one buyer confirmation message for new confirmed payments
- duplicate test-provider payment webhooks do not send duplicate WhatsApp confirmations
- `runInTransaction` in `src/db.ts` lets service transactions compose inside the WhatsApp webhook transaction

This slice deliberately stops at buyer payment confirmation. It does not build public web checkout, live PSP integrations, seller-side payment notifications, shipments from WhatsApp, payouts, disputes, or full web UI.

## Completed Phase 2 Phase-Level E2E

The Phase 2 phase-level E2E added:

- `test/phase2.e2e.test.ts`
- one complete WhatsApp flow covering seller registration, product publishing, buyer discovery, order creation, payment confirmation, and buyer/seller updates
- a seller paid-order WhatsApp update from `processWhatsAppPaymentWebhook`

Duplicate test-provider payment webhooks still return without sending duplicate WhatsApp updates.

## Completed Phase 3.1 Decisions

Micro-phase 3.1 added the first buyer web fallback surface:

- public catalogue and product page data helpers in `src/catalog.ts`
- server-rendered mobile-first HTML in `src/web.ts`
- `GET /stores/:slug`
- `GET /stores/:slug/products/:productId`
- web route wiring through `createAppServer` in `src/dev-server.ts`
- tests in `test/web.test.ts`

The pages show published, active, in-stock products only and include seller trust signals, price, stock, delivery estimate, return terms, "Continue in WhatsApp", and "Order now".

This slice deliberately keeps the web stack inside the existing Node app. It does not add checkout, payment pages, order tracking pages, disputes, auth, Next.js, live PSP integrations, or native mobile.

## Completed Phase 3.2 Decisions

Micro-phase 3.2 added structured web checkout:

- `GET /stores/:slug/products/:productId/checkout`
- `POST /stores/:slug/products/:productId/checkout`
- checkout rendering and submit handling in `src/web.ts`
- POST checkout creates/reuses a buyer user, stores a delivery address, validates and reserves the requested quantity, creates the order, and initiates payment through the configured provider contract
- checkout confirmation renders order number, transfer amount, provider bank/account details when available, payment reference, tracking link, and WhatsApp handoff
- tests in `test/web.test.ts`

The checkout slice reuses existing `users`, `addresses`, `orders`, `order_items`, `payments`, and inventory reservation tables. It does not add a migration.

This checkout slice deliberately stops before shipment booking, disputes, auth, live PSP integrations, or native mobile.

## Completed Phase 3.3 Decisions

Micro-phase 3.3 added buyer order tracking:

- `GET /orders/:orderNumber`
- `db/migrations/016_buyer_order_auth.sql` later added order-scoped buyer magic-link sessions for this route
- `getOrderByNumber` in `src/orders.ts`
- order tracking read/render helpers in `src/web.ts`
- checkout confirmation now links to the tracking page
- tracking pages show order reference, payment status, order total, shipment tracking number/link, shipment milestones when present, and a WhatsApp support path
- tests in `test/web.test.ts`

The tracking slice reuses existing `orders`, `payments`, `shipments`, and `tracking_events` tables. It does not add a migration.

This slice deliberately stopped before dispute/return intake, shipment booking from the web, live PSP/logistics integrations, or native mobile. Phase 7.2 later replaced public order-number lookup with order-scoped buyer WhatsApp magic-link access.

## Completed Phase 3.4 Decisions

Micro-phase 3.4 added buyer dispute/return intake:

- `db/migrations/007_return_cases.sql`
- `src/disputes.ts`
- `GET /orders/:orderNumber/dispute`
- `POST /orders/:orderNumber/dispute`
- dispute intake/status rendering in `src/web.ts`
- tests in `test/web.test.ts`

The page uses the already-generated Toolcraft dispute intake/status reference. Buyers select an issue type, enter their WhatsApp phone, explain the issue, and attach a photo/video evidence file. Phase 7.2 later protected dispute pages behind the same order-scoped buyer WhatsApp magic-link session and replaced URL placeholders with private upload storage; dispute submit still checks the submitted WhatsApp phone against the order buyer.

This slice deliberately stops before full buyer accounts, automated refunds, and external notifications. Later phases added private upload storage plus seller/admin dispute queues. Return case creation is auditable and marks paid or delivered orders as disputed.

## Completed Phase 3 Phase-Level E2E

The Phase 3 phase-level E2E added:

- `test/phase3.e2e.test.ts`
- one buyer web fallback flow covering product link, checkout, test-provider payment confirmation, tracking page, test-provider shipment delivery update, dispute page, and private evidence submission

This completes Phase 3.

## Phase 4.1 Seller Dashboard Shell

The seller dashboard shell added the smallest first-party seller access path:

- `db/migrations/008_seller_dashboard_auth.sql`
- `src/seller-auth.ts`
- `GET /seller`
- `GET/POST /seller/claim`
- `GET /seller/verify?token=...`
- seller dashboard rendering in `src/web.ts`
- seller dashboard access and permission tests in `test/web.test.ts`

Sellers claim access with the WhatsApp phone already linked to their merchant. The claim route creates a short-lived magic-link challenge, sends the link through the configured WhatsApp provider, and tests use the local/test WhatsApp provider. Verification consumes the challenge, creates a server-side `seller_sessions` row, and sets a signed HTTP-only cookie. The protected dashboard checks the session and merchant ownership before showing merchant/store data.

The shell shows sidebar navigation, onboarding checklist progress, merchant verification state, WhatsApp connection, catalogue summary, and payout setup state. This slice deliberately stops before catalogue editing, order inbox actions, payout ledger, CRM, staff roles, admin auth, or buyer auth.

## Phase 4.2 Seller Catalogue Studio

The seller catalogue studio added product and inventory management inside the protected seller dashboard:

- `GET /seller/catalogue`
- `POST /seller/catalogue`
- `assets/ui-references/neo-catalogue-studio.svg`
- `neo-ui-reference` catalogue-studio reference page
- seller-scoped catalogue helpers in `src/catalog.ts`
- seller catalogue rendering and submit handling in `src/web.ts`
- catalogue service and web route tests in `test/catalog.test.ts` and `test/web.test.ts`

Sellers can list all products for their store, create a draft or published product with one default variant, edit title/category/description/price/SKU/variant name, adjust available stock through the existing inventory ledger, and publish or hide products. All dashboard writes reuse the Phase 4.1 signed seller session and enforce store ownership before product or variant mutation.

The AI suggestion panel is deterministic local/test AI only in this slice. It renders fixed guidance and stores `ai_generated_fields_json` with `provider: "mock"` and `source: "seller_dashboard"` on create/edit. This phase does not add live AI, real media upload, multi-variant bulk editing, order inbox actions, payout ledger, CRM, staff roles, admin auth, or buyer auth.

## Phase 4.3 Seller Orders Inbox

The seller orders inbox added daily fulfilment operations inside the protected seller dashboard:

- `db/migrations/009_order_delivery_address.sql`
- `GET /seller/orders`
- `GET /seller/orders/:orderNumber`
- `POST /seller/orders/:orderNumber`
- `assets/ui-references/neo-orders-inbox.svg`
- `neo-ui-reference` orders-inbox reference page
- seller-scoped order listing and detail helpers in `src/orders.ts`
- seller order rendering and submit handling in `src/web.ts`
- seller order route, permission, transition, and HTTP tests in `test/web.test.ts`

Web checkout now writes the buyer delivery address onto the order as `delivery_address_id`, allowing dashboard fulfilment to request local/test dispatch later without guessing the address. WhatsApp-created orders can still leave this field empty until a WhatsApp address capture flow exists.

Sellers can filter orders by status, open an order detail page, see payment and shipment state, confirm stock for paid orders, mark orders preparing, mark orders ready for dispatch, and request local/test dispatch once ready. All reads and writes reuse the Phase 4.1 signed seller session and merchant ownership guard.

Shipment creation now links shipments to orders without regressing later fulfilment states. A paid order booked directly still advances to `accepted`; an order already marked `ready_for_dispatch` remains ready while gaining its shipment link.

This phase does not implement CRM, staff roles, seller/admin dispute queues, live logistics adapters, buyer auth, WhatsApp address capture, or admin tooling.

## Phase 4.4 Seller Payout Ledger

The seller payout ledger added read-only payout visibility inside the protected seller dashboard:

- `db/migrations/010_payouts.sql`
- `src/payouts.ts`
- `GET /seller/payouts`
- `assets/ui-references/neo-payout-ledger.svg`
- `neo-ui-reference` payout-ledger reference page
- seller payout rendering in `src/web.ts`
- payout visibility, ownership, and HTTP tests in `test/web.test.ts`

Confirmed order payments create merchant payout rows. Paid-but-undelivered orders are `pending`, delivered/completed orders are `eligible`, and disputed or refund-review orders are `held` with a reason. Existing `processing`, `paid`, and `failed` payout rows are displayed but not overwritten by the automatic status sync.

The dashboard shows pending, eligible, paid, and held totals, links every payout back to its order, and explicitly avoids payout account changes until a verification workflow exists. All reads reuse the Phase 4.1 signed seller session and merchant ownership guard.

This phase does not implement transfer execution, payout account changes, live PSP payout adapters, reserve rules, creator payouts, CRM, staff roles, admin auth, or seller/admin dispute queues.

## Phase 4.5 Seller Customer CRM and Follow-Ups

The seller customer CRM added order-derived buyer follow-ups inside the protected seller dashboard:

- `src/customers.ts`
- `GET /seller/customers`
- `POST /seller/customers`
- `assets/ui-references/neo-customer-crm.svg`
- `neo-ui-reference` customer-CRM reference page
- customer CRM rendering and submit handling in `src/web.ts`
- customer segmentation, merchant ownership, and HTTP follow-up tests in `test/web.test.ts`

Customers are derived from existing merchant orders, so this slice does not add a CRM table. The dashboard shows buyer name/phone, recent order history, totals, unpaid/repeat/inactive segment filters, and server-generated follow-up drafts. Posting a follow-up validates that the buyer is linked to the seller through that seller's orders, then sends through the configured WhatsApp provider and persists an outbound `message_events` row. Tests still use the local/test provider by default, but the HTTP route is covered with Meta WhatsApp when `MOCK_WHATSAPP_PROVIDER=false`.

This phase does not implement saved campaigns, broadcast lists, staff roles, buyer opt-out preferences, live WhatsApp templates, analytics, or admin tooling.

## WhatsApp Seller Order Processing

The WhatsApp seller order flow moves daily fulfilment actions into the agent surface:

- `src/seller-orders.ts`
- seller-order intent routing and state handling in `src/whatsapp.ts`
- shared dashboard submit handling in `src/web.ts`
- seller-order WhatsApp tests in `test/whatsapp.test.ts`

Sellers can ask for orders through WhatsApp, receive an interactive list of actionable paid/fulfilment orders, select an order, and use guided buttons for the next valid action. The shared seller-order service currently supports confirm stock, mark preparing, mark ready, and request dispatch. Dispatch is only exposed when the merchant has a pickup address and the order has a buyer delivery address; otherwise the seller receives unblock guidance in WhatsApp instead of a failing action button.

The dashboard and WhatsApp now share the same seller-order transition rules. Shipment creation uses `runInTransaction` so shipment writes compose with callers that already own a transaction.

This slice does not implement WhatsApp customer follow-up, WhatsApp address capture, or live logistics dispatch.

## WhatsApp Seller Payout Lookup

The WhatsApp seller payout lookup flow moves read-only payout visibility into the agent surface:

- seller-payout intent routing and reply handling in `src/whatsapp.ts`
- payout ledger source of truth in `src/payouts.ts`
- seller-payout WhatsApp tests in `test/whatsapp.test.ts`

Sellers can ask for payouts through WhatsApp and receive current ledger totals for pending, eligible, held, processing, paid, and failed payouts plus up to five recent order-linked payout rows. The flow reuses `payoutLedgerForMerchant`, so confirmed payments create/sync payout rows through the same service used by the seller dashboard.

This slice is read-only. It does not implement WhatsApp customer follow-up, payout account changes, transfer execution, WhatsApp address capture, or live logistics dispatch.

## Phase 4 Phase-Level Seller Dashboard E2E

The Phase 4 gate is implemented in `test/phase4.e2e.test.ts`.

It runs through the protected seller dashboard over the real HTTP routes: seller magic-link login, current onboarding checklist progress, catalogue product creation and publishing, buyer checkout, payment confirmation through the test provider path, seller order processing through dispatch request, payout ledger visibility, and customer follow-up send through the configured test WhatsApp provider.

The phase fixture reaches 4 of 5 because it does not submit a payout account. Real sellers can now complete that checklist item through `/seller/payout-account`, while the Phase 4.4 ledger continues to show order-linked payout state.

This completes Phase 4.

## Phase 5.1 Admin Dashboard and RBAC

The admin dashboard added the smallest first-party operations access path:

- `db/migrations/011_admin_auth.sql`
- `src/admin-auth.ts`
- `src/admin.ts`
- `GET /admin`
- `GET/POST /admin/claim`
- `GET /admin/verify?token=...`
- `assets/ui-references/neo-operations-admin.svg`
- `neo-ui-reference` operations-admin reference page
- admin dashboard rendering and route handling in `src/web.ts`
- admin permission and HTTP search tests in `test/web.test.ts`

Admins claim access with a WhatsApp phone linked to an existing user that has `support_admin`, `ops_admin`, or `super_admin`. The claim route creates a short-lived step-up link, sends it through the configured WhatsApp provider, consumes it on verification, creates a server-side `admin_sessions` row, and sets a signed HTTP-only cookie.

The dashboard is read-only in this slice. It shows system totals and searches merchants, orders, payments, shipments, and audit logs without exposing write actions. This keeps verification decisions, payment reconciliation, dispute operations, risk rules, and payout holds for their documented Phase 5 micro-phases.

## Phase 5.2 Merchant Verification Queue

The merchant verification queue added admin-scoped verification decisions inside the protected operations dashboard:

- `GET /admin/verification`
- `POST /admin/verification`
- updated operations-admin UI reference under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`
- verification queue read model and decision helpers in `src/admin.ts`
- admin queue rendering and submit handling in `src/web.ts`
- verification transition and HTTP tests in `test/commerce.test.ts` and `test/web.test.ts`

Admins reuse the Phase 5.1 step-up session and can approve, reject, or suspend non-verified merchants. Each decision accepts a note, updates the existing `merchants.verification_status`, records an audit log through the existing merchant verification helper, and sends the merchant a WhatsApp notification through the configured provider.

This slice deliberately stores decision notes in the audit snapshot instead of adding a separate review table. Add a dedicated verification-review table only when Neo needs structured reviewer history, attachments, or multi-step evidence review.

## Phase 5.3 Payment Reconciliation Admin

The payment reconciliation slice added admin-scoped manual payment resolution inside the protected operations dashboard:

- `GET /admin/reconciliation`
- `POST /admin/reconciliation`
- updated operations-admin UI reference under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`
- reconciliation queue read model in `src/admin.ts`
- manual reconciliation guardrails and writes in `src/payments.ts`
- admin reconciliation rendering and submit handling in `src/web.ts`
- guardrail, service, and authenticated HTTP reconciliation tests in `test/payments.test.ts` and `test/web.test.ts`

Admins reuse the Phase 5.1 step-up session. The queue lists initiated, pending, failed, and expired payments with order, merchant, buyer, provider, and reference context. Manual actions require a reason and write `payment.reconciled_by_admin` audit logs with that reason.

Manual reconciliation intentionally does not loosen provider webhook transition rules. Provider webhooks still cannot move failed payments back to confirmed, while an admin can repair failed or expired payment states only when the order is still awaiting payment or payment pending. Confirming a payment moves the order to `paid` and records the order status change with the same admin actor. Failed manual decisions keep the order in payment-pending state for later support handling.

Phase 7.2 later added `payment_receipts` plus private upload storage for buyer-submitted payment proof. Buyers submit a private receipt file from the protected order-tracking page, and ops admins review the latest receipt in the existing reconciliation queue. Confirming a receipt reuses manual reconciliation; rejecting it leaves the payment open and allows the buyer to submit replacement proof.

## Phase 5.4 Dispute Centre

The admin dispute centre added human-reviewed return-case resolution inside the protected operations dashboard:

- `GET /admin/disputes`
- `POST /admin/disputes`
- updated operations-admin UI reference under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`
- dispute queue read model in `src/admin.ts`
- return-case transition guardrails and resolution writes in `src/disputes.ts`
- admin dispute rendering, submit handling, and buyer/seller WhatsApp notifications in `src/web.ts`
- transition, permission, authenticated HTTP resolution, notification, and audit tests in `test/web.test.ts`

Admins reuse the Phase 5.1 step-up session. The queue shows order, buyer, merchant, issue type, buyer claim, evidence file links, merchant response, resolution, and case status. Admin actions currently support requesting seller response, approving, rejecting, or escalating the case with a required resolution note.

Dispute decisions write `return_case.status_changed` audit logs and notify both buyer and merchant through the configured WhatsApp provider. This slice deliberately does not add seller-entered dispute responses, automated refunds, payout release/hold rules, risk scoring, buyer auth, or PSP refund execution.

## Phase 5.5 Risk Flags And Payout Holds

The risk slice added deterministic merchant risk rules and payout holds inside the existing operations and payout-ledger surfaces:

- `src/risk.ts` basic risk rule engine
- `GET /admin/risk`
- updated operations-admin UI reference under `assets/ui-references/neo-operations-admin.svg` and `neo-ui-reference/`
- admin risk read model in `src/admin.ts`
- admin risk and seller payout-hold rendering in `src/web.ts`
- payout hold integration in `src/payouts.ts`
- pure rule, payout hold, and authenticated admin risk tests in `test/web.test.ts`

Rules currently flag merchant status review, non-verified merchants, repeated open disputes, paid refund/cancellation review, failed or expired payment clusters, and recent order spikes. Non-verified merchants, inactive merchant status, repeated disputes, and paid refund review can hold payouts. Failed/expired payment clusters and order spikes are monitor-only flags so normal merchants are not blocked just because they need operator visibility.

Payout holds reuse the existing seller payout ledger sync-on-read path. This avoids a background risk job until the app needs persistent risk-event history, reviewer assignment, SLA tracking, or risk-model versioning. Seller payout pages and WhatsApp seller payout lookup show hold reasons when merchant-level risk blocks payout release, and the admin risk page shows the same flags for operators.

## Phase 5 Phase-Level Operations E2E

The Phase 5 gate is implemented in `test/phase5.e2e.test.ts`.

It runs through the existing admin HTTP routes and service provider boundaries: admin step-up login, merchant verification approval, a failed payment webhook repaired by manual reconciliation, buyer dispute intake, admin dispute resolution with captured merchant response, a dispute-held payout, a risk-held payout for a still-pending merchant, and a normal verified delivered order becoming payout-eligible.

This completes Phase 5 without adding new admin surfaces.

## Phase 6.1 Creator Profiles And Payout Accounts

The creator foundation slice added creator identity and payout-account review state without launching campaigns or attribution:

- `db/migrations/013_creators.sql`
- `src/creators.ts`
- creator status constants in `src/domain.ts`
- creator integration tests in `test/creators.test.ts`

Creator profiles link one-to-one to existing users, can be created without a merchant/store, normalize unique public handles, add the `creator` role to the user, and start as `unverified` with an `unsubmitted` payout account. Payout-account submission stores only an opaque provider/account id and moves the creator to `pending`; admin review can mark creator verification and payout-account status separately.

This slice deliberately does not add campaign tables, affiliate links, attribution events, commission calculations, group deals, creator dashboard UI, or payout transfer execution.

## Phase 6.2 Campaigns And Affiliate Links

The affiliate campaign slice added the first creator-growth loop without calculating creator payouts:

- `db/migrations/014_campaigns_affiliates.sql`
- `src/affiliates.ts`
- campaign, link, and attribution status constants in `src/domain.ts`
- campaign/link/attribution tests in `test/affiliates.test.ts`
- `/r/:code` referral redirect and checkout attribution wiring in `src/web.ts`

Merchants can create campaigns for selected published in-stock products, set a percentage or fixed commission value for later payout calculation, and generate normalized creator codes/links. Creator links currently use a relative `/r/:code` URL; opening one records a click event and redirects to the first public campaign product with `?ref=code`.

Web checkout carries the referral code through the product and checkout pages. When a buyer creates an order through that code, Neo sets `orders.attribution_id` to the affiliate link id, records an `order_created` attribution event, and writes a `creator_order_attributed` audit log. The attribution service rejects mismatched orders so a link can only attribute orders containing products from that campaign.

This slice deliberately does not add commission calculation, creator payout rows, dispute/return impact on commissions, campaign dashboards, creator approval workflows, broadcast campaigns, or group-deal mechanics.

## Phase 6.3 Creator Payout Calculations

The creator payout slice added commission calculation and auditable creator payout rows without adding transfer execution or creator dashboard UI:

- creator payout helpers in `src/payouts.ts`
- commission calculation from attributed campaign products
- creator payout sync for confirmed attributed orders using the existing `payouts` table
- tests in `test/affiliates.test.ts`

Creator commission calculation reads the order's affiliate link, campaign products, and stored commission terms. Percentage campaigns use basis points against matching campaign-product line totals; fixed campaigns use the configured integer minor-unit amount. Orders without a matching campaign product are rejected before payout calculation.

Creator payout rows use `recipient_type = 'creator'`, the creator id from the affiliate link, the confirmed payment id, and the attributed order id. New rows write `payout.created`; status changes write `payout.status_changed`. Payouts stay `pending` after payment confirmation while the return window is open, move to `eligible` only after the order reaches `completed`, and move to `held` when a return case or refund/dispute order state exists.

This slice deliberately does not add group deals, payout transfer execution, creator dashboard UI, campaign approval workflows, or automatic background payout jobs.

## Phase 6.4 Group-Deal Lite

The group-deal slice added simple product group deals without implementing full marketplace group-buy mechanics:

- `db/migrations/015_group_deals.sql`
- `src/group-deals.ts`
- group-deal status constants in `src/domain.ts`
- public `GET /deals/:code` and `POST /deals/:code` buyer web routes in `src/web.ts`
- focused threshold, deadline, conversion, success, and expiry tests in `test/group-deals.test.ts`

Group deals are attached to one published in-stock product variant. They store a normalized public code, buyer threshold, regular price snapshot, discounted price, currency, deadline, and active/successful/expired/cancelled state. Buyers join through the lightweight web page with their WhatsApp phone and delivery address. Joining is idempotent by buyer within the same deal.

When the joined buyer count reaches the threshold, Neo marks the deal successful and creates one awaiting-payment order per participant at the group price by applying the discount through the existing order service. This reserves inventory through the normal inventory ledger path. Active deals expire on read after their deadline, so the public page and POST path cannot accept late buyers without a background job.

Group deal creation, joining, completion, and expiry write audit logs. The UI reuses the existing group-deal Toolcraft reference and ports the progress/share/success/expiry states into the parent server-rendered buyer web surface.

This slice deliberately does not add seller dashboard group-deal creation UI, group payment collection, payment initiation for group-created orders, WhatsApp group-deal routing, Pinduoduo-style social mechanics, team chat, dynamic pricing tiers, or automatic background expiry jobs.

## Phase 6 Phase-Level Growth E2E

The Phase 6 gate is implemented in `test/phase6.e2e.test.ts`.

It runs through the existing HTTP and service boundaries for the growth loops: merchant campaign creation, creator link redirect, buyer checkout with referral attribution, mock payment confirmation, creator payout creation and eligibility after order completion, public group deal success through `/deals/:code`, and group deal expiry with rejected late joins.

This completes Phase 6 without adding new product surfaces.

## Production Env Readiness Decisions

The production-readiness env slice added the local boundary needed for real provider adapters:

- `/Users/Abdul/Desktop/code/neo/.env` was copied into this repo's untracked `.env`
- `src/env.ts` loads local `.env` automatically and lets shell env override file values
- `.env.example` documents copied public old-app values and server-only live provider names without real values
- `RUN_LIVE_INTEGRATION_TESTS` gates tests that can touch real systems
- the env check reports missing local live secret names without printing values
- `MOCK_WHATSAPP_PROVIDER=false` requires the Meta WhatsApp app secret, access token, WABA ID, phone-number ID, and webhook verify token

The old Neo Supabase project can list secret names, but it cannot read secret values back into local `.env`. Supabase was only a secret-discovery side path; production persistence target remains Postgres.

## Live WhatsApp Readiness

The live WhatsApp slice added:

- Meta WhatsApp Cloud API provider in `src/whatsapp.ts`
- env-based provider creation through `createMetaWhatsAppProviderFromEnv`
- `x-hub-signature-256` verification with `META_APP_SECRET`
- Cloud API inbound payload parsing from `entry[].changes[].value.messages[]`
- outbound text and interactive message delivery through `POST https://graph.facebook.com/{version}/{phone-number-id}/messages`
- dev-server provider selection through `MOCK_WHATSAPP_PROVIDER`
- Meta challenge verification through `GET /webhooks/whatsapp`
- tests for Meta inbound parsing, outbound request shape, and webhook challenge verification

Local `.env` now contains the Meta dashboard values and a generated webhook verify token. Meta dashboard webhook configuration still needs a public HTTPS callback URL. Logistics, live catalogue drafting, identity, and payout-transfer live adapters are still pending.

A local public HTTPS tunnel has been verified against `GET /webhooks/whatsapp` for Meta challenge handling. The stored Meta WhatsApp access token is expired, so live outbound sends and WABA subscription calls require refreshing `META_WHATSAPP_ACCESS_TOKEN` before the live WhatsApp path is fully usable.

## LLM Conversation Planning

The conversation-planning slice added natural-language intent selection before WhatsApp state-machine routing:

- `ConversationPlanner` provider boundary in `src/whatsapp.ts`
- OpenAI structured-output provider through `createOpenAiConversationPlanner`
- dev-server wiring through `createConversationPlannerFromEnv`
- live AI env guard requiring `OPENAI_API_KEY` or `AI_DRAFT_API_KEY`
- tests for OpenAI request shape, parsed multi-intent output, state preservation, confidence recovery, confirmation safety, transient retry, natural recommendation selection, and group-deal follow-up

The planner remains an interpretation boundary, not a commerce authority. Its strict output now includes one primary route plus multiple semantic intents, extracted product/cart/delivery entities, allowlisted proposed state changes, required backend tools, missing information, confirmation requirements, and a response plan. `src/conversation-state.ts` validates and merges those proposals into `chat_sessions.metadata_json.commerceState`, which preserves buyer constraints, active products, requested variants, cart items, active goals, unresolved questions, and the last confirmed action. Prices, inventory, delivery promises, seller verification, payment, order, refund, and permission facts still come only from deterministic service modules. Low-confidence structured decisions preserve existing commerce facts and ask one targeted question; consequential actions require explicit current-message or deterministic cart/Flow confirmation. Compound turns can change colour and add delivery/trust questions without dropping an established size or quantity. Different requested sizes remain separate requested variants and cannot bypass the current single-product order boundary.

`db/migrations/024_conversation_decisions.sql` makes every interpreted turn reproducible through `conversation_decisions`, including the model response ID, decision, previous/next commerce state, tool requirements/results, confirmation status, and failure flags. `conversation_failures` records automatic low-confidence, repetition, correction, escalation, missing-tool, unsafe-action, and state-loss signals. `conversation_processing_failures` survives a rolled-back message transaction so actual provider/tool exceptions remain reviewable without preventing webhook retry. `conversation_quality_reviews` stores a separate reviewer's labels, first failure point, suggested regression case, and proposed prompt change with `pending` status. `npm run ai:review:conversations` reviews only redacted flagged turns; it never deploys or rewrites production behavior.

Planner output is constrained to `en-NG`; Neo understands Pidgin, typos, and shorthand but replies in concise Nigerian English. Safe model-written clarification copy is used when it contains one concise English question; unsafe, compound, Pidgin, phone/email, language, identity-number, or pickup questions fall back to backend copy. The latest explicit intent wins over an incompatible active flow, while active-session context lets the planner distinguish short generic follow-ups from concrete product/category/filter replies. The deterministic catalogue service supplies a second grounding signal, and broad or misspelled shopping language with no product match opens the native category list. Incomplete workflows stop driving routing after 30 minutes, while the commerce snapshot remains available for a safe future resume. Greetings and capability questions return one fixed neutral orientation. Planning happens before the SQLite write transaction, and duplicate inbound webhook events return the already-persisted message/session without calling the model again.

Planner reliability is evaluated by the small 18-scenario smoke matrix and the generated 443-case live corpus in `scripts/conversation-eval-corpus.ts`. The corpus adds three compound-commerce cases for colour plus delivery/trust, availability plus delivery, and two quantities across different sizes. Those three cases passed live on 14 July 2026. The last complete broad baseline remains 440/440; a same-day 443-case rerun returned 208 successes before the configured OpenAI project exhausted its current quota, with no semantic failure observed before the quota error. `npm run ai:eval:openai` now defaults to concurrency 2 to respect the larger schema's token-per-minute demand. Transient 408/409/429/5xx planner responses receive bounded retry, while quota/billing 429s fail fast. The runner writes the full input, expectation, actual plan, reason, and group summary to `artifacts/openai-conversation-eval.json`.

WhatsApp group-buy discovery reuses `searchActiveGroupDeals` from the existing group-deal service and returns the existing `/deals/:code` join surface as a CTA; the chat never invents deal availability. A buyer who securely tracks a delivered/completed order can then send a 1–5 star review in the same conversation. The order-tracking metadata retains only the order reference, phone ownership is checked again, and `createOrderReview` keeps the existing delivered-order, one-review-per-order, audit, and publication rules.

The lexical router has been removed. Production-like live AI mode uses OpenAI; tests inject explicit fake planner outputs.

## WhatsApp Customer Follow-Up

The WhatsApp customer follow-up slice added one-to-one seller follow-up from the agent surface:

- `seller_customers` conversation intent in `src/whatsapp.ts`
- order-derived customer list from `src/customers.ts`
- shared `sellerFollowUpBody` copy helper used by both dashboard and WhatsApp
- interactive customer list, selected-customer detail, and template buttons for payment nudge, thank-you note, and fresh stock note
- outbound buyer follow-up persisted through the configured WhatsApp provider
- tests for seller selection and buyer-thread follow-up delivery

This slice deliberately stays one-to-one. It does not add broadcast campaigns, saved campaign tables, buyer opt-out preferences, WhatsApp template management, or analytics.

## Live Payment Credential Readiness

Local `.env` now contains Paystack and Flutterwave test API secrets for live-adapter implementation work. Provider smoke tests created non-charging test checkout sessions through Paystack transaction initialization and Flutterwave hosted-payment initialization, proving the test API credentials can authorize Neo's intended payment-initiation path.

## Paystack Hosted Checkout

The Paystack payment adapter is implemented in `src/payments.ts`:

- `MOCK_PAYMENT_PROVIDER=false` requires `PAYMENT_PROVIDER=paystack|flutterwave` and the selected provider's secret/webhook settings
- `createPaystackPaymentProvider` initializes Paystack hosted checkout through the Transaction Initialize API
- Paystack initialization returns a `payment_link` payment with `checkout_url`
- public web checkout stores `payments.checkout_url` and renders an "Open secure checkout" action
- WhatsApp buyer order creation receives the server-selected payment provider and sends checkout URLs as CTA URL interactive messages
- `POST /webhooks/paystack` verifies `x-paystack-signature` over the raw request body with HMAC-SHA512 before changing order/payment state
- confirmed Paystack webhooks flow through `processWhatsAppPaymentWebhook`, so buyer and seller WhatsApp updates use the configured WhatsApp provider
- full production deployment still needs the Postgres runtime query adapter; Paystack can be live-smoked independently, but the app cannot run against Postgres yet

## Flutterwave Hosted Checkout

Flutterwave is now a selectable live collection provider through `PAYMENT_PROVIDER=flutterwave`:

- `createFlutterwavePaymentProvider` uses Flutterwave Standard at `POST /v3/payments` and returns the hosted checkout link
- Neo sends a unique `tx_ref`, exact NGN major-unit amount, customer details, redirect URL, product/order metadata, supported payment options, and Flutterwave's documented SHA-256 payload checksum
- `POST /webhooks/flutterwave` accepts the current `flutterwave-signature` HMAC-SHA256 header and the documented legacy `verif-hash` header, using timing-safe comparison
- signed events must match the stored provider reference, amount, and currency before payment/order state changes
- webhook IDs reuse `payment_webhook_events`, so duplicate events remain idempotent and buyer/seller WhatsApp confirmation retry semantics are unchanged
- Flutterwave webhook acknowledgements return HTTP 200 as required by the provider
- `PAYMENT_PROVIDER=flutterwave` requires both `FLUTTERWAVE_SECRET_KEY` and `FLUTTERWAVE_WEBHOOK_SECRET`; `PAYMENT_PROVIDER=paystack` remains the default live selection

Automated tests use intercepted provider calls and signed fixture payloads; no live charge is performed.

Extended credential checks confirmed Paystack unpaid hosted-checkout references can be verified immediately and currently return `abandoned`, while Flutterwave hosted-payment references return no transaction until the buyer completes checkout. The Flutterwave adapter should therefore verify by provider transaction ID from redirect/webhook data, not assume payment-link creation alone creates a verifiable transaction row.

Direct card-charge testing is intentionally out of scope because Neo should not collect or store raw card details. Hosted checkout plus server-side verification/webhooks is the payment boundary for Paystack and Flutterwave.

Flutterwave dashboard webhook delivery still needs a public callback URL and a deployed `FLUTTERWAVE_WEBHOOK_SECRET` matching the dashboard configuration before real asynchronous settlement can be smoke-tested. Paystack and Flutterwave are both implemented; production selects one explicitly with `PAYMENT_PROVIDER` when `MOCK_PAYMENT_PROVIDER=false`.

## Toolcraft UI Reference Decisions

The UI reference slice added:

- imagegen boards under `assets/ui-references/`
- generated Toolcraft app under `neo-ui-reference/`
- coded references for the current buyer web, support/dispute, seller trust, group-deal, seller-dashboard-shell, catalogue-studio, orders-inbox, payout-ledger, customer-CRM, and operations-admin pages
- controls for page, state, scale, background, image export format, image export resolution, and PNG export
- Toolcraft acceptance/performance coverage proving DOM preview, Canvas 2D export bytes, 2K/4K/8K image dimensions, responsive control interactions, and viewport stability

This slice defined the UI-generation workflow and provides generated code references for future phase implementation. Phase 3.4 has now ported the dispute reference into the parent app, Phase 4.1 has ported the seller dashboard shell pattern into the parent app, Phase 4.2 has ported the catalogue studio pattern into the parent app, Phase 4.3 has ported the orders inbox pattern into the parent app, Phase 4.4 has ported the payout ledger pattern into the parent app, Phase 4.5 has ported the customer CRM pattern into the parent app, and Phases 5.1 through 5.5 have ported the operations admin pattern into the parent app.

## Phase 7.1 Observability

The launch-readiness observability slice added:

- `src/observability.ts`
- structured JSON log events for HTTP requests and provider/webhook outcomes
- in-process provider health counters exposed at `GET /health/providers`
- dev-server instrumentation for WhatsApp webhook verification/ingest and Paystack webhook ingest
- focused integration coverage in `test/observability.test.ts`

This slice deliberately does not add a full admin provider-health page, external log shipping, a metrics backend, alerting, tracing, or persistent observability tables. Add those when deployment tooling exists or ops needs retention and alerts.

## Buyer Reviews Trust Slice

The buyer reviews slice closed the static-reference-only ratings gap:

- `db/migrations/020_reviews.sql`
- `src/reviews.ts`
- review status constants in `src/domain.ts`
- public review summaries and recent comment read models in `src/catalog.ts`
- authenticated order review submit route `POST /orders/:orderNumber/review`
- delivered/completed order review form on protected order tracking pages
- public store/product rating badges, review summaries, and recent buyer comments in `src/web.ts`
- image reference `assets/ui-references/neo-buyer-reviews.svg`
- Toolcraft page option `buyer-reviews` in `neo-ui-reference/`
- review service, public rendering, CSRF, duplicate-submit, and HTTP route coverage in `test/web.test.ts`

Reviews are currently published by default after a verified buyer order session submits them. Guardrails require the order buyer, delivered/completed order state, a valid 1-5 rating, one review per order, and audit logging. This slice deliberately does not add moderation queues, seller responses, review removal workflows, or review analytics.

## Phase 7.2 Security Pass

The first security hardening slice added:

- production-only `Secure` session cookies for seller and admin dashboard verification responses
- a shared 6 MB POST body cap in `src/dev-server.ts` before webhook, checkout, seller, admin, or upload parsing
- in-process fixed-window rate limiting for seller/admin claim and verify routes plus WhatsApp/Paystack webhook routes
- ops-only admin role gates for merchant verification, payment reconciliation, and risk pages; support admins keep dispute-centre access
- session-bound CSRF tokens on authenticated seller/admin POST actions
- payment webhook retries that send missing buyer/seller WhatsApp confirmations even when the original webhook event is already recorded, without duplicating confirmations already stored in `message_events`
- seller-side permission regression coverage for valid-session, valid-CSRF cross-merchant attempts against orders, catalogue, and customers
- order-scoped buyer WhatsApp magic-link sessions for tracking and dispute routes, backed by `buyer_order_auth_challenges` and `buyer_order_sessions`
- audited payment-proof review through `payment_receipts`, protected order tracking receipt submission, CSRF on the receipt POST, and ops review inside admin reconciliation
- private receipt/dispute uploads through `private_uploads`, `src/uploads.ts`, local mock file storage, MinIO-compatible storage when `MOCK_UPLOAD_PROVIDER=false`, and authenticated order/admin readback routes
- Postgres schema migration readiness through `src/postgres-migrations.ts`, `src/migrate-postgres.ts`, `POSTGRES_DATABASE_URL`, and `npm run db:migrate:postgres`
- focused security coverage in `test/security.test.ts`

This slice deliberately does not complete the full security pass. The current limiter is per-process; move it to a proxy or shared store when Neo runs multiple app instances.

## Next Micro-phase

The product validation round on 12 July 2026 passed 204/204 automated tests, typecheck, env validation, dependency audit, the live 18/18 OpenAI planner smoke matrix, and the live 341/341 messy-input evaluation. It did not approve the current landing-page promise set for unrestricted public testing. `docs/PRODUCT_VALIDATION_2026-07-12.md` is the claim-by-claim evidence and launch gate. The recommended next product slice is trustworthy comparison and structured delivery promises; payout transfer execution and live catalogue-media drafting remain alternative launch priorities depending on which pilot promise is retained.

The buyer WhatsApp tracking, richer recommendation, seller waitlist, shared Nigerian phone-normalization, private receipt/dispute upload, and buyer reviews/trust-metrics gaps from the audit are complete.

The Coolify/VPS deployment foundation is complete: the app binds through configurable `HOST`/`PORT`, exposes a database-backed `/ready` endpoint, closes cleanly on SIGTERM/SIGINT, and has a non-root Node 24 Docker image plus `docs/DEPLOY_COOLIFY.md`. The image built successfully as `neo-app:local`; TypeScript, environment, live read-only Meta, and all automated tests passed.

The single container also supports Neo's public/app/API/docs domain boundaries. Specialized origins are typed, URL-validated, and backward-compatible with the previous one-origin deployment. DNS and proxy rules point all four hostnames at this same process; this is routing separation, not a microservice split.

This is a single-instance deployment boundary, not final production infrastructure. SQLite requires a persistent `/app/data` volume and one app replica. Meta, OpenAI, Paystack, Flutterwave, MinIO, Paystack bank resolution, Kwik, and Sendbox logistics have live adapters; protected provider-hosted regulated identity, payout transfer execution, live catalogue drafting, and the Postgres runtime adapter remain unavailable. Ordinary WhatsApp chat must not collect BVN/NIN.

Meta publication support now includes public `/privacy`, `/terms`, and `/data-deletion` pages linked from the shared page footer. WhatsApp deletion requests use the `privacy_request` planner intent, persist an idempotent audited record in `privacy_requests`, and return a confirmation reference without automatically deleting legally retained commerce records. Ops admins review requests at `/admin/privacy`; the route is step-up protected, ops-only, CSRF checked, note-required, terminal-state guarded, and audited. The live OpenAI buyer/seller planner matrix passes 18/18 scenarios, including privacy intent interruption and deterministic rejection of payment actions outside the payment-pending state.

As of 12 July 2026, the deployed Meta phone has `GREEN` quality but Graph API still reports verified name `Habeeb Abdulrahman`. WhatsApp Manager shows the latest name-verification request as `In review` and locks the display-name editor. `Neo` must not be treated as active until a later Meta check confirms the verified name changed.

Paystack bank-destination verification plus Kwik and Sendbox logistics adapters are implemented. Sellers resolve an account name, explicitly confirm the masked destination, and receive `bank_verified` without automatic full merchant approval. Any additional regulated identity step must be consent-based and completed on a protected provider-hosted surface, never collected in ordinary WhatsApp chat. Dispatch persists a quote and requires seller confirmation before booking; provider callbacks are authenticated and idempotent. Add shared/proxy rate limiting before running multiple app instances.

## Live Identity and Kwik Logistics

- `db/migrations/022_identity_logistics_live.sql` adds encrypted merchant payout destinations and persisted shipment quotes.
- `src/identity.ts` provides Paystack bank listing/account resolution, AES-256-GCM account-number storage, masked reads, seller confirmation, replacement, KYC-level update, ownership checks, and audit events.
- Seller payout setup is available at `GET/POST /seller/payout-account` behind the existing seller session and CSRF boundary. Bank verification does not change `merchants.verification_status`.
- `src/shipments.ts` keeps the provider contract, adds async-capable live calls, persists expiring quotes, and books only after explicit confirmation. Repeated confirmation returns the existing shipment.
- The Kwik adapter uses the provisioned base URL and documented vendor login, vehicle, exact-pricing, task-creation, and tracking event contract. `POST /webhooks/kwik` verifies HMAC signatures, applies shared body/rate limits, and reuses shipment webhook idempotency.

## Sendbox Logistics

- `src/shipments.ts` selects Sendbox through the existing logistics boundary, sends real order value and catalogue weight, normalizes naira rates to minor units, and retains the least expensive enabled quote for explicit seller confirmation.
- Booking supplies the accepted rate and a deployed `POST /webhooks/sendbox` callback, rejects Sendbox draft responses and booking fee changes, and never persists API credentials or callback secrets in provider payloads.
- Sendbox's public callback contract does not document a signature header. Neo therefore derives a dedicated bearer token from `SENDBOX_WEBHOOK_SECRET`, embeds it in the configured callback URL, verifies it with constant-time comparison, rate-limits the route, and then reuses durable provider-event idempotency and shipment state transitions. An HMAC signature is also accepted if Sendbox supplies one.

Skipped so far: seller dashboard group-deal creation UI, group payment collection, group-created payment initiation, staff roles, full buyer accounts, seller-entered dispute responses, consent-based provider-hosted identity/liveness verification, Postgres runtime query adapter, payout transfer execution, creator dashboard UI, campaign approval workflows, automatic background payout jobs, saved CRM campaigns, buyer opt-out preferences, persistent risk-event history, background risk jobs, admin provider-health page, external log shipping, metrics backend, alerting, tracing, shared/distributed rate limiting, and full web UI.

## Meta Commerce Catalog and WhatsApp Flows

The native-shopping slice adds `db/migrations/023_meta_commerce_flows.sql`, `src/meta-commerce.ts`, `scripts/meta-commerce-setup.ts`, and versioned Flow JSON under `assets/whatsapp-flows/`.

- A Neo product variant's existing unique SKU is the Meta `product_retailer_id`; no second identifier is invented.
- `npm run meta:catalog:sync` sends idempotent Catalog Items Batch `PRODUCT_ITEM` upserts using Meta's required `id`, `title`, `image_link`, and `link` fields, polls the asynchronous batch handle to completion, rejects request-validation and per-item errors, and persists a content fingerprint, sync status, timestamp, and error. Unchanged synced items are skipped.
- Buyer search sends Meta `product_list` cards only when all displayed variants have a `synced` mapping for the configured catalog. Missing or failed mappings keep the resilient image-preview plus list UI.
- Meta `order` webhooks are parsed as catalog carts. Neo accepts one SKU per order because the durable order model is merchant-scoped; multi-product carts receive a short split-order instruction instead of being partially processed.
- A valid cart opens the address Flow. Its `nfm_reply` creates a phone-owned address, then creates and reserves the Neo order and starts the configured hosted payment flow.
- Seller verification opens a consent-based Flow. The raw NIN is redacted before webhook and message persistence; only an HMAC reference, legal name, consent timestamp, pending status, and redacted submission are retained. This is intake, not identity proof: no verified badge is granted until an approved identity provider or ops review succeeds.
- `META_COMMERCE_CATALOG_ID`, `META_WHATSAPP_ADDRESS_FLOW_ID`, and `META_WHATSAPP_VERIFICATION_FLOW_ID` are independent activation gates. The production catalog ID is enabled; the two Flow IDs must remain unset until the drafts are publishable.

Live validation on 13 July 2026 confirmed the production token grants `business_management`, `catalog_management`, and the required WhatsApp permissions. Meta catalog `Neo products` (`2152444332284173`) is linked to WABA `1548652016991765`; cart and catalog visibility are enabled, and the first production synchronization completed with 500 attempted, 500 synced, and zero failures. Meta independently reports 500 catalog products and the Neo database records all 500 mappings as `synced`.

The drafts `Neo delivery address` and `Neo seller verification` both have zero Flow JSON validation errors. They remain `DRAFT`: Flow health identifies business error `141010` because portfolio `976338521976067` has not passed Meta business verification. This is the remaining external Meta account gate, not an application fallback, and the Flow activation environment variables remain unset in production.
