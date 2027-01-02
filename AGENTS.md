# Neo Homes workspace

One workspace, two products that share one identity and one database.

| Owner | Path | Responsibility |
| --- | --- | --- |
| `@neo/homes-mobile` | `mobile/neo-homes` | Existing Expo mobile application, assets and mobile tests. |
| Homes WhatsApp source | `whatsapp/neo-homes` | Homes conversations, replies, media presentation and notification delivery. |
| Commerce WhatsApp source | `whatsapp/neo-commerce` | Commerce conversations, buyer/seller replies and checkout Flow bindings. |
| `@neo/api` | `platform/neo-api` | One HTTP API and worker, canonical domains, identity, database, migrations, providers and shared infrastructure. |
| Repository documentation | `docs` | Durable architecture, product and operations guidance. |
| Static landing | `landing` | The Neo homepage, the not-found page and their images, served by the backend. |

WhatsApp is source in the backend TypeScript project, not separate runnable packages. Channel code uses platform domain services; canonical domain rules do not import channel rendering or state. Mobile uses authenticated HTTP. `mobile/neo-commerce` is a README-only placeholder excluded from workspaces and builds. Shared infrastructure and compositions remain under `platform/neo-api/src/shared` and `src/entry`. See `docs/SEPARATION.md`.

## Public WhatsApp staging (#953, #1012)

Standing decision, 31 December 2026. Everyone who messages Neo Test can use customer features.
Keep Neo Test open as saved requests and personal items roll out. Never require a
tester list, invitation, customer registration or staff grant for ordinary access. Keep ownership
checks, listing moderation, staff permissions, consent, abuse controls and provider limits. Public
access grants no spending or broadcast permission. Keep production and real transactions separate.

## Current local setup

Local email/password accounts from the scaffold are gone. Sign-in is the canonical WhatsApp
participant: the app asks for the WhatsApp number, the backend issues a bounded challenge, and the
session is the same participant the WhatsApp Homes conversation uses. One PostgreSQL database
(`neo_homes_mobile_dev` locally) holds both. No Clerk, Sanity, PostHog or AI key is required to run it.

Mock providers (`MOCK_WHATSAPP_PROVIDER`, `MOCK_AI_PROVIDER`, `MOCK_PAYMENT_PROVIDER`) are on for
local work. In `APP_ENV=local` the sign-in screen receives the verification code preview. The
urgency-pass checkout has a local-only sandbox provider gated by `HOMES_ACCESS_SANDBOX_SECRET`;
without it the app truthfully reports that checkout is not open and no money moves.

## Commands

```bash
# backend (port 9090; see docs/RUNBOOK.md for the exact env)
cd platform/neo-api
npm run dev
npm run typecheck
npm run docs:check
npm run docs:updated   # fails when your change updated no document

# Default test run starts Docker neo-postgres-test on 127.0.0.1:5432/neo_test
npm test

# Override when using a custom local Postgres port (e.g. 5549) or per-worktree isolated DB
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test npm test

# app (Metro 8090)
cd mobile/neo-homes
EXPO_PUBLIC_HOMES_API_URL=http://127.0.0.1:9090 EXPO_PUBLIC_LOCAL_API_URL=http://127.0.0.1:9090 \
npx expo start --port 8090 --host lan
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/expo lint
node --test --test-concurrency=1 tests/homes-*.test.mjs
```

Workspace shortcuts: `npm run dev:api`, `npm run dev:mobile`, `npm run typecheck`.

## Rules that still hold

- Follow [`docs/ENGINEERING_WORKFLOW.md`](docs/ENGINEERING_WORKFLOW.md) for Definition of Ready/Done,
  proportional paths, risk-scaled independent review, branch/commit/PR naming, multi-agent worktree
  DB/port isolation, dependency pinning, and handoff reporting.
- Server resolves identity and ownership; a client-supplied participant id never establishes it.
- Prices, fees and availability come from records; the app never invents an offer, a price or a
  benefit. Pass benefits are described by the backend and enforced by the owning Homes services
  (`homes-searches` capacity, `homes-matching` alert timing/priority).
- Consent is explicit and mutual: contact details are shared only after both sides agree. Private
  coordinates and contacts never appear in a public projection or a notification.
- Every consequential action goes through the existing review/confirmation pattern and is audited.
- Notifications and payments are idempotent; provider callbacks are signature-verified before any write.
- No secret in the app bundle. Keep values out of `EXPO_PUBLIC_*`, `.env` files are gitignored.
- Migrations are additive and numbered; the canonical identity/data model is not duplicated.
- Standing grant (2026-12-28): an agent may commit, push, open and merge its own pull request into
  `programme/neo-core` once every CI check passes. `main` deploys production and stays outside this grant.
- Never commit, push, open/ready/merge a PR, deploy, charge money, send real WhatsApp messages, or
  dispatch a real inspector without explicit human authorization covering the action. Record any
  applicable standing programme grant and preserve its limits.
  Never include assistant attribution lines or AI co-author trailers in commits, PRs, or issues.
- **Documentation is mandatory.** Every agent updates the documentation for everything it did, in the
  same change: what changed, how it works now, and how to use or check it. No change is too small, and
  removing something means removing it from the docs too. Run `npm run docs:updated` from
  `platform/neo-api` before handing over; CI fails a pull request that updates no document. Work is
  not done until this passes.
- Report with **Done / Verified / You need to / Test it yourself / Notes** (plus **Not Verified**,
  **Independent Review**, **Model Routing**, and **Git State** per `docs/ENGINEERING_WORKFLOW.md`);
  never mark a check ✅ without having run it.

## Where the evidence lives

The current acceptance matrix, native screenshots, check logs and independent reviews are under
`/Users/Abdul/Desktop/code/task-evidence/neo-homes-resume-20261026/execution/`. The pre-move
worktrees are preserved at `/Users/Abdul/.t3/worktrees/airbnb-clone/feat-neo-homes-mobile` and
`/Users/Abdul/Desktop/code/worktrees/neo-homes-mobile` as history, not as the working tree.

## One conversation across capabilities (#94, #509, #953)

Neo owns the conversation. A capability cannot assign a general identity or take over ambiguous
messages. Ask for clarification when several activities fit. Keep stored facts separate from current
focus. Reuse authorised information and support interruption and resumption for every capability.
A refused or failed operation must leave unrelated work intact and must never grant a role.

Resolve buttons and typed replies through the same owner, record, version and expiry checks.
Render only executable actions and require confirmation before consequential changes. Turn every
confirmed incident into a regression test that checks the customer outcome and final provider payload.
Compare maintained open-source alternatives before building new infrastructure. Keep public staging
open and record real journey evidence separately from merges and simulated results.
