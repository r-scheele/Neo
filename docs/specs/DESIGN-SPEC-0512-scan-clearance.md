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
| Exports and reminders | Programme checklist export contains labels, status and revision metadata. Report legacy revisions as needing replacement. Record and privacy exports do not stream collected objects. Reminders and cleanup retain their existing policy. |
| WhatsApp document intake and forwarding | Existing inbound documents are used for payment receipts and dispute evidence. #512 preserves those contracts. General forwarded content, its receipt and customer messaging belong to #513. That intake must use the shared inspection contract before a document reaches a reader. |
| Homes and Commerce media, including inspection evidence | Homes listing and inspection media and Commerce product photos are media-specific paths with their own supported formats and authority. They do not read programme document storage. |
| Extraction, model context and vault | No current caller extracts, forwards or passes collected files to a model. #516 and #519 must consume an authorised, digest-verified buffer at use. #104 governs how extracted data enters a model. |
| Replay and cleanup | Operation replay returns metadata only and can never publish an uncleared stage. Cleanup removes private bytes and scan metadata. Existing queue and worker ownership stays in place. |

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

Earlier revisions have no explicit scan record. Do not backfill clean results from review or upload timestamps. Keep historical decisions intact, block byte access and require a fresh scanned upload to use a document again. A purge removes the scan result with its revision metadata. Roll forward with a fix for any rollout issue. Running the previous readers would remove the clearance check.

## Build and acceptance

1. Inventory review checks every row above against actual callers, including raw storage reads. Keep shared entry and durable queue ownership.
2. PostgreSQL tests check pending and terminal denials, exact bytes, concurrent replay, revoked authority, legacy transition and repeated cleanup.
3. HTTP registration tests check visible errors and successful replacement with a synthetic scanner. WhatsApp Lab receipt scenarios belong to #513, since this branch has no general WhatsApp document intake to exercise.
