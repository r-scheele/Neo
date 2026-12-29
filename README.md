# Neo

One mobile app, two WhatsApp channels and one backend share the canonical identity and PostgreSQL records.

| Directory | Belongs here | Kept elsewhere | Application and main check |
| --- | --- | --- | --- |
| `mobile/` | Neo Homes routes, components, features, assets and tests | Backend runtime and domain services | `@neo/homes-mobile`: `cd mobile/neo-homes && npx tsc --noEmit` |
| `whatsapp/` | Homes and Commerce conversation adapters, replies, Flow bindings and channel tests | Canonical domain rules, storage, identity and the worker | Source compiled and run by `@neo/api`: `npm run test:api` |
| `platform/` | One HTTP API/worker, domain services, providers, database and migrations | Mobile UI and channel-specific conversation rendering | `@neo/api`: `npm run typecheck` |
| `docs/` | Architecture, product decisions, operations and release instructions | Application implementations | No documentation framework: `npm --workspace @neo/api run docs:check` |
| `landing/` | The Neo homepage, the not-found page and their images | An independent server or new application | Served by `@neo/api`; checked by its HTTP and browser tests |

```text
mobile/neo-homes/       existing Expo application
mobile/neo-commerce/    README only, no implemented application or workspace
whatsapp/neo-homes/     Homes channel source and tests
whatsapp/neo-commerce/  Commerce channel source and tests
platform/neo-api/      backend composition, canonical domains and shared runtime
docs/                  durable repository documentation
landing/               Neo homepage and not-found page
```

The WhatsApp directories belong to the backend's TypeScript project. They start no separate servers or workers. Their source uses canonical platform domain services; mobile communicates through authenticated HTTP. See [separation decisions](docs/SEPARATION.md).

## Run locally

Use Node 24 and PostgreSQL 17. Run `npm ci` at the repository root. The exact local backend environment, mock providers and WhatsApp route directory are in [the runbook](docs/RUNBOOK.md).

```bash
npm run dev:api

cd mobile/neo-homes
EXPO_PUBLIC_HOMES_API_URL=http://127.0.0.1:9090 \
EXPO_PUBLIC_LOCAL_API_URL=http://127.0.0.1:9090 \
npx expo start --port 8090 --host lan
```

The app keeps its existing identity and WhatsApp-number sign-in. Local mock verification can show the code preview; it does not certify real WhatsApp delivery. Private coordinates and contacts remain protected by the backend.

## Verify

```bash
npm run typecheck
npm --workspace @neo/api run docs:check
npm --workspace @neo/api run docs:updated   # every change must update the docs
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test npm run test:api

cd mobile/neo-homes
npx tsc --noEmit
npx expo lint
node --test --test-concurrency=1 tests/homes-*.test.mjs
```

Backend tests use disposable schemas in a test database. Do not use the canonical development or production database for tests. The full CI suite remains serial with its existing 60-minute backend timeout.

## Build the backend image

Run from the repository root:

```bash
docker build -f platform/neo-api/Dockerfile -t neo-api .
```

The build compiles the server and its database worker once, with `platform/neo-api/scripts/build-server.mjs`, and the container runs that output with plain Node. A compile error fails the image build; types are checked in CI, not here. `npm run dev` and `npm start` still run the TypeScript source.

The root context includes the channel source, landing pages and documentation. The image keeps one backend runtime and the existing `/app/data` and `/app/artifacts` mount locations. Follow [deployment instructions](docs/DEPLOY_COOLIFY.md) and the protected release workflow before deployment. Moving paths does not establish provider, MinIO or release certification.
