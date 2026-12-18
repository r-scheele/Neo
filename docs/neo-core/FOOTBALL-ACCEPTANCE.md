# Abuja football competition acceptance

The organiser publishes one Abuja competition for 32 teams. A team registers
exactly 18 players, supplies its team eligibility letter, pays NGN 100,000 for
its occupied place and waits for organiser approval. At full capacity the
accepted roster has 576 players and fees total NGN 3,200,000 before refunds or
fees. The registration closes at the configured deadline without removing
existing teams or their status access.

## Implementation plan

1. Reuse the football definition example and add an Abuja configuration
   for duplicates, documents, organiser review, reporting and scheduled
   actions. Seal the document policy against the published version.
2. Drive the public registration and status routes with their normal
   credentials. Exercise the existing service entry points for document
   requests, mock checkout, signed receipts, organiser decisions and
   outbox handling.
3. Reopen the database connection and HTTP server on the same schema. Fill
   31 places, race two independent connections for the last place and check
   payment eligibility, accepted roster, totals, audit and deadline closure.
   Race a valid capacity reduction with a signed receipt for an occupied place.
4. Record which surfaces and safeguards the frozen base connects.

## Setup and supported journey

- Create the business workspace and its organiser role, publish
  `abujaFootballCompetitionDefinition()`, seal `ABUJA_FOOTBALL_DOCUMENT_RULES`
  against that version, and create an instance with a closing time. Invite the
  organiser with application scope and open the instance.
- Create a programme registration grant for the `registration` page and
  `team_registration` form. The public page saves a draft and accepts exactly
  18 roster entries. Submission reserves a place and applies the duplicate
  policy below.
- On the frozen base, an authorised operator opens the document request, issues a
  request-scoped upload grant and links the uploaded document to the draft
  through the document and form services. The public page can display an
  attachment already saved to the draft.
- An authorised payment operator starts sandbox checkout for an occupied place.
  The signed payment receipt must match the intent, submission, NGN amount,
  currency and provider reference. A late charge for a rejected team is flagged
  for refund review without reclaiming a place. The matching signed refund
  clears that reconciliation case. An outstanding receipt can settle an
  occupied place after registration closes.
- Capacity changes can reduce the number of places or restore it to the
  published ceiling of 32. A reduction must account for occupied places.
- The organiser previews and confirms each decision. Approval requires full
  verified payment and a current, accepted review of the submitted letter.
  A correction uses a new
  submission-scoped edit grant because the original grant was consumed.
  The dedicated status credential keeps reporting the application and payment
  states after the edit grant is used and after closure.
- The generated dashboard searches team records and shows status counts,
  the approval queue, deadline and verified financial totals. The payment
  export gives a per-submission ledger and maximum fees.

## Duplicate policy

- Each active registration in the competition has a unique team name. Names
  are compared without leading or trailing spaces and without regard to case.
  The manager phone does not affect the match.
- Player IDs are case-insensitive and unique within a roster and across active
  team rosters in the same programme instance. Separate instances can reuse
  names and IDs.
- Submitted, under-review, changes-requested and approved teams keep their last
  submitted names and roster places. A successful correction can retain or
  replace its own entries. Draft, withdrawn and rejected teams do not reserve
  names or IDs. A conflict does not reveal the other registration or roster.
- This policy applies to instances created from the version that sets
  `duplicateFields` to the team name and `duplicateParticipantField` to the player
  ID. Existing instances keep their published definition.

## Integration gaps at d9b4f1e

| Requirement | Remaining connection |
| --- | --- |
| Organiser self-service | Workspace, role, programme, publication, link issuance and approval decisions use services. The generated organiser page is read-only. |
| Public upload and checkout | The public page displays the attachment state but offers no upload control or checkout action. A service issues each scoped upload grant and attaches the receipt. A payment operator starts checkout. |
| Team table filter and export | Search and a status summary are available. The generated table has no status filter or CSV export for team and roster records. The separate finance export covers payment rows. |
| Notifications and correction delivery | The durable queue can hand confirmations and a delayed follow-up to an injected adapter. The supplied worker has no programme delivery adapter and it does not issue and send a fresh edit grant automatically. |
| WhatsApp experience | The configured capability has no football registration conversation wired on this base. |
