# Programme payments verification

1. Verify that published one-off and instalment plans reserve an amount only
   for an application with a place. Exercise two calls using the same
   operation and a second operation for the same instalment.
2. Stub sandbox Paystack requests and sign synthetic callbacks. Verify live-key
   rejection, recovery against the original checkout reference, identifier
   checks, capture allocation, replay, late charges, transaction-bound refunds
   and immutable accounting.
3. Check the sandbox HTTP callback with an invalid signature and a signed
   replay. Verify that an unverified claim cannot write payment evidence in a
   non-test workspace. Verify the football and academy totals and exact totals
   above JavaScript's safe integer range. Reopen the database and check due
   dates, reminder eligibility and the handling of unlinked evidence.
4. Run existing programme, Commerce payment, payment adjustment, and audit
   tests on PostgreSQL 17. Require independent review and hosted checks before
   programme integration.

Use synthetic applications and stubbed sandbox requests for verification.
Live settlement and refund initiation stay behind the existing provider and
account gates.
