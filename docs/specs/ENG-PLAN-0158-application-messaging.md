# Programme messaging verification

1. Verify account-specific invitations, workspace routing, safe template
   fields, purpose-specific consent, handover and channel budgets on
   PostgreSQL 17.
2. Run the durable worker with mock WhatsApp, email and SMS adapters. Exercise
   explicit acceptance, safe retry, lost acknowledgement, duplicate and
   out-of-order delivery events, and recipient-only in-app access. Exercise
   consent revocation and claim takeover between reservation and dispatch.
   Verify the budget and early receipt with an actual price from the adapter.
3. Verify commands through the scheduler and reminder handoffs once the
   dependency branches are combined. Recheck eligibility and consent before
   delivery. Keep the queue payload limited to message identifiers.
4. Run API typecheck, documentation checks and the existing outbox and workspace
   audit regression. Record independent review and exact hosted checks before
   programme integration.
