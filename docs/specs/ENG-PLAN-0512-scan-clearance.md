# ENG-PLAN-0512: Store document scan results

**Tracking issue** [#512](https://github.com/r-scheele/Neo/issues/512)
**Design** [Document scan clearance](DESIGN-SPEC-0512-scan-clearance.md)

1. Migration 178 adds bounded scan state, attempt count and a clean digest to `neo_document_revisions`. An older row has no verdict. Older rows also store retry timing and a reason when a replacement is needed. A published row allows only a missing legacy verdict or accepted clearance. A system request for replacement can write a review event without a reviewer user ID. A clean digest is allowed only for an accepted scan and must match the revision's content digest. Record the new fingerprint in the existing privacy classification. Clear it during the owning purge so deletion and erasure use the same path.
2. Apply the shared inspection port to #148 staging under the existing blob lock. After a clean verdict, verify storage and publish the result in the same database transaction that consumes upload authority and updates the current revision. Existing cleanup handles a crash before that transaction. Public and staff byte reads return the checked buffer after the final scope and clearance checks.
3. Run the focused PostgreSQL document and registration tests against `neo_test_512`, plus typecheck, documentation checks and diff checks. Use only synthetic content. Rollout requires migration before new code and no old readers serving during the switchover.

## Operator rollout

1. Apply migration 178 before the new readers start. Run this read-only count for the affected workspace. The query does not read file contents.

   ```sql
   SELECT status, count(*) AS revisions
   FROM neo_document_revisions
   WHERE workspace_id = '<workspace ID>'
     AND scan_state IS NULL
     AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
     AND retain_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     AND valid_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
   GROUP BY status;
   ```

2. After #643 qualifies the scanner, use the existing storage and database configuration and set `NEO_DOCUMENT_SCANNER_PATH`. From `platform/neo-api`, explicitly enable one batch for the workspace.

   ```sh
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts '<workspace ID>'
   ```

   The command works on at most five revisions and prints counts. Repeat as needed. A transient result schedules another attempt after five minutes, up to three attempts. Once exhausted, the file stays pending and requires operator review after the scanner recovers. The batch can be restarted and two invocations cannot release or request replacement for the same revision twice.

3. To stop, stop scheduling the command, unset `NEO_DOCUMENT_LEGACY_RESCAN`, and let an in-flight invocation exit or terminate it. Its saved claim preserves the delay and attempt count. To roll back the rescan, leave the flag off and keep the clearance-enforcing readers. Preserve recorded verdicts and replacement events. If the application binary must go back past this change, keep upload and original-file readers out of service until the clearance check is restored.

Only synthetic files are used for local qualification. This plan records no production run.
