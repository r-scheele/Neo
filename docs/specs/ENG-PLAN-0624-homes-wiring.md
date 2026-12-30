# ENG-PLAN-0624: Wire the WhatsApp presentation engine into one Homes conversation path

**Tracking issue:** [#624](https://github.com/r-scheele/Neo/issues/624)
**Implements:** [DESIGN-SPEC-0624](DESIGN-SPEC-0624-whatsapp-presentation-engine.md)
**Surfaces affected:** `whatsapp/neo-homes` only (channel caller). No provider-runtime, notifications, commerce, or migrations.
**Public-claims impact:** `none`

## 1. Summary

The shared presentation engine (`platform/neo-api/src/shared/presentation`) is pure and reviewed. This slice wires it into exactly one existing Homes conversation path — the draft-search **move-in date** choice step in `whatsapp/neo-homes/src/homes-demand-conversation.ts` — and stores the serialized `PresentationOffer` in the draft's existing append-only event journal (`homes_search_events.metadata_json`, `event_type = "search_offer_rendered"`), so no migration is authored.

## 2. Chosen path and why it is smallest

- The draft-search flow (`processHomesDemandConversation`) is the only Homes path that is fully deterministic (no planner/model), so "resolve before any planner/model call" is naturally satisfied at the top of the handler.
- `move-in date` is the first **choice** step in `homesSearchMissingFields` order (apartment type, area, budget are free-text/location). Its three choices — `Immediately`, `This month`, `Just looking` — are real options that write real record state (`move_in_start` / `move_in_end`), and each already maps through `extractHomesFollowUpDemandCriteria`.
- The offer is storable in existing state: `homes_search_events` already exists, is append-only and immutable, and its `metadata_json` column holds a JSON-serializable `PresentationOffer`. No migration.
- Consequential confirmations (`stageHomesSearchAction` / `confirmHomesSearchAction`) stay on the existing confirmation service and tokens, unchanged.

## 3. Design

1. **Render.** A new `renderDemandPrompt` replaces `demandPrompt` at the four demand-prompt call sites. For `move-in date` it builds an `Interaction` (choices `effect: "prepare"`, scope `{participant: participantId, workspace: tenantId, goal: subscriptionId}`, version `String(draft.version)`, expiry `now + 15m`), calls `renderPresentation(interaction, DEFAULT_PRESENTATION_ROUTE_CAPABILITIES, { deliveryEligibility: { mode: "in_session" }, offerId, now })`, stores the offer, and returns the engine payload. `in_session` is used only because the reply always answers an inbound message; no window is computed.
2. **Resolve.** At the top of `processHomesDemandConversation` (after the draft is loaded, before token/other handling), `resolveHomesSearchOfferReply` reads the latest stored offer and calls `resolveOfferReply`. A tap is `messageType === "interactive"` whose body parses as a control id (`offerIdFromControlId`). A resolved choice (tap, typed number, ordinal, or exact label) is re-entered as the canonical typed `label`, so the existing, version-checked `updateHomesSearch`/`extractHomesFollowUpDemandCriteria` path writes the record and renders the next prompt. A rejected tap (expired / unknown_id / superseded / subject_version_changed / foreign_*) returns an accurate recovery reply and performs nothing. A rejected or unrecognized **typed** reply falls through unchanged, so interruptions and "forget that" keep today's behaviour.

## 4. Tests

- `whatsapp/neo-homes/test/homes-conversation.test.ts`: capture the current behaviour and then assert the engine path — engine-rendered buttons (control-id ids, exact titles), a tapped choice writes the record, typed `"2"` / `"This month"` resolve, a stale tap recovers, and free text falls through.
- `platform/neo-api/test/whatsapp-lab.test.ts`: a replayable Homes Lab scenario showing buttons, a typed equivalent, a stale tap, and free text, with the transcript captured.

## 5. Verification

- `cd platform/neo-api && npm run typecheck`
- `NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test node --import tsx --test --test-concurrency=1 --test-reporter=spec test/presentation-*.test.ts`
- `NEO_TEST_POSTGRES_URL=… npm run test:homes`
- `NEO_TEST_POSTGRES_URL=… npm run test:whatsapp-lab`
- Do not run `test/whatsapp.test.ts`.

## 6. Rollout / rollback

Single branch; no migration, no provider change, no notification/commerce change. Rollback is `git revert`.
