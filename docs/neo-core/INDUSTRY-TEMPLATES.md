# Industry templates

Part of #169.

The authenticated template catalogue uses Neo's application definitions, published
versions, roles, document policies and programme instances. The catalogue describes
scenario validation. Commercial validation is tracked separately in [#157](https://github.com/r-scheele/Neo/issues/157).

## Set up a template

Use the existing seller session and send JSON to
`/seller/programmes/{workspaceId}/templates`. The route returns 401 if
`AUTH_SESSION_SECRET` is missing or there is no valid seller session. Seller
template requests log as `application_definition` and share the application
review rate limit.

1. **Choose.** GET the catalogue. Use the ID and version of a template marked
   `validated`. Its currency and ordered payment items describe which amounts to
   enter.
2. **Review.** POST to `/preview` with `templateId`, `version` and a new lowercase
   application key in `key`. Supply `paymentAmounts` as positive integer minor
   units in the listed item order, with one amount for each fee or instalment.
   Use an empty array for education document collection. The seller sets all
   amounts. Use the response to review wording, form questions, capacity, payment
   terms, approval steps, any role and document policy setup, and the
   template's onboarding steps. Review writes only a pending confirmation.
3. **Confirm.** POST the returned `confirm` object to `/confirm` before it expires.
   It contains `templateId` and a single-use token bound to the reviewed package,
   application key, actor, session and workspace. A new preview replaces the
   session's previous pending review. A completed confirmation returns a conflict
   on replay. If its response was lost, find the draft programme in that workspace
   by the key you entered during review.
4. **Prepare registration.** The response includes the application definition,
   published version and draft programme IDs. Complete the steps below before
   opening the programme using the existing lifecycle.

Both steps require current workspace-wide `programme.manage` permission.
If a starter role is missing, the existing role service also requires
`workspace.manage_roles` and the permissions being granted. A conflicting role
must be resolved by workspace staff. Review and confirmation never add members
or assign roles to people. Setup writes and its audit event commit together.
A failed confirmation leaves no partial application, policy, role or programme.
Confirming alone opens no registration, sends no messages and charges no fees.

## Validated templates

| Template ID | Wording and starting point | Finish onboarding |
| --- | --- | --- |
| `football-competition` | Abuja Football Competition, team registration and eligibility letter | Set the deadline and assign scoped organisers. Confirm the team fee and open registration. |
| `training-academy` | Training Academy, student enrolment, qualification evidence and tuition instalments | Review capacity, admissions and tuition before opening enrolment. |
| `education-document-collection` | Education Applications, applicant checklist and document review, with no fee | Assign document reviewers and open the intake. Issue scoped applicant links. |
| `group-travel` | Group Travel, traveller booking, itinerary, rooms and trip fees | Create trip, traveller and booking records, assign travel reviewers and link applications to bookings. |

Use the existing workspace role and invitation flows to assign reviewers.
The corresponding football, academy, education consultant and travel scenario
tests cover the downstream capabilities. The industry template test exercises all
four onboarding paths and verifies the stored versions and document policies on PostgreSQL 17.
It also sends preview and confirmation requests through the HTTP server to verify
that the workspace owner can create a draft and that anonymous and other-workspace
callers are denied.

## Contracts and isolation

The catalogue has contract version 1. Each validated template has its own version
and packages an application definition with onboarding wording and an optional
extension. Extension contract version 1 permits only declared starter roles and
document policies. Role permissions and document fields are checked by their
owning services. The caller selects an existing package version through its ID.
Application data and extension instructions come from the server catalogue.

Publish changes to an existing package as a new template version. Bump the
extension contract version when its shape or meaning changes, and add explicit
support before accepting it. Confirmation reviews bind to the compiled definition
digest and full package, including extension settings. Published definitions keep
their own immutable version and do not depend on later catalogue revisions.
The generic engine works on the application definition and existing shared
capabilities. The catalogue composes extensions outside the engine. Student ID
generation uses the definition's name field. Earlier definitions without that
binding can still use a required text field named after the record key with a
`_name` suffix. This convention applies across application types.

## Planned templates

The catalogue marks these entries `planned`. They have no installable package
or commercial availability. The specs describe work to validate before packaging.

| Template ID | Extension specification |
| --- | --- |
| `membership-association` | Track members and term-based membership records. Issue or revoke membership cards after confirmed dues or authorised waivers. Renew against a recorded expiry date and keep the previous term visible. |
| `appointment-booking` | Bind service duration and buffers to staff availability. Reserve time atomically, release it on cancellation and record commission from completed appointments using an approved rate. |
| `event-management` | Publish ticket tiers and hold inventory against one capacity source. Issue an opaque QR credential after acceptance or verified payment. Check in once and preserve the scan audit. |
| `property-management` | Link properties and units to lease and rent obligations. Reconcile verified payments and let authorised staff assign and resolve maintenance cases. Keep tenant and lease details private. |
| `solar-aftercare` | Register equipment serials against installation and warranty records. Evaluate warranty coverage from authoritative dates and terms. Track service case triage, assignment and resolution with an audit trail. |
