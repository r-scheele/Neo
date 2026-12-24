# Job-application journey economics

Owner issue: [#812](https://github.com/r-scheele/Neo/issues/812). Written 2026-12-24. Every figure here is a forecast from labelled inputs. Neo has no job-application journey in production, no measured usage for it and no Firecrawl spend, so **no saving has been realised**.

## Run it

```bash
cd platform/neo-api
node scripts/operating-cost-model.mjs --journey            # tables
node scripts/operating-cost-model.mjs --journey --json     # per line, category, volume and fleet
node --import tsx --test test/operating-cost-journey.test.ts
```

Inputs are in [operating-cost-model.journey.json](../../platform/neo-api/scripts/operating-cost-model.journey.json), each marked `documented` (official page and date) or `hypothetical`. None is `measured` yet. To drop in a benchmark, replace the entry with `{"basis": "measured", "value": …, "source": {"title", "date", "path"}}`, using one quantity per native unit (request, byte, second) as the #517 cost events do. A `null` value makes the line and every total that depends on it unknown, not zero.

The fixture is `bench-job-monthly-v1` (30 days, 300 confirmed applications, 60 failed or interrupted attempts, 1,500 search results, 600 detail reads, daily reports). The model uses its volumes, not an executed run. The adverse case assumes 240 confirmed and 150 failed. WhatsApp and conversation inputs are marked `owner: notification-thread` for that thread to replace.

## Verdict

NGN per fully active customer per month, strategy C (local reader, shared discovery, own Playwright), planning rate NGN 1,500 per USD (adverse 1,700):

| Customers | Optimised | Expected | Adverse |
| ---: | ---: | ---: | ---: |
| 10 | 18,913 | 27,444 | 96,270 |
| 40 | 6,935 | 13,722 | 66,981 |
| 100 | 4,666 | 11,077 | 61,702 |
| 1,000 | 3,468 | 8,906 | 58,349 |
| 100,000 | 3,305 | 8,614 | 58,059 |

| Target | Expected case | Optimised case | Confidence |
| --- | --- | --- | --- |
| Below NGN 8,000 | **No** at any modelled volume | Yes from about 32 customers | Low |
| NGN 6,500 | No | Yes from about 46 customers | Low |
| NGN 5,000 | No | Yes from about 83 customers | Low |

- The NGN 8,000 ceiling is **not demonstrated**. At 40 customers the expected margin is 45.1% at NGN 25,000 and 54.0% at NGN 30,000, against a 68% minimum. Cost per confirmed application is NGN 46 (NGN 30 at 1,000 customers).
- Confidence is low because token counts, browser duration and memory, support time, message counts and discovery sharing are all assumptions. Documented prices are solid; the quantities are not.
- Largest cost in the expected case: at 40 customers, mostly idle servers (infrastructure NGN 3,554 plus browser NGN 2,448) and AI (NGN 3,410). From 1,000 customers AI is largest (NGN 3,410), then WhatsApp (NGN 1,497) and support (NGN 1,375).
- A route to about NGN 7,844 at 40 customers (NGN 4,364 at 1,000) exists only if all of these hold together: tailoring, form and verification output halved; no premium-model escalation; AI review of only half the reads; 90-second browser sessions at 450 MB; no spare browser server; 19 support minutes; 50 paid WhatsApp messages; 5% contingency. None is proven. Treat it as the engineering list, in rough order of value: browser redundancy, WhatsApp volume, AI output tokens, escalation share, support.
- Without mandatory Firecrawl: Neo requires no subscription today because the adapter is disabled and this journey does not exist. The model says running it ourselves is cheaper than Firecrawl from about 6 customers (expected), before counting the engineering and maintenance effort, which the model does not price.

### Needs a live pilot before it can be trusted

Browser seconds, CPU, peak memory and bytes per real permitted form; completion and handoff rate; tokens and model quality per tailored application; support minutes; delivered messages per customer; how much discovery is shareable; whether official feeds give 1,500 relevant results without web search; whether any employer source permits automated submission at all.

## Scenarios, strategies, scales and exchange rate

Expected case, NGN per customer per month:

| Customers | A hosted Firecrawl | B local reader, paid browser | C own execution | D C plus 8% paid fallback |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 181,812 | 181,812 | 216,471 | 247,821 |
| 10 | 34,703 | 30,578 | 27,444 | 30,579 |
| 40 | 21,444 | 18,144 | 13,722 | 14,712 |
| 100 | 15,927 | 15,349 | 11,077 | 12,133 |
| 1,000 | 15,842 | 13,598 | 8,906 | 9,565 |
| 10,000 | 16,130 | 13,856 | 8,636 | 9,287 |
| 100,000 | 16,165 | 13,892 | 8,614 | 9,302 |

A and B use Firecrawl Interact as the paid browser comparator (2 credits per minute code-only, 7 with a prompt). From 1,000 customers A exceeds the 1,000,000-credit Scale plan and its concurrency limit, so those rows extrapolate list top-up rates that Firecrawl may not offer. No strategy E is modelled: merging the app and database servers saves little and putting browser execution beside the database is not acceptable.

Strategy C at 40 customers by exchange rate (NGN per USD):

| Rate | Optimised | Expected | Adverse |
| ---: | ---: | ---: | ---: |
| 1400 | 6,560 | 12,939 | 56,849 |
| 1500 | 6,935 | 13,722 | 60,227 |
| 1600 | 7,310 | 14,504 | 63,604 |
| 1700 | 7,686 | 15,286 | 66,981 |
| 2000 | 8,811 | 17,633 | 77,113 |

CBN's central rate on 2026-12-24 was 1,396.96. Using DeepSeek flash at peak price instead of `gpt-5.6-luna` changes the expected case from 13,722 to 14,171; model choice should follow measured quality, not list price.

**Quality, coverage, completion rate, accuracy, freshness and latency were not compared.** No equivalent controlled workload has been run across the strategies, so this is a cost comparison only. A has general web search; B and C rely on official feeds, whose coverage of real vacancies is unknown. B to D add servers, patching and on-call work that A does not.

### Capacity

Browser capacity per server is `floor(min((RAM × utilisation − OS reserve) / peak session memory, vCPU × utilisation / (CPU seconds / wall seconds)))`. Required sessions come from monthly attempts, retries, session seconds, a daily window and a peak factor. The cheapest candidate fleet is chosen and spares are added, so idle time is paid for. Reader CPU is carried by the application fleet and browser servers are billed only in the browser line, so nothing is counted twice. Expected case: 6 concurrent sessions at 40 customers (2 × CPX32), 132 at 1,000 (11 × CPX42), 13,200 at 100,000 (944 × CPX42). `customers_per_app_server` and `customers_per_db_server` are untested guesses, so database and application capacity are the weakest part.

## Audit of the NGN 11,110 estimate

The brief used 40 customers and NGN 1,500 per USD. Its derivation was not recorded.

| Line | Brief | Finding | Model, expected at 40 |
| --- | ---: | --- | ---: |
| Web discovery and browser | 5,025 | Not reproducible (USD 3.35). At current Firecrawl prices the same work is NGN 3,713 optimised, 9,713 expected, 38,208 adverse. It depends mostly on browser minutes and whether they are prompted. | 2,448 (own browser) |
| AI inference | 2,880 | USD 1.92. Plausible but unsupported: no token measurement. | 3,410 |
| WhatsApp | 905 | Exactly 90 paid messages at USD 0.0067; the rate is confirmed. The count is an assumption, and the 1,000 free service messages are per business number, not per customer. | 1,256 |
| Hosting, storage, email | 1,000 | NGN 40,000 (USD 26.67) a month for 40 customers does not cover the modelled redundant fleet. | 3,554 |
| Human support | 1,000 | 24 minutes at an assumed NGN 2,500 an hour. No evidence either way. | 1,375 |
| Payment processing | 300 | **Understated.** Paystack on NGN 25,000 is 1.5% + NGN 100 = NGN 475 (NGN 511 if 7.5% VAT is added to the fee). | 475 |
| Contingency | 0 | Omitted. | 1,204 |
| Total | 11,110 | | 13,722 |

Flutterwave would be 2% plus VAT on the fee (NGN 537.50), from the #517 price record, which is uncommitted and unreviewed.

## Prices used

All fetched 2026-12-24 from the providers' own pages. The model file carries the URL on each entry.

| Item | Price | Source |
| --- | --- | --- |
| Firecrawl Hobby / Standard / Growth / Scale | USD 19 / 99 / 399 / 749 for 15k / 100k / 500k / 1M credits; top-up USD 5 per 3,000 / 3,500 / 4,000 / 5,000 | <https://www.firecrawl.dev/pricing.md> |
| Firecrawl credits | search 2 per 10 results; scrape 1 per page; JSON +4; Interact 2 or 7 per minute; monitor 1 per page check | same |
| `gpt-5.6-luna` | USD 0.20 input, 0.02 cached, 1.20 output per 1M tokens | <https://developers.openai.com/api/docs/pricing> |
| Claude Sonnet 5.6 | USD 2 input, 0.10 cache read, 10 output | <https://platform.claude.com/docs/en/about-claude/pricing> |
| DeepSeek flash (peak; off-peak is half) | USD 0.30 input, 0.006 cached, 1.20 output | <https://api-docs.deepseek.com/quick_start/pricing> |
| WhatsApp Nigeria, delivered | USD 0.0067 utility, authentication and service; 0.0516 marketing | <https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing> (checked against the downloadable rate card) |
| Paystack local | 1.5% + NGN 100, cap NGN 2,000, NGN 100 waived under NGN 2,500 | <https://support.paystack.com/en/articles/2130306> |
| Hetzner CPX22 / 32 / 42 | EUR 16.99 / 30.49 / 59.49 a month excluding VAT; 20 TB EU traffic | <https://www.hetzner.com/cloud/regular-performance/> |
| DigitalOcean Basic 4 / 8 / 16 GiB | USD 24 / 48 / 96 a month | <https://www.digitalocean.com/pricing/droplets> |
| R2 storage | USD 0.0185 per GB-month (announced new rate) | <https://developers.cloudflare.com/r2/pricing/> |
| Resend | 3,000 free; USD 20 for 50,000; USD 0.90 per further 1,000 | <https://resend.com/pricing> |
| Exchange rates | 1,396.96 NGN/USD, 1,495.17 NGN/EUR | <https://www.cbn.gov.ng/api/GetAllExchangeRates> |

### Unconfirmed

- DigitalOcean traffic overage price (left `null`).
- Whether Paystack's list fee includes VAT.
- Hetzner stock: the pricing pages marked several plans, including the cheaper CX and CAX lines, unavailable. They are not used. Extra charges such as IPv4 are not included.
- The model assigns a 20% backup charge to every candidate (hypothetical for Hetzner).
- Firecrawl top-ups beyond the Scale plan.
- The configured DeepSeek draft model name, `deepseek-chat`, is not on DeepSeek's price list.
- No email provider is integrated; Resend is a candidate price only.

Not included: VAT on subscription revenue, salaries other than per-customer support, customer acquisition, refunds, chargebacks, engineering time and existing shared Neo hosting. The fleet is costed as if dedicated to this journey.

## Firecrawl capability inventory

"Adapter" is `platform/neo-api/src/neo-core/firecrawl-http.ts` and `firecrawl-reads.ts`: read-only, markdown only, and disabled by default (a resolver, a synthetic `.test` origin and the local or test environment are all required; #694 must qualify it). "Local reader" is `createPublicReader` in PR #813: **unmerged, and nothing calls it yet**. "Browser runtime" is `browser-runtime.ts`: a loopback fixture (`127.0.0.1:948x`) with inspect, submit and verify; Playwright is only a development dependency and drives a test fixture. No job discovery or job application code exists. Licences for candidates are in the [adoption register](OPEN-SOURCE-ADOPTION-REGISTER.md).

Rollback for every row today is the same and trivial: nothing has been switched over, so keep the adapter disabled. The column below says what rollback must be once a replacement is in use.

| Capability | Firecrawl unit cost | Neo today | Replacement status | Decision | Rollback once switched |
| --- | --- | --- | --- | --- | --- |
| Web search | 2 credits / 10 results | Adapter `search`, disabled | Not replaced | Use official feeds and shared index; general web search stays an optional fallback pending #693/#694 | Re-enable qualified adapter route |
| Website discovery | 1 per map call | Adapter `map`, disabled | Partial: local reader returns permitted links from one page | Reuse reader for approved hosts | Route flag back to adapter |
| Sitemap discovery | 1 per map call | Not implemented (adapter sends `sitemap: "skip"`; reader has none) | Not replaced | Add only if an approved source needs it | Disable the parser |
| Static fetch | 1 per page | Adapter `scrape`; guarded HTTPS client; local reader | Partial until #813 merges and is consumed | Local first | Route flag back to adapter |
| JavaScript rendering | 1 per page | None outside the adapter | Not replaced | Playwright under #171, only where permitted | Disable rendering route |
| HTML to markdown | included | Adapter only | Not replaced; reader emits plain text | Unnecessary unless a consumer needs markdown | Adapter |
| Structured extraction | +4 per page | Adapter `extract`, disabled; reader reads JSON-LD | Partial | Deterministic first, model only for gaps | Adapter for qualified hosts |
| Metadata | included | Local reader title, description, canonical URL | Replaced in code, unmerged | Keep local | Adapter |
| Batch scrape | 1 per page | Adapter `batch`, disabled | Not replaced | Use Neo's durable queue around single reads | Adapter batch |
| Crawl | 1 per page | Adapter `crawl`, disabled | Not replaced | Unnecessary for feed-based discovery | Adapter crawl |
| Monitoring | 1 per page check | No web monitoring (#633 open) | Not replaced | Conditional requests on Neo scheduling | Disable schedule |
| Link discovery | 1 per page | Local reader | Replaced in code, unmerged | Keep local | Adapter `map` |
| Change detection | 1 per check | Reader content hash, ETag, Last-Modified | Partial: no stored comparison | Store hashes under #633 | Full re-read |
| Browser execution | 2 to 7 per minute | Browser runtime fixture only; **adapter cannot** | Not implemented either way | Own Playwright (#171, #529) | Human handoff |
| Form inspection | 2 to 7 per minute | Fixture `inspect` only | Not implemented | Deterministic mappings, model for unfamiliar fields | Human handoff |
| Document retrieval | per page; PDF rate not verified | No web document retrieval (uploads are separate) | Not replaced | Bounded fetch plus local parsing when needed | Manual upload |
| Screenshot | not separately listed | Test fixture only; adapter requests none | Not implemented | Playwright, as submission evidence | Structured receipt |
| Form completion | 2 to 7 per minute | Fixture only | Not implemented (#532 unowned) | Approved APIs first, then deterministic Playwright | Human handoff |
| Submission verification | 2 to 7 per minute | Fixture `verify`; uncertain submits are recorded, not retried | Not implemented for real portals | Deterministic receipt check | Mark uncertain and hand off |
