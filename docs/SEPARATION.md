# Separation record

Candidate r2 moved the two previous checkouts into one workspace without changing behaviour:

| Before | After |
| --- | --- |
| `/Users/Abdul/.t3/worktrees/airbnb-clone/feat-neo-homes-mobile` (Expo app, package `airbnb-record`) | `apps/homes-mobile` (package `@neo/homes-mobile`) |
| `/Users/Abdul/Desktop/code/worktrees/neo-homes-mobile` (backend, package `neo-app`) | `services/neo-api` (package `@neo/api`) |
| Backend `src/<249 modules>` in one directory | `src/homes` (98 files), `src/commerce` (48), `src/shared` (100), `src/entry` (3) |

## How the backend split was decided

Every backend module was classified from its import graph, not its filename:

- `src/homes/**` (formerly `src/verticals/homes/**`) is the Homes business service used by the
  Homes WhatsApp conversation, the mobile Homes API and the Homes domain. Its `mobile-*` modules
  are the mobile API surface.
- `src/commerce/**` holds commerce-only modules (commerce conversation, buyers, sellers, catalog,
  orders, payouts, disputes, support and admin).
- `src/shared/**` holds infrastructure imported by both: database and migrations, the durable
  in/outbox queue, audit, observability, providers, uploads, HTTP transport, environment, the
  generic conversation runtime and `platform/*`.
- `src/entry/**` holds only composition roots: `dev-server.ts`, `web.ts`, `openapi.ts`.

The classification script resolved each relative import to an absolute module, then rewrote every
import specifier for the new location. The boundary is enforced by ownership and review, not by a
lint rule: `src/shared` still imports a handful of Homes modules, and `src/homes` imports the shared user/admin lookup (`getUser`, `isAdminUser`) and queue primitives, because those dependencies already existed before the move and
splitting them would have duplicated code rather than separated it. Runtime file URLs (`new URL("../assets/...")`) were rebased
one level deeper. `npm run typecheck` and the Homes/Commerce test suites were rerun after the move.

## What stayed the same

- One canonical participant identity, one session mechanism and one PostgreSQL database.
- Migration history is preserved and a new migration continues the sequence (100).
- Commerce and WhatsApp routes still mount through the same HTTP entrypoint; separation is by
  ownership and dependency direction, not by duplicating a server.
- No wrapper folder contains the old tree: the files themselves moved.

## Why there is no separate shared npm package

No runtime code is imported by both the app and the backend today. The app talks to the backend
over HTTP and keeps its own typed client; the backend keeps its own service types. Creating a
`packages/*` workspace would have meant either duplicating code into a wrapper or forcing the Expo
bundle to resolve a server package, so the shared *boundary* is `services/neo-api/src/shared`
(infrastructure used by Homes and Commerce) and the shared *contract* is the HTTP API. If a
genuinely shared contract module appears later, it belongs in `packages/` and both workspaces can
depend on it without changing this split.
