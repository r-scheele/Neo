# Engineering plan for #159

1. Persist tenant-scoped schedules, bookings, waitlist entries and mutation receipts in migration 134.
2. Generate and validate local schedule slots with a shared rule implementation. Serialize reservation changes per schedule and record them in workspace audit.
3. Use the existing scheduled outbox for expiry and booking events. Bind paid confirmation to a trusted, booking-specific payment lookup.
4. Verify migration, separate-connection races, replay, workspace isolation, failed payment verification and worker restart on the dedicated PostgreSQL 17 database under Node 24.16.0.
5. Hand the shared worker and classification wiring patch to the integration owner with focused results and provider boundaries.
