# Neo Core Current Status

Updated 2026-12-18 (round 05). Programme master: [#128](https://github.com/r-scheele/Neo/issues/128).
Integration branch `programme/neo-core` at `513b9fc`.

> **Product direction (2026-12-18).** Neo is one product on one public WhatsApp number. Commerce,
> Homes and Registrations are capabilities inside that experience, not separate customer products.
> Customers describe what they need in text, pictures, documents or voice notes. Neo staff install,
> certify and manage every integration. The consolidated Neo roadmap and all new GitHub issues are
> owned by the Neo everyday tasks backlog (issues from #258). Do not create a competing backlog from
> this programme; #128 tracks the Neo Core programme scope within it.

## CURRENT MILESTONE

Round 05 integrated the football and academy acceptance work, shared capabilities and
runtime follow-ups. The commercial validation and operational gates below remain open.

## ACTIVE WORK

- No issue PR is open against `programme/neo-core`. #252, #255 and #256 merged after review,
  green CI on the exact head and a trial merge with focused tests.
- [#128](https://github.com/r-scheele/Neo/issues/128#issuecomment-7761675422) tracks the Neo Core programme. The open epics cover application-engine
  acceptance ([#130](https://github.com/r-scheele/Neo/issues/130)), the four Neo Registrations scenarios and commercial validation
  ([#131](https://github.com/r-scheele/Neo/issues/131)), the shared-capability catalogue and remaining operational and localisation
  work ([#132](https://github.com/r-scheele/Neo/issues/132)), and the browser/computer execution scope tracked by #171 ([#133](https://github.com/r-scheele/Neo/issues/133#issuecomment-7846748959)).
- [#153](https://github.com/r-scheele/Neo/issues/153#issuecomment-7850639073) lists the football follow-ups merged in #233, including “late and
  closed-registration payments go to refund review”, the status filter, roster export and
  WhatsApp flow. GitHub still shows the issue open. Check the full acceptance criteria before closing.
- [#157](https://github.com/r-scheele/Neo/issues/157) calls for “real customer validation and affordability evidence”. The academy
  prerequisite is closed. The football completeness check and customer participation remain.
- [#167](https://github.com/r-scheele/Neo/issues/167#issuecomment-7853587549) still needs “production alerts, log retention, managed backups and live provider costs”.
- [#169](https://github.com/r-scheele/Neo/issues/169#issuecomment-7844996112) lists five planned templates: membership association, appointment booking, event
  management, property management and solar aftercare. Commercial validation gates them.
  #252 merged the route follow-ups from #246.
- [#170](https://github.com/r-scheele/Neo/issues/170) is closed. #255 merged workspace copy, staff Hausa opt-in, text direction and
  override scoping, review route coverage, status filter options and the roster heading. The ledger
  records Hausa translation review, outbound messages and report export localisation as later work.
- [#171](https://github.com/r-scheele/Neo/issues/171#issuecomment-7853503954) requires “a killable, network-restricted process” before any real adapter.
  #256 merged the crash-recovery test after a fixture submit. Desktop/live adapters and the production
  credential and legal gates remain external.
- [#174](https://github.com/r-scheele/Neo/issues/174#issuecomment-7842881827) still needs “automatic compaction in WhatsApp conversations”. The
  coordinator ledger marks this design-first and leaves it unscheduled. It needs workspace-bound
  Commerce sessions and touches the unified number and identity.
- [#177](https://github.com/r-scheele/Neo/issues/177#issuecomment-7843412641) has “WhatsApp (#94) use of profile memory” and privacy hardening left.
  #232 integrated consented memory for programme insights. #247 shipped the route hardening noted in the merge comment.

## COMPLETED (merged into programme/neo-core)

- Foundations and engine: #129, #134–#146, #172 and #173.
- Round 05: 33 merged PRs. [HANDOFF.md](HANDOFF.md) lists every PR, its issue and merge commit.
- Closed this round: #147–#152, #154–#156, #158–#166, #168, #170, #175 and #176. GitHub remains
  authoritative for closure.

## VERIFIED

- The coordinator ledger's merges match GitHub and the integration branch's first-parent
  history. GitHub Verify, WhatsApp Lab and the full PostgreSQL check passed on the merged PRs.
- Use PostgreSQL on port 5549 for Neo tests. Port 5432 is out of scope. PR CI's full
  PostgreSQL suite is the authority.

## BLOCKERS

- Real-customer commercial validation (#157), the production infrastructure scope (#167),
  and live adapter qualification (#171) require external work. #174 needs a design decision.
- No production deployment, production database change, real money, real messages or live
  provider commands. Never push to `main`: it triggers production auto-deploy. Final integration
  to `main` is by reviewable PR only. Dependabot and other PRs against `main` are out of scope.

## NEXT ACTION

1. Pick up executable follow-ups from the list below. The remaining issue scope needs external
   access, real customers or a design decision (#174).
2. Check #153 against the full acceptance criteria. Close each issue only with evidence.
3. Carry the recorded low follow-ups below into the next handoff.

### Recorded low follow-ups

- [#158](https://github.com/r-scheele/Neo/issues/158): Trace-only inbox rows for mixed receipt batches, direct backend receipt guard tests, receipt failure error classification, and manual reconciliation after a recipient number changes (F1–F4).
- [#163](https://github.com/r-scheele/Neo/issues/163): Broaden privacy leak checks, use collision-resistant synthetic markers, and commit seller self-decision and cross-reviewer confirmation tests (R2-F1–F3). A certified production evidence reader remains external (R2-F4).
- [#167](https://github.com/r-scheele/Neo/issues/167): Track #247 N3, worker-side system-error classification, and tests for the system-error code format and ignored request ID on malformed paths.
- [#169](https://github.com/r-scheele/Neo/issues/169): Earlier #243 review notes cover the boundary test word list and file exclusion, confirmation replay behaviour, and the record-name fallback (N1–N4). #252 merged #246 N1–N3.
- [#170](https://github.com/r-scheele/Neo/issues/170): #255 review low notes N1, N3, N4, N5 and N6 are in the coordinator ledger.
- [#171](https://github.com/r-scheele/Neo/issues/171): #254 notes cover a lock for late results and how a pending failure is displayed.
- [#175](https://github.com/r-scheele/Neo/issues/175): #251 notes cover an abort during budget reservation (N-2), N-3 and logging billing errors as network failures (NIT-4).
- [#176](https://github.com/r-scheele/Neo/issues/176): R1–R4 cover settling dead-lettered runs, attributing worker outcomes to a system actor, planning a concurrent rebuild of migration 157's index before production, and documenting retries for terminal runs.
- [#177](https://github.com/r-scheele/Neo/issues/177): F1–F4 cover memory purge at member revocation, concurrent erasure planning, respecting legal holds and adding committed cross-session/workspace token and seller-page tests. N-A–N-E cover leak assertions, key order, a test comment, a duplicate read and doc wording.
