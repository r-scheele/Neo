# ENG-PLAN-0624: Move Homes notification-consent and match-alert buttons to the presentation engine

**Tracking issue:** [#624](https://github.com/r-scheele/Neo/issues/624)
**Implements:** [DESIGN-SPEC-0624](DESIGN-SPEC-0624-whatsapp-presentation-engine.md)
**Surfaces affected:** `whatsapp/neo-homes` only (channel caller). No shared/notifications, provider-runtime, commerce, or migrations.
**Public-claims impact:** `none`

## 1. Summary

Extend the 0624 wiring from the move-in date step to the two consent surfaces: the draft-search
`Notify me` / `No thanks` prompt and the results `Enable match alerts` / `No alerts` prompt. Both
record consent to be messaged, so they use a **restricted (`consequential`) effect** — only a tap
(control id) or the exact label resolves; a bare number, ordinal, or partial text never enables
alerts and falls through to today's parser.

## 2. Shape of the change

- Generalise the existing offer machinery into `renderHomesOffer(interaction)` (render + store) and
  keep the existing `resolveHomesOfferTap` / typed resolver as the single resolve path. No copy-paste.
- The consent `Interaction` carries the parser value in `action.args.reply` (`notify me` / `no thanks`),
  so a resolved choice re-enters the existing flow unchanged and the existing parser/confirmation
  remains the sole authority for the write.
- Preserve the two display surfaces via a label parameter (`Notify me`/`No thanks` vs
  `Enable match alerts`/`No alerts`), both mapping to the same trusted action.
- A stale, superseded, expired or foreign tap can never enable alerts (restricted resolution +
  version/scope checks). The decline direction is always honored: an expired `No thanks` tap still
  declines, because declining never enables alerts and a customer must always be able to opt out.
- Reuse the review lessons: control ids consumed first, offer retired when Neo asks something else,
  deterministic offer id from `sourceEventId`, no offer for non-draft searches, offer events out of
  staff activity history, and a replayed tap continues as a replay.

## 3. Tests

- Capture today's consent behaviour (typed `yes`/`no`/`notify me`/`no thanks`/Pidgin, and the two
  button ids) before any change.
- Restricted resolution, late decline, stale/expired/foreign tap never enables, worker-retry with a
  fixed `now`, and a synthetic Lab scenario.

## 4. Verification

- `npm run typecheck`
- presentation tests, `test:homes`, and the Lab test on `NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test`. Do not run `test/whatsapp.test.ts`.

## 5. Rollout / rollback

Single branch; no migration, no provider/notification/commerce change. Rollback is `git revert`.
