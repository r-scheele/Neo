# ENG-PLAN-0958: Private WhatsApp intake for personal items

**Tracking issue** [#958](https://github.com/r-scheele/Neo/issues/958)

**Implements** [DESIGN-SPEC-0958](DESIGN-SPEC-0958-personal-intake.md), merged in #973, with the narrower channel boundary below.

**Surfaces** WhatsApp Commerce and the platform API. No new public claims.

## 1. Decision and release order

The programme direction of 30 December supersedes the design’s WhatsApp review and publication steps. **WhatsApp starts private intake only.** No chat message, inferred fact, transcript, attachment or derivative may reach another person through a listing, matching, alert or handoff, even after an explicit WhatsApp confirmation. There is no Publish control in chat.

| Phase | Dependency | Release boundary |
| --- | --- | --- |
| 0958A | This plan and independent review | Stop automatic shop and role creation. Preserve existing orders. No listing service required. |
| 0958B | A, integrated [#956 service](ENG-PLAN-0956-personal-items.md) and verified channel separation | Start private intake and explain how to continue independently. No WhatsApp publication or public draft writes. |
| Web publication | Separate approved web design, authentication, upload and privacy review, integrated #956 | The owner independently supplies every public fact and upload on the web. Outside the WhatsApp implementation. |

At programme base `b526b746`, #956 has a design and engineering plan only. Do not substitute merchant products, create another drafting service or call unimplemented APIs. If the web surface is unavailable, say so. A can ship alone.

## 2. Phase A. Prevent new shops without interrupting orders

### Routing and authority

In [Commerce conversations](../../whatsapp/neo-commerce/src/commerce-conversation.ts), retain signature, tenant, duplicate, late-event, privacy, human support, receipt, return and bound order checks. Preserve the #951 buyer contact reply. Before grounding registration at lines 191 and 1237 or applying seller context at 1633, distinguish a personal sale, retired signup and an authorised existing business action. Apply the same decision to planner results, typed text, valid old buttons and resumed tasks. A seller intent, previous chat role or supplied ID grants no authority.

Use the verified first-party Commerce route and [shared identity](../../platform/neo-api/src/shared/identity.ts). Resolve the active canonical participant with canonicalEntryFromVerifiedRoute and resolveCanonicalParticipant inside the existing transaction. Reject unresolved, suspended, erased or mismatched identities. Never fall back to a phone-only lookup for personal actions or require a Homes record. Avoid both the existing-user role grant at 8703 and the new-user merchant role at 8714. Preserve ordinary buyer access and current roles. No new sign-in mechanism.

| Current path | Change and proof |
| --- | --- |
| Registration at 8876 and helper at 9060 | Remove automatic workspace creation from live intake. Do not record a successful create tool, receipt or completed registration. Preserve read-only interpretation of historical receipts in [conversation replay](../../platform/neo-api/src/shared/conversation-replay-runtime.ts). |
| Orders 3986, customers 4460, catalogue 7933, pickup 8751, verification 8794 | Replace create-on-demand with existing authorised workspace access. Require only the records needed for that operation. Never provision a missing store to read an order. Verify current owner or staff permissions and the order’s workspace at execution. Deny foreign access without disclosing details. Preserve paid fulfilment, refunds, disputes, order cards and protected settlement checks. |
| Stale choices 543–561 and unfinished steps 10076, 10134 | Keep expired order refresh and duplicate handling. Retire only obsolete registration prompts and bindings. Never replay their labels, shop names or bare confirmations as sale instructions. Resume an existing shop draft only with verified authority and intent. Leave shopping choices and unrelated history intact. |

For “I want to start selling”, explain that no shop was opened and listing is unavailable in this phase. Do not solicit uploads or claim anything was saved. An existing merchant can still buy or ask to sell personally. Ask which task they mean when necessary. Never demote established owners or silently convert a personal request into inventory.

## 3. Phase B. Private start and independent publication

1. After the same checks, acknowledge a personal sale privately. Keep at most a scoped prompt and task state in existing session metadata. No listing reference, review token or public facts pass from chat to the web. No new table, shadow draft, copied profile or public listing operation. Preserve #535 task switching. Cancel clears only intake prompts. Restart, repeat and cancel must never create a listing.
2. A phone photo alone is ambiguous. Ask privately whether the customer wants to buy or sell. Keep receipt and dispute evidence on their existing routes. Do not copy, download for publication, transcribe for publication or reuse chat media. With unsupported voice, ask for typed intent. Never infer storage, condition, price, battery health or faults. No new media provider.
3. Only when an approved independent site exists, provide its ordinary entry address. No personalised link, session credential, query data, prefill, attachment reference or automatic account linking from chat. A WhatsApp message, button, Flow, template, old review or deep link cannot publish, including after retries. No outbound campaign or other-recipient message.
4. The web surface authenticates the owner independently and resolves shared identity server-side. Start blank. Require separately entered public facts and fresh web uploads. Do not import even owner-approved chat text, summaries, private notes, media IDs or derived attributes. Require web-origin evidence for every public input and reject missing or mixed origins. Never trust a client-supplied origin label. If #956 cannot enforce the required separation, block publication and coordinate with its owner.
5. Only the authenticated web caller uses #956 for draft validation, missing facts, eligible media, exact review and confirmation. Preserve its owner, version, action, expiry, single-use and audit checks. Require web session and request-forgery protections. On an uncertain outcome reload the same owner-scoped listing before another attempt. Only the service’s confirmed public projection can feed matching. No duplicate storage, publication logic or token issuer in WhatsApp.

Programme references for the channel restriction are [WhatsApp Business Messaging Policy](https://business.whatsapp.com/policy) and [template categorization](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization). This plan authorises no external processing or template sends.

## 4. Verification and stop conditions

Use Node 24, an isolated PostgreSQL 17 database via NEO_TEST_POSTGRES_URL, a separate Lab database and ports, synthetic participants and local mocks. Run from platform/neo-api. Capture before and after role sets, merchant and store IDs, session ownership, message recipients and executed tools. Keep personal content out of audit logs.

- **A, buyer regression.** Replace the legacy [wig test](../../platform/neo-api/test/whatsapp.test.ts#L2326). Send “Show me affordable wigs”, then “I want to start selling” with the planner proposing seller registration. Same user and thread, buyer context preserved, no merchant_owner, merchant, store or create receipt. Select the original wig. Repeat for first contact, #951 contact questions, old signup buttons, incomplete naming, restart, duplicated events and all five helper callers without a workspace.
- **A, existing orders.** The [test helper](../../platform/neo-api/test/whatsapp.test.ts#L9697) currently sends “Register my shop”. Seed the established owner, merchant and store directly for existing-business fixtures, following the adjacent checkout setup. Keep true signup attempts as negative tests. Run the paid-order sequence at line 6438 and [Lab order controls](../../platform/neo-api/test/whatsapp-lab.test.ts#L138). Verify seller-to-buyer switching, authorised staff scope, refunds, disputes and denial for another participant. No extra payment, fulfilment or cross-recipient reply.
- **B, isolation.** Send distinct synthetic markers in text, image, voice and a correction. Switch to an order, resume, cancel and replay a legacy Publish tap. Assert no publication call, public draft, other-recipient message or leakage into links, logs, matching or alerts. With the web fixture, verify a blank form, reject chat upload IDs and foreign sessions, then independently supply different facts and a fresh file. Only those inputs may appear publicly after one web confirmation. Test stale review, duplicate confirmation and erasure. Keep the web release blocked until its own review and evidence exist.

For each implementation phase run the signed worker and Lab scenarios, capture the visible replies and run:

```sh
node --import tsx --test --test-concurrency=1 test/whatsapp.test.ts test/commerce-conversation-seller-reads.test.ts test/neo-job-report-tap.test.ts
npm run test:whatsapp-lab
npm run ai:benchmark:baseline
npm run typecheck
npm run docs:check
npm run docs:updated
```

Stop on any unintended role, workspace, disclosure, lost order access or assistant write. Require independent review and passing programme checks per phase. These are planned checks, not results from this document.

## 5. Compatibility, documentation and rollback

No migration, dependency, new provider, public API, production activation or new environment switch in A or B. Keep existing inbox deduplication, transaction and outbox delivery. Recheck current authority on resume. Do not queue chat-derived listing effects. Preserve historical records and existing erasure handling. Update [Commerce workflows](../handbook/05-commerce-workflows.md) and [customer journeys](../NEO_USER_JOURNEY.md) with each shipped boundary. Remove obsolete signup guidance without advertising publication.

If B fails, return to A, invalidate intake prompts and reconcile pending replies before retry. Preserve orders and #956 data. If A disrupts an existing business action, disable the affected new route and restore the authorised read or fulfilment path with the no-create guard intact. Never restore automatic signup, delete existing shops or replay uncertain actions. Recheck the wig and paid-order scenarios before reopening.
