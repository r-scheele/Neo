# Personal item alerts (#959, Phase B)

Alerts are off in the application. Only the local test supplies the approval reader, public link
resolver, consent, verified route, marketing template and mock adapter. There is no opt-in flow or
live provider change here. Keep the resolver disconnected until #968 defines trusted destinations and URL disclosure. See [personal item matching](PERSONAL-MATCHING.md) for the matching rules.

A listing can generate an immediate alert or a daily digest entry. Searching existing items for a
new request always uses a digest. A silent request never triggers an alert. Under the buyer lock,
the matcher applies up to 100 waiting verified receipts before locking a seller. If more remain,
it commits that progress, handles other buyers on the page and defers the job without using a retry.
The next run checks the current request and listing again. The matcher checks approval, consent,
the latest eligible Commerce WhatsApp route and a current public link. Overlapping requests share one
waiting alert per item. A newer version replaces a waiting alert even across routes. After a possible send, only a lower price qualifies again. A decline covers
every request for that item.

Before recording a send attempt, the worker checks the exact item version, current approval, at
least one active matching request with alerts enabled, and the public link again. A missing check
blocks the send. If another verified receipt arrives during these checks, the worker defers the
attempt and applies the receipt before trying again. The digest counts only surviving items and uses the first survivor's link.
The template is required even inside an open conversation. The alert contains no buyer details,
price or search terms. The link is resolved for the button and never saved in the intent.

“Stop item alerts” turns off this purpose. “Stop promotions” and “STOP” also cover it. Existing
quiet hours, daily caps and budget checks apply. A seller lock can delay delivery for up to four
attempts. On exhaustion, a worker that still owns the claim and has no possible send suppresses
the matches as `match_busy`. Unrelated alerts remain eligible. A rejection can retry after fresh
checks. An uncertain send waits for reconciliation. A change after the attempt commits cannot
recall a message already being sent.

From `platform/neo-api`, use Node 24, test mode, mock providers and a private PostgreSQL 17
database in `NEO_TEST_POSTGRES_URL`. Run `node --import tsx --test test/neo-item-alerts.test.ts`.
The test uses a disposable schema and links under `example.invalid`.
