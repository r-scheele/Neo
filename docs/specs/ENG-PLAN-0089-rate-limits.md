# ENG-PLAN-0089: WhatsApp paid-work decisions

- **Tracking issue** #89
- **Implements** [DESIGN-SPEC-0089](DESIGN-SPEC-0089-rate-limits.md)
- **Surfaces affected** `platform/neo-api`
- **Public-claims impact** none

## Upgrade and compatibility

Phase A can ship first because timely, verified payment and delivery receipts need no schema change. Phase B applies additive migration `179_whatsapp_paid_work_decisions.sql` to PostgreSQL 17 before starting the new worker. It adds two nullable decision columns to `inbox_events` and a partial expiry index in one transaction. Existing events need no backfill. The Phase A web and worker keep using their existing inbox contract on the upgraded database.

The `ALTER TABLE` takes an `ACCESS EXCLUSIVE` lock on `inbox_events` through the index build and commit. The reviewer measured a receipt lookup blocked for 986 ms on a 200,000-row fixture. Use 200,000 rows as the verified planning size. The live count is unverified. Check the target table's estimated row count and rehearse on a representative copy if it is larger. Schedule the migration for a quiet window with inbox workers drained and support ready to check receipt retries. The two-second `lock_timeout` bounds the wait to acquire the lock. If it times out, PostgreSQL rolls the transaction back and the operator can retry during a quieter window.

## Decision lifecycle

The guard resolves the participant from the verified route and takes the existing canonical participant lock. A transaction records the quota count, nullable inbox decision and any cooldown reply through the existing outbox. A retry or manual replay reuses the decision for the same event. The cooldown aggregate and sequence use the opaque participant ID. The delivery payload holds the destination. Erasure empties the payload and keeps only the unlinked command outcome.

The two nullable Booleans are internal quota metadata linked to a participant's inbox event. They contain no receipt content, phone number or address. The expiry sweep clears them in bounded batches after an event has been completed for 24 hours. Retryable and dead-letter events keep their decisions until they complete or are erased. Commerce and Homes erasure clear affected inbox decisions, cancel pending cooldown sends, unlink cooldown commands and remove their sequence rows. The canonical lock orders erasure with decision creation and cooldown dispatch. A provider send already accepted cannot be withdrawn. An unresolved delivery keeps the existing no-blind-retry rule. Opaque counter keys expire through the existing sweep.

## Verification and rollback

Use the isolated PostgreSQL 17 database `neo_test_0089` on port 5549 and synthetic providers. Verify a new database, an upgrade with a pre-existing receipt, prior Phase A receipt and settlement after the upgrade, quota continuity across replay, expiry before and after 24 hours, and the inbox, outbox, sequence and counter rows after erasure. Run the focused suites, typecheck and docs check. CI and independent review still gate promotion. Commerce AI and speech hooks stay with their owning tasks.

To roll back Phase B, pause its workers while in-flight cooldown sends settle or enter reconciliation. Resolve queued cooldown sends before switching to Phase A. Keep the additive schema and defer replay of events with stored decisions until Phase B returns. Phase A does not erase the new records, so keep Phase B privacy handling available until those records have been unlinked. Reapplying Phase B resumes the decision and expiry paths.
