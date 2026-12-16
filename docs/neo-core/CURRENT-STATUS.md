# Neo Core Current Status

## CURRENT MILESTONE

Milestone 1 — Missing Infrastructure Foundations. Programme master:
[#128](https://github.com/r-scheele/Neo/issues/128).

## ACTIVE ISSUE

[#141](https://github.com/r-scheele/Neo/issues/141) — Implement programme instances,
participants, submissions and concurrency-safe capacity.

Active branch: `ab/feat-0141-programme-runtime` in worktree `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0141-programme-runtime`, based on
`e47d1ba6bf450bfac937a6eb3608e3b6d83cb730` (issue #140 application version lifecycle; PR
[#185](https://github.com/r-scheele/Neo/pull/185) pending integration).

## COMPLETED

- Milestone 0 (#172/#173, PR #178), workspace foundation #134 (PR #179),
  membership/RBAC #135 (PR #180), tenant isolation #136, public tokens #137,
  workspace audit/retention #138, definition compiler #139 and definition lifecycle
  #140 are implemented and reviewed; #140 commit `e47d1ba6bf450bfac937a6eb3608e3b6d83cb730` awaits PR
  [#185](https://github.com/r-scheele/Neo/pull/185).
- [#141](https://github.com/r-scheele/Neo/issues/141) implementation draft: migration
  122, programme runtime/capacity service, PostgreSQL race/lifecycle tests, ADR-NC-019
  and specs.

## VERIFIED

- Baseline on `32286c271e70001e6b0005c838c2aaf90cce5db6`: 1250/1250 PostgreSQL tests,
  env/typecheck/docs/audit/diff and assistant benchmark 12/12 turns, 6/6 fixtures.
- #135: 11/11 focused, 1263/1263 full, specialist+senior PASS 9.0; #136/#137/#138/#139/#140
  focused/full suites pass with their PR evidence; #141 candidate verification is run as
  the issue gate.

## REVIEW FINDINGS

- Milestone 0/#134/#135 findings recorded in PR evidence; #136–#140 findings recorded
  with their PRs; #141 independent review pending final checks.

## BLOCKERS

No internal engineering blocker. External gates remain production deployment, real
money/messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation. Port `5432` is occupied by an
unrelated project; Neo tests use isolated port `5549` and per-issue databases
(`neo_test_0141` for this issue).

## NEXT ACTION

Run #141 final checks/independent reviews, commit/push PR to `programme/neo-core`, merge
when CI passes, then continue with the next dependency-ready M3 issue in
`issue-manifest.json` (generic records [#142](https://github.com/r-scheele/Neo/issues/142)).
