# WhatsApp staging end-to-end release gate

Neo does not use production customers or the production Meta target to discover whether a public release works. Every public WhatsApp release candidate must first pass this gate against an isolated, production-like staging deployment.

## What qualifies a release

Two fresh signed artifacts are mandatory for public production promotion:

1. `neo-whatsapp-staging-e2e-v2` proves the exact candidate through real staging HTTPS, Meta Graph API, encrypted Flow endpoints, webhooks, workers, queues, provider sandboxes, and outbound WhatsApp delivery.
2. `neo-whatsapp-device-e2e-v2` proves buyer, seller, Flow, Pidgin, unclear-grammar, and non-commerce journeys in the official WhatsApp client on an owner-approved physical Android connected to a protected self-hosted runner.

Promotion independently reconstructs the shared immutable target and accepts the artifacts only when both signatures, target fields, CI provenance, and timestamps match.

The signed target binds the release label, full commit SHA, immutable container-image digest, public endpoint origin, database identity hash, provider environment, hashed Meta WABA/phone/Flow IDs, canonical Flow-asset hash, every provider/adapter/credential/callback target, runner version and source hash, GitHub repository/workflow/run/attempt/job/ref, a precommitted run UUID, and the observed timestamps. A different target is a different qualification.

Typechecking, PostgreSQL tests, model benchmarks, provider doubles, direct function calls, in-process HTTP servers, emulators, and public shared cloud phones remain useful diagnostics. They do not qualify a public release and cannot replace either signed gate.

The existing allowlisted Commerce closed beta has a separate, explicitly authorized Lab gate in [`CLOSED_BETA_LAB_RELEASE.md`](CLOSED_BETA_LAB_RELEASE.md). That path accepts only a fresh exact-main CI run and cannot authorize public access, provider activation, Homes, real-money expansion, refund, payout, or courier expansion. It does not weaken or replace this gate for public promotion.

The gate uses the same boundaries a user depends on:

1. a public HTTPS deployment running the exact candidate;
2. a test Meta phone and buyer-checkout Flow, preferably on a separate app and WABA;
3. Meta Graph API inspection of the real test assets and web preview;
4. encrypted, signed requests to the public Flow data endpoint;
5. a signed Meta-shaped Flow completion through the public WhatsApp webhook;
6. the deployed worker and durable inbox/outbox;
7. a real Cloud API send to the dedicated test recipient;
8. a quiet-period assertion that catches duplicate or delayed replies.

The device gate then uses the same exact candidate and signed staging artifact on one owner-approved physical Android with its normal WhatsApp state preserved, a confirmed Nigerian test SIM, USB/ADB, loopback Appium automation, and signed screenshots/transcript digests. The phone may already be in ordinary use: qualification never factory-resets it, clears WhatsApp, uninstalls an app, or requires a separate Android profile.

The official Meta workflow behind this design is documented in [WhatsApp Flows Tools](https://github.com/WhatsApp/WhatsApp-Flows-Tools), Meta's [Get Preview URL collection](https://www.postman.com/meta/whatsapp-business-platform/request/eejrb0w/get-preview-url), and the official [Cloud API SDK quickstart](https://whatsapp.github.io/WhatsApp-Nodejs-SDK/).

## Required topology

Staging is a separate system, not a flag on production:

| Boundary | Staging requirement |
|---|---|
| App | Separate Coolify application and public HTTPS host, such as `staging-api.withneo.app` |
| Database | Separate PostgreSQL database containing only staging/test records |
| Meta | Staging phone-number ID, scoped access token, webhook token, Flow ID and Flow RSA key. Use a separate app and WABA or acknowledge the exact shared WABA. |
| Recipient | Neo Test is open to every sender under #1012 ([settings, deploy, checks and rollback](RUNBOOK.md#neo-test-is-open-to-everyone-standing-direction)). The release-gate journey still uses an owner-controlled recipient. For a build before #1012: Owner-controlled Meta test recipient allowlisted in both Meta and `CLOSED_BETA_PHONE_NUMBERS`. Before Meta certification is recorded, staging still sends WhatsApp replies to recipients on `STAGING_ALLOWED_RECIPIENT_PHONES` that the route's beta access policy allows (Commerce: `CLOSED_BETA_PHONE_NUMBERS`, enrollments or open beta; Homes: its own beta settings). No other staging provider effect has this tester lane, and the staging allowlist always applies unless `STAGING_OPEN_ACCESS_ENABLED=true`, which opens replies, checkout writes and programme messages to any sender. |
| Flow | Candidate asset uploaded to the staging Flow with its endpoint set to the staging `/webhooks/whatsapp/flows` URL |
| Payments | Test-mode credentials only; real money disabled |
| Logistics | A certified sandbox endpoint for promotion. Manual logistics can produce diagnostics only. |
| Payout/refund | Disabled |
| Worker | Production code path with durable inbox/outbox enabled |
| Attestation | Ed25519 private key available only to the protected qualification job |
| Promotion | Pinned Ed25519 public key plus expected target values sourced from deployment metadata, not from the artifact |

Never copy the production WABA, phone-number ID, Flow ID, database, callbacks, or recipients into staging. The runner requires the production IDs as deny-list inputs and refuses a match.

Meta already lists an unpublished `Neo Local Test` development app (`902208945644882`) with the WhatsApp use case. Reuse it only after its test WABA, test phone, temporary/system-user test token, webhook, RSA key, and buyer-checkout Flow are confirmed to be isolated from production. The currently configured Neo environment does not contain those test assets.

## Staging runtime

Use `APP_ENV=staging` to apply deployed security and enforce staging isolation. Use a `staging-` certification label and distinct origins:

```dotenv
APP_ENV=staging
APPLICATION_RELEASE=neo-app@0.1.0-<candidate-commit>
PUBLIC_SITE_URL=https://staging-shop.withneo.app
APP_URL=https://staging-app.withneo.app
API_URL=https://staging-api.withneo.app
DOCS_URL=https://staging-docs.withneo.app
NEO_PARENT_SITE_URL=https://staging.withneo.app
NEO_COMMERCE_SITE_URL=https://staging-shop.withneo.app
NEO_HOMES_SITE_URL=https://staging-homes.withneo.app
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

Record exact-target staging certification for the sandbox logistics quote adapter before the journey. The runner checks the deployed certification and requires the Flow review’s observed quote provider to match it before signing promotion evidence. The protected provider targets use the staging WhatsApp route target printed by the provider certification plan, including the active credential version.

## Runner inputs

Configure these only in the staging job or protected staging secret store:

```dotenv
WHATSAPP_E2E_BASE_URL=https://staging-api.withneo.app
WHATSAPP_E2E_QUALIFICATION_RUN_ID=<UUID precommitted by the protected CI coordinator>
WHATSAPP_E2E_EXPECTED_RELEASE=neo-app@0.1.0-<candidate-commit>
WHATSAPP_E2E_EXPECTED_COMMIT_SHA=<full Git commit SHA>
WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST=sha256:<immutable deployed image digest>
WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256=<approved staging database identity hash>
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

In the protected `staging-qualification` environment, set `QUALIFICATION_STAGING_DATABASE_TARGET_SHA256` to the approved database identity hash for the runner. The hash binds the configured hostname and port to PostgreSQL’s current database and schema. The runner checks it before resetting the staging tester conversation. The Android runner checks the same identity against the signed staging artifact before starting a device session.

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
- requires the staging runtime, exact provider targets and provider mocks off for checkout qualification;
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
WHATSAPP_DEVICE_E2E_EXPECTED_CI_WORKFLOW=WhatsApp Physical Android Device Qualification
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

## Owner-held physical Android release gate

Use an owner-approved physical Android connected by USB to a protected GitHub Actions self-hosted runner labelled `neo-whatsapp-device`. The phone can remain in normal use and does not need a factory reset. Before a run:

- enable Developer options and USB debugging, connect the phone by USB, and accept only the qualification runner's ADB key;
- keep the existing official `com.whatsapp` or `com.whatsapp.w4b` installation and authenticated account; the runner uses Appium `noReset` and never clears app data;
- confirm that the installed Nigerian SIM is the allowlisted Meta staging recipient and can receive SMS or voice OTP if WhatsApp itself requests account recovery;
- enable Do Not Disturb, hide notification previews, close overlays, and open only the isolated Neo staging chat so screenshots contain no unrelated personal data;
- keep the phone unlocked, charging, and online for the bounded run;
- never place a production Meta asset, provider credential, OTP, PIN, or payment credential in device evidence.

The self-hosted runner needs Node 24, Android platform tools, Appium, and the UiAutomator2 driver. One-time host setup is:

```sh
brew install android-platform-tools
npm install --global appium
appium driver install uiautomator2
adb devices -l
```

Register that host as a repository self-hosted runner with the custom `neo-whatsapp-device` label and restrict it to the protected qualification workflow. Do not run untrusted pull-request code on it.

Configure the protected `staging-device-qualification` GitHub environment after reading the connected phone's exact values with ADB:

```dotenv
ANDROID_DEVICE_ADB_PATH=adb
ANDROID_DEVICE_SERIAL=<protected value from adb devices>
ANDROID_DEVICE_MANUFACTURER=<exact ro.product.manufacturer>
ANDROID_DEVICE_NAME=<exact ro.product.model>
ANDROID_DEVICE_OS_VERSION=<exact ro.build.version.release>
ANDROID_DEVICE_SIM_PHONE=<protected owner-controlled +234 test number>
ANDROID_DEVICE_SIM_OWNERSHIP_CONFIRMED=true
ANDROID_DEVICE_OWNER_APPROVED=true
ANDROID_DEVICE_PERSONAL_DATA_PROTECTED=true
ANDROID_DEVICE_WHATSAPP_APP_PACKAGE=com.whatsapp.w4b
ANDROID_DEVICE_WHATSAPP_APP_ACTIVITY=<observed official main activity>
ANDROID_DEVICE_WHATSAPP_APP_VERSION=<observed installed versionName>

WHATSAPP_DEVICE_E2E_NEO_PHONE=<isolated staging test sender number>
WHATSAPP_DEVICE_E2E_ATTESTATION_KEY_ID=<device qualification key rotation>
WHATSAPP_DEVICE_E2E_ATTESTATION_PRIVATE_KEY=<protected Ed25519 PKCS8 PEM>
```

The workflow also receives the exact successful backend qualification run ID, release, commit, image digest, staging base URL, and a new precommitted device qualification UUID. Run `.github/workflows/physical-android-whatsapp-device-qualification.yml`; it verifies the protected USB device serial and physical-device properties through ADB, rejects QEMU/ranchu/goldfish emulators, confirms the exact official WhatsApp package/version, starts a loopback Appium session with `noReset`, drives the versioned scenarios in `assets/whatsapp-device-e2e/scenarios.json`, captures a screenshot at every stage, proves there was no generic WhatsApp error and no order/payment/shipment/reservation, and uploads `neo-whatsapp-device-e2e-v2`.

Do not store an OTP in the repository, CI, screenshots, logs, or evidence. WhatsApp terms acceptance, registration, recovery, and any OTP remain controlled account-owner ceremonies performed directly on the phone. Routine qualification preserves the existing app/account state and does not require another registration.

The local `Neo_WhatsApp_API_35` AVD remains useful for Appium selector development, network diagnostics, and reproducing Android layout behavior. WhatsApp rejected it as a reliable account host, so it is not a release client and cannot produce promotion evidence. Apple's iOS Simulator cannot install the App Store WhatsApp client and is also not a substitute.

The first real-device run requires the approved phone to be connected to the protected self-hosted runner, its exact ADB/app values recorded in the protected environment, and a successful signed backend staging artifact for the same candidate. Until those conditions are present, Neo can run diagnostics but cannot authorize a public WhatsApp release.


### Manual logistics and shared Meta accounts

Manual logistics qualification signs diagnostic evidence for the staging signed-message receipt and one Meta-accepted reply to the approved tester. Quote, checkout review and checkout completion remain unproved. Promotion requires the certified sandbox endpoint evidence and rejects this diagnostic artifact.

A shared WABA requires the exact `STAGING_ACKNOWLEDGED_SHARED_WABA_ID`. The staging phone and Flow IDs must still differ from production, and the protected promotion job needs the production IDs for comparison. For device qualification, configure the pinned backend attestation key ID and public key, and use the dialable number Meta reports for the attested staging phone ID.

### Customer conversation controls

Keep `STAGING_PRIVATE_TURNS_ENABLED=false` until isolation is verified. This switch is independent of private shopping saves. Enable it on Neo Test with `STAGING_OPEN_ACCESS_ENABLED=true` and both tester lists empty. Only closed staging needs a common tester on both lists. It grants no notification consent, provider access or spending permission. Verify startup refusal with `node --import tsx --test test/staging-env.test.ts` in the API workspace. To roll back private turns, set `STAGING_PRIVATE_TURNS_ENABLED=false` and unset both `STAGING_PRIVATE_HOMES_ROUTE` and `STAGING_REMINDER_ZERO_CHARGE` before restarting. Leaving either value set prevents startup. Keep public access enabled.

### Check a reminder change from activity

Confirm “Remind me in 30 minutes to drink water.” Ask “Show me everything I’m tracking.”
Check that the reminder appears in your activity. Send “Change that reminder to five minutes.”
With one scheduled, one-time reminder, check that Neo shows the revised time for review.
The original time must stay unchanged until the owner confirms again. Check that the same
reminder now has the new time, five minutes from the new review. Confirm before the original is due. With two active reminders, expect a choice instead of an edit.
If WhatsApp delivery is unavailable, the review and saved reply must say so.

### Private shopping requests on staging

Keep `STAGING_SAVED_REQUESTS_ENABLED` off until the staging isolation checks above pass. Under the [standing direction](RUNBOOK.md#neo-test-is-open-to-everyone-standing-direction), Neo Test enables private saves with open access on and both tester lists empty, once the #1012 build is deployed. A build before #1012 rejects that: it needs open access off and the buyer on both `CLOSED_BETA_PHONE_NUMBERS` and `STAGING_ALLOWED_RECIPIENT_PHONES`.

Use a signed search from a new sender that has no results. Confirm the private request and check it survives a worker restart. Verify that a different sender cannot read or change it. Saving alone grants no notification permission. Turn the switch off and restart to stop new saves without removing existing requests.

### Private item match alerts

Saving a request does not turn on alerts, and open access does not authorise paid alerts. On a build before #1012, the restricted worker needs private saves and personal items enabled, open access off, and a buyer on both tester lists; check the deployed build's rule before relying on it. It also needs an explicit cost decision for one Commerce number. The normal startup path supplies no such decision, so these switches alone cannot start sends.

Use mocks to check a confirmed alert against an approved listing. Only a current public listing link may leave the worker. Verify STOP and link withdrawal before dispatch, a wrong recipient receipt, a repeated receipt, and an unrelated queued notification. A missing certified route, current approved marketing template, known NGN price or spending permission must prevent delivery. A held alert may stay in history. Do not assume it will be retried.

To stop this path, remove the route cost decision and restart the workers. Keep existing requests, consent records and delivery history.

No spending policy for these alerts was supplied. Keep the cost decision absent. The general operating budget returns `unlimited` when no limit applies, and a soft threshold only warns. Neither authorizes a paid alert. A rate estimates the price and delivery receipts update accounting. Neither reserves funds.

Before enabling sends, obtain approval for the staging Commerce route and testers, the paying participant or workspace, the Meta WhatsApp marketing category for item matches, a hard amount in NGN minor units, its UTC day or month period, effective time, expiry or revocation rules, and who can revoke permission. Require a current verified rate and provider certification. Bind the listing link to the same served site and route as private offers. Keep the generic dispatch switch off.

A real budget integration needs an atomic reservation for the delivery and attempt before sending, with settlement or release on the outcome and reconciliation for uncertain receipts. The availability check runs before an attempt exists and must never reserve money. Until those controls and approvals exist, leave the worker off. Revocation before the final check blocks the send. It cannot recall a request already handed to the provider.

## Browser sign-in by WhatsApp

Use a signed Meta test delivery and a captured sender. Check that only direct text starting with
`Sign in to Neo:` on the configured Commerce route reaches the sign-in service. The service checks
the signed request, sender, tenant, route and purpose before issuing a private link.
A browser start alone must leave both challenge tables unchanged. Try concurrent starts for the
same number in two browsers. Only the matching inbound message should issue a link, and a later
browser start must leave it usable. Check that an older pending message cannot replace it after
cooldown. Test both paths with `test/whatsapp-sign-in.test.ts` and `test/staging-personal-items.test.ts`.
After rollout, restart any unsent request that contains only the old identifier.
Forwarded requests, malformed attempts and disabled sign-in must leave no chat work or stored reply. If sending
fails, start again in the browser. Never copy the proof or link into logs or test evidence.

Run `node --import tsx --test test/staging-signin-inbound.test.ts` in `platform/neo-api` against an
isolated test database. Include an ordinary message in the same batch and check it still reaches chat.

For private property watches, leave `STAGING_PRIVATE_HOMES_ROUTE` empty until the operator verifies the catalogue.
On single-number public staging, verify that the isolated database owns the existing `neo-homes` catalogue
used for Commerce searches. Startup requires `HOMES_ENABLED=false` for this mapping. With public access, private turns and saved requests
enabled, set `STAGING_PRIVATE_HOMES_ROUTE` to a JSON object with `catalogue` set to `"local"`,
`tenantId` set to `"neo"`, `homesTenantId` set to `"neo-homes"` and the exact `routeId`, `accountId` and
`addressId` of the sole Commerce sender. Use the existing default route or one configured Commerce route.
This mapping permits draft searches and manual checks. It adds no number, provider permission or automatic
alerts: alerts also need a delivery qualification (see “Property watch sweep and alerts” in `RUNBOOK.md`).
Unset the mapping and restart to disable private property writes.

For a separate Homes number, set the same variable to a JSON object with exactly `routeId`, `tenantId`, `accountId`, `addressId` and `homesTenantId`.
The first four must match the approved Commerce route, tenant, WhatsApp business account and phone number ID and the last must match an enabled staging Homes tenant
in `WHATSAPP_NUMBER_ROUTES`. An invalid mapping fails startup. Removing the mapping disables private property writes.

A property watch can start or resume only from a stored WhatsApp message matching the verified Commerce sender,
tenant, route and reply. A later STOP takes precedence even if notifications were restarted. Without approved
delivery, customers can check saved searches manually. The local simulation sends no messages.

After **Nearby areas**, ask “Okay, do you have my interest registered? And you message me when it becomes available”.
Check again with an hour-old saved search. The reply should identify the draft and say alerts are off.
Only a matching Meta receipt on the mapped staging route with delivery available can offer the next step.
After STOP or “Stop apartment alerts”, ask “Any updates on the apartment?” then “Are you watching for me?”
Check that the search stays saved with alerts off. A temporary pause should show as paused.
A generic question uses at most 16 previous turns and cannot cross a topic change.
Run `node --import tsx --test test/property-interest.test.ts` to check these cases.
Asking about interest does not grant permission. Test this locally with
`node --import tsx --test --test-name-pattern='signed rental interest' test/open-staging-customers.test.ts` from `platform/neo-api`.

After a saved search, send “Let’s come back to this apartment search later”, or the same thing in your own words. Neo says the search is still saved and names it.
It shows no “Check now” button and changes nothing. “Any updates on the apartment?” checks the listings again later. If alerts are on, Neo says so and how to pause them.
Send it also while Neo is asking for home details, after “Edit search” and after “Replace search” or “Keep search” is offered. Neo does not repeat its question, and names no search while it is asking about another home.

With a saved search, say what you want instead in your own words: “Lekki is too far from my office, try Yaba” or “I think 900k is too small, let's do 1.2 million”.
Neo shows the changed search with **Confirm change** and **Keep old search**, and changes nothing before you choose. “And three bedrooms please” then adds to that change. “Yaba or Surulere will do” gets “I can only check one area at a time”.
Do it also while Neo offers **Replace search** and **Keep search**. Say which home you mean: “the new one can go up to 2.5m” or “for the saved one, three bedrooms”. If Neo cannot tell, it asks “Which home do you mean” with **The new one** and **My saved search**. Either one shows your change for that home.
The AI model works these values out from your words. Check them in the review before you confirm, and report a wrong one with the message you sent.

Give the details of a home in any order and over several messages: “I need an apartment”, **Rent**, “Apartment for Ilorin, two bedroom, 500k per annum”.
Neo asks only for what is missing, for example “So far I have: two bedroom flat, Abuja. What yearly rent limit should I check?”.
The details wait with that question for a day. Nothing is saved until the area, type and rent are there, and the saved search starts as a draft with no alerts.
“I meant Ilorin” or “Change the area to Ilorin” corrects that home, also when another search is saved, and “don’t save this” drops the details.
After “The flat in No 5 Allen Avenue was 3m” Neo says it can’t search by exact address, keeps what you gave before and asks its question again.
“500k” or “Ilorin” alone counts only while the question is Neo’s last message, or as a reply to it, and only when the message says nothing else.
So “Increase the second budget by ₦10,000” after two shopping budgets, “Samsung 500k”, “Pay Ojo 50k” and “Thanks, Ojo” never become home details. Neither does “I need 2 beds, 100k” after another topic; right after the home question “2 bed” is an answer.
After another topic, name the home again (“two bedroom flat, 900k per annum”): Neo still has the area. A home in another area (“a duplex in Ojo”) is another home and starts again.
When a message may be about something else, such as “Lekki, 900k” after Abuja was given, “the house rent is 500k” or “My friend has an apartment in Ikeja for 3m”, Neo asks
“Should I look for this: two bedroom flat, Lekki, up to ₦900,000 a year?”. **Yes** uses exactly that. **No** keeps the home that was waiting. A detail or a correction instead of an answer, such as “1m” or “Change the area to Ikeja”, changes the home on offer, and Neo asks again.

Neo takes a name as the area when it is a known place (`nigerian-places.ts`) or the message says so (“in Zanguwa”). “Bodija, Ibadan” is one area. For another name beside a home
(“two bedroom flat for Zanguwa”) it asks “Is “Zanguwa” the area?”, and uses it only after **Yes**, tapped or typed. An unknown name on its own goes to the normal assistant.
Neo also says when it cannot use a must-have, a monthly rent, two areas (“Yaba or Surulere”) or two amounts.
With a saved search, details of another home add up the same way, and the saved search changes only after “Replace search”. An active watch is never changed this way.
After “Edit search”, one or two details such as “650k” or “Abuja, 3 bedroom” offer only that change, for “Confirm change”.

With a saved search, send “Change the area to Lekki”. “Change my search to a flat in Lekki for ₦5m per year”, “Actually in Lekki” and “I meant Lekki” work the same way.
Neo shows the new search and asks for “Confirm change” or “Keep old search”. Check that nothing changes before the answer, and that the
home type, rent limit and preference stay unless the message changed them. Neo names any part it did not use.
A draft stays without alerts, an active search keeps its alerts only while permission and delivery still hold, and a paused one stays paused.
A confirmed change ends an open alert question about the old search; choose “Notify me” again. The change also works after “Edit search”.
“Change my budget to ₦200k” after another subject, such as a phone, is not about the rent, even after “Edit search”.
If you change the rent while Neo is asking for the move-in date, Neo asks for the date again.

Reply to (quote) an older message to check that it never decides for a newer one. Ask for a ₦2.5m rent, then ₦2m, and send “Confirm rent” as a reply
to the ₦2.5m question: nothing changes, and Neo shows the ₦2m question again. The same holds for “Confirm change”, “Replace search” and “Allow alerts”.
After replacing a Karsana search with Jabi, “Change my apartment budget to ₦2.5m” as a reply to the old Karsana message gets “Which home search do you mean?”.
This holds even when Neo asked the same question twice: only a reply to the newest one counts. “Cancel property watch”, pausing, resuming and “Notify me”
as a reply to an older home message, or to a match alert, change nothing either. Neither does a reply to a preview of another area or home. Buttons, messages without a quote, replies to the open question and STOP work as before.
The answer expires after 15 minutes. After another topic, name the home (“Change my apartment area to Lekki”).
Must-haves and move-in dates cannot be changed this way on the Commerce number yet.

“Let me know when you find one” follows the last rental details, including a guided Rent reply,
only when that message updated this search version on the same account and route within 15 minutes.
“Stop monitoring the apartment” pauses a single active watch or cancels a pending watch confirmation
and keeps the draft. Other notification permissions stay unchanged. With multiple searches or a
location-qualified stop, nothing changes. Say “Show me everything I’m tracking” to review the searches.
Without a mapping neither request can change a search.

Start “I want to sell my phone” before each of these checks. “New 3 bedroom flat in Wuse
under 2m” and “New 3 bedroom flat in Wuse, budget 2,000,000” should preview rentals with
a ₦2 million yearly limit. “New 2 bedroom flat for rent in Wuse” should ask whether the
sender wants to rent or offer the flat. Verify no listing, search or alert was created.

Tap **Nearby areas** or type it after rental results. The reply asks for an area or city.
Within 15 minutes on the same route, ask “Is there any area listed in abuja?” Check an empty
catalogue, then one with published rentals outside the budget and one with a matching rental
labelled “Wuse, Abuja”. Only the last should name Wuse. The preview checks up to 100 eligible
rentals in ascending rent order and uses explicit public location labels. Try “Abuja”, “What areas do you have in Abuja?”,
“Wuse”, “Try Wuse instead” and “What about Wuse?” without tapping again. Up to six consecutive
area replies share the original 15-minute window. A seventh needs a new prompt.
A bare name must match a public location label. With an empty catalogue, an ambiguous
single word can prompt a clarification. “Data”, “Bye” and product names must stay outside
rental search. Check “Wuse 2, Abuja” against the same limits and exclude “No 5, Gwarinpa, Abuja”.
Ask for updates again to verify the original area,
bedrooms, yearly budget and preferences. A draft stays a draft and no alerts start.

Leave both `STAGING_REMINDER_ZERO_CHARGE` and `STAGING_REMINDER_BUDGET_APPROVAL` empty to keep reminder delivery off. Only after confirming zero cost for
the account and permitted use, record the exact `routeId`, `accountId`, `phoneNumberId`, `verifiedAt` and
`expiresAt` as a JSON object. Use UTC timestamps with seconds or milliseconds ending in Z, at most seven days apart. The enabled primary
Commerce route must match. Clear the setting and restart web and worker to withdraw approval. It cannot add
recipients, enable paid templates or override consent, certification or the customer service window.

Reminder delivery requires private turns, task wakes, certification, the customer’s permission and an open
24-hour service window. Public access alone never authorizes spending. Closed staging also requires both
tester lists for paid reminders.

The zero-charge path requires a current service rate of zero at preparation and again before transport.
A paid approval cannot substitute for zero-charge verification. Paid reminders require a positive price
at preview, reservation and the final check. If the price falls to zero after reservation, the worker
releases the unused hold without sending. If item alerts and reminders use different routes, reminders
stay off and ordinary chat and item alerts keep their own settings.

For paid service messages only, set `NEO_WHATSAPP_ACCOUNT_TIMEZONE` and supply the exact staging approval
already recorded by the paying workspace’s billing manager through `recordReminderBudget`. Configuration
alone grants nothing. No cap or payer is assumed. This does not permit a paid template outside the window.

The availability check reserves nothing. The worker reserves the estimated kobo once per delivery attempt,
then checks the current rate, live approval and open hold again. Missing prices, prices above the hold and
withdrawn or expired approvals prevent sending. A confirmed unused hold is released. An accepted message
or a lost reply keeps the hold pending reconciliation. Do not retry an uncertain send or refund its hold
based on a timeout alone. Use `revokeReminderBudget` to withdraw approval for future sends.

One last check follows that read. A STOP, a pause or a cancelled reminder committed meanwhile stops the send. Any
message still waiting to be processed, even an ordinary one, delays the reminder until it has been processed. What
arrives after that check can still be overtaken by the send. See the reminder cost row in [`STAGING_READINESS.md`](STAGING_READINESS.md).
