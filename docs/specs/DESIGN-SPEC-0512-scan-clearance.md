# DESIGN-SPEC-0512: Document scan clearance

**Tracking issue** [#512](https://github.com/r-scheele/Neo/issues/512)
**Workflow** `design-eng-implement` with a short engineering plan for migration 178
**Verified base** `6f107a58b405844dfd3825598ada77f392d8aed7`

## Server read inventory

| Path | Decision |
| --- | --- |
| Applicant and reviewer originals, `readPublicNeoDocument` and `readNeoDocumentForReviewer` | Both go through `readDocumentFile`. Require a saved clean result before storage access. Recheck authority, revision, clearance and the bytes' digest before returning the buffer. No web route currently calls either reader. |
| Web document downloads, `neo-document-download.ts` | Generated #161 HTML from `documents.ts`. This route serves no collected file bytes. |
| Staff queues, review decisions, applicant checklists, form binding and workflow evidence | Existing projections read revision metadata. Require clearance for accepting a review, binding an upload, or using an accepted review as evidence. An authorised reviewer can still request a replacement. |
| Exports and reminders | Programme checklist export contains labels, status and revision metadata. Show the file check separately from the document decision. Record and privacy exports do not stream collected objects. Reminders and cleanup retain their existing policy. |
| WhatsApp document intake and forwarding | Existing inbound documents are used for payment receipts and dispute evidence. #512 preserves those contracts. General forwarded content, its receipt and customer messaging belong to #513. That intake must use the shared inspection contract before a document reaches a reader. |
| Homes and Commerce media, including inspection evidence | Homes listing and inspection media and Commerce product photos are media-specific paths with their own supported formats and authority. They do not read programme document storage. |
| Extraction, model context and vault | No current caller extracts, forwards or passes collected files to a model. #516 and #519 must consume an authorised, digest-verified buffer at use. #104 governs how extracted data enters a model. |
| Replay and cleanup | Operation replay returns metadata only and can never publish an uncleared stage. Cleanup removes private bytes and scan metadata. An opt-in rescan records results under the scoped object lock. A separate operator command can request copies. Existing queue and worker ownership stays in place. |

## Clearance and rollout

The server reserves a private revision using the existing scope, idempotency key and object key. The shared scanner port receives a bounded copy of the bytes. Programme policy and content signatures limit input to approved PDF and image formats. Archive, Office and executable inputs are unsupported here. The scanner must enforce any decoder or embedded-content limits for supported files. Scanner selection and qualification belong to #643.

Only an explicit accepted result can publish a revision. Verify the stored bytes before publishing and hash the actual buffer again at each authorised read. Record the scan state and accepted digest on the revision in PostgreSQL. This binds clearance to the workspace, request, revision, object key, programme-collection purpose and byte digest.

| Result | Upload response |
| --- | --- |
| Pending | The file check is pending. Retry the same upload. |
| Infected or rejected | The file did not pass document inspection. Send another file. |
| Unsupported | The file type or contents cannot be checked. Send a supported file. |
| Timed out | The file check timed out. Retry the same upload. |
| Failed | The file check failed. Retry the same upload. |
| Unavailable | Document inspection is unavailable. Try again later. |

Retry transient results under the existing revision lock, up to three scan attempts for the same upload. A new upload is needed after the attempt limit. Terminal rejections stay blocked for that operation. Publish only after rechecking authority, expiry and the expected current revision in the final transaction. The existing cleanup removes abandoned stages. Missing scanner configuration keeps new uploads closed.

The earlier upload path already required the inspection adapter to return `accepted` before publication. It did not record that verdict. The programme decision is to recheck the stored bytes on the server. Earlier revisions wait in **Check pending** and cannot be downloaded until the same digest is verified and the scan is clean. Staff keep the actual review status, document ID and review sequence. A clean scan needs no applicant action.

Applicants can save a draft or upload for a different question while an earlier file is pending. Submission requires clearance for every included file. Applicants can wait, upload a new copy, or explicitly omit an optional unchecked file.

The operator configures the scanner, verifies storage, runs the bounded rescan, and reviews the result counts before requesting copies. The storage check samples the five newest retained objects and five by revision ID. Requesting copies requires every sampled object to match its saved digest. A scan can still clear an individually matched file if another sample is missing or changed. Scanning contacts nobody, and a missing or changed file spends no scan attempt. The read-only maintenance connection never creates a bucket. Access, configuration and network failures stop work. An authorized operator can name up to ten individually verified losses per run. Applying records who confirmed each loss and why. Those records carry over to later batches even if the strict storage check still blocks the copy requests. A provisional missing result still counts as a storage mismatch.

The rescan records results and never sends reminders or requests a copy immediately. The copy command defaults to a dry run with counts by reason and needs an explicit apply action. It can create an event and reminder only for a current revision in an undecided application. Staff rejections and already decided applications are preserved. Reminder delivery rechecks the application decision. If a later scan clears a current original, restore its earlier review status and withdraw the latest system copy request and any queued reminder. A staff decision supersedes the system request. If the applicant already replaced the file, preserve the replacement and its history. A withdrawn system request counts as satisfied when staff reopen the application. The applicant can resubmit from the registration page, or authorized staff can confirm resubmission from Applicant documents. Both use the existing form checks. Recovery leaves the application status in place until someone resubmits. If a recovered original or its replacement expires before resubmission, the same correction becomes outstanding again, including after the expired bytes are purged.

The opt-in batch saves retry timing in PostgreSQL. Scanner unavailability stops the batch without spending attempts. If a missing or changed original returns after three attempts, it gets one additional scan of the matching bytes. Infected and unsupported verdicts are final for the recorded bytes. A confirmed loss preserves those verdicts and still permits a copy request. Other confirmed originals that return before a copy is requested remain eligible for scanning. A scanner timeout stops its process group, first with SIGTERM and then SIGKILL after a short grace period. The timeout result is recorded after the hard kill is confirmed. #643 owns scanner selection and qualification. A later infected result for a revision already cleared is outside this transition. No owning issue for that lifecycle was identified.

Renewed links after grant expiry are limited to authenticated WhatsApp-origin registrations. The replacement reminder tells those applicants to send `RESUME` with the programme key in their original chat. A fresh signed handoff gives short-lived access to the same correction. Revoking an original grant stops access, and a final application decision ends the correction. Browser-only corrections work while their original grants are valid. Once browser access expires, correction reminders are suppressed and staff see that a fresh link is unavailable. A separate follow-up covers verified browser recovery.

Staff confirmation requires clearance for every included file. An applicant with a valid correction session can explicitly omit a blocked optional file, including an expired replacement. A required file that expires must be replaced before resubmission.

## Build and acceptance

1. Inventory review checks every row above against actual callers, including raw storage reads. Keep shared entry and durable queue ownership.
2. PostgreSQL tests check storage verification and recovery, exact bytes before and after scanning, outage and attempt limits, current-revision checks, approval denial for an unscanned accepted revision, and final application decisions.
3. HTTP registration tests check draft saving, preservation of other uploads, explicit optional omission, and a reopened application resubmitted by the applicant or by staff after the original clears. Synthetic executable tests check scanner process cleanup on cancellation, timeout and normal exit. Issue #512's pending and blocked WhatsApp receipt proof stays open with #513. The registration correction tests exercise a separate flow.
