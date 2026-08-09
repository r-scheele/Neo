# WhatsApp staging end-to-end release gate

Neo does not use production customers or the production Meta target to discover whether a public release works. Every public WhatsApp release candidate must first pass this gate against an isolated, production-like staging deployment.

## What qualifies a release

Two fresh signed artifacts are mandatory for public production promotion:

1. `neo-whatsapp-staging-e2e-v2` proves the exact candidate through real staging HTTPS, Meta Graph API, encrypted Flow endpoints, webhooks, workers, queues, provider sandboxes, and outbound WhatsApp delivery.
2. `neo-whatsapp-device-e2e-v1` proves buyer, seller, Flow, Pidgin, unclear-grammar, and non-commerce journeys in the official WhatsApp client on a persistent dedicated BrowserStack phone.

Promotion independently reconstructs the shared immutable target and accepts the artifacts only when both signatures, target fields, CI provenance, and timestamps match.

The signed target binds the release label, full commit SHA, immutable container-image digest, public endpoint origin, database identity hash, provider environment, hashed Meta WABA/phone/Flow IDs, canonical Flow-asset hash, every provider/adapter/credential/callback target, runner version and source hash, GitHub repository/workflow/run/attempt/job/ref, a precommitted run UUID, and the observed timestamps. A different target is a different qualification.

Typechecking, PostgreSQL tests, model benchmarks, provider doubles, direct function calls, in-process HTTP servers, emulators, and public shared cloud phones remain useful diagnostics. They do not qualify a public release and cannot replace either signed gate.

The existing allowlisted Commerce closed beta has a separate, explicitly authorized Lab gate in [`CLOSED_BETA_LAB_RELEASE.md`](CLOSED_BETA_LAB_RELEASE.md). That path accepts only a fresh exact-main CI run and cannot authorize public access, provider activation, Homes, real-money expansion, refund, payout, or courier expansion. It does not weaken or replace this gate for public promotion.

The gate uses the same boundaries a user depends on:

1. a public HTTPS deployment running the exact candidate;
2. a separate Meta development app, test WABA, test phone, and buyer-checkout Flow;
3. Meta Graph API inspection of the real test assets and web preview;
4. encrypted, signed requests to the public Flow data endpoint;
5. a signed Meta-shaped Flow completion through the public WhatsApp webhook;
6. the deployed worker and durable inbox/outbox;
7. a real Cloud API send to the dedicated test recipient;
8. a quiet-period assertion that catches duplicate or delayed replies.

The device gate then uses the same exact candidate and signed staging artifact on one BrowserStack Custom Device Lab Android phone with a fixed test SIM, persistent WhatsApp account state, Appium automation, screenshots, and BrowserStack session logs. The public BrowserStack device pool is deliberately excluded because it cleans application/account state and cannot own Neo's dedicated WhatsApp test identity.

The official Meta workflow behind this design is documented in [WhatsApp Flows Tools](https://github.com/WhatsApp/WhatsApp-Flows-Tools), Meta's [Get Preview URL collection](https://www.postman.com/meta/whatsapp-business-platform/request/eejrb0w/get-preview-url), and the official [Cloud API SDK quickstart](https://whatsapp.github.io/WhatsApp-Nodejs-SDK/).

## Required topology

Staging is a separate system, not a flag on production:

| Boundary | Staging requirement |
|---|---|
| App | Separate Coolify application and public HTTPS host, such as `staging-api.withneo.app` |
| Database | Separate PostgreSQL database containing only staging/test records |
| Meta | Separate development app, test WABA, test phone-number ID, access token, app secret, webhook token, Flow ID, and Flow RSA key |
| Recipient | Dedicated Meta test recipient allowlisted in both Meta and `CLOSED_BETA_PHONE_NUMBERS` |
| Flow | Candidate asset uploaded to the staging Flow with its endpoint set to the staging `/webhooks/whatsapp/flows` URL |
| Payments | Test-mode credentials only; real money disabled |
| Logistics | Real sandbox/test provider endpoint; no manual/mock adapter |
| Payout/refund | Disabled |
| Worker | Production code path with durable inbox/outbox enabled |
| Attestation | Ed25519 private key available only to the protected qualification job |
| Promotion | Pinned Ed25519 public key plus expected target values sourced from deployment metadata, not from the artifact |

Never copy the production WABA, phone-number ID, Flow ID, database, callbacks, or recipients into staging. The runner requires the production IDs as deny-list inputs and refuses a match.

Meta already lists an unpublished `Neo Local Test` development app (`902208945644882`) with the WhatsApp use case. Reuse it only after its test WABA, test phone, temporary/system-user test token, webhook, RSA key, and buyer-checkout Flow are confirmed to be isolated from production. The currently configured Neo environment does not contain those test assets.

## Staging runtime

Use `APP_ENV=production` so staging exercises production security, cookies, provider selection, certification wrappers, and queue delivery. Separate it with a staging provider-evidence label and distinct origins:

```dotenv
APP_ENV=production
APPLICATION_RELEASE=neo-app@0.1.0-<candidate-commit>
PUBLIC_SITE_URL=https://staging-shop.withneo.app
APP_URL=https://staging-app.withneo.app
API_URL=https://staging-api.withneo.app
DOCS_URL=https://staging-docs.withneo.app
NEO_PARENT_SITE_URL=https://staging.withneo.app
NEO_COMMERCE_SITE_URL=https://staging-shop.withneo.app
NEO_HOMES_SITE_URL=https://staging-homes.withneo.app
NEO_LEGACY_COMMERCE_SITE_URL=https://shopwithneo.com
PROVIDER_CERTIFICATION_ENVIRONMENT=staging-lagos-1
RUN_LIVE_INTEGRATION_TESTS=true

MOCK_WHATSAPP_PROVIDER=false
MOCK_PAYMENT_PROVIDER=false
MOCK_LOGISTICS_PROVIDER=false
MOCK_AI_PROVIDER=false
MOCK_IDENTITY_PROVIDER=false
MOCK_NIN_PROVIDER=false
MOCK_UPLOAD_PROVIDER=false

WHATSAPP_DELIVERY_MODE=outbox
PAYMENT_DELIVERY_MODE=outbox
LOGISTICS_DELIVERY_MODE=outbox
AUTOMATED_COMMERCE_WRITES_ENABLED=true
CLOSED_BETA_PROVIDER_WRITES_ENABLED=true
CLOSED_BETA_PHONE_NUMBERS=<dedicated-test-recipient>
CLOSED_BETA_REAL_MONEY_ENABLED=false
CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED=false
PAYOUT_TRANSFERS_ENABLED=false
PAYMENT_REFUNDS_ENABLED=false
```

Production credentials remain only in the production secret store. Staging uses separate provider sandbox/test credentials and non-secret credential-version labels. All eight qualification capabilities (`whatsapp`, `meta_catalogue`, `payment`, `refund`, `logistics`, `object_storage`, `identity`, and `payout`) must have an exact provider, adapter version, credential version, and callback URL or explicit `null`. Disabled capabilities remain explicit targets; they are not omitted.

Record exact-target staging certification for the real sandbox/test logistics quote adapter before the journey run. The Flow deliberately does not bypass the certification wrapper; an uncertified staging courier target fails the gate instead of silently falling back to a mock quote.

## Runner inputs

Configure these only in the staging job or protected staging secret store:

```dotenv
WHATSAPP_E2E_BASE_URL=https://staging-api.withneo.app
WHATSAPP_E2E_QUALIFICATION_RUN_ID=<UUID precommitted by the protected CI coordinator>
WHATSAPP_E2E_EXPECTED_RELEASE=neo-app@0.1.0-<candidate-commit>
WHATSAPP_E2E_EXPECTED_COMMIT_SHA=<full Git commit SHA>
WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST=sha256:<immutable deployed image digest>
WHATSAPP_E2E_QUERY=<specific in-stock staging product>
WHATSAPP_E2E_EVIDENCE_PATH=artifacts/whatsapp-staging-e2e/evidence.json
WHATSAPP_E2E_RESET_TEST_CONVERSATION=true
WHATSAPP_E2E_ATTESTATION_KEY_ID=staging-release-qualification-<rotation>
WHATSAPP_E2E_ATTESTATION_PRIVATE_KEY=<protected Ed25519 PKCS8 PEM, optionally base64: encoded>

# Non-secret production identifiers used only as a deny list.
WHATSAPP_E2E_PRODUCTION_WABA_ID=
WHATSAPP_E2E_PRODUCTION_PHONE_NUMBER_ID=
WHATSAPP_E2E_PRODUCTION_FLOW_ID=
```

`WHATSAPP_E2E_QUERY` must resolve to a published, in-stock product whose seller has a pickup address that the configured real sandbox logistics provider can quote.

The job must run in GitHub Actions. The runner reads and signs `GITHUB_REPOSITORY`, `GITHUB_WORKFLOW`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_JOB`, `GITHUB_REF`, and `GITHUB_SHA`; the expected commit must equal `GITHUB_SHA`.

## Attestation key boundary

Create the Ed25519 key pair once in a controlled administrative environment:

```sh
openssl genpkey -algorithm Ed25519 -out staging-release-qualification.pem
openssl pkey -in staging-release-qualification.pem -pubout -out staging-release-qualification.pub.pem
```

Store the private key only in the protected staging-qualification environment. Pin the public key and the same non-secret key ID in the separately protected promotion environment. Do not upload the private key as an artifact or make it available to pull-request jobs. Rotate by installing a new private/public pair and key ID together; evidence signed by an old or unpinned key then fails closed.

## Run the release gate

Run inside the staging application/container so the runner can inspect the isolated staging database while every user interaction crosses the public HTTPS boundary:

```sh
npm run e2e:staging:whatsapp
```

The runner:

- rejects Neo's production hosts and any production Meta ID;
- requires a protected GitHub Actions identity, precommitted run UUID, exact full commit, and immutable image digest;
- requires the production runtime path and all provider mocks off;
- verifies `/health`, `/ready`, the exact release, and the staging environment label;
- completes the webhook verification challenge through public HTTPS;
- verifies the phone and Flow belong to the staging WABA;
- requests a current Meta web-preview URL;
- downloads the deployed Flow asset and compares it structurally with the candidate JSON;
- sends and decrypts a signed `ping`;
- creates only a dedicated staging buyer/session checkpoint;
- drives `INIT` and every required data-exchange screen through public HTTPS until `REVIEW`;
- validates every returned screen and data field against the candidate Flow asset;
- calls the real sandbox logistics quote endpoint through the deployed app;
- submits the Flow completion through the public WhatsApp webhook;
- waits for one completed real Meta outbound send with `Pay Now`, `Edit Checkout`, and `Cancel`;
- waits ten more seconds and fails if a delayed or duplicate reply appears;
- proves that no order, payment, shipment, refund, payout, or inventory reservation was created;
- signs the complete versioned evidence envelope with Ed25519, reports its SHA-256 digest, and writes it with owner-only file permissions.

The last two assertions are the regression gate for the duplicate/delayed conversation failure seen on physical devices.

## Promote the exact candidate

The evidence is valid for at most 24 hours. The promotion job must reconstruct the trusted target from the immutable deployment manifest, protected environment configuration, candidate checkout, and CI run metadata. It must not copy expected values from `evidence.json`.

Configure the verifier with:

```dotenv
WHATSAPP_E2E_EVIDENCE_PATH=artifacts/whatsapp-staging-e2e/evidence.json
WHATSAPP_E2E_ATTESTATION_KEY_ID=staging-release-qualification-<rotation>
WHATSAPP_E2E_ATTESTATION_PUBLIC_KEY=<pinned Ed25519 SPKI PEM, optionally base64: encoded>
WHATSAPP_E2E_EXPECTED_QUALIFICATION_RUN_ID=<the UUID precommitted before qualification>
WHATSAPP_E2E_EXPECTED_NOT_BEFORE=<canonical ISO time recorded before qualification started>

APPLICATION_RELEASE=neo-app@0.1.0-<candidate-commit>
WHATSAPP_E2E_EXPECTED_COMMIT_SHA=<full Git commit SHA>
WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST=sha256:<immutable image digest selected for promotion>
WHATSAPP_E2E_EXPECTED_BASE_URL=https://staging-api.withneo.app
WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256=<approved staging database identity hash>
WHATSAPP_E2E_EXPECTED_PROVIDER_ENVIRONMENT=staging-lagos-1

WHATSAPP_E2E_EXPECTED_WABA_ID=<approved staging WABA ID>
WHATSAPP_E2E_EXPECTED_PHONE_NUMBER_ID=<approved staging phone-number ID>
WHATSAPP_E2E_EXPECTED_FLOW_ID=<approved staging Flow ID>
WHATSAPP_E2E_EXPECTED_FLOW_ASSET_SHA256=<canonical candidate Flow JSON hash>
WHATSAPP_E2E_EXPECTED_PROVIDER_TARGETS_JSON=<exact eight-target JSON from the approved deployment manifest>
WHATSAPP_E2E_EXPECTED_RUNNER_SOURCE_SHA256=<SHA-256 of the immutable candidate runner source>

WHATSAPP_E2E_EXPECTED_CI_REPOSITORY=<approved owner/repository>
WHATSAPP_E2E_EXPECTED_CI_WORKFLOW=<protected qualification workflow name>
WHATSAPP_E2E_EXPECTED_CI_RUN_ID=<qualification GitHub run ID>
WHATSAPP_E2E_EXPECTED_CI_RUN_ATTEMPT=<qualification attempt>
WHATSAPP_E2E_EXPECTED_CI_JOB=<protected qualification job ID>
WHATSAPP_E2E_EXPECTED_CI_REF=<approved full Git ref>

WHATSAPP_DEVICE_E2E_EVIDENCE_PATH=artifacts/whatsapp-device-e2e/evidence.json
WHATSAPP_DEVICE_E2E_STAGING_EVIDENCE_PATH=artifacts/whatsapp-staging-e2e/evidence.json
WHATSAPP_DEVICE_E2E_ATTESTATION_KEY_ID=<pinned device qualification key rotation>
WHATSAPP_DEVICE_E2E_ATTESTATION_PUBLIC_KEY=<pinned device Ed25519 SPKI PEM>
WHATSAPP_DEVICE_E2E_EXPECTED_QUALIFICATION_RUN_ID=<precommitted device run UUID>
WHATSAPP_DEVICE_E2E_EXPECTED_NOT_BEFORE=<canonical time recorded before the device run>
WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA=<same full candidate commit>
WHATSAPP_DEVICE_E2E_EXPECTED_IMAGE_DIGEST=<same immutable image digest>
WHATSAPP_DEVICE_E2E_EXPECTED_BASE_URL=<same staging HTTPS origin>
WHATSAPP_DEVICE_E2E_EXPECTED_CI_REPOSITORY=<approved owner/repository>
WHATSAPP_DEVICE_E2E_EXPECTED_CI_WORKFLOW=WhatsApp BrowserStack Device Qualification
WHATSAPP_DEVICE_E2E_EXPECTED_CI_RUN_ID=<device qualification GitHub run ID>
WHATSAPP_DEVICE_E2E_EXPECTED_CI_RUN_ATTEMPT=<device qualification attempt>
WHATSAPP_DEVICE_E2E_EXPECTED_CI_JOB=qualify-whatsapp-device
WHATSAPP_DEVICE_E2E_EXPECTED_CI_REF=<approved full Git ref>
```

Then run:

```sh
npm run e2e:staging:verify-evidence
npm run e2e:device:verify-evidence
```

Verification is offline and performs no provider calls. It rejects unknown or missing fields, unsigned or forged envelopes, unpinned keys, evidence from another or earlier run, evidence predating the precommitted window, future or expired timestamps, weakened success/safety assertions, incomplete provider targets, and any mismatch in the exact trusted target. The CI coordinator must never reuse a qualification UUID.

Archive the signed evidence as a protected deployment artifact. Production must promote the same immutable image/commit that produced it. Rebuilding from a later branch head, changing an endpoint, database, Meta target, Flow asset, runner, CI identity, provider target/credential label, or letting the evidence expire requires a new staging deployment and a new precommitted run.

Both verifiers are necessary but do not by themselves deploy anything. The production workflow makes both successful verifications blocking dependencies of immutable-image authorization; a local run, emulator result, public shared-device run, or manually uploaded JSON cannot authorize promotion.

## BrowserStack dedicated-device release gate

Use BrowserStack **Custom Device Lab**, not the shared public device pool. The protected device must be real Android hardware assigned only to Neo and must provide:

- a fixed Nigerian test SIM capable of SMS and voice OTP, or BrowserStack approval to install Neo's dedicated SIM;
- a stable device UDID exposed by the dedicated-device API;
- the official `com.whatsapp` or `com.whatsapp.w4b` package from Google Play;
- persistent app and account data between Appium and App Live sessions;
- App Automate, App Live, screenshots, video, Appium logs, and device logs;
- public internet access to the isolated staging HTTPS host;
- no personal account, production recipient, production Meta asset, or production provider credential.

BrowserStack documents these boundaries in [Custom Device Lab](https://www.browserstack.com/custom-device-lab), [app persistence](https://www.browserstack.com/docs/custom-device-lab/custom-device-lab-features/app-persistence), the [dedicated-device API](https://www.browserstack.com/docs/private-devices/api-reference/app-automate), and [preinstalled application sessions](https://www.browserstack.com/docs/private-devices/app-automate/start-sessions-with-bundle-id).

Configure the protected `staging-device-qualification` GitHub environment after BrowserStack supplies the device:

```dotenv
BROWSERSTACK_USERNAME=<protected BrowserStack automation user>
BROWSERSTACK_ACCESS_KEY=<protected BrowserStack access key>
BROWSERSTACK_DEVICE_ID=<dedicated device UDID>
BROWSERSTACK_DEVICE_NAME=<exact dedicated device name>
BROWSERSTACK_DEVICE_OS_VERSION=<exact Android version>
BROWSERSTACK_DEVICE_SIM_PHONE=<dedicated +234 test number>
BROWSERSTACK_DEVICE_PERSISTENCE_CONFIRMED=true
BROWSERSTACK_WHATSAPP_APP_PACKAGE=com.whatsapp.w4b
BROWSERSTACK_WHATSAPP_APP_ACTIVITY=<observed official main activity>
BROWSERSTACK_WHATSAPP_APP_VERSION=<observed installed version>
BROWSERSTACK_APPIUM_VERSION=3.3.0

WHATSAPP_DEVICE_E2E_NEO_PHONE=<isolated staging test sender number>
WHATSAPP_DEVICE_E2E_ATTESTATION_KEY_ID=<device qualification key rotation>
WHATSAPP_DEVICE_E2E_ATTESTATION_PRIVATE_KEY=<protected Ed25519 PKCS8 PEM>
```

The workflow also receives the exact successful backend qualification run ID, release, commit, image digest, staging base URL, and a new precommitted device qualification UUID. Run `.github/workflows/browserstack-whatsapp-device-qualification.yml`; it downloads the fixed backend artifact, verifies the dedicated device and SIM through BrowserStack's API, starts the preinstalled official client with `noReset`, drives the versioned scenarios in `assets/whatsapp-device-e2e/scenarios.json`, captures a screenshot at every stage, proves there was no generic WhatsApp error and no order/payment/shipment/reservation, and uploads `neo-whatsapp-device-e2e-v1`.

Do not store an OTP in the repository, CI, screenshots, logs, or evidence. Initial WhatsApp terms acceptance and OTP registration remain a controlled account-owner ceremony. After that one-time setup, app/account persistence makes routine release automation unattended.

The local `Neo_WhatsApp_API_35` AVD remains useful for Appium selector development, network diagnostics, and reproducing Android layout behavior. WhatsApp rejected it as a reliable account host, so it is not a release client and cannot produce promotion evidence. Apple's iOS Simulator cannot install the App Store WhatsApp client and is also not a substitute.

The first real device run is blocked until BrowserStack provisions Custom Device Lab access and the fixed-SIM phone. This provisioning state never weakens the release gate: while it is pending, Neo can run backend staging qualification but cannot authorize a WhatsApp release for production.
