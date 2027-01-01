# Staging readiness tracker

Tracks #84, #86, #91, #961 and #1012. Keep local checks separate from live delivery.

## Observed on 2026-12-31 at 13:47 Lagos

Staging release `686b09db` was healthy with public customer access and private saves on, both customer
lists empty and a current worker heartbeat. The Meta number matched the configured public number and
reported connected. Template management returned 403. No new inbound conversation had been observed
since the rollout. After a rollback to `686b09db`, both URL checks fail because that build omits
`whatsappMocked` and `publicTesting.stagingOpenAccess`. Check the deployed commit, worker heartbeat,
public access settings and a real WhatsApp reply before judging the rollback.

## 1. Reminder-only deployment

| Gate | What to verify | Issue | Owner | Evidence |
| --- | --- | --- | --- | --- |
| R1 | Chat creates a task only after confirmation | #775 | Task conversation | A signed message creates exactly one task |
| R2 | A wake produces one permitted outbound reminder | #496, #515 | Worker and notification | Verify the worker after restart and inspect receipts |
| R3 | Staging uses the dedicated reminder path | #515 | Notification | Keep general dispatch off and verify route, rate and consent |

Native buttons on replies to a customer message need neither the dispatch flag nor a template.

## 2. Settings and provider gates for reminders, before enabling delivery

| Dependency | Required | Observed | Action | Verify | Status |
| --- | --- | --- | --- | --- | --- |
| Meta access | Access to the configured business | **Denied** (coordinator, 2026-12-31 10:24) | Restore template access separately from number diagnostics | Read the business in Meta | Blocked |
| Replies | Use the staging default `WHATSAPP_DELIVERY_MODE=outbox` | Outbox enabled on 686b09db | Verify an inbound reply | `reply-outbox` | Phone test pending |
| Sandbox checkout | Requires both `CLOSED_BETA_PROVIDER_WRITES_ENABLED` and `AUTOMATED_COMMERCE_WRITES_ENABLED` | Both enabled on 686b09db | Test separately from chat | Sandbox only | Unverified |
| Open access | `STAGING_OPEN_ACCESS_ENABLED=true`: anyone may message staging, with no signup or tester list (owner direction, 2026-12-31, #1012). Staff permissions, moderation, consent and budgets are unchanged | Open access on (coordinator, earlier on 2026-12-31) | Keep on | Config check `open-access`; URL check `public-access` | Unverified |
| Sender isolation | A named staging `META_WHATSAPP_PHONE_NUMBER_ID`, with production numbers in `PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS`. Leave both tester lists empty | Not rechecked | Confirm both on the server | `sender-isolation`, `env-valid` | Unverified |
| One reminder | `STAGING_REMINDER_SENDS=1:<the owner's +234 number>`, once the owner approves the send | Unset (coordinator, 2027-01-01) | Set it last, after the rows below | `reminder-recipient`, `account-timezone`; the database check `reminder-attempt` | Missing |
| Reminder cost | The Nigerian service rate and a verified exchange rate on record | Neither is on record (coordinator, 2027-01-01) | [Import both](neo-core/0517-provider-pricing.md#load-whatsapp-costs-on-staging) from a checked source | Database check `reminder-cost` | Missing |
| Conversation controls | `COMMERCE_WHATSAPP_ENABLED=true` (default) and `STAGING_PRIVATE_TURNS_ENABLED=true` | Open access works in local tests | Verify with an unlisted sender | `commerce-whatsapp`, `private-turns`, `env-valid` | Pending deployment |
| Task wakes | `NEO_TASK_WAKE_PRODUCTION_ENABLED=true` | Not in `staging.env.example`; defaults off | Set it on staging after R1 and R2 | `task-wakes` | Missing |
| Worker | `PROCESS_ROLE` `all` or `worker` (unset means `all`), one process sweeping | Template uses `all` | Confirm on the server | `worker-role`; a due wake runs after a restart | Unverified |
| Send certification | Not needed for the one reminder, which has [its own signed check](RUNBOOK.md#the-one-staging-reminder-517). Every other proactive send needs it | None on record (coordinator, 2027-01-01) | None for the reminder test | `test/neo-reminder-delivery.test.ts` | Not required |
| Template | Approved by Meta for any send outside the 24 hour window | None known | Prepare and submit if needed; a 2 minute test stays inside the window | Template status in Meta | Missing |
| Spending | One reminder attempt, US$0.05 for the whole test | Enforced in code, which refuses without a price | Lead's go-ahead before the real send | Refusal tests in `test/neo-reminder-delivery.test.ts` | Waiting for go-ahead |

## 3. Isolation

| Resource | Required | Observed | Status and action |
| --- | --- | --- | --- |
| Application | Separate Coolify app on a pinned commit | Separate app, pinned SHA (notes, 2026-12-27) | Recheck the SHA |
| Release labels | `/health` release names the running commit | Set by hand, so it can disagree with the build (notes) | Update on every deploy; `--expect-commit` checks the label, not the image |
| Database and credentials | Own PostgreSQL | Own "Neo Staging PostgreSQL" (notes, 2026-12-19) | Verify the target hash on the server |
| Queues and workers | Use only the staging database | Follows from the database | Verify |
| File and media storage | Own storage, never a production bucket | Local uploads (notes, 2026-12-19) | Verify it survives a redeploy |
| Phone number and webhook | Staging number only, webhook to staging | Own number with a phone-level webhook override (notes) | Verify in Meta |
| WABA and Meta app | Distinct preferred; a shared WABA must be acknowledged | **Shared with production** (notes, 2026-12-19) | Acknowledged setting required; no template or account change may affect production |
| Meta credential | Staging credential | **Same system-user token as a production route** (notes, 2026-12-21) | Isolation gap. Owner decision: separate token. Never revoke the shared one |
| Flow and keys | Own Flow and RSA key | Not established | Needed for checkout only, not reminders |
| Auth secret | Own, at least 32 characters | Not established | Verify without printing it |
| Callbacks and URLs | HTTPS, no production host | `staging-*.withneo.app` pointed at a dead server (notes, 2026-12-19) | Confirm the host actually in use |
| Payments | Test keys, real money off | Test key; real money off (coordinator, 2026-12-31) | Keep |
| Provider writes and effects | Test providers only; anyone may message, nobody is messaged unprompted | Provider writes on; sandbox logistics and payouts off (coordinator, 2026-12-31) | Confirm writes are intended |
| Other tools | No unapproved provider use | Assistant tools and web search on (notes, 2026-12-26) | Keep within the approved staging limit |
| Deployment credentials | Held outside the repository | Coolify sign-in by the coordinator | Keep |
| Test records | Synthetic and staging only | Not established | Label them |

## 4. Personal buying and selling (after reminders)

| Gate | Implementation | Action |
| --- | --- | --- |
| Sign in, publish, item pages, interest | Open staging uses WhatsApp confirmation in the initiating browser | Match `PUBLIC_WHATSAPP_PHONE_NUMBER` to the staging sender and enable personal items |
| Staff approval | An existing super admin must first message Neo Test, use `/admin/claim` within 24 hours, then grant eight-hour review access at `/admin/personal-items/access` (#1011) | #975 owner; an existing super admin must be able to sign in |
| Match alerts | The server reads `STAGING_ITEM_ALERT_APPROVAL`. Alerts stay off without a matching recorded budget and delivery checks | Notification owner |
| Delivery | Test delivery pages run only on local and test | No staging path yet |
| Apartment step | Template has `HOMES_ENABLED=false` | Property watch owner (#535) |

## Check a configuration or a server

```bash
cd platform/neo-api
# A local file of staging settings. Prints rule names, never values.
node --import tsx -- scripts/staging-readiness.ts --profile reminder --env-file /path/to/staging.env
# Read-only GET checks of a running server. A remote host must be HTTPS and named.
node --import tsx -- scripts/staging-readiness.ts --profile reminder --base-url https://<staging-host> \
  --allow-host <staging-host> --expect-commit <full-commit-hash>
```

All URL profiles require `/health.whatsappMocked=false`. A real database or AI provider alone cannot establish WhatsApp readiness.
Test checkout, photo storage and actual delivery separately. For personal items, open the reply in the browser that started sign-in.
Shop, order, creator and staff links require an existing eligible account and a recent message from its own phone.

Keep the `--` before the script so Node leaves `--env-file` to the checker. Blank option values are rejected before any request.
When supplied, `--expect-commit` requires a full commit hash and a server URL. The check never prints the server’s release label.

Leave out `--profile` for the buying and selling checks, which also require Homes, private saves, personal
items and a valid public WhatsApp number. An owner authentication template is unnecessary on open staging. Exit 0 means every check passed, 1 means a check failed,
2 means it could not run. The URL checks use no credentials. No check sends a message or submits a form.

- The reminder and rental URL checks read only `/health` and `/ready`. **Passing does not show that a reminder can be created
  or sent**: R1 to R3 are not visible from outside.
- A buying and selling page passes only with status 200, HTML, its own heading and the form that starts its
  journey, because the app answers unknown paths with 200.
- The URL check passes `public-access` only when `/health.publicTesting.stagingOpenAccess` is `true`. A release
  that does not report that field fails it.
- The legacy retention flags must stay off, alone or together.

## Check the one reminder and rental alerts separately

From `platform/neo-api`, use an approved staging settings file with read-only database credentials.
Omit `--check-database` for offline settings checks. The database records then remain unverified.

```bash
node --import tsx -- scripts/staging-readiness.ts --profile reminder --env-file /path/to/staging.env --check-database
node --import tsx -- scripts/staging-readiness.ts --profile rental --env-file /path/to/staging.env --check-database
```

Both profiles fail `commerce-whatsapp` when `COMMERCE_WHATSAPP_ENABLED` is off, even if private turns
are enabled. Leaving it unset keeps Commerce WhatsApp on. Both need private turns, an all or worker
process and general dispatch off. Reminders need task wakes,
the named number and the billing time zone. Rentals use their own sweep. Check `rental-route`
for the private Homes mapping and `rental-charge` for current `STAGING_PROPERTY_ALERT_ZERO_CHARGE`
evidence covering the exact account, sender and Homes tenant. Each approval lasts at most seven days.

The optional read-only transaction checks the Nigerian service cost. For rentals it also checks the configured
Meta route, credential version and callback against the certification records, and any positive estimate fails. For
reminders it prices the test's four messages now and two minutes ahead, and checks that the one attempt is unused and no test has begun.
Do not change a rate to make this pass. It reserves nothing.
A pass cannot confirm a running worker, consent, STOP status, an open 24-hour window or delivery.

## Before the manual reminder test

- [ ] R1 to R3 fixed, reviewed and merged into `programme/neo-core`
- [ ] Config check passes on the staging settings, with open access on
- [ ] URL check passes, including the expected commit
- [ ] The button fix (#1063) is in that commit, or a tap on "Confirm reminder" can be lost
- [ ] Restart, duplicate confirm, cancel, changed time, disabled route, provider timeout and withdrawn permission
      are proved in the Lab
- [ ] A number on no list gets replies, has no staff access, and receives nothing it did not ask for
