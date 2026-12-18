# Consent-based programme messages

[#158](https://github.com/r-scheele/Neo/issues/158) gives applications one
messaging service. Authorised staff invite a specific account for a submission.
The applicant accepts with that signed-in account and controls consent for
each workspace, channel and purpose. A workspace administrator chooses an
approved route. The service checks consent, handover and budget before
reserving a durable message occurrence.

## Templates and delivery

A staff member approves the template against a published notification
capability. The pinned version supplies the message configuration. Template
fields come from the programme's name and registration deadline. File links,
application answers, identity details and provider credentials are excluded
from the template data and job payload.

The worker rechecks the programme, submission, consent, handover and route
before dispatch. In-app delivery writes an entry for the authenticated recipient.
WhatsApp, email and SMS use a workspace-bound adapter with a verified receipt
parser, a bounded price and a send deadline. The worker records a dispatch
marker and rechecks the claim and consent immediately before initiating delivery.
An unknown outcome goes to reconciliation. The worker retries only when the
adapter confirms it did not send.

Verified provider events record delivery and failure independently of provider
acceptance and settle ambiguous queue work. Duplicate events preserve the
earlier receipt. Late failure events leave a delivered message in its delivered
state. Acceptance can still supply the actual cost if the receipt arrived
first. Dispatch checks the current budget against the provider's price ceiling
and earlier charges.

## Integration

[#146](https://github.com/r-scheele/Neo/issues/146) supplies scheduled programme
occurrences. [#148](https://github.com/r-scheele/Neo/issues/148) supplies
document reminders and current checklist eligibility. An approved template
uses the scheduled rule key as its purpose, or one of `document_missing`,
`document_replacement_requested` and `document_expires_soon` for a document
reminder. A document reminder has one approved notification capability across
its templates. Both sources recheck current eligibility before delivery.

The channel adapter registration requires an approved sender route and a
verified receipt parser. `createAppServer` uses the same registered application
WhatsApp adapter for the worker and for receipts sent to `/webhooks/whatsapp`.
The adapter must send the message's idempotency key as WhatsApp callback data.
The signed delivery and failure statuses go to the adapter with their send key,
provider reference, status and recipient. Neo matches them to the configured
route and workspace before recording the outcome. The default worker delivers
in-app messages. Local verification supplies an explicit mock adapter.
