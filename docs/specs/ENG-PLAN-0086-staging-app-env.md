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
- Parse and compare the effective normalized hosts and bucket names, including database URL alias precedence, MinIO endpoint and public/app/API/docs origins. When an optional adapter is disabled, the absence of its resource is valid, but an explicitly configured forbidden resource is still rejected. Apply route checks to the legacy Meta fields and each configured route. Use `PRODUCTION_FORBIDDEN_HOSTS`, `PRODUCTION_FORBIDDEN_DB_HOSTS`, `PRODUCTION_FORBIDDEN_STORAGE_BUCKETS`, `PRODUCTION_FORBIDDEN_WABA_IDS`, and `PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS`. Require applicable deny-list entries for resources staging uses. Require a non-empty phone-ID deny list for Meta. Match a shared WABA to the exact `STAGING_ACKNOWLEDGED_SHARED_WABA_ID`. A production phone ID is never eligible.
- Require canonical entries in `STAGING_ALLOWED_RECIPIENT_PHONES` and a certification label starting with `staging-`. An explicit mock or manual provider may be used in staging. Remote defaults do not silently select mocks. Production rejects all provider mock flags, the Homes sandbox secret and staging certification labels.
- In staging, reject live or unrecognized Paystack and Flutterwave keys even if the corresponding adapter is inactive. For Kwik, Sendbox and Dojah, use positively identified sandbox endpoints or the existing mock, manual or disabled modes. Verify any supported sandbox origins against provider documentation before enabling them. If there is no verified origin or an adapter can follow a redirect to a different origin, keep that provider disabled until the sandbox path is proven. Do not infer sandbox status from a substring in a URL or from a key with an undocumented mode.
- Keep `CLOSED_BETA_REAL_MONEY_ENABLED` off in staging. Preserve payout and refund gates at enqueue and delivery. Allow enabled writes only with a proven sandbox adapter and existing explicit beta and certification policy. A WhatsApp-approved tester does not authorize a real payout, ledger effect, courier booking or KYC request. Separate and verify staging callback secrets and configured callback destinations in #91. Shared Meta app credentials still require the exact route check below.

### Webhook and provider delivery

- At `receiveWhatsAppCallback` in `shared/provider-runtime.ts`, preflight the full signed Meta envelope against enabled staging routes before either status callback, sensitive submission or inbox write. Status parsing can span multiple Meta entries and the message parser returns the first message, so checking only its address is insufficient for mixed envelopes. Reject missing route identity, wrong environment, unknown address or production phone ID with HTTP 400 or 403. Preserve the existing invalid-signature response. Valid duplicate staging events retain their current idempotency keys. Verify that credential-bound Flow and other provider callback routes do not add a staging bypass.
- Give both Meta provider factories the same staging dispatch guard. In `shared/whatsapp-provider.ts`, check the effective sender after channel-address overrides and canonicalize the recipient immediately before constructing the network request. Route-scoped adapters may send only from their expected sender. Reject a production sender even under the acknowledged WABA. Thread the guard through default and route-specific composition, direct web sends, auth, notifications, reminders, workers and any registration or application/campaign adapter that can reach Meta. Test injected adapters or fake transport through the guarded dispatch entry point so injection does not mask a missed production route.
- Surface a stable permanent error for a blocked send and emit a redacted blocked audit event through the existing provider observability or lifecycle recorder. Store no raw phone number, provider tokens, callback bodies or URLs with credentials. A blocked outbox send is terminal with no accepted-provider reference. A later retry or manual replay must pass the current guard again. An already accepted provider operation stays subject to existing reconciliation. An allowlist update requires restarting/replacing running web and worker processes and does not recall accepted messages.
- Keep the current certification checks ahead of provider calls. Use existing lifecycle metadata for the runtime environment and certification label, and retain existing `/health` keys `appEnv` and `providerEnvironment` while exposing `environment` and `certificationEnvironment`. Log the required labels on startup for web and worker. Report active shared-WABA acknowledgement as a boolean in startup and health. No schema change.

### Qualification and rollback boundary

Update the Coolify staging example, `docs/DEPLOY_COOLIFY.md`, and `docs/WHATSAPP_STAGING_E2E.md`. Both staging and physical-device qualification must require `appEnv=staging`, the expected staging certification label and the same protected phone ID and database. Update promotion evidence checks to reject evidence emitted without the new staging runtime check. Review `scripts/verify-staging-e2e-evidence.ts`, the runner fingerprint binding and both qualification/promotion workflows together. Preserve exact commit, digest, signatures, expiry and target comparisons. Use synthetic evidence in local checks. #91 owns configuring the deployed environment and re-qualifying it. Document the pause, image-plus-config rollback and queue reconciliation from the design. Production promotion remains gated.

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
| `shared/env.ts` | 265, 314, 393, 428, 432, 437, 472, 480, 484, 839 | Remote-deployed | Closed defaults and beta preconditions, outbox, app URL, session secret and explicit certification label. Preserve staging-specific isolation rules alongside these checks. |
| `shared/env.ts` | 476 | Production-only | Live Paystack payout preconditions. Staging rejects real-money mode earlier. |
| `shared/env.ts` | 581–602 | Remote-deployed / Production-only | Require explicit credential-version labels for enabled staging sandbox adapters. Preserve production checkout and verification Flow requirements; in staging require staging-specific Flow settings only when the corresponding capability is enabled. |
| `shared/env.ts` | 859, 865 | Remote-deployed / Production-only | Default remote mocks off; reject explicit mocks in production and permit them in staging subject to isolation. |
| `shared/whatsapp-routing.ts` | 339 | All | Accept staging in route JSON. Reuse the allowed values from `AppEnv`. |
| `homes/homes-distance-reward-api.ts`, `homes/homes-mover-payments.ts`, `homes/homes-mover-rewards.ts` | 23; 30, 72, 251; 140 | All / Local-only | Replace inline unions. Keep the execution guard at mover-payments line 251. |
| `platform/neo-api/scripts/meta-commerce-setup.ts`, `whatsapp/neo-commerce/src/meta-commerce-setup-command.ts` | 45; 54 | All / Remote-deployed | Pass runtime through and keep exact environment confirmation for deployed buyer-checkout Flow replacement. No staging provisioning in #86. |
| `platform/neo-api/scripts/buyer-checkout-flow-canary.ts`, `meta-product-card-canary.ts` | 32; 34 | Production-only | Maintain strict production assertions. |
| `platform/neo-api/scripts/provider-certification.ts` | 28 | Local-only | Align explicit payout fallback with the provider canary. |
| `platform/neo-api/scripts/staging-whatsapp-e2e.ts`, `physical-android-whatsapp-device-e2e.ts` | 264, 271, 313, 317; 423 | Remote-deployed, staging only | Require the first-class staging setting and the existing exact-target health checks. |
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
| Local and test | Existing behavior; the isolation validator adds no failures. The local Homes pass sandbox still requires its existing explicit conditions. |
| Staging | Reject live payment keys in any mock state, a missing recipient list, and live or unverified endpoints where real logistics or KYC adapters can execute. A Homes sandbox secret cannot activate its local-only checkout. Test that an active adapter cannot use a mock-mode credential exception. |
| Production | Reject each enabled mock and any Homes sandbox secret. The recipient list and staging payment key recognition rules do not replace existing production provider validation. |

Supplement the matrix with wrong certification prefixes, malformed and normalized resource names, deny-listed hosts through each DB URL alias, missing configured provider resources, production number IDs in legacy and route config, and flags for real-money, payout and refund writes using every relevant key mode. Check that remote feature and delivery defaults are safe with flags omitted. Use redaction sentinels and names-only errors.

### Route and runtime checks

| Owner | Required evidence |
| --- | --- |
| `test/platform-channel-routing.test.ts` | Table-test runtime and route environment, enabled status, absent or exact or mismatched account acknowledgement, allowed/forbidden/missing phone IDs, and approved/unapproved recipients. Reuse the environment matrix fixtures for staged configuration acceptance. A shared account with the production phone always fails, even if signature, WABA and acknowledgement match. |
| `test/provider-runtime.test.ts` and staging HTTP integration | Boot `createAppServer` with real PostgreSQL 17 and fake provider transport. Send a synthetic signed staging message, duplicate and status, a signed production phone on the shared WABA, and envelopes with mixed or missing address entries. Assert zero writes for rejected cases in inbox, relevant status and sensitive-submission paths. Prove approved sender and recipient reach fake transport; a production sender override or unapproved recipient never calls it. Check permanent outbox failure and audit metadata after a queued recipient becomes disallowed. Exercise default and explicit route factories. |
| Existing Homes access and closed-beta suites | Assert Secure web and mobile cookies and unchanged session behavior. Check Homes disabled and non-allowlisted responses, queued OTP, certified-provider refusal and Commerce writes default off. Verify the local Homes sandbox pass and local/test mover payments still follow their original guards. |
| Environment CLI and startup | Run with a valid synthetic staging config, then poison one field at a time and assert nonzero exit and name-only output. Assert no HTTP listener or provider invocation on failures. Verify health and lifecycle labels and the redacted acknowledgement boolean when running on approved staging config. |
| Qualification evidence fixtures | Accept current synthetic staging evidence and reject old runtime confirmation, mismatched release/target and missing staged acknowledgement when required. Keep production promotion checks enforced. No external provider or protected workflow run in #86. |

## 5. Risky areas

| Area | Existing files and boundaries |
| --- | --- |
| Identity, auth, sessions, secrets | `shared/env.ts`, `entry/web.ts`, Homes router and auth delivery, access-pass context. Signed webhook, tenant and consent controls stay active. |
| Provider callbacks and queues | `shared/whatsapp-provider.ts`, `shared/whatsapp-routing.ts`, `shared/provider-runtime.ts`, route composition in `entry/dev-server.ts`, existing durable queue and lifecycle recorder. |
| Money, logistics, KYC | Environment validation, current certification and provider wrappers for Paystack, Flutterwave, payout, logistics and Dojah. Retain pending-action confirmation and existing financial ledger rules. |
| Deployment and evidence | Coolify example, deployment and E2E runbooks, backend and device runners and evidence verification. |
| Schema and dependencies | No migration or new dependency. Existing event metadata carries labels. |

## 6. Phase A: Stage isolation

- **Read** · The approved design, this call-site audit, callback and dispatch branches, and the existing provider and qualification tests.
- **Change** · Implement and test all startup, ingress and outbound protections in one final PR (`Closes #86`) targeting `programme/neo-core`. Keep #87 routing and #91 deployment out of the implementation PR.
- **Verify** · Use Node 24.16.0 and a fresh PostgreSQL 17 database owned by this issue at loopback port 5549. Supply `NEO_TEST_POSTGRES_URL` explicitly before any test or benchmark command. Save redacted output from `npm run env:check` (valid and poisoned inputs), `npm run typecheck`, `npm run docs:check`, `git diff --check`, the env, platform-channel-routing, provider-runtime, closed-beta, Homes access and access-pass suites and any new tests. Then run the issue's full diagnostic gate with the same database, `npm test`, `npm run ai:benchmark:baseline` using local doubles, and `npm audit --omit=dev`. Record pass/fail counts and review the exact candidate through the required seven lenses.
- **Stop conditions** · Pause on unverified sandbox identity, a real network call, inability to prove mixed-envelope rejection before writes, or a regression in established production behavior. Keep rollout on hold until #91 verifies the isolated targets. Never run live smoke commands, send a real WhatsApp message, move money or deploy during this phase.

## 7. Migration and rollback

No database migration or backfill is needed. Keep legacy environment and health fields for existing callers. Stage the new image and its matching `APP_ENV=staging` configuration together in #91. Roll back by pausing ingress and worker delivery, restoring the last approved staging image and matching isolated config, reconciling outstanding provider work, and checking the target and health before resuming.
