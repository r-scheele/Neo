# ENG-PLAN-0624: Move the remaining Homes choice points to the presentation engine

**Tracking issue:** [#624](https://github.com/r-scheele/Neo/issues/624)
**Implements:** [DESIGN-SPEC-0624](DESIGN-SPEC-0624-whatsapp-presentation-engine.md)
**Surfaces affected:** `whatsapp/neo-homes` only (channel caller). No shared/presentation, provider-runtime, notifications, commerce, or migrations.
**Public-claims impact:** `none`

## 1. Summary

After the move-in date and notification-consent steps, this slice moves, in priority order:

1. the **search-action review** (`activate` / `pause` / `resume` / `delete` / `complete`);
2. the **renter lists** (`my options` / `saved homes`, and `my visits`);
3. the **contact consent** buttons (interest confirmation and lister contact-sharing consent).

The existing confirmation services stay the only authority for a write.

## 2. Storage and routing

- `homes-offers.ts` renders and stores every offer in the existing `homes_search_events` journal. A review
  offer hangs off its search, a list off the first row's search, a consent off the matched search with
  `participant_id` set to whoever was asked (for a lister that is not the search owner). No migration.
- The stored offer keeps controls only: no message text, row descriptions, area names (option rows keep
  their number) or confirmation token. A confirm choice stores the confirmation id and the token is rebuilt
  from that record. Participant erasure redacts offer rows like other search events.
- `homes-offer-replies.ts` runs first in `processHomesConversation`. A tap is looked up by participant and
  offer id; a typed reply is checked against the participant's latest offer only. It re-enters the owning
  handler with the value that handler already understands (confirmation token, `homes:search:keep`,
  `homes:connection:not-now`, `homes:detail:<id>`, `homes:visitstatus:<id>`).
- Every turn spends the offer for typed replies, answered or not, and so does any Homes notification to
  that participant. The one exception is a number typed at a confirmation. Taps keep working until they
  expire, subject to the confirmation service.
- While staff own the participant's request, every control tap and typed confirmation gets the staff-owned
  reply and writes nothing.

## 3. Behaviour

- Confirm choices are restricted: tap or exact label. A number gets `To go ahead, reply "<label>" ...`
  and writes nothing.
- Stale, expired and foreign taps write nothing and say so. A late `Not now` is honoured. A redelivered
  confirm event reports the search state with no write.
- A stale, repeated or foreign tap now reports `homes_search_offer_rejected` (before: the handler's
  `*_confirmation_rejected`); nothing is written either way.
- Demand off rejects a review confirm; matching off rejects a consent confirm. Declines stay available.
- List taps do not expire (read-only, re-checked against current records as before). New: a typed number
  opens a row while the list is the last thing shown (visit titles also work).
- A review or consent question longer than the button limit is sent whole as numbered text.

Copy and behaviour changes:

- The review button `Confirm` is now `Activate search`, `Confirm pause`, `Confirm resume`,
  `Confirm delete` or `Confirm complete`, so repeating a typed command opens a fresh review.
- A long review or lister consent no longer produces an over-limit button message.
- Button and row ids are opaque control ids. A control id sent as typed text no longer acts.
- A confirm button expires 15 minutes after that message was sent.

## 4. Not moved

Button and list menus whose ids are fixed commands: the home actions menu, visit status and review
buttons, outcome choices, note and photo menus, comparison buttons, status menus, the match-alert and
lister-consent entry buttons sent by notifications, and the supply (listing) flow.

## 5. Verification

- `cd platform/neo-api && npm run typecheck`
- with `NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test`, concurrency 1:
  `npm run test:homes`, `test/presentation-*.test.ts`, `npm run docs:check`, `test/whatsapp-lab.test.ts`
- Do not run `test/whatsapp.test.ts`.

## 6. Rollout / rollback

Single branch; no migration, provider, notification or commerce change. Rollback is `git revert`.
Buttons sent before the deploy (raw confirmation tokens) still confirm through the unchanged handlers.
