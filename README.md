# Neo Homes

One workspace for the Neo Homes products:

| Workspace | Path | What it is |
| --- | --- | --- |
| `@neo/homes-mobile` | `apps/homes-mobile` | The Neo iOS/Android app (Expo Router, React Native). Apartment discovery, search, listings, introductions, privacy, urgency passes, inspections and staff tools. |
| `@neo/api` | `services/neo-api` | The Neo backend: the HTTP API the app talks to, the WhatsApp Homes conversation, the Commerce conversation and checkout, and the durable worker. |
| &mdash; | `services/neo-api/src/homes` | Homes business code: the Homes WhatsApp conversation and replies, the Homes domain (listings, searches, matching, access, costs, media, privacy, inspections), and the mobile Homes API (`mobile-*`). |
| &mdash; | `services/neo-api/src/commerce` | Commerce business code: catalog, orders, checkout flows, buyers, sellers, payouts, support and the Commerce conversation. |
| &mdash; | `services/neo-api/src/shared` | Shared infrastructure both products use: database and migrations, durable in/outbox queue, audit, observability, providers, uploads, HTTP transport (`web.ts`), environment, the generic conversation runtime and `platform/*`. |
| &mdash; | `services/neo-api/src/entry` | Composition roots only: `dev-server.ts` (server + wiring), `openapi.ts`, `web.ts` routes. |

There is no `packages/*` workspace yet: no runtime module is imported by both the app and the API. See `docs/SEPARATION.md` for why and where a shared contract would go.

Migrations, tests, scripts and assets live next to the service that owns them (`services/neo-api/db`,
`services/neo-api/test`, `services/neo-api/scripts`, `services/neo-api/assets`). The mobile app owns
its own `assets/` and `tests/`.

The mobile app and the backend share one canonical Homes identity and one PostgreSQL database.
There is no second account system, no second database and no copied Homes domain: the app's session
is the WhatsApp participant, and the API resolves ownership from that session on the server.

## Prerequisites

- Node 24 (`node --version`).
- PostgreSQL 17 for the backend. The local container used during development listens on
  `127.0.0.1:5549` with user `neo`, password `neo`, database `neo_homes_mobile_dev` (canonical
  local records) and `neo_test` (disposable test schemas).
- Xcode 27 with the iPhone 18 Pro simulator for native checks.

## Start the backend

```bash
cd services/neo-api
APP_ENV=local PROCESS_ROLE=web PORT=9090 HOST=127.0.0.1 \
DATABASE_URL=postgresql://neo:neo@127.0.0.1:5549/neo_homes_mobile_dev \
MOCK_WHATSAPP_PROVIDER=true MOCK_AI_PROVIDER=true MOCK_PAYMENT_PROVIDER=true \
MOCK_IDENTITY_PROVIDER=true MOCK_LOGISTICS_PROVIDER=true \
HOMES_ENABLED=true HOMES_SUPPLY_ENABLED=true HOMES_DEMAND_ENABLED=true HOMES_MATCHING_ENABLED=true \
HOMES_URGENCY_ACCESS_ENABLED=true HOMES_CLOSED_BETA_ENABLED=true HOMES_OPEN_BETA_ENABLED=true \
HOMES_ACCESS_SANDBOX_SECRET=local-sandbox-secret \
WHATSAPP_NUMBER_ROUTES='[...]' \
npm run dev
```

`WHATSAPP_NUMBER_ROUTES` is the JSON route directory; the exact local value used for verification is in
`docs/RUNBOOK.md`. Migrations run automatically on start.

## Start the app

```bash
cd apps/homes-mobile
EXPO_PUBLIC_HOMES_API_URL=http://127.0.0.1:9090 \
EXPO_PUBLIC_LOCAL_API_URL=http://127.0.0.1:9090 \
npx expo start --port 8090 --host lan
```

Then open `exp://127.0.0.1:8090` in Expo Go on the simulator, or press `i` in the Expo terminal.
Sign in with a canonical WhatsApp number that exists in the database (for the local seed data:
`0800 000 0071`). In `APP_ENV=local` the mock WhatsApp provider returns the verification code to the
sign-in screen, so the code is filled in automatically.

## Checks

```bash
# backend
cd services/neo-api
npm run typecheck
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test npm test

# mobile
cd apps/homes-mobile
npx tsc --noEmit
npx expo lint
node --test --test-concurrency=1 tests/homes-*.test.mjs
```

The backend test runner creates a fresh PostgreSQL schema per database handle and drops nothing in
the canonical `neo_homes_mobile_dev` database.

## What is deliberately not in this workspace

- No Clerk, Sanity or PostHog dependency: the app uses the canonical WhatsApp-backed Homes identity.
- No generated `ios/` or `android/` directories: native config lives in `apps/homes-mobile/app.json`.
- No stored credentials: `.env` files are gitignored; the mobile app only ever talks to the backend.
