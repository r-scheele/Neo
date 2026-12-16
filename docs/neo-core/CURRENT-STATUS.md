# Neo Core Current Status

## CURRENT MILESTONE

Milestone 3, Application and Process Engine.
Programme master: [#128](https://github.com/r-scheele/Neo/issues/128).

## ACTIVE ISSUE

[#143](https://github.com/r-scheele/Neo/issues/143) implements the generic workflow and approval engine.

Active branch `ab/feat-0143-workflow-engine` in
`/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0143-workflow-engine`,
based on `a9b83fd6a764a04deee6245f562df123a4ce003a` on `programme/neo-core`.

## COMPLETED

- Milestone 0 (#172/#173 PR #178), workspace foundation #134 (PR #179), membership/RBAC #135
  (PR #180), tenant isolation #136, public tokens #137, workspace audit #138, definition
  compiler #139 (PR #184), definition lifecycle #140 (PR #185) and programme runtime #141
  (PR #186) are implemented and reviewed.
- #141 implementation commit `1dfcb0170e27af920bf10daa768fc397350ceb82`; merged into
  `programme/neo-core` as `756746ff23370a2b33e1e073fe68119187463e08`.
- #142 merged in [#187](https://github.com/r-scheele/Neo/pull/187) at
  `a9b83fd6a764a04deee6245f562df123a4ce003a`.

## VERIFIED

- GitHub checks passed for the merged definition compiler, definition versions and
  programme runtime in [#184](https://github.com/r-scheele/Neo/pull/184),
  [#185](https://github.com/r-scheele/Neo/pull/185) and [#186](https://github.com/r-scheele/Neo/pull/186).
- All 45 #142 records tests passed locally. GitHub Verify, the full PostgreSQL suite, and
  WhatsApp Lab browser regression passed on `7f8a442debecb8de901acf4fcdd32b1e47159093`.
  [GitHub CI](https://github.com/r-scheele/Neo/actions/runs/49792993334).

## REVIEW FINDINGS

- The records service now checks duplicate keys at import, edit and restore, protects
  archived records and checks permissions before exporting. Required links are saved
  in the same transaction as the record.
- Follow-up checks cover empty single-column rows, malformed quotes, impossible dates
  and blank numbers. CSV import excludes types with required relationship fields.
- Export rejects a type containing only relationships. Previously it returned blank lines and counted the rows as exported.
- Only an explicit boolean can opt into archived rows. Custom fields named
  `constructor` and `created_at` now export and sort using the record values.
- Database constraints bind relationships and history to one programme instance. CSV export
  counts complete rows within its byte limit. Date validation rejects oversized values, and
  single and bulk archive share the same mutation and audit logic.
- Relationship changes only lock records in the programme being changed.

## BLOCKERS

No internal engineering blocker. External gates remain production deployment, real
money/messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation. Port `5432` is occupied by an unrelated
project; Neo tests use isolated port `5549` and per-issue databases (`neo_test_0143` for this issue).

## NEXT ACTION

Implement and verify [#143](https://github.com/r-scheele/Neo/issues/143).
