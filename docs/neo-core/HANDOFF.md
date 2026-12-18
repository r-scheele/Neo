# Neo Core Handoff

This is the exact resumable checkpoint for the Neo Core programme. GitHub is the
authoritative lifecycle record; [issue-manifest.json](issue-manifest.json) maps
programme IDs to real issue URLs, dependencies, status and evidence.

## Current checkpoint (round 05, 2026-12-18)

- **Programme master:** [#128](https://github.com/r-scheele/Neo/issues/128)
- **Programme integration branch:** `programme/neo-core`. Target every issue PR at this
  programme integration branch.
  Do **not** push programme work to `main`: a `main` push triggers the protected
  production auto-deploy workflow. Final integration to `main` remains a reviewable PR only.
- **Merged in round 05:** [#226](https://github.com/r-scheele/Neo/pull/226) (#174 context
  consolidation, part) and [#224](https://github.com/r-scheele/Neo/pull/224) (#153 football
  scenario and organiser review pages). Issues merged into a non-default branch do not
  auto-close; the round-05 acceptance audit closed #147, #149–#151, #155 and #160–#162 and
  recorded the remaining gaps on the other merged issues.
- **Coordinator records:** `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-core-evidence/parallel/round-05`
  holds `allocations.json`, `COMMON-BRIEF.md`, `REVIEW-BRIEF.md` and per-issue evidence,
  reviews and repairs. Agents run in isolated, disposable worktrees, so this coordinator
  directory is the recorded worktree for every in-progress issue in
  [issue-manifest.json](issue-manifest.json).

### Active issue PRs

Each PR has had, or is waiting on, a fresh-context independent review scored against the
programme gate (weighted 9.0 or higher, no open must-fix). Merge only with green CI on the
exact head.

| Issue | Branch | PR |
| --- | --- | --- |
| #148 document acceptance | `ab/feat-0148-document-acceptance` | #236 |
| #152 scoped permissions and owner history | `ab/feat-0152-permission-acceptance` | #235 |
| #153 football follow-ups (payment closure) | `ab/feat-0153-football-followups` | #233 |
| #154 training academy reuse | `ab/feat-0154-training-academy` | #228 |
| #156 travel follow-ups (docs) | `ab/docs-0156-travel-followups` | #240 |
| #158 messaging delivery receipts | `ab/feat-0158-messaging-callbacks` | #239 |
| #159 booking acceptance | `ab/feat-0159-booking-acceptance` | #237 |
| #163 verification privacy over HTTP | `ab/feat-0163-verification-privacy` | #242 |
| #164 connection credential boundaries | `ab/feat-0164-connection-acceptance` | #241 |
| #165 insight planner wiring | `ab/feat-0165-insight-planner` | #238 |
| #167 security baseline | `ab/feat-0167-security-baseline` | #231 |
| #170 localisation and low bandwidth | `ab/feat-0170-localisation-low-bandwidth` | #234 |
| #171 isolated browser runtime | `ab/feat-0171-browser-runtime` | #230 |
| #175 model cost budgets | `ab/feat-0175-cost-budgets` | #227 |
| #176 procedure registry | `ab/feat-0176-procedure-registry` | #229 |
| #177 consented profile memory | `ab/feat-0177-profile-memory` | #232 |

Migrations 150–169 are reserved by these PRs and their repairs (see `allocations.json`).
The next free number is 170.

## Resume steps

1. Read [CURRENT-STATUS.md](CURRENT-STATUS.md) and the round-05 `allocations.json`.
2. Reconcile GitHub with `gh issue list --state open --limit 200` and
   `gh pr list --base programme/neo-core`. Do not recreate existing issues or branches.
3. For each active PR, read its latest review in the coordinator directory. Repair any
   must-fix finding, then request a fresh review. When a merge conflicts, merge
   `programme/neo-core` into the branch (never force-push), keep both sides and re-run the
   focused tests before pushing.
4. Merge each PR once its review passes and CI is green on the exact head. #228 (#154)
   unblocks #168 (evaluation harness) and #169 (templates); #157 needs #153, #154 and
   external customers. #166 (quotas) follows #227. The rest of #174 (automatic WhatsApp
   compaction) needs workspace-bound Commerce sessions and is a design-first item.
5. Close an issue only after an evidence-backed acceptance check, because merges into
   `programme/neo-core` do not auto-close issues.

## Local environment

Use Node 24 and an isolated PostgreSQL 17 database. Many agents share one container, now set to
`max_locks_per_transaction=1024`: run only focused tests locally and rely on PR CI for the
full suite. An `out of shared memory` (53200) failure under concurrency is environmental;
rerun that file alone.

```sh
export PATH=/Users/Abdul/.local/share/mise/installs/node/24.16.0/bin:$PATH
export npm_config_cache=/tmp/neo-npm-cache
cd <your issue worktree>/platform/neo-api
export NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_<issue>

# One-time database container if absent:
# docker run -d --name neo-postgres-core-test --restart unless-stopped \
#   -e POSTGRES_USER=neo -e POSTGRES_PASSWORD=neo -e POSTGRES_DB=neo_test \
#   -p 127.0.0.1:5549:5432 postgres:17-alpine
# PGPASSWORD=neo createdb -h 127.0.0.1 -p 5549 -U neo neo_test_<issue>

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
a development database or production. The full suite takes roughly an hour in CI; PR CI is
the full-suite authority. Never run live provider commands (`ai:smoke:*`,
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

See "Resume steps" above. The full order is in [EXECUTION-ORDER.md](EXECUTION-ORDER.md).

## Evidence and reporting rules

- Never mark a check passed without executing it on the final candidate.
- Classify failures as current, pre-existing, environmental, external, or obsolete
  assumptions after investigation.
- Record exact commands, exit codes, results and artifact paths.
- Independent review is required for implementation issues; confirmed findings must
  be corrected and re-verified.
- No production deployment, production database change, real money, real messages
  or permanent paid infrastructure.
