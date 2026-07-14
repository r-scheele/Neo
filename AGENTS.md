# Neo Engineering Handoff

This file contains the durable rules and current state needed to continue work safely. Keep it concise and update it whenever the architecture, provider boundaries, schema strategy, verification gates, or product scope changes.

## Read first

1. `README.md`
2. `docs/NEO_SPEC.md`
3. `docs/ARCHITECTURE.md`
4. `docs/audits/neo-conversational-commerce-architecture-audit.md`
5. `docs/NEO_OUTCOME_MESSAGING.md` when changing public claims
6. `docs/DEPLOY_COOLIFY.md` when changing deployment behavior

Use the repository and tests as the source of truth. Work on the highest-priority incomplete audit finding that can be delivered as one coherent slice, verify it, then record the next slice.

## Current state

- The commerce, WhatsApp, payment, delivery, dashboard, admin, review, dispute, privacy-intake, and private-upload foundations are implemented.
- Phase 7.2 security and production-readiness work is active.
- Safety Programme Phase 2 infrastructure is implemented and passes real-Postgres parity, but the phase is not closed: existing deterministic services still use the bounded synchronous statement compatibility surface and local development still permits SQLite.
- The runtime contract exposes async query/execute/transaction/lock methods and application SQL uses Postgres-numbered parameters. The remaining Phase 2 slice must port every service/test caller to those async methods and restrict SQLite to isolated pure/unit tests.
- The first async service micro-slice is complete: seller workspace store lookup, exact published-variant revalidation, and merchant-scoped order-detail reads now use `queryOne`/`query`, with WhatsApp and seller-web callers awaited end to end. A regression test disables all legacy database methods for these paths. The 278-test corpus passes on SQLite compatibility and in full against real Postgres.
- The second async service micro-slice is complete: seller catalogue summary/listing and merchant order-list reads now use the async contract. Seller web, WhatsApp orders/customers/payout views, and their tests await the new APIs; the legacy-method rejection test covers these reads too.
- The third async service micro-slice is complete: order-by-reference reads now use the async contract. Buyer order authentication, WhatsApp review/tracking, and buyer web tracking/dispute callers await the read end to end; the legacy-method rejection test covers this path. The full 278-test suite passes against real Postgres.
- The fourth async service micro-slice is complete: direct store-by-ID reads now use the async contract. Store creation returns the canonical record it persists without a follow-up legacy read; seller order detail, buyer tracking, and WhatsApp checkout-link callers await direct lookups. The legacy-method rejection test covers this path and all 278 tests pass against real Postgres.
- The fifth async service micro-slice is complete: owner-to-merchant lookup now uses the async contract. Seller magic-link creation and WhatsApp seller-workspace recovery await the lookup, all caller tests are async, and the legacy-method rejection test covers the path. The full 278-test suite passes against real Postgres.
- The sixth async service micro-slice is complete: phone-to-user lookup now uses `queryOne`, admin/seller authentication and all web/WhatsApp/test callers await it, checkout and group-deal writes use scoped async database transactions, and WhatsApp ingestion no longer holds a manual connection-wide transaction across awaited work. Processing failures are still persisted only after rollback. The rollback recovery test, 275 applicable SQLite tests, and all 278 real-Postgres tests pass.
- The seventh async service micro-slice is complete: user- and merchant-by-ID reads now use `queryOne`; user/merchant creation returns the canonical record it writes instead of performing a legacy follow-up read; role and merchant status/verification mutations plus their audit writes use the async contract. Authentication, identity, risk/payout, creator/affiliate, dispute, payment, web, WhatsApp, and test callers await the ported APIs. The legacy-method rejection test covers the new read/mutation/audit paths, 275 applicable SQLite tests pass, and all 278 tests pass against real Postgres.
- The eighth async service micro-slice is complete: direct product-, variant-, cart-, and order-by-ID reads now use `queryOne`/`query`. Product and variant creation/update/status plus inventory reservation/release/dispatch, cart and order creation, order status transitions, and manual payment reconciliation's order writes/audits use async transactions and statements. Affiliate, group-deal, payment, payout, shipment, seller-order, buyer/web, WhatsApp, provider-runtime, and test callers await the ported APIs. The legacy-method rejection test covers product/variant/order creation, lookup, inventory, status, and audit paths; 275 applicable SQLite tests pass, and all 278 tests pass against real Postgres.
- The ninth async service micro-slice is complete: payment, payment-receipt, shipment-quote, shipment, and tracking-event reads now use `queryOne`/`query`. Payment initiation, receipt submission/review, reconciliation, verified webhook processing, shipment quote/booking persistence, tracking callbacks, linked order transitions, and their audits use async statements and scoped transactions; shipment tracking no longer holds a manual connection-wide transaction. Payout, seller-order, buyer/web, WhatsApp, and test callers await the ported records. The legacy-method rejection test covers a direct payment-to-shipment lifecycle with confirmation, booking, tracking, order synchronization, and audits; 275 applicable SQLite tests pass, and all 278 tests pass against real Postgres.
- The tenth async service micro-slice is complete: durable inbox/outbox receipt, enqueue, claim/lease, completion/failure, replay, reconciliation, snapshot, and direct record reads now use the async database contract. Provider-runtime callback receipt, late-event eligibility, WhatsApp outbox delivery persistence, HTTP webhook/health callers, queue operations, and queued payment/shipment callers await the ported APIs. The legacy-method rejection test covers callback receipt/deduplication, inbox processing, outbox delivery, ambiguous reconciliation, replay, snapshots, and audit writes; 275 applicable SQLite tests pass, and all 278 tests pass against real Postgres.
- The eleventh async service micro-slice is complete: WhatsApp session, inbound/outbound message, webhook receipt, flow submission, decision, failure, and quality-review persistence now use the async database contract. Ingestion, payment notifications, conversation review, scripts, and tests await the ported APIs; manual WhatsApp send transactions were replaced with scoped async transactions. The strengthened legacy-method rejection proxy passes the proxy into transaction callbacks and proves a durable worker can persist a complete existing-user conversation without the compatibility surface. The full 279-test corpus passes: 276 applicable SQLite tests and all 279 tests against real Postgres.
- The twelfth async service micro-slice is complete: user, address, merchant, and store creation now use `execute`, and every web, WhatsApp, service, script, fixture, and test caller awaits the canonical returned record. The legacy-method rejection lifecycle creates all four foundational records behind the async-only proxy, while the worker regression now proves a brand-new WhatsApp contact can create its user, session, inbound/outbound messages, webhook receipt, and decision without the compatibility surface. The full 279-test corpus passes: 276 applicable SQLite tests and all 279 tests against real Postgres.
- The thirteenth async service micro-slice is complete: group-deal creation, ID/code/active search reads, product/store/merchant joins, participant reads/counts/inserts, deadline expiry, threshold conversion, participant/deal status writes, linked order creation, and group-deal audit writes now use async queries, statements, and scoped transactions. Web, WhatsApp, Phase 6, and group-deal test callers await the ported APIs. The legacy-method rejection lifecycle covers active joins, two-order successful conversion, completion audits, and deadline expiry; 276 applicable SQLite tests pass, and all 279 tests pass against real Postgres.
- The fourteenth async service micro-slice is complete: creator profile creation/lookups/review mutations, affiliate campaign and campaign-product creation/reads, creator-link creation/code/target reads, click and order-attribution events, linked order attribution, creator payout consumers, and their audit writes now use async queries, statements, and scoped transactions. Referral web routes, checkout, payouts, Phase 6, and creator/affiliate tests await the ported APIs. The legacy-method rejection lifecycle covers creator setup, campaign/link audits, tolerant invalid-code lookup, click persistence, and atomic order attribution; 276 applicable SQLite tests pass, and all 279 tests pass against real Postgres.
- The fifteenth async service micro-slice is complete: pending-action creation/replacement, direct/open lookup, digest-bound confirmation validation and conditional claim, expiry, completion, cancellation, and invalidation now use async queries, statements, and scoped transactions. Every WhatsApp and test caller awaits the ported APIs. The async-only regression covers replacement, invalid-token rejection, execution, completion, replay rejection, cancellation, invalidation, and expiry without legacy database methods; 277 applicable SQLite tests pass, and all 280 tests pass against real Postgres.
- The sixteenth async service micro-slice is complete: buyer order-auth challenge creation/recent lookup, atomic one-time verification and session creation, and active session reads now use async queries, statements, and scoped transactions. Buyer web and test callers await the ported APIs. The async-only lifecycle covers phone/order binding, resend detection, invalid and expired tokens, signed-cookie context, order scoping, replay rejection, and revocation; a two-connection Postgres race proves exactly one session is created. 278 applicable SQLite tests pass, and all 281 tests pass against real Postgres.
- The seventeenth async service micro-slice is complete: seller-auth challenge creation, atomic one-time verification and session creation, and active session reads now use async queries, statements, and scoped transactions. Seller web and test callers await the ported APIs. The async-only lifecycle covers phone/owner/merchant binding, invalid and expired tokens, signed-cookie context, merchant ownership, replay rejection, role-binding mismatch, and revocation; the two-connection Postgres race proves exactly one seller session is created. 279 applicable SQLite tests pass, and all 282 tests pass against real Postgres.
- The eighteenth async service micro-slice is complete: admin-auth challenge creation, role-revalidated atomic one-time verification and session creation, and active session reads now use async queries, statements, and scoped transactions. Admin web and test callers await the ported APIs. The async-only lifecycle covers admin-phone binding, hashed and invalid/expired tokens, role loss before claim without consuming the challenge, signed-cookie context, current-role downgrade, step-up timestamps, replay rejection, and revocation; the two-connection Postgres race proves exactly one admin session is created. 280 applicable SQLite tests pass, and all 283 tests pass against real Postgres.
- The nineteenth async service micro-slice is complete: admin dashboard search/counts, merchant-verification queue, payment-reconciliation queue, dispute-centre, and risk-page reads now use async queries. Admin web callers await the ported page APIs, and merchant risk aggregation no longer uses the compatibility surface or concurrent queries on one Postgres client. The populated async-only lifecycle covers dashboard merchant/order/payment/audit data, queue counts, latest-receipt selection, dispute evidence parsing, and deterministic risk flags. 281 applicable SQLite tests pass, and all 284 tests pass against real Postgres with deprecation tracing enabled.
- The twentieth async service micro-slice is complete: merchant payout-account resolution, merchant-scoped list/active/decryption reads, confirm/decline/replacement, KYC promotion, and their audit writes now use async queries, statements, and scoped transactions. Confirmation is serialized per merchant with an advisory lock, conditionally claims only pending records, and is backed by a partial unique index that permits only one confirmed account. Seller web and identity test callers await the ported APIs; there was no direct WhatsApp payout-account service caller to change. The async-only lifecycle preserves encrypted account numbers, exact bank/account resolution matching, explicit resolved-name confirmation, merchant ownership, decline/replacement history, `bank_verified` without full verification, single-active state, and redacted audits. A two-connection Postgres race proves the same pending account can be confirmed only once. 281 applicable SQLite tests pass, and all 284 tests pass against real Postgres with deprecation tracing enabled.
- The architecture audit originally identified two P0 findings: durable inbox/outbox processing and backend-owned action confirmation.
- Safety Programme Phase 0 is complete: backend-owned `place_order` confirmation, Paystack value/metadata verification, neutral catalogue labels, and quote-proven delivery summaries are implemented.
- Safety Programme Phase 1 is complete: verified callbacks are durably received before planning, provider commands use a transactional outbox, workers recover leases/retries/dead letters, and replay/reconciliation are audited.
- The next slice remains Safety Programme Phase 2: port order-review eligibility/context, create/get/order reads, merchant/product summaries, public review lists, and audit writes plus every catalogue, buyer-web, WhatsApp, and test caller. Preserve buyer ownership, delivered/completed eligibility, one review per order, published-only public aggregates, comment limits, deterministic ordering, and audit snapshots. Remove the compatibility surface only after every remaining caller is async, then restrict SQLite to isolated tests. Do not begin Phase 3 yet.
- `AUTOMATED_COMMERCE_WRITES_ENABLED` remains false by default. Production validation permits a deliberate controlled enable only when WhatsApp, payment, and logistics delivery modes are all `outbox`; live callback and reconciliation drills are still required before a production rollout.
- Live adapters exist for Meta WhatsApp, OpenAI, Paystack, Flutterwave, Kwik, Sendbox, and MinIO. Credentials and deployed callbacks still require environment-specific verification.
- The public page is `landing.html`; richer buyer, seller, and admin views are server-rendered from `src/web.ts`.

## Architecture rules

- Keep one TypeScript application until operational evidence justifies splitting it.
- Do not add a native mobile application during the MVP.
- Feature code uses domain service modules, not scattered SQL.
- Keep money as integer minor units and inventory changes append-only.
- Deterministic services own validation and durable commerce actions. The model may interpret language and propose constrained state, but it must not bypass service rules.
- Consequential WhatsApp actions use `pending_actions`: selection/cart/address only stage data, confirmation must carry the action ID and SHA-256 payload digest, and execution revalidates price, stock, address/pickup binding, quote, and expiry.
- Free-form confirmation such as “yes” must never create an order, payment, refund, cancellation, or courier booking.
- Every externally visible state transition must be idempotent and auditable.
- Provider callbacks must commit a redacted `inbox_events` record before planning. Meta sends, payment initialization, and courier booking must use `outbox_commands` in production; direct and outbox delivery must never both run.
- Stable provider keys are inbound event/response sequence for WhatsApp, order/payment attempt for payment initialization, and accepted quote for courier booking. Ambiguous non-idempotent timeouts require reconciliation, not blind retry.
- Postgres implements `PROCESS_ROLE=all`, `web`, and `worker`, but deployment remains single-instance until the async caller port closes Phase 2. Inbox claims already use `SKIP LOCKED`, advisory conversation locks, ordered provider markers, and compare-and-swap session versions; rate-limit buckets are shared in Postgres.
- New provider work enters through an adapter boundary. Production must reject test or mock fallbacks.
- Neo never collects raw card details. Payment confirmation comes from signed provider webhooks.
- Neo chat must not collect BVN or NIN. Any future regulated identity flow must be provider-hosted, protected, and consent-based.
- Seller and admin access uses first-party WhatsApp magic links, signed HTTP-only cookies, server sessions, role checks, and ownership checks. Do not add Clerk.
- Buyer order, dispute, and upload access must remain order-scoped and bound to the buyer's WhatsApp identity.
- Use the existing production web patterns directly. There is no separate UI-reference or generated design workspace.
- Do not market partial or planned capabilities as live; validate copy against `docs/NEO_OUTCOME_MESSAGING.md`.

## Provider boundaries

- WhatsApp: Meta Cloud API, signed/idempotent webhooks, native lists/buttons/catalogue when configured.
- AI: OpenAI Responses structured output for intent planning; durable actions stay in the application.
- Payments: Paystack or Flutterwave hosted checkout and signed webhook confirmation.
- Delivery: Kwik or Sendbox quotes, confirmed booking, and signed tracking callbacks. `manual` is the safe disabled production boundary.
- Buyer checkout delivery claims require a current provider quote with service, fee, window, and expiry. Stock and free-text descriptions are not delivery evidence.
- Uploads: local private files in test/local mock mode; MinIO-compatible object storage otherwise.
- Identity: Paystack bank-account name resolution for payout destinations. Regulated seller identity verification remains deferred.

## Local and verification commands

```sh
npm run dev
npm run env:check
npm run db:migrate
npm run db:migrate:postgres
npm run db:copy:postgres -- --sqlite file:... --postgres postgresql://...
npm run typecheck
npm test
npm run test:postgres
npm audit --omit=dev
npm run queue:ops -- inspect
```

There is no lint command. Do not claim lint passed.

Live checks such as `npm run ai:smoke:openai`, `npm run ai:eval:openai`, `npm run whatsapp:smoke:meta`, or catalogue synchronization require explicit credentials and may contact providers. Do not run side-effecting live commands as part of the normal test gate.

## Delivery discipline

- Inspect the real code path and existing tests before editing.
- Preserve unrelated local changes.
- Add or update tests for every changed behavior.
- Run focused tests during implementation, then the full quality gate before completion.
- Update `docs/ARCHITECTURE.md` and this file when a decision changes.
- Leave the development server running for inspection unless explicitly asked to stop it.
