# Neo Buyer and Seller Persona E2E Matrix

**Status:** Executable per-scenario outcome registry
**Date:** 28 July 2026
**Purpose:** Exercise every supported Neo buyer and seller capability without requiring a person to type every WhatsApp turn on a physical device.

## Testing model

Neo uses three test layers. Passing one layer does not replace the next layer.

1. **Automated persona E2E — authoritative functional gate.** Scripted buyer and seller phone identities submit signed mock Meta webhooks through `ingestWhatsAppWebhook`. The real router, conversation state, registered tools, PostgreSQL records, pending-action validation, order/payment/shipment services, provider callbacks, replay, and failure handling execute. Payment, logistics, identity, storage, and WhatsApp delivery use deterministic mock adapters.
2. **Local HTTP callback drill — transport gate.** Scripted Meta-shaped payloads are HMAC-signed and posted to `/webhooks/whatsapp` on the running application. This proves HTTP parsing, signature verification, durable receipt, worker dispatch, and outbound-provider payload construction.
3. **Physical WhatsApp certification — native-client gate only.** A designated device verifies how Meta actually renders Flows, catalogue products, lists, buttons, images, documents, locations, transfer instructions, notifications, and fallback copy. It is not the main regression suite.

Meta Cloud API does not provide a supported consumer-user endpoint that can generate arbitrary inbound WhatsApp replies. Neo therefore simulates the user side with signed webhook events instead of automating the consumer WhatsApp app. Device automation is deliberately excluded because it is brittle, slow, and unnecessary for backend coverage.

## Test personas

| Persona | Stable identity | Purpose |
|---|---|---|
| Buyer A | Dedicated canonical mock phone | Happy-path discovery, checkout, tracking, remedies, review, retention, privacy, and support. |
| Buyer B | Different canonical mock phone | Cross-buyer isolation, denied order/cart/review/media access, and duplicate/reference tests. |
| Seller A | Merchant-owner mock phone | Registration, verification handoff, catalogue, orders, fulfilment, payouts, and customers. |
| Seller B | Different merchant-owner mock phone | Cross-merchant isolation, stale references, denied actions, and ownership drift. |
| Creator A | Creator-only mock phone | Creator payout/read boundaries without silently creating a merchant. |
| Provider/System | Signed deterministic callbacks | Payment, refund, payout, delivery, tracking, retry, reconciliation, and failure outcomes. |
| Admin/Support | Protected test actor | Support resume, privacy review, dispute/payment evidence review, reconciliation, and risk gates. |

Every scenario uses unique provider event IDs and deterministic timestamps. Consequential scenarios must also repeat the same event/action to prove idempotency and send a changed or unauthorized variant to prove fail-closed behavior.

## Buyer capability inventory

| ID | Capability | Persona action or event | Required assertion | Automation | Existing evidence |
|---|---|---|---|---|---|
| B01 | Capability/help routing | Ask what Neo can do, then switch into shopping | Concise overview; no stale clarification; correct next surface | Full | `test/whatsapp.test.ts` capability and intent-switch cases |
| B02 | Product/category discovery | Search broad categories and specific products | Grounded published/in-stock results from any seller | Full | `test/whatsapp.test.ts`, `test/commerce-conversation-public-reads.test.ts` |
| B03 | Nigerian budget language | Use `30k to 40k`, ceilings, and Pidgin variants | Exact naira bounds reach catalogue search | Full | `test/whatsapp.test.ts`, `test/commerce-language.test.ts` |
| B04 | Typo and ambiguity recovery | Misspell a product; give uncertain alternatives | Obvious typo is corrected; genuine ambiguity asks once | Full | `test/whatsapp.test.ts`, live OpenAI smoke |
| B05 | No-stock and literal follow-up | Search unavailable product, then a concrete alternative | Truthful no-stock result; no invented cross-category prompt | Full | `test/whatsapp.test.ts`, live OpenAI smoke |
| B06 | Product detail, inventory, seller trust | Select a recommendation or native product | Exact current variant, stock, price, and trust facts | Full | AQ6.8 and public-read tests |
| B07 | Variant and quantity choice | Select one bounded option and quantity | No reservation/order/payment on selection alone | Full | `test/whatsapp.test.ts` selection cases |
| B08 | Native catalogue/cart | Submit referred product or same-shop multi-item cart | Exact retailer IDs and quantities persist in one buyer cart | Full | `test/meta-commerce.test.ts`, `test/whatsapp.test.ts` |
| B09 | Saved-cart and checkout resume | Say `I sent the cart`, resume, interrupt, and return | Same owned cart/checkpoint resumes; stale/cross-owner references fail | Full | AQ4/AQ6 recovery and replay tests |
| B10 | Delivery-address Flow | Complete signed address Flow | Validated address is staged only; token/bindings are redacted | Full + device UI | Flow contract/token and WhatsApp integration tests |
| B11 | Delivery instructions/window/location | Supply instructions, preferred window, and static location | Location binds only to active checkout; quote uses staged facts | Full + device UI | `test/whatsapp.test.ts` location/address tests |
| B12 | Delivery quote and re-quote | Accept quote; mutate price, stock, cart, or quote | Current provider/service/fee/window/expiry required; stale action invalidates | Full | checkout revalidation tests |
| B13 | Payment-method Flow | Select Paystack bank transfer | Signed buyer/session/action/amount/currency binding; no provider call yet | Full + device UI | Flow contract and checkout tests |
| B14 | Confirmed checkout | Tap exact digest-bound confirmation | Inventory reserves once; order/payment initialize once | Full | `test/whatsapp.test.ts`, buyer action tests, Phase 1/2 E2E |
| B15 | Paystack transfer instructions | Process provider initialization | Temporary account details are sent in WhatsApp; no card credential collection | Full + one device render | payment/provider tests |
| B16 | Payment receipt evidence | Send image/document receipt | Private evidence only; payment remains unconfirmed | Full + device picker | WhatsApp media/upload/payment tests |
| B17 | Payment callback and confirmation | Deliver signed success, duplicate, and retry callback | Amount/currency/order verified; buyer/seller notification exactly once | Full | payment and WhatsApp webhook tests |
| B18 | Order history and tracking | Ask what was purchased, track by item name, choose an ambiguous match, or track an exact reference | Buyer-owned item/status facts only; different phone sees no details | Full | AQ6.2, retention and WhatsApp tests |
| B19 | Cancellation | Request and confirm eligible cancellation | Bound command only; unpaid stock released exactly once | Full | `test/whatsapp.test.ts`, buyer action tests |
| B20 | Refund request | Request and confirm eligible refund | Order held/request recorded; no fabricated provider refund | Full | `test/whatsapp.test.ts`, payment-adjustment tests |
| B21 | Review | Review owned delivered/completed order | One review, rating/comment policy, no cross-owner write | Full + optional device Flow | review and WhatsApp tests |
| B22 | Group-deal discovery | Search active deal and no-result query | Grounded active deal facts or truthful no-result | Full | AQ6.1 and WhatsApp tests |
| B23 | Group-deal join/conversion | Confirm participation; repeat and race | Buyer-bound idempotent participant/order evidence | Full | `test/buyer-conversation-actions.test.ts` |
| B24 | Reorder | Reorder a previous order with changes/unavailable items | Entire order revalidated; explicit exclusions; cart only | Full, feature-gated | `test/retention.test.ts` |
| B25 | Saved intents and notifications | Save/remove intent; opt in/out; trigger alert | Consent, quiet hours, dedupe, and delivery outcomes enforced | Full, feature-gated | `test/retention.test.ts` |
| B26 | Post-purchase operation request | Ask to change address/reschedule/other supported subject | Order-bound support request; courier is not mutated | Full, feature-gated | `test/retention.test.ts`, support tests |
| B27 | Privacy deletion intake | Request deletion twice | One verified request/reference; intake is not completion | Full | AQ6.12, privacy and response tests |
| B28 | Human support escalation | Ask for a human, send more context, resume as admin | One case; automation pauses; explicit protected resume | Full | AQ6.13, `test/support.test.ts`, WhatsApp tests |
| B29 | Goal/reference lifecycle | Interrupt, resume, complete, abandon, use stale ordinal | Only bounded session references resume; domain records remain authoritative | Full | AQ4/AQ6 and replay tests |
| B30 | Buyer web fallback | Use checkout, tracking, dispute, review, upload fallback | Same domain records and ownership rules as WhatsApp | Full | Phase 3 E2E and web tests |

## Seller capability inventory

| ID | Capability | Persona action or event | Required assertion | Automation | Existing evidence |
|---|---|---|---|---|---|
| S01 | Registration/workspace creation | Start seller registration and provide missing fields | One phone-owned merchant/store; resumable and idempotent | Full | AQ6.14, seller action and WhatsApp tests |
| S02 | Workspace status/resume | Ask for setup/verification status after interruption | Current owned merchant/store facts only; no silent creation | Full | AQ6.6 and replay tests |
| S03 | Seller identity Flow | Complete signed legal-name/NIN/consent Flow | Exact seller/session/merchant binding; no BVN; terminal purge | Full + mandatory device UI | Flow/NIN tests; live Dojah remains separately certified |
| S04 | Product draft | Describe one product, optionally with media | Durable exact draft/checkpoint only; no implicit publication | Full + device media | AQ6.7/AQ6.15 and WhatsApp tests |
| S05 | Product publication/inventory | Tap exact publish command; repeat/race | Product, variant, initial stock, audit, and receipt commit once | Full | `test/seller-conversation-actions.test.ts` |
| S06 | Catalogue list/draft resume | Ask for catalogue or resume draft | Owner-scoped list/exact draft; empty/stale/denied states | Full | AQ6.7 and WhatsApp/replay tests |
| S07 | Order attention/list/detail | Ask what needs attention, list orders, select one | Merchant-owned facts only; reads perform zero mutations | Full | AQ6.3, retention, seller-read tests |
| S08 | Confirm stock | Apply legal fulfilment transition | Correct merchant/order/state; one durable receipt | Full | AQ6.16 and seller action tests |
| S09 | Mark preparing | Apply next legal transition | Ordered state machine; replay/duplicate inert | Full | AQ6.16 and seller action tests |
| S10 | Mark ready | Apply next legal transition | Ordered state machine; no courier contact yet | Full | AQ6.16 and seller action tests |
| S11 | Request dispatch | Accept current quote and request courier action | Outbox command queued once from accepted quote | Full | shipment, queue, and seller action tests |
| S12 | Confirm dispatch | Apply provider-backed dispatch evidence | Inventory/order/shipment synchronize legally | Full | shipment, WhatsApp, seller action tests |
| S13 | Complete order | Apply final eligible transition | Delivered/completed facts and audit persist once | Full | WhatsApp and seller action tests |
| S14 | Payout summary | Ask how much Neo owes the merchant | Grounded merchant ledger totals/readiness; no money-moved claim | Full | AQ6.4 and replay tests |
| S15 | Payout account/identity handoff | Open protected verification/account flow | Current ownership/eligibility and consent; no secrets in chat | Full + device handoff | AQ6.18, identity/payout tests |
| S16 | Payout transfer/reconciliation | Enable mock transfer and deliver callbacks/polls | Queue once; acceptance remains reconciling until terminal evidence | Full, real-money disabled | payout execution/provider/reconciliation tests |
| S17 | Customer list/detail | List and select an order-derived customer | Merchant-scoped facts; no buyer session created | Full | AQ6.5 and seller-read tests |
| S18 | Customer follow-up | Select approved template and confirm send | Merchant/customer ownership; one queued delivery | Full | AQ6.17 and seller action/WhatsApp tests |
| S19 | Seller goal/reference lifecycle | Interrupt, support-pause, resume, complete, use stale target | Exact owned checkpoint resumes; actions never execute implicitly | Full | AQ4/AQ6 and WhatsApp tests |
| S20 | Seller web workspace | Use dashboard, catalogue, orders, payouts, customers | Same merchant ownership and service contracts | Full | Phase 4 E2E and web tests |

## Provider, admin, and cross-cutting inventory

| ID | Capability | Automated driver | Required assertion | Existing evidence |
|---|---|---|---|---|
| X01 | Invalid/duplicate/late WhatsApp events | Signature variants and repeated/out-of-order IDs | Reject before persistence, dedupe, preserve recency | WhatsApp, durable-queue, provider-runtime tests |
| X02 | Outbound delivery failure/retry/supersession | Mock direct/outbox provider outcomes | Bounded retry, reconciliation, dead-letter visibility, obsolete reply suppression | durable-queue/provider-runtime tests |
| X03 | Payment/refund callback verification | Signed valid/invalid/duplicate callbacks | Signature, amount, currency, order, idempotency, ledger integrity | payment/adjustment/ledger tests |
| X04 | Quote/booking/tracking callbacks | Mock logistics provider and signed callbacks | Quote confirmation before booking; legal tracking/order synchronization | shipment/provider tests |
| X05 | Payout callback/poll reconciliation | Mock Paystack payout outcomes | Terminal evidence controls state; no acceptance-as-success | payout/reconciliation tests |
| X06 | Identity provider outcomes | Mock Dojah match/mismatch/failure | Name and registered-phone match; terminal secret purge | NIN tests |
| X07 | Private uploads | Valid/malicious/oversized/ownership variants | Content sniffing, private storage, rollback, cleanup, protected retrieval | upload/payment/dispute tests |
| X08 | Disputes/admin review | Buyer web intake plus admin actor | Legal transitions, evidence, notes, audit, payout holds | Phase 3/5 E2E, dispute/risk tests |
| X09 | Privacy admin completion | Admin review transitions | Legal state changes, deletion/anonymisation policy, retained evidence | privacy/retention tests |
| X10 | Offline replay/quality | Export and reexecute reviewed traces | Zero writes/providers; first-layer drift; approved fixtures only | replay/review/quality tests |
| X11 | Cross-actor isolation | Buyer B/Seller B attempt every owned reference/action | No private facts or writes cross buyer/merchant boundaries | buyer/seller read/action and WhatsApp tests |
| X12 | Kill switches/provider certification | Disable writes/providers and vary certification | Fail closed without consuming action or making claims | env/provider-certification/canary tests |

## Native-device certification checklist

Only these checks require the physical WhatsApp client. Each should be run once per supported device class and Flow version, not for every regression run.

- [ ] Test-number contact and template arrival.
- [ ] Plain text, category list, recommendation list, buttons, CTA, image, document, and location rendering.
- [ ] Native catalogue product/product-list and cart submission rendering.
- [ ] `delivery_address@1` draft opens, validates, submits, and returns to the same chat.
- [ ] `payment_method@1` draft opens, offers only the certified method, and submits.
- [ ] `seller_identity@1` draft masks/validates inputs, never asks for BVN, and submits consent.
- [ ] Flow cancellation, expiry, unsupported-device, and web/chat fallback copy.
- [ ] Payment transfer instructions are readable and copyable without exposing internal identifiers.
- [ ] Image/document picker and static-location share produce the expected Meta payload.
- [ ] Push notification and reply threading behave correctly on the designated device.

## Execution groups

The automated suite should run these groups against disposable PostgreSQL schemas:

1. `buyer-discovery`: B01-B09.
2. `buyer-checkout`: B10-B17.
3. `buyer-post-purchase`: B18-B23 and B27-B30.
4. `buyer-retention`: B24-B26, with explicit feature flags.
5. `seller-onboarding-catalogue`: S01-S06.
6. `seller-operations`: S07-S13.
7. `seller-money-customers`: S14-S20.
8. `provider-admin`: X01-X12.
9. `native-device`: the short manual checklist above.

Every automated ID is registered under the versioned `neo-persona-scenario-v1` contract. Each registry entry owns a unique run function and exact focused selectors for authoritative state, allowed effects, visible surface, provider effects, duplicate/replay, denied ownership, stale state, and provider failure. Shared queue or isolation selectors may be reused where the same platform invariant protects several journeys, but every ID still runs its own complete contract and reports the exact evidence used. Unexpected domain writes and provider calls both have an explicit zero-unasserted-effect ceiling.

The runner executes those exact named tests rather than treating a passing test file as evidence for every ID associated with that file. A group passes only when every selected ID produces a passing per-contract result. JSON and Markdown reports include one section per ID, the exact evidence selectors, all eight contract results, duration, and the first bounded failure detail. Failure text is redacted before it enters either artifact.

## Executable gate

The registry deliberately reuses the real PostgreSQL tests and runtime boundaries:

- `ingestWhatsAppWebhook` and `createMockWhatsAppSignature` drive the real conversation path without Meta or a phone.
- `test/persona/registry.ts` maps all 62 IDs to exact named focused and boundary tests. Registry validation rejects missing, duplicate, unsupported, or unversioned scenarios, shared run functions, incomplete contract families, invalid effect ceilings, missing test files, and stale test names.
- `test/persona/contracts.ts` defines the scenario/result/report contracts. `test/persona/runtime.ts` executes exact test-name matches and keeps only bounded redacted evidence. `test/persona/report.ts` writes the per-ID JSON and Markdown artifacts.
- Buyer/seller action, retention, support, Flow, provider, replay, and phase E2E tests remain the executable assertions. Their files are not counted as proof unless the selected exact test runs and passes for the current ID.
- `npm test` remains the complete PostgreSQL regression gate; the persona gate adds outcome ownership and cannot replace the full suite.

`npm run persona:e2e:list` validates the exact 62-ID matrix/registry and prints each ID's focused and boundary selector without running tests. `npm run persona:e2e -- --role buyer`, `seller`, `system`, or `all` runs the selected exact drivers against disposable PostgreSQL schemas. Add `--group <group-id>` or `--id <B01|S01|X01>` to narrow execution. Add `--report-dir <directory>` to write the redacted per-ID JSON and Markdown report.

The runner never calls live providers, publishes Flows, moves money, or depends on a physical WhatsApp client. Provider behavior is exercised through the existing deterministic mock adapters and exact callback/reconciliation tests. A passing persona report proves only the 62 registered outcome contracts; physical-device rendering and exact-target provider certification remain separate gates.
