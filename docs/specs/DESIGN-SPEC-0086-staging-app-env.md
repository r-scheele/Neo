# DESIGN-SPEC-0086: Isolate Neo staging

- **One-line summary** · Give Neo staging a runtime that can exercise sandbox flows while blocking production resources and effects.
- **Tracking issue** · [#86](https://github.com/r-scheele/Neo/issues/86)
- **Workflow path** · `design-eng-implement`, high risk
- **Surfaces affected** · API, Homes and Commerce WhatsApp, deployment and promotion tooling
- **Public claims impact** · None
- **Verified target** · `programme/neo-core` at `4d87e1c46e348798fb8720afda84d7da44a3207c`

## Problem

The deployment example identifies staging as `APP_ENV=production`. The runtime parser and WhatsApp route parser have no staging value. Adding the value alone would drop Secure cookies on four web session paths and change the default for automated Commerce writes. The Meta adapter accepts the outbound recipient and sender route from its caller and currently makes its request without a staging recipient check.

The deployment handoff reports a separate staging PostgreSQL database and a Meta phone-number webhook override for the staging number. Staging currently shares the production Meta app and OpenAI key, and Paystack callbacks still point to production. Treat those as rollout dependencies for #91, and verify provider membership, callback destinations and credential scope before opening staging traffic.

## Scope and approval

Introduce a staging runtime for testing Neo with a separate database, bucket, Meta WABA and sender, and approved test phones. Keep the existing WhatsApp routes and business flows. Issue #87 owns unified routing. Issue #91 owns deployment and provider provisioning.

Merge this design against `programme/neo-core` first. Then review and merge the engineering plan with the full call-site audit and obtain the implementation approval required by issue #86.

## Design

```mermaid
flowchart LR
    Config["Runtime config"] --> Validate["Validate environment"]
    Validate --> Server["Open DB and start server"]
    Webhook["Signed Meta callback"] --> Route["Verify exact staging route"]
    Route --> Inbox["Persist receipt"]
    Outbox["Outbound message"] --> Recipient["Check test recipient and sender"]
    Recipient --> Meta["Send through staging Meta route"]
```

- **Shared environment.** Add `staging` to `AppEnv`, reuse it in Homes mover payments and route parsing, and pass the parsed `HOMES_ACCESS_SANDBOX_SECRET` through existing runtime dependencies. Keep the existing local sandbox rule. Apply `isRemoteDeployedEnv` to secure cookies, enablement and beta checks, default-off writes, and certification of remote adapters. Reserve `isProductionEnv` for production-only operations such as live money enablement. Preserve existing local and production behavior outside the required safety changes.
- **Startup.** Use the same pure isolation validation from `readEnv()` and `env:check`. Validate before creating provider adapters, opening the database or binding HTTP. Apply it to explicitly supplied staging runtime config as well. Report offending environment variable names without values.
- **Data and Meta.** Check normalized database and endpoint hosts, bucket, WABA and phone-number IDs against the production deny lists. Check both the legacy Meta fields and configured routes. Require maintained production deny-list entries for the resources staging will use. In #91, use separate DB and bucket credentials and a separate Meta app or appropriately scoped token. The app can compare configured identities. The operator must verify that the deny lists cover the real production resources and that the credentials are scoped as intended.
- **Provider effects.** Accept positively identified payment test keys only. Reject live payment credentials even when a mock is selected. Require an explicit known sandbox endpoint for enabled Kwik, Sendbox, or Dojah adapters. Use mock or manual delivery where a sandbox target cannot be established. Reject real-money mode and prevent any live transfer or refund. Any enabled sandbox write still goes through existing certification, beta gates and durable delivery. Production rejects a Homes sandbox secret, provider mocks and `staging-` certification labels. Staging requires a `staging-` certification label.
- **Inbound WhatsApp.** After signature verification, validate the account and phone-number IDs against enabled routes for the current environment before creating inbox events or processing statuses and sensitive submissions. Reject production or unresolved receiving IDs. Preserve duplicate handling for valid staging routes.
- **Outbound WhatsApp.** Canonicalize the recipient with the existing phone normalization and require a match in `STAGING_ALLOWED_RECIPIENT_PHONES`. Enforce this at the Meta dispatch boundary, including effective sender selection. Return a permanent error and record a redacted audit event before any send. Cover route-bound adapters, direct sends, outbox retries, Homes auth and notifications, and qualification entry points. Removing a phone from the allowlist blocks delivery of previously queued sends.
- **Operations.** Report the runtime environment and certification label in startup logs, health and lifecycle event metadata. Update the Coolify staging example, runbook and staging qualification and promotion inputs. Keep production-only canaries production-only. Use existing lifecycle storage. No schema change.

## Acceptance scenarios

1. Starting staging with a live or unverified provider credential, live courier or KYC endpoint, forbidden resource, invalid certification label or absent recipient allowlist fails before HTTP bind. A valid synthetic staging configuration passes `env:check`.
2. Starting production with any provider mock, a Homes sandbox secret or a staging certification label fails. Existing local and test flows still pass.
3. A correctly signed webhook for a production account or number sent to a staging server returns HTTP 400 or 403. PostgreSQL inbox rows and provider status writes remain at zero. A signed staging payload is accepted and its duplicate converges to the same receipt.
4. A staging message to a test phone outside the allowlist produces a permanent failure, a redacted audit event and zero provider calls. A message to an allowlisted synthetic phone reaches the fake transport. Run these checks through the adapter and a server-driven flow, including a queued send.
5. Staging cookies carry Secure. Homes and Commerce write and access gates stay closed until their respective configuration permits the action. Uncertified staging adapters cannot fall back to live delivery.
6. Startup, health and lifecycle records distinguish runtime environment from certification scope. The sample and runbook show how to move staging to the new setting and restore the previous isolated image and configuration.

## Evidence for the engineering plan

- Use the exact target for the `git grep APP_ENV` inventory. It already contains registration, application messaging and campaign paths not described in the original issue line references. Include typed aliases and exact route equality in the audit.
- The parser, cookie and server paths above were checked on the target. The Coolify sample sets `APP_ENV=production` with a staging certification label. The staging qualification script currently asserts that legacy pairing. Migration head is 171 and the design reserves no migration number.
- Table-test the cartesian combination of environments, mocks, the five named credential families, Homes sandbox secret and staging recipients. Use synthetic values and captured transport calls. Add PostgreSQL 17 tests on port 5549 using a fresh issue-specific database. Save redacted command output and run the required independent review.
- Reuse [the message lifecycle](../handbook/03-message-lifecycle.md) and [provider certification](../PROVIDER_CERTIFICATION.md). Before implementation, verify sandbox endpoint origins for each enabled adapter and record the expected behavior on ambiguous or mixed credentials.

## Alternatives and trade-offs

Keeping staging on `APP_ENV=production` leaves isolation to manually coordinated flags. Adding staging as a local/test variant would discard remote safeguards. Explicit staging validation adds configuration upkeep. The owner must maintain the deny lists and approve recipient list changes before deliveries can resume.

## Rollout and rollback

Under #91, configure the isolated resources and switch staging to the candidate image with its staging environment and route JSON together. Verify the expected release and health before accepting ingress. To roll back, pause ingress and worker delivery, restore the previous isolated image and its matching environment, and verify the destination and queue state before resuming.
