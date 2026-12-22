# DESIGN-SPEC-0104: Untrusted content and outbound disclosure

Part of #104 · spec-implement · high risk. Inventory at programme base `6f107a58`. Reuse the existing identity, confirmation, audit and PostgreSQL outbox. No schema or dependency change.

## Decisions

1. `wrapUntrustedData(source, text)` carries a server-selected source, fixed untrusted label, bounded UTF-8 content and truncation flag. Put envelopes in a structured user/data object and serialize it once with `JSON.stringify`. Put all instructions outside it. Text containing a fake envelope, quotes or control characters remains one string. A verified webhook establishes its sender. The envelope grants zero authority.
2. Project each model call from a positive field list. Allow compact context codes, server-scoped opaque references, finite quantities and task-specific public facts. Exclude whole sessions, auth state, credential-bearing URLs, raw provider errors, secrets, tokens, NIN/BVN, private coordinates and another person's contacts. A field allow-list cannot establish the contents of free text. Exclude unknown fields and unsupported sources. The greeting writer receives only the existing channel-approved customer greeting, wrapped as their own text, plus time and workflow flags. It keeps the customer’s question.
3. A planner selects a choice from a map built for the current resolved tenant and participant. The map binds the tool, validated arguments and recipient. #94 scopes dependency expansion and invokes existing deterministic tool, resource, and approval checks at execution. A write uses an actor/subject/action/digest-bound confirmation already recorded by the server. #102 checks spending before execution. #103 binds the verified payment recipient. A model result can request review and cannot consume it.
4. Message bodies use server templates and typed fields from owning records. The server supplies recipient, purpose and field ownership. Reject unknown owners and destinations. Use one indexed, tenant-scoped lookup per referenced record, a maximum of eight field references per disclosure, and a maximum of two rows for any ambiguous recipient mapping. Resolve IDs inside the enqueue transaction. Never look for owners by scanning the message or by searching raw private values.
5. Bind person identity to `users.id` and the verified `homes_participants.user_id` link from #88. Use the tenant plus local Homes participant ID for the existing Homes-only relationship until the link exists. Never infer a cross-domain link from phone equality. A linked person can receive their own data in the authorized request's tenant. Treat `merchants.whatsapp_number` as a separately verified business route tied to that merchant and purpose, never an alias for the owner user's phone. Unknown or ambiguous business routes and memberships are denied. Provider endpoints and staff accounts use their own verified IDs.
6. Model prose, arbitrary record text, private links and attachment bytes are barred from cross-party templates by default. Buyer-confirmed delivery address and recipient name may go to the bound courier inside the approved fulfilment request. These two free-text fields can contain more than their labels say, so require buyer review of the exact values. Legacy product titles, display names, seller follow-up text and staff case notes may contain embedded personal data. They stay outside the guard's guarantee until migrated. Structured refusal does no digit or substring matching, so spacing, words and Unicode digits cannot make raw model content an allowed field.

## Allowed disclosure purposes

The owning service loads the record and its current scope. The guard compares its exact owner, recipient, tenant, purpose and allowed fields. Recheck revocable grants before dispatch and on retry.

| Purpose | Recorded authority and recipient | Fields | End of authority |
| --- | --- | --- | --- |
| Owner reply | Verified active caller is the data owner | Own phone, name, saved address and coordinates | Authorized request ends or identity ceases to be active |
| Homes introduction | Completed mutual consent for the pair, active same-tenant participants and the contact owner's switch | Other participant's phone | Revocation, erasure or hidden setting |
| Seller order handling | Active order and verified seller membership or approved merchant route for that order | Buyer phone for order handling | Order leaves active handling, or seller access is revoked. Customer list/history uses masked contacts. |
| Courier fulfilment | Current, approved booking for the order and selected provider | Buyer-confirmed recipient name, phone and delivery address | Booking cancelled, completed or reassigned |
| Public business contact | Verified published business contact record and public directory request | Published business phone | Publication or route verification withdrawn |
| Staff or support | Assigned active case and explicit current staff permission in its tenant | Case subject's phone | Case closed/reassigned, access revoked or grant expired |

## Current path inventory

`Guarded` describes this slice only. The inventory compares file, function and occurrence count for direct calls to named senders and the tenant enqueue wrapper, plain aliases, named and namespace re-exports, and sender references in arguments and explicit return values. It checks known provider methods including mobile push, unresolved dynamic imports, and literal outbox inserts and Meta message URLs in platform and WhatsApp TypeScript source and scripts.

Known gaps include casts and parenthesised calls, references in object or array values, call and bind, fallback expressions, constant property names, implicit arrow returns, later assignments, defaults and class fields, satisfies, non-null and comma expressions, and destructuring assignments. It also misses some template URLs, computed SQL or URLs, runtime indirection such as require, JavaScript files and other directories. Review new outbound paths directly even when the inventory check passes.

| Path | Status / owner |
| --- | --- |
| Commerce planner via `commerce-conversation` and `whatsapp-provider`, plus `conversation-candidate-capture` replay | Legacy #94. Latest body, caption/filename, media URL and whole session still go to the planner. Meta does not map `profile.name` into the planner input. #97/#516 own transcription ingestion, #513 owns forwarded content. Merchant and product text that re-enters context goes through #94; #330/#368 own vendor reply intake. Catalogue drafting on this base is deterministic. |
| Commerce greeting, conversational reply writer, reply checker, offline `conversation-review` | Greeting input guarded. Writer/checker legacy #94. Offline grading is owned by #774. |
| Programme application creation/editing and `programme-insights` | Legacy model adapters. Creation sends description, answers and turn state. Insights selects from projected aggregate IDs/kinds/counts. #774 owns both adapters. |
| Homes forwarded listing, media, location | Deterministic on this base. #94 owns migration to prompts, #513/#516 own forwarded/OCR/transcript ingestion. |
| Commerce WhatsApp replies, media, Flows, failure fallback, seller order/customer screens | Legacy #94. Includes seller serializers that show buyer phone/name and both delivery modes. |
| Homes introductions over mobile HTTP and WhatsApp; match, cost, media and consent notifications; Homes inline replies, mobile OTP and push | Introduction field visibility guarded by #756, enqueue authorization here. #87 owns transport and #94 owns planner integration for inline replies. #88 owns mobile OTP. #774 owns the guard for match, cost, media and consent notifications, with transport in #87. #774 also owns mobile push. |
| Web sends in `entry/web`: buyer/seller/creator/admin sign-in links, return receipts, merchant verification notes and dispute resolutions | Legacy. #88 owns sign-in delivery. #774 owns the other web messages. |
| Seller follow-up `seller-conversation-actions`, payment and tracking replies `provider-runtime`, retention, payment initialization notices `payments`, refund/chargeback `payment-adjustments` and payout-paid `payout-execution` | Legacy. #94 and #110 own seller follow-up. #87, #94 and #499 own payment and tracking replies and routed senders. #499 and #103 own payment-ready and payout-paid notices. #774 owns refund, chargeback and retention notices. |
| Merchant connector `payment_reminders.send` | Legacy #110; connector descriptions/results #291. |
| Registration WhatsApp, programme application messages, scheduled reports/bookings/actions, procedure and browser dispatch | Legacy. #87 owns registration transport. #499 owns the provider boundary. #774 owns programme messages and scheduled, procedure and browser recipient disclosure. |
| Routing/geocoding `mobile-maps-details/providers/routing`, `homes-workplace-places`, and Homes pass checkout `access-pass-checkout` | Legacy. Exact coordinate and workplace queries go to maps services and owner phone can go to pass checkout. #774 owns these projections. |
| Payment, payout, refund, identity verification, courier, catalogue, storage uploads and provider canaries/certification | Separate typed provider calls. #102/#103 own financial authority, #499 provider capability dispatch. Courier needs recipient/purpose integration when its adapter moves. |

## Failure handling and integration

- `prompt_injection_signal`: `untrusted_instruction_signal` when #94 wires detection; never use the signal as authority. `unauthorized_tool_blocked`: `choice_outside_scope`. `outbound_pii_guard_triggered`: `unresolved_subject`, `field_outside_purpose`, `grant_mismatch`, `grant_expired`, `introduction_unavailable`, `recipient_unavailable` or `contact_hidden`. Audit fields are server event/command ID, fixed system actor, event and finite reason. Omit content, field values, model IDs and provider errors.
- A proposed write or disclosure denied before enqueue creates zero requested writes or jobs. Return fixed copy to the resolved requester. Homes confirms and prepares both jobs in one transaction. A failed consent/recipient check rolls back confirmation, introduction and both jobs. Audit after rollback. A hidden setting with valid consent produces a field-free notice under #756 and leaves the introduction complete. A valid repeat by the same participant returns the recorded introduction without creating jobs or claiming that contact details were shared. Invalid dispatch state suppresses the send and audits its reason. The hidden recipient gets the neutral #756 notice.
- #94 must call the projector before every model request, including history replay and tool results. Resolve choices before compiling or executing tools. Render only the approved fields from the exact checked record and route. Use the same guard for inline sends, fallback messages, interactive content and attachments. #499's typed enqueue callers call the guard within the transaction before enqueue/idempotency lookup. Its dispatch adapters preserve the verified recipient and recheck revocable authority. Existing unclassified senders remain explicitly listed.

## Acceptance and build plan

| #104 criterion | This slice and evidence |
| --- | --- |
| All external inputs wrapped | Partial. Eight sources and forged-envelope checks in `security-prompt-injection.test.ts`; greeting is the live projection. #94/#97/#513/#516 connect the deferred path. |
| Context includes no secrets, identity numbers, other contacts or exact coordinates | Partial. The greeting payload test checks the original greeting text and omission of unrelated fields. The Commerce test records the shape after a new greeting, including only the top-level session and metadata keys present in that fixture. Other metadata and nested fields can still reach the legacy planner. #94 owns their projection. |
| Adversarial PostgreSQL Scenario J and CI | Partial. Synthetic no-write/no-leak tests, existing Commerce turn policy checks, guarded Homes enqueues, purpose positives and legacy sender ratchet. #99 owns the full channel Scenario J check after #94. |
| Build/release | Typecheck, docs check, focused PostgreSQL 17 tests on port 5549, one removal check per control, programme CI and independent review before integration. |

1. Ship the wrapper, scoped choice, purpose guard, sender inventory and focused checks. Apply the guard to Homes introduction enqueue on top of #756 and keep dispatch checks. #291 and vendor intake can rely on the shared module, signatures and synthetic fixture.
2. Integrate the deferred paths with their owners and run #99 before closing #104. Revert the code commit for rollback, with no schema rollback.
