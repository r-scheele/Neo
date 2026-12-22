# ENG-PLAN-0512: Store document scan results

**Tracking issue** [#512](https://github.com/r-scheele/Neo/issues/512)
**Design** [Document scan clearance](DESIGN-SPEC-0512-scan-clearance.md)

1. Migration 178 adds bounded scan state, attempt count and a clean digest to `neo_document_revisions`. An older row has no verdict. Older rows also store retry timing and a provisional result before any replacement request. A published row allows only a missing legacy verdict or accepted clearance. A system request for replacement can write a review event without a reviewer user ID. A clean digest is allowed only for an accepted scan and must match the revision's content digest. Record the new fingerprint in the existing privacy classification. Clear it during the owning purge so deletion and erasure use the same path.
2. Apply the shared inspection port to #148 staging under the existing blob lock. After a clean verdict, verify storage and publish the result in the same database transaction that consumes upload authority and updates the current revision. Existing cleanup handles a crash before that transaction. Public and staff byte reads return the checked buffer after the final scope and clearance checks.
3. Run the focused PostgreSQL document and registration tests against `neo_test_512`, plus typecheck, documentation checks and diff checks. Use only synthetic content. Rollout requires migration before new code and no old readers serving during the switchover.

## Operator rollout

1. Apply migration 178 before starting the new readers. After #643 qualifies the scanner, set `NEO_DOCUMENT_SCANNER_PATH` and the existing database and upload-storage configuration. The opt-in flag stays off by default.
2. From `platform/neo-api`, verify the storage for the workspace, then run one rescan batch. Both commands use read-only storage. The scan checks storage again before claiming any file. It saves a retry window before inspection and records only its result. A batch works on at most five revisions.

   ```sh
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts check-storage '<workspace ID>'
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts scan '<workspace ID>'
   ```

   Review the scan counts and this read-only status query. If storage was wrong, fix the configuration and run the storage check and scan again. Previously missing or changed results are eligible for another check after five minutes. An unavailable scanner stops the batch without consuming attempts. Per-file failures can use up to three attempts.

   ```sql
   SELECT CASE
       WHEN status = 'replacement_requested' AND legacy_scan_reason IS NOT NULL THEN 'copy_requested'
       WHEN legacy_scan_reason = 'missing' THEN 'missing_unconfirmed'
       WHEN legacy_scan_reason IS NOT NULL THEN 'recorded_result_for_review'
       WHEN scan_attempts >= 3 THEN 'exhausted'
       ELSE 'waiting'
     END AS state, count(*) AS revisions
   FROM neo_document_revisions
   WHERE workspace_id = '<workspace ID>' AND scan_state IS NULL
     AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
     AND valid_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
   GROUP BY 1;
   ```

3. After confirming that affected applicants need a new copy, preview the request command and review its counts by reason. The command rechecks storage and the candidate files, then verifies the current document and application when applying. Each run considers at most five revisions. Only `--apply` creates requests and reminders. A current missing result must be confirmed again by this command.

   ```sh
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts request-copies '<workspace ID>'
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts request-copies '<workspace ID>' --apply
   ```

4. To retry exhausted files after fixing the scanner or storage problem, stop the batch and list the exhausted revisions. Run the storage check again before restarting.

   ```sql
   SELECT id, request_id, scan_attempts, legacy_scan_retry_at
   FROM neo_document_revisions
   WHERE workspace_id = '<workspace ID>' AND scan_state IS NULL AND legacy_scan_reason IS NULL
     AND scan_attempts = 3 AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
     AND valid_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
   ORDER BY id;
   ```

   Reset a reviewed revision by ID.

   ```sql
   UPDATE neo_document_revisions
   SET scan_attempts = 0, legacy_scan_retry_at = NULL
   WHERE workspace_id = '<workspace ID>' AND id = '<reviewed revision ID>'
     AND scan_state IS NULL AND legacy_scan_reason IS NULL
     AND scan_attempts = 3 AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
     AND valid_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
   ```

5. To stop, stop invoking the commands and unset `NEO_DOCUMENT_LEGACY_RESCAN`. Let an in-flight invocation exit or terminate it. Keep the clearance-enforcing readers and preserve recorded results and replacement events. If the application binary must go back past this change, keep upload and original-file readers out of service until clearance enforcement returns.

Only synthetic files are used for local qualification. No production run is recorded.
