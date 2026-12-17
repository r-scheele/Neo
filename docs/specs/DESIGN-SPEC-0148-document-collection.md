# Programme document collection

[Issue #148](https://github.com/r-scheele/Neo/issues/148) adds a document checklist
for each submission. The published form supplies requirements, visibility rules,
labels, allowed formats and size limits. A policy sealed to the same version
supplies file validity, retention and reminder timing. Existing programmes keep
their policy when an application publishes a new version.
The policy must cover all required upload questions. Document checklists bind
uploads at the submission level and reject required or configured upload
questions inside repeating rows before opening a request.

## Applicant and reviewer access

Staff open a request for a submission. Link issuers need membership management
and the applicable document permission for the request's application. An applicant link grants specific
checklist, upload or file access to that request. A successful upload spends one
use. The same active link can recover the receipt for that operation while the
file remains valid. Revocation blocks access immediately.

A current workspace or application grant controls staff access. Reviewers can
see pending files, accept or reject them, request a replacement and read
previous revisions while those files remain valid. Reviewers confirm the current
review sequence with each decision. A retry of an older decision cannot replace
a newer one. The checklist export includes
statuses and document IDs. Private keys, file digests and token data stay in
the backend.

## Files and reminders

The upload service checks the file format and configured limit, then requires an
inspection result from the storage caller. It stages a private key before saving
bytes. It checks authority again and records the new current revision in one
transaction. A failed replacement leaves the earlier revision current. Form
drafts resolve verified document IDs against the bound submission and upload
question.

The cleanup worker hides expired files, retries failed deletion and erases file
metadata after deletion. The database retains the storage pointer until cleanup
succeeds. It retains status and review history. Missing,
expiring and replacement reminders persist in PostgreSQL. A database handoff
checks current eligibility before recording an accepted reminder. Conditional
form edits can add newly required reminders. Workers can discover due reminders
and recheck accepted ones immediately before delivery. The channel
adapter will use the consent and delivery rules from
[#158](https://github.com/r-scheele/Neo/issues/158). The generated applicant
pages in [#147](https://github.com/r-scheele/Neo/issues/147) can use the same
checklist and file operations.
