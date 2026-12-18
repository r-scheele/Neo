# Group travel acceptance

The reference programme is a group trip with one booking application per traveller. Use the shared application engine to publish a version and open a programme. Add the trip, traveller, booking, itinerary stops and accommodation preferences through generic records. A preference can carry a room assignment label for manual allocation. Generic record links are confined to the same programme and workspace.

The booking application is the source for its document checklist, approval status and instalment balances. Staff start the application against an active booking in the same programme and workspace. The application uses that booking’s stable record ID, so the existing submission primary key allows one application per booking, even after a reference edit or a closed application. Submission checks that the booking is still active. The application keeps that identity if staff later archive the booking. Payment and private file records are never copied into generic records.

The reference journey submits a booking with a private travel document, checks the accepted document and paid balance, and confirms approval. A coordinator checks document and payment readiness before deciding. The current approval rules do not enforce these prerequisites automatically. The sample amounts and capacity are only sample configuration.

Use the generated trip overview to view bookings, itinerary, accommodation, approvals, and verified totals. Show only the configured operational columns. The trip overview is for signed-in workspace staff and is read-only.

## Follow-up issue proposals

- Add configurable approval prerequisites for accepted documents and settled balances if travel needs automatic enforcement.
- Add room inventory, occupancy and conflict-safe room assignment. The current room label is an allocation hook.
- Add itinerary times, time zones and changes, plus multi-traveller bookings if needed.
- Qualify the real payment and reminder delivery paths separately before enabling them for travel.
