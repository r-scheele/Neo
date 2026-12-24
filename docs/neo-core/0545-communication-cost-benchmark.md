# #545 communication cost benchmark: `bench-job-monthly-v1`

These are **simulated** results from a synthetic fixture and a fake WhatsApp provider. No message
was sent, no job was applied for, and nothing here is an invoice or a measured production cost.

## Question

Can one month of daily job applications be communicated for NGN 600 of WhatsApp cost?

## Fixture

- 30 days, 300 confirmed applications (10 a day), 60 failed or interrupted attempts (2 a day), 30 daily reports.
- The customer writes on days 1, 8, 15, 22 and 29, so is inactive for more than 24 hours on most days.
- Day 12: no usable daily report template.
- Day 20: the report's first send is rejected with a retryable error, then accepted. The rejected
  attempt is not priced.
- Variant: the customer sends STOP after the day 15 report.

Every operation carries `correlationId` `bench-job-monthly-v1` and `sourceOperationId`
`bench-job-monthly-v1:d<01-30>:<kind>:<n>`. Only `notification` and `conversation` operations are
counted here. `job_discovery` and `job_application` costs belong to other work.

## Method

| | BEFORE | AFTER |
| --- | --- | --- |
| Approval | One request per application attempt (12 a day) | One batched request a day |
| Progress | One message per submitted or failed application (12 a day) | None |
| Summary | One daily report | One daily report at 18:00 Africa/Lagos |
| How counted | Count model in `benchBefore` | Run through the notification pipeline with a controlled clock |

BEFORE is a model of a design that was not built. The current daily cap of 3 would not let it send.
Customer replies are inbound and are not priced. BEFORE does not model them.

Every outbound message is priced at list price, including messages inside an open 24-hour window:

| Category | USD per message (list price dated 2026-12-24) |
| --- | --- |
| Utility | 0.0067 |
| Service | 0.0067 |
| Marketing | 0.0516 (no marketing message occurs in this fixture) |

Source: [the #515 notification policy research](0515-notification-policy-research.md), "Nigeria
pricing" row. These are list prices dated 2026-12-24. They have not been confirmed against Meta's own
rate card for this benchmark. They exclude tax and any free service allowance.

## Results

| Scenario | Utility | Service | Total | NGN at 1400 | 1500 | 1600 | 1700 | 2000 |
| --- | --: | --: | --: | --: | --: | --: | --: | --: |
| BEFORE, full month | 749 | 0 | 749 | 7,026 | 7,527 | 8,029 | 8,531 | 10,037 |
| AFTER, full month | 49 | 10 | 59 | 553 | 593 | 632 | 672 | 791 |
| BEFORE, STOP after day 15 | 374 | 0 | 374 | 3,508 | 3,759 | 4,009 | 4,260 | 5,012 |
| AFTER, STOP after day 15 | 24 | 5 | 29 | 272 | 291 | 311 | 330 | 389 |

Exchange rates are NGN per USD.

## Assessment against NGN 600 a month

| NGN per USD | 1400 | 1500 | 1600 | 1700 | 2000 |
| --- | --: | --: | --: | --: | --: |
| Messages that fit in NGN 600 | 63 | 59 | 55 | 52 | 44 |
| AFTER full month (59 messages) | Within | Within | Over by NGN 32 | Over by NGN 72 | Over by NGN 191 |

The fixture's 59 messages are one short of a healthy month, because the day 12 report is never sent.
A healthy month, with an approval batch and a report every day, **misses the target at NGN 1,500 per
USD**:

| Healthy month | Messages | Cost at NGN 1,500 per USD | Break-even rate for NGN 600 |
| --- | --: | --- | --- |
| 30 days | 60 messages | NGN 603 | NGN 1,492 per USD |
| 31 days | 62 messages | NGN 623 | NGN 1,444 per USD |

Batching cuts messages by about 92%, but two business messages a day only meets the target below
those break-even rates. Above them, one of these would be needed: fold the approval request into the
daily report (about 30 messages a month), skip days with nothing to approve, or raise the target.
This assumes nothing else is sent: a second job search, reminders or conversation replies add to it.

## Limits

- The batched approval needs a review page that **does not exist**. Without it the AFTER approval
  count is not achievable.
- The templates are local fixtures. Meta has not approved them or confirmed their category.
- Actual Meta charges may differ from list price, for example for messages inside an open window.
  That has not been checked. No tax, provider markup or AI cost is included.
- The day 12 report is held in history and never sent, so AFTER has 29 delivered reports, not 30.

## Reproduce

```bash
cd platform/neo-api
export NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test
node --import tsx scripts/bench-job-monthly.ts              # table
node --import tsx scripts/bench-job-monthly.ts --operations # one JSON line per operation
node --test --import tsx test/neo-bench-job-monthly.test.ts
```
