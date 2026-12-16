# Neo Core Handoff

This is the exact resumable checkpoint for the Neo Core programme. GitHub is the
authoritative lifecycle record; [issue-manifest.json](issue-manifest.json) maps
programme IDs to real issue URLs, dependencies, status and evidence.

## Current checkpoint

- **Programme master:** [#128](https://github.com/r-scheele/Neo/issues/128)
- **Active issue:** [#142](https://github.com/r-scheele/Neo/issues/142)
- **Branch:** `ab/feat-0142-generic-records`
- **Worktree:** `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0142-generic-records`
- **Base commit:** `756746ff23370a2b33e1e073fe68119187463e08` (`programme/neo-core` tip; includes
  issue #141 programme runtime merged via PR
  [#186](https://github.com/r-scheele/Neo/pull/186))
- **Programme integration branch:** `programme/neo-core` (remote). Target issue PRs at
  it. Do **not** push programme work to `main`: a `main` push triggers the protected
  production auto-deploy workflow. Final integration to `main` remains a reviewable
  PR only.
- **Status:** The programme includes #134 through #141. The #142 records service,
  migration 123 and tests are in this worktree. The fourth review covered the initial
  link changes. The latest changes reject misplaced link values and invalid CSV data.
  [PR #187](https://github.com/r-scheele/Neo/pull/187) started at `0f2e25d`. The follow-up
  covers archive filters, custom field names, cross-instance links and history, CSV limits,
  and exports with no CSV columns. Single and bulk archive use the same mutation and audit logic.
  Verification records live in `.worktrees/neo-core-evidence/m1-142/` and on [#142](https://github.com/r-scheele/Neo/issues/142).

## Resume steps

1. Read [CURRENT-STATUS.md](CURRENT-STATUS.md) and
   [CURRENT-STATE.md](CURRENT-STATE.md).
2. Reconcile GitHub: `gh issue list --state open --limit 200`; verify the active
   issue and the programme integration branch/PR state. Do not recreate existing
   issues; the manifest is idempotent by issue number/title.
3. Check the worktree and branch:
   `git -C /Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0142-generic-records status --short --branch`.
4. If raw evidence is missing, the copied baseline directory is
   `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-core-evidence/` (with
   `baseline/full-test.log`, `env.log`, `typecheck.log`, `docs.log`, `audit.log`,
   `diffcheck.log`, `environment.txt`). `/tmp/neo-core-evidence` was the original
   scratch source.
5. Finish the active issue, run the required checks, request fresh independent
   review, correct confirmed findings, then commit and push to the existing PR against the
   programme integration branch. Only after integration does the next dependency-ready
   issue become active.

## Local environment

Use Node 24 and an isolated PostgreSQL 17 database:

```sh
export PATH=/Users/Abdul/.local/share/mise/installs/node/24.16.0/bin:$PATH
export npm_config_cache=/tmp/neo-npm-cache
cd /Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0142-generic-records/platform/neo-api
export NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_0142_r2

# One-time database container if absent:
# docker run -d --name neo-postgres-core-test --restart unless-stopped \
#   -e POSTGRES_USER=neo -e POSTGRES_PASSWORD=neo -e POSTGRES_DB=neo_test \
#   -p 127.0.0.1:5549:5432 postgres:17-alpine
# PGPASSWORD=neo createdb -h 127.0.0.1 -p 5549 -U neo neo_test_0142_r2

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

Active: [#142](https://github.com/r-scheele/Neo/issues/142) generic records,
relationships, search, history and import/export (migration 123,
`src/neo-core/generic-records.ts`, tests, ADR-NC-020, spec/plan).

After #142: [#143](https://github.com/r-scheele/Neo/issues/143) generic workflow and
approval engine. The full order is in [EXECUTION-ORDER.md](EXECUTION-ORDER.md).

## Evidence and reporting rules

- Never mark a check passed without executing it on the final candidate.
- Classify failures as current, pre-existing, environmental, external, or obsolete
  assumptions after investigation.
- Record exact commands, exit codes, results and artifact paths.
- Independent review is required for implementation issues; confirmed findings must
  be corrected and re-verified.
- No production deployment, production database change, real money, real messages
  or permanent paid infrastructure.
