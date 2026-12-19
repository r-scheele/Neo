# Group travel acceptance

The reference programme is a group trip with one booking application per traveller. Use the shared application engine to publish a version and open a programme. Add the trip, traveller, booking, itinerary stops and accommodation preferences through generic records. A preference can carry a room assignment label for manual allocation. Generic record links are confined to the same programme and workspace.

The booking application is the source for its document checklist, approval status and instalment balances. Staff start the application against an active booking in the same programme and workspace. The application uses that booking’s stable record ID, so the existing submission primary key allows one application per booking, even after a reference edit or a closed application. Submission checks that the booking is still active. The application keeps that identity if staff later archive the booking. Payment and private file records are never copied into generic records.

The reference journey submits a booking with a private travel document, checks the accepted document and paid balance, and confirms approval. A coordinator checks document and payment readiness before deciding. The current approval rules do not enforce these prerequisites automatically. The sample amounts and capacity are only sample configuration.

Use the generated trip overview to view bookings, itinerary, accommodation, approvals, and verified totals. Show only the configured operational columns. The trip overview is for signed-in workspace staff and is read-only.

## Follow-ups

- **Approval prerequisites.** Keep the coordinator's manual checks in the shared approval flow [#143](https://github.com/r-scheele/Neo/issues/143). Defer configurable rules that require accepted documents and settled balances before approval until a travel programme needs automatic enforcement.
- **Room allocation.** Track room inventory, occupancy and conflict-safe assignment under the demand-validated travel extension in [#169](https://github.com/r-scheele/Neo/issues/169). The current room label is a hook for manual allocation.
- **Itineraries and bookings.** Take itinerary times, time zones and change handling into the itinerary design in [#169](https://github.com/r-scheele/Neo/issues/169). Defer multi-traveller bookings until there is a confirmed need. Each booking in the reference journey has one traveller and its own documents, balance and approval.
- **Live payments and reminders.** Use the shared Paystack staging qualification in [#116](https://github.com/r-scheele/Neo/issues/116) and the messaging delivery capability in [#158](https://github.com/r-scheele/Neo/issues/158). Qualify travel's actual payment and reminder paths separately before enabling them, following [provider certification](../PROVIDER_CERTIFICATION.md). The reference journey uses sandbox evidence only.
