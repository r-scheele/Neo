# Closed-beta Lab release gate

Neo may use the WhatsApp Lab as the production release gate only while the deployed Commerce product remains closed beta. This is a deliberately narrower policy than public promotion.

## What the gate proves

The protected `authorize-closed-beta-lab-candidate` workflow accepts one exact main-branch commit only when a fresh GitHub `CI` push run completed successfully for that commit. It requires all three jobs and their named checks:

- `Verify`: environment, TypeScript, documentation, and production dependency audit;
- `PostgreSQL tests`: canonical Flow validation, migrations, and the complete test suite, including Lab integrations;
- `WhatsApp Lab browser regression`: the real Lab browser journeys.

The run must be less than 24 hours old. Pull-request runs, branch runs, partial jobs, renamed or missing checks, stale evidence, and a mismatched release label fail closed. The resulting `neo-closed-beta-lab-promotion-v1` artifact binds the release, commit, CI run, attempt, required jobs, and closed-beta-only constraints. This lane is commit-bound rather than container-image-attested: the full Coolify commit and deployed release label must match the authorization, while an `unversioned` image digest remains an explicitly recorded closed-beta limitation.

## What it does not authorize

Lab authorization does not enable a new provider, remove a tester allowlist, expand public access, move real money, enable a refund or payout, book a courier, activate Homes, certify Meta rendering, or qualify a public release. Existing provider, confirmation, idempotency, queue, reconciliation, and kill-switch boundaries remain unchanged.

Public promotion still requires the signed staging and official-client artifacts in [`WHATSAPP_STAGING_E2E.md`](WHATSAPP_STAGING_E2E.md).

## Protected coordinates

Set these variables in the `production-promotion` GitHub environment for the exact successful main CI run:

```dotenv
CLOSED_BETA_LAB_PROMOTION_ENABLED=true
PROMOTION_APPLICATION_RELEASE=neo-app@0.1.0-<full-main-commit>
PROMOTION_COMMIT_SHA=<full-main-commit>
PROMOTION_LAB_CI_RUN_ID=<successful-main-CI-run>
PROMOTION_LAB_CI_RUN_ATTEMPT=<successful-run-attempt>
```

Dispatch `Production Promotion Authorization` from the exact main commit with mode `authorize-closed-beta-lab-candidate`. Archive the fixed artifact and deploy that exact commit. The authorization workflow never deploys by itself.

## Deployment and verification

1. Keep `CLOSED_BETA_PROVIDER_WRITES_ENABLED=true`, the tester boundary active, public promotion disabled, and every unsupported capability off.
2. Deploy the exact authorized commit through the production Coolify application.
3. Verify `/ready`, `/health`, `/health/providers`, the full deployed release label, and the current Coolify commit.
4. Confirm the tester count remains bounded and no provider capability, public route, Homes route, money lane, payout, refund, or courier path was newly activated.
5. Roll back to the previous healthy Coolify deployment if readiness, release identity, migrations, queues, or provider boundaries regress.

Any code change requires a new main CI run and a new closed-beta authorization artifact. Disable `CLOSED_BETA_LAB_PROMOTION_ENABLED` when the closed-beta lane is retired.
