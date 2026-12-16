# Public programme registration and status

[Issue #147](https://github.com/r-scheele/Neo/issues/147) lets a participant start a draft from a programme link, resume the same draft, submit it and return to their own status page. The existing published definition and form revision remain authoritative.

## Start and resume

A programme link admits a participant to a specific open programme. Starting a draft requires an explicit POST and a stable browser operation ID. The server validates the programme grant and atomically records the start, creates the draft as a public actor and binds the new submission to its resume credentials. A replay returns the same draft and cannot spend a second use. Opening a link to view the form spends no use.

Use the existing submission-scoped token and form services for save and submit. Keep an independent own-status grant so spending a one-use submit grant leaves the receipt and status available. A valid status grant also opens the read-only status page when a draft or a changes request has no usable form grant. A shared programme link can be revoked to stop new drafts. Submission credentials expire and revoke independently. Programme closure stops new edits and preserves access to an existing receipt or status when the corresponding grant remains valid.

Handle the link on a first-party exchange route, then redirect to a clean URL. Store the scoped credential in an HttpOnly, same-origin cookie with the appropriate path and a bounded lifetime. Enforce the existing request limits and validate CSRF on browser writes. Keep credentials out of client scripts, URLs after exchange, logs, audit metadata and responses that do not need to deliver the link.

## Page and WhatsApp behavior

Render the pinned form fields and current saved answers. The public view can read the current submission status and applicant-safe document and payment details only from services bound to the same workspace, programme and submission. Approval notes, staff actions and other applicants remain inaccessible.

The WhatsApp flow shares the same draft reference and a scoped resume link. Record the originating conversation through its verified inbound route and use the existing authorized delivery path for confirmations. Local verification uses synthetic sessions with no external delivery. Use the document and payment contracts from #148 and #149. Sandbox checkout and a reviewed file adapter are required for those browser cases.
