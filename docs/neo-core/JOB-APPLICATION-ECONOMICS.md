# Job-application journey economics

Owner issue: [#812](https://github.com/r-scheele/Neo/issues/812). Written 2026-12-24. Every figure here is a forecast from labelled inputs. Neo has no job-application journey in production, no measured usage for it and no Firecrawl spend, so **no saving has been realised**.

## Run it

```bash
cd platform/neo-api
node scripts/operating-cost-model.mjs --journey            # tables
node scripts/operating-cost-model.mjs --journey --json     # per line, category, volume and fleet
node --import tsx --test test/operating-cost-journey.test.ts
```

Inputs are in [operating-cost-model.journey.json](../../platform/neo-api/scripts/operating-cost-model.journey.json), each marked `documented` (official page and date), `measured` or `hypothetical`. Only two are measured: browser CPU (0.72 seconds per application) and peak process-tree memory (275 MiB per session), the upper end of a **loopback synthetic portal** benchmark at concurrency 1, 2 and 4 (`scripts/benchmark-application-forms.ts`, PR #824 at `ca37cf04`, not yet reviewed). Its 1.3 to 2.2 second executions and about 6.5 kB of HTTP say nothing about a live portal, so session duration (180 seconds expected) and page weight stay hypothetical. To drop in a benchmark, replace the entry with `{"basis": "measured", "value": …, "source": {"title", "date", "path"}}`, using one quantity per native unit (request, byte, second) as the #517 cost events do. A `null` value makes the line and every total that depends on it unknown, not zero.

The fixture is `bench-job-monthly-v1` (30 days, 300 confirmed applications, 60 failed or interrupted attempts, 1,500 search results, 600 detail reads, daily reports). The model uses its volumes, not an executed run. The adverse case assumes 240 confirmed and 150 failed. WhatsApp and conversation inputs are marked `owner: notification-thread` for that thread to replace.

## Verdict

NGN per fully active customer per month, strategy C (local reader, shared discovery, own Playwright), planning rate NGN 1,500 per USD (adverse 1,700):

| Customers | Optimised | Expected | Adverse |
| ---: | ---: | ---: | ---: |
| 10 | 18,913 | 27,444 | 73,302 |
| 40 | 6,935 | 12,411 | 52,231 |
| 100 | 4,666 | 9,950 | 48,258 |
| 1,000 | 3,412 | 8,213 | 44,446 |
| 10,000 | 3,262 | 7,953 | 44,092 |
| 100,000 | 3,226 | 7,892 | 43,954 |

**Verdict: none of NGN 8,000, 6,500 or 5,000 is demonstrated at any volume.**

`--journey` sweeps every customer count from 1 to 100,000, because whole-server steps make the cost cross a target more than once:

- expected, NGN 8,000: first below at 3,175 customers, intermittent, last at or above it at 5,049; with heavier live pages the cost at 3,175 is NGN 8,655.
- expected, NGN 6,500 and NGN 5,000: never below at any of 1 to 100,000 customers.
- optimised, NGN 8,000 / 6,500 / 5,000: first below at 32 / 46 / 82 customers and below at every count from there; with heavier live pages the cost at those counts is NGN 7,881 / 6,442 / 5,290.
- adverse: never below any of the three.

Where the expected case is below NGN 8,000, the headroom (at most about NGN 110 up to 100,000 customers) is within the noise of the assumptions: live pages at 700 MB and 50 CPU seconds, the planning assumption before the fixture was measured, remove it. The optimised case shows what would have to be true, not what has been shown.

- At 40 customers the expected contribution margin is 50.4% at NGN 25,000 and 58.4% at NGN 30,000, against a 68% minimum. Cost per confirmed application is NGN 41 (NGN 27 at 1,000 customers).
- At 10,000 customers, heavier live pages give NGN 8,611, NGN 1,600 per USD gives NGN 8,350 and 150 failed attempts give NGN 9,943.
- This is **not yet a basis for pricing**. Token counts, live browser duration, support time, message counts and discovery sharing are assumptions, the two measurements come from a fixture, and the margin leaves out the items below.
- Largest cost in the expected case: at 40 customers, mostly idle servers (infrastructure NGN 3,446 plus browser NGN 1,364) and AI (NGN 3,410). From 1,000 customers AI is largest (NGN 3,410), then WhatsApp (NGN 1,497) and support (NGN 1,375).
- Without mandatory Firecrawl: Neo requires no subscription today because the adapter is disabled and this journey does not exist. Where hosted Firecrawl can be priced (up to 20 concurrent sessions), the model says running it ourselves costs less from about 6 customers (expected), before the engineering and maintenance effort, which is unpriced. No comparison is possible above that limit.

### What the margin leaves out

Strategy C, 40 customers, NGN 25,000 plan:

| Scenario | Contribution margin | After VAT and refund ranges | Unknown, not included |
| --- | ---: | ---: | --- |
| Optimised | 72.3% | 60.3% to 72.3% | maintenance and on-call |
| Expected | 50.4% | 38.4% to 50.4% | maintenance and on-call |
| Adverse | -108.9% | -120.9% to -108.9% | maintenance and on-call |

The ranges are 0 to 7.5/107.5 of the price for VAT on the subscription (zero if added on top or not charged) and 0 to 5% of the price for refunds and chargebacks (hypothetical). Engineering maintenance and on-call have no estimate, so no margin here is a full margin.

### Fleet cases

Expected case, NGN per customer:

| Fleet | 40 customers | 1,000 customers |
| --- | ---: | ---: |
| Dedicated, with a spare browser, application and database server | 12,411 | 8,213 |
| Dedicated, no spares | 9,785 | 8,025 |
| Shared Neo application and database hosting, dedicated browser pool with spare | 9,710 | 8,124 |

Spares dominate at 40 customers. The shared case charges a slice (at least 25% of one server and its spare, hypothetical) of hosts Neo would run anyway. It is an allocation choice, not a saving, and nothing shows those hosts have the headroom. No spares means an outage on any one server stops the journey. **PostgreSQL sizing is a customers-per-server guess: disk capacity, IO, connections and backup storage growth are not checked.**

### Sensitivity

Expected case at 40 customers, one change at a time:

| Change | NGN per customer |
| --- | ---: |
| Failed attempts 60 to 150 | +2,700 |
| Premium model share 3% to 10% | +1,661 |
| Browser session 180 to 420 seconds | +1,311 |
| Live pages at 700 MB and 50 CPU seconds, not 275 MiB and 0.72 | +1,311 |

Session duration drives browser capacity most:

| Seconds per session | 40 customers | 1,000 customers | Peak sessions at 1,000 | Browser servers at 1,000 |
| ---: | ---: | ---: | ---: | ---: |
| 2 (loopback fixture only) | 12,411 | 7,701 | 2 | 2 |
| 90 | 12,411 | 7,982 | 66 | 3 |
| 180 (assumed) | 12,411 | 8,213 | 132 | 5 |
| 420 | 13,722 | 8,791 | 308 | 10 |
| 600 | 14,061 | 9,253 | 440 | 14 |

### Reduction route

The exact overrides are `routes` in the data file and the figures are generated by `--journey`. They are targets, not evidence: tailoring, form and verification output 600 / 500 / 75 tokens; no premium escalation; AI review of half the reads; 90-second browser sessions; no spare browser server; 10 support minutes plus 5% of failures; 5% contingency; 30 report templates, 5 other templates and 15 service messages.

| WhatsApp billing | 40 customers | 1,000 customers |
| --- | ---: | ---: |
| All 50 delivered messages billed | 8,002 | 4,199 |
| This journey also gets the number's 1,000 free service messages | 7,844 | 4,188 |

The free allowance is per business number and shared with all other Neo traffic, so the first row is the safer one, and it **misses NGN 8,000 at 40 customers**. An earlier version of this record described 7,844 as 50 paid messages; at 40 customers it billed only 35.

### Needs a live pilot before it can be trusted


**Tailoring tokens, measured 26 December 2026.** `gpt-5.6-luna` at medium effort, reached through the signed-in Codex CLI on 20 synthetic applicants per cover-letter style, with Codex's own roughly 15,000-token overhead subtracted. Template letter: mean 786 input and 220 output tokens. Model-written letter: 890 and 350. At USD 0.20 / 1.20 per million and 1,396.96 NGN per USD, 300 applications cost about NGN 176 and NGN 251 per customer, against about NGN 1,106 for the 6,000 / 1,200 assumption, which is left in place. Not an API bill: real CVs and adverts are longer and messier, retries are not counted, and letter quality was only read, not scored.
Browser seconds, CPU, peak memory and bytes per real permitted form (the fixture measured only its own); completion and handoff rate; tokens and model quality per tailored application; support minutes; delivered messages per customer; how much discovery is shareable; whether official feeds give 1,500 relevant results without web search; whether any employer source permits automated submission at all.

## Scenarios, strategies, scales and exchange rate

Expected case, NGN per customer per month:

| Customers | A hosted Firecrawl | B local reader, paid browser | C own execution | D C plus 8% paid fallback |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 166,962 | 166,962 | 216,471 | 216,471 |
| 10 | 35,528 | 32,228 | 27,444 | 29,094 |
| 40 | 22,269 | 19,175 | 12,411 | 13,607 |
| 100 | 16,669 | 15,349 | 9,950 | 11,171 |
| 1,000 | unknown | unknown | 8,213 | 8,871 |
| 10,000 | unknown | unknown | 7,953 | unknown |
| 100,000 | unknown | unknown | 7,892 | unknown |

A, B and D price **scrape-bound Interact** (`POST /v2/scrape/{scrapeId}/interact`), Firecrawl's documented path for acting on a page: 1 credit for the opening scrape of every attempt, then 2 credits per browser minute code-only or 7 with a prompt, one-minute minimum. A plan must cover the credits (with top-ups) and the peak concurrent browsers (Free 2, Hobby 5, Standard 25, Growth 50, Scale 100). The [Browser Sandbox page](https://docs.firecrawl.dev/features/browser) also states that all plans may have up to **20** concurrent browser sessions at launch. That page describes the standalone `POST /v2/interact` sandbox and nothing establishes whether the cap binds scrape-bound Interact, so demand above 20 sessions is **unknown**, as are totals that depend on it. Top-ups beyond Scale's included credits are extrapolated. The cheapest plan at one customer is Free plus top-ups (USD 10); whether its low rate limits suit production is unconfirmed. In D the free allowance covers the whole fallback at one customer. No strategy E is modelled beyond the fleet cases above; putting browser execution beside the database is not acceptable.

Strategy C at 40 customers by exchange rate (NGN per USD):

| Rate | Optimised | Expected | Adverse |
| ---: | ---: | ---: | ---: |
| 1400 | 6,560 | 11,716 | 44,702 |
| 1500 | 6,935 | 12,411 | 47,212 |
| 1600 | 7,310 | 13,105 | 49,721 |
| 1700 | 7,686 | 13,800 | 52,231 |
| 2000 | 8,811 | 15,885 | 59,760 |

CBN's central rate on 2026-12-24 was 1,396.96. Using DeepSeek flash at peak price instead of `gpt-5.6-luna` changes the expected case from 12,411 to 12,859; model choice should follow measured quality, not list price.

**Quality, coverage, completion rate, accuracy, freshness and latency were not compared.** No equivalent controlled workload has been run across the strategies, so this is a cost comparison only. A has general web search; B and C rely on official feeds, whose coverage of real vacancies is unknown. B to D add servers, patching and on-call work that A does not.

### Capacity

Browser capacity per server is `floor(min((RAM × utilisation − OS reserve) / peak session memory, vCPU × utilisation / (CPU seconds / wall seconds)))`. Required sessions come from monthly attempts, retries, session seconds, a daily window and a peak factor. The cheapest candidate fleet is chosen and spares are added, so idle time is paid for. Reader CPU is carried by the application fleet and browser servers are billed only in the browser line, so nothing is counted twice. Expected case: 6 concurrent sessions at 40 customers (2 × CPX22), 132 at 1,000 (5 × CPX42), 13,200 at 100,000 (379 × CPX42). With 0.72 CPU seconds against a 180-second session, CPU never limits and memory alone sets capacity; a live page that renders continuously would change that. `customers_per_app_server` and `customers_per_db_server` are untested guesses, so database and application capacity are the weakest part.

## Audit of the NGN 11,110 estimate

The brief used 40 customers and NGN 1,500 per USD. Its derivation was not recorded.

| Line | Brief | Finding | Model, expected at 40 |
| --- | ---: | --- | ---: |
| Web discovery and browser | 5,025 | Not reproducible (USD 3.35). At current Firecrawl prices, including the opening scrape, the same work at 40 customers is NGN 3,713 optimised and 10,463 expected; adverse needs 29 concurrent sessions, so it is unknown. It depends mostly on browser minutes and whether they are prompted. | 1,364 (own browser) |
| AI inference | 2,880 | USD 1.92. Plausible but unsupported: no token measurement. | 3,410 |
| WhatsApp | 905 | Exactly 90 paid messages at USD 0.0067; the rate is confirmed. The count is an assumption, and the 1,000 free service messages are per business number, not per customer. | 1,256 |
| Hosting, storage, email | 1,000 | NGN 40,000 (USD 26.67) a month for 40 customers does not cover the modelled redundant fleet. | 3,446 |
| Human support | 1,000 | 24 minutes at an assumed NGN 2,500 an hour. No evidence either way. | 1,375 |
| Payment processing | 300 | **Understated.** Paystack on NGN 25,000 is 1.5% + NGN 100 = NGN 475 (NGN 511 if 7.5% VAT is added to the fee). | 475 |
| Contingency | 0 | Omitted. | 1,085 |
| Total | 11,110 | | 12,411 |

Flutterwave would be 2% plus VAT on the fee (NGN 537.50), from the #517 price record, which is uncommitted and unreviewed.

## Prices used

All fetched 2026-12-24 from the providers' own pages. The model file carries the URL on each entry.

| Item | Price | Source |
| --- | --- | --- |
| Firecrawl Hobby / Standard / Growth / Scale | USD 19 / 99 / 399 / 749 for 15k / 100k / 500k / 1M credits; top-up USD 5 per 3,000 / 3,500 / 4,000 / 5,000 | <https://www.firecrawl.dev/pricing.md> |
| Firecrawl credits | search 2 per 10 results; scrape 1 per page; JSON +4; Interact 2 or 7 per minute; monitor 1 per page check | same |
| Firecrawl browser limits | plan concurrency 2 / 5 / 25 / 50 / 100; 20-session launch cap; per-minute `/interact` limits | <https://docs.firecrawl.dev/rate-limits> and <https://docs.firecrawl.dev/features/browser> |
| `gpt-5.6-luna` | USD 0.20 input, 0.02 cached, 1.20 output per 1M tokens | <https://developers.openai.com/api/docs/pricing> |
| Claude Sonnet 5.6 | USD 2 input, 0.10 cache read, 10 output | <https://platform.claude.com/docs/en/about-claude/pricing> |
| DeepSeek flash (peak; off-peak is half) | USD 0.30 input, 0.006 cached, 1.20 output | <https://api-docs.deepseek.com/quick_start/pricing> |
| WhatsApp Nigeria, delivered | USD 0.0067 utility, authentication and service; 0.0516 marketing. Utility bands above 100,000 a month: 0.0064, 0.0060, 0.0057, 0.0054, 0.0050 (modelled, counting this journey only; no service discount) | <https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing> (checked against the downloadable rate card) |
| Paystack local | 1.5% + NGN 100, cap NGN 2,000, NGN 100 waived under NGN 2,500 | <https://support.paystack.com/en/articles/2130306> |
| Hetzner CPX22 / 32 / 42 | EUR 16.99 / 30.49 / 59.49 a month excluding VAT; 20 TB EU traffic | <https://www.hetzner.com/cloud/regular-performance/> |
| DigitalOcean Basic 4 / 8 / 16 GiB | USD 24 / 48 / 96 a month | <https://www.digitalocean.com/pricing/droplets> |
| DigitalOcean outbound overage | USD 0.01 per GiB outbound; inbound free; one allowance pooled across all Droplets (modelled with an assumed outbound share of 10 / 20 / 50%) | <https://docs.digitalocean.com/products/droplets/details/pricing/> |
| R2 storage | USD 0.0185 per GB-month (announced new rate) | <https://developers.cloudflare.com/r2/pricing/> |
| Resend | 3,000 free; USD 20 for 50,000; USD 0.90 per further 1,000 | <https://resend.com/pricing> |
| Exchange rates | 1,396.96 NGN/USD, 1,495.17 NGN/EUR | <https://www.cbn.gov.ng/api/GetAllExchangeRates> |

### Unconfirmed

- Firecrawl Free plan suitability for production use, and the concurrency limit of scrape-bound Interact above 20 sessions.
- Whether Hetzner counts only outbound traffic or pools it; the model counts all traffic per fleet, which is the higher figure.
- Whether Paystack's list fee includes VAT.
- Hetzner stock: the pricing pages marked several plans, including the cheaper CX and CAX lines, unavailable. They are not used. Extra charges such as IPv4 are not included.
- The model assigns a 20% backup charge to every candidate (hypothetical for Hetzner).
- Firecrawl top-ups beyond the Scale plan.
- The configured DeepSeek draft model name, `deepseek-chat`, is not on DeepSeek's price list.
- No email provider is integrated; Resend is a candidate price only.

Not included: VAT on subscription revenue, salaries other than per-customer support, customer acquisition, refunds, chargebacks, engineering time and existing shared Neo hosting. The fleet is costed as if dedicated to this journey.

## Firecrawl capability inventory

What exists today:

- **Adapter** (`platform/neo-api/src/neo-core/firecrawl-http.ts`, `firecrawl-reads.ts`): read-only. It runs only with an injected resolver, a synthetic `.test` provider origin and the local or test environment (#694 must qualify anything else). Scrape asks for markdown; extract asks for markdown **and** JSON and requires extracted values to appear in the markdown. It reads the source URL, final URL and page status.
- **Local reader** (`createPublicReader`, PR #813): **unmerged, and nothing calls it**. Returns plain text, title, description, canonical URL, links, JSON-LD, RSS/Atom/JSON Feed entries, content hashes and ETag/Last-Modified validators.
- **Browser runtime** (`browser-runtime.ts`): inspect, submit and verify exist **only against a loopback fixture** (`127.0.0.1:948x`). Playwright is a development dependency.
- No job discovery or job application code exists. Candidate licences are in the [adoption register](OPEN-SOURCE-ADOPTION-REGISTER.md).

Monthly usage is per customer, expected case, and is the fixture or an assumption. Actual usage today is zero.

Rollback today is trivial: nothing has been switched, so keep the adapter disabled. The rollback column says what it must be once a replacement is in use.

| Capability | Firecrawl unit cost | Monthly usage | Neo today | Status and decision | Maintenance | Privacy | Rollback once switched |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Web search | 2 credits / 10 results | 1,500 results | Adapter `search`, disabled | Not replaced; feeds and shared index, paid search optional pending #693/#694 | Feed connectors per source | Queries can reveal a job seeker's intent; keep them generic when shared | Qualified adapter route |
| Website discovery | 1 per map call | Unknown; shared | Adapter `map`, disabled | Partial: reader returns one page's links | Low | Public pages only | Adapter |
| Sitemap discovery | 1 per map call | 0 assumed | None (adapter sends `sitemap: "skip"`) | Not replaced; add only if a source needs it | Low | Public | Disable parser |
| Static fetch | 1 per page | 600 reads | Adapter `scrape`; guarded HTTPS client; reader | Partial until #813 is merged and consumed | Source changes, blocking, parser limits | Destination sees Neo's address and URL; adapter also shows them to the provider | Adapter |
| JavaScript rendering | 1 per page | Unknown share of 600 | None outside adapter | Not replaced; Playwright under #171 where permitted | Browser upgrades and security patching | Untrusted page code runs on Neo hosts; needs isolation | Disable route |
| HTML to text | included | 600 | Reader plain text | Replaced in code, unmerged | Parser fixtures | Local processing | Adapter markdown |
| HTML to markdown | included | 0 needed | Adapter only | Not replaced; unnecessary unless a consumer needs it | None until needed | Provider processes page | Adapter |
| Structured extraction | +4 per page | 120 (20% of reads, assumed) | Adapter `extract`, disabled; reader JSON-LD | Partial; deterministic first, model for gaps | Per-source schemas | Model calls must carry public page content only | Adapter for qualified hosts |
| Metadata | included | 600 | Reader; adapter reads URLs and status | Replaced in code, unmerged | Low | Public | Adapter |
| Batch scrape | 1 per page | 0 assumed | Adapter `batch`, disabled | Not replaced; queue single reads | Existing durable queue | As static fetch | Adapter |
| Crawl | 1 per page | 0 assumed | Adapter `crawl`, disabled | Not replaced; unnecessary for feeds | None until needed | As static fetch | Adapter |
| Monitoring | 1 per page check | Unknown | None (#633 open) | Not replaced; conditional requests on Neo scheduling | Schedules and backoff | Watch lists are customer preferences; keep private | Disable schedule |
| Link discovery | 1 per page | with reads | Reader | Replaced in code, unmerged | Low | Public | Adapter `map` |
| Change detection | 1 per check | with monitoring | Reader hashes and validators | Partial: nothing stores or compares | Hash storage | Public content | Full re-read |
| Browser execution | 2 to 7 per minute | 360 sessions, about 18 hours | Fixture only; adapter cannot | Not implemented either way; own Playwright (#171, #529) | High: forms change, patching, on-call | Holds applicant data and sessions; isolate per customer | Human handoff |
| Form inspection | 2 to 7 per minute | 360 | Fixture `inspect` only | Not implemented; deterministic mappings, model for unfamiliar fields | High: mappings go stale | Do not send filled values to a model unnecessarily | Human handoff |
| Document retrieval | per page; PDF rate not verified | Unknown | No web document retrieval | Not replaced; bounded fetch and local parsing when needed | Parser security patching | Customer documents stay private | Manual upload |
| Screenshot | not separately listed | 360 (submission evidence, assumed) | Test fixture only; adapter requests none | Not implemented; Playwright | Retention jobs | Images contain personal data; needs a retention rule | Structured receipt |
| Form completion | 2 to 7 per minute | 360 attempts | Fixture only | Not implemented (#532 unowned); approved APIs first | High | Submits personal data to third parties; needs authority and audit | Human handoff |
| Submission verification | 2 to 7 per minute | 300 confirmed | Fixture `verify`; uncertain submits are not retried | Not implemented for real portals; deterministic receipt check | Per-portal checks | Receipts are personal records | Mark uncertain and hand off |

## Controlled 30-day replay (#950)

From `platform/neo-api`, set `NEO_TEST_POSTGRES_URL` to a dedicated local PostgreSQL 17 test database and run
`node --import tsx scripts/benchmark-job-journey.ts 30 /tmp/job-operations.jsonl` with Chromium installed.
Use a new output path for each run. Each packet now takes its discovered opening directly. Previously it
consumed a spare fixture opening first and exhausted the 200 defaults on attempt 201.

The 30 December 2026 loopback run recorded 1,500 results, 600 detail reads, 300 verified submissions,
60 failed or interrupted attempts and 30 duplicate refusals. The 30 confirmations after lost replies
are included in the 300. The run uses synthetic confirmed facts. It does not measure live model tokens,
customer approval effort, payment activation, WhatsApp charges or employer acceptance.
