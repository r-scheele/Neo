# Neo #515 Proactive WhatsApp Notification Policy Research

Verified 2026-12-24 (UTC), read-only. Nigeria, one assistant number, Cloud API. Nothing here is legal
advice. `UNVERIFIED` means no primary official source confirmed it. Supersedes nothing in the
WhatsApp surface research (`0624-whatsapp-surface-research.md`, on the #624 branch) (routing/control limits are not repeated).

## Repo facts

- **Graph API version:** Neo defaults to **`v25.0`** (`platform/neo-api/src/shared/whatsapp-provider.ts:19`),
  overridable only as `vN.N` via `META_GRAPH_API_VERSION` (`src/shared/env.ts:111,695`); commerce/canary use
  the same override. Current Meta docs examples use `v27.0`. Compatibility of new template/status fields
  with `v25.0` is **UNVERIFIED** until tested on staging (#91).
- Existing open-source decisions were read and are not contradicted: Novu, Temporal, Trigger.dev,
  pg-boss, Graphile Worker are already in [OPEN-SOURCE-RESEARCH.md](OPEN-SOURCE-RESEARCH.md) and
  [OPEN-SOURCE-ADOPTION-REGISTER.md](OPEN-SOURCE-ADOPTION-REGISTER.md).

## Part A — Meta policy, templates, pricing (official sources only)

All links below are Meta-owned; verification date for every row is **2026-12-24**.

| Topic | Verified rule and exact wording | Primary source | Page date |
|---|---|---|---|
| Customer service window | A user message or call opens a 24-hour timer and resets it; inside it service messages may be sent; when it closes "you can only send pre-approved template messages". Only opted-in users may be messaged. Service messages are billed under `SERVICE`. | [Service messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages) | none shown |
| Categories | Every template is **authentication, marketing, or utility**. Utility "must be non-promotional" AND either specific/requested by the user or essential/critical (safety). Mixed or unclear content is marketing. Retargeting examples are marketing **"even if requested by users"** (e.g. saved-search match `"We found a {{car}} that meets your saved search"`). | [Template categorization](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization) | none shown; rules dated 2024–2025 inside |
| Re-categorisation | Since 2025-04-09 a template submitted as `UTILITY` that Meta judges marketing is **approved as `MARKETING`**. Automatic utility→marketing change normally gives 1-day notice; after a warning it is **instant**. Misuse escalates: warning → utility rate cap (`131064`) → all utility templates recategorised for 7 days (30 on repeat) → portfolio-wide 30 days. Marketing/utility detected as authentication is rejected (1 day notice, from 2026-12-01). Review request window: 60 days. | [Template categorization](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization) | rules dated 2024–2026 inside |
| Status, review, pausing | Statuses: `PENDING`, `APPROVED`, `REJECTED`, `PAUSED`, `DISABLED`, `IN_APPEAL`, `LOCKED`, `FLAGGED`, `LIMIT_EXCEEDED`, `ARCHIVED`, `PENDING_DELETION`, `DELETED`; review can take up to 24h. Only `APPROVED` can send. Quality `GREEN`/`YELLOW`/`RED`/`UNKNOWN`. `RED` pauses: 1st 3h, 2nd 6h, 3rd disabled. Pacing may hold or drop messages; response `message_status` is `accepted` or `held_for_quality_assessment`. | [Overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview), [Review](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-review), [Quality](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-quality), [Pausing](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-pausing), [Pacing](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-pacing) | none shown |
| Sync templates | Subscribe to `message_template_status_update` (events include `APPROVED`, `REJECTED`, `PAUSED`, `DISABLED`, `FLAGGED`, `REINSTATED`, `ARCHIVED`, `DELETED`, with reason/disable/other info) and `template_category_update` (category/review changes). Backfill with `GET /{WABA-ID}/message_templates?fields=id,name,language,category,correct_category,status,quality_score,health_status,rejected_reason&limit=...` (paginated, cursor). | [Status webhook](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/message_template_status_update), [Category update](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/template_category_update), [API](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/message-template-api) | none shown |
| Variable restrictions | Body ≤1024 chars, text header ≤60, footer ≤60 and **no variables**, header supports 1 variable, body supports many. Named (`{{first_name}}`) or positional (`{{1}}`, sequential from 1); samples required at creation. Rejections: missing/mismatched braces, special chars `# $ %`, non-sequential, too many variables for text length, template starting/ending with a parameter. Auth templates are fixed OTP text, no URLs/media/emojis, parameters ≤15 chars, OTP button only. | [Overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview), [Components](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/components), [Review](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-review), [Auth](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/authentication-templates/authentication-templates) | none shown |
| Opt-in / opt-out | Business Messaging Policy (updated 2026-01-01): may contact only if "(a) they have given you their mobile phone number or username; and (b) you have received opt-in permission ... confirming that they wish to receive subsequent messages or calls". Must clearly state opt-in and business name; respect all opt-out requests, on or off WhatsApp. `user_preferences` webhook fires on stop/resume of marketing only; sending marketing after stop fails with `131050`. | [Business Policy](https://whatsappbusiness.com/policy/), [Opt-in](https://developers.facebook.com/documentation/business-messaging/whatsapp/getting-opt-in), [Marketing preferences](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates#user-preferences-for-marketing-messages), [Webhook](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/user_preferences) | policy 2026-01-01 |
| Messaging limits / caps | Messaging limit = unique users deliverable **outside** the window per moving 24h, shared portfolio-wide: new 250 → 2,000 (verify business or 2,000 delivered high-quality templates in 30 days) → 10k/100k/unlimited via automatic scaling. Per-user marketing cap is adaptive and counts delivered marketing templates; marketing sent inside an open customer-service window does not count. Wait ≥24h before retrying; excessive retries can block delivery up to 24h; error `131049`. Marketing not delivered to US numbers. | [Messaging limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits), [Per-user limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/per-user-limits) | none shown |
| Delivery / pricing webhook | Statuses: `sent`, `delivered`, `read`, `failed`, `played`. Pricing fields: `billable`, `pricing_model` (`PMP`), `type` (`regular`, `free_customer_service`, `free_entry_point`), `category` (`marketing`, `utility`, `authentication`, `authentication-international`, `service`, `general_purpose_ai`, group variants), `subtype` (`free_tier`, `paid_exempt`). `pricing` can appear on only one of `sent`/`delivered`/`read`; `conversation` is omitted for v24+ except FEP. `billable` is deprecated — use `pricing.type`+`category`. | [Status webhook](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status) | none shown |
| Nigeria pricing | Per-message pricing; charged only when **delivered**. USD rate card effective **2026-10-01**: marketing **$0.0516**, utility **$0.0067**, authentication **$0.0067**, authentication-international **$0.075**, service **$0.0067**; Meta Business Agent $2.00/1M tokens. 1,000 free service messages/month per business number, then charged. As of 2026-10-01, 1:1 utility templates inside an open window are also `regular` billable. A Jan 1 2027 rate update exists. | [Pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing), [USD rate card](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing#rate-cards-and-volume-tiers) | rates 2026-10-01; page verified 2026-12-24 |

### Would the four example notifications be utility or marketing?

Meta decides per template content at creation and re-checks live traffic; this is a risk assessment,
not approval.

| Example | Likely category | Why |
|---|---|---|
| Daily job application report | **Utility only if** requested/specific to the user's own tracked applications and non-promotional; otherwise marketing. Do not promote job opportunities: Commerce Policy says "Commerce content may not promote job opportunities." | Specific account/application status can be a utility account update, but a generic feed or job discovery is promotion/retargeting. |
| Price dropped | **Marketing** | Saved-search/price alerts match the retargeting example, which is marketing "even if requested by users"; includes persuasive/promotional intent. |
| New scholarships found | **Marketing** | Discovery/awareness of new opportunities is not tied to an existing order/account transaction; retargeting/awareness category. |
| Apartment match | **Marketing** | Directly analogous to "We found a {{car}} that meets your saved search" in the retargeting list (marketing even if requested). |

Risk: if any of these is submitted as utility and Meta disagrees, it is approved as **marketing**
(since 2025-04-09) and billed at $0.0516, ~7.7× utility, with per-user caps and opt-out rules.
`daily job application report` is the only plausible utility; still require explicit opt-in and
avoid job promotion content. Treat all four as marketing unless Meta approves otherwise.

### AI Providers / broad assistant eligibility

- WhatsApp Business Solution Terms (Last Modified **2026-01-15**), Section "AI Providers":
  > "Providers and developers of artificial intelligence or machine learning technologies, including but not limited to large language models, generative artificial intelligence platforms, general-purpose artificial intelligence assistants, or similar technologies as determined by Meta in its sole discretion ... are strictly prohibited from accessing or using the WhatsApp Business Solution, whether directly or indirectly, for the purposes of providing, delivering, offering, selling, or otherwise making available such technologies when such technologies are the primary (rather than incidental or ancillary) functionality being made available for use, as determined by Meta in its sole discretion; provided, however; that such technologies may be made available to WhatsApp users who have registered phone numbers with an Italian country code."
  A retained AI Provider may act as a Third Party Service Provider; Business Solution Data cannot be used to train/improve AI models except a fine-tune for exclusive use. Source:
  [Terms revision 20260115](https://www.whatsapp.com/legal/business-solution-terms/revisions/20260115).
- Pricing page: "Effective January 15, 2026, WhatsApp's Terms of Service update 'AI Providers' are only
  permitted to offer general-purpose AI assistants on the WhatsApp Business Platform where Meta is legally
  required to permit this use case." Permitted AI Provider markets listed are UK (+44), Türkiye (+90),
  Brazil (+55), Italy and EEA states — **Nigeria is not listed**. AI Provider service webhooks use
  `category: general_purpose_ai`; analytics use `AI_BOT`. Source:
  [AI Providers pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/ai-providers) (updated 2026-12-15).
- **Neo eligibility:** not established. If Neo markets itself as a broad multi-domain general-purpose
  assistant and that AI is the primary functionality of the number, the clause prohibits it in Nigeria;
  a marketplace/transactional service where AI is incidental/ancillary may be defensible, but Meta has
  sole discretion. Proactive notifications are ordinary business messaging; the risk is the assistant
  positioning/scope on the same number. **UNVERIFIED** whether Meta would treat Neo's cross-domain
  assistant as incidental; needs qualified counsel / Meta written confirmation before launch (#85).
- Data-training restriction is also a blanket prohibition on using Business Solution Data to train
  general models (even outside Nigeria); keep provider prompts/content out of model training unless
  contractually excluded.

### Human escalation, commerce, recruitment, payments

- **Human escalation (mandatory):** Business Messaging Policy (2026-01-01): "You may use automation when
  responding during the 24-hour window, but must also have available prompt, clear, and direct escalation
  paths." Named paths: In-Chat Human Agent transfer, phone number, email, web support, in-store visits,
  support form. Source: [Business Policy](https://whatsappbusiness.com/policy/).
- **Jobs/recruitment:** Meta Commerce Policy: "Commerce content may not promote job opportunities."
  Source: [Meta Commerce Policy](https://www.facebook.com/policies_center/commerce) (no page date shown).
- **Commerce/services:** Commerce content may not promote buying/selling/trading of **services** except on
  WhatsApp Business app or Appointments (affects artisan/local-services catalog); gift cards/vouchers
  restricted to approved sellers; digital subscriptions/downloadable content, currency/financial
  instruments, and no-item-for-sale content prohibited; housing listings must not discriminate (no blanket
  real-estate ban found — **UNVERIFIED** as a categorical prohibition); land in conservation areas
  prohibited.
- **Payments / sensitive identifiers:** Business Policy forbids sharing or asking for full payment-card
  numbers, financial-account numbers, personal ID card numbers or sensitive identifiers; real/virtual/fake
  currency and payday loans etc. are Regulated Verticals/prohibited; all goods/services messages and media
  (prices, fees, taxes, disclosures) are transactions subject to Commerce Policy on WhatsApp. Airtime,
  data, electricity tokens and external payment links need counsel review (#85/#118). **UNVERIFIED**
  whether external payment links escape commerce rules; the document says messages about goods/services
  constitute transactions.

### What blocks production launch, and issue mapping (#85, #87, #91)

| Blocker | Why it blocks launch | #85 | #87 | #91 |
|---|---|---|---|---|
| AI Provider clause + Nigeria absent from permitted AI-assistant markets | Broad assistant scope/positioning may be prohibited; cannot advertise general-purpose AI on the number. | Core research question; must resolve scope and obtain legal decision. | Unified number must not present itself as a general assistant; capability framing/guardrails gated on #85. | Staging can test notifications; production promotion must not proceed until positioning is approved. |
| Marketing vs utility classification of price/scholarship/apartment/job alerts | 7.7× price, per-user caps, opt-out, quality/pausing, and possible policy violation. | Classify templates, opt-in per category, counsel on job report. | Per-capability template catalog and category-aware send policy. | Quality/pricing checks needed in promotion evidence. |
| Template approval, status/category/quality sync, variable rules | Sending requires `APPROVED`; category can change or pause without notice; stale local status risks failed/rejected sends. | Decide template inventory and monitoring policy. | Subscribe webhooks at unified route and shared WABA; gate sends on synced status. | Real Meta staging templates + webhooks must be exercised in Scenario I. |
| Opt-in/opt-out, preference webhook, human escalation | Policy requirement; marketing without opt-in/after stop risks `131050`, blocks/reports, account restriction. | Define consent/escalation requirements and audit. | One number serving multiple capabilities needs per-purpose opt-in + opt-out/preferences; human handoff availability. | Staging device E2E must verify opt-out and human escalation path. |
| Commerce / jobs / services / payments restrictions | Jobs, services catalogs, bills/vouchers/sensitive identifiers may be restricted; all goods/services messages are transactions. | Assess Homes/Commerce/bills (#118), flag counsel questions. | Unified route capability allowlist must exclude unsupported commerce/payment features until cleared. | Promotion hold until affected journeys are compliant. |
| Pricing/billing + messaging limits | Per-message charges, marketing caps, portfolio 24h unique-user limit, free-tier changes from 2026-10-01. | Unit-economics assumptions need update. | Shared number must enforce rate/cap/quota per category across capabilities. | Promotion must verify billing/pricing status handling. |
| Graph `v25.0` vs current docs `v27.0` | New template/status fields and webhook shapes may differ. | Record version policy. | Validate unified template/webhook shapes. | Staging test is the compatibility gate; promote only after passing. |

## Part B — Open-source candidates (licences and maintenance verified from repos 2026-12-24)

Neo already has a PostgreSQL inbox/outbox queue. **Default: borrow patterns, adopt no new dependency.**

| Project | Licence (repo files) | Maintenance (repo, 2026-12-24) | Pattern to borrow | Adopt? |
|---|---|---|---|---|
| **Novu** | MIT core plus proprietary `LICENSE-ENTERPRISE`/`EE-PACKAGES-LICENSE` under `enterprise/packages` | Active: pushed 2026-12-24; latest 2026-12-15 | Digest batching; subscriber/workflow preferences; throttle step; idempotency interceptor idea | **Avoid** service (MIT core + proprietary parts, MongoDB/Redis, duplicates outbox) |
| **Dittofeed** | MIT (`LICENSE`) | Active-ish: pushed 2026-10-12; latest release v0.23.0 (2025-12-01) | Journey **localized delay** (time-of-day/day-of-week in user timezone — basis for quiet hours); subscription groups/unsubscribe; exponential retry | **Avoid** service (own journeys/UI/DB); borrow delay/preference patterns only |
| **Temporal** | MIT (`LICENSE`) | Very active: pushed 2026-12-24; v1.33.0 (2026-12-17) | Durable timers/signals, push-based escalation/reminder waits, lease/retry semantics | **Avoid** external workflow service; keep queue/leases |
| **Trigger.dev** | Apache-2.0 at root (`LICENSE`) | Very active: pushed 2026-12-23; v4.9.10 (2026-12-18) | Idempotency keys, durable waits, retry/backoff | **Avoid** runtime (Redis/schedule engine); nothing adopted per register |
| **Inngest** | **SSPL-1.0** with Apache-2.0 future license (`LICENSE.md`) | Very active: pushed 2026-12-24; v1.60.0 (2026-12-24) | Flow-control ideas: debounce, throttle, batching, rate limits, per-key concurrency | **Avoid** runtime (SSPL network copyleft/service); borrow flow-control ideas only |
| **BullMQ** | MIT (`LICENSE`) | Very active: pushed 2026-12-24; v6.9.1 (2026-12-23) | Delayed/repeatable jobs, exponential backoff, deduplication (debounce/throttle), rate limiter | **Avoid** dependency (Redis required; duplicates PostgreSQL queue); borrow backoff/dedupe patterns |
| **pg-boss** | MIT (`LICENSE`), separate paid Pro | Active: pushed 2026-12-21; 12.43.0 (2026-12-17) | Schedule cursor + job creation compare-and-set; claim/attempt fence; exponential backoff + dead-letter redrive; rate-limit/debounce policies | **Avoid** library; adapt schedule/fence patterns |
| **Graphile Worker** | MIT (`LICENSE.md`) | Active: pushed 2026-12-18; v0.18.1 (2026-12-01) | Edit only unlocked jobs; retry/backoff; job claiming in Postgres | **Avoid** library (UTC-only cron, no owner check on completion); adapt unlocked-edit pattern |
| **Apprise** | BSD-2-Clause (`LICENSE`) | Active: pushed 2026-12-24; v2.4.0 (2026-12-06) | Channel-agnostic URL/adapter catalog; tag grouping/priority; per-service retry + persistent dedupe | **Avoid** runtime (Python second runtime, no preferences/digest/quiet-hours engine) |

**Quiet hours:** no candidate had a first-class "quiet hours" module in the checked repo trees;
Dittofeed's localized delay (user timezone, time-of-day/day-of-week) is the closest verified pattern.
Implement Neo-owned quiet-hours/preference/timezone policy in the outbox scheduling layer, with digest
coalescing per category (and per recipient for marketing) and an idempotent dedupe key per logical
notification. No package or code was added, copied or committed.

### Sources (repo checks)

- GitHub API `repos/{owner}/{repo}`, `releases/latest`, root `LICENSE*`/`README.md` and tree checks on
  2026-12-24 for: [novuhq/novu](https://github.com/novuhq/novu), [dittofeed/dittofeed](https://github.com/dittofeed/dittofeed),
  [temporalio/temporal](https://github.com/temporalio/temporal), [triggerdotdev/trigger.dev](https://github.com/triggerdotdev/trigger.dev),
  [inngest/inngest](https://github.com/inngest/inngest), [taskforcesh/bullmq](https://github.com/taskforcesh/bullmq),
  [timgit/pg-boss](https://github.com/timgit/pg-boss), [graphile/worker](https://github.com/graphile/worker),
  [caronc/apprise](https://github.com/caronc/apprise).
- Dittofeed delay node docs: `packages/docs/resources/journey-nodes/delay.mdx`; Novu README digest/preferences.
- Issues #85 (OPEN, research/P0), #87 (OPEN, blocked by #85/#86/#88 + owner number mapping), #91
  (OPEN, blocked by #86 + external staging/device gates) inspected via `gh issue view` on 2026-12-24.
