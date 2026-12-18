# Neo Core Handoff

This is the exact resumable checkpoint for the Neo Core programme. GitHub is the
authoritative lifecycle record; [issue-manifest.json](issue-manifest.json) maps
programme IDs to real issue URLs, dependencies, status and evidence.

## Current checkpoint (round 05, 2026-12-18)

- **Programme master:** [#128](https://github.com/r-scheele/Neo/issues/128)
- **Programme integration branch:** `programme/neo-core` at `daca5e2`. Target every issue PR
  at it. Do **not** push programme work to `main`: a `main` push triggers the protected
  production auto-deploy workflow. Final integration to `main` remains a reviewable PR only.
- **Merged into the programme branch:** #129, #134–#146, #172, #173 (closed) and implementation
  PRs for #147–#152, #155, #156, #158–#166, plus partial PRs for #167 (#190, #204) and #170 (#214).
  Issues merged into a non-default branch do not auto-close. A read-only acceptance audit is
  deciding which of them are complete (see "Round 05 agents" below).
- **Open PR:** [#224](https://github.com/r-scheele/Neo/pull/224) for #153. It contains the
  football scenario hardening, the merge with `programme/neo-core` and the organiser review
  pages. Round-2 review: the security specialist passed it; the senior reviewer is waiting on
  a full-suite result for this exact candidate.
- **Coordinator records:** `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-core-evidence/parallel/round-05/`
  (`allocations.json`, `COMMON-BRIEF.md`, per-issue evidence).

### Round 05 agents (one issue each, isolated worktree and database)

| Issue | Branch | Base | Migration | Test DB |
| --- | --- | --- | --- | --- |
| #154 training academy reuse | `ab/feat-0154-training-academy` | #224 branch | 150 | `neo_test_0154_r5` |
| #153 follow-ups (late payments, status filter, roster export, WhatsApp flow) | `ab/feat-0153-football-followups` | #224 branch | 152 | `neo_test_0153_r5` |
| #167 security baseline gaps | `ab/feat-0167-security-baseline` | programme | 151 | `neo_test_0167_r5` |
| #170 localisation and low bandwidth | `ab/feat-0170-localisation-low-bandwidth` | programme | 154 | `neo_test_0170_r5` |
| #171 isolated browser runtime | `ab/feat-0171-browser-runtime` | programme | 159 | `neo_test_0171_r5` |
| #174 context consolidation | `ab/feat-0174-context-consolidation` | programme | 155 | `neo_test_0174_r5` |
| #175 model cost budgets | `ab/feat-0175-cost-budgets` | programme | 156 | `neo_test_0175_r5` |
| #176 procedure registry | `ab/feat-0176-procedure-registry` | programme | 157 | `neo_test_0176_r5` |
| #177 consented profile memory | `ab/feat-0177-profile-memory` | programme | 158 | `neo_test_0177_r5` |
| Acceptance audit of merged-but-open issues | read-only | programme | — | — |

Migration numbers 150–159 are reserved for these agents. The next free number is 160.

## Resume steps

1. Read [CURRENT-STATUS.md](CURRENT-STATUS.md) and the round-05 `allocations.json`.
2. Reconcile GitHub with `gh issue list --state open --limit 200` and
   `gh pr list --base programme/neo-core`. Do not recreate existing issues or branches.
3. For each round-05 branch, check whether its PR exists. Recover the branch and evidence
   before reassigning the issue.
4. Integration order: #224 (#153) → #154 and the #153 follow-ups → the others, in any order
   once each has independent review and green CI. Update each PR against the current
   programme branch and reverify before merging.
5. After #154: #168 (evaluation harness over #153–#156), #169 (templates), then #157
   (commercial validation; the customer-facing part is external).

## Local environment

Use Node 24 and an isolated PostgreSQL 17 database. Many agents share one container with
`max_locks_per_transaction=64`: run only focused tests locally and rely on PR CI for the
full suite. An `out of shared memory` (53200) failure under concurrency is environmental;
rerun that file alone.

```sh
export PATH=/Users/Abdul/.local/share/mise/installs/node/24.16.0/bin:$PATH
export npm_config_cache=/tmp/neo-npm-cache
cd /Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0143-workflow-engine/platform/neo-api
export NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_0143

# One-time database container if absent:
# docker run -d --name neo-postgres-core-test --restart unless-stopped \
#   -e POSTGRES_USER=neo -e POSTGRES_PASSWORD=neo -e POSTGRES_DB=neo_test \
#   -p 127.0.0.1:5549:5432 postgres:17-alpine
# PGPASSWORD=neo createdb -h 127.0.0.1 -p 5549 -U neo neo_test_0143

npm run typecheck
npm run docs:check
APP_ENV=test APP_URL=http://localhost:3000 \
  DATABASE_URL="$NEO_TEST_POSTGRES_URL" \
  MOCK_WHATSAPP_PROVIDER=true MOCK_PAYMENT_PROVIDER=true MOCK_LOGISTICS_PROVIDER=true \
  MOCK_AI_PROVIDER=true MOCK_IDENTITY_PROVIDER=true MOCK_UPLOAD_PROVIDER=true \
  npm run env:check
npm test
npm audit --omit=dev --audit-level=high
```

Port `5432` belongs to an unrelated project container on this workstation. Keep the
Neo test database on port `5549`; never point tests at another project's database,
a development database or production. The full suite takes roughly 18 minutes; run
it once at the final gate. Never run live provider commands (`ai:smoke:*`,
`whatsapp:smoke:meta`, `providers:canary`, etc.) without explicit authority.

## What exists and must be preserved

- Modular monolith, PostgreSQL 17, durable inbox/outbox, signed callbacks, replay,
  confirmations, audit, telemetry and provider certification.
- Existing Commerce and Homes domains and all 1,250 baseline tests.
- Existing open issues #84–#125 and draft PR #126 for #90 remain in their original
  milestones; the new Neo Core milestone uses issues #128–#177.

## Accepted decisions

See [ARCHITECTURE-DECISIONS.md](ARCHITECTURE-DECISIONS.md):
modular monolith retained; workspace tenancy first; declarative versioned application
definitions; AI proposes configuration and deterministic software executes; reuse
existing money authority; secure web surfaces for complex/public work; controlled
component registry; isolated integration branch; capacity/application/payment facts
distinct; Platform Core and provider boundaries preserved; affordability through
deterministic execution; workspace ID is the tenant key for new Neo Core data
(ADR-NC-012); membership/scoped permissions use one deny-by-default backend authorizer
(ADR-NC-013); one server-resolved tenant context and boundary guards protect new Neo Core operations (ADR-NC-014).

## Next dependency-ready work

See "Round 05 agents" above. Blocked on the round-05 results: #168 and #169 (need #154),
#157 (needs #153 and #154). The full order is in [EXECUTION-ORDER.md](EXECUTION-ORDER.md).

## Evidence and reporting rules

- Never mark a check passed without executing it on the final candidate.
- Classify failures as current, pre-existing, environmental, external, or obsolete
  assumptions after investigation.
- Record exact commands, exit codes, results and artifact paths.
- Independent review is required for implementation issues; confirmed findings must
  be corrected and re-verified.
- No production deployment, production database change, real money, real messages
  or permanent paid infrastructure.
