# Neo Core Handoff

This is the exact resumable checkpoint for the Neo Core programme. GitHub is the
authoritative lifecycle record; [issue-manifest.json](issue-manifest.json) maps
programme IDs to real issue URLs, dependencies, status and evidence.

> **Product direction (2026-12-18).** Neo is one product on one public WhatsApp number. Commerce,
> Homes and Registrations are capabilities inside that experience, not separate customer products.
> Customers describe what they need in text, pictures, documents or voice notes. Neo staff install,
> certify and manage every integration. The consolidated Neo roadmap and all new GitHub issues are
> owned by the Neo everyday tasks backlog (issues from #258). Do not create a competing backlog from
> this programme; #128 tracks the Neo Core programme scope within it.

## Current checkpoint (round 05, 2026-12-18)

- **Programme master:** [#128](https://github.com/r-scheele/Neo/issues/128), the Neo Core scope within the consolidated backlog
- **Programme integration branch:** `programme/neo-core`. Target every issue PR at this
  programme integration branch.
  Do **not** push programme work to `main`: a `main` push triggers the protected
  production auto-deploy workflow. Final integration to `main` remains a reviewable PR only.
- **Programme head at this checkpoint:** `513b9fc3735dc31a9353155411d2c3f86a08a8cf`.
- **Coordinator records:** `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-core-evidence/parallel/round-05`
  holds `allocations.json`, `COMMON-BRIEF.md`, `REVIEW-BRIEF.md` and per-issue evidence,
  reviews and trial merges. The active issues use this coordinator directory in
  [issue-manifest.json](issue-manifest.json).

### Merged in round 05

The coordinator ledger lists these 33 PRs. Merge commits match GitHub and the first-parent
history of `programme/neo-core`. Issues targeting this branch do not auto-close.

| PR | Issue | Merge commit |
| --- | --- | --- |
| [#226](https://github.com/r-scheele/Neo/pull/226) | [#174](https://github.com/r-scheele/Neo/issues/174) | `f04dfb3` |
| [#224](https://github.com/r-scheele/Neo/pull/224) | [#153](https://github.com/r-scheele/Neo/issues/153) | `75ba053` |
| [#236](https://github.com/r-scheele/Neo/pull/236) | [#148](https://github.com/r-scheele/Neo/issues/148) | `0ac8cc2` |
| [#227](https://github.com/r-scheele/Neo/pull/227) | [#175](https://github.com/r-scheele/Neo/issues/175) | `d0273b7` |
| [#228](https://github.com/r-scheele/Neo/pull/228) | [#154](https://github.com/r-scheele/Neo/issues/154) | `3abe89b` |
| [#229](https://github.com/r-scheele/Neo/pull/229) | [#176](https://github.com/r-scheele/Neo/issues/176) | `5fa4604` |
| [#240](https://github.com/r-scheele/Neo/pull/240) | [#156](https://github.com/r-scheele/Neo/issues/156) | `255ac51` |
| [#231](https://github.com/r-scheele/Neo/pull/231) | [#167](https://github.com/r-scheele/Neo/issues/167) | `4e62b0c` |
| [#235](https://github.com/r-scheele/Neo/pull/235) | [#152](https://github.com/r-scheele/Neo/issues/152) | `d6c17f4` |
| [#225](https://github.com/r-scheele/Neo/pull/225) | Handoff docs | `e41b570` |
| [#243](https://github.com/r-scheele/Neo/pull/243) | [#169](https://github.com/r-scheele/Neo/issues/169) | `1d327db` |
| [#241](https://github.com/r-scheele/Neo/pull/241) | [#164](https://github.com/r-scheele/Neo/issues/164) | `b357490` |
| [#239](https://github.com/r-scheele/Neo/pull/239) | [#158](https://github.com/r-scheele/Neo/issues/158) | `c6a104e` |
| [#230](https://github.com/r-scheele/Neo/pull/230) | [#171](https://github.com/r-scheele/Neo/issues/171) | `165ba93` |
| [#238](https://github.com/r-scheele/Neo/pull/238) | [#165](https://github.com/r-scheele/Neo/issues/165) | `fae2236` |
| [#245](https://github.com/r-scheele/Neo/pull/245) | [#166](https://github.com/r-scheele/Neo/issues/166) | `26ee1da` |
| [#246](https://github.com/r-scheele/Neo/pull/246) | [#169](https://github.com/r-scheele/Neo/issues/169) | `ea64eeb` |
| [#237](https://github.com/r-scheele/Neo/pull/237) | [#159](https://github.com/r-scheele/Neo/issues/159) | `d86a7ef` |
| [#244](https://github.com/r-scheele/Neo/pull/244) | [#168](https://github.com/r-scheele/Neo/issues/168) | `7f82dbc` |
| [#232](https://github.com/r-scheele/Neo/pull/232) | [#177](https://github.com/r-scheele/Neo/issues/177) | `c5cbefe` |
| [#233](https://github.com/r-scheele/Neo/pull/233) | [#153](https://github.com/r-scheele/Neo/issues/153) | `46d7136` |
| [#242](https://github.com/r-scheele/Neo/pull/242) | [#163](https://github.com/r-scheele/Neo/issues/163) | `6bd7000` |
| [#234](https://github.com/r-scheele/Neo/pull/234) | [#170](https://github.com/r-scheele/Neo/issues/170) | `568fcb5` |
| [#247](https://github.com/r-scheele/Neo/pull/247) | [#167](https://github.com/r-scheele/Neo/issues/167) | `c41b78d` |
| [#249](https://github.com/r-scheele/Neo/pull/249) | [#152](https://github.com/r-scheele/Neo/issues/152) | `a4dbcb3` |
| [#248](https://github.com/r-scheele/Neo/pull/248) | [#166](https://github.com/r-scheele/Neo/issues/166) | `cbe6eea` |
| [#251](https://github.com/r-scheele/Neo/pull/251) | [#175](https://github.com/r-scheele/Neo/issues/175), [#166](https://github.com/r-scheele/Neo/issues/166) | `684c5af` |
| [#253](https://github.com/r-scheele/Neo/pull/253) | [#168](https://github.com/r-scheele/Neo/issues/168) | `1aeb3c5` |
| [#254](https://github.com/r-scheele/Neo/pull/254) | [#171](https://github.com/r-scheele/Neo/issues/171) | `348d76b` |
| [#250](https://github.com/r-scheele/Neo/pull/250) | [#167](https://github.com/r-scheele/Neo/issues/167) | `2f7b21d` |
| [#252](https://github.com/r-scheele/Neo/pull/252) | [#169](https://github.com/r-scheele/Neo/issues/169) | `a2bb7ec` |
| [#255](https://github.com/r-scheele/Neo/pull/255) | [#170](https://github.com/r-scheele/Neo/issues/170) | `3c18029` |
| [#256](https://github.com/r-scheele/Neo/pull/256) | [#171](https://github.com/r-scheele/Neo/issues/171) | `513b9fc` |

GitHub records #152, #158, #159, #163, #164, #165, #166, #168, #170 and #175 as closed.
Round 05 also closed #147–#151, #154–#156, #160–#162 and #176.

### Active issue PRs

No issue PR is open against `programme/neo-core` at this checkpoint. The open issues
wait on external work or on a design decision; see [CURRENT-STATUS.md](CURRENT-STATUS.md).

The in-progress issues and their last merged branches:

| Issue | Last branch | PR | Remaining |
| --- | --- | --- | --- |
| #169 | `ab/fix-0169-template-nits` | [#252](https://github.com/r-scheele/Neo/pull/252), merged | Planned templates wait on commercial validation (#157) |
| #171 | `ab/fix-0171-crash-recovery-test` | [#256](https://github.com/r-scheele/Neo/pull/256), merged | Killable, network-restricted process before a real adapter; external adapters |

The ledger records 172 as the next migration number. Recheck its allocations before reserving it.

## Resume steps

1. Read [CURRENT-STATUS.md](CURRENT-STATUS.md) and the round-05 `allocations.json`.
2. Reconcile GitHub with `gh issue list --state open --limit 200` and
   `gh pr list --base programme/neo-core`. Do not recreate existing issues or branches.
3. For each active PR, read its latest review in the coordinator directory. Repair any
   must-fix finding, then request a fresh review. When a merge conflicts, merge
   `programme/neo-core` into the branch (never force-push), keep both sides and re-run the
   focused tests before pushing.
4. Check the remaining issue scope in [CURRENT-STATUS.md](CURRENT-STATUS.md) before opening new
   work; most of it needs external access, customers or a design decision.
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
`whatsapp:smoke:meta`, `providers:canary`, etc.) during programme work.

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
- Dependabot and other PRs against `main` are out of scope.
