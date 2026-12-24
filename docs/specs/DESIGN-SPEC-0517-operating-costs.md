# Neo operating costs

Part of #517, #98 and #711. The dashboard reads operating evidence separately from customer billing. Payments, customer credits, notifications and entitlements keep their existing authorities.

## Pricing and records

Migration 187 stores immutable rates and dated FX. All amounts are decimal strings in currency minor units. NGN is in kobo. Token prices keep up to 18 decimal places in minor units. Quantities keep their native unit, including `byte`, `second`, `gb_second`, `token` and `request`. Tier boundaries are based on total eligible usage, including the free allowance. Charges apply only after the allowance. [Google’s worked pricing example](https://developers.google.com/maps/billing-and-pricing/pricing) shows the free requests counting toward the first tier. Historical events pin the versions they used, and a superseding price never reprices an existing event.

Use `loadProviderPricing(db, JSON.parse(contents))` from `shared/costs/pricing-import.ts` to load the [sourced rate card](../neo-core/0517-provider-pricing.json) through an authorised database session. Re-importing unchanged rows is safe. Changed rows append a new version and preserve the version pinned on each recorded event. A missing effective date starts on the verified date. Unknown rates and conditional records that require a contract or invoice remain unpriced. Rates and FX are privileged data writes. There is no startup seed or default exchange rate. Firecrawl uses the sourced Free plan pay-as-you-go rate as a reference estimate. Account-specific charges need the applicable contract or invoice.

Call `recordCost(db, input)` from a trusted service after observed usage. Supply a service-generated operation ID, attempt ID and category, plus the trusted owner, scope, outcome and occurrence time. A verified zero and an unknown amount have distinct states. Receipts and reconciliation references identify a charge line, and a retry with a new attempt ID can incur its own cost. `adjustCost(db, input)` appends a full replacement for an earlier amount. Reports select one revision for each charge. Later evidence can replace a pending observation with actual usage or an estimate. An observation failure after provider settlement leaves a scoped gap that clears when observation succeeds. Use `avoidedNgnMinor` for separately evidenced savings. Model cache savings use the same dated, flat verified rates and FX as the recorded tokens. Saving evidence never subtracts from expenses.

Model settlement uses the existing #175 reservation, token evidence and final decision. Firecrawl is metered at the read settlement boundary. `recordWhatsAppCost` accepts category, charge outcome and a trusted billing-account label. For service messages the label identifies the business phone, and the caller supplies the account timezone or billing month. For utility and authentication volume tiers the label identifies the business portfolio. Use opaque IDs and charge-line references. Store no message body, document, URL from a read or credential.

Shared cost allocation takes a current overhead event, expected version and equal or weighted recipient shares. It rounds shares down to the stored precision and retains the difference as unallocated overhead. Corrections restate shares on the latest existing basis and keep the rounding remainder in overhead. Erasure purges identifiable evidence or shares. Anonymous provider volume counters retain consumed allowance.

## Operating budget

`reserveOperatingCost` checks applicable immutable day or month policies before dispatch, within the owner scope transaction. The price bound ignores free allowances and uses the highest applicable marginal rate. A policy can combine workspace, customer, task, provider, capability and `budgetCategory`. Labels and limits are supplied as data. A null-limit version retires the previous setting for that scope. The caller may dispatch on `reserved` or `unlimited`. An unlimited scope has no policy and creates no hold. The response includes soft threshold IDs, or a hard pause and its policy ID. A repeat reservation returns `replay`. `settleOperatingCost` and `reconcileOperatingReservation` clear completed holds, including estimated and unpriced results. Completed estimates count as spend in their period. Unpriced results stay visible and can still block a limited scope. Committed spend counts throughout its period, even if it has a later operation timestamp. Unknown and in-flight operations keep their hold across periods. A workspace billing operator can call `releaseOperatingReservation` with a reason code to clear a stuck hold. The release records the actor and timestamp and preserves any recorded spend. Firecrawl honours the pause before its first provider request. Model calls continue to use #175.

## Dashboard query

`readOperatingCostReport(db, { actorUserId, workspaceId, period, asOf?, capability?, correlationId?, from?, until? })` requires `workspace.view_audit`. Use `today`, `month` or `custom`; custom requires both dates and uses a half-open UTC range. `asOf` controls late revisions, reversals and report cutoffs. The workspace and environment are resolved server-side.

The response includes:

- Known NGN spend and actual, estimated, adjusted, allocated, direct, overhead, failure, retry and avoided amounts. Counts and native quantities show missing prices, pending usage, missing FX and unresolved observation gaps. Separate reservation totals show still-held cost, including older reservations that still affect capacity.
- Group totals by customer, capability, provider, model and configured budget category. Customer references are opaque and scoped to the workspace. The response also lists active budget targets. Use both filters to read an individual journey. Include its canonical task ID on the relevant events so completed task evidence can supply the denominator.
- Recognised revenue from platform revenue journal entries with a verified `neo_task` source. An entry or reversal counts in the window where it was recognised. The current journal links to tasks, so capability- or correlation-filtered reports show revenue as missing. Gross checkout and vendor liabilities are excluded. Missing evidence returns null. Recognised revenue is currently available only where the existing ledger has that explicit attribution. The query does not infer task links from payments or subscriptions.
- Contribution, margin, cost per completion, median and nearest-rank p95. Successful outcomes are completed root tasks from #496. Overall cost per completion includes failed and retry spend in the report window. Median and p95 use completed tasks with priced evidence in that window. Zero completions or zero revenue produce null for the corresponding division.

## Unmetered seams

| Runtime path under `platform/neo-api/src` | Calls without automatic cost events |
| --- | --- |
| `shared/whatsapp-provider.ts` | Standard WhatsApp model planner, about/reply generation, model-provided web lookup, direct and existing outbox sends, Meta media upload/download, catalogue, and Flow/Graph calls. The separate notification dispatcher can use the exported recorder. |
| `shared/conversation-review.ts` | Model grading, review and retry attempts. |
| `shared/payments.ts`, `neo-core/programme-payment-intents.ts` | Paystack and Flutterwave checkout initialisation, charge/verification, refunds, status lookups, and programme sandbox checkout. |
| `shared/payout-provider.ts`, `shared/identity.ts`, `shared/nin-verification.ts` | Paystack recipients, transfers, transfer reconciliation, balance, bank account resolution and Dojah NIN checks. |
| `shared/shipments.ts` | Kwik and Sendbox delivery quotes, booking and tracking. |
| `shared/uploads.ts`, `entry/neo-document-scanner.ts` | Object storage requests and capacity, plus local document scan work. |
| `homes/homes-workplace-places.ts`, `homes/mobile-maps-details/places.ts`, `homes/mobile-maps-details/providers/` | Places, geocoding, amenities, routing and tile reads. |
| `neo-core/browser-runtime.ts`, `shared/guarded-https.ts`, `shared/provider-canary.ts` | Browser fixture usage, arbitrary qualified integration reads and provider certification/canary calls. |
| Source integration pending | Transcription, image processing, hosting, email and operator time. The cost recorder accepts measured usage for these sources when an adapter supplies it. |

Firecrawl bills aggregate read credits. Its polls and read follow-ups are part of the original read's cost. A tiered credit correction needs a verified invoice amount. Historical usage predating the recorder has no automatic backfill.
