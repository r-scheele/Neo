# Neo Core Current Status

## CURRENT MILESTONE

Milestone 1 — Missing Infrastructure Foundations. Programme master:
[#128](https://github.com/r-scheele/Neo/issues/128).

## ACTIVE ISSUE

[#135](https://github.com/r-scheele/Neo/issues/135) — Implement organisation
membership, invitations and scoped RBAC.

Active branch: `ab/feat-0135-membership-rbac` in worktree
`/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0135-membership-rbac`, based on
`536608798a36ad833cc465d907e2c0b77f2b2d0b` (issue #134 workspace foundation; PR
[#179](https://github.com/r-scheele/Neo/pull/179) pending integration).

## COMPLETED

- Milestone 0: verified baseline at `32286c271e70001e6b0005c838c2aaf90cce5db6`,
  reconciled 92-issue programme manifest, target architecture/ADRs, traceability,
  open-source research, milestone M8 backlog; independent review 9.5 PASS.
- [#172](https://github.com/r-scheele/Neo/issues/172) and research
  [#173](https://github.com/r-scheele/Neo/issues/173) closed after integration via
  PR [#178](https://github.com/r-scheele/Neo/pull/178) into `programme/neo-core`.
- [#134](https://github.com/r-scheele/Neo/issues/134) canonical workspace foundation:
  migration `117_neo_core_workspaces.sql`, `src/neo-core/workspaces.ts`, focused tests,
  ADR-NC-012 and specs committed as `536608798a36ad833cc465d907e2c0b77f2b2d0b`;
  independent review 9.0 PASS; PR [#179](https://github.com/r-scheele/Neo/pull/179).
- [#135](https://github.com/r-scheele/Neo/issues/135) implementation draft:
  migration `118_neo_workspace_membership.sql`, `src/neo-core/membership.ts`,
  workspace owner-seeding integration, focused tests, ADR-NC-013 and specs.

## VERIFIED

- Baseline on base commit: env, typecheck, docs, production dependency audit, diff
  integrity, full PostgreSQL suite (1250/1250) and assistant benchmark (12/12 turns,
  6/6 fixtures, zero unintended writes).
- Issue #134 candidate verification: focused workspace tests 5/5, typecheck, docs,
  programme test, diff and full PostgreSQL suite 1257/1257; independent review PASS.
- Issue #135 candidate verification is run as the issue gate; evidence is recorded
  with the issue PR. Sandbox pre-checks passed focused 10/10 and Homes 329/329.

## REVIEW FINDINGS

- Milestone 0 findings and issue #134 findings (F1–F4 low non-blocking wording/defense-
  in-depth items) are recorded in their PR evidence and handoff.
- Issue #135 independent review is pending final candidate freeze and checks.

## BLOCKERS

No internal engineering blocker. External gates remain production deployment, real
money/messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation. Port `5432` is occupied by an
unrelated project; Neo tests use isolated port `5549` and per-issue databases
(`neo_test_0135` for this issue).

## NEXT ACTION

Run issue #135 final checks and independent review, fix confirmed findings, commit/push
branch `ab/feat-0135-membership-rbac`, open PR against `programme/neo-core`, merge when
CI passes, then continue with
[#136](https://github.com/r-scheele/Neo/issues/136) tenant isolation and
[#137](https://github.com/r-scheele/Neo/issues/137) public access tokens.
