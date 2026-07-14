# Deploy Neo with Coolify

Neo can run as one container on a VPS while managed services provide durable infrastructure.

## Current deployable topology

- Neo app: this repository's `Dockerfile`
- Public HTTPS and certificates: Coolify proxy for `shopwithneo.com`, `app.shopwithneo.com`, `api.shopwithneo.com`, and `docs.shopwithneo.com`
- WhatsApp: Meta Cloud API
- Conversation planning: OpenAI Responses API
- Payments: Paystack hosted checkout and signed webhooks
- Private uploads: MinIO-compatible object storage
- Runtime database: managed Postgres

Production validation requires a Postgres `DATABASE_URL`. Keep one `PROCESS_ROLE=all` instance until the remaining Phase 2 async service/test caller port is complete; separate `web` and `worker` roles are implemented but not yet released for scaling.

Meta, OpenAI, Paystack, Flutterwave, MinIO, Paystack bank resolution, Kwik, and Sendbox have real runtime adapters. Payout transfer execution and regulated identity verification remain deferred. Use `LOGISTICS_PROVIDER=manual` when live courier credentials are unavailable; it rejects automated dispatch instead of falling back to a test courier.

## Coolify application settings

1. Deploy from the repository Dockerfile.
2. Expose container port `3000`.
3. Set the health check path to `/ready`.
4. Configure managed Postgres. Mount `/app/data` only when local private-upload fallback is deliberately used; production uploads should use MinIO.
5. Route all four Neo hostnames to the same container. They are product boundaries, not separate services.
6. Add provider credentials through Coolify secrets. Never bake `.env` into the image.

Required production values:

```dotenv
APP_ENV=production
PUBLIC_SITE_URL=https://shopwithneo.com
APP_URL=https://app.shopwithneo.com
API_URL=https://api.shopwithneo.com
DOCS_URL=https://docs.shopwithneo.com
DATABASE_URL=postgresql://neo:change-me@postgres.internal:5432/neo
AUTH_SESSION_SECRET=
PROCESS_ROLE=all
WHATSAPP_DELIVERY_MODE=outbox
PAYMENT_DELIVERY_MODE=outbox
LOGISTICS_DELIVERY_MODE=outbox
AUTOMATED_COMMERCE_WRITES_ENABLED=false

MOCK_WHATSAPP_PROVIDER=false
MOCK_PAYMENT_PROVIDER=false
MOCK_LOGISTICS_PROVIDER=false
MOCK_AI_PROVIDER=false
MOCK_IDENTITY_PROVIDER=false
MOCK_UPLOAD_PROVIDER=false
```

Keep one `PROCESS_ROLE=all` instance. After the async caller port closes Phase 2 and the Postgres parity plus live callback drills pass in the deployed environment, web and worker replicas may be separated. Set the commerce-write kill switch to `true` only for a controlled rollout after live callback, provider-idempotency, and reconciliation drills pass.

## SQLite cutover and rollback

1. Run `npm run db:copy:postgres -- --sqlite file:/absolute/path/neo.sqlite --postgres postgresql://...` and archive the dry-run report.
2. Schedule a write freeze, disable automated commerce writes, stop workers, and take a verified SQLite backup.
3. Migrate an empty Postgres target with `npm run db:migrate:postgres`.
4. Repeat the copy command with `--apply`. It fails if target business tables are not empty and verifies row counts, checksums, foreign keys, money totals, inventory totals, and queue sequences.
5. Point `DATABASE_URL` to Postgres, run `/ready` plus callback/reconciliation smoke tests, then lift the write freeze.
6. For rollback before Postgres writes are accepted, restore the previous configuration and SQLite backup. After any Postgres write is accepted, freeze again and perform an explicitly reviewed reverse-reconciliation; never point the app at the stale SQLite file.

Add the selected Meta, payment, logistics, OpenAI, identity-resolution, and MinIO credentials documented in `.env.example`. Production rejects test-provider fallbacks; select only adapters whose deployed callback and reconciliation drills have passed.

Store a Meta system-user token as a Coolify secret for production. The temporary token created by Meta's dashboard is only for development checks; Meta does not rotate it or write a replacement into this application's environment.

When the three specialized origins are omitted they fall back to `APP_URL`, which keeps one-origin local and older deployments working. In production, `shopwithneo.com` serves marketing and legal pages, `app.shopwithneo.com` is used for protected buyer/seller/admin links, `api.shopwithneo.com` is used for provider callbacks and service health, and `docs.shopwithneo.com` serves public integration guidance. The application root redirects to the public site; deep application routes remain directly accessible.

## External callbacks

- Meta callback: `https://api.shopwithneo.com/webhooks/whatsapp`
- Paystack callback: `https://api.shopwithneo.com/webhooks/paystack`
- Flutterwave callback: `https://api.shopwithneo.com/webhooks/flutterwave`
- Kwik callback: `https://api.shopwithneo.com/webhooks/kwik`
- Sendbox callback: generated from `API_URL` at `/webhooks/sendbox`
- Meta privacy policy: `https://shopwithneo.com/privacy`
- Meta terms of service: `https://shopwithneo.com/terms`
- Meta user-data deletion instructions: `https://shopwithneo.com/data-deletion`
- Liveness: `https://api.shopwithneo.com/health`
- Readiness: `https://api.shopwithneo.com/ready`

Keep the same routes available on the root domain while provider dashboards are migrated. Change a provider callback only after the API hostname resolves, its certificate is valid, and its verification handshake passes; this avoids an event-delivery gap.

Use the existing `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN` when Meta verifies the callback. The app validates Meta signatures with `META_APP_SECRET` and Paystack signatures with the configured Paystack secret.

The deletion page instructs a user to send `Delete my Neo data` from their verified WhatsApp number. The OpenAI planner routes that phrase to a deterministic backend action which creates one audited, idempotent `privacy_requests` record and returns a confirmation reference; it does not automatically erase transaction or legally retained records.

## Deployment checks

```sh
npm run env:check
npm run typecheck
npm test
npm run ai:smoke:openai
npm run whatsapp:smoke:meta
curl -fsS https://api.shopwithneo.com/ready
```

`npm run whatsapp:smoke:meta -- --send` sends a real test message and should only be run intentionally.
