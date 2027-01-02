# Neo WhatsApp Flows Plan

**Status:** Implementation ledger. `buyer_checkout@1` is documented as published and closed-beta enabled; delivery, payment-method, seller-identity, and other assets remain independently gated. Repository prose does not prove current deployed state or complete exact-target certification.
**Date:** 18 July 2026
**Objective:** Make short, structured buyer and seller tasks Flow-first while retaining web for persistent workspaces, shareable pages, desktop use, complex operations, and protected provider-hosted steps.

In buyer checkout, a password, PIN or security code in delivery details prompts the buyer to re-enter the address before a courier quote. A sensitive submission from an older review stops checkout and asks the buyer to reopen it. Neo discards the sensitive text and never places an order with substituted details. Address checks recognize place descriptions such as “PWD Bus Stop” and “PW Estate, Kubwa” without changing the address sent for a quote or shown on the next checkout. Capitalization or a comma alone cannot identify a place. If the wording is ambiguous, add the street or landmark type. To check this locally, run the buyer checkout Flow tests with mock providers and verify that a corrected numbered address gets a quote and an altered reviewed address is rejected.

This plan changes the channel mix, not Neo's commerce authority. A WhatsApp Flow may collect or display structured data, but it must not bypass backend ownership checks, live-data revalidation, pending-action confirmation, idempotency, provider gates, audit records, or the existing domain tool contracts.

This plan and every currently named Flow asset belong to the Commerce number's Flow profile. A future Homes number has a separate route and Flow profile. It cannot launch a Commerce Flow ID or reuse Commerce Flow sessions, tokens, templates, credentials, or qualification evidence. No Homes Flow asset is configured, published, or implied by the shared webhook endpoint.

## Brand and profile boundary

The Commerce route is branded **Neo Commerce** and the separate Homes route is branded **Neo Homes**. Flow/template names and sender copy must name the correct vertical; a generic parent `Neo` is reserved for shared/legal contexts. `src/brand.ts` and route health expose the expected identity, while `npm run brand:meta:audit` reads the actual Meta profile without mutation. Display-name approval, registration, profile-picture upload, and Meta template approval remain account-side evidence; a local Flow, template, or configuration change does not prove them.

## Product decision

Neo uses this surface order:

1. Use a button or list for one bounded choice.
2. Use a WhatsApp Flow for a short, structured, mobile task that can be completed in one sitting.
3. Use a web page for a persistent, shareable, multi-record, desktop-oriented, or operational workspace.
4. Keep provider verification results authoritative. A Neo Flow may collect the minimum provider-approved fields only when the exact provider API, encryption, redaction, retention, compliance, and certification contract is implemented; `seller_identity@1` is the first such bounded contract.
5. Always provide a web or chat recovery path when a Flow is unsupported, unavailable, expired, or fails validation. Identity input itself has no web/chat fallback: it must restart in the signed Flow.

WhatsApp remains the primary client experience. Web remains a deliberate capability, not a failure of the WhatsApp-first model.

## Non-goals

- Do not remove the buyer, seller, or admin web surfaces.
- Do not recreate seller or admin dashboards inside WhatsApp Flows.
- Do not collect regulated secrets in ordinary chat. A Neo-owned Flow must not collect card PAN/CVV/PIN/OTP or identity fields until the exact provider and compliance boundary is implemented and certified; method selection and provider-issued temporary payment instructions are not buyer credentials.
- Do not let Flow completion itself authorize an order, payment, refund, payout, dispatch, publication, or dispute resolution.
- Do not put WhatsApp transport concepts into the reusable platform Core. Core remains channel-neutral.
- Do not contact live Meta/provider endpoints, publish Flow assets, deploy, or change production configuration without explicit approval, supplied credentials, and the existing certification gates.
- Do not delete a web fallback based only on successful automated tests; retain it until device coverage and real completion telemetry justify a separate removal decision.

## Current baseline

- `META_WHATSAPP_ADDRESS_FLOW_ID` is used for buyer delivery-address capture across catalogue checkout and group-deal participation.
- Address completion is staged, redacted, revalidated, and followed by the existing exact confirmation. It does not independently place an order.
- `seller_identity@1` is a signed, 15-minute seller/merchant-bound Flow. It collects legal name, 11-digit NIN and explicit consent only inside WhatsApp; ordinary chat is rejected and redacted.
- Dojah is the selected NIN provider. Neo requires the provider legal name and registered phone to match the seller's verified WhatsApp identity, never requests BVN, and purges the NIN/legal name and their temporary hashes after every terminal attempt.
- The standalone signed `payment_method@1` remains a compatibility fallback. The primary checkout path keeps address, fresh quote, bank-transfer method selection, and review inside one `buyer_checkout@1` task. After the buyer taps `Pay Now` on the returned WhatsApp summary, Neo requests Paystack Pay with Transfer instead of a hosted checkout link; the provider returns a transaction-bound temporary account, Neo sends the verified details in WhatsApp, and the signed provider webhook remains authoritative for the later payment and order confirmation.
- The `buyer_checkout@1` dynamic Flow is implemented through migration `068_whatsapp_flow_runtime.sql`, published, and enabled inside the production closed-beta boundary. Its `View options` discovery CTA uses signed 30-minute actor/session/query bindings and the encrypted `POST /webhooks/whatsapp/flows` endpoint for `FILTERS`, authoritative cross-seller `OFFERS`, bounded three-offer `COMPARE`, grounded `DETAIL`, seller-locked products and quantities, and cart review. A valid native one-store cart uses one `Checkout` CTA to launch the same Flow through technical screen `ADDRESS_ENTRY`, because a Meta entry screen cannot have an incoming Flow route. `ADDRESS` remains the normal address step reached from the in-Flow cart; both routes then continue through live `DELIVERY`, `PAYMENT`, and `REVIEW`. The latest confirmed address and supported preferences, or the exact staged values being edited, are prefilled without reusing a stale quote. Product imagery is restricted to exact configured hosts and fails closed to the Neo placeholder. Completion stages the existing cart, accepted quote, and digest-bound pending order action only; the returned WhatsApp summary exposes `Pay Now`, `Edit Checkout`, and `Cancel`, with `Pay Now` as the sole order/payment/inventory authority. Public access remains gated by exact-target provider certification.
- Checkout uses ranked offers for product lists. After saving a selection, the cart checks the search filters again. Each review runs one search and reads each selected variant separately for current price, stock, shop and external availability. Saved carts use their supplied variant IDs. The buyer checkout Flow tests cover a price crossing the filter during save and count the reads for a two-item review.
- **Compatibility/protected Flow classification (9 August 2026):** `delivery_address@1` and `payment_method@1` are configuration-selected rollback boundaries, not the primary enabled checkout route. `seller_identity@1` is a protected future boundary and is unavailable while its exact Meta Flow ID and certified non-disabled Dojah configuration are absent. All three have immutable contracts, signed token/response validation, expiry and zero-write tests, but the current Lab has no deployed IDs and does not represent them as complete browser-rendered Meta journeys. Do not activate, publish, or describe them as browser-tested until a separately configured compatibility/protected release requires that evidence.
- `whatsapp_flow_submissions` stores one redacted submission receipt per provider message, but it does not yet carry a general contract version, actor/subject binding, expiry, result digest, or media lifecycle.
- Native Meta document and location messages are parsed and sent. Inbound payment documents/images are fetched with bearer authentication, size/hash checked, content-sniffed, and stored through the existing private-upload boundary.
- WhatsApp payment receipts and buyer dispute evidence are private evidence only. A native return intake binds one owned order, issue, description and image/document before opening one audited case; neither evidence path echoes files into chat. Protected web remains the authorised viewer, not the default buyer intake.
- Delivery address captures bounded instructions and preferred window. A consented static location is bound to the same active checkout before address completion and quote staging.
- A Paystack production payout adapter now creates transfer recipients from Neo's resolved/confirmed bank account and submits outbox-backed transfers. Provider acceptance remains reconciling until signed or polled terminal evidence; transfer enablement stays behind the real-money switch and certification.
- Buyer web is order/task scoped; seller web is the merchant workspace; admin web is the human operations control plane. These roles remain valid.
- WF-00 now registers immutable `delivery_address` contract version `1`, its response schema, `DELIVERY_ADDRESS` start screen, 30-minute token expiry, buyer-checkout web fallback, and the actor/session/cart-or-group-deal bindings carried by HMAC-authenticated Flow tokens. Unknown keys, versions, screens, fields, binding drift, and expiry fail before conversation/domain handling. The published legacy `address` response and its former plain tokens remain accepted only against the same phone's active address checkpoint during the migration window. Submission persistence stores a token digest and redacts the token from the submission payload. No Meta asset was published and no live provider was contacted.

## Surface ownership matrix

| Capability | Primary surface | Retained fallback | Boundary |
|---|---|---|---|
| Product discovery | Meta multi-product list with the best 3–5 current matches | Dynamic buyer-checkout Flow on explicit show-more/filter/compare request, then lists/buttons/chat and public web fallback | Backend catalogue facts remain authoritative; never send separate preview images before the list; cross-seller comparison is allowed before one offer locks checkout to one shop. |
| Variant/quantity choice | Dynamic Flow | Store-scoped native catalogue and chat retry | One Flow cart contains one shop only; no inventory reservation on selection alone; legacy selection never auto-opens web checkout. |
| Delivery address | Flow | Checkout web | Stage only; revalidate before confirmation. |
| Delivery option | Flow or bounded buttons | Checkout/tracking web | Quote ID, amount, currency, provider, and expiry must be live facts. |
| Checkout details | One `buyer_checkout@1` Flow | Checkout web | One CTA collects/reviews address, a fresh quote, and payment method; Flow prepares a pending action, WhatsApp exposes `Pay Now` / `Edit Checkout` / `Cancel`, and only provider-confirmed payment confirms the order. |
| Payment | Flow method approval plus provider-issued transfer instructions in WhatsApp | Plain-chat retry or human support | Flow does not confirm settlement. The provider webhook is authoritative; direct card fields remain gated by PCI/provider approval. |
| Group-deal participation | Flow | Group-deal web | Participation/order creation remains digest-bound and confirmed. |
| Order review | Flow | Order web | Delivered/completed ownership and one-review rules remain authoritative. |
| Dispute intake | Chat issue list, description, and native private media | Protected dispute viewer | Case creation requires authenticated order ownership, a return-eligible order, validated private evidence, and one current case. |
| Payment receipt | Flow media upload | Order web upload | Receipt is evidence only; it cannot confirm payment. |
| Order status and recent timeline | Authenticated chat read | Explicitly requested protected tracking web | Item-name lookup resolves only owned orders; WhatsApp shows payment, delivery, tracking number, and the latest bounded courier events. |
| Seller onboarding fields | Flow | Seller claim/dashboard web | The WhatsApp phone remains the identity anchor; no repeated phone entry. |
| Existing seller catalog | WhatsApp goal choice → protected Meta Embedded Signup and seller web preview | Start fresh with chat/web draft creation | Authorization is owner-bound; catalogs come only from the authorized Meta business; preview has zero catalogue/inventory writes; confirmation imports unpublished Neo drafts; disconnect separately revokes Meta access and purges the token; publication stays separate. |
| Single product draft | Chat plus optional Flow | Seller catalogue web | Drafting is non-consequential; publication remains explicitly confirmed. |
| Seller verification | Signed Flow only | Plain-chat restart instruction | NIN is encrypted only while queued, verified by Dojah, then purged; no BVN. |
| Payout-account consent/handoff | Flow or button | Seller payout web | Account resolution and explicit name confirmation remain protected. |
| Seller catalogue/order/customer/payout lists | Native chat summaries/actions | Seller web for persistent multi-record work | Configured app URLs never replace the native seller entry action. |
| Admin queues and decisions | Admin web | None beyond alert links | Step-up auth, roles, CSRF, notes, evidence, and audit remain web-only. |

## Target architecture

### Channel adapter

Create a WhatsApp-specific Flow layer outside `src/platform/`:

- `src/whatsapp-flow-contracts.ts`: versioned Flow definitions, screen names, response schemas, fallback paths, and supported capabilities.
- `src/whatsapp-flow-token.ts`: authenticated Flow tokens binding tenant, domain, flow key/version, user, session, subject, pending action, issued time, and expiry.
- `src/whatsapp-flow-runtime.ts`: outbound Flow construction, response parsing, contract lookup, validation, deduplication, and mapping into a channel-neutral turn/result.
- `src/whatsapp-flow-media.ts`: Meta media retrieval, cryptographic verification/decryption where required, MIME/content checks, bounded download, private storage, and cleanup.
- `src/commerce-whatsapp-flows/`: Commerce-owned per-Flow field schemas, copy, staging rules, facts, blockers, and fallback decisions. Its `index.ts` composes registrations; each feature slice owns a separate module.

`src/whatsapp.ts` remains the integration facade initially, but new Flow business behavior belongs in the Commerce registration rather than new Flow-specific branches in the monolith.

### Platform Core boundary

The platform Core receives only validated structured-interaction facts or action inputs through the existing composition root and registered Commerce tools. It must not import Meta types, Flow JSON, Flow IDs, screen names, media references, or WhatsApp copy.

### Durable state

Evolve Flow persistence with a forward-only migration:

- tenant and domain
- stable conversation/session ID
- flow key and immutable contract version
- actor and subject type/ID
- authenticated token digest, never the reusable raw token
- provider message ID and provider timestamp
- response schema version and redacted payload digest
- lifecycle status: `received`, `validated`, `media_pending`, `staged`, `awaiting_confirmation`, `completed`, `rejected`, `expired`, `superseded`, or `failed`
- linked pending-action ID, private-upload IDs, and terminal result reference where applicable
- failure code safe for operations and metrics

The provider message ID remains the delivery deduplication key. A separate domain idempotency key protects the staged business result.

### Confirmation rule

Flow completion is strong transport evidence, not business authorization. Consequential tasks follow:

`Flow completion -> validate/bind -> stage -> show canonical summary -> explicit action-specific confirmation -> revalidate live state -> execute once`

This applies to checkout, group participation, address changes, product publication, refunds, payouts, fulfilment, and any later consequential Flow.

Read-only tasks and evidence submission may complete without an additional confirmation only when they do not change commerce state beyond creating the explicitly requested evidence/review record and all ownership/precondition checks pass.

### Fallback rule

Every Flow registration declares a web fallback and a plain-chat recovery message. Use the fallback when:

- no published Flow ID is configured;
- the client/device does not support Flows;
- the customer-service window prevents the intended interactive send and no approved template applies;
- the token or underlying subject expires;
- the Flow contract version is unsupported;
- live product, cart, quote, order, or ownership state changed;
- media cannot be downloaded, decrypted, validated, or stored;
- Meta reports unhealthy Flow delivery; or
- the user explicitly asks for a link or desktop experience.

Fallback is not allowed to weaken the original authorization or confirmation requirement.

For `buyer_checkout@1`, a delivery failure stays inside Neo's WhatsApp conversation: the buyer receives the exact native product/seller list recovery and can retry the signed Flow. Neo does not open the merchant's chat or merchant web checkout on the buyer's behalf. Public web remains available only as an explicit user-requested or persistent-task surface.

## Worker execution contract

The following applies to every WF implementation ticket unless that ticket explicitly narrows it further.

### Workdir

`/Users/Abdul/Desktop/code/neo-app`

### Ownership

- A worker owns only the files listed in its slice plus new tests named for that slice.
- The worker is not alone in the codebase and must not revert, overwrite, stage, or clean another worker's edits.
- `src/whatsapp.ts`, `src/env.ts`, `src/dev-server.ts`, `src/commerce-whatsapp-flows/index.ts`, shared documentation, and migration ordering are integrator-owned collision points. Feature workers propose the smallest integration patch and leave final composition to the primary integrator.
- New Flow features live in separate files under `src/commerce-whatsapp-flows/` so WF-03 through WF-06 can be reviewed independently.

### Constraints

- Preserve every global non-goal and safety boundary in this plan.
- Characterize current behavior before changing it; do not rewrite unrelated WhatsApp, web, provider, or domain code.
- Do not publish assets, call live providers, deploy, remove a fallback, or broaden public claims.
- Do not bypass registered Core/Commerce contracts with a direct database or provider shortcut.

### Verification and report

Each worker runs the focused tests named by its slice and reports:

- `Status: DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT`
- files changed
- requirements satisfied
- exact tests/checks run and results
- risks, assumptions, and follow-up

The primary integrator owns the complete PostgreSQL suite, benchmark, typecheck, docs, diff, cross-slice integration, and final handoff update.

### Required review prompts

Run both reviews against the actual files and diff for every slice:

1. **Spec-compliance review:** “Review WF-NN against `docs/NEO_WHATSAPP_FLOWS_PLAN.md`. Inspect the actual diff and tests. Report every unmet requirement, boundary violation, missing failure case, or out-of-scope change. Do not modify files.”
2. **Diff/code-quality review after fixes:** “Review the final WF-NN diff for correctness, security, ownership, confirmation, idempotency, redaction, media safety, fallback parity, maintainability, and unintended behavior changes. Inspect actual files and tests. Do not modify files.”

## Implementation slices

### WF-00 — Contract registry and characterization

**Status:** Complete on 18 July 2026. `src/whatsapp-flow-contracts.ts` owns the first typed registry and `src/whatsapp-flow-token.ts` owns authenticated, expiring bindings. Existing address/cart/group-deal tests preserve staging, quote, confirmation, replay, redaction, and no-write behavior; focused contract/token/integration tests cover the rejection boundary and legacy migration path.

**Goal:** Establish one typed Flow registry and preserve the existing address behavior before adding features.

**Owned files:**

- new `src/whatsapp-flow-contracts.ts`
- new `src/whatsapp-flow-token.ts`
- focused integration changes in `src/whatsapp.ts` and `src/env.ts`
- new focused tests plus existing WhatsApp tests

**Requirements:**

- Register `delivery_address` as the first Commerce Flow with a version, response schema, start screen, token bindings, expiry, and web fallback.
- Reject unknown Flow keys, versions, screens, response fields, cross-session tokens, actor/subject drift, and expired tokens before domain handling.
- Preserve the current address staging, quote, confirmation, replay, redaction, and no-write-on-revalidation-failure behavior exactly.
- Keep compatibility with the currently published address Flow during the migration window.

**Verification:** focused unit tests, existing address/cart/group-deal PostgreSQL tests, provider payload tests, typecheck, benchmark, docs check, and diff check.

### WF-01 — Generic submission lifecycle and observability

**Goal:** Make every Flow completion durable, versioned, deduplicated, inspectable, and safe to retry.

**Owned files:**

- new `src/whatsapp-flow-runtime.ts`
- next forward-only Flow-contract migration
- `src/commerce-whatsapp-flows/index.ts` plus the address registration module
- focused runtime and migration tests

**Requirements:**

- Parse structured JSON without silently dropping arrays/objects, then validate against the registered schema.
- Persist receipt before processing and converge duplicate webhook delivery on one result.
- Record redacted lifecycle transitions and correlated telemetry without storing secrets.
- Support supersession when a newer cart, quote, order, workflow checkpoint, or Flow version invalidates the submission.
- Map the validated completion into the existing channel-neutral composition root and registered Commerce handler.

**Verification:** duplicate, late, malformed, cross-domain, cross-session, unsupported-version, and two-connection race tests against PostgreSQL.

### WF-02 — Safe Flow media pipeline

**Status:** Complete for native Meta image/document transport used by payment receipts, including authenticated bounded download, digest/content validation, private storage, ownership binding and rollback. PhotoPicker/DocumentPicker arrays embedded inside a Flow response remain outside this image-backed slice.

**Goal:** Reuse Neo private-upload guarantees for Meta `PhotoPicker` and `DocumentPicker` responses.

**Owned files:**

- new `src/whatsapp-flow-media.ts`
- focused extensions to `src/uploads.ts`
- Flow runtime integration and tests

**Requirements:**

- Download with strict time, redirect, host, and byte bounds.
- Verify Meta-provided encrypted/plaintext hashes and HMAC, decrypt with the documented algorithm where the endpoint path requires it, and reject any mismatch.
- Sniff content independently of declared MIME type and apply Neo's existing purpose-specific extension/type/size policy.
- Store only through private upload storage and bind every object to owner, order, purpose, Flow submission, and retention policy.
- Remove objects after metadata failure, rejected staging, expiry, or explicit deletion using the existing best-effort cleanup rules.
- Persist no CDN URL, encryption key, HMAC key, raw media payload, or unredacted filename in ordinary messages or traces.

**Verification:** cryptographic fixtures, malicious/mismatched file tests, oversized/timeout tests, duplicate media completion, storage rollback, ownership isolation, retention/deletion, and PostgreSQL lifecycle tests.

### WF-03 — Buyer checkout, payment-method, and review Flows

**Status:** Published and enabled for the closed beta on 21 July 2026 with `WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED=true`; public access remains blocked by the existing tester boundary and incomplete exact-target Meta certification. On 25 July 2026, the exact 11-screen unified native-cart JSON from commit `0d62d6c` was uploaded, structurally matched, published as Meta Flow `1566653258396261` with zero validation errors and `AVAILABLE` health, switched into production, and rolled out through a healthy deployment. Published Flow `1580494026781035` remains the immediate asset rollback. Commit `e537427` was then deployed healthy, and Meta accepted one bounded native product-card canary for an existing synced Dapper Footwear item to the configured closed-beta tester. That canary invoked no cart, order, payment, shipment, courier-booking, or money-movement path. On 26 July 2026, a tester device proved the saved cart and `Checkout` launch reached the endpoint, but Meta then sent a versionless request that the strict parser rejected with HTTP 400 before the unified checkout could render. Neo now treats only versionless `INIT` and health requests as Data API `3.0`, while keeping `data_exchange` and `BACK` strict; empty-code and message-only client diagnostics are also acknowledged and recorded. A fresh device retry remains required to confirm rendering. The full catalogue description refresh did not run because the current exact `meta_catalogue/meta` certification remains fail-closed: three safe automated credential checks passed, while nine reviewed recovery/operations checks remain incomplete. A normal search presents the best three-to-five current catalogue matches in one Meta multi-product list without separate preview images. An explicit `Show more`, filter, comparison, or view-options request opens signed `buyer_checkout@1` for rich discovery through `FILTERS`, `OFFERS`, `COMPARE`, and `DETAIL`, followed by seller-locked `PRODUCTS` and `CART`. A valid native one-store cart uses a single `Checkout` CTA to launch the same Flow through technical screen `ADDRESS_ENTRY`, because a Meta entry screen cannot have an incoming Flow route. `ADDRESS` remains the normal address step reached from the in-Flow cart; both routes continue through `DELIVERY`, `PAYMENT`, and `REVIEW`, and `SHOP` remains the seller-first recovery screen for old mixed native carts. Discovery launches bind the accepted conversation product/category separately from explicit budget, colour, size, and seller-location filters. Checkout launches bind the exact saved cart and prefill the buyer's latest confirmed address and supported preferences, while `Edit Checkout` reuses the exact staged values from the superseded authorization. Every checkout still obtains a fresh quote. Fully composed dynamic headings prevent unresolved Flow placeholders, and selected filters remain visible even when they currently return no stock. The endpoint revalidates current catalogue, trust, reviews, safe location, price, stock, and filters on each exchange. A buyer can compare at most three offers, selecting one locks the Flow-local cart to its store, and unproved delivery/return claims are never rendered. Exact-host product image fetching is bounded and fails closed. Existing standalone address/payment Flows and store-scoped native lists remain compatibility fallbacks only while the unified checkout feature is disabled. Inbound native catalogue carts accept Meta commerce quantities and item prices as either JSON numbers or numeric strings; every Meta `order` message remains a deterministic cart attempt so malformed rows receive bounded recovery instead of model planning. If the unified checkout launch is definitively rejected, Neo says the cart is saved and exposes `Resume Checkout` and `Get Help`. Each queued launch carries its exact bound fallback; a definitive Meta rejection preserves the structured provider error and queues that fallback once, while ambiguous outcomes remain in reconciliation to prevent duplicate buyer replies. Meta's observed production rejection identified the exact invalid field: a 73-character interactive footer exceeded the 60-character limit. Interactive serialization now bounds every footer to 60 characters and the buyer-checkout footer is shorter. Flow completion stages only the cart, quote, and pending action, then WhatsApp shows the full summary with `Pay Now`, `Edit Checkout`, and `Cancel`. Only digest-bound `Pay Now` creates an awaiting-payment order, inventory reservation, and payment request. Only the signed provider callback confirms payment, moves the order to paid, notifies the seller, and gives the buyer an order-bound tracking action. The delivered milestone exposes native 1–5-star review actions plus `Get help`. The buyer is never asked to contact the seller. Meta publication is an operational asset version; replacement assets must validate with zero errors before the configured published ID changes. The remaining public-provider callback, fallback, expiry, replay, outage, and reconciliation certification drills are not grounds for a public capability claim.

**Goal:** Complete the highest-value non-media buyer tasks inside WhatsApp.

**Owned files:**

- Commerce Flow definitions for `buyer_checkout`, `payment_method`, and `order_review`
- buyer action/read adapters and narrow WhatsApp integration
- focused Flow and existing checkout/review tests

**Requirements:**

- Checkout Flow captures only missing structured fields; it reuses known cart, phone, and valid address facts instead of asking again.
- Dynamic options come from current variants, inventory, delivery quotes, and policies, never static Flow copy or model knowledge.
- Completion stages the exact cart/address/quote snapshot and renders the canonical pending-action confirmation; it creates no order/payment before confirmation.
- Before checkout authorization, the signed payment-method Flow binds buyer, session, pending checkout action, amount, currency, provider capability, and expiry. Its explicit submission stages only that exact method choice; it cannot create the pending order, contact the provider, or confirm settlement.
- The first supported method is Paystack Pay with Transfer. Neo creates the charge server-side, sends the temporary provider account in WhatsApp, and never redirects the buyer to Neo web or a hosted checkout for this method.
- Card entry remains unavailable until current PCI evidence and provider enablement are recorded. Unsupported provider/method combinations fail closed rather than silently falling back to a hosted URL.
- Review Flow is available only to the verified buyer of a delivered/completed order and preserves the one-review and comment-length rules.
- Web checkout and web review remain equivalent fallbacks.

**Verification:** stale cart/price/stock/quote, duplicate completion, wrong buyer, expired token, Flow-to-web and web-to-Flow resume, no-write-before-confirmation, and parity tests.

### WF-04 — Dispute and payment-evidence Flows

**Status:** Payment evidence and buyer dispute intake are complete through native WhatsApp image/document messages. A dedicated multi-field dispute Flow remains optional; protected web remains the authorised evidence viewer and operational case surface.

**Goal:** Let buyers submit evidence without leaving WhatsApp after the media foundation is proven.

**Dependencies:** WF-02 and the existing buyer order-auth/ownership contracts.

**Owned files:**

- Commerce Flow definitions for `dispute_intake` and `payment_receipt`
- dispute/payment receipt adapters
- focused integration tests

**Requirements:**

- Bind the Flow to one verified buyer and order; never trust an order number entered into the form.
- Dispute reasons and evidence requirements come from the current backend policy.
- Receipt upload creates evidence only and never marks payment confirmed.
- Dispute creation preserves legal order transitions, atomic audit state, and one current case behavior.
- Native and web intake create the same private-upload and domain records; web remains available when explicitly requested or operationally required.

**Verification:** wrong-order/wrong-owner media, invalid purpose, duplicate receipt/case, upload rollback, case-state drift, admin protected retrieval, privacy deletion, and channel-parity tests.

### WF-05 — Seller onboarding and single-product draft Flows

**Current native-chat slice:** Seller entry now exposes only the highest-priority executable action. A generated shop name has one owner-bound, audit-backed change with an exact old/new confirmation and a database-enforced once-only boundary. Product draft questions use plain text when the answer is arbitrary, preserve explicit price/stock facts supplied out of order, and show buttons only for bounded choices. Media failures keep the draft, hide internal diagnostics, and offer retry or continue-without-photo. This closes the immediate chat defects; the optional multi-field Flow below remains future work rather than an availability claim.

**Goal:** Use Flows for bounded seller input while keeping operational work in the dashboard.

**Owned files:**

- Commerce Flow definitions for `seller_onboarding` and `product_draft`
- seller workflow/checkpoint adapters
- focused seller Flow tests

**Requirements:**

- Reuse the WhatsApp phone and silently created merchant/store; never ask the seller to register or repeat the phone.
- Onboarding captures only missing safe business fields.
- Keep a single arbitrary field in chat. Use the product Flow only when several structured fields are missing or the seller explicitly opens the form; preload every already known fact so switching surfaces does not repeat a question.
- Product Flow captures one product's structured fields and optional media, then creates or updates a durable draft checkpoint only. Its screens and footer actions must match the actual next state; do not advertise commands that are absent from the rendered surface.
- Flow/chat media recovery uses safe error codes and preserves all accepted fields. The seller sees only retry or continue-without-photo, while internal hash/provider details stay in protected diagnostics.
- Publication remains a separate explicit command with current ownership, media, price, stock, and checkpoint revalidation.
- Multi-product catalogue management, inventory tables, order inbox, customers, analytics, and payouts remain seller-web responsibilities.

**Verification:** incomplete/resumed Flow, duplicate completion, ownership mismatch, stale checkpoint, out-of-order fields, invalid media with no technical leakage, exact next-action rendering, no implicit publish, support interruption/resume, and dashboard parity tests.

### WF-06 — Protected verification and compact status hybrids

**Status:** Seller NIN verification is code-complete with Dojah, no BVN, signed Flow-only input, exact seller/session/merchant binding, immediate terminal purge, minimal outcome persistence, certification gating and focused Postgres tests. Live use awaits the production provider/account/compliance inputs in `docs/NEO_PRODUCTION_BETA_ACTIVATION.md`.

**Goal:** Use Flow for the minimum provider-approved identity input and bounded read experiences without replacing persistent workspaces.

**Owned files:**

- Commerce Flow definitions for `seller_identity` and optional `order_status_summary`
- protected-handoff and authenticated-read adapters
- focused tests

**Requirements:**

- Seller identity Flow collects legal name, NIN and explicit consent only after signing and binding the seller, session and merchant. It never redirects identity input to Neo web or accepts identity input from chat.
- It never requests BVN, OTP, bank login or provider credentials. The NIN and legal name are encrypted while the request is queued and purged after success, rejection or provider failure.
- The provider result must match both legal name and the NIN-registered phone to the seller's verified WhatsApp phone before `identity_verified` is granted.
- Order status Flow/chat shows an authorised current summary plus a bounded recent courier timeline. In ordinary chat, a buyer may name a purchased item instead of supplying its reference. Neo resolves only a unique buyer-owned order, otherwise shows that buyer's bounded purchase list, and still requires the authorized status read before disclosure. Protected web is optional persistent detail, never an automatic CTA.
- Payout-account or recipient Flows may collect consent/intent only; resolved-name confirmation and hosted verification preserve their current protected contracts.

**Verification:** consent absence, injected/unknown fields, wrong merchant/order, expired or cross-session token, provider-disabled state, terminal purge, name/phone mismatch, stale read facts, and zero-effect replay tests.

### WF-07 — Fallback parity, device policy, and web positioning

**Goal:** Make the channel choice deterministic and prevent unsupported clients from becoming dead ends.

**Owned files:**

- surface-selection policy in Commerce response composition
- buyer/seller web fallback links and recovery copy
- documentation and parity tests

**Requirements:**

- Select button/list, Flow, web CTA, or plain text from the actual next step and current capability state.
- Retain public shareable pages, optional persistent tracking, seller workspaces, protected evidence/provider ceremonies, and all admin pages.
- Provide a direct web link when Flow availability is unknown or the user requests desktop/web.
- A Flow failure resumes the same goal and checkpoint; it does not reset discovery, cart, seller draft, or support state.
- Record channel selection and fallback reason without fingerprinting the user's device beyond data Meta already supplies and Neo needs operationally.

**Verification:** Flow unavailable/disabled/unhealthy, expired assets, companion-device recovery, user-requested link, resume parity, accessibility copy, and no-loop tests.

### WF-08 — Meta assets, certification, and controlled rollout

**Status:** The setup command can create/update and explicitly publish all four assets with `--publish`, including the dynamic buyer-checkout endpoint URI; identity has an automated safe credential canary and exact certification target. Live evidence, Flow endpoint key registration, and asset IDs cannot be produced until operations supplies the required production accounts and credentials.

**Goal:** Publish and promote each Flow independently with evidence rather than treating code completion as live readiness.

**Owned files:**

- Flow JSON assets and validation scripts in a dedicated directory
- environment schema/example entries for versioned Flow IDs
- provider-certification extensions and operations documentation

**Requirements:**

- Keep one immutable published Flow asset per contract version; changes create a new version/ID.
- Validate Flow JSON, screen names, endpoint/data-exchange schema, fallback URL, and app environment before provider contact.
- Test candidate assets through Meta's web preview and the real public staging endpoint/worker/Cloud API path against a separate development-app test WABA. A physical device is periodic compatibility evidence, not the first release-candidate environment.
- Record exact environment, WABA/phone, Flow ID/version, app release, credential rotation label, callback, completion evidence, fallback evidence, and rollback path.
- Roll out per Flow behind independent flags; one unhealthy Flow must not disable unrelated WhatsApp commerce.
- Do not remove web fallbacks during this programme.

**Verification:** static diagnostics plus a mandatory `neo-whatsapp-staging-e2e-v2` run for the exact release and immutable image digest: real Meta test WABA/phone/Flow inspection, web preview, remote-asset match, encrypted public endpoint journey, signed public webhook completion, real Meta outbound reply, duplicate/late quiet-period assertion, fallback drill, health/metrics check, and zero order/payment/shipment/reservation evidence. Production promotion consumes that protected artifact; a device run is retained only for periodic client compatibility.

## Integration and review gates

For every slice:

1. Review the implementation against that slice's requirements and non-goals using the actual diff.
2. Run a second code-quality/security review after fixes, concentrating on ownership, confirmation, token binding, redaction, idempotency, media safety, and fallback behavior.
3. Run focused PostgreSQL tests first, then the complete PostgreSQL suite with zero skips.
4. Run `npm run ai:benchmark:baseline`, `npm run typecheck`, `npm run docs:check`, and `git diff --check`.
5. When a public route, provider callback, schema, environment variable, Flow asset, or capability boundary changes, update architecture, OpenAPI/public documentation where applicable, traceability, deployment guidance, and `AGENTS.md` together.
6. Do not claim Flow availability until the exact published asset and deployed target pass the provider-certification gate.

## Success metrics

Measure per Flow contract version and environment:

- send-to-open rate
- open-to-completion rate
- median completion time
- validation rejection rate by safe error code
- duplicate and late completion rate
- fallback selection and fallback completion rate
- post-Flow clarification/recovery rate
- task completion rate
- no-write-before-confirmation violations, target zero
- cross-actor/subject authorization failures, with no disclosed data
- media download/decrypt/validation/storage failure rate
- Flow health errors and version drift
- support contacts caused by the Flow

Product promotion requires improved or equal task completion without higher unsafe-write, ownership, support, or abandonment rates than the retained web path.

## Recommended execution order

The image-backed production slice and dynamic buyer checkout are complete in code: WF-00, native document/location transport from WF-02, `buyer_checkout@1` plus its bounded in-chat fallback in WF-03, native dispute intake/evidence in WF-04, and seller identity in WF-06. Item-name tracking now renders a bounded detailed WhatsApp timeline, seller entry remains native when web is configured, and creator payout requests show current chat summaries before protected execution. WF-08 can proceed only after the production accounts, contracts, credentials, encryption-key registration, funded balances and tester inventory in `docs/NEO_PRODUCTION_BETA_ACTIVATION.md` are supplied. WF-01, an optional dispute-specific multi-field Flow in WF-04, seller onboarding/product-form UX in WF-05 and remaining generalized fallback policy in WF-07 remain broader channel-platform work. Publishing or endpoint registration remains an explicitly approved operational action.

## References

- [Meta WhatsApp Flows reference](https://developers.facebook.com/docs/whatsapp/flows/reference)
- [Meta Flow guides](https://developers.facebook.com/docs/whatsapp/flows/guides)
- [Meta Flow response handling](https://developers.facebook.com/docs/whatsapp/flows/guides/receiveflowresponse)
- [Meta media upload components](https://developers.facebook.com/docs/whatsapp/flows/reference/media_upload)
- [WhatsApp Flows Tools](https://github.com/WhatsApp/WhatsApp-Flows-Tools)
- `docs/NEO_SPEC.md`
- `docs/ARCHITECTURE.md`
- `docs/PROVIDER_CERTIFICATION.md`
- `src/whatsapp.ts`
- `src/uploads.ts`
- `src/web.ts`
