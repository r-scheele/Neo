> Build paths: use repository root as the Coolify build context and `platform/neo-api/Dockerfile` as the Dockerfile. Keep the existing application target and environment. The container runs from `/app/platform/neo-api`; `/app/data` and `/app/artifacts` remain the mount locations. Before changing protected build settings, record the prior context/Dockerfile pair and release SHA/image. Rollback must restore the matching pair with the prior release/image, without reverse migrations or record changes.

# Deploy Neo with Coolify

Neo can run as one container on a VPS while managed services provide durable infrastructure.

## Mandatory pre-production gate

Do not deploy a public WhatsApp release candidate directly to production. First deploy the exact immutable commit/image to an isolated Coolify staging application and pass [`npm run e2e:staging:whatsapp`](WHATSAPP_STAGING_E2E.md) against its isolated Meta sender, database, public endpoints, and sandbox providers.

Public production promotion requires a passing `neo-whatsapp-staging-e2e-v2` artifact for the exact `APPLICATION_RELEASE` and `APPLICATION_IMAGE_DIGEST`, no more than 24 hours old, plus the signed official-client artifact described in the staging runbook. The deployed `/health` response must expose that same immutable lowercase `sha256:` digest. Any rebuild, commit change, image digest change, Flow asset change, provider-target change, credential-version change, or expired evidence returns the candidate to staging.

While Commerce remains closed beta, an explicitly authorized alternative uses the exact main-branch commit's complete PostgreSQL, Flow, dependency, type, documentation, Lab integration, and Lab browser CI results as its release gate. It produces `neo-closed-beta-lab-promotion-v1`, is valid for 24 hours, and authorizes only the existing allowlisted closed-beta surface. It cannot authorize public promotion, a provider or Homes activation, a broader tester boundary, real money, refund, payout, or courier expansion. Follow [`CLOSED_BETA_LAB_RELEASE.md`](CLOSED_BETA_LAB_RELEASE.md); the public signed staging and official-client path remains unchanged.

For the closed-beta lane, production deployment is automated only by `.github/workflows/production-auto-deploy.yml` after the exact `main` CI push run succeeds and the workflow recreates the bounded promotion authorization. Coolify's raw push auto-deploy must remain disabled because it does not wait for Neo's complete CI and promotion checks. The protected Coolify token is team-scoped with only `deploy`; the workflow proves completion from Neo's public exact-release, readiness, provider-health, and image-digest responses instead of reading Coolify's deployment record. API access does not authorize environment changes or provider activation.

The closed-beta Lab lane is commit-bound, not image-attested. It requires the public `APPLICATION_RELEASE` to contain the exact authorized commit; an `unversioned` `APPLICATION_IMAGE_DIGEST` is a visible closed-beta limitation and can never satisfy the public promotion path.

## Current deployable topology

- Neo app: this repository's `Dockerfile`
- Public HTTPS and certificates: Coolify proxy for `withneo.app`, `shop.withneo.app`, `homes.withneo.app`, `app.withneo.app`, `api.withneo.app`, and `docs.withneo.app`.
- WhatsApp: Meta Cloud API
- Conversation planning: OpenAI Responses API
- Payments: Paystack hosted checkout and signed webhooks
- Private uploads: MinIO-compatible object storage
- Runtime database: managed Postgres

## Canonical domain migration and isolated staging application

Create a separate Coolify application from this repository and Dockerfile before changing a production or Meta callback. Its credential-free baseline is [`deploy/coolify/staging.env.example`](../platform/neo-api/deploy/coolify/staging.env.example); enter the required staging-only secrets in Coolify's protected environment, never in the repository. This application is the only target for the staging qualification workflow.

Use these public HTTPS routes for the isolated application: `staging.withneo.app`, `staging-shop.withneo.app`, `staging-homes.withneo.app`, `staging-app.withneo.app`, `staging-api.withneo.app`, and `staging-docs.withneo.app`. Do not reuse the unqualified legacy staging deployment or copy a production WABA, number, Flow, recipient, database, callback secret, or credential into it.

In Cloudflare, create each record only after Coolify exposes the new resource's exact target. Do not infer or reuse an old IP address. Verify DNS resolution, a valid certificate, and `https://staging-api.withneo.app/ready` before entering any provider callback. Because `.app` is HSTS-preloaded, do not use an HTTP first-contact test or an HTTP redirect as a migration step.

For the final public routes, point `withneo.app`, `shop.withneo.app`, `homes.withneo.app`, `app.withneo.app`, `api.withneo.app`, and `docs.withneo.app` at the qualified Coolify application. Verify each HTTPS host, canonical metadata, `robots.txt`, sitemap, docs deep link, and API readiness before making `shopwithneo.com` a direct 308 redirect to `https://shop.withneo.app`; preserve path and query and do not add an intermediate hostname.

Runtime validation requires a Postgres `DATABASE_URL`. The async-only database cutover is complete; separate `web` and `worker` roles are implemented, while broader scale-out remains subject to the later operational and production-readiness gates in the architecture audit.

Meta, OpenAI, Paystack, Flutterwave, MinIO, Paystack bank resolution/transfers, Dojah NIN verification, Kwik, and Sendbox have real runtime adapters. Payout verification, recipient creation, transfer execution, signed callback parsing, status polling, and provider-balance lookup use protected contracts and stable outbox/inbox records. None of the new identity/payout targets is certified in production yet; their gates and kill switch therefore fail closed. Use `LOGISTICS_PROVIDER=manual` when live courier credentials are unavailable; it rejects automated dispatch instead of falling back to a test courier.

## Coolify application settings

1. Deploy from the repository Dockerfile.
2. Expose container port `3000`.
3. Set the health check path to `/ready`.
4. Configure managed Postgres. Mount `/app/data` only when local private-upload fallback is deliberately used; production uploads should use MinIO.
5. Route the parent, Commerce, Homes, app, API, and documentation hostnames to the same container. Keep the Homes route unavailable until its DNS and certificate verify. They are product boundaries, not separate services.
6. Add provider credentials through Coolify secrets. Never bake `.env` into the image.

Required production values:

```dotenv
APP_ENV=production
APPLICATION_RELEASE=neo-app@0.1.0-<git-commit>
APPLICATION_COMMIT=<full-40-or-64-character-lowercase-commit>
APPLICATION_IMAGE_DIGEST=sha256:<64-lowercase-hex-characters>
PUBLIC_SITE_URL=https://shop.withneo.app
APP_URL=https://app.withneo.app
API_URL=https://api.withneo.app
DOCS_URL=https://docs.withneo.app
NEO_PARENT_SITE_URL=https://withneo.app
NEO_COMMERCE_SITE_URL=https://shop.withneo.app
NEO_HOMES_SITE_URL=https://homes.withneo.app
NEO_LEGACY_COMMERCE_SITE_URL=https://shopwithneo.com
DATABASE_URL=postgresql://neo:change-me@postgres.internal:5432/neo
AUTH_SESSION_SECRET=
TRUSTED_PROXY_HOPS=
PROCESS_ROLE=all
WORKER_LANES=1
WHATSAPP_DELIVERY_MODE=outbox
PAYMENT_DELIVERY_MODE=outbox
LOGISTICS_DELIVERY_MODE=outbox
AUTOMATED_COMMERCE_WRITES_ENABLED=false
CLOSED_BETA_PROVIDER_WRITES_ENABLED=false
COMMERCE_OPEN_BETA_ENABLED=false
CLOSED_BETA_PHONE_NUMBERS=
CLOSED_BETA_INVITE_TOKEN=
PUBLIC_WHATSAPP_PHONE_NUMBER=
META_WHATSAPP_DISPLAY_PHONE_NUMBER=
WHATSAPP_NUMBER_ROUTES=
WHATSAPP_ROUTE_ACCESS_TOKENS=
HOMES_ENABLED=false
HOMES_SUPPLY_ENABLED=false
HOMES_DEMAND_ENABLED=false
HOMES_MATCHING_ENABLED=false
HOMES_URGENCY_ACCESS_ENABLED=false
HOMES_CLOSED_BETA_ENABLED=false
HOMES_OPEN_BETA_ENABLED=false
HOMES_CLOSED_BETA_PHONE_NUMBERS=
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

`WORKER_LANES` sets how many queued items one process works on at once (1 to 4, default 1). Each lane can hold up to two of the ten database connections that HTTP requests also use. Lanes in one process never share a conversation or an outbox aggregate, never write to the same person at the same time, and periodic sweeps run in one lane at a time (Homes media cleanup runs beside the lanes). Higher-priority messages can go first, even ahead of a retry that is due. For messages of equal priority, a later message can pass one waiting for its retry until that retry is due. With three or more lanes in one process, or with multiple workers, a reply can also go ahead of an older group notice while the worker is still sending that notice to someone else. This can happen with match introductions and rent changes. When all workers run this version, each skips a person or group of related messages that another worker is already claiming or sending to. A process on an older version does not look at the others, and a send that lasts longer than its 30-second claim, or is killed, is sent again. So for the first deployment of this version, and for a rollback to a version without the rule, stop the old worker and confirm it has finished its sends and exited before starting the new one. Do this at every lane count, also with 1 lane on both sides. Between two versions that have the rule, do the same whenever the old or new worker uses 2 or more lanes, including a return to 1 lane. Verify that the host allows time for this before raising the setting. A forced stop can interrupt a send. Try 3 in staging before production; 2 gives no gain for two slow conversations. Conversations that change the same product or order run together from 3 lanes up, and the row locks described in `handbook/05-commerce-workflows.md` keep their stock and status right. When the database connection drops while an incoming message is being handled, a message that had saved nothing yet is tried again. One that had already saved something becomes a dead letter, because a second run could repeat it; its reply may still have been sent. A drop while the finished message is being marked as done also leaves a dead letter, although nothing was lost. An incoming message that loses a database deadlock is also dead-lettered. The server logs its lane count when it starts. Watch dead letters after raising it. To return to one item at a time, follow the same shutdown procedure before starting with `WORKER_LANES=1`.

`WHATSAPP_NUMBER_ROUTES` is an optional JSON array that binds each exact Meta WABA and `phone_number_id` to one tenant, vertical, environment, display number, credential version, versioned event/turn contracts, and feature/template/Flow/evidence profiles. The route domain also derives its approved public identity: Commerce is `Neo Commerce`; Homes is `Neo Homes`. Commerce and Homes must declare different display numbers and different `phone_number_id` values; duplicates fail startup even when the WABAs differ. When the array is absent, the configured `META_WHATSAPP_BUSINESS_ACCOUNT_ID`, `META_WHATSAPP_PHONE_NUMBER_ID`, and optional `META_WHATSAPP_DISPLAY_PHONE_NUMBER` become the single backward-compatible Commerce route. That fallback can never activate Homes.

Credentials never belong in route JSON. `WHATSAPP_ROUTE_ACCESS_TOKENS` is a secret JSON object keyed by `credentialProfileId`; each enabled non-legacy route must resolve its own key before startup can bind a provider. A disabled placeholder binds no sender and needs no token. Homes has no fallback to `META_WHATSAPP_ACCESS_TOKEN`. Change `credentialVersion` whenever its secret rotates so old certification cannot authorize the replacement. `/health/providers` reports redacted route identifiers plus exact per-route certification state. An unknown, disabled, conflicting, cross-environment, uncredentialled, or uncertified production route fails closed.

Before deploying a release that changes a visible identity, run `npm run brand:meta:audit` in the protected environment. It is read-only and reports a stable route hash plus the expected display name, current verified name, profile-picture presence, and an explicit next status. Do not use deployment to request a name change: Meta requires the approved display-name process in WhatsApp Manager, and an approved name must be re-registered before it becomes active. Upload only the canonical Neo mark to the exact product profile; retain the audit result and screenshot as protected release evidence. Missing Homes configuration or access is a blocker, never a reason to borrow the Commerce profile or credential.

For a reviewed missing-image remediation, `npm run brand:meta:profile-image -- --route=<route-id> --apply-profile-image` performs only the exact route's profile-image upload and reads Meta's returned profile picture. It emits `UPDATED_AND_ACTIVE` only after successful read-back; otherwise treat `REQUIRES_MANUAL_META_ACTION` as a stop condition. It cannot rename a sender or activate a vertical. Do not run it for an unconfigured/disabled Homes placeholder.

### Neo Homes closed-beta profile

Homes has its own activation boundary; the Commerce beta switch, allowlist, invite enrollments, sender, and certification cannot authorize it. All `HOMES_*_ENABLED` capability flags default off. Enabling `HOMES_ENABLED` requires the dedicated Homes beta switch and either a non-empty `HOMES_CLOSED_BETA_PHONE_NUMBERS` allowlist or the explicit `HOMES_OPEN_BETA_ENABLED=true` switch. Open beta requires an empty Homes allowlist and does not use an invite token. Both modes still require exactly one enabled Homes route, at least one enabled Commerce route, different Homes and Commerce display numbers and Meta `phone_number_id` values, the registered Homes contracts, a Homes-owned credential profile, and the exact environment. Matching additionally requires supply and demand. Production also requires outbox WhatsApp delivery plus immutable `APPLICATION_RELEASE`, `APPLICATION_COMMIT`, and `APPLICATION_IMAGE_DIGEST` values.

Qualification uses `neo-homes-deployment-qualification-v2`. It binds the release, full commit, image digest, callback, route, hashed WABA, hashed Homes phone and display number, credential/profile versions, feature flags, the explicit `open` or `allowlist` access mode, and the Homes-only allowlist hash. Open mode requires an empty allowlist; allowlist mode requires at least one canonical number. Local code always reports this candidate as uncertified with no protected evidence.

Rollback is configuration-first: set `HOMES_ENABLED=false` and every Homes capability flag false, disable the exact Homes route, stop Homes domain-notification delivery, and reconcile pending Homes commands. Preserve the Homes-owned records for audit and privacy fulfilment. Never redirect the Homes number, pending work, credential, or reply sender to Commerce. This rollback leaves Commerce running independently.

`AUTH_SESSION_SECRET` authenticates delivery-address, payment-method, seller-identity, and buyer-checkout Flow tokens. Production requires the published delivery-address and payment-method Flow IDs; it requires the seller-identity Flow ID only when the Dojah NIN provider is enabled. The default-off buyer checkout additionally requires its published ID, encrypted endpoint key, and `WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS` containing only comma-separated exact product-image hostnames; unlisted, private-network, redirected, oversized, slow, or invalid images become the local Neo placeholder. Rotate the secret only with an explicit session/Flow migration plan because in-flight tokens expire after 15-30 minutes; no Flow ID or asset is published by application startup.

Set `AUTH_SESSION_SECRET` to at least 32 characters when `APP_ENV=production`.
For Neo Core's anonymous rate limits, `TRUSTED_PROXY_HOPS` defaults to `0` (use
the direct peer address). Set it to the exact number of trusted proxies only
when every request passes through that fixed chain and those proxies supply
`X-Forwarded-For` addresses. Leave it at `0` if clients can reach the app
directly or via a shorter chain.

When the canonical buyer-checkout asset changes after its configured Meta Flow is already published, run `npm run meta:buyer-checkout:replace -- --confirm-live=production-lagos-1` only from the protected production runtime, replacing the environment with the exact deployed `PROVIDER_CERTIFICATION_ENVIRONMENT`. This explicitly approved Flow-management operation is separate from WhatsApp message-send certification; all runtime sends remain certification or closed-beta-policy gated. It creates or resumes one draft named with the local asset SHA-256 prefix, uploads and validates that exact asset, publishes it, waits for `PUBLISHED` and `AVAILABLE`, and reports the replacement Flow ID plus full asset digest. Update only `META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID` to that returned ID, redeploy the same exact commit, and verify `/ready`, `/health`, and `/health/providers`. The command never edits the existing published Flow and must not be used to activate broader access, Homes, payments, logistics, or public promotion.

Keep `SELLER_CATALOG_IMPORT_ENABLED=false` until the Meta app has the reviewed Embedded Signup configuration and required business/WhatsApp management permissions. Configuration `1671725677268378` was created on 25 July 2026 with `business_management`, `catalog_management`, and `whatsapp_business_management`. Neo is classified as a Meta Tech Provider and business portfolio `976338521976067` is verified, but App Review draft `2190892204977091` remains unsubmitted because access verification, permission descriptions, required API test calls, end-to-end screencasts, data-handling answers, and reviewer instructions are incomplete. The app remains unpublished; this is preparation, not activation. The implementation is deployed and healthy with `SELLER_CATALOG_IMPORT_ENABLED` unset, which preserves its default-off boundary. Its current exact target is `production-lagos-1` / `meta-commerce-v25.0:neo-v1` / `meta-2026-07-a`, and `/health/providers` reports `meta_catalogue/meta` as uncertified. Enabling additionally requires `META_APP_ID`, `META_APP_SECRET`, `META_EMBEDDED_SIGNUP_CONFIG_ID`, and `AUTH_SESSION_SECRET` in the deployed secret store. The browser receives only the one-time authorization code and selected public asset IDs; the server exchanges the code and encrypts the resulting token. Seller-confirmed disconnect revokes Meta access before Neo purges the encrypted token. Deployed code, healthy runtime status and a configuration ID do not certify production App Review/Advanced Access, deployed authorization, a reviewed rotation drill, device rendering, or a live seller import.

### Invite-only closed beta

An invite-only beta may exercise the implemented product before public-launch certification is complete. Set `CLOSED_BETA_PROVIDER_WRITES_ENABLED=true`, `AUTOMATED_COMMERCE_WRITES_ENABLED=true`, and use either the emergency `CLOSED_BETA_PHONE_NUMBERS` allowlist or private share-link enrollment. For share-link enrollment, configure a random 24-128 character URL-safe `CLOSED_BETA_INVITE_TOKEN` and Neo's canonical `PUBLIC_WHATSAPP_PHONE_NUMBER`, then run `npm run beta:invite-link` inside the deployed container and share the resulting `wa.me` URL only with testers. The secret-bearing first message creates one durable audited enrollment; the token is replaced before the message or raw payload is stored for conversation processing. Later WhatsApp, Meta-send, Paystack-test checkout, web checkout, group-deal, and sandbox courier checks use the enrolled phone. Production validation still requires Paystack `sk_test_` credentials and outbox delivery. Paystack refunds may be enabled only against test-mode transactions.

Remove or rotate `CLOSED_BETA_INVITE_TOKEN` to stop new enrollments through an older shared link. `PUBLIC_WHATSAPP_PHONE_NUMBER` may remain configured for ordinary Commerce links when no invite token exists. Existing enrolled testers remain active; revoke their database enrollment explicitly when access must end. Health output reports only whether link enrollment is configured and the combined tester count, never the token, link, or phone list.

### Public conversation testing

`COMMERCE_OPEN_BETA_ENABLED=true` lets any valid international WhatsApp sender start or continue a Neo Commerce conversation and receive replies. It removes only the Commerce conversation allowlist. Keep `PUBLIC_WHATSAPP_PHONE_NUMBER` set to the exact Commerce sender so the website can open the correct chat.

This is a feedback beta, not provider certification. Public testers do not inherit the private tester bypass for payment, refund, courier, payout, object-storage, catalogue-import, or other consequential provider effects. Those effects still require their normal kill switch, confirmation boundary, and exact-target certification. If designated private testers still need the existing test-provider lane, keep `CLOSED_BETA_PROVIDER_WRITES_ENABLED=true` with its bounded allowlist; the two policies are deliberately separate.

Homes uses its own `HOMES_OPEN_BETA_ENABLED=true` switch, empty Homes allowlist, dedicated sender route, and isolated business state. Neither open-testing switch can authorize the other product. Roll back conversation testing by setting the relevant open-beta switch to `false` and redeploying; do not redirect either sender to the other product.

When courier credentials are not yet available, `CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED=true` with `LOGISTICS_PROVIDER=manual` exercises quote, confirmation, booking, tracking, order synchronization, audit, and recovery without contacting a rider. `CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED=true` may be combined with `PAYOUT_TRANSFERS_ENABLED=true` to exercise payout verification, operations review, recipient cooling, outbox transfer, reconciliation, ledger posting, and notifications without moving money. These sandbox paths are beta verification tools, not evidence that live courier dispatch or live payout transfers are available. Disable both sandbox flags when real adapters and credentials are introduced.

For a funded real-money beta, follow `docs/NEO_PRODUCTION_BETA_ACTIVATION.md`. Set `CLOSED_BETA_REAL_MONEY_ENABLED=true`, use a Paystack `sk_live_` key and `PAYOUT_PROVIDER=paystack`, keep both sandbox flags false, cap the phone allowlist and monetary exposure, and record exact Meta/payment/identity/logistics/storage/payout certifications before enabling the associated kill switches.

For a private beta using a real courier, keep `CLOSED_BETA_PROVIDER_WRITES_ENABLED=true`, select the real adapter such as `LOGISTICS_PROVIDER=sendbox`, set `CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED=false`, keep `LOGISTICS_DELIVERY_MODE=outbox`, and authorize only designated tester phones. The certification wrapper then permits those phones to quote and book through the real adapter while every non-tester remains blocked by exact-target certification. The normal accepted-quote confirmation remains mandatory before booking; beta authorization is not permission to dispatch without that confirmation.

Promoting the same deployment from conversation testing to a certified public transactional beta requires no further access-control shortcut. Complete and record every exact-target certification required by the selected Meta, payment, refund, logistics, catalogue, and object-storage providers; confirm `/health/providers` reports the required capabilities as certified; replace test-only payment credentials with the approved live credentials and matching rotation labels where applicable; then set `CLOSED_BETA_PROVIDER_WRITES_ENABLED=false`, remove or rotate the private invite material, keep automated writes and all provider delivery modes on `outbox`, and redeploy. Do not remove the certification wrapper or reuse private-beta or public-conversation evidence as provider certification.

## Application rollback

If the release enabled reply preferences, follow the [reply preference rollback steps](neo-core/ASSISTANT_REPLY_PREFERENCES.md) so expiry and deletion still run.

## SQLite cutover and rollback

1. Run `npm run db:copy:postgres -- --sqlite file:/absolute/path/neo.sqlite --postgres postgresql://...` and archive the dry-run report.
2. Schedule a write freeze, disable automated commerce writes, stop workers, and take a verified SQLite backup.
3. Migrate an empty Postgres target with `npm run db:migrate:postgres`.
4. Repeat the copy command with `--apply`. It fails if target business tables are not empty and verifies row counts, checksums, foreign keys, money totals, inventory totals, and queue sequences.
5. Point `DATABASE_URL` to Postgres, run `/ready` plus callback/reconciliation smoke tests, then lift the write freeze.
6. For rollback before Postgres writes are accepted, restore the previous configuration and SQLite backup. After any Postgres write is accepted, freeze again and perform an explicitly reviewed reverse-reconciliation; never point the app at the stale SQLite file.

Add the selected Meta, payment, logistics, OpenAI, identity-resolution, and MinIO credentials documented in `.env.example`. Production rejects test-provider fallbacks; select only adapters whose deployed callback and reconciliation drills have passed.

Store a Meta system-user token as a Coolify secret for production. The temporary token created by Meta's dashboard is only for development checks; Meta does not rotate it or write a replacement into this application's environment.

One-origin local environments keep using `APP_URL`. In production, if Coolify leaves any specialized origin equal to the public root, Neo derives the canonical `app.`, `api.`, or `docs.` subdomain from `PUBLIC_SITE_URL`; an explicitly distinct origin still wins. `withneo.app` serves the Neo parent site, `shop.withneo.app` serves shop, product, checkout and legal pages (its root, and the root of `homes.withneo.app`, redirect to `withneo.app`), `app.withneo.app` is used for protected buyer/seller/admin links, `api.withneo.app` is used for provider callbacks and service health, and `docs.withneo.app` serves public integration guidance. The application root redirects to the Neo homepage; deep application routes remain directly accessible.

The docs host serves a complete public engineering portal from the same container. Its deep routes (for example `/system-architecture`, `/whatsapp`, `/financial-ledger`, and `/deployment-operations`) must be forwarded to the application rather than rewritten to `/`. Local one-origin development exposes equivalent paths beneath `/docs`. Deployment verification must check the docs homepage, a direct deep link, a documentation 404, Mermaid rendering, and mobile navigation.

### The older address

`shopwithneo.com` and `www.shopwithneo.com` answer with a permanent redirect (308) to `shop.withneo.app` that keeps the path and query; their root continues to `withneo.app`. Three things must stay in place, set up in this order on 24 December 2026:

1. In the `shopwithneo.com` Cloudflare zone, the A records for the bare host and `www` point at the production server, DNS only.
2. Both hosts are listed under Domains in the production Coolify application, which issues and renews their certificates.
3. Production sets `NEO_LEGACY_COMMERCE_SITE_URL=https://shopwithneo.com`.

Leave the zone's MX and TXT records alone: they carry email for the domain. The `api.`, `app.` and `docs.` hosts of the old zone still point at the retired server and do not work.

## External callbacks

- Meta callback: production Commerce is subscribed to `https://api.withneo.app/webhooks/whatsapp`; use that same exact URL as the candidate for a separately qualified environment
- Meta Flow data exchange: candidate `https://api.withneo.app/webhooks/whatsapp/flows`
- Paystack callback: candidate `https://api.withneo.app/webhooks/paystack`
- Flutterwave callback: candidate `https://api.withneo.app/webhooks/flutterwave`
- Kwik callback: candidate `https://api.withneo.app/webhooks/kwik`
- Sendbox callback: generated from `API_URL` at `/webhooks/sendbox`
- Paystack payout events share candidate `https://api.withneo.app/webhooks/paystack`; `/webhooks/payout` remains the transfer-only endpoint for providers that support a separate callback URL
- Meta privacy policy: candidate `https://shop.withneo.app/privacy`
- Meta terms of service: candidate `https://shop.withneo.app/terms`
- Meta user-data deletion instructions: candidate `https://shop.withneo.app/data-deletion`
- Liveness: candidate `https://api.withneo.app/health`
- Readiness: candidate `https://api.withneo.app/ready`
- Swagger API reference: candidate `https://docs.withneo.app/api-reference`
- OpenAPI contract: candidate `https://docs.withneo.app/openapi.json`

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
curl -fsS https://api.withneo.app/ready
curl -fsS https://docs.withneo.app/openapi.json | jq -e '.openapi == "3.1.0" and (.paths | length == 12)'
curl -fsS https://docs.withneo.app/api-reference | grep -q 'id="swagger-ui"'
```

`npm run whatsapp:smoke:meta` performs only the legacy read-only Meta credential check and does not qualify a release. Its former `--send` path is disabled. The staging E2E gate owns pre-production buyer-journey evidence; `npm run providers:canary` remains the separately approved exact-target operational-certification tool.

The certification plan is read-only and does not certify a deployment. The canary command is intentionally absent from routine deployment checks because it contacts live providers and may create an external action. It refuses implicit local/test environments or missing/unversioned credential labels before provider contact. After deployment, follow [the live-provider certification runbook](PROVIDER_CERTIFICATION.md) for deliberately approved canary drills, reviewed observations, immutable recording, expiry, rotation, revocation, and rollback. Recording independently requires the evidence's embedded capability and complete target to match the current deployment; configuration changes require a new drill, not relabelled evidence. Do not enable a capability merely because its deterministic tests pass.


### A release that changes how stock or money is locked

Row locks only protect stock and orders when every running server takes them. The release that adds them (#866), and a rollback to a version without them, must therefore never overlap with the other version. All writing stops, the records are checked, and only then may the other version start.

Do not rely on these alone:

- **Container naming "Consistent name".** Coolify then stops the old container first, but starts the new one straight after it. Nobody has checked anything yet.
- **Waiting for `/ready`.** The new container then already takes requests and starts on the queued work within a second, before anyone can check.

**Before the pause, while Neo still runs**

1. Run the record check below. Investigate every row and keep the output as the list of known rows. Run it again if a row looks like work in progress.
2. List everything that writes to this database: every web and worker application, scheduled task and script. Keep Coolify’s raw push auto-deploy disabled throughout and afterwards. Have the release owner record the previous value of `PRODUCTION_AUTOMATIC_DEPLOY_ENABLED` in GitHub’s `production-promotion` environment and set it to `false`. Freeze other deployments. Wait for all queued and running production workflows and Coolify deployments to finish before stopping writers. If you cannot confirm this, postpone the release.

**The pause**

3. Press **Stop** on every application in that list, and stop the scripts. Neo is now offline: no pages, no checkouts, no callbacks, no worker. Queued work stays in the database. Do not press Deploy, Start or Restart yet.
4. Run the session check from your own database client until it returns no rows. A server that was stopped by force can leave a write behind that still lands later, so an active, waiting or idle session of Neo means: wait. If one does not go away, stay offline and ask the person who runs the database.

   ```sql
   -- session check
   SELECT pid, usename, application_name, client_addr, backend_start, state, wait_event_type, left(query, 80) AS query
   FROM pg_stat_activity
   WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
   ORDER BY backend_start;
   ```

5. Run the record check again and compare it with the known rows. **Any new or changed row: do not start either version.** Go to "When a row appears".

**Open again**

6. Only after a successful check with no new or changed rows, deploy the exact authorized release or rollback target under the gates above, one application at a time. Never run both versions.
7. When `/ready` answers, run the record check again and compare it with the known rows. If the check fails or any row is new or changed, stop all writers immediately, keep automatic deployments disabled, repeat step 4 and follow "When a row appears". Only after all applications pass their release checks, the comparison is clean and no other deployment is pending may the release owner restore the previous GitHub setting and lift the freeze. Keep Coolify’s raw push auto-deploy disabled.

```sql
-- record check: reads only
WITH needed AS (
  SELECT i.product_variant_id AS id, SUM(i.quantity) AS held
  FROM order_items i JOIN orders o ON o.id = i.order_id
  WHERE o.status <> 'cancelled' GROUP BY 1
), ledger AS (
  SELECT product_variant_id AS id,
    COALESCE(SUM(quantity_delta) FILTER (WHERE type IN ('initial_stock', 'manual_adjustment', 'dispatched')), 0) AS stock,
    COALESCE(SUM(quantity_delta) FILTER (WHERE type IN ('order_reserved', 'order_cancelled', 'dispatched')), 0) AS held
  FROM inventory_ledger GROUP BY 1
)
SELECT 'stock does not match' AS problem, v.id,
  format('stock %s, ledger %s; held %s, ledger %s, open orders %s', v.quantity_available, COALESCE(l.stock, 0),
    v.reserved_quantity, COALESCE(l.held, 0), COALESCE(n.held, 0)) AS details
FROM product_variants v LEFT JOIN needed n ON n.id = v.id LEFT JOIN ledger l ON l.id = v.id
WHERE v.status <> 'inactive'
  AND NOT EXISTS (SELECT 1 FROM merchant_system_variant_projections s WHERE s.neo_variant_id = v.id)
  AND (v.reserved_quantity <> COALESCE(n.held, 0) OR v.reserved_quantity <> COALESCE(l.held, 0)
    OR v.quantity_available <> COALESCE(l.stock, 0))
UNION ALL
SELECT 'payment confirmed, order not paid', o.id, format('order %s', o.status)
FROM orders o
WHERE o.status IN ('cancelled', 'awaiting_payment', 'payment_pending')
  AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.status = 'confirmed')
UNION ALL
SELECT 'order paid, no confirmed payment', o.id,
  format('order %s, payments: %s', o.status, COALESCE((SELECT string_agg(p.status, ', ' ORDER BY p.status) FROM payments p WHERE p.order_id = o.id), 'none'))
FROM orders o
WHERE o.status IN ('paid', 'accepted', 'preparing', 'ready_for_dispatch', 'dispatched', 'in_transit', 'delivered', 'completed')
  AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id
    AND (p.status IN ('confirmed', 'partially_refunded') OR (p.status = 'refunded' AND o.status <> 'paid')))
ORDER BY 1, 2;
```

**When a row appears**

A row only says that two records disagree. It does not say which one is wrong, what caused it, or how to repair it.

- Do not edit stock, orders or payments in the database to make the row go away.
- Stay offline. Both versions would change the records you need to look at.
- Compare the stock ledger, the order, its payments and callbacks, the audit log and the payment provider's own record. Write down what happened.
- Repair it through Neo's normal reviewed actions, after a person agreed. Those need a running server, so opening again with a known row is a decision for the owner. Add the row and the reason to the list of known rows first.

**Limits**

- Neo Homes, the API and the documentation run in the same container, so they are offline too. The pause includes the build of the image. Its length on Coolify has not been measured; pick a quiet moment.
- The GitHub setting does not stop a deployment that already passed its control check. A manual deployment can also end the pause.
- Callbacks from Meta and the payment provider are only handled if the provider sends them again. Afterwards, compare the provider's payments for the time of the pause with Neo's.
- The record check does not see money that Neo has no record of. It leaves out inactive sizes and products from a connected shop system.
- Behind a connection pooler the session check shows the pooler's sessions. Check for waiting writes in the pooler as well.
- A message or callback that was being handled when a server was stopped by force is taken up again after about 30 seconds. Another one for the same order can go first, so a payment that came before a cancellation can end up refused. Look for it when you compare payments with the provider.
- A command that was on its way to a provider when a server was stopped by force can be in doubt. Follow "Deployment and rollback" in the [reliability handbook](handbook/06-reliability-safety-operations.md) for it.

### Staging environment

Use the [staging template](../platform/neo-api/deploy/coolify/staging.env.example) and set `APP_ENV=staging` explicitly. A staged deployment requires the `staging-` certification label, a maintained list of production targets that staging must refuse, and `STAGING_OPEN_ACCESS_ENABLED=true` for Neo Test. Anyone can message the staging number without enrolment. Leave both customer phone lists empty. Confirm a new sender can receive a reply and save a request. Owner sign-in and staff review still require authentication. Keep PostgreSQL, private storage, the Meta sender ID and checkout Flow, and payment callback credentials separate. Production still uses `APP_ENV=production`.

When the existing Meta account is shared, `STAGING_ACKNOWLEDGED_SHARED_WABA_ID` must match that account exactly. Always deny the production phone-number ID, and bind inbound and outbound traffic to the staging phone-number ID. Provisioning and Flow or catalogue mutations stay blocked from staging until ownership can be verified under #91.

Use test Paystack or Flutterwave credentials. Sendbox uses its [documented staging origin](https://docs.sendbox.co/api/basics), and Dojah uses its [sandbox origin](https://dojah.io/blog/testing-kyc-integration-fintech). Kwik stays on mock or manual delivery until its sandbox can be verified. Verify scoped provider credentials and callback URLs in #91 before opening ingress.

To roll back, pause staging ingress and workers, reconcile any accepted provider work, then restore the previous isolated image and its matching environment configuration as a pair. Verify the release, staging destinations and queue state before resuming.

### Checking public staging after deployment

Keep both tester lists empty. Match the public WhatsApp number to the staging sender before enabling
personal items. Check the pinned commit in Coolify alongside the manually configured release label.
Run the [staging checks](STAGING_READINESS.md) against the staging URL. Confirm that
`publicTesting.stagingOpenAccess` is true, then check the worker heartbeat and verify a real customer
reply. The two product beta flags alone cannot establish public staging access.

## WhatsApp assistant: what it remembers and sees

The models that plan, write and check a reply read this person's whole chat: both sides, every message in full, oldest first, for as
long as the messages are kept. There is no cut by number of messages, age, length or wording, so a name or a size said once, in any
words, is still there many messages later (`readConversationHistory` in `whatsapp/neo-commerce/src/conversation-history.ts`).

- **Whose chat.** Only the chat of the person being answered, only while their account is active, and only messages since that
  account was made. A new account is stamped with the time Neo stores for its first message, so messages left from an erased account
  on the same number, such as under a legal hold, are never read, however recent. For an account made before this rule, the message
  that opened it and Neo's reply are not read either.
- **Never sent.** A message withheld because it may hold a password, PIN, code or identity number, a command that saves, shows or
  forgets a reply preference, and Neo's replies to them. Replies are matched by time, so if two messages share a millisecond the
  replies to both are left out. These are masked: links, numbers of six or more digits (phones, accounts, and amounts unless a
  currency sign is joined to them, as in ₦150,000), known forms of access key, UUIDs, and any unbroken run of 20 or more mixed
  letters and digits. A bare site name such as jumia.com is kept, because that is how people say which shop they mean.
- **The limit.** One model request carries at most 200,000 tokens, and 160,000 of them are for the chat (`HISTORY_TOKEN_CEILING`).
  The rest is for instructions, the message and tool results. Tokens are counted with `gpt-tokenizer` and OpenAI's `o200k_base`
  encoding (`src/shared/model-tokens.ts`); a provider with another encoding counts a little differently. An ordinary chat reaches
  the limit at roughly 5,300 messages. Past it the newest part is sent, the model is told older messages were left out, and the log
  says so without any message text. Every finished request is counted again before it is sent, and one over the limit is not sent
  (`overRequestCeiling`; 10,000 tokens are kept free when there is a photo). The planner then plans with the latest messages. When
  something is not in what the model was given, it is told to say it cannot find it, never that it was not said.
- **A slow or failed answer.** The next try gets only the latest messages, at most 30 and 10,000 tokens, so a long chat does not
  cost the person their reply. Planning gets at most 10 seconds (`PLAN_MS`), and its retries, the shorter plan and the second look
  at a request for a person all share them. Planning, answering, checking and that second try share 26 seconds (`TURN_MODEL_MS`),
  because another worker may take the message after 30. Once they are used up no model is asked, and a call nobody waits for any
  more is stopped. Preparing a large request takes time too, so the planner, the greeting, the writer and its check look at the
  clock again right before sending (`assertInTime`) and do not send a request whose time is up. If nothing is ready in time, the
  person gets a fixed reply.
- **Size and time.** When a model was due to get the chat, the decision record keeps `history: {messages, tokens, readMs}` in
  `tool_results_json`: what was read from the chat, before masking, not the size of a request. `failed` means the chat could not
  be read, or that reading took over two seconds; the turn then goes on without it. Reading never commits, so a message whose
  database connection is lost before anything was saved is still tried again. `retry` is the size the second try got, and is there
  only if a model was asked. The first try's time is in `assistant: {failed, latencyMs}` or `conversationalReply.firstTry`. None
  of it holds words.
- **Storage at the provider.** The planner, the assistant, the writer and its check all send `store: false`. What the provider
  keeps beyond that is set by its own terms and was not checked.

The planner, which decides what a message asks for, gets the same chat, so "the other one" or a size given last month is
understood without being repeated. It is told to plan only the current message: nothing in the chat counts as a new request or as
a confirmation, and every action still goes through its own checks. Two things ask nothing more before they happen: opening a
staff case, and leaving a home search for later, which closes a question Neo had open about it. So when a plan made with the chat
asks for either, the message is planned again by itself and that plan is used. The earlier check for "leave this for later", made
while Neo is talking about a home, does not get the chat at all. When the second plan for a staff case fails or has no time left,
no case is opened: the person is told that nobody was asked, and that sending “talk to someone” asks for a person without needing
a plan. This does not cover a message that itself quotes someone else's request: that still depends on the planner reading it
correctly, as it did before.
A question the planner writes is checked against the same chat. It may not repeat a number, price or offer from it, because an old
one may no longer be right.

When planning fails on a long chat, or has not answered after half its time, a second call with only the latest messages runs
beside it and the first answer is used (`withShorterTry`). Both end within the 10 seconds planning has, or the time the turn has
left after the chat was read, and the one still running is stopped. `history.shorterPlan` in the decision record says the second
one was started. No answer that comes after that time is used. The chat is not copied into the record kept for replay, so a
replayed turn is planned without it. The planner's explanations of a plan made with the chat, and a question of its that was not
approved, are not stored either, because they can repeat old words. What the turn acts on is stored as before, and may come from
the chat: the product, size or colour to look for, a changed detail, and the reply itself.

The assistant answers chat, any message the planner failed to read, and shopping requests Neo's catalogue cannot
serve: no product named, nothing listed, or another shop (Jumia, Konga, Jiji, Temu, AliExpress, Amazon, Shein)
asked for. Pending confirmations, payments, returns and seller steps never go to it.

A JPEG, PNG or WEBP photo of up to 5 MB, with or without a caption, is sent to the model with the message. The photo
is not stored by Neo, but it does leave for OpenAI, so the privacy notice has to cover it. Photos a step is waiting
for (payment receipts, return evidence, product listings), forwarded photos and photos during a support hold are
never sent. To check: send a photo and ask "what is this?", then give your name, chat for a while and ask for it.

## Self-hosted web search (SearXNG)

Neo can search with its own [SearXNG](https://github.com/searxng/searxng) instead of a paid service.

1. Add a Coolify service from the `searxng/searxng` image, pinned to a digest, with no public domain.
2. Give it `/etc/searxng/settings.yml` with `use_default_settings: true`, a random `server.secret_key`,
   `server.limiter: false` and `search.formats: [html, json]`. The limiter can stay off only while the service is private.
3. Set `SEARXNG_URL` on the application to the service's internal address, and `WEB_LOOKUP_ENABLED=true`.
4. `WEB_SEARCH_DAILY_LIMIT_PER_PERSON` caps each person's searches in 24 hours (default 20).

Search engines often block server addresses. SearXNG then answers with no results and lists the engines under
`unresponsive_engines`, and Neo logs them. Check real queries from the server before relying on it.
