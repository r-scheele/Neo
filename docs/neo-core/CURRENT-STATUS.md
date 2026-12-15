# Neo Core Current Status

## CURRENT MILESTONE

Milestone 1 — Missing Infrastructure Foundations. Programme master:
[#128](https://github.com/r-scheele/Neo/issues/128).

## ACTIVE ISSUE

[#137](https://github.com/r-scheele/Neo/issues/137) — Add secure public access tokens,
secure registration links and ownership boundaries.

Active branch: `ab/feat-0137-public-access` in worktree
`/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0137-public-access`, based on `c85de3cdeef5d1d7ac8e5c4ee827bfa646d03c41` (issue #136 tenant isolation; PR
[#181](https://github.com/r-scheele/Neo/pull/181) pending integration).

## COMPLETED

- Milestone 0 (#172/#173, PR #178), workspace foundation #134 (PR #179) and
  membership/RBAC #135 (PR pending integration) are implemented and reviewed.
- [#136](https://github.com/r-scheele/Neo/issues/136) tenant isolation context and
  boundary guards implemented with focused tests, commit `c85de3cdeef5d1d7ac8e5c4ee827bfa646d03c41`; PR
  [#181](https://github.com/r-scheele/Neo/pull/181) pending integration.
- [#137](https://github.com/r-scheele/Neo/issues/137) implementation draft: migration
  119, `src/neo-core/public-access.ts`, focused tests, ADR-NC-015 and specs.

## VERIFIED

- Baseline on `32286c271e70001e6b0005c838c2aaf90cce5db6`: 1250/1250 PostgreSQL tests,
  env/typecheck/docs/audit/diff and assistant benchmark 12/12 turns, 6/6 fixtures.
- #135: focused 11/11, full 1263/1263, specialist round-2 PASS after repairs; #136:
  focused 4/4, full suite pass recorded with PR; #137 candidate verification is run as
  the issue gate.

## REVIEW FINDINGS

- Milestone 0/#134/#135 low non-blocking findings are recorded in their PR evidence.
- #137 independent review is pending final candidate checks.

## BLOCKERS

No internal engineering blocker. External gates remain production deployment, real
money/messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation. Port `5432` is occupied by an
unrelated project; Neo tests use isolated port `5549` and per-issue databases
(`neo_test_0137` for this issue).

## NEXT ACTION

Run #137 final checks/independent reviews, commit/push PR to `programme/neo-core`, merge
when CI passes, then continue with workspace audit/retention
[#138](https://github.com/r-scheele/Neo/issues/138) and application definitions
[#139](https://github.com/r-scheele/Neo/issues/139).
