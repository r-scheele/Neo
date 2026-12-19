# ENG-PLAN-0086: Isolate Neo staging

- **Tracking issue** · [#86](https://github.com/r-scheele/Neo/issues/86)
- **Implements** · [DESIGN-SPEC-0086](DESIGN-SPEC-0086-staging-app-env.md), merged in [#717](https://github.com/r-scheele/Neo/pull/717) at [`8877bee`](https://github.com/r-scheele/Neo/commit/8877bee4f1d0eb07c688a040c92952587d03478c)
- **Surfaces affected** · Neo API, Homes and Commerce WhatsApp, deployment and qualification tooling
- **Public claims impact** · None

## 1. Summary

Add staging to the environment parser and route types. Merge startup isolation, send-time isolation and the deployment configuration together so the new environment cannot be enabled with any boundary missing. The risky paths are the shared Meta account, callbacks before persistence, queued delivery and operations that can move money, dispatch couriers or submit identity data.

This plan audits `programme/neo-core` at the design merge, `8877bee4f1d0eb07c688a040c92952587d03478c`. Implementation starts after the plan merge and explicit approval.

## 2. Shape of the change

### Startup and configuration

- Add `staging` to the shared `AppEnv` values and route parsing. Use `isRemoteDeployedEnv` for secure cookies, no local provider fallback, protected Homes and Commerce policies, outbox defaults and deployed certification. Use `isProductionEnv` for live-money policy, production-only canaries and production-specific defaults or origin derivation. Keep existing local/test-only sandboxes and mock injection lanes.
- In `shared/env.ts`, parse `HOMES_ACCESS_SANDBOX_SECRET` and pass it through the existing Homes access-pass context. Keep the local mock-payment requirement and existing secret validation. Remove process environment reads from `access-pass-http.ts`. Replace the duplicate environment unions in Homes distance reward, mover reward and mover payments. Preserve the explicit local/test provider guard before either a mover payment or its callback can execute.
- Make `validateEnvironmentIsolation(env)` pure. Call it from `readEnv()` and validate explicitly supplied staging config when `createAppServer()` starts composing adapters. The CLI and normal startup use `readEnv()` before opening PostgreSQL, running migrations or binding HTTP. Apply the same checks to standalone staging entry points using parsed config. Print offending variable names without configuration values. Do not catch and continue after a validation failure.
- Before the parser defaults a missing or blank `APP_ENV` to local, require an explicit `APP_ENV=staging` when it sees a staging certification label, a staging route, or a supplied staging-only setting such as the recipient allowlist or shared-WABA acknowledgement. Reject any other explicit environment when those markers are present. An ordinary local run with none of those markers retains the local default. Parse the CI stage configuration through the same check before any database open, provider construction or HTTP bind.
- In `createAppServer()`, choose outbox at each of the three delivery fallbacks for a supplied staging config with omitted modes, matching parsed staging config. Preserve existing production defaults for supplied config and direct defaults for local/test. Staging automated writes require outbox even when the config was supplied by a caller.
- Parse and compare the effective normalized hosts and bucket names, including database URL alias precedence, MinIO endpoint and public/app/API/docs origins. When an optional adapter is disabled, the absence of its resource is valid, but an explicitly configured forbidden resource is still rejected. Apply route checks to the legacy Meta fields and each configured route. Use `PRODUCTION_FORBIDDEN_HOSTS`, `PRODUCTION_FORBIDDEN_DB_HOSTS`, `PRODUCTION_FORBIDDEN_STORAGE_BUCKETS`, `PRODUCTION_FORBIDDEN_WABA_IDS`, and `PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS`. Require applicable deny-list entries for resources staging uses. Require a non-empty phone-ID deny list for Meta. Match a shared WABA to the exact `STAGING_ACKNOWLEDGED_SHARED_WABA_ID`. A production phone ID is never eligible.
- Require canonical entries in `STAGING_ALLOWED_RECIPIENT_PHONES` and a certification label starting with `staging-`. An explicit mock or manual provider may be used in staging. Remote defaults do not silently select mocks. Production rejects all provider mock flags, the Homes sandbox secret and staging certification labels.
- In staging, reject live or unrecognized Paystack and Flutterwave keys even if the corresponding adapter is inactive. For Kwik, Sendbox and Dojah, use positively identified sandbox endpoints or the existing mock, manual or disabled modes. Verify any supported sandbox origins against provider documentation before enabling them. If there is no verified origin or an adapter can follow a redirect to a different origin, keep that provider disabled until the sandbox path is proven. Do not infer sandbox status from a substring in a URL or from a key with an undocumented mode.
- Keep `CLOSED_BETA_REAL_MONEY_ENABLED` off in staging. Preserve payout and refund gates at enqueue and delivery. Allow enabled writes only with a proven sandbox adapter and existing explicit beta and certification policy. A WhatsApp-approved tester does not authorize a real payout, ledger effect, courier booking or KYC request. Separate and verify staging callback secrets and configured callback destinations in #91. Shared Meta app credentials still require the exact route check below.

### Webhook and provider delivery

- At `receiveWhatsAppCallback` in `shared/provider-runtime.ts`, preflight the full signed Meta envelope against enabled staging routes before either status callback, sensitive submission or inbox write. Status parsing can span multiple Meta entries and the message parser returns the first message, so checking only its address is insufficient for mixed envelopes. Pass the explicit staging environment from the server and reject a staging route context with an absent environment before any callback side effect. Restrict the existing implicit production fallback in `resolveInboundRoute` to legacy non-staging callers. Reject missing route identity, wrong environment, unknown address or production phone ID with HTTP 400 or 403. Preserve the existing invalid-signature response. Valid duplicate staging events retain their current idempotency keys.
- In `entry/dev-server.ts`, follow the existing programme Paystack callback ordering for the signed Flow, Paystack payment and transfer, Flutterwave, payout, Kwik and Sendbox POST routes. Read the existing bounded raw body once. Reuse the selected provider's signature check before any durable rate-limit bucket write and pass the same body and signature to the receipt handler. For Paystack, use the verifier for the payment or payout handler that will process the envelope. Preserve each route's existing signature failure response, valid-request rate limit, GET verification limit and receipt idempotency. Invalid signatures must leave both `rate_limit_buckets` and business state unchanged.
- Give both Meta provider factories the same staging dispatch guard. In `shared/whatsapp-provider.ts`, check the effective sender after channel-address overrides and canonicalize the recipient immediately before constructing the network request. Route-scoped adapters may send only from their expected sender. Reject a production sender even under the acknowledged WABA. Thread the guard through default and route-specific composition, direct web sends, auth, notifications, reminders, workers and any registration or application/campaign adapter that can reach Meta. Test injected adapters or fake transport through the guarded dispatch entry point so injection does not mask a missed production route.
- Surface a stable permanent error for a blocked send and emit a redacted blocked audit event through the existing provider observability or lifecycle recorder. In `neo-core/application-messaging.ts`, map that error to the terminal failed result for both synchronous throws and rejected promises in `beginMessageSend`. Keep timeouts and ambiguous provider outcomes in reconciliation. A policy-blocked command has no provider reference and is terminal in the application message and outbox records. Do not record raw phones, tokens, callback bodies or credential-bearing URLs. A replay must pass the current guard again. An allowlist update requires restarting or replacing web and worker processes; it cannot recall an already accepted send.
- Keep the current certification checks ahead of provider calls. Use existing lifecycle metadata for the runtime environment and certification label. Retain `/health` keys `appEnv` and `providerEnvironment`, and declare `environment`, `certificationEnvironment` and boolean `sharedWabaAcknowledged` in the closed `HealthResponse` OpenAPI schema. Align the schema with the existing response fields before validating the full body. Log environment, certification label and acknowledgement state on web and worker startup without emitting the configured WABA value. No schema change.
- `scripts/meta-commerce-setup.ts` can mutate Flow assets, callback endpoints, publication and catalogues outside the message adapter. An exact staging label, shared WABA, or a resource looked up by name does not prove staging ownership. Block staging mutations at command entry before any Graph or catalogue call. #86 does not add a staging ownership registry or provisioning path. #91 owns a verified staging target before enabling any such mutation. Add fake-transport refusal coverage for upload, publish, replacement and catalogue sync.
- `scripts/meta-whatsapp-homes-provision.ts` reads raw config and can call Graph before the disabled-route environment parser runs. Apply the shared environment and staging-marker check at command entry. Refuse `--add-phone`, `--request-sms`, and `--verify-sms` in staging, including when a staging marker is present and `APP_ENV` is missing or blank. Refuse before listing numbers, prompting for a code, or making any other Graph call. Preserve the read-only and non-staging paths. #91 owns enabling staging provisioning after ownership is verified.

### Qualification and rollback boundary

- Update the Coolify staging example, `docs/DEPLOY_COOLIFY.md`, and `docs/WHATSAPP_STAGING_E2E.md`. Require `appEnv=staging`, its exact certification label, and the expected phone, Flow and database targets in backend and device qualification. If staging and production share a WABA, the runner must require the exact `STAGING_ACKNOWLEDGED_SHARED_WABA_ID` and an active acknowledgement from health. The phone and Flow IDs must remain distinct from production in either account mode. Compare the expected account mode and target against protected verifier inputs, include the mode and existing hashed target identifiers in signed evidence, and reject stale evidence that omitted the new checks.
- Manual logistics cannot produce a quote. Give manual qualification a separate diagnostic path that does not depend on `REVIEW` or a Flow completion. From the approved test number, submit a signed plain-text help message to the staging webhook using the verified staging WABA and phone-number ID. Correlate the inbox receipt and outbox delivery by their event ID, assert exactly one reply to the allowlisted tester after the existing quiet period, and assert no order, payment or dispatch. Independent Flow endpoint checks such as the encrypted ping can still be recorded. Mark quote, `REVIEW`, signed checkout completion, the checkout reply, and subsequent cart and pending action as unproved. Keep manual logistics evidence distinct from a successful promotion artifact, sign the logistics mode and observed checks, and require the promotion verifier to refuse it. A sandbox with a verified quote path can attempt the existing checkout journey and must meet every existing gate.
- Before the physical Android runner starts a session or opens a chat, verify the signed backend evidence against the protected staging `phone_number_id`. Read `display_phone_number` for that exact ID from Graph, verify the returned ID, normalize the displayed number, and require it to match the configured dialable number. Open only the verified canonical number. A missing, invalid or mismatched result stops qualification with no device chat open or send. Record the binding through the protected evidence linkage without printing the number or token.
- Update the evidence schema, runner fingerprint checks, device evidence linkage and protected qualification and promotion workflow inputs together. Preserve exact commit, digest, signatures, expiry and target comparisons. Use synthetic evidence locally. #91 owns configuration, Homes Meta provisioning and real qualification. Document the pause, image-plus-config rollback and queue reconciliation from the design.

## 3. APP_ENV call-site audit

Baseline command:

```sh
git grep -n APP_ENV 8877bee4f1d0eb07c688a040c92952587d03478c -- platform/neo-api/src whatsapp
```

All 75 literal runtime hits are covered below. Line numbers refer to that base. Paths beginning with `entry/`, `homes/`, or `shared/` are relative to `platform/neo-api/src/`. The aliases table adds decisions with no literal `APP_ENV` on the same line. “All” denotes data passed through or checked for exact environment equality.

| Runtime path | Lines | Class | Decision |
| --- | --- | --- | --- |
| `entry/dev-server.ts` | 118, 335, 338, 342, 348, 354 | Local-only | Preserve the test-only suppression of telemetry and background error logs. Keep staging diagnostics on. |
| `entry/dev-server.ts` | 132, 197, 205, 239, 247 | Local-only | Preserve local/test programme and mover sandboxes, the unrouted Homes fallback, and test campaign/application mocks. |
| `entry/dev-server.ts` | 152, 195, 210, 221, 243, 616, 617 | All | Keep exact route environment, tenant and domain binding. Preflight staging ingress before either status side effect. |
| `entry/dev-server.ts` | 281 | Remote-deployed | Default automated Commerce writes off for staging as for production. |
| `entry/dev-server.ts` | 525, 528 | All | Keep health compatibility fields and distinguish runtime from certification scope. |
| `entry/neo-public-registration.ts` | 89 | Remote-deployed | Keep Secure cookies for staging. |
| `entry/neo-public-registration.ts` | 284 | All | Pass the actual runtime environment to the provider-bound operation. |
| `entry/openapi.ts` | 91 | Production-only | Keep the production-specific description. Staging gets its own origin label. |
| `entry/web.ts` | 756, 1242, 1603, 2079, 4294, 6281 | Remote-deployed | Keep Secure cookies and block uncertified upload or provider fallback in staging. |
| `entry/web.ts` | 5736 | Production-only | Keep production marketing origin derivation. Staging uses configured or relative origins. |
| `homes/homes-mobile-auth-delivery.ts` | 20 | All | Keep exact route and provider matching. |
| `homes/homes-mobile-auth-delivery.ts` | 39, 40 | Remote-deployed | Require outbox and apply the Homes allowlist in staging. |
| `homes/homes-mobile-distance-reward.ts` | 35 | All | Pass `AppEnv` through. The receiving service enforces local/test sandbox policy. |
| `homes/homes-mobile-router.ts` | 93, 232, 242, 246, 308 | Remote-deployed | Keep Homes enablement, allowlist, configured provider, queued OTP and Secure session cookie paths. |
| `homes/mobile-access-passes/access-pass-http.ts` | 47 | Local-only | Read parsed env from the caller and preserve the local-only mock-payment sandbox. |
| `homes/mobile-access-passes/dev-preview-server.ts` | 97 | Local-only | Preserve explicit test config for preview. |
| `homes/mobile-inspection-trust/banking.ts` | 10 | Local-only | Preserve existing local/test banking sandbox guard. |
| `homes/mobile-privacy-notifications/sandbox-server.ts` | 16 | Local-only | Preserve explicit test environment for the sandbox. |
| `homes/mobile-privacy-notifications/types.ts` | 39 | All | Config type surface. No policy decision. |
| `shared/capability-runtime.ts` | 39, 65, 66 | All | Keep exact provider label and local/test profile checks. Staging uses the corresponding deployed policy profile, with no live capability implied. |
| `shared/closed-beta.ts` | 29 | Remote-deployed | Activate the explicitly enabled closed-beta policy in staging as in production. |
| `shared/documentation-validation.ts` | 51 | Local-only | Preserve test fixture config. |
| `shared/documentation.ts` | 676 | All | Configuration reference only. |
| `shared/documentation.ts` | 862, 873 | Production-only | Preserve production marketing and readiness link selection. Staging uses configured or relative origins. |
| `shared/env.ts` | 9, 139, 259, 336, 684, 830, 831, 992 | All | Add staging to parsing and types. Preserve exact Homes route check and redact startup diagnostics. |
| `shared/env.ts` | 394, 697, 842 | Remote-deployed | Require remote app origin and session secret. Validate Homes outbox and release/image metadata in staging when Homes is enabled. |
| `shared/env.ts` | 768, 866 | Production-only | Production subdomain derivation and rejection of enabled provider mocks. |
| `shared/operational-closure-runtime.ts` | 28 | All | Keep certification label lookup separate from runtime. |
| `shared/payout-provider.ts` | 204 | Local-only | Keep generic hosted mock fallback local/test. Staging effects go through explicit sandbox/disabled policy. |
| `shared/provider-canary.ts` | 405 | Local-only | Keep the local/test payout fallback; both deployed runtimes default disabled. |
| `shared/provider-certification.ts` | 101, 283 | Remote-deployed / All | Require evidence for staging real adapters, including sandbox providers; keep exact target label lookup. |
| `shared/whatsapp-lab.ts` | 384 | Local-only | Keep the local lab test profile. |
| `shared/whatsapp-routing.ts` | 156, 279, 287 | All | Keep runtime bound to configured or legacy routes. Validate staging route fields before composition. |

### Aliases and operational entry points

| Path | Lines | Class | Decision |
| --- | --- | --- | --- |
| `shared/env.ts` | 4 | All | Shared `AppEnv` union. |
| `entry/dev-server.ts` | 263–265 | Remote-deployed / Local-only | Supplied staging config defaults to outbox for all three channels. Preserve caller-supplied production and local/test behavior. |
| `shared/provider-runtime.ts` | 551–561 | Remote-deployed / Production-only | Require explicit staging callback environment. Keep the legacy production fallback out of the staging path. |
| `shared/env.ts` | 265, 314, 393, 428, 432, 437, 472, 480, 484, 839 | Remote-deployed | Closed defaults and beta preconditions, outbox, app URL, session secret and explicit certification label. Preserve staging-specific isolation rules alongside these checks. |
| `shared/env.ts` | 476 | Production-only | Live Paystack payout preconditions. Staging rejects real-money mode earlier. |
| `shared/env.ts` | 581–599 | Remote-deployed / Production-only | Require explicit credential-version labels for enabled staging sandbox adapters. Preserve production checkout and verification Flow requirements; in staging require staging-specific Flow settings only when the corresponding capability is enabled. |
| `shared/env.ts` | 601–604 | Remote-deployed | `RUN_LIVE_INTEGRATION_TESTS` stays opt-in. For staging, require scoped sandbox credentials and the protected qualification path. A manual logistics run needs no live courier credentials and cannot satisfy the logistics promotion check. |
| `shared/env.ts` | 827–835 | Local-only / Remote-deployed | Retain blank local default only without staging markers. Staging markers require an explicit staging environment before the local default can apply. |
| `shared/env.ts` | 859, 865 | Remote-deployed / Production-only | Default remote mocks off; reject explicit mocks in production and permit them in staging subject to isolation. |
| `shared/whatsapp-routing.ts` | 339 | All | Accept staging in route JSON. Reuse the allowed values from `AppEnv`. |
| `homes/homes-distance-reward-api.ts`, `homes/homes-mover-payments.ts`, `homes/homes-mover-rewards.ts` | 23; 30, 72, 251; 140 | All / Local-only | Replace inline unions. Keep the execution guard at mover-payments line 251. |
| `platform/neo-api/scripts/meta-commerce-setup.ts`, `whatsapp/neo-commerce/src/meta-commerce-setup-command.ts` | 45, 92–128; 54 | Production-only / Remote-deployed | Preserve exact production confirmation. Block staging Flow and catalogue mutations before provider calls until #91 can verify staging ownership independently of the label. |
| `platform/neo-api/scripts/meta-whatsapp-homes-provision.ts` | 8–83, 246–249 | Remote-deployed / Local-only | Add early mutation refusal for staging before any Graph calls. Preserve the existing disabled-route generator. #91 owns staging provisioning. |
| `platform/neo-api/scripts/buyer-checkout-flow-canary.ts`, `meta-product-card-canary.ts` | 32; 34 | Production-only | Maintain strict production assertions. |
| `platform/neo-api/scripts/provider-certification.ts` | 28 | Local-only | Align explicit payout fallback with the provider canary. |
| `platform/neo-api/scripts/staging-whatsapp-e2e.ts`, `physical-android-whatsapp-device-e2e.ts` | 140–147, 264, 271, 313, 317; 121–132, 423 | Remote-deployed, staging only | Require the first-class staging setting and exact-target health checks. Add the manual signed-message path and verify the dialable number against the attested Meta phone ID before device work. |
| `platform/neo-api/.env.example`, `.github/workflows/ci.yml` | 1; 26, 81, 140 | Local-only | Keep local example and test CI profiles. |
| `platform/neo-api/deploy/coolify/staging.env.example` | 8 | Remote-deployed, staging only | Set `APP_ENV=staging` with documented isolation inputs. |

The original `git grep APP_ENV` also finds fixture setup in 57 backend test files and examples or descriptions in repository docs. Keep existing fixtures; add staging cases in the owning suites. Keep production examples specifically labelled production. Update the obsolete staging instructions in `docs/WHATSAPP_STAGING_E2E.md` and the staging section of `docs/DEPLOY_COOLIFY.md`.

## 4. Conditional checks

### Environment cartesian matrix

Execute all (4 × 128 × 32 × 2 × 2 = 65,536) rows in `test/env.test.ts` against the pure isolation validator. Vary each flag and credential family independently. Use synthetic test and live-shaped strings, a fixed valid environment-specific background, and an expected error set built from the table. Check the row count and exact names in the error set, including rejected rows with multiple faults. Keep parsing, flag defaults, malformed/absent credentials and selected-provider requirements as independent boundary cases through `readEnv()`.

| Axis | Values |
| --- | --- |
| `APP_ENV` | local, test, staging, production |
| Mock flags, independently on or off | `MOCK_WHATSAPP_PROVIDER`, `MOCK_PAYMENT_PROVIDER`, `MOCK_LOGISTICS_PROVIDER`, `MOCK_AI_PROVIDER`, `MOCK_IDENTITY_PROVIDER`, `MOCK_NIN_PROVIDER`, `MOCK_UPLOAD_PROVIDER` |
| Paystack and Flutterwave, independently | Explicit test key, live-shaped key |
| Kwik, Sendbox and Dojah, independently | Supported sandbox credential/endpoint fixture, live or unverified endpoint fixture |
| `HOMES_ACCESS_SANDBOX_SECRET` | Absent, configured |
| `STAGING_ALLOWED_RECIPIENT_PHONES` | Absent, valid synthetic list |

| Runtime | Expected isolation result |
| --- | --- |
| Local and test | Preserve existing behavior without staging markers. Reject non-staging config carrying a staging recipient list. The local Homes pass sandbox still requires its existing explicit conditions. |
| Staging | Reject live payment keys in any mock state, a missing recipient list, and live or unverified endpoints where real logistics or KYC adapters can execute. A Homes sandbox secret cannot activate its local-only checkout. Test that an active adapter cannot use a mock-mode credential exception. |
| Production | Reject each enabled mock, any Homes sandbox secret and a staging recipient list. Preserve existing production payment and provider validation. |

Supplement the matrix with wrong certification prefixes, malformed and normalized resource names, deny-listed hosts through each DB URL alias, missing provider resources, production number IDs in legacy and route config, and flags for real-money, payout and refund writes using every relevant key mode. Test missing and blank `APP_ENV` separately for each staging marker through the parser, with an ordinary local run as the positive control. Use redaction sentinels and names-only errors.

### Route and runtime checks

| Owner | Required evidence |
| --- | --- |
| `test/platform-channel-routing.test.ts` | Table-test runtime and route environment, enabled status, absent or exact or mismatched account acknowledgement, allowed/forbidden/missing phone IDs, and approved/unapproved recipients. Reuse the environment matrix fixtures for staged configuration acceptance. A shared account with the production phone always fails, even if signature, WABA and acknowledgement match. |
| `test/provider-runtime.test.ts` and staging HTTP integration | Use one shared PostgreSQL 17 fixture for the new HTTP cases with fake provider transport. Send a signed synthetic staging message, duplicate and status, then a signed production phone on the shared WABA and mixed or missing address envelopes. Assert zero inbox, status and sensitive-submission writes on rejection. Exercise missing staging callback environment, approved sender and recipient, refused sender override, and default and explicit route factories. For Flow, Paystack payment/transfer, Flutterwave, payout, Kwik and Sendbox, compare bucket and business rows before and after invalid signatures. Positive controls prove that valid signatures reach rate limiting and the existing Flow or receipt handler. Preserve the production route outcomes and duplicate handling with synthetic credentials. |
| `test/neo-core-application-messaging.test.ts` | Queue a WhatsApp message, then dispatch using a config where the recipient was removed. Assert terminal failure in message and outbox, zero provider calls, no provider reference and a redacted audit record. Cover both sync throws and async rejects for the policy error. Ordinary provider timeout remains reconciling. |
| `test/web.test.ts` session regression cases | Add named cases for “buyer order verify sets Secure”, “admin verify sets Secure”, “seller verify sets Secure”, and “creator verify sets Secure”. Exercise each actual verify path for staging and production, with the existing local/test behavior as control. Preserve HttpOnly and authentication requirements. |
| `test/homes-mobile-auth.test.ts` and `test/homes-mobile-auth-delivery.test.ts` | Add “staging OTP queues without verificationCodePreview”. Assert the queued response has no code preview, refused provider/direct paths are closed, and session cookies are Secure. Pair cases with production enablement, recipient admission, configured route, outbox and no-preview assertions. Preserve local preview and test fixtures. |
| Existing environment, Homes access, provider-runtime and closed-beta suites | Run a production acceptance and refusal case for every changed gate. Cover session secret and app origin, default-off writes, beta allowlists and the open-beta precondition, supplied vs parsed delivery, mock rejection, Homes enablement, release metadata and outbox, upload/provider injection, proper certification and missing/revoked certification, and payout/refund eligibility. Preserve production origin derivation and legitimate payment credential behavior. Retain the original local Homes pass and mover payment guards. |
| Environment CLI, startup and `test/openapi.test.ts` | Check valid staging starts and poisoned, absent or blank environment inputs fail with names-only output before opening the DB, setting up providers or binding HTTP. Reuse the HTTP fixture to validate actual staging and production `/health` responses against the closed OpenAPI schema. Assert the three new fields, legacy fields, redacted acknowledgement and the startup/lifecycle labels. |
| Meta operations refusal | Add “staging refuses buyer-checkout Flow canary” and “staging refuses Meta product-card canary”. Run their entry guards with staging config and command arguments in a fake-transport fixture and assert refusal before external effects. Use the same seam to prove production passes only the environment precondition, without running a live canary. For `meta-commerce-setup.ts`, exercise unverified Flow upload, publish, replacement and catalogue targets and assert zero provider calls. Add “Homes provisioning refuses all staging mutations before Graph” with a fake Graph transport. Test each of `--add-phone`, `--request-sms` and `--verify-sms` with explicit staging and with staging markers and an omitted or blank environment. Assert zero Graph reads or writes and no code prompt. |
| `test/release-qualification.test.ts` and `test/device-release-qualification.test.ts` | Use synthetic evidence for separate and acknowledged shared WABA, wrong or missing acknowledgement, production phone or Flow ID, signed runtime and logistics mode mismatch, old evidence, and wrong target. Add “manual staging qualification proves signed receipt and one reply without a quote” using fake transport and the shared staging fixture. Assert exactly one diagnostic reply, no checkout completion and explicit unproved checkout steps, then prove the promotion verifier rejects the evidence. Add “device qualification refuses a dialable number mismatching the verified Meta phone ID” with fake Graph and device adapters. The mismatch, missing number or wrong Graph ID must yield zero device sessions, chat opens and sends. A canonical match permits opening only the verified chat. No external provider or protected workflow run in #86. |

## 5. Risky areas

| Area | Existing files and boundaries |
| --- | --- |
| Identity, auth, sessions, secrets | `shared/env.ts`, `entry/web.ts`, Homes router and auth delivery, access-pass context. Signed webhook, tenant and consent controls stay active. |
| Provider callbacks and queues | `shared/whatsapp-provider.ts`, `shared/whatsapp-routing.ts`, `shared/provider-runtime.ts`, route composition in `entry/dev-server.ts`, existing durable queue and lifecycle recorder. |
| Money, logistics, KYC | Environment validation, current certification and provider wrappers for Paystack, Flutterwave, payout, logistics and Dojah. Retain pending-action confirmation and existing financial ledger rules. |
| Deployment and evidence | Coolify example, deployment and E2E runbooks, backend and device runners, evidence verification and the `/health` OpenAPI schema. |
| Schema and dependencies | No migration. Existing event metadata carries labels. No new dependency. |

## 6. Phase A: Stage isolation

- **Read** · The approved design, this call-site audit, callback and dispatch branches, and the existing provider and qualification tests.
- **Change** · Implement and test all startup, ingress and outbound protections in one final PR (`Closes #86`) targeting `programme/neo-core`. Keep #87 routing and #91 deployment out of the implementation PR.
- **Verify** · Use Node 24.16.0 and a fresh PostgreSQL 17 database owned by this issue at loopback port 5549. Supply `NEO_TEST_POSTGRES_URL` explicitly before any test or benchmark command. Keep the 65,536 matrix cases pure. Reuse one migrated PostgreSQL fixture for the new HTTP cases. Save redacted output from `npm run env:check` (valid and poisoned inputs), `npm run typecheck`, `npm run docs:check`, `git diff --check`, the focused suites listed above and any new tests. Then run the issue's full diagnostic gate with the same database, `npm test`, `npm run ai:benchmark:baseline` using local doubles, and `npm audit --omit=dev`. Record pass/fail counts and review the exact candidate through the required seven lenses.
- **Stop conditions** · Pause on unverified sandbox identity, a real network call, inability to prove mixed-envelope rejection before writes, or a regression in established production behavior. Keep rollout on hold until #91 verifies the isolated targets. Never run live smoke commands, send a real WhatsApp message, move money or deploy during this phase.

## 7. Migration and rollback

No database migration or backfill is needed. Keep legacy environment and health fields for existing callers. Stage the new image and its matching `APP_ENV=staging` configuration together in #91. Roll back by pausing ingress and worker delivery, restoring the last approved staging image and matching isolated config, reconciling outstanding provider work, and checking the target and health before resuming.
