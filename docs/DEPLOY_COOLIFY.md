# Deploy Neo with Coolify

Neo can run as one container on a VPS while managed services provide durable infrastructure.

## Mandatory pre-production gate

Do not deploy a WhatsApp release candidate directly to production. First deploy the exact immutable commit/image to an isolated Coolify staging application and pass [`npm run e2e:staging:whatsapp`](WHATSAPP_STAGING_E2E.md) against its separate Meta development app/test WABA, database, public endpoints, and sandbox/test providers.

Local tests and provider doubles are diagnostic only. Production promotion requires a passing `neo-whatsapp-staging-e2e-v2` artifact for the exact `APPLICATION_RELEASE` and `APPLICATION_IMAGE_DIGEST`, no more than 24 hours old. The deployed `/health` response must expose that same immutable lowercase `sha256:` digest. Verify the artifact with `npm run e2e:staging:verify-evidence` before promoting the same image. Any rebuild, commit change, image digest change, Flow asset change, provider-target change, credential-version change, or expired evidence returns the candidate to staging.

## Current deployable topology

- Neo app: this repository's `Dockerfile`
- Public HTTPS and certificates: Coolify proxy for `shopwithneo.com`, `app.shopwithneo.com`, `api.shopwithneo.com`, and `docs.shopwithneo.com`
- WhatsApp: Meta Cloud API
- Conversation planning: OpenAI Responses API
- Payments: Paystack hosted checkout and signed webhooks
- Private uploads: MinIO-compatible object storage
- Runtime database: managed Postgres

Runtime validation requires a Postgres `DATABASE_URL`. The async-only database cutover is complete; separate `web` and `worker` roles are implemented, while broader scale-out remains subject to the later operational and production-readiness gates in the architecture audit.

Meta, OpenAI, Paystack, Flutterwave, MinIO, Paystack bank resolution/transfers, Dojah NIN verification, Kwik, and Sendbox have real runtime adapters. Payout verification, recipient creation, transfer execution, signed callback parsing, status polling, and provider-balance lookup use protected contracts and stable outbox/inbox records. None of the new identity/payout targets is certified in production yet; their gates and kill switch therefore fail closed. Use `LOGISTICS_PROVIDER=manual` when live courier credentials are unavailable; it rejects automated dispatch instead of falling back to a test courier.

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
APPLICATION_RELEASE=neo-app@0.1.0-<git-commit>
APPLICATION_IMAGE_DIGEST=sha256:<64-lowercase-hex-characters>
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
CLOSED_BETA_PROVIDER_WRITES_ENABLED=false
CLOSED_BETA_PHONE_NUMBERS=
CLOSED_BETA_INVITE_TOKEN=
PUBLIC_WHATSAPP_PHONE_NUMBER=
CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED=false
CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED=false
CLOSED_BETA_REAL_MONEY_ENABLED=false
PAYOUT_TRANSFERS_ENABLED=false
PAYMENT_REFUNDS_ENABLED=false
PROVIDER_CERTIFICATION_ENVIRONMENT=production-lagos-1
META_CREDENTIAL_VERSION=meta-2026-07-a
PAYMENT_CREDENTIAL_VERSION=paystack-2026-07-a
LOGISTICS_CREDENTIAL_VERSION=kwik-2026-07-a
UPLOAD_CREDENTIAL_VERSION=minio-2026-07-a
PAYOUT_CREDENTIAL_VERSION=disabled
IDENTITY_CREDENTIAL_VERSION=dojah-2026-07-a

MOCK_WHATSAPP_PROVIDER=false
MOCK_PAYMENT_PROVIDER=false
MOCK_LOGISTICS_PROVIDER=false
MOCK_AI_PROVIDER=false
MOCK_IDENTITY_PROVIDER=false
MOCK_NIN_PROVIDER=false
MOCK_UPLOAD_PROVIDER=false
NIN_PROVIDER=dojah
PAYOUT_PROVIDER=paystack
```

When the Dojah agreement, credentials, seller consent notice, published verification Flow, or exact certification evidence is incomplete, deploy with `NIN_PROVIDER=disabled`, omit `DOJAH_APP_ID`, `DOJAH_PRIVATE_KEY`, `IDENTITY_CREDENTIAL_VERSION`, and `META_WHATSAPP_VERIFICATION_FLOW_ID`, and leave seller identity verification unavailable. This is the production fail-closed boundary; never use placeholder credentials or the mock NIN provider in production.

Keep one `PROCESS_ROLE=all` instance. After the Postgres parity plus live callback drills pass in the deployed environment, web and worker replicas may be separated. Outside the explicit invite-only beta below, set the commerce-write kill switch to `true` only after live callback, provider-idempotency, and reconciliation drills pass. Keep `PAYOUT_TRANSFERS_ENABLED=false` until the Paystack payout target is certified and the funded real-money lane is explicitly enabled. Live refunds still require exact environment/provider/adapter/credential/callback certification.

`AUTH_SESSION_SECRET` authenticates delivery-address, payment-method, seller-identity, and buyer-checkout Flow tokens. Production requires the published delivery-address and payment-method Flow IDs; it requires the seller-identity Flow ID only when the Dojah NIN provider is enabled. The default-off buyer checkout additionally requires its published ID, encrypted endpoint key, and `WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS` containing only comma-separated exact product-image hostnames; unlisted, private-network, redirected, oversized, slow, or invalid images become the local Neo placeholder. Rotate the secret only with an explicit session/Flow migration plan because in-flight tokens expire after 15-30 minutes; no Flow ID or asset is published by application startup.

Keep `SELLER_CATALOG_IMPORT_ENABLED=false` until the Meta app has the reviewed Embedded Signup configuration and required business/WhatsApp management permissions. Configuration `1671725677268378` was created on 25 July 2026 with `business_management`, `catalog_management`, and `whatsapp_business_management`. Neo is classified as a Meta Tech Provider and business portfolio `976338521976067` is verified, but App Review draft `2190892204977091` remains unsubmitted because access verification, permission descriptions, required API test calls, end-to-end screencasts, data-handling answers, and reviewer instructions are incomplete. The app remains unpublished; this is preparation, not activation. The implementation is deployed and healthy with `SELLER_CATALOG_IMPORT_ENABLED` unset, which preserves its default-off boundary. Its current exact target is `production-lagos-1` / `meta-commerce-v25.0:neo-v1` / `meta-2026-07-a`, and `/health/providers` reports `meta_catalogue/meta` as uncertified. Enabling additionally requires `META_APP_ID`, `META_APP_SECRET`, `META_EMBEDDED_SIGNUP_CONFIG_ID`, and `AUTH_SESSION_SECRET` in the deployed secret store. The browser receives only the one-time authorization code and selected public asset IDs; the server exchanges the code and encrypts the resulting token. Seller-confirmed disconnect revokes Meta access before Neo purges the encrypted token. Deployed code, healthy runtime status and a configuration ID do not certify production App Review/Advanced Access, deployed authorization, a reviewed rotation drill, device rendering, or a live seller import.

### Invite-only closed beta

An invite-only beta may exercise the implemented product before public-launch certification is complete. Set `CLOSED_BETA_PROVIDER_WRITES_ENABLED=true`, `AUTOMATED_COMMERCE_WRITES_ENABLED=true`, and use either the emergency `CLOSED_BETA_PHONE_NUMBERS` allowlist or private share-link enrollment. For share-link enrollment, configure a random 24-128 character URL-safe `CLOSED_BETA_INVITE_TOKEN` and Neo's canonical `PUBLIC_WHATSAPP_PHONE_NUMBER`, then run `npm run beta:invite-link` inside the deployed container and share the resulting `wa.me` URL only with testers. The secret-bearing first message creates one durable audited enrollment; the token is replaced before the message or raw payload is stored for conversation processing. Later WhatsApp, Meta-send, Paystack-test checkout, web checkout, group-deal, and sandbox courier checks use the enrolled phone. Production validation still requires Paystack `sk_test_` credentials and outbox delivery. Paystack refunds may be enabled only against test-mode transactions.

Rotate `CLOSED_BETA_INVITE_TOKEN` to stop new enrollments through an older shared link. Existing enrolled testers remain active; revoke their database enrollment explicitly when access must end. Health output reports only whether link enrollment is configured and the combined tester count, never the token, link, or phone list.

When courier credentials are not yet available, `CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED=true` with `LOGISTICS_PROVIDER=manual` exercises quote, confirmation, booking, tracking, order synchronization, audit, and recovery without contacting a rider. `CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED=true` may be combined with `PAYOUT_TRANSFERS_ENABLED=true` to exercise payout verification, operations review, recipient cooling, outbox transfer, reconciliation, ledger posting, and notifications without moving money. These sandbox paths are beta verification tools, not evidence that live courier dispatch or live payout transfers are available. Disable both sandbox flags when real adapters and credentials are introduced.

For a funded real-money beta, follow `docs/NEO_PRODUCTION_BETA_ACTIVATION.md`. Set `CLOSED_BETA_REAL_MONEY_ENABLED=true`, use a Paystack `sk_live_` key and `PAYOUT_PROVIDER=paystack`, keep both sandbox flags false, cap the phone allowlist and monetary exposure, and record exact Meta/payment/identity/logistics/storage/payout certifications before enabling the associated kill switches.

For a private beta using a real courier, keep `CLOSED_BETA_PROVIDER_WRITES_ENABLED=true`, select the real adapter such as `LOGISTICS_PROVIDER=sendbox`, set `CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED=false`, keep `LOGISTICS_DELIVERY_MODE=outbox`, and authorize only designated tester phones. The certification wrapper then permits those phones to quote and book through the real adapter while every non-tester remains blocked by exact-target certification. The normal accepted-quote confirmation remains mandatory before booking; beta authorization is not permission to dispatch without that confirmation.

Promoting the same deployment to public beta requires no application-code change. Complete and record every exact-target certification required by the selected Meta, payment, refund, logistics, catalogue, and object-storage providers; confirm `/health/providers` reports the required capabilities as certified; replace test-only payment credentials with the approved live credentials and matching rotation labels where applicable; then set `CLOSED_BETA_PROVIDER_WRITES_ENABLED=false`, remove or rotate the private invite material, keep automated writes and all provider delivery modes on `outbox`, and redeploy. Do not remove the certification wrapper or reuse private-beta bypass evidence as public certification.

## SQLite cutover and rollback

1. Run `npm run db:copy:postgres -- --sqlite file:/absolute/path/neo.sqlite --postgres postgresql://...` and archive the dry-run report.
2. Schedule a write freeze, disable automated commerce writes, stop workers, and take a verified SQLite backup.
3. Migrate an empty Postgres target with `npm run db:migrate:postgres`.
4. Repeat the copy command with `--apply`. It fails if target business tables are not empty and verifies row counts, checksums, foreign keys, money totals, inventory totals, and queue sequences.
5. Point `DATABASE_URL` to Postgres, run `/ready` plus callback/reconciliation smoke tests, then lift the write freeze.
6. For rollback before Postgres writes are accepted, restore the previous configuration and SQLite backup. After any Postgres write is accepted, freeze again and perform an explicitly reviewed reverse-reconciliation; never point the app at the stale SQLite file.

Add the selected Meta, payment, logistics, OpenAI, identity-resolution, and MinIO credentials documented in `.env.example`. Production rejects test-provider fallbacks; select only adapters whose deployed callback and reconciliation drills have passed.

Store a Meta system-user token as a Coolify secret for production. The temporary token created by Meta's dashboard is only for development checks; Meta does not rotate it or write a replacement into this application's environment.

One-origin local environments keep using `APP_URL`. In production, if Coolify leaves any specialized origin equal to the public root, Neo derives the canonical `app.`, `api.`, or `docs.` subdomain from `PUBLIC_SITE_URL`; an explicitly distinct origin still wins. `shopwithneo.com` serves marketing and legal pages, `app.shopwithneo.com` is used for protected buyer/seller/admin links, `api.shopwithneo.com` is used for provider callbacks and service health, and `docs.shopwithneo.com` serves public integration guidance. The application root redirects to the public site; deep application routes remain directly accessible.

The docs host serves a complete public engineering portal from the same container. Its deep routes (for example `/system-architecture`, `/whatsapp`, `/financial-ledger`, and `/deployment-operations`) must be forwarded to the application rather than rewritten to `/`. Local one-origin development exposes equivalent paths beneath `/docs`. Deployment verification must check the docs homepage, a direct deep link, a documentation 404, Mermaid rendering, and mobile navigation.

## External callbacks

- Meta callback: `https://api.shopwithneo.com/webhooks/whatsapp`
- Meta Flow data exchange: `https://api.shopwithneo.com/webhooks/whatsapp/flows`
- Paystack callback: `https://api.shopwithneo.com/webhooks/paystack`
- Flutterwave callback: `https://api.shopwithneo.com/webhooks/flutterwave`
- Kwik callback: `https://api.shopwithneo.com/webhooks/kwik`
- Sendbox callback: generated from `API_URL` at `/webhooks/sendbox`
- Paystack payout events share `https://api.shopwithneo.com/webhooks/paystack`; `/webhooks/payout` remains the transfer-only endpoint for providers that support a separate callback URL
- Meta privacy policy: `https://shopwithneo.com/privacy`
- Meta terms of service: `https://shopwithneo.com/terms`
- Meta user-data deletion instructions: `https://shopwithneo.com/data-deletion`
- Liveness: `https://api.shopwithneo.com/health`
- Readiness: `https://api.shopwithneo.com/ready`
- Swagger API reference: `https://docs.shopwithneo.com/api-reference`
- OpenAPI contract: `https://docs.shopwithneo.com/openapi.json`

Keep the same routes available on the root domain while provider dashboards are migrated. Change a provider callback only after the API hostname resolves, its certificate is valid, and its verification handshake passes; this avoids an event-delivery gap.

Use the existing `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN` when Meta verifies the callback. The app validates Meta signatures with `META_APP_SECRET` and Paystack signatures with the configured Paystack secret. The payout callback rejects requests unless the selected payout adapter verifies its provider-specific signature; the disabled production adapter accepts none.

The deletion page instructs a user to send `Delete my Neo data` from their verified WhatsApp number. The OpenAI planner routes that phrase to a deterministic backend action which creates one audited, idempotent `privacy_requests` record and returns a confirmation reference; it does not automatically erase transaction or legally retained records.

## Deployment checks

```sh
npm run env:check
npm run typecheck
npm run docs:check
npm test
npm run ai:smoke:openai
npm run whatsapp:smoke:meta
npm run providers:certify -- plan
APPLICATION_RELEASE=neo-app@0.1.0-<git-commit> \
WHATSAPP_E2E_EVIDENCE_PATH=<downloaded-protected-evidence.json> \
npm run e2e:staging:verify-evidence
curl -fsS https://api.shopwithneo.com/ready
curl -fsS https://docs.shopwithneo.com/openapi.json | jq -e '.openapi == "3.1.0" and (.paths | length == 12)'
curl -fsS https://docs.shopwithneo.com/api-reference | grep -q 'id="swagger-ui"'
```

`npm run whatsapp:smoke:meta` performs only the legacy read-only Meta credential check and does not qualify a release. Its former `--send` path is disabled. The staging E2E gate owns pre-production buyer-journey evidence; `npm run providers:canary` remains the separately approved exact-target operational-certification tool.

The certification plan is read-only and does not certify a deployment. The canary command is intentionally absent from routine deployment checks because it contacts live providers and may create an external action. It refuses implicit local/test environments or missing/unversioned credential labels before provider contact. After deployment, follow [the live-provider certification runbook](PROVIDER_CERTIFICATION.md) for deliberately approved canary drills, reviewed observations, immutable recording, expiry, rotation, revocation, and rollback. Recording independently requires the evidence's embedded capability and complete target to match the current deployment; configuration changes require a new drill, not relabelled evidence. Do not enable a capability merely because its deterministic tests pass.
