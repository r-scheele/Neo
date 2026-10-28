# NEO SYSTEM AUDIT

Audit date: 8 August 2026
Scope: local Commerce, seller operations, Homes, public/protected web surfaces, canonical WhatsApp Flows, provider configuration, failure boundaries, and real-platform readiness.
Method: browser-driven WhatsApp Lab and web testing, PostgreSQL state inspection, console/network/log review, focused and full automated tests, live OpenAI calls, read-only Meta Graph checks, missing-key/database failure simulations, and contained remediation.

## 1. EXECUTIVE SUMMARY

Neo is **ready for local end-to-end testing; external configuration remains**.

- Overall health: the production-shaped local path is coherent and recoverable. No P0 or unresolved P1 application defect remained after remediation and final regression testing.
- Core buyer journey: demonstrated from natural-language discovery through the signed checkout Flow, exact `Pay Now` boundary, deterministic payment callback, tracking, and updated fulfilment state.
- Core seller journey: demonstrated from paid-order review through explicit acceptance, preparation, ready-for-dispatch, quote review, and dispatch confirmation.
- Checkout: works locally without creating an order before the final digest-bound confirmation. Repeated confirmation is idempotent.
- WhatsApp Flow: the canonical buyer checkout works in the local test renderer and through Neo's encrypted Flow endpoint. All canonical assets pass local structural validation.
- Meta validation: read-only Graph inspection found the configured buyer Flow `PUBLISHED`, `AVAILABLE`, and with zero validation errors. The mutation-capable validator correctly refused it because that command accepts only a `DRAFT` target.
- External integrations: OpenAI and the read-only Meta target were reachable. Payment, logistics, private uploads, identity, refunds, payouts, Homes routing, catalogue import, and official-device qualification remain mocked, disabled, missing exact configuration, or awaiting external evidence.
- Phone-free testing: yes. The Lab exercises the signed webhook, durable inbox/worker, Platform/Commerce runtime, encrypted Flow endpoint, PostgreSQL, callbacks, and captured outbound message shapes without sending to Meta. It is not proof of official WhatsApp client rendering or live provider delivery.

## 2. TESTED SURFACES

- Browser WhatsApp Lab at `http://127.0.0.1:4391`, backed by an isolated `neo_lab_system_audit` PostgreSQL database and runtime on port `4390`.
- Buyer chat: discovery, offer selection, Flow open, cart, address, delivery, payment choice, review, Back, cancel/rebuild, completion, repeated `Pay Now`, payment callback, and tracking.
- Seller chat: order list/detail, decline-to-act, exact acceptance confirmation, preparing, ready for dispatch, quote refresh, dispatch review, and exact dispatch confirmation.
- Homes chat: mover listing, seeker demand, comma-form area input, media misuse, match, interest, both consent steps, and introduction.
- Inspector: inbound/outbound payloads, nested Flow replies, sessions, lifecycle/audit events, queues, orders, payments, and Homes privacy fields.
- Public web at `http://127.0.0.1:4490`: home, privacy, terms, data deletion, waitlist, seller, admin, creator, docs, and development docs.
- Web validation: empty/invalid/valid/duplicate waitlist submissions; unknown seller/admin/creator claims; missing store/order routes; health, readiness, provider, and queue endpoints.
- Browser console and network: no console errors; Lab root, snapshot, and message requests completed successfully; no failed external browser requests.
- Runtime failures: unavailable PostgreSQL, missing Meta credentials, missing Paystack credentials, missing Sendbox credentials, missing OpenAI credentials, missing MinIO credentials, missing Flow keys, and missing catalogue-import keys.
- Provider checks: live OpenAI planner/conversation smoke suites; read-only Meta WABA connection and Flow status; local provider health and certification status.
- Automated surfaces: Flow contracts/assets, WhatsApp Lab integration and Playwright browser path, Homes domain/matching/search, web/security, WhatsApp conversations, persona evidence, full PostgreSQL suite, environment/docs/type checks, baseline evaluation, dependency audit, and diff integrity.

Final clean verification:

| Gate | Result |
| --- | --- |
| Environment validation | PASS; local configuration valid and selected providers fail closed |
| TypeScript | PASS |
| Documentation | PASS |
| Full PostgreSQL suite | PASS, 885/885; zero failures or skips |
| Canonical Flow assets and contracts | PASS, 4 assets / 142 renderer components / 23 tests |
| WhatsApp Lab integration | PASS, 8/8 |
| Playwright Lab E2E | PASS, 3/3: Commerce, Homes, and Lab controls/failure evidence/reset |
| Persona outcome matrix | PASS, 62/62 exact drivers |
| Assistant quality baseline | PASS, 12/12 scored turns; zero unintended writes |
| Live OpenAI smoke checks | PASS, planner 19/19 and conversation 6/6 |
| Meta read-only checks | PASS for WABA connection and checkout Flow status; `PUBLISHED`, `AVAILABLE`, zero validation errors |
| Meta DRAFT validator | Expected safe refusal: configured target is published, so no upload/mutation occurred |
| Dependency audit | PASS, zero vulnerabilities |
| Diff integrity | PASS |
| Lint | NOT RUN: no lint script exists |

9 August continuation evidence is local-only. It closes the audit's repository-side Lab-control, safe HTTP-correlation, capability-readiness, Flow-contract disclosure, and Homes route-time decision findings. The Meta rows above remain the 8 August read-only evidence; this continuation did not call Meta or any other live provider.

## 3. WORKING END-TO-END FLOWS

| Flow | Demonstrated result | Important boundary proved |
| --- | --- | --- |
| Buyer Commerce | Search to product, unified checkout, payment callback, and tracking | No order/payment before exact `Pay Now`; duplicate action did not duplicate money/order state |
| Seller fulfilment | Paid order to acceptance, preparing, ready, quote, and dispatch confirmation | List/detail actions did not mutate; every consequential transition required current exact confirmation |
| Buyer after fulfilment | `Track order` returned the owned item, confirmed payment, and `Ready for dispatch` | Buyer intent stayed in buyer tracking and disclosed no other buyer's order |
| Buyer Flow navigation | Forward, Back, cancel, rebuild, completion, and encrypted data exchange | Browser screen and backend session remained aligned; Back refreshed the delivery quote where required |
| Homes supply and demand | Private listing to search, relevant match, interest, mutual consent, and introduction | Exact location stayed private; introduction required both current consents |
| Public waitlist | Validation, creation, and duplicate submission | Normalized, idempotent persistence |
| Protected-role claims | Seller, admin, and creator unknown-phone submissions | Neutral response did not disclose account/role membership |
| Planner path | Live OpenAI planner and conversation smoke checks | Structured outputs remained bounded to the Commerce contracts |

## 4. CLOSED REPOSITORY-SIDE FINDINGS

| Severity | Area | Current state | Evidence and consequence |
| --- | --- | --- | --- |
| P2 | Lab audit controls | FIXED | The real Lab now selects `fresh`/`commerce`/`homes`, switches conversations, safely resets only a leased validated loopback Lab database, arms timeout/ambiguous/retry/dead-letter/delivery-unavailable failures, and filters sanitized inbound/outbound/Flow/state/lifecycle/audit/queue/error evidence. Focused integration and browser tests exercise the consequential controls. |
| P2 | Compatibility/protected Flows | INTENTIONALLY_DEFERRED | Address and payment are configuration-selected rollback boundaries; seller identity is a protected future boundary. Their immutable contracts, signed validation, expiry and zero-write tests remain, but no deployed IDs exist in this environment and the Lab does not claim complete Meta browser journeys for unconfigured assets. |
| P2 | Homes travel-time evidence | INTENTIONALLY_DEFERRED | Route-time collection is not required for the controlled MVP. Current matching uses consented area and great-circle distance; no maps client or duration claim exists. A privacy-bounded adapter is a future product decision, not a local defect. |
| P2 | Promotion and provider closure | BLOCKED_EXTERNAL | Local certification status has no protected cases/evidence for the current candidate. The app correctly keeps promotion and consequential live effects closed. |
| P3 | HTTP request observability | FIXED | HTTP accepts only a bounded safe request ID or creates one, returns it in `x-request-id`, records it in structured logs, persists it into the durable inbox, and reuses it for lifecycle, retry and duplicate receipt processing. Focused tests reject unsafe input and prove propagation/redaction. |
| P3 | Lint gate | INTENTIONALLY_DEFERRED | The repository has no lint engine or formatting dependency. Adding a stack solely for this row would be speculative; TypeScript strict typecheck, tests, documentation validation, dependency audit and diff integrity remain the enforced static-quality gates. |

## 5. CONFIGURATION / API KEY BLOCKERS

No secret value is recorded here.

| Variable or service | Feature affected | Current behaviour | Local stub | Exact next step |
| --- | --- | --- | --- | --- |
| `META_WHATSAPP_DISPLAY_PHONE_NUMBER`, exact test recipient, deployed callback/device evidence | Real WhatsApp smoke and client rendering | Core WABA is reachable read-only, but no outbound/device test was run | Capture-only Lab | Bind one approved tester and run the bounded staging/device qualification |
| `WHATSAPP_NUMBER_ROUTES`, `WHATSAPP_ROUTE_ACCESS_TOKENS`, separate Homes WABA/phone | Real Homes transport | Homes is default-off and cannot borrow the Commerce route | Separate capture-only Homes Lab route | Provision the Homes number, route credential profile, allowlist, callback, and exact-target evidence |
| `META_WHATSAPP_ADDRESS_FLOW_ID`, `META_WHATSAPP_PAYMENT_FLOW_ID`, `META_WHATSAPP_VERIFICATION_FLOW_ID` | Compatibility address/payment and seller identity Flows | Contract-tested only; not activated | Local asset validation | Create/review exact assets only if these compatibility/protected paths are to be activated |
| `META_EMBEDDED_SIGNUP_CONFIG_ID` plus reviewed Meta App configuration | Seller catalogue import | Feature remains default-off | No-write preview/import tests | Complete App Review evidence, set the exact config ID, and certify a protected live authorization/revocation drill |
| Paystack exact environment/certification and money switches | Real buyer payment, refund, payout | Credentials are present for development checks, but mock payment is selected and money switches are off | Deterministic payment/payout providers | Qualify the exact Paystack target, callback, reconciliation, refund, and rollback cases before enabling money |
| `FLUTTERWAVE_WEBHOOK_SECRET` and provider selection | Alternative payment | Not selected; callback setup incomplete | Tested adapter contract | Supply exact sandbox/live webhook configuration only if Flutterwave is selected |
| Sendbox exact target certification | Real quote, booking, tracking | Development credentials exist, but mock logistics is selected | Deterministic logistics provider | Run quote/booking/callback/outage/recovery/rotation evidence on the exact target |
| `KWIK_CLIENT_ID`, `KWIK_CLIENT_SECRET`, `KWIK_WEBHOOK_SECRET` | Alternative logistics | Not configured or selected | Adapter tests | Configure only if Kwik becomes the chosen logistics provider |
| `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, bucket/region | Real private media/evidence | Mock upload provider is selected | Deterministic private upload provider | Provision a private bucket, lifecycle/CORS policy, credential rotation, and protected readback evidence |
| `DOJAH_APP_ID`, `DOJAH_PRIVATE_KEY`, exact target | Live NIN verification | Mock/disabled boundary; production path fails closed | Mock/disabled provider | Certify the exact Dojah target and purge/retry/rotation behaviour before enabling verification |
| Owner-approved physical Android with Nigerian SIM | Official WhatsApp regression | Owner device offered; protected USB runner setup and signed run remain | Android emulator is diagnostic only | Connect the approved phone and run the signed six-journey qualification without resetting it |

## 6. EXTERNAL INTEGRATION MATRIX

The configuration status column uses only the audit's required classifications. `PRESENT_BUT_UNVERIFIED` means a value exists, but the complete consequential live path was not safely exercised.

| Integration | Purpose and code boundary | Required config | Config status | Local test mode | Tested? | Result / failure behaviour | Blocks which features | Action required |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| PostgreSQL 17 | Durable state, queues, rate limits, and audit in `src/db.ts`, `src/durable-queue.ts`, `src/rate-limit.ts` | `DATABASE_URL` | READY | Real isolated databases | Yes | PASS; unavailable database fails startup clearly | None locally | Keep runtime/Lab/test targets separate |
| Meta WhatsApp Cloud API | Transport/parser in `src/whatsapp.ts`; routes in `src/dev-server.ts` | App/WABA/phone/token/webhook route | PRESENT_BUT_UNVERIFIED | Capture adapter | Protocol + read-only Graph | Read access PASS; missing selected-provider keys fail startup; send/client evidence absent | Real message delivery/client proof | Run bounded deployed callback/send/device qualification |
| Meta buyer checkout Flow | Runtime in `src/buyer-checkout-flow.ts`; crypto endpoint/token in `src/whatsapp-flow-endpoint.ts` and `src/whatsapp-flow-token.ts` | Flow ID, private key, exact callback | PRESENT_BUT_UNVERIFIED | Canonical renderer + encrypted endpoint | Yes | LOCAL PASS; META READ PASS; wrong/missing key fails closed | Official-client behaviour | Obtain protected real-device evidence |
| Meta compatibility Flows | Contracts in `src/whatsapp-flow-contracts.ts` | Address/payment/verification Flow IDs and key | MISSING | Contract tests | Yes, structurally | Structural PASS; activation remains unavailable | Activated compatibility/identity journeys | Create/bind only assets still required |
| Meta seller catalogue | Import in `src/seller-catalog-import.ts`; Graph commerce in `src/meta-commerce.ts` | Business/catalog/config/app review | MISSING | No-write fake provider | Yes locally | BLOCKED_CONFIG; feature flag and exact config fail closed | Live seller connection/import | Finish App Review and authorization/revocation evidence |
| OpenAI | Planner/provider in `src/commerce-conversation-provider.ts` and provider runtime | API key, model/base | READY | Deterministic fixture available | Yes, live | PASS; missing selected-provider key fails startup and planner failures produce safe replies | None in audited environment | Preserve schema/budget guards and monitor usage |
| Paystack | Payment in `src/payments.ts`; payout in `src/payout-provider.ts`; callbacks in `src/dev-server.ts` | Secret/webhook/provider evidence | PRESENT_BUT_UNVERIFIED | Deterministic providers | Yes locally | Local PASS; mock selected and money switches off; invalid callbacks fail closed | Real money and refunds | Certify exact target and enable independent switches |
| Flutterwave | Alternative payment in `src/payments.ts` | Secret + webhook secret | MISSING | Adapter tests | Contract only | Not selected; incomplete webhook config would fail selected-provider validation | Only Flutterwave payment | Configure only if selected |
| Sendbox | Quote/booking/tracking in `src/shipments.ts` | Base/key/webhook/evidence | PRESENT_BUT_UNVERIFIED | Deterministic provider | Yes locally | Local PASS; mock selected; signed callback/reconciliation tests pass | Real quote/booking/tracking | Qualify exact account and recovery cases |
| Kwik | Alternative logistics in `src/shipments.ts` | Base/client/secret/webhook | MISSING | Adapter tests | Contract only | Not selected; selected provider would fail key validation | Only Kwik logistics | Configure only if selected |
| MinIO/private object storage | Private evidence/media in `src/uploads.ts` | Endpoint/key/secret/bucket/region | MISSING | Private local double | Yes locally | Local PASS; missing selected-provider keys fail startup | Real receipts, returns, seller/Homes media | Provision and certify lifecycle/private readback |
| Dojah | Seller NIN verification in `src/nin-verification.ts` | App/private key/base/evidence | MISSING | Mock/disabled provider | Yes locally | Disabled path fails closed without a provider call | Live identity/payout eligibility | Provision and certify exact target |
| Signed-link authentication | Buyer/seller/admin/creator auth modules | `AUTH_SESSION_SECRET`; optional OTP pepper | READY | Real local HMAC/session boundary | Yes | PASS; missing required secret fails startup | Protected web and Flow/session links | Keep secret in managed deployment storage |
| Owner-held physical Android | Protected device qualification workflow | Approved USB device, protected self-hosted runner, phone/app target and job secrets | SETUP_PENDING | Emulator diagnostic only | Owner device available; no signed run yet | READY_FOR_OWNER_DEVICE_SETUP; emulator remains unacceptable | Promotion authorization | Connect the approved phone and run the signed exact-candidate workflow |
| Maps/route-time provider | Optional future Homes travel-evidence collector | No client/config contract exists | OPTIONAL | None | No | The controlled MVP makes no route-time claim and does not call a maps provider; matching uses area/distance | Travel-time scoring evidence only | Add a privacy-safe adapter only after an explicit product decision |
| Email and SMS | No Neo runtime integration | None | OPTIONAL | None | Not applicable | No hidden fallback or workflow dependency found | Nothing in current product | Do not add without a product requirement |
| Redis, external cache, search, vector store | No Neo runtime integration; PostgreSQL owns queue/search/cache facts | None | OPTIONAL | PostgreSQL | Not applicable | No hidden dependency found | Nothing in current architecture | Keep absent unless scale evidence requires it |
| External analytics/monitoring | No third-party client; bounded logs/lifecycle events in `src/observability.ts` and platform observability | None | OPTIONAL | Built-in events | Yes locally | PASS; safe HTTP correlation now joins the durable inbox/lifecycle trace without payload data | External dashboards only | Add a provider only with an explicit operational need |

## 7. FEATURE AUDIT MATRIX

| Area | Feature | Status | Evidence | Root cause | Severity | Next action |
| --- | --- | --- | --- | --- | --- | --- |
| Commerce | Buyer discovery and offer selection | PASS | Browser Lab + WhatsApp tests | — | — | Keep fixture and live-planner regression coverage |
| Commerce | Unified buyer checkout | PASS | Full browser path + Flow/WhatsApp integration | — | — | Real-client qualification |
| Commerce | Payment confirmation | PASS | Normal local callback route confirmed payment/order once | Live money intentionally disabled | — | Exact Paystack certification |
| Commerce | Buyer tracking | PASS | Browser after seller fulfilment + ownership tests | — | — | Real outbound rendering check |
| Seller | Paid-order fulfilment | PASS | Browser list/detail/confirm/preparing/ready/dispatch path | — | — | Real courier qualification |
| Seller | Catalogue import | BLOCKED_CONFIG | Protected local authorization/preview/import tests | App Review/config/evidence incomplete | P2 | Complete Meta review and exact target drill |
| Seller | Identity and payout | BLOCKED_CONFIG | Fail-closed mock/disabled tests | Dojah and money qualification absent | P2 | Certify providers separately |
| Homes | Listing/search/match/introduction | PASS | Local browser mutual-consent journey + Homes tests | Live route default-off | — | Provision separate route before external test |
| Homes | Exact-location privacy | PASS | Browser inspector and focused redaction/validation tests | — | — | Retain private-field regression tests |
| Homes | Travel-time evidence collection | INTENTIONALLY_DEFERRED | Controlled-MVP product decision in `NEO_HOMES_PRODUCT_STRATEGY.md` | Area/distance matching is sufficient; no route-time promise or collector exists | P2 | Revisit only if route-time ranking becomes a product requirement |
| Public web | Legal/docs/waitlist | PASS | Browser validation and HTTP tests | — | — | Keep docs synchronized |
| Protected web | Seller/admin/creator claims | PASS | Neutral browser result + enumeration regressions | — | — | Preserve neutral response contract |
| Lab | Production-shaped Commerce transport | PASS | Signed webhook, inbox, worker, runtime, Flow, callbacks | — | — | Keep running for local QA |
| Lab | Adversarial-control UX | FIXED | Real scenario/conversation/reset/failure/filter controls with integration and browser coverage | — | — | Keep controls constrained to the existing runtime and capture adapters |
| Observability | Lifecycle/audit/queue traces | PASS | Inspector + database events | — | — | Keep redaction gate |
| Observability | HTTP correlation | FIXED | Safe request header/generation, HTTP logs, inbox trace, duplicate/retry lifecycle tests | — | — | Preserve the bounded identifier/redaction contract |
| Release | Operational closure/promotion | BLOCKED_EXTERNAL | Provider health/certification returned no protected evidence | Evidence must come from deployed drills | P2 | Complete exact-target cases; do not manufacture evidence in code |

## 8. BUGS FIXED DURING AUDIT

| Severity | Symptom | Root cause | Fix | Regression evidence |
| --- | --- | --- | --- | --- |
| P1 | Back navigation could desynchronize the rendered Flow from its server session | `flow_session_id` was injected into screens that did not declare it | Kept responses schema-exact | Lab alignment test checks the field is absent |
| P1 | Delivery, payment, and review screens had incomplete Back behaviour | Safe reverse transitions were not defined | Added `DELIVERY -> ADDRESS`, `PAYMENT -> DELIVERY`, and `REVIEW -> PAYMENT`; delivery Back refreshes the quote | Buyer Flow and Lab integration tests |
| P1 | The sanitized inspector exposed a signed Flow token inside stringified `response_json` | Redaction did not parse nested JSON strings | Parse/redact/re-encode nested Flow replies | Lab test rejects the signed-token prefix in snapshots |
| P1 | Starting a second Lab on the same port could reset the active Lab database before failing | Port ownership was checked after destructive reset work | Preflight both ports before any database mutation | Duplicate-port preservation test |
| P1 | Homes accepted an exact numbered street address as a public area label | Area validation rejected coordinates but not address-like labels | Reject numbered street/house/flat/plot/block/unit patterns | Homes listing privacy assertion |
| P1 | Homes inspector exposed exact latitude/longitude | Generic snapshot redaction did not treat coordinates as private | Redact both coordinate fields to `[private]` | Lab coordinate-redaction test |
| P2 | Search for `Gwarinpa` did not match listing area `Gwarinpa, Abuja` | Area equality was too literal | Added safe first-area equivalence while rejecting conflicting cities | Matching tests cover positive and `Gwarinpa, Lagos` negative cases |
| P2 | Seller copy exposed `Ready_for_dispatch` and awkward “Marked ready done” text | Internal enum/action names were rendered directly | Added user-facing action copy and sentence-case status formatting | Seller WhatsApp fulfilment test |
| P1 | Buyer `Track order` could be routed into seller-order handling in the deterministic Lab planner | Seller keyword routing had precedence over buyer tracking | Added actor-aware buyer tracking precedence | Full Lab path and buyer tracking assertion |
| P2 | Initial Homes demand containing `Gwarinpa, Lagos` failed to parse the area | Initial area regex stopped at a comma | Accepted comma-form area labels | Homes natural demand test |
| P1 | A seeker video caption could silently become the missing area answer | Media captions entered the text answer path | Reject unexpected media for text/location questions and repeat the prompt without a write | Dedicated Homes media test and browser reproduction |
| P1 | Seller/admin/creator claim forms revealed whether a phone had a privileged profile | Unknown and known identities returned distinguishable public responses | Return the same neutral `202` acknowledgement and generic success copy | Three web enumeration tests + rate-limit regression update |
| P3 | Buyer status rendered `Ready For Dispatch` rather than product copy | Generic title casing treated every token as a title word | Use sentence-case status labels in runtime and replay | WhatsApp test and clean Lab restart/browser check |

## 9. REMAINING P0/P1 ISSUES

None found in the locally testable code path after the fixes above. This does **not** promote the system to production-candidate status: real WhatsApp, payment, courier, storage, identity, catalogue-import, and device evidence remain outside the local proof boundary.

## 10. TEST COVERAGE GAPS

- No official WhatsApp-client E2E runs in ordinary local/CI testing.
- The three non-checkout canonical Flows remain structural/endpoint contracts, not current Lab browser journeys: address/payment are rollback-only and seller identity is protected until separately configured.
- The Lab browser exposes deterministic scenario, conversation, reset, retry and evidence-filter controls; timeout, ambiguity, dead-letter and delivery-unavailable use the same capture adapter and focused integration coverage.
- Homes has no travel-time collector because route-time ranking is intentionally outside the current controlled MVP.
- Public web browser testing covered key routes and forms, not every authenticated admin/seller operation; those paths are primarily HTTP integration tests.
- No lint command is defined by deliberate dependency decision; strict TypeScript, tests, docs validation, dependency audit and diff integrity are the active static-quality gates.
- Local tests cannot prove provider rate limits, account permissions, template review, real callback timing, or official-client rendering.

## 11. REAL WHATSAPP TESTS STILL REQUIRED

Label: **REAL PLATFORM VERIFICATION REQUIRED**.

| Smallest required test | What it proves |
| --- | --- |
| One signed staging inbound message and exactly one outbound reply on the deployed candidate | Real callback routing, token/WABA/phone binding, worker delivery, and no duplicate response |
| Buyer Flow on the official client: INIT, filters/offers, Back, address, payment, review, completion | Meta client rendering, encrypted data exchange, keyboard/navigation behaviour, and no blank screen |
| Seller journey on the official client: order review and one non-money state transition | Interactive controls and exact confirmation copy render and route correctly |
| Pidgin, unclear grammar, and non-Commerce recovery journeys | Real-client response usability across the six required device personas |
| Media/location send and protected evidence receipt | Official payload shapes, privacy, upload, and rejection behaviour |
| One controlled provider outage/recovery without money movement | Retry/reconciliation copy and exactly-once outbound behaviour |

These must use the protected staging and owner-approved physical-Android evidence workflows. A local AVD or Meta preview is diagnostic only. The physical phone may be the owner's existing authenticated phone; qualification must preserve its app state and personal data.

## 12. ENVIRONMENT SETUP GAPS

- The sanitized variable-by-variable reference now exists at `docs/ENVIRONMENT_SETUP.md`, and `README.md` links to it.
- `.env.example` already groups provider selection, protected activation, Flow, Homes, and qualification fields; no credential was added to documentation.
- Missing live setup is operational rather than a hidden local variable: exact provider accounts, callbacks, credential versions, protected evidence, a separate Homes route, Meta review, and one owner-approved physical-Android qualification run.
- The environment validator fails fast for a missing selected-provider key and for unsafe production combinations. Database startup also fails clearly when PostgreSQL is unavailable.
- Neo intentionally has no Redis, vector database, email, SMS, or general maps/geocoding runtime. PostgreSQL owns durable queue/search/cache state. Homes route-time collection is an intentionally deferred product capability, not a missing current-MVP provider dependency.

## 13. DEAD / HALF-WIRED FEATURES

- Homes route-time evidence: no collector is implemented because the controlled MVP uses area/distance and makes no route-time claim.
- Address/payment-method/seller-verification Flows: maintained contract-only rollback/protected boundaries; no complete local browser activation or current deployed IDs are claimed.
- Seller catalogue import: implementation and zero-write tests exist, but activation is intentionally blocked by Meta review/config/evidence.
- Homes external transport: complete local domain/UI path exists, but its required separate number/WABA/route has not been provisioned.
- Protected promotion authorization: verifier/workflow exists, but there is no current signed staging/device evidence to consume.
- Lab failure controls: the UI selects scenario/conversation/failure/filter/reset controls over the existing HTTP/queue/runtime path; it has no direct business-action shortcut.

No duplicate Commerce runtime, hidden Redis/vector dependency, or silent live-provider fallback was found.

## 14. RECOMMENDED NEXT ACTIONS

### NEXT

1. Connect the owner-approved physical Android with its Nigerian SIM to the protected self-hosted runner and run the protected six-journey official-client qualification against one exact candidate without resetting or clearing the phone.
2. Deploy the isolated staging target and complete the signed Meta callback/Flow/queue/provider staging artifact without money movement.
3. Review and record the exact payment/logistics/storage/identity recovery cases before enabling any live effect switch.

### SOON

1. Finish Meta catalogue App Review evidence and the exact authorization/revocation drill before enabling seller import.
2. Provision the separate Homes WABA/phone/credential route and run a Homes-only beta test; never route Homes through Commerce.

### LATER

1. Remove compatibility Flow assets only after deployed callers and rollback needs are proven absent.
2. Revisit a dedicated lint engine only when the team selects a specific enforcement policy worth its maintenance cost.

## 15. FINAL VERDICT

**READY FOR LOCAL E2E; EXTERNAL CONFIG REMAINS**

Evidence supports a real local buyer, seller, payment-callback, tracking, and Homes mutual-consent loop through production-shaped HTTP, queue, persistence, runtime, and Flow boundaries. The contained defects found during adversarial use were fixed with regressions. The remaining blockers are explicit: official WhatsApp client/device proof, deployed callback evidence, exact provider qualification, real-money/courier/storage/identity activation, Meta catalogue approval, and a separate Homes route. None should be represented as completed by local code or tests.
