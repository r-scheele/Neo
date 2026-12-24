# Live-provider certification

Provider certification is a production safety gate, not a normal test command. It records immutable evidence from a deliberate deployed drill and enables only the exact environment, capability, adapter version, credential rotation, and callback URL that was tested. Deterministic CI tests prove the gate; they cannot certify a deployment.

Phase 4.6 is not complete until every provider capability selected for production has passed its credentialed drill. A Paystack payout adapter is implemented, but its exact funded production target is not yet certified; `PAYOUT_TRANSFERS_ENABLED=true` therefore remains unavailable outside an explicitly approved and fully gated beta lane.

## Safety boundary

- Obtain an operations owner, a provider test account or designated canary, a cleanup plan, and an incident window before making any live call.
- Keep credentials in the deployment secret store. Put only non-secret rotation labels such as `paystack-2026-07-a` in `*_CREDENTIAL_VERSION`.
- Never put tokens, secrets, raw authorization headers, private upload contents, buyer data, or complete callback bodies in evidence files.
- Use a unique provider reference and the smallest safe amount/object/message/shipment possible. Do not use a real customer order.
- A failed, missing, expired, revoked, credential-mismatched, adapter-mismatched, or callback-mismatched certification blocks new sends, payment/refund creation, courier quotes/bookings, object writes, or payout actions. Callback ingestion, status polling, reconciliation, existing-object reads, and cleanup remain available so recovery is possible.
- Certification expires after at most 90 days. Rotate or revoke immediately after a credential, provider account, callback route, adapter contract, or material deployment change.

## Configure the exact target

Set the deployment-scoped labels alongside the real provider selection:

```dotenv
PROVIDER_CERTIFICATION_ENVIRONMENT=production-lagos-1
META_CREDENTIAL_VERSION=meta-2026-07-a
PAYMENT_CREDENTIAL_VERSION=paystack-2026-07-a
LOGISTICS_CREDENTIAL_VERSION=kwik-2026-07-a
UPLOAD_CREDENTIAL_VERSION=minio-2026-07-a
PAYOUT_CREDENTIAL_VERSION=disabled
```

Preview the exact derived targets without contacting a provider or opening the database:

```sh
npm run providers:certify -- plan
```

The output must match the deployed environment, selected provider, adapter version, credential version, and HTTPS callback URL. Fix the deployment first if it does not.

## Required drill evidence

For Meta, payment, refund, courier, and payout capabilities, record all twelve checks: credential validation and rotation; callback routing and signature rejection; duplicate delivery; timeout and retry; ambiguous outcome and reconciliation; outage, recovery, and rollback. Object storage uses the applicable eight-check subset without callback or financial-reconciliation checks.

Each check needs a safe observation timestamp and a concise result, trace ID, provider reference, HTTP class, count, or checksum. The recorder redacts common secret-bearing field names and credential-like strings, but that is a last line of defence, not permission to include secrets.

```json
{
  "live": true,
  "capability": "payment",
  "target": {
    "environment": "production-lagos-1",
    "capability": "payment",
    "provider": "paystack",
    "adapterVersion": "paystack:payments-v1",
    "credentialVersion": "paystack-2026-07-a",
    "callbackUrl": "https://api.withneo.app/webhooks/paystack"
  },
  "startedAt": "2026-07-15T10:00:00.000Z",
  "completedAt": "2026-07-15T10:15:00.000Z",
  "checks": [
    {
      "name": "credential_validation",
      "status": "passed",
      "observedAt": "2026-07-15T10:01:00.000Z",
      "evidence": { "providerAccount": "safe-account-label", "traceId": "trace-123" }
    }
  ]
}
```

The abbreviated example is not recordable: the evidence file must contain every check returned by `plan`. Its top-level `capability` and complete `target` must exactly match the recorder's currently derived environment, provider, adapter version, credential version, and callback URL. The recorder never relabels evidence for a different deployment. A failed drill should still record every check, marking the failed checks as `failed`; failed runs never receive an expiry and cannot enable a capability.

## Provider drill matrix

| Capability | Controlled live action | Required recovery evidence |
| --- | --- | --- |
| Meta WhatsApp | Read the configured account; send one explicitly approved message to `META_WHATSAPP_TEST_RECIPIENT_PHONE`; exercise the deployed verification/signature path and a duplicate event. | Expire/replace the credential, prove rejection, restore it, reconcile delivery status, and revoke the prior certification. |
| Meta catalogue and Flows | Project/sync designated canary SKUs and validate draft Flow assets; publish only with separate approval. | Repeat the same fingerprint as a no-op, record provider failure, restore/sync, and remove test artifacts when safe. |
| Paystack or Flutterwave payment | Create the smallest approved test-mode/canary checkout with a unique reference; deliver a valid and invalid signed webhook plus a duplicate. | Force timeout/unknown state, poll or receive webhook evidence to convergence, then test credential rollback. |
| Paystack or Flutterwave refund | Refund only a designated canary transaction with an exact amount and stable key. | Prove pending/ambiguous handling, callback or status reconciliation, duplicate convergence, provider-balance failure, and recovery. |
| Kwik or Sendbox | Quote and, only with operations approval, book a designated canary shipment with a stable reference. | Prove invalid signature, duplicate tracking, booking timeout without blind retry, status reconciliation, cancellation/cleanup, and restored service. |
| MinIO-compatible storage | Put a unique synthetic object, read and checksum it, retry the same key, then remove it. | Prove old credentials fail after rotation, existing-object read/removal remains possible during write lockout, and the canary leaves no object behind. |
| Payout | None until a live hosted-verification/transfer adapter has been selected, contracted, and implemented. | Keep the provider disabled and do not record a passed run. |

The payment drill follows the providers' documented asynchronous model: verify signed webhook origin, accept duplicates safely, and use provider status queries for pending or missed events. Paystack documents signed webhooks and polling, plus asynchronous refund states; Flutterwave likewise requires signed webhooks and recommends polling as a backup. Sendbox documents authenticated shipment-list reads and a separate quote endpoint; a quote returns courier rates and does not create a shipment. The MinIO drill uses the SDK's bucket-existence, put/get/stat/remove operations. See the [Paystack webhook guide](https://paystack.com/docs/payments/webhooks/), [Paystack refund guide](https://paystack.com/docs/payments/refunds/), [Flutterwave webhook guide](https://developer.flutterwave.com/docs/webhooks), [Sendbox quote guide](https://docs.sendbox.co/shipping/request-shipping-quotes), and [MinIO JavaScript SDK reference](https://docs.min.io/aistor/developers/sdk/javascript/api/).

## Future Neo Core live connection adapters

The [Neo Core connection framework](../platform/neo-api/src/neo-core/external-connections.ts)
supports fixtures bound to one workspace and provider target in local and test environments.
It has no live adapter, HTTP connection endpoint, or worker registration. Each future live
adapter needs its own certification issue before it can be enabled. Link that issue from the
adapter PR and record the operations owner, approved canary and cleanup plan, exact
deployment environment, capability, provider and account/target label, adapter version,
credential rotation label, and deployed callback URL.

Attach dated, redacted results for the applicable checks in the drill matrix. Include workspace
and scope isolation, credential rotation and revocation, signature and replay rejection,
idempotency, timeout/retry, reconciliation, recovery and rollback. Link the immutable
certification record for that exact target. Use safe references and counts in the issue and
keep credential material in the secret store. The adapter must fail closed if certification
is absent, failed, expired, revoked, or bound to a different target. Keep the refusal test
with the framework and exercise the real connection entry point with a fixture. Passing
fixture tests alone does not enable a live adapter.

### Connection credential coverage

The [connection framework tests](../platform/neo-api/test/neo-core-external-connections.test.ts)
scan these paths for synthetic credentials and guard against new source and script consumers
that would need coverage. The scan matches each whole credential in its raw, URL, JSON, base64,
base64url and hex forms, and any fragment of ten or more characters in lowercase or uppercase.
Encoded fragments, such as base64 of part of a credential, are not matched.

| Sink | Paths scanned | Credential boundary checked by the tests |
| --- | --- | --- |
| Connection entry points | `connect`, `inspect`, `list`, `enqueue`, `dispatch`, `receiveWebhook`, `revoke`, `thrown refusals` | The test scans service results, ignored webhook responses, and thrown refusal messages, properties and JSON. It exercises invalid input, authorization, missing records, conflicts, and blocked operations. |
| Structured logs and process output | `observability writer`, `stdout`, `stderr` | The test captures structured logs and both process streams, including console output. |
| Provider health and metrics | `/health/providers` | The provider health response is scanned. The fixture produces no provider metrics. |
| Workspace audit | `audit events` | The test scans persisted connection audit events. |
| Public registration | `registration redirect`, `registration page` | Registration uses the published form and has no connection credential input. |
| Operator programme reports | `report page`, `insights response` | Both responses use scoped programme facts. |
| Workspace snapshot and report CSV | `workspace snapshot`, `report CSV` | The snapshot uses workspace, membership and audit metadata. The CSV uses scoped report rows. |
| Programme insights planner input | `selector input` | The test captures fact IDs, kinds, confidence and counts passed to the selector. The connection framework has no registered planner consumer. |

### Provider registry credential coverage

The [registry test](../platform/neo-api/test/provider-registry.test.ts) creates a real connection with synthetic credentials before migration 176. It scans for the raw credential markers, the stored envelope and the registry's operator secret reference.

| Sink | Paths scanned | Credential boundary checked by the test |
| --- | --- | --- |
| Registry HTTP | `operator JSON responses`, `refusal and failure responses` | Drafts, history, exports and errors redact credentials and credential references. |
| Registry history | `persisted audit rows` | Publication audit records store the actor and revision ID. The revision keeps the reason and changed field names after staff erasure. |
| Registry discovery and legacy link | `published candidate`, `tenant-scoped connection link` | Discovery returns the redacted manifest. The legacy join returns stable IDs for the authorized workspace. |
| Registry logs | `observability writer` | Request logs and a database failure are scanned for the same markers. |

## Evidence-only provider canary runner

The non-default canary runner supports `whatsapp`, `meta_catalogue`, `payment`, `refund`, `logistics`, and `object_storage`. It writes a mode-0600 evidence file, hashes provider references and object keys, redacts secret-bearing fields, never opens the Neo database, never records certification, and never enables a capability. Before any provider call it requires an explicit non-local `PROVIDER_CERTIFICATION_ENVIRONMENT` and the capability's explicit non-secret `*_CREDENTIAL_VERSION`; implicit `local`, test/development labels, missing versions, and `unversioned` targets are rejected. Meta, payment, and courier probes use safe account/list reads, an invalid-credential probe, a bounded timeout probe, and a recovery read. MinIO validates the existing bucket with current/invalid/current credentials but leaves timeout evidence for operator review because the SDK bucket-read contract is not cancellable.

Start with a read-only probe. The environment must exactly match `PROVIDER_CERTIFICATION_ENVIRONMENT`, and an existing evidence file is not overwritten unless `--overwrite` is explicit:

```sh
npm run providers:canary -- whatsapp \
  --confirm-live=production-lagos-1 \
  --output=/secure/path/meta-whatsapp-canary.json

npm run providers:canary -- meta_catalogue \
  --confirm-live=production-lagos-1 \
  --output=/secure/path/meta-catalogue-canary.json

npm run providers:canary -- payment \
  --confirm-live=production-lagos-1 \
  --output=/secure/path/paystack-payment-read-canary.json

npm run providers:canary -- logistics \
  --confirm-live=production-lagos-1 \
  --output=/secure/path/kwik-logistics-read-canary.json

npm run providers:canary -- object_storage \
  --confirm-live=production-lagos-1 \
  --output=/secure/path/minio-read-canary.json
```

External mutations require additional exact confirmation. Use only designated canary recipients, accounts, transactions, and the smallest approved amount:

```sh
npm run providers:canary -- whatsapp \
  --confirm-live=production-lagos-1 \
  --send-message \
  --confirm-recipient=+234... \
  --output=/secure/path/meta-whatsapp-send-canary.json

npm run providers:canary -- payment \
  --confirm-live=production-lagos-1 \
  --initialize-payment \
  --confirm-provider=paystack \
  --customer-email=provider-canary@example.com \
  --amount=10000 \
  --output=/secure/path/paystack-payment-action-canary.json

npm run providers:canary -- refund \
  --confirm-live=production-lagos-1 \
  --execute-refund \
  --confirm-provider=paystack \
  --provider-reference=<designated-payment-reference> \
  --provider-transaction-id=<designated-provider-transaction-id> \
  --reason="Approved Phase 4.6 canary" \
  --amount=10000 \
  --output=/secure/path/paystack-refund-canary.json

npm run providers:canary -- logistics \
  --confirm-live=production-lagos-1 \
  --quote-shipment \
  --confirm-provider=kwik \
  --logistics-fixture=/secure/path/kwik-canary-route.json \
  --output=/secure/path/kwik-quote-canary.json

npm run providers:canary -- object_storage \
  --confirm-live=production-lagos-1 \
  --exercise-object-storage \
  --confirm-provider=minio \
  --output=/secure/path/minio-lifecycle-canary.json
```

A product-card device check may update and resend one already-synced catalogue item without enabling bulk catalogue sync. It runs only inside the production deployment, requires the exact configured catalogue, existing retailer ID, expected seller, configured closed-beta tester, and deployed environment, and proves that cart/order/payment/shipment counts remain unchanged:

```sh
npm run meta:product-card:canary -- \
  --confirm-live=production-lagos-1 \
  --confirm-catalog-id=<configured-catalog-id> \
  --confirm-retailer-id=<existing-synced-retailer-id> \
  --confirm-seller=<expected-visible-seller> \
  --confirm-recipient=<configured-test-phone>
```

This is a designated SKU canary, not certification and not permission to bulk-sync the catalogue. After Meta accepts the catalogue batch, the command retries only the exact `131009` product-not-indexed response for that retailer ID, with bounded backoff for up to ten minutes; every other provider error fails immediately. It never re-uploads the item during that wait. The operator must inspect the newly sent card on the physical device and record whether the visible description begins with `Sold by {seller}`.

The logistics fixture must be a protected JSON file declaring `live: true`, the exact `environment` and selected `provider`, a non-secret label, canonical Nigerian pickup/delivery contacts and addresses, `totalValue` in NGN minor units, and `weightKg`. The quote canary hashes the fixture and provider reference in evidence and never persists the addresses. It cannot book a shipment: neither current adapter exposes a cancellation contract that could prove cleanup after a booking. An approved booking, callback, cancellation, and reconciliation drill therefore remains operator-run and operator-reviewed.

```json
{
  "live": true,
  "environment": "production-lagos-1",
  "provider": "kwik",
  "label": "Approved Lagos canary route",
  "pickup": {
    "id": "canary-pickup",
    "recipientName": "Approved Canary Pickup",
    "phoneNumber": "+2348000000000",
    "line1": "approved canary pickup address",
    "city": "Ikeja",
    "state": "Lagos",
    "country": "NG"
  },
  "delivery": {
    "id": "canary-delivery",
    "recipientName": "Approved Canary Delivery",
    "phoneNumber": "+2348111111111",
    "line1": "approved canary delivery address",
    "city": "Yaba",
    "state": "Lagos",
    "country": "NG"
  },
  "totalValue": 10000,
  "weightKg": 0.5
}
```

The MinIO action uses a unique synthetic key, refuses to create a missing bucket, writes and checksum-reads the object, repeats the same-key write/read, removes it in `finally`, and confirms absence with `statObject`. A cleanup failure remains failed evidence and must be resolved before the process exits the incident window. Successful object cleanup is recorded but does not pass the separate deployment/credential rollback check; that still needs reviewed operator evidence.

Payment/refund and logistics fixture values are bounded. A provider action failure is captured as failed evidence instead of losing the run. If current credential validation or recovery fails, the requested action is skipped.

Safe automated reads cannot prove deployed callback routing/signatures, duplicate delivery, command retry, ambiguous outcomes, reconciliation convergence, a controlled outage, or rollback. Those checks remain `failed` with `manualRequired=true`; a successful API response alone never changes them to passed. After the operations owner reviews provider dashboards and Neo inbox/outbox/reconciliation records, an exact-target observation file may be merged with `--observations-file=/secure/path/reviewed-observations.json`. It must declare `live: true`, repeat the canary output's complete `target`, identify `reviewedBy` and `sourceReference`, and provide unique applicable checks with timestamps. A target mismatch or duplicate check is rejected.

Only an output with `summary.readyToRecord=true` is eligible to produce a passed certification that enables the exact capability. A complete failed run may be recorded for audit, but it receives no expiry and cannot enable anything. The recorder itself makes no provider calls and independently rejects missing, stale, or cross-target `capability`/`target` evidence instead of replacing those fields with current configuration. The Paystack payout adapter is implemented, but payout remains blocked until its exact deployed target is deliberately enabled, certified, and reconciled. Courier booking remains limited to the selected closed-beta boundary until its exact target and cancellation/cleanup procedure are certified.

## Record, inspect, and revoke

Record only after the live evidence has been reviewed:

```sh
npm run providers:certify -- record payment \
  --evidence-file=/secure/path/paystack-payment-evidence.json \
  --idempotency-key=production-lagos-1-paystack-payment-2026-07-a \
  --confirm-environment=production-lagos-1 \
  --expires-days=30 \
  --actor=<admin-id>
```

Inspect immutable history:

```sh
npm run providers:certify -- status production-lagos-1
curl -fsS https://api.withneo.app/health/providers
```

The health route exposes only capability, provider, whether certification is required, current validity, and expiry. It does not expose credential versions or evidence.

Revoke before rotation, rollback, callback migration, incident containment, or when evidence is suspect:

```sh
npm run providers:certify -- revoke <run-id> \
  --reason="Credential rotation started" \
  --actor=<admin-id>
```

After rotation, update the non-secret credential-version label, restart the deployment with new credentials, repeat the full drill, and record a new run. Never relabel old evidence for a new credential, environment, provider, adapter, or callback; the recorder rejects it.

## Managed lifecycle fixture: local qualification and stop/drain

The managed provider lifecycle (`neo-fixture-provider-v1`) is a fixture. It needs `APP_ENV` set to `local` or `test`, `NEO_PROVIDER_LIFECYCLE_FIXTURE_ENABLED=true`, PostgreSQL, and an isolated fixture database passed in by the composition. No normal start path passes one, so it stays off. It opens no network connection and holds no provider credential.

Qualify it from `platform/neo-api` against a disposable PostgreSQL database:

```bash
NEO_TEST_POSTGRES_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE \
  node --test --test-concurrency=1 --test-force-exit --import tsx test/provider-lifecycle*.test.ts test/provider-recovery.test.ts
```

Before an application rollback:

1. Commit the persisted environment stop. There is no operator route for it yet; only the lifecycle service (`setAdmissionStop`) sets it.
2. Keep the fence-aware workers running. Each pass cancels queued and unmarked managed commands, and moves a marked attempt to reconciliation once its lease and dispatch deadline have passed. A disabled process setting cancels nothing.
3. Settle reconciling attempts from the original receipt, through `/reminder/{id}/recover` or the signed receipt callback. Never replay them.
4. Start an older worker only when no managed command is `pending`, `retry` or `processing`, or when that worker cannot reach those rows. Older binaries have no managed claim filter.
5. Keep the forward schema, the stop, the fences and the audit history. Reopen with a reviewed action after compatible workers return.

## Rollback and incident response

1. Disable the affected product kill switch and automated commerce writes when the provider can affect money, inventory, or fulfilment.
2. Revoke the certification; runtime gates stop new external side effects immediately.
3. Keep callback workers and reconciliation reads operating unless the callback itself is compromised.
4. Inspect durable inbox/outbox records, provider status, unresolved attempts, balances, and audit logs. Do not blindly replay an ambiguous command.
5. Restore the previous known-good adapter/credential/callback only if its exact certification remains valid; otherwise run a new drill.
6. Record the failed run and incident references without secrets, clean canary artifacts, and do not re-enable the capability until a new passed certification exists.
