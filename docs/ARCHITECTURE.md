# Neo Architecture

## Status

Neo is a WhatsApp-first conversational-commerce service built as one Node.js/TypeScript application. It combines a signed webhook API, deterministic commerce services, provider adapters, a public landing page, buyer fallback pages, seller dashboards, and operations/admin pages.

Postgres is the only database for local, test, and production environments. Tests use disposable PostgreSQL schemas; SQLite remains available only to the historical one-way migration-source reader. The [architecture audit](audits/neo-conversational-commerce-architecture-audit.md) remains the prioritized production-hardening backlog.

Safety Programme Phases 0, 1, and 2 are complete. Consequential WhatsApp `place_order` actions are staged and explicitly confirmed, verified callbacks plus provider commands cross durable inbox/outbox boundaries, and Postgres provides ordered conversation processing through an async-only database contract.

Phase 3 plan execution now has five bounded slices. `src/conversation-plan.ts` owns typed tool metadata, deterministic dependency compilation, authorization, and idempotency contracts. WhatsApp catalogue, inventory, seller-reputation, and authenticated buyer order facts execute through registered reads; backend-owned requirements cover order tracking, privacy deletion, and digest-bound order/remedy confirmation even when the planner omits them. Privacy deletion now stages a non-mutating scope review in `pending_actions`; only the exact verified conversation actor can claim its digest-bound `Confirm request` command, while cancellation, invalid tokens, and replay create no request. The confirmed action records one verified-phone intake and the status button reads that same durable reference instead of opening another request. Order creation, payment initiation, unpaid cancellation, and refund requests use the same explicit registered-action boundary, while missing or unauthorized tools persist blockers without inferred completion. Migration `030_goals_tools_cart.sql` adds buyer-owned normalized carts/items with versioned totals, durable goal checkpoints, and per-decision tool runs. Native catalogue carts preserve all same-shop items, block cross-seller or cross-shop writes, bind the complete cart and aggregate delivery weight to one confirmation, atomically reserve every item, create one multi-item order/payment, and convert the exact cart version. Catalogue discovery requires every meaningful requested product term to match and deterministic correction parsing overrides stale planner state, so partial-word results cannot be described as in stock. Migration `031_support_cases.sql` adds idempotent owned support cases/events, severity-based SLAs, transcript and resume checkpoints, planner/tool suppression while open, and a protected assignment/resume queue. Unpaid cancellation is buyer-scoped, snapshot-bound, serialized, audited, and atomically releases reserved inventory. Refund requests require captured payment and a legal order state, set `refund_requested`, and fail closed without changing the payment or contacting a provider; Phase 3B.6 now owns the separate provider-money lifecycle behind its independent kill switch.

Phase 3B.1 through 3B.6 are complete. `src/finance/settlement-policy.ts` owns immutable policy `platform-collected-ngn-v1`: NGN platform-collected capture, seller-funded discounts, merchant merchandise proceeds net of creator commission, courier delivery proceeds, Neo service revenue and PSP costs, explicit original-allocation reversals, completion/dispute/risk holds, integer-minor-unit rounding, and provider-contract payout bounds. Migration `032_financial_ledger.sql` and `src/finance/ledger.ts` implement immutable currency-scoped accounts, balanced journal headers/entries, source-event and idempotency uniqueness, reversal-only correction, audited historical backfill, held-to-available completion releases, provider-confirmed transfer postings, reserves, compensating adjustments, and future-settlement recovery. Payment callback/admin confirmation posts capture allocation atomically with payment/order state. Migrations `033_payout_execution.sql` through `035_payout_reconciliation.sql` add payout-grade verification, recipients, transfer attempts, durable callbacks, reconciliation evidence, and protected operations. Migration `036_payment_reversals_reserves.sql` plus `src/payment-adjustments.ts` add stable refund attempts, durable signed refund/reversal/chargeback evidence, provider polling, exact original-owner compensation, payout freezes, reserve lots, visible negative balances, atomic future-capture offsets, notifications, and protected admin operations. Generic replay/resolution cannot mutate financial commands outside their evidence-gated services. Ordinary chat never collects BVN/NIN; the signed seller Flow is the sole NIN input and purges it after the Dojah result. Payout and refund kill switches default off; production cannot enable either until the live provider and financial operations paths are certified in Phase 4.

The first bounded Phase 4.7 foundation is implemented by migration `040_financial_reconciliation_operations.sql` and `src/finance/reconciliation.ts`. It stores immutable environment/provider/currency periods, compares provider and internal opening balances, movements, and closing balances, creates one owned critical case and alert for unexplained divergence, and requires acknowledgement plus a later balanced recovery period before resolution. Any unresolved critical case blocks payout queueing and delivery-time provider execution. The protected operations surface exposes exact differences and append-only recovery evidence. Continuous provider-event, ageing, payable, SLO, and drill scanners remain Phase 4.7 work.

## Retention integration

The guarded [retention programme](NEO_RETENTION_PLAN.md) is implemented in Commerce behind six default-off flags. Migrations `066_retention_foundations.sql` and `067_saved_intents_notifications.sql` add append-only event evidence, order-bound support subjects, buyer-owned saved intents, purpose consent, and notification delivery outcomes. `src/seller-attention.ts` computes a zero-write attention projection from authoritative records; `src/buyer-retention.ts` owns recent-order resolution, post-purchase support subjects, full reorder revalidation, and cart-only creation; saved-intent, notification, personalisation, and measurement policy remain in their Commerce modules.

WhatsApp and web consume `neo-conversation-tools-v21`, while `src/platform/` remains commerce-vocabulary free. Durable outbox state drives notification delivery and reconciliation state. Phase 4 privacy fulfilment and exact Meta template/target certification still block proactive activation. Address and delivery-window requests cannot mutate courier state, and reorder cannot reserve stock, create an order, start payment, or reuse an old quote.

Privacy terminal state is fail-closed through migration `069_privacy_fulfilment_guard.sql`. Every completion attempt records an append-only `neo-privacy-fulfilment-v1` category assessment after the currently implemented retention cleanup. The default-on `PRIVACY_FULFILMENT_V2_ENFORCED` guard writes the non-terminal `fulfilment_blocked` state unless every registered category is proved complete; the admin UI exposes only redacted category/reason codes. This closes false terminal success but does not implement identity, conversation, upload, commerce, provider, legal-hold, or external-provider deletion; those remain the separate SPR-01 programme.

Active buyer-checkout return-later handling is deterministic and read-first. A greeting re-reads the bound store and product variant, compares current price and available stock with the pending-action snapshot, evaluates quote expiry against the inbound event time, and renders one recap with only `Continue` and `Cancel this task`. Continue restores the existing action-specific confirmation surface without executing it. Cancellation uses the existing actor-bound pending-action cancellation and the fresh session-scoped buyer-goal terminal transition in one transaction, preserving cart/domain history while creating no order, payment, reservation, refund, or delivery. Consolidated recaps for other buyer and seller workflow shapes remain separate work.

## Buyer journey integration

`NEO_USER_JOURNEY.md` is the interaction contract for all 25 buyer steps and the eleven `buyer_checkout@1` screens. WhatsApp entry, discovery, result, payment, fulfilment, remedy, retention, privacy, and return-later messages select a surface from the buyer's actual next action. Initial results stay in the native 3–5-item product list; the signed Flow progressively reveals five offers at a time up to twenty, hides filters with no real options, aligns comparison facts, keeps the large image on detail, locks one shop, limits the cart screen to add-more/continue, and uses the four-step address/delivery/payment/review sequence. Flow completion remains a zero-order staging boundary followed by the existing exact `Confirm order`/`Cancel` pending action.

Payment evidence and dispute evidence use private upload records and are never echoed into chat. Successful final order confirmation immediately returns a processed-and-saved receipt containing the durable order reference while keeping payment status explicit. Buyer-owned purchase history is a core read: it lists item-first status rows without a retention flag, and read-only tracking can resolve a unique recent order from the item words in the buyer's message. Ambiguous or unmatched item text returns only that buyer's bounded purchase choices; exact-reference tracking remains supported, and every path still executes the verified buyer read before disclosing facts. Seller actions and authoritative logistics callbacks emit only meaningful buyer milestones with one bound order/tracking action. Cancellation, refund, and return paths re-read buyer ownership and current state; refund and return cards use a 48-hour operational review checkpoint as the next-update time without promising resolution or provider money movement. Return intake starts with a bounded WhatsApp issue list, preserves that choice through an allowlisted protected-order continuation, preselects the case form, and sends only the case reference/status receipt back to WhatsApp. Privacy intake remains confirmation-bound and renders received/review/fulfilment progress without displaying terminal completion until the guarded durable request is actually complete. Saved requests, alerts, post-purchase support controls, reorder, and personalisation retain their existing runtime flags and certification gates.

## Seller journey integration

The 22-step seller contract in `NEO_USER_JOURNEY.md` is implemented as one resumable journey across WhatsApp and the authenticated seller web workspace. Both channels read the same owner-bound workspace, catalogue, order, customer, financial-ledger, payout, and delivery records; channel handlers compose domain services rather than maintaining parallel business state. Seller greetings re-read the active checkpoint and summarize any changed fact before offering `Continue` and `Close this task`.

Consequential seller actions are deliberately two-stage. Product publication, stock changes, paid-order acceptance, dispatch booking, customer follow-up, and payout requests first render the exact current subject and effect, then require a fresh confirmation bound to the authenticated seller, merchant, session, durable record versions, and intended action. The action service re-reads ownership and current state under its existing transaction/lock boundary. Missing, stale, tampered, replayed, cancelled, or free-text confirmations do not perform the effect; already queued dispatch and payout work returns the current reconciliation state instead of duplicating the provider command.

Migration `070_seller_product_images.sql` adds the `seller_product_image` private-upload purpose. Web and WhatsApp image input accepts bounded JPEG, PNG, or WebP content up to 5 MB, stores it privately, and requires an explicit primary-photo choice. Draft access is owner-authenticated; the controlled `/product-images/{upload-id}` reference becomes publicly readable only while attached to a published product. Replacement, removal, and failed draft creation clean up the private object without granting publication authority; saving for later preserves the private draft photo and still cannot publish it.

## Roadmap boundaries

The safety and product roadmap now extends beyond the original Phases 0–4. The [architecture audit](audits/neo-conversational-commerce-architecture-audit.md) is authoritative for slice-level scope, migrations, acceptance criteria, and tests.

- **Phase 3B:** all six financial-settlement slices are complete: funds-flow policy, balanced append-only ledger and net payouts, payout-grade merchant/creator verification and recipients, outbox-backed transfer execution, callback reconciliation/admin operations, and refund/chargeback/reserve/negative-balance handling. Phase 4 certification and reconciliation now block production money-movement and complete-commerce claims.
- **Phase 4 additions:** the durable live-provider certification evidence model and production call gates are implemented. A non-default evidence runner covers Meta, payment/refund, Kwik/Sendbox, and MinIO without certifying the deployment; it rejects implicit local/test and unversioned targets before provider contact. The recorder binds the evidence's embedded capability, environment, provider, adapter, credential version, and callback to the current deployment and cannot relabel stale or cross-target evidence. Courier execution is deliberately quote-only until a real cancellation/cleanup contract exists; storage refuses bucket creation and proves synthetic-object removal. The first financial-reconciliation foundation now persists exact-target periods, opens owned critical divergence cases, requires balanced recovery evidence, and blocks payout release. Reviewed exact-environment certification drills and continuous event/ageing/payable/SLO scanners remain open; payout still lacks a live adapter. Both gates are required for general production approval.
- **Phase 5:** five seller-operations and monetization slices cover photo/voice catalogue drafting, merchant teams/permissions, analytics and low-stock alerts, broadcasts/templates/consent/campaign measurement, and subscriptions/transaction fees/invoices/statements.
- **Phase 6:** five later marketplace-expansion slices cover wishlists, gifts, negotiation, supplier discovery, and geospatial discovery. They do not block the initial complete commerce loop.

Planned capabilities remain absent from current public claims until their individual implementation and live verification gates pass.

## Runtime topology

```mermaid
flowchart LR
    Buyer[Buyer on WhatsApp] --> Meta[Meta WhatsApp Cloud API]
    Seller[Seller on WhatsApp] --> Meta
    Meta --> HTTP[Node HTTP service]
    Web[Buyer, seller, admin web] --> HTTP
    HTTP --> Inbox[(Durable inbox)]
    Inbox --> Worker[Database-backed worker]
    Worker --> WA[Conversation and WhatsApp orchestration]
    WA --> AI[OpenAI planner]
    WA --> Domain[Deterministic domain services]
    Web --> Domain
    Domain --> DB[(Postgres runtime)]
    Domain --> Outbox[(Transactional outbox)]
    Outbox --> Worker
    Worker --> Payment[Paystack or Flutterwave]
    Worker --> Delivery[Kwik or Sendbox]
    Domain --> Uploads[Local private storage or MinIO]
    Worker --> Meta
```

All public, app, API, and documentation hostnames may route to the same process. URL configuration keeps their link and callback responsibilities separate without introducing additional services.

The public documentation portal is a dedicated presentation module in `src/documentation.ts`. It owns the page inventory, stable slugs, navigation groups, search index, page tables of contents, previous/next links, Mermaid sources, release metadata, and capability-status copy. `src/openapi.ts` generates the OpenAPI 3.1 contract for the machine-facing HTTP boundary and validates its 13 operations across 12 paths, unique operation IDs, callback authentication, schemas, Neo logo metadata, and public disclosure safety. The `/api-reference` page renders that contract with a locally served, read-only `swagger-ui-dist` bundle; request execution and credential entry remain disabled. `src/dev-server.ts` serves every documentation path and `/openapi.json` on the distinct docs host before application routing; `src/web.ts` serves the same surfaces beneath `/docs` for one-origin local development and owns the packaged Swagger assets. `src/documentation-validation.ts` and `npm run docs:check` verify the 38-area coverage map, internal links and anchors, diagram inventory, metadata, API contract, and high-risk public disclosure patterns. The repository-only traceability ledger is `docs/audits/documentation-traceability.md`.

## Application layers

### HTTP and web

- `src/dev-server.ts` owns HTTP parsing, body limits, routing, rate-limit entry points, health/readiness, and graceful shutdown.
- `src/web.ts` renders the public page, protected buyer pages, seller dashboard, and admin surfaces.
- `src/documentation.ts` renders the public engineering portal on the docs host and local `/docs` paths.
- `src/openapi.ts` generates and validates the public-safe monitoring and provider-callback contract consumed by Swagger UI.
- `landing.html` is the public acquisition page.
- `src/buyer-auth.ts`, `src/seller-auth.ts`, and `src/admin-auth.ts` own scoped sessions and magic links.

### Conversation channel

- `src/whatsapp.ts` verifies and ingests WhatsApp events, invokes the conversation planner, routes deterministic handlers, produces native WhatsApp interactions, and records sessions/messages.
- `src/conversation-state.ts` validates and merges constrained conversational state.
- The approved [WhatsApp Flows plan](NEO_WHATSAPP_FLOWS_PLAN.md) makes short structured buyer tasks Flow-first, keeps seller Flows action-scoped, and retains seller/admin web workspaces plus provider-hosted payment and regulated identity ceremonies. WF-00 is complete: `src/whatsapp-flow-contracts.ts` registers immutable `delivery_address` version `1`, while `src/whatsapp-flow-token.ts` authenticates expiring actor/session/cart-or-group-deal bindings and rejects contract or binding drift before domain handling. The legacy published address response remains checkpoint-bound during migration. No Flow asset is published by this code change. Flow transport remains outside platform Core; validated completions enter existing channel-neutral domain contracts, and every Flow retains an equivalent web/chat fallback.
- Migration `068_whatsapp_flow_runtime.sql`, `src/buyer-checkout-flow.ts`, `src/buyer-checkout-offers.ts`, `src/buyer-checkout-flow-image.ts`, and `src/whatsapp-flow-endpoint.ts` implement the signed `buyer_checkout@1` dynamic Flow and Meta encrypted data exchange. Successful initial discovery selects one Meta multi-product list with the best three-to-five current catalogue matches; it does not emit separate preview images first. An explicit show-more, filter, comparison, or view-options request opens the Flow. Durable 30-minute Flow sessions bind actor, conversation, the accepted product/category, explicit budget/colour/size/location filters, selected offer/store, contract, screen, redacted state digest, result digest, and idempotent completion. Flow components receive fully composed dynamic strings rather than mixed static/data placeholders. `FILTERS → OFFERS → COMPARE → DETAIL` reads current catalogue, trust, review, location, stock, and price facts before selection locks `PRODUCTS → CART` to one store. Product media is converted to bounded base64 only from an exact configured hostname after public-DNS, response-type, signature, redirect, timeout, and byte checks; failures use the local Neo placeholder and no source URL enters Flow session state. Live logistics reads start only after address capture. Completion executes the existing registered cart/quote staging actions and mints the existing digest-bound confirmation, but cannot create an order, payment, reservation, or shipment. Native referred products and seller-first store-scoped lists remain rollback and unsupported-client fallbacks.
- The completed [platform extraction plan](NEO_PLATFORM_EXTRACTION_PLAN.md) separates reusable conversation execution from Commerce. Core owns typed compilation/execution, composition-root turn dispatch, planner-provider contracts, goal/workflow/reference/memory lifecycle, registered policy and exact execution bindings, generic confirmations, grounded response composition, tenant/domain/conversation/subject/payload-version persistence, deterministic migration, offline replay/evaluation dispatch, redaction/retention, interruption/resume, transition journals, correlated telemetry, and registered durable provider queues under `src/platform/`. Commerce adapters preserve existing decisions, copy, errors, replay, and provider meaning. Generic immutable execution records remain separate from domain business records. No Finance, Healthcare, or other non-Commerce business domain is implemented; neutral contract tests qualify Core boundaries without making a multi-domain product claim. Goal storage remains split by responsibility: `conversation_goals` owns execution progress; `conversation_shadow_goals` owns typed checkpoint/reference memory and never replaces independent action authority.
- The [assistant architecture plan](NEO_ASSISTANT_ARCHITECTURE_PLAN.md) defines the cross-cutting path from the current flat commerce-state snapshot to goal-scoped constraints, outcome-aware dialogue policy, bounded references, grounded response composition, transcript evaluation, and replay. Its AQ0–AQ6 sequence is the quality architecture for new conversational work; it does not weaken backend tool authority or consequential-action confirmation.
- AQ0 is implemented by `src/assistant-quality-benchmark.ts`, the versioned fixtures in `benchmarks/assistant-quality/v1/transcripts.ts`, and `npm run ai:benchmark:baseline`. The contract names dialogue acts, goal operations, constraint operations/lifecycle, references, and clarification policy; every fixture turn declares the target state delta, tool plan, response properties, and side-effect ceiling. Recorded planner outputs run through the real isolated WhatsApp/database/catalogue path, so the benchmark is deterministic and never contacts a model or provider.
- AQ1 is implemented by migration `050_conversation_shadow_state.sql` and `src/conversation-shadow.ts`. The current commerce snapshot remains authoritative, then the same transaction records a versioned buyer-commerce goal, active/superseded/relaxed constraints, search and blocker outcomes, result references, and source event/tool provenance. No production routing or response path reads the shadow tables. Integrity queries and the operations-only exact-session trace page expose a masked, redacted view. Historical backfill copies only exact recorded search outcomes and never reconstructs goals or user intent.
- AQ2 is implemented by migration `051_semantic_dialogue_policy.sql` and `src/conversation-policy.ts`. The `neo-semantic-turn-delta-v2` schema and `neo-dialogue-policy-v2` support read-only buyer discovery plus authenticated order tracking. The policy is default-on with `ASSISTANT_DIALOGUE_POLICY_ENABLED=false` retained as its rollback control; an accepted unrelated product or category switch clears stale product, price, colour, size, location, and delivery constraints while same-product refinements keep relevant filters. Tracking is constrained to `buyer_order_tracking`, an ask/resume act, no shopping constraints, and `get_order_status`; consequential turns remain outside the policy. Each decision persists the delta, policy version, applied flag, and rejection codes.
- AQ3 is complete through migration `052_grounded_response_composer.sql` and `src/conversation-response.ts`. With `ASSISTANT_GROUNDED_RESPONSE_ENABLED`, `neo-grounded-response-v4` composes buyer discovery, group-deal, checkout, and order-tracking replies. Successful tracking requires a typed authorized fact with matching actor and subject buyer IDs; missing/denied outcomes disclose no order facts. Composition never authorizes or executes an action. Decisions and the operations trace record purpose, redacted grounded facts, recovery, next step, copy, and the actual text/list/product/image/CTA/Flow/button surface.
- AQ4 is complete in five bounded slices. `src/conversation-reference.ts` reads only session-scoped bounded result outcomes, ordered product references, explicit saved-cart/order referents, exact buyer terminal grammar, and named seller registration/product/payout/order/customer references. WhatsApp revalidates live catalogue, buyer ownership, current order state, seller merchant ownership, and the relevant workflow checkpoint before resuming. A cart restores only address capture or an existing digest-bound confirmation; order status still uses the phone-owned secure path. Migration `053_seller_workflow_checkpoints.sql` adds structured checkpoint data to the 24-hour shadow goal. Product drafts survive the shorter session-metadata TTL and resume by re-rendering the exact draft or its active final-publication checkpoint. `Publish` opens a nonce-bound WhatsApp summary with only `Confirm publish` and `Cancel`; the seller web uses an equivalent seller/session/store/product/variant/version-bound HMAC review. Only a matching current confirmation can invoke publication. Save, media upload, free text, cancellation, stale buttons, and stale web forms cannot create a product or initial inventory. Seller order acceptance follows the same architecture: lists are read-only, detail exposes `Accept order`, and the paid-to-accepted action requires a nonce-bound WhatsApp or HMAC-bound web confirmation tied to the exact current order. Customer follow-up uses the same review boundary: the exact recipient, message, allowed reason, and opt-out state are shown before a nonce-bound WhatsApp or HMAC-bound web `Confirm send`; edit, cancel, free text, stale confirmation, and an explicit relevant opt-out queue nothing, and the durable action rechecks the permission. Pending seller verification and payout views resume after current ownership/status reads and return protected links or ledger summaries without starting verification, creating payout evidence, or queueing a transfer. `src/conversation-shadow.ts` owns suspension/resumption/expiry, parent-linked tracking/support children, and goal-memory closure. Open support suppresses terminal and referent routing until admin resume, and narrow completion/abandonment changes workflow memory only. Durable carts, addresses, orders, payments, refunds, delivery, merchant-verification, and financial records remain authoritative.
- AQ5 and AQ6 are complete. Migration `054_conversation_replay_envelopes.sql` stores one update-immutable, privacy-deletable, integrity-hashed envelope per decision. `src/conversation-replay.ts` provides SELECT-only export, offline integrity validation, first-layer diff, and HMAC-attested governance/buyer action evidence. `neo-conversation-tools-v20` covers every supported WhatsApp buyer/seller read and action; `neo-conversation-candidate-adapter-v21` replays public facts, authenticated reads, and consequential results without database reads, writes, or provider calls. Seller actions additionally require independently loaded durable receipts. The final route audit verifies buyer discovery/group deals/cart/checkout/tracking/remedies/reviews/privacy/support and seller registration/catalogue/publication/orders/fulfilment/payout/protected handoff/customers/follow-up, including every named resume path. Authorization, result, receipt, action-binding, session, actor, subject, and checkpoint drift fail closed.
- Migration `055_conversation_quality_grading.sql` adds durable risk-selected grading jobs, human-reviewed first-failure-layer results, approved regression intake, replay-backed deterministic fixtures, and deduplicated quality alerts. `src/conversation-review.ts` always selects corrections, repeated failures, low-confidence consequential turns, finance, and support while deterministically sampling ordinary turns; jobs are atomically claimed and bounded by attempt, provider-call, and estimated-cost ceilings. Approved intake materializes a versioned fixture containing the validated redacted replay through the reviewed decision plus the expected regression case. `src/conversation-quality-operations.ts` computes loops, stale constraints, failed no-result recovery, corrections, tool/provider errors, overdue support SLA, and escalation eligibility. `/admin/conversation-quality` is a protected read-only dashboard; the operator CLI separately evaluates/resolves alerts and exports validated fixture bundles.
- AQ6 is complete. All WhatsApp buyer and seller reads and consequential actions use versioned semantic goals, registered authorization/idempotency contracts, grounded response purposes, durable tool evidence, and authorization-aware zero-effect replay. Governance actions use HMAC result bindings, seller actions use durable receipts, and buyer action sets use HMAC bindings; the final audit found no remaining unsupported WhatsApp fallback. Future routes must extend these contracts rather than bypass them.
- `src/commerce-language.ts` owns deterministic Nigerian commerce-language normalization where exact backend enforcement matters. Price shorthand such as `30k to 40k`, `30k-40k`, `30 to 40k`, `30k reach 40k`, `no pass 40k`, and `my budget na 40k` becomes explicit naira minimum/maximum state. The registered catalogue read receives a canonical query, enforces both bounds in integer minor units, and returns the normal any-seller no-stock result when the range has no match. The OpenAI planner also exposes naira bounds for observability and evals, but backend parsing of the original buyer message is authoritative so a correctly understood budget cannot be dropped between planning and search.
- `src/conversation-review.ts` defines structured quality review plus durable risk-based asynchronous sampling, bounded provider grading, failure clustering, and approved regression intake. `src/conversation-quality-operations.ts` owns quality dashboard signals and alert evaluation.
- OpenAI planning defaults to the evaluated `gpt-5.6-luna` conversation model. Planner confidence is retained for observability and low-confidence ambiguity review, but it is not a generic veto on safe catalogue reads: a confident concrete product query proceeds to backend search, obvious spelling corrections can replace the search phrase, and user-expressed product-identity uncertainty keeps one targeted clarification. The execution boundary rejects model-invented cross-category ambiguity for a literal named follow-up, clears the unsupported missing-information blocker, and records `search_products` before returning backend availability. `npm run ai:smoke:conversation` exercises the live model through the complete WhatsApp session/router/tool/search path; planner-only smoke is not deployment evidence.
- WhatsApp interaction type follows response purpose. Lists and buttons are reserved for bounded choices that the reply actually presents, such as category browsing or recommendation selection. A product no-stock outcome is the one recovery exception: it shows the exact executed query and attaches the six-row category list directly, so one tap opens Fashion, Beauty, Food, Gadgets, Home, and Deals. Targeted questions, status/error notices, and cart/order instructions remain plain text so unrelated widgets do not compete with the requested next step. Idle buyer greetings bypass planner copy and render one short introduction with exactly `Find a product` and `Sell on Neo`; both button payloads route deterministically. Greetings during active checkout, seller, or support work preserve state and re-render the current action controls instead of resetting work.
- `src/meta-commerce.ts` synchronizes catalogue SKUs and handles WhatsApp Commerce/Flow payloads.
- Signed native product, cart, and address payloads take precedence over planner clarification. A cart is persisted and answered from its exact backend contents even when the model describes the transport body as ambiguous; cart-status follow-ups resume the saved address or multi-item boundary instead of starting a new catalogue search.
- `src/pending-actions.ts` owns canonical consequential-action payloads, SHA-256 digests, one-time status transitions, expiry, invalidation, and result entity references.
- `src/durable-queue.ts` owns inbox/outbox receipt, claims, leases, retry/dead-letter state, reconciliation state, and audited replay.
- `src/provider-runtime.ts` verifies and redacts provider callbacks before durable receipt, supplies outbox-backed WhatsApp delivery, and dispatches worker handlers.

The model interprets language and returns structured proposals. It does not write the database or call payment, inventory, order, or delivery providers directly. Domain services validate every durable action.

### Consequential-action boundary

- Recommendation selection and catalogue-cart submission do not create an address, reserve stock, create an order, or initiate payment.
- Address Flow completion stores only a redacted Flow receipt and stages the validated address in a `place_order` pending action.
- A confirmable summary exists only when the merchant has pickup data and a current courier quote supplies provider, service, fee, delivery window, and expiry.
- Confirmation is accepted only from the action-specific WhatsApp reply ID containing the pending action ID and canonical payload digest. Free-form agreement cannot execute the action.
- Confirmation re-reads catalogue price/stock, merchant pickup binding, staged address integrity, quote terms, and expiry. A change invalidates the old action and either produces a new summary or stops with truthful recovery copy.
- A valid action creates the delivery address and order/reservation once, then queues payment initialization with a stable order/payment-attempt key. Courier booking is queued from an accepted quote with a stable quote key.
- `AUTOMATED_COMMERCE_WRITES_ENABLED` is the production kill switch. Environment validation permits it only when every provider delivery mode is `outbox`.

### Durable provider boundary

- Signed Meta, Paystack, Flutterwave, Kwik, and Sendbox callbacks are verified, normalized/redacted, and committed to `inbox_events` before HTTP 200 is returned. Invalid signatures return 401 and malformed signed payloads return sanitized 400 responses.
- `PROCESS_ROLE=all` runs HTTP and polling workers together. Postgres supports separate `web` and `worker` roles with an async-only application contract. Workers claim with `FOR UPDATE SKIP LOCKED` and serialize each conversation with an advisory lock; production scale-out still requires the Phase 4 provider and operational gates.
- WhatsApp sessions have a unique `whatsapp:<canonical phone>` conversation identity, schema/state version, automation status, compare-and-swap updates, and latest processed provider marker. Each phone therefore resumes only its own durable session, goals, cart, decisions, and messages. Late events are recorded as read-only and request fresh confirmation.
- Meta sends, hosted-payment initialization, courier booking, and controlled payout transfers are represented by `outbox_commands`; workflow handlers select either direct or outbox delivery, never both. Production defaults to outbox for the certified commerce providers, while payout transfers remain independently disabled.
- Stable keys bind WhatsApp responses to inbound event/response sequence, payment initialization to order/payment attempt, courier booking to the accepted quote, and payout transfer to one logical payout attempt. Flutterwave retry references are command-derived.
- Transient failures use bounded backoff with jitter. Unknown Meta, courier, or payout outcomes enter reconciliation instead of blind non-idempotent retry. Leases recover after restart; terminal failures become visible dead letters. Definitive Meta response failures retain the structured provider payload as well as readable error details; when the rejected command is a buyer-checkout Flow launch, its exact prebuilt seller-first/list fallback is queued once with the same source-event lineage. Ambiguous outcomes never trigger that fallback because the Flow may already have reached the buyer. A dead-lettered WhatsApp send does not freeze later replies for that conversation, and delivery completes an obsolete queued reply as superseded without contacting Meta when its source inbound is no longer that phone session's latest processed event. Consequential payment, logistics, refund, and payout commands retain strict failure ordering.
- `npm run queue:ops -- inspect|show|replay|reconcile` provides read-only inspection plus audited replay/reconciliation. `/health/queues` exposes queue counts.

### Commerce services

- Identity and workspace: `commerce.ts`, `identity.ts`
- Catalogue and inventory: `catalog.ts`
- Orders and cart: `orders.ts`, `seller-orders.ts`
- Payments and payouts: `payments.ts`, `payouts.ts`
- Delivery: `shipments.ts`
- Group deals and attribution: `group-deals.ts`, `affiliates.ts`, `creators.ts`
- Customer follow-up: `customers.ts`
- Trust and operations: `reviews.ts`, `disputes.ts`, `risk.ts`, `privacy.ts`, `admin.ts`, `audit.ts`
- Private files: `uploads.ts`

These modules form the persistence and policy boundary. HTTP and conversation handlers should compose them instead of introducing feature-specific SQL.

## Persistence

Ordered migrations live in `db/migrations/`. `src/migrate.ts` applies them through the same async contract used by the application, and `src/migrate-postgres.ts` remains the direct Postgres migration utility. `src/db.ts` exposes only async `query`, `queryOne`, `execute`, `transaction`, `withAdvisoryLock`, and `close`; application SQL uses numbered Postgres parameters.

Important invariants:

- Monetary values use integer minor units and include currency.
- Inventory is an append-only ledger.
- Provider webhook event IDs and important business references are unique where idempotency requires it.
- Verified callback envelopes and provider commands are durable, redacted/canonicalized, leased, retryable, and uniquely keyed.
- One open pending action of a given type is allowed per conversation; action payloads are canonicalized, SHA-256 bound, expiring, and one-time.
- Commerce ownership is resolved from authenticated users, merchants, stores, and order-scoped buyer sessions.
- Important state changes produce audit records.
- Receipt and dispute files are private; only metadata and protected retrieval references live in the database.

Current limitations:

- Process-local health counters are not yet durable telemetry; this remains Phase 4 work.
- SQLite is not an application or test runtime; only the historical SQLite-to-Postgres migration-source reader can open it.
- The current financial ledger posts balanced capture allocations, provider-clearing assets, owner payables, Neo revenue, completion releases, immutable reversals, controlled provider-confirmed payout transfers, refunds/chargebacks, reserves, and negative-balance recovery. Protected recipient verification, a Paystack live payout adapter, durable financial callbacks, provider polling, admin evidence history, immutable provider-versus-ledger periods, owned divergence cases, balanced recovery proof, and payout blocking are implemented. Live payout/refund targets and the remaining continuous event/ageing/payable/SLO reconciliation are not certified, so production money movement remains disabled until the real-money activation gate passes.

## Provider strategy

Every external system is selected behind an adapter boundary and configured by environment variables.

The runtime schema contains only Neo-owned application, provider, database, and deployment settings. Historical client-app backend, analytics, and API aliases are not parsed or documented and must not be copied into deployments.

| Concern | Live adapters | Local/test behavior |
|---|---|---|
| WhatsApp | Meta Cloud API | Signed local provider double |
| Conversation planning | OpenAI Responses API | Deterministic test planner |
| Payment | Paystack, Flutterwave | Hosted-checkout provider double |
| Delivery | Kwik, Sendbox, explicit `manual` disablement | Courier provider double |
| Payout destination identity | Paystack bank resolution | Resolver double |
| Payout verification/recipient | Hosted provider contract; no production adapter is currently certified | Deterministic hosted-provider double with protected seller/creator flows |
| Payout transfer execution | Stable-key outbox contract implemented; no production adapter is enabled or certified | Deterministic provider double, independently disabled by default |
| Private uploads | MinIO-compatible object storage | Private local directory |

Production environment validation rejects mock-provider flags and direct delivery when automated commerce writes are enabled. Provider callbacks must use the canonical API origin and remain signature-verified and idempotent.

The invite-only production beta is a separate, explicit boundary. Emergency canonical phone allowlisting remains available, while migration `049_closed_beta_enrollments.sql` adds private share-link enrollment for testers who are not preconfigured. A secret-bearing first WhatsApp message must carry the configured high-entropy token; receipt verifies it, replaces it before durable conversation payload storage, and the worker creates one audited active enrollment under a per-phone lock. All later inbound and provider writes resolve the durable phone enrollment. Test mode remains the default beta boundary. `CLOSED_BETA_REAL_MONEY_ENABLED=true` is a separate explicit lane requiring a Paystack live key, no sandbox logistics/payout adapters, capped exposure and exact certifications from `docs/NEO_PRODUCTION_BETA_ACTIVATION.md`. Health output exposes only beta state, link-enrollment availability, and tester count.

Production origin helpers derive `app.`, `api.`, and `docs.` from the public hostname when a deployment console leaves a specialized origin equal to `PUBLIC_SITE_URL`; explicitly distinct origins remain authoritative. Host routing and generated protected/callback/documentation links therefore stay canonical without changing the one-origin local-development contract.

## Security boundaries

- Shared POST-body cap: 6 MB; individual private uploads: 5 MB.
- Production session cookies are HTTP-only, signed, and secure.
- Authenticated POST actions use session-bound CSRF tokens.
- Seller operations require merchant/store ownership.
- Buyer order access requires an order-scoped magic-link session and matching WhatsApp phone.
- Sensitive admin routes require operations or super-admin roles.
- Payment and courier state changes require verified callbacks.
- Paystack confirmation requires matching reference, allowed status, integer minor-unit amount, currency, order ID, and order number.
- Catalogue recommendation copy cannot infer delivery speed from stock or descriptive text; quoted delivery copy carries provider provenance and expiry.
- Neo never stores raw payment-card data.
- WhatsApp identity-number text is redacted, ordinary chat must not request BVN/NIN, and only the signed seller Flow may stage an encrypted NIN for Dojah before immediate terminal purge.
- Local `.env`, databases, generated evaluations, and private uploads are untracked.

## Observability and operations

`src/observability.ts` emits structured JSON logs and tracks process-local provider/HTTP health counters. `/health` reports liveness, `/ready` verifies database readiness, `/health/providers` exposes provider outcomes in development, and `/health/queues` reports durable queue state.

Durable metrics, distributed tracing, alerting, queue telemetry, and model cost/version telemetry are not yet complete. Operational conversation handoff now has a durable pause, owned queue, SLA visibility, transcript checkpoint, and explicit resume protocol; external staff notifications and broader observability remain later operational work.

## Deployment

The root Docker image runs as a non-root user on Node 24, exposes the configured `HOST`/`PORT`, and handles termination signals gracefully. Coolify deployments use Postgres and may split web/worker roles as described in `DEPLOY_COOLIFY.md`; private uploads remain on MinIO or a persistent local development volume.

Horizontal scaling foundations are implemented: async Postgres runtime access, worker claims/leases, per-conversation locks and ordering, optimistic state versions, inventory reservation guards, and shared rate limiting. Typed read/action plan execution, versioned normalized carts, durable goal/tool progress, operational human handoff, atomic unpaid cancellation, and evidence-gated refund execution are implemented for the current tool inventory. General production approval still requires live-provider certification, continuous financial reconciliation, telemetry, privacy fulfilment, and release gates.

## Verification

The baseline repository gate is:

```sh
npm run env:check
npm run typecheck
npm run docs:check
npm test
npm audit --omit=dev
```

The normal local and CI gate runs the complete suite on PostgreSQL 17. Local `npm test` starts the Docker database when no test URL is supplied, and every fixture gets a disposable schema; there are no database-specific skips. Runtime environment validation accepts Postgres only. Live planner/provider checks are separate because they need secrets and can contact external systems.

The original Phase 2 closure established canonical numbered SQL, `SKIP LOCKED` claims, advisory conversation, payout-account, payout-row, privacy-request, seller-waitlist, and Meta-catalogue synchronization locks, compare-and-swap state, duplicate/late-event handling, shared rate limits, guarded inventory reservation, database-enforced payout and canonical waitlist-phone uniqueness, single-active payout-account, one-open privacy-request invariants, two-web/two-worker database load coverage, and verified historical SQLite-to-Postgres copy tooling. The current 614-test corpus now runs entirely on PostgreSQL.

Twenty-seven runtime slices now use the async contract. The latest slice ports seller-waitlist phone/direct reads and consented join/deduplication writes. A canonical-phone advisory lock and conflict-safe insert preserve one lead across simultaneous local/international number representations. Duplicate signup refreshes raw phone, source, consent text, and update time while retaining status and creation history. Public web and test callers await the ported APIs, the existing 200/201/error responses remain stable, and the async-only lifecycle runs with every legacy statement method disabled.

The final Phase 2 closure ports the audit-log reader, migration runner, scripts, fixtures, and all test setup to the async contract; removes `prepare`, `exec`, `legacyTransaction`, and `runInTransaction`; and replaces the blocking Postgres worker bridge with promise-based worker messages. The later PostgreSQL-only test retirement removed the isolated SQLite adapter while preserving the explicit historical migration-source reader. Sortable UUIDs preserve deterministic append order when timestamps tie. Two-connection Postgres tests continue to prove one-time auth claims and single-active payout-account confirmation.
