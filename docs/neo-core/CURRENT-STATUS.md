# Neo Core Current Status

## CURRENT MILESTONE

Milestone 1 — Missing Infrastructure Foundations. Programme master:
[#128](https://github.com/r-scheele/Neo/issues/128).

## ACTIVE ISSUE

[#138](https://github.com/r-scheele/Neo/issues/138) — Persist and expose application
audit events, retention policies and privacy deletion boundaries.

Active branch: `ab/feat-0138-workspace-audit` in worktree `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0138-workspace-audit`, based on
`6b627c14feb09bb3e41493b4e82786b945a8ce36` (issue #137 public tokens; PR [#182](https://github.com/r-scheele/Neo/pull/182)
pending integration).

## COMPLETED

- Milestone 0 (#172/#173, PR #178), workspace foundation #134 (PR #179),
  membership/RBAC #135 (PR #180 pending integration), tenant isolation #136 and public
  access tokens #137 are implemented and reviewed; #137 commit `6b627c14feb09bb3e41493b4e82786b945a8ce36` awaits PR
  [#182](https://github.com/r-scheele/Neo/pull/182).
- [#138](https://github.com/r-scheele/Neo/issues/138) implementation draft: migration
  120, `src/neo-core/workspace-audit.ts`, `src/neo-core/data-classification.ts`,
  integrated #134/#135/#137 audit appends, tests, ADR-NC-016 and specs.

## VERIFIED

- Baseline on `32286c271e70001e6b0005c838c2aaf90cce5db6`: 1250/1250 PostgreSQL tests,
  env/typecheck/docs/audit/diff and assistant benchmark 12/12 turns, 6/6 fixtures.
- #135: focused 11/11, full 1263/1263, specialist+senior PASS weighted 9.0; #136:
  focused 4/4, full suite pass recorded with PR; #137: focused 3/3, full suite pass
  recorded with PR; #138 candidate verification is run as the issue gate.

## REVIEW FINDINGS

- Milestone 0/#134/#135 low non-blocking findings are recorded in their PR evidence.
- #136/#137 review findings are recorded in their PR evidence.
- #138 independent review is pending final candidate checks.

## BLOCKERS

No internal engineering blocker. External gates remain production deployment, real
money/messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation. Port `5432` is occupied by an
unrelated project; Neo tests use isolated port `5549` and per-issue databases
(`neo_test_0138` for this issue).

## NEXT ACTION

Run #138 final checks/independent reviews, commit/push PR to `programme/neo-core`, merge
when CI passes, then continue with versioned application definitions
[#139](https://github.com/r-scheele/Neo/issues/139).
