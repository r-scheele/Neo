# Neo Core Current Status

## CURRENT MILESTONE

Milestone 1 — Missing Infrastructure Foundations. Programme master:
[#128](https://github.com/r-scheele/Neo/issues/128).

## ACTIVE ISSUE

[#136](https://github.com/r-scheele/Neo/issues/136) — Enforce tenant isolation across
queries, jobs, uploads, notifications, payments and exports.

Active branch: `ab/feat-0136-tenant-isolation` in worktree
`/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0136-tenant-isolation`, based on
`a9b6d919d45e2d33a1d4f5dc870ea2c31f2b882d` (issue #135 membership/RBAC; PR [#180](https://github.com/r-scheele/Neo/pull/180)
pending integration).

## COMPLETED

- Milestone 0: verified baseline, reconciled programme manifest, target architecture/
  ADRs, traceability, open-source research and milestone M8 backlog; independent review
  9.5 PASS.
- [#172](https://github.com/r-scheele/Neo/issues/172)/[#173](https://github.com/r-scheele/Neo/issues/173)
  integrated via PR [#178](https://github.com/r-scheele/Neo/pull/178).
- [#134](https://github.com/r-scheele/Neo/issues/134) canonical workspace foundation
  integrated via PR [#179](https://github.com/r-scheele/Neo/pull/179); independent
  review 9.0 PASS.
- [#135](https://github.com/r-scheele/Neo/issues/135) membership/invitations/scoped RBAC:
  migration 118, `src/neo-core/membership.ts`, security repairs from specialist review,
  focused tests 11/11, full suite 1263/1263, commit `a9b6d919d45e2d33a1d4f5dc870ea2c31f2b882d`; PR
  [#180](https://github.com/r-scheele/Neo/pull/180) pending integration.
- [#136](https://github.com/r-scheele/Neo/issues/136) implementation draft:
  `src/neo-core/tenant-isolation.ts`, focused cross-tenant tests, ADR-NC-014 and specs.

## VERIFIED

- Baseline on `32286c271e70001e6b0005c838c2aaf90cce5db6`: 1250/1250 PostgreSQL tests,
  env/typecheck/docs/audit/diff and assistant benchmark 12/12 turns, 6/6 fixtures,
  zero unintended writes.
- Issue #135: focused 11/11, full suite 1263/1263, benchmark 12/12, specialist round-2
  PASS after repairing two high must-fix findings; senior review evidence in PR.
- Issue #136 candidate verification is run as the issue gate; evidence is recorded with
  the issue PR.

## REVIEW FINDINGS

- Milestone 0/#134 low non-blocking findings are recorded in their PR evidence.
- #135 low non-blocking findings (revoked re-entry API wording, initiator identity
  validation deferred to refund workflow, sequential-only double-accept test, documented
  clock seam) are recorded in PR evidence.
- Issue #136 independent senior/specialist review is pending final candidate checks.

## BLOCKERS

No internal engineering blocker. External gates remain production deployment, real
money/messages, live provider certification, physical Android qualification, paid
infrastructure and customer commercial validation. Port `5432` is occupied by an
unrelated project; Neo tests use isolated port `5549` and per-issue databases
(`neo_test_0136` for this issue).

## NEXT ACTION

Run issue #136 final checks and independent reviews, fix confirmed findings, commit/push
branch `ab/feat-0136-tenant-isolation`, open PR against `programme/neo-core`, merge when
CI passes, then continue with public access tokens
[#137](https://github.com/r-scheele/Neo/issues/137) and workspace audit/retention
[#138](https://github.com/r-scheele/Neo/issues/138).
