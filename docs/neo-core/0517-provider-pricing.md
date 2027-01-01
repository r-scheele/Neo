# Neo provider list pricing

Verified **2026-12-24** against official provider pages only. Machine-readable records are in
[0517-provider-pricing.json](0517-provider-pricing.json). This extends the read-only
`0515-notification-policy-research.md` Meta research with the 2026-10-01 pricing changes and details.

## What the code actually integrates

| Provider | Configured product / model / operation | Code evidence |
|---|---|---|
| Meta | WhatsApp Cloud API (Graph `v25.0` default): templates, media, interactive, Flows | `platform/neo-api/src/shared/whatsapp-provider.ts` |
| OpenAI | Responses API; default planner/reply model `gpt-5.6-luna`; quality reviewer default `gpt-5.4-nano` | `src/shared/whatsapp-provider.ts`, `src/shared/conversation-about-neo.ts`, `src/shared/conversation-review.ts` |
| DeepSeek | OpenAI-compatible config in `.env.example`: `AI_DRAFT_BASE_URL=https://api.deepseek.com/v1`, `AI_DRAFT_MODEL=deepseek-chat` | `platform/neo-api/.env.example`; transport also accepts `DEEPSEEK_API_KEY` |
| Firecrawl | v2 `search`, `map`, `scrape`, JSON `extract`, `crawl`, `batch/scrape` | `src/neo-core/firecrawl-http.ts`, `firecrawl-reads.ts` |
| Paystack | Local checkout/charge, refunds, bank-account resolve, payouts, balance | `src/shared/payments.ts`, `payout-provider.ts`, `identity.ts`, `src/neo-core/programme-payment-intents.ts` |
| Flutterwave | NGN hosted checkout (`card,banktransfer,ussd`) and refunds | `src/shared/payments.ts` |
| Dojah | NIN lookup `/api/v1/kyc/nin` | `src/shared/nin-verification.ts` |
| Google Maps Platform | Places API (New) Nearby Search; Routes API Compute Routes (driving/walking/transit) | `src/homes/mobile-maps-details/providers/{amenities,routing}.ts` |
| openrouteservice | Optional directions adapter (driving/walking); default routing is free OSRM | `src/homes/mobile-maps-details/providers/routing.ts`, `registry.ts` |
| Sendbox / Kwik | Delivery quote, booking, tracking | `src/shared/shipments.ts` |
| MinIO | S3-compatible private object storage through `@aws-sdk/client-s3` | `src/shared/uploads.ts` |

Configured local/free components: OSRM, Overpass, Nominatim, OpenStreetMap tiles; local document
scanner executable; local ffmpeg media processing; local-only browser fixture (`neo_browser_run`,
loopback `127.0.0.1:948x`, no paid browser provider). No real adapter exists for Anthropic, Bachs,
Termii/SMS, email, speech transcription, OCR/image generation or Cloudflare R2/AWS S3 specifically.
`Bachs` appears only in payment-evaluation documentation, not in runtime provider code.

## Meta WhatsApp Nigeria — 2026-10-01 update

Official USD rate card effective **2026-10-01** (only delivered messages are charged; user-to-business
messages are free). The preliminary figures were checked and match the official CSV rate card:

| Category | USD per delivered message |
|---|---:|
| Marketing | `0.0516` |
| Utility | `0.0067` |
| Authentication | `0.0067` |
| Authentication-international | `0.075` |
| Service | `0.0067` |

- **Service messages:** Meta resumed per-message charging. Each **business phone number** gets
  **1,000 free delivered service messages per month**, no rollover, reset at 12:00 in the messaging
  account timezone. The 1,001st delivered service message costs `0.0067`. Without a payment method,
  service messages beyond the free tier are not delivered.
- **Free entry point (FEP) window:** a Click-to-WhatsApp ad click on Android/iOS opens a customer-service
  window; a business response within it opens an FEP window of **up to 7 days**. Marketing, utility,
  authentication and service messages are free while open; Meta Business Agent messages remain charged.
  The window is shared for the business-user pair across Messaging accounts; FEP messages do not count
  toward volume tiers.
- **Utility in an open customer-service window:** as of 2026-10-01 these are `regular` billable at
  `0.0067` (previously `free_customer_service`), and count toward utility volume tiers.
- **Volume tiers:** apply only to **utility and authentication** (and authentication-international)
  messages. They are market-category specific, aggregated at the **business-portfolio level** across
  all Messaging accounts per month, reset monthly, and only charged messages count. Nigeria monthly
  tiers (USD per delivered message):

| Monthly messages | Utility | Authentication | Authentication-international |
|---|---:|---:|---:|
| 0–100,000 / 0–300,000 / 0–300,000 | `0.0067` | `0.0067` | `0.075` |
| next band to 1M / 2M / 2M | `0.0064` | `0.0064` | `0.0713` |
| to 4.5M / 10M / 10M | `0.0060` | `0.0060` | `0.0675` |
| to 40M / 20M / 20M | `0.0057` | `0.0057` | `0.0638` |
| to 80M / 40M / 40M | `0.0054` | `0.0054` | `0.0600` |
| above 80M / 40M / 40M | `0.0050` | `0.0050` | `0.0563` |

Authentication-international applies only to eligible businesses (>750,000 authentication messages
outside customer-service windows in a moving 30-day period across all accounts) whose primary business
location is outside the recipient market. Meta's pricing page also lists future 2027-01-01 updates
(USD decreases for India/Indonesia; Colombia increases). The USD card effective 2027-01-01, read on that date, keeps
every Nigerian price above unchanged. It also lists Meta Business Agent at `$2.00/1M tokens`;
Meta Business Agent has no code path in Neo. Source:
[Meta pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing) and
its official USD rate-card/volume-tier CSV links (downloaded 2026-12-24).

**Tax on these prices is not established (checked 2027-01-01).** Meta's pricing page does not mention tax or VAT, and its
help pages could not be read. Nigerian VAT is [7.5%](https://stripe.com/resources/more/nigeria-vat-rate-explained), and
in 2022 Meta was [reported](https://21stcenturychronicle.com/facebook-begins-vat-deductions-gives-nigerians-15-days-to-update-records/)
to add it to Nigerian advertisers' bills, which is not evidence for WhatsApp messages. A paid invoice for the account
would settle it. Until then the one staging reminder test sets aside 30% above the list price, more than the highest
standard VAT anywhere ([27%, Hungary](https://taxfoundation.org/data/all/global/value-added-tax-vat/)). The 30% is a
reserve for that test, not a price: the recorded rates stay exactly as Meta lists them.

## Other verified results

- **OpenAI:** `gpt-5.6-luna` standard short-context `$0.20` input / `$1.20` output / `$0.02` cached per
  1M tokens (long-context `$0.40` / `$1.80` / `$0.04`); `gpt-5.4-nano` `$0.20` / `$1.25` / `$0.02`.
  [Official pricing](https://developers.openai.com/api/docs/pricing).
- **DeepSeek:** the configured `deepseek-chat` is **not listed** on the official page, which lists
  `deepseek-flash` and `deepseek-v4-pro`; record is null/unverified rather than guessed.
  [Official pricing](https://api-docs.deepseek.com/quick_start/pricing).
- **Firecrawl:** effective 2026-12-21: Free 1,000 credits/month; Hobby `$19`/mo (`$16` annual, 15k),
  Standard `$99` (`$83`, 100k), Growth `$399` (`$333`, 500k), Scale `$749` (`$599`, 1M). Credits:
  search 2 per 10 results; map 1/call; scrape/crawl/batch 1/page; JSON extract 5/page. Operation rows
  use the official Free pay-as-you-go credit rate (`$0.002`/credit); plan rows carry included credits
  and lower bundle rates. [Official pricing](https://www.firecrawl.dev/pricing.md).
- **Paystack:** Nigeria local transactions `1.5% + NGN 100`, cap `NGN 2,000`, fixed fee waived under
  `NGN 2,500`; NGN transfers `NGN 10` (≤5,000), `25` (5,001–50,000), `50` (>50,000), stamp duty
  `NGN 50` at ≥10,000; Account Number Resolve API free; refunds: original charge non-refundable, no
  separate fee published. Official pricing page returned 403, so Paystack-owned support pricing
  articles were used.
- **Flutterwave:** Nigeria local payments `2%` (`1.4%` transaction + `0.6%` platform), plus `7.5%` VAT
  on fees; refund fee not listed. [Official pricing](https://flutterwave.com/ng/pricing/).
- **Google Maps Platform:** Nearby Search Pro `$32`/1,000 (5,000 free/month; field mask includes
  `places.location`); Routes Compute Routes Essentials `$5`/1,000 (10,000 free); Pro `$10`/1,000
  (5,000 free; `TRAFFIC_AWARE`). Transit SKU mapping is not explicit on the page, so that row is
  null/unverified. [Pricing](https://developers.google.com/maps/billing-and-pricing/pricing).
- **openrouteservice:** Standard plan `0 EUR`, 2,000 directions/day (40/min); official account plan
  page is JS-rendered. **Dojah:** official page advertises "as low as `$0.06`" / "`$0.04` per API
  call" by plan, not a NIN-specific rate -> null/unverified. **MinIO AIStor:** free single-node;
  paid Enterprise Lite/Enterprise are custom quotes -> null/unverified. **Sendbox/Kwik:** quote-based,
  no public list price; Kwik DNS failed and Sendbox `/pricing` returned 404.

## Load WhatsApp costs on staging

Use the migrated staging API container. First confirm that the checked-in Nigeria USD WhatsApp card
still applies to the account. Stop if it has changed. Obtain `databaseTargetSha256` independently
from the intended staging server’s `GET /health/providers`. Use the staging environment and its
production exclusion lists. The command rejects test schema overrides and database URL parameters
other than `sslmode`.

Provide a JSON object in a private file with these fields. An operator must verify the quote against
the cited source. The command checks the evidence fields offline and does not fetch or verify a feed.

- Set `currency` to `USD` and `confidence` to `verified`.
- Set `ngnPerUsd` to a positive decimal **string** in naira per US dollar, numerically equal to kobo per US cent.
- Supply a public HTTPS `sourceUrl` without credentials and UTC dates `effectiveOn`, `verifiedOn` and
  `expiresOn` in YYYY-MM-DD format. The quote must already apply and expiry is exclusive.

From `platform/neo-api`, run:

```sh
node --import tsx scripts/import-staging-whatsapp-pricing.ts "$STAGING_TARGET_SHA256" "$VERIFIED_FX_FILE"
```

The command loads only verified Meta WhatsApp NG/USD records from the linked JSON and the supplied
USD quote in one transaction. Repeating identical inputs adds nothing. A different existing NG WhatsApp
card, a conflicting same-day quote or a newer active quote stops the import. No template approvals,
sends or spending permissions are created. Check locally with an isolated PostgreSQL test database
using `node --import tsx --test test/staging-whatsapp-pricing.test.ts`.
