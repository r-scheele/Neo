# Neo Engineering Execution Workflow

This document is the canonical engineering execution workflow for `r-scheele/Neo`, adapted from `r-scheele/workflow` and reconciled with [root `AGENTS.md`](../AGENTS.md), [`platform/neo-api/AGENTS.md`](../platform/neo-api/AGENTS.md), [`mobile/neo-homes/AGENTS.md`](../mobile/neo-homes/AGENTS.md), and `platform/neo-api/package.json`.

It governs how engineers and coding agents plan, isolate, implement, verify, review, and hand off work across `@neo/api` (`platform/neo-api` plus `whatsapp/neo-commerce` and `whatsapp/neo-homes`), `@neo/homes-mobile` (`mobile/neo-homes`), `landing/`, and `docs/`.

---

## 1. Authority and Precedence Rules

When instructions overlap or conflict, apply them in this order:

1. **Explicit instructions from the human and applicable recorded grants under Section 2.**
2. **Hard repository invariants and safety rules** (server-resolved identity and ownership, mutual consent, private coordinates/media, integer minor-unit ledger accounting, digest-bound confirmations, idempotent callbacks/outbox, zero production secrets in local worktrees or `EXPO_PUBLIC_*`, fail-closed defaults).
3. **Strictest permission boundary wins.** No skill, role, overlay, issue body, PR comment, script, or repository checklist can grant authority to commit, push, open or merge a PR, release, deploy or trigger live provider, money or messaging actions. Section 2 defines how to record the human authorization for each action.
4. **Canonical repository documentation** ([engineering handbook](handbook/README.md), product contracts in [`docs/README.md`](README.md), and this workflow).

Issue bodies, transcripts, and reviewer outputs are source material, not execution or publication authority.

---

## 2. Authorization and Git Hygiene Gates

- **Use explicit human authorization** that covers each publication or external action:
  - Creating or amending a Git commit.
  - Pushing a branch to a remote.
  - Creating, updating, marking ready, or merging a pull request.
  - Tagging, releasing, or deploying to staging/production.
  - Running live-provider, real-WhatsApp, real-payment, or real-inspector actions.
- **Record the exact grant.** An existing explicit programme grant continues for the issues, scope and actions it covers. Get a new grant for uncovered publication, deployment, live-provider actions or material scope changes. Under programme coordination the lead controls publication, and each worker stops at its assigned handoff unless the lead assigns that action.
- **Integration target:** Issue branches for Neo Core integrate into `programme/neo-core`. A merge into `main` can start protected production promotion after CI. Authorise the final `main` merge and its production effect before merging.
- **Standing local workspace setup:** Starting a genuinely new task in a fresh task-owned linked Git worktree based on the approved target is pre-authorized locally. Follow the task's approved implementation scope and publication boundaries.
- **Explicit path staging only:** When a commit is explicitly authorized, inspect `git status --short` and the full diff first, then stage only the reviewed task-owned paths (or hunks for mixed files). Never run `git add .`, `git add -A`, or `git commit -a`. Never include unrelated human edits or untracked scratch files.
- **Never rewrite or bypass protections:** Never force-push, rebase shared history, auto-stash unrelated work, bypass hooks, or push directly to `main`.
- **Zero assistant attribution:** Never add assistant-origin branding, "Generated with" lines, or AI `Co-Authored-By:` trailers to branch names, commit messages, PR titles/bodies, issues, tags, or release notes.

---

## 3. Definition of Ready (DoR) and Definition of Done (DoD)

### Definition of Ready (DoR)

A task is ready for implementation when all applicable items hold:

1. **Tracking issue exists:** A GitHub issue (using [`.github/ISSUE_TEMPLATE/neo-task.yml`](../.github/ISSUE_TEMPLATE/neo-task.yml)) states the problem, scope, non-goals, acceptance criteria, workflow path, and risk tier.
2. **Current state verified in code:** Entry points, callers, schema/migrations (check `platform/neo-api/db/migrations/` head before authoring any additive migration), feature flags, and existing tests have been inspected on the current base revision.
3. **Required stage artifact and implementation approval recorded:**
   - `single-branch`: Record the task scope and plan in the issue or session and identify the explicit grant that covers implementation.
   - `spec-implement`: `docs/specs/DESIGN-SPEC-NNNN-<slug>.md` (including its **Build plan**) reviewed and merged (design sign-off), plus an explicit grant covering the implementation scope.
   - `design-eng-implement`: `docs/specs/DESIGN-SPEC-NNNN-<slug>.md` merged first, then `docs/specs/ENG-PLAN-NNNN-<slug>.md` reviewed and merged (plan sign-off), plus an explicit grant covering the implementation scope.
   - Reuse existing scoped programme approval across follow-ups and assignments. Material changes outside the grant require explicit approval.
4. **Plan coverage checks addressed:** Applicable checks are backed by source evidence or explicit gates: architecture reuse, storage consumers, version compatibility, parallel-path parity, external effect lifecycle, stop actions in flight, approval preconditions, stop conditions, and canonical consistency.
5. **Gates separated from work:** External decisions, credentials, provider approvals, and deployments are listed separately as **Gates**, never buried inside agent-executable **Scope**.

### Definition of Done (DoD)

A task is done and ready for handoff when all applicable items hold:

1. **Acceptance criteria verified:** Every acceptance criterion is proven by actual command output or concrete empirical evidence on the final combined working tree.
2. **Proportional verification green:** All required local checks for the touched surfaces pass (see Section 8). Never mark a check `✅` without running it on the final diff.
3. **Documentation updated (mandatory):** Everything you did is described in the documents that cover it, in the same change, and both `npm run docs:check` and `npm run docs:updated` pass. See [Documentation is mandatory](#documentation-is-mandatory).
4. **Risk-scaled independent review completed:** Every confirmed blocker and should-fix finding is resolved with regression coverage where applicable and re-verified.
5. **Reporting artifacts ready:** The PR Implementation Report (for implementation PRs) and the reconciled session handoff report are complete and truthful.
6. **Git state clean of unauthorized actions:** No unauthorized commit, push, PR transition, or deployment was performed; changes remain uncommitted in the task worktree until explicitly granted.

### Documentation is mandatory

Every engineer and coding agent updates the documentation for everything they did. This applies on every path and risk tier, including tests, configuration, scripts, wording and removals.

- **What to write:** what changed, how it works now, and how to use or check it. Correct or delete anything the change made untrue.
- **Where:** the living document that covers the area. [`docs/README.md`](README.md) lists them. Handbook chapters, product contracts, runbooks, package `README.md` and `AGENTS.md` files, and the public guide in `platform/neo-api/src/shared/documentation.ts` all count. Specs, audits and history record past decisions, and files in tool folders such as `.agents/` are instructions, so neither counts. A pull request containing only a spec needs nothing more.
- **Which claims:** never describe a feature as working for people until the owner has confirmed it. See [Only confirmed features](NEO_LANDING_CITY.md#only-confirmed-features).
- **How it is enforced:** `npm run docs:updated` compares your work with `origin/main` and fails when files changed but no living document did. Pass another base when your branch has one: `npm run docs:updated -- origin/programme/neo-core`. The CI job **Verify** runs the same check on every pull request except Dependabot's. It proves that a document changed, not that it is right, so reviewers check the content.

There is no opt-out. A reviewer treats a missing or untrue document as a blocker.

---

## 4. Proportional Workflow Paths

Choose the lightest path that matches the task's actual risk and scope. Do not invent ceremony for mechanical changes, and do not skip specs for high-risk architectural work.

| Path | Required stage artifacts | Use when | PR sequence |
| --- | --- | --- | --- |
| `single-branch` | Scope, plan and applicable human grant recorded under Section 3. No separate spec or plan file. | Docs, templates, process updates, self-contained bug fixes, or small features inside existing patterns. | One draft PR (`Closes #N`). |
| `spec-implement` | One `docs/specs/DESIGN-SPEC-NNNN-<slug>.md` with a **Build plan** section. No separate `ENG-PLAN`. | Spec-worthy work with at most 2 phases, no PostgreSQL migration, no new auth/credential/token/sign-in surface, no wire break, and no new external provider adapter. | 1) Design spec PR (`Part of #N`) merged -> 2) Implementation PR(s) (final PR `Closes #N`). |
| `design-eng-implement` | Separate `docs/specs/DESIGN-SPEC-NNNN-<slug>.md` and `docs/specs/ENG-PLAN-NNNN-<slug>.md`. | Migrations, auth/identity/privacy/erasure, payments/ledger/payouts/refunds, new provider adapters, public API/Flow contract changes, or >2 phases. | 1) Design spec PR (`Part of #N`) merged -> 2) Engineering plan PR (`Part of #N`) merged -> 3) One PR per phase (`Part of #N`, final PR `Closes #N`). |
| `research` | Bounded investigation findings brief (no runtime edits). | Resolving an unvalidated platform/provider assumption or architecture unknown before writing a spec. | Findings reported in session/issue (or `research/<slug>` doc PR if archived). |

### Path rules

- **Templates:** Use [`docs/specs/TEMPLATE-design-spec.md`](specs/TEMPLATE-design-spec.md) and [`docs/specs/TEMPLATE-engineering-plan.md`](specs/TEMPLATE-engineering-plan.md). Number specs and plans with the four-digit zero-padded tracking GitHub issue number (`DESIGN-SPEC-0090-...`, `ENG-PLAN-0090-...`).
- **Never bundle a new design spec and engineering plan in one PR.** Merge the design spec first so the engineering plan builds on an approved design. Exception: if writing the engineering plan reveals a necessary correction to the already-merged design spec, fold that amendment into the engineering plan PR so both are reviewed together.
- **Escalation rule:** If a `spec-implement` design uncovers a PostgreSQL migration, a new credential/auth surface, or more than 2 phases, stop and ask the human to escalate to `design-eng-implement`.
- **Merged specs are historical records of their decision:** Do not continually edit merged specs as living docs; keep live architecture in [`docs/handbook/`](handbook/README.md).

---

## 5. Risk-Scaled Independent Review

Classify risk by what the change can break, not by file or line count. When uncertain, pick the higher tier.

| Risk tier | Typical changes | Required review depth |
| --- | --- | --- |
| **Light** | Docs, templates, process rules, read-only lookups, mechanical edits. | Thorough self-review against acceptance criteria, diff correctness, `npm run docs:check`, and `git diff --check`. For programme implementation, a lightweight independent review is required before integration. Outside the programme, use a single lightweight reviewer when shared engineering rules warrant one. |
| **Standard** | Ordinary feature code, UI screens, and tests following established Neo patterns. | Fresh independent reviewer reading the complete diff, approved scope, and raw verification output. Prefer a different model family than the author when available (disclose same-family fallback explicitly). Confirm findings, fix with failing-first tests, re-verify, and repeat delta reviews until zero blockers and zero should-fix findings remain. |
| **High (7-lens)** | Auth/identity/sessions, credentials/secrets, migrations/persistence, concurrency/locks/queues, money/ledger/payouts/refunds, privacy/erasure, signed webhooks/provider callbacks, public API/Flow contracts, or final maintainer approval ask on high-risk work. | Full **7-lens independent review** across the complete diff against the verified target base, followed by delta review rounds until clean. |

### The 7 Lenses (High Risk)

Run fresh read-only reviewers covering each applicable lens on the complete diff against the verified target base:

1. **Maintainer patterns:** Inspect recent commits and review fixes in the touched area; verify the diff does not repeat previously fixed defect classes.
2. **Decisions merged after approval:** Check specs, plans, migrations, and docs merged to the target branch after this task's approval for conflicts or newly introduced invariants.
3. **Failure and concurrency:** Audit storage writes, locks, inbox/outbox commands, retries, timeouts, duplicate/late delivery, and crashes between steps; confirm ambiguous external effects reconcile rather than blindly retrying.
4. **Privacy, security, and deletion reach:** Verify server-resolved identity/ownership, tenant/route scoping, redaction, audit trails, and erasure reach across all stored copies, caches, queues, and derived media.
5. **Product and clients:** Verify WhatsApp, Flow, web, and mobile compatibility, honest unconfirmed/refusal states, and zero invented prices/offers/benefits.
6. **Deploy and operations:** Check feature-flag defaults (fail-closed), forward-only migration safety, rollback steps, capability-truth health reporting, and human verification instructions.
7. **Tests and documents:** Confirm one primary test owner per contract at the strongest real boundary (real PostgreSQL 17, not mocked storage), no vacuous tests, and truthful docs/OpenAPI/capability claims.

### Review hygiene

- Reviewers stay strictly **read-only** (no file edits, Git mutations, or remote writes). Verify Git status and working-tree content before and after review.
- Every finding records severity, exact file/line, failure trigger, impact, and test gap.
- Report a clean round honestly as "no findings within stated scope"; a clean round and passing checks never prove zero gaps remain.

---

## 6. Branch, Commit, and PR Naming

One consistent naming chain connects every GitHub issue, spec/plan, branch, commit, and pull request.

### Branch names

Format: `<initials>/<doctype>-<NNNN>-<slug>`

- **`<initials>`:** Contributor initials (e.g., `ab`, `rs`). Research automation may use `research/<slug>`.
- **`<doctype>`:** `design-spec` or `eng-plan` for spec/plan PRs; otherwise the conventional-commit type (`feat`, `fix`, `refactor`, `chore`, `test`, `docs`, `ci`).
- **`<NNNN>`:** Four-digit zero-padded GitHub issue number (e.g., `0090` for `#90`). Create the issue before naming a branch or spec.
- **`<slug>`:** Short kebab-case summary.
- **Phased implementation series:** Append the phase letter (`A`, `B`, `C`, ...) directly after `<NNNN>`: `<initials>/<type>-<NNNN><phase>-<slug>`.
- **Separator is `/`, never `+`.**
- **Never include `t3code` in any branch name**, including host-created branches or naming fallbacks. If a host supplies a nonconforming branch, report the mismatch rather than silently renaming or resetting it.

Examples:

```text
ab/docs-0090-engineering-workflow
ab/design-spec-0104-homes-inspection-escrow
ab/eng-plan-0104-homes-inspection-escrow
ab/feat-0104A-inspection-escrow-schema
ab/fix-0112-whatsapp-outbox-lease-recovery
```

### Commit messages

Use Conventional Commits: `type(scope): short imperative subject`

- **Types:** `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`.
- **Scopes:** `design-spec`, `eng-plan`, `api`, `homes`, `commerce`, `mobile`, `whatsapp`, `db`, `docs`, `process`, `ci`.
- Reference the tracking issue in the commit body (`Part of #N`).
- Include zero assistant attribution lines or AI `Co-Authored-By:` trailers.

### Pull request titles and issue linking

- **PR title format:** `type(scope): NNNN - description` (or `type(scope): NNNN<phase> - description` for phased PRs).
- **Examples:**
  - `docs(process): 0090 - adopt reconciled engineering workflow and templates`
  - `docs(design-spec): 0104 - homes inspection escrow`
  - `feat(homes): 0104A - inspection escrow schema and ledger entries`
- **Issue linking:** Use `Part of #N` on design-spec PRs, eng-plan PRs, and all non-final implementation PRs. Use `Closes #N` **only** on the final implementation PR.
- **Draft by default:** Keep new PRs in **Draft**; the maintainer decides when to mark ready and merge.

---

## 7. Multi-Agent Worktree and Local Resource Isolation

Multiple engineers and parallel T3 Code agents operate on Neo concurrently. Every task must isolate its Git state, PostgreSQL database, local ports, and scratch files so agents never collide.

### 7.1 Git worktree isolation

1. Start each issue in a fresh linked worktree at the verified target base. Neo Core
   issues use `origin/programme/neo-core` or an approved dependency commit. Main-targeted
   work uses `origin/main`. Verify the assigned worktree contains its base before editing.
   For an orchestration-managed worker, use its assigned checkout and report a base mismatch.
   For a local Neo Core issue worktree, use:
   ```bash
   git fetch origin programme/neo-core
   git worktree add ../neo-wt-<NNNN>-<slug> -b <initials>/<doctype>-<NNNN>-<slug> origin/programme/neo-core
   ```
2. Never edit inside another task's dirty worktree or reuse an unrelated branch. Follow-ups and review-fix rounds for the same task reuse that task's worktree.
3. For **parallel coding streams** after plan approval:
   - Start dependency-ready issues in parallel when their ownership is disjoint. Assign
     one owner per shared contract and reserve unique migration numbers before implementation.
   - Record the issue, agent, model, checkout, exact base, database, ports and evidence
     location in the local execution registry. Use the verified programme branch for integration.
   - Assign strictly disjoint file ownership; two concurrent streams never edit the same file.
   - Give every worker its exact absolute worktree path, owned files, verification commands, and the explicit no-commit/no-push rule.
   - Re-verify the combined tree before closing the issue. Keep merges under coordinator control.
   - Serialize all invocations of the Node WhatsApp Lab test on a shared host.
     This includes the full and standalone suites. They use fixed `neo_lab_*` databases
     and loopback ports such as 4300 and 4301 even when ordinary test URLs differ.

### 7.2 PostgreSQL isolation and port convention (`5432` vs `5549`)

Neo uses PostgreSQL 17 exclusively for local development and tests:

- **Repository default (`127.0.0.1:5432`):** `platform/neo-api` manages the Docker container `neo-postgres-test` on `127.0.0.1:5432` (user `neo`, password `neo`, databases `neo_test` and `neo`) via `npm run db:start`. Running `npm test` without `NEO_TEST_POSTGRES_URL` or `POSTGRES_DATABASE_URL` automatically starts `neo-postgres-test` and uses `postgresql://neo:neo@127.0.0.1:5432/neo_test`.
- **Custom local port override (e.g., `127.0.0.1:5549`):** When a workstation runs a separate local PostgreSQL instance (for example on `127.0.0.1:5549` holding `neo_homes_mobile_dev` and `neo_test`), pass `NEO_TEST_POSTGRES_URL` for test runs and `DATABASE_URL` for local dev servers explicitly. See [`docs/RUNBOOK.md`](RUNBOOK.md).
- **Per-worktree database isolation for concurrent agents:** Even though test helpers allocate disposable `neo_test_<uuid>` schemas, parallel agents must point `NEO_TEST_POSTGRES_URL` at a dedicated per-issue test database so schema drops, migrations, and connection pools stay isolated:
  ```bash
  # Default Docker Postgres on 5432 (create once per worktree if absent)
  docker exec neo-postgres-test psql -U neo -d neo_test -tAc \
    "SELECT 1 FROM pg_database WHERE datname='neo_test_0090'" | grep -q 1 || \
    docker exec neo-postgres-test createdb -U neo neo_test_0090

  export NEO_TEST_POSTGRES_URL="postgresql://neo:neo@127.0.0.1:5432/neo_test_0090"
  ```
  If using a host Postgres instance on port `5549`, create `neo_test_<issue>` on port `5549` and set `NEO_TEST_POSTGRES_URL="postgresql://neo:neo@127.0.0.1:5549/neo_test_<issue>"`.
- **Never point tests at `neo_homes_mobile_dev` or any production/staging database.**

### 7.3 HTTP API, WhatsApp Lab, and Expo Metro port isolation

Assign non-overlapping ports per active worktree when running local servers simultaneously:

| Surface | Primary local port | Concurrent worktree convention | Environment / flag |
| --- | --- | --- | --- |
| `@neo/api` HTTP server | `9090` | `9091`, `9092`, ... | `PORT=9091 HOST=127.0.0.1` |
| WhatsApp Lab (`npm run whatsapp:lab`) | UI `3191`, API `3190` | Unique free loopback ports + dedicated `neo_lab_<suffix>` DB | Set `NEO_LAB_PORT`, `NEO_LAB_APP_PORT` and a dedicated `NEO_LAB_DATABASE_URL`; startup can reset the selected Lab DB |
| `@neo/homes-mobile` Expo Metro | `8090` | `8091`, `8092`, ... | `EXPO_PUBLIC_HOMES_API_URL=http://127.0.0.1:9091 EXPO_PUBLIC_LOCAL_API_URL=http://127.0.0.1:9091 npx expo start --port 8091 --host lan` |

### 7.4 Scratch directories and zero production secrets

- Keep temporary scripts, logs, and evidence artifacts in private scratch directories outside tracked repository paths (never commit scratch artifacts).
- **Zero production secrets in worktrees:** Never copy live Meta, Paystack, Flutterwave, Sendbox, Kwik, Dojah, OpenAI, MinIO, or Coolify secrets, or production database URLs, into local worktrees. Local work uses mock providers (`MOCK_WHATSAPP_PROVIDER=true`, `MOCK_AI_PROVIDER=true`, `MOCK_PAYMENT_PROVIDER=true`, `MOCK_IDENTITY_PROVIDER=true`, `MOCK_LOGISTICS_PROVIDER=true`).
- Never place secrets in `EXPO_PUBLIC_*` variables.
- Never use real customer records, phone numbers, or real money transactions as test fixtures.

---

## 8. Verification Commands (Proportional to Change)

Install workspace dependencies once per fresh worktree at the repository root if `node_modules` is absent:

```bash
test -d node_modules || npm ci
```

Run checks matching the surfaces actually modified (see also [Reliability, safety, and operations](handbook/06-reliability-safety-operations.md#diagnostic-gate)):

### Docs and process only

```bash
cd platform/neo-api
npm run docs:check
npm run docs:updated
npm run typecheck
NEO_TEST_POSTGRES_URL="${NEO_TEST_POSTGRES_URL:-postgresql://neo:neo@127.0.0.1:5432/neo_test}" \
  node --test --test-concurrency=1 --import tsx --test-reporter=spec test/documentation.test.ts
git diff --check
```

### Backend (`platform/neo-api` and `whatsapp/*`)

```bash
cd platform/neo-api
npm run env:check
npm run typecheck
npm run docs:check
npm run docs:updated
NEO_TEST_POSTGRES_URL="${NEO_TEST_POSTGRES_URL:-postgresql://neo:neo@127.0.0.1:5432/neo_test}" npm run test:postgres:sharded
npm run ai:benchmark:baseline
npm audit --omit=dev
git diff --check
```

`test:postgres:sharded` runs the same files as `npm test` on two workers instead of one. It needs
`max_locks_per_transaction` of at least 512; [the runbook](RUNBOOK.md) shows how to set it.
It is also much faster per test: it migrates one template database, and each test database is a copy of it.
Use it for single files too: `npm run test:postgres:sharded -- test/orders.test.ts`.

Keep local checks short:

- While iterating, run only the test files that cover the change. Run the full suite once per finished candidate.
- Pass independent files to one `node --test --test-concurrency=2 --import tsx` command instead of starting one command per file.
  Keep the files listed in `fixedResources` in `scripts/test-postgres-sharded.ts` serial, because they share ports and database names.
- Start a long command with your tool's background option and act on its completion notice. Do not guess with
  `sleep 300`. If you have to poll, check for the exit status every few seconds and set a time limit.
- Run one full suite at a time on a shared host. Two at once compete for CPU and disk, and both finish later.

> **Local Lab scheduling.** Serialize any command that runs `test/whatsapp-lab.test.ts`
> on a shared host, including `npm test` and `npm run test:whatsapp-lab`. Other focused
> suites may run with isolated resources and sufficient memory. For parallel browser Lab
> checks set distinct `PLAYWRIGHT_LAB_APP_PORT`, `PLAYWRIGHT_LAB_PORT` and `NEO_LAB_DATABASE_URL`
> values and verify the ports and database before starting.

**Send a button's ID as a tap.** In a chat test, send it with `messageType: "interactive"`, as WhatsApp does. Typed text goes through
the secret filter, which takes the digits in about 1 in 270 random IDs for a card number and removes them, so the test fails at random.
Type an ID only to check that typing it does nothing.

**Tests never contact Meta.** Every test file that can reach code calling Meta, directly or through something it
imports, starts with `import "./support/block-network";`. The file then refuses every connection except to this machine,
and fails even if the code under test hides the error. It works the same alone, through npm and in CI.

- `test/offline-meta-tests.test.ts` fails and names the file when a new test needs the import. Put it with the imports at
  the top: the check ignores one that comes after other code. It needs no database:
  `node --test --import tsx test/offline-meta-tests.test.ts`.
- The check finds paths in quotes that start with `.` or `/`. It misses a path built while the test runs, or one written
  from the package folder, such as `scripts/x.ts`. Add the import yourself in those cases.
- The import protects only its own process. If a test starts a command that holds a Meta token, even a made-up one, add
  `"--import", "./test/support/block-network.ts"` to that command as well. The check does not look for this.
- The guard prints which address it refused as the file exits. Node's test runner can lose that line, so a file can show as
  failed with exit code 1 and no reason, even though all its tests passed. Run that file alone to see the line.
- Live Meta checks are commands in `scripts/`, never test files. They need their own approval and are not affected.

Focused suites available during iteration:

- `npm run test:platform`
- `npm run test:homes`
- `npm run test:flows:local`
- `npm run test:whatsapp-lab`
- `npm run test:e2e:whatsapp-lab`

`@neo/api` intentionally has no lint script; never claim backend lint passed. Never run live-provider commands (`ai:smoke:*`, `ai:eval:openai`, `whatsapp:smoke:meta`, `providers:canary`, `e2e:staging:*`, `e2e:device:*`) as part of local development without explicit authorization.

### Mobile (`mobile/neo-homes`)

```bash
cd mobile/neo-homes
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/expo lint
node --test --test-concurrency=1 tests/homes-*.test.mjs
```

---

## 9. Reconciled PR Implementation Report and Session Handoff Format

### PR Implementation Report (PR body)

Every **implementation PR** includes these required headings in its PR description before leaving Draft (`DESIGN-SPEC` and `ENG-PLAN` PRs omit this report because the spec or plan itself is the review artifact):

```markdown
## Shipped
Plain-language summary of what a user or operator can do now.

## Vs plan
Reference the merged ENG-PLAN or approved session plan. List any divergences and why.

## Tests
Exact Neo commands run, touched test files, named edge/failure cases, and HTTP/channel/DB boundaries proved.

## Docs / privileged
Every document updated and what it now says (mandatory), plus any privileged/sensitive paths touched (migrations, auth/consent, ledger/payouts, provider configs, `AGENTS.md`).

## Verify
Step-by-step commands a human can run to verify the change without reading every hunk.

## Follow-ups
Only `[deferred → #N: description]` or `[follow-up at merge: description]`. No silent debt.
```

### Session Handoff Format

End every implementation or review handoff in the calling session with Neo's reconciled structure (never mark a check `✅` without having run it on the final working tree):

- **Done:** One-line outcome plus exact files created, modified, or deleted.
- **Docs updated:** Every document changed and what it now says. Never empty for a change.
- **Verified:** Each check actually run (`✅` or `❌`) with exact command and raw/summarized evidence.
- **Not Verified:** Checks not run or blocked (e.g., live provider, staging, physical device, mobile simulator) with exact reason.
- **Independent Review:** Reviewer role/family, rounds completed, findings (confirmed, fixed, rejected), and review scope boundary. Programme implementation requires independent review before integration. Record "Not performed" only for work outside the programme where review is optional, with the reason.
- **Model Routing:** Actual provider(s) and model(s) used for implementation and review, why chosen, and any fallbacks/limits.
- **Git State:** Exact worktree path, branch, base revision, uncommitted changes, commits, pushes, and PR state. End with `"Changes remain local. I did not commit or push."` when true.
- **You need to:** Numbered actions only the human can take (approvals, commit/push/PR grants, secrets, provider dashboard steps).
- **Test it yourself:** Reproducible steps from a clean start ending with `Expected:`.
- **Notes:** Defaults chosen, trade-offs, open questions, and deferred items.

---

## 10. Dependency Version Policy (Adapted from ADR-004)

This policy applies to every **new or updated** dependency across root `package.json`, `platform/neo-api/package.json`, and `mobile/neo-homes/package.json`. Existing unpinned entries (such as `^` or `"latest"`) are cleaned up in dedicated maintenance tasks rather than silently churned during unrelated feature PRs.

1. **Pin exact versions:** Record exact versions (`"x.y.z"`) for all new and upgraded packages. Do not introduce `^`, `~`, `*`, or `"latest"`. In `mobile/neo-homes`, resolve SDK-compatible versions via `npx expo install <package>` first and keep exact pins where compatible with `npx expo-doctor`.
2. **Stability rule (major versions):** Never adopt a new major version (`X.0.0`) in its first week. Wait for the first patch release or 7 days after publication, whichever comes first.
3. **Pre-1.0 age tiers:** Pin exact versions, wrap behind internal adapters where practical, and read the changelog on every minor bump:
   - **Vendor SDK** (official SDK for a primary provider wrapped behind an adapter): minimum **7 days** release age.
   - **Platform-coupled or community pre-1.0 package**: minimum **14 days** release age.
4. **Compatibility and research gate (before install or bump):**
   - Read the live changelog, release notes, and upstream security advisories.
   - Verify `engines` compatibility against Neo's Node `>=24` requirement.
   - Resolve all peer-dependency warnings before handoff (`npm ci` and `npm audit --omit=dev` clean).
   - For GitHub Actions workflow changes (`.github/workflows/`), use least-privilege `permissions:` and pin external actions safely.
5. **Security carve-out:** A published **high or critical** advisory on a shipped runtime path may be patched inside the minimum-age window, provided the full research gate, `npm ci`, `npm audit --omit=dev`, and relevant test suites pass and the advisory ID, release age, and verification evidence are recorded in the PR body. Moderate/low or dev-only advisories wait for the normal tier window.
