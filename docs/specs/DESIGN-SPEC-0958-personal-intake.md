# DESIGN-SPEC-0958: Sell a personal item in WhatsApp

**One-line summary** A customer can describe an item, correct a private draft and explicitly approve what other people will see, without opening a shop.

**Tracking issue** [#958](https://github.com/r-scheele/Neo/issues/958), part of #953
**Workflow path** design-eng-implement
**Surfaces affected** whatsapp/neo-commerce, platform/neo-api
**Public-claims impact** None. Proposed behaviour only.

## 1. Problem and intake audit

On programme revision `bd245726`, [the signed wig-search test](../../platform/neo-api/test/whatsapp.test.ts#L2326) expects “I want to start selling” to give the buyer a seller session, merchant_owner role, merchant and store. The [#108 scope correction](https://github.com/r-scheele/Neo/issues/108) retires this behaviour. Removing the signup prompt alone leaves several ways to create a shop.

| Entry in [Commerce conversations](../../whatsapp/neo-commerce/src/commerce-conversation.ts) | Current path and proposed boundary |
| --- | --- |
| Old buttons and resume | Lines 543–561 handle stale taps, repeats and expired order cards early. Lines 1229–1245 can still ground registration from a resumed workflow or planner result. Retire even a still-valid signup choice before executing it. Preserve order card refresh. |
| Unfinished work | Lines 666, 1366–1369, 1517–1529, 10076 and 10134 can retain a shop-name or product step across turns. Separate retired signup from an authorised catalogue draft before interpreting short answers or a photo. |
| Role changes | Lines 1633–1635 and 8687–8716 can grant merchant_owner from the seller route before workspace creation. Resolve personal intake under the verified participant without a role grant. A planner label never proves ownership. |
| Workspace creation | Registration calls registerSellerWorkspaceAction at 8876. The helper at 9055–9066 calls it for orders (3986), customers (4460), products (7933), pickup (8751) and verification (8794). The [action](../../platform/neo-api/src/commerce/seller-conversation-actions.ts#L227) can create both merchant and store. Require existing authorised access for these business actions, including reads. Never create missing records as a fallback. |
| Media | Lines 882–900 handle general photo questions. Lines 7933–8217 use merchant product drafts. Neither establishes personal listing consent. [Inbound media](../../platform/neo-api/src/shared/whatsapp-provider.ts#L784) carries audio metadata. No voice-to-listing transcription was found in this handler. |

## 2. Scope and dependencies

#951 protects buyer questions about contacting a seller. Keep that route. Follow #108 for obsolete registration and #535 for switching tasks. Coordinate the intake changes only after #964 integrates and recheck the paths above. Existing merchant support remains available throughout.

The [#956 design](DESIGN-SPEC-0956-personal-items.md) has landed. Its service is a prerequisite for saving, resuming, reviewing and publishing. At this revision the design alone cannot perform those actions. Until the service is available, explain the limit and make no promise that an item was saved. Do not introduce a second listing store, migration, merchant fallback or independent publication path. Matching, alerts, checkout, payouts, delivery and new provider activation are outside #958.

## 3. Proposed conversation

1. Verify the signed first-party Commerce route and active canonical user. Preserve duplicate handling, privacy requests, human support holds, receipts, return evidence and bound order actions. Reject foreign, expired or replayed actions without interpreting their labels as new instructions.
2. Distinguish a request to sell from shopping, asking about a seller or managing an existing order. For “I want to start selling” ask “What would you like to sell?” Keep the earlier wig results available. Never copy the shopping query into the item. An existing owner who says “sell my phone” can also sell personally. If the destination is ambiguous, ask whether this is a personal item or an existing shop product before writing either.
3. For an obsolete signup button, old shop-name answer or resumed registration, retire only that pending prompt and its choices. Explain “You don’t need a shop. Would you like to sell a personal item?” Do not turn an old name, bare yes or former photo into a listing. Retain prior records. Resume a merchant draft only after checking current authority and explicit intent.
4. Submit only supplied facts to #956. Ask for one blocking detail at a time from its missing fields. Collect item name, condition, explicit faults, asking price in kobo from stated naira, quantity, openness to offers, coarse area, pickup or delivery preference and duration. Omitted faults remain unknown. Only an explicit report of no faults means an empty list. Storage, battery health, variant, description and photos are optional. Never infer them from appearance or an earlier search.
5. Show the exact proposed public facts and selected eligible photos separately from private notes. Offer **Edit**, **Publish** and **Cancel**. Only an explicit Publish bound to the owner, draft reference, current revision and unexpired #956 review can publish. An edit invalidates the old review. If the result is uncertain, read back the same reference before retrying. Announce publication only after the service confirms it, with the stable reference and expiry.
6. Cancel ends the prompt and invalidates confirmation. Explain whether a private draft remains. Never claim deletion. Switching tasks suspends intake, invalidates pending confirmation and preserves the earlier task. Resume by rechecking ownership and loading the current revision. If several drafts qualify, ask which to resume. Never apply a shopping selection, order reply or unrelated “yes” to a draft.

### Media and privacy

An uncaptioned phone photo alone could mean “find this” or “sell this”. Ask first. Accept a photo only from the owner for this purpose after eligibility checks and explicit inclusion. Exclude forwarded material, private documents, receipts and dispute evidence. Without approved processing, ask for typed details and continue without media. With an approved voice transcript, ask the customer to correct uncertain facts before review. A recording cannot confirm publication. Never publish audio, transcripts, raw uploads, precise addresses, contacts or private notes.

Keep only a scoped reference and prompt state in conversation metadata. #956 owns facts, revisions, expiry, erasure and audit. Deduplicate by inbound event and consume a review once, even across restarts. Record identifiers and outcomes without media, review secrets or message text.

### Existing obligations

An authorised owner or staff member keeps their existing order, fulfilment, refund and dispute permissions. Recheck the actor, workspace and order for each action. A non-owner gets no order detail or new role. Missing access never starts signup. Ask for settlement verification only when the specific protected action requires it. Leave confirmation, audit and payment controls intact.

## 4. Acceptance scenarios for implementation

Use a signed worker and WhatsApp Lab with isolated PostgreSQL, synthetic accounts and mocked media. Compare roles, session, merchant and store IDs before and after each scenario.

1. Replace the expectation at whatsapp.test.ts:2326. Search “Show me affordable wigs”, then “I want to start selling”. Same participant and thread, no seller switch, no added merchant_owner, merchant or store. Ask for the item. Cancel and select an original wig. Also repeat #951 seller contact during shopping.
2. Replay a stale signup button, a still-bound legacy signup choice, an interrupted shop-name confirmation and a restarted product step without an authorised store. No workspace, accidental listing or publication. An authorised merchant can still resume their own catalogue draft.
3. Send a phone photo, then “Sell my used iPhone 13 for ₦300,000”. Ask about missing facts without guessing capacity, health or faults. Test unreadable photos, unsupported voice, corrected mock voice, forwarded media and receipt routing. No unapproved attachment becomes public.
4. Repeat the initial event, switch to an order, restart, resume, edit the price and try the old Publish button. Reject stale and foreign actions. Cancel leaves nothing public. Confirm a fresh review twice and verify one publication with the reviewed price and one reference.
5. Seed an existing owner and order. Verify View orders, authorised fulfilment, refund and dispute support during and after intake. Repeat with another participant and check denial and unchanged order state. Exercise customer, pickup, verification and payout requests without a workspace. Zero new roles, merchants, stores or payment actions from intake.

## 5. Rollout and rollback

Review this design before a separate engineering plan. Require the #956 service and #964 integration, independent review, programme checks and signed regression evidence before enabling intake. No live media or customer activity for verification. If intake fails, disable new intake and publication while keeping the no-signup guard and existing order support. Preserve private drafts, reviews, history and erasure handling. Require fresh review on resumption. Never roll back to automatic workspace creation.
