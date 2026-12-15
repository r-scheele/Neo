# Neo Core Current Status

## CURRENT MILESTONE

Milestone 1 — Missing Infrastructure Foundations. Programme master:
[#128](https://github.com/r-scheele/Neo/issues/128).

## ACTIVE ISSUE

[#140](https://github.com/r-scheele/Neo/issues/140) — Implement application definition
lifecycle, immutable published versions and compatibility.

Active branch: `ab/feat-0140-application-versions` in worktree `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0140-application-versions`, based on
`d755cd969713b3b54deddc20272acc5313efe3bc` (issue #139 application-definition compiler; PR
[#184](https://github.com/r-scheele/Neo/pull/184) pending integration).

## COMPLETED

- Milestone 0 (#172/#173, PR #178), workspace foundation #134 (PR #179),
  membership/RBAC #135 (PR #180), tenant isolation #136, public tokens #137,
  workspace audit/retention #138 and application-definition compiler #139 are
  implemented and reviewed; #139 commit `d755cd969713b3b54deddc20272acc5313efe3bc` awaits PR
  [#184](https://github.com/r-scheele/Neo/pull/184).
- [#140](https://github.com/r-scheele/Neo/issues/140) implementation draft: migration
  121, lifecycle/compatibility service, tests, ADR-NC-018 and specs.

## VERIFIED

- Baseline on `32286c271e70001e6b0005c838c2aaf90cce5db6`: 1250/1250 PostgreSQL tests,
  env/typecheck/docs/audit/diff and assistant benchmark 12/12 turns, 6/6 fixtures.
- #135: 11/11 focused, 1263/1263 full, specialist+senior PASS 9.0; #136/#137/#138/#139
  focused/full suites pass with their PR evidence; #140 candidate verification is run as
  the issue gate.

## REVIEW FINDINGS

- Milestone 0/#134/#135 findings recorded in PR evidence; #136/#137/#138/#139 review
  findings recorded with their PRs; #140 independent review pending final checks.

## BLOCKERS

No internal engineering blocker. External gates remain production deployment, real
money/messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation. Port `5432` is occupied by an
unrelated project; Neo tests use isolated port `5549` and per-issue databases
(`neo_test_0140` for this issue).

## NEXT ACTION

Run #140 final checks/independent reviews, commit/push PR to `programme/neo-core`, merge
when CI passes, then continue with programme instances, participants, submissions and
capacity [ #141](https://github.com/r-scheele/Neo/issues/141).
