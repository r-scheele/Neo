# Deploy Neo with Coolify

Neo can run as one container on a VPS while managed services provide durable infrastructure.

## Current deployable topology

- Neo app: this repository's `Dockerfile`
- Public HTTPS and certificates: Coolify proxy for `shopwithneo.com`, `app.shopwithneo.com`, `api.shopwithneo.com`, and `docs.shopwithneo.com`
- WhatsApp: Meta Cloud API
- Conversation planning: OpenAI Responses API
- Payments: Paystack hosted checkout and signed webhooks
- Private uploads: MinIO-compatible object storage
- Runtime database: SQLite on a persistent volume for the current single-instance deployment

Postgres migrations exist, but the application query path is still SQLite-only. Do not set a Postgres `DATABASE_URL` or run more than one Neo app replica until the Postgres runtime adapter is complete.

Meta, OpenAI, Paystack, and MinIO have real runtime adapters. Logistics, identity verification, and payout transfer execution do not yet have live adapters. Keep dispatch unavailable to real users until a logistics adapter replaces the current test courier; a credential placeholder does not make an integration live.

## Coolify application settings

1. Deploy from the repository Dockerfile.
2. Expose container port `3000`.
3. Set the health check path to `/ready`.
4. Mount a persistent volume at `/app/data`.
5. Route all four Neo hostnames to the same container. They are product boundaries, not separate services.
6. Add provider credentials through Coolify secrets. Never bake `.env` into the image.

Required production values:

```dotenv
APP_ENV=production
PUBLIC_SITE_URL=https://shopwithneo.com
APP_URL=https://app.shopwithneo.com
API_URL=https://api.shopwithneo.com
DOCS_URL=https://docs.shopwithneo.com
DATABASE_URL=file:./data/neo-production.sqlite
AUTH_SESSION_SECRET=

MOCK_WHATSAPP_PROVIDER=false
MOCK_PAYMENT_PROVIDER=false
MOCK_LOGISTICS_PROVIDER=false
MOCK_AI_PROVIDER=false
MOCK_IDENTITY_PROVIDER=false
MOCK_UPLOAD_PROVIDER=false
```

Add the Meta, Paystack, OpenAI, and MinIO credentials documented in `.env.example`. The logistics and identity flags must be false in production because production rejects test providers, but `/health/providers` reports them as `unavailable` until their real adapters are implemented.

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
