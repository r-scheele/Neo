# ENG-PLAN-0512: Store document scan results

**Tracking issue** [#512](https://github.com/r-scheele/Neo/issues/512)
**Design** [Document scan clearance](DESIGN-SPEC-0512-scan-clearance.md)

1. Migration 178 adds bounded scan state, attempt count and a clean digest to `neo_document_revisions`. An older row has no verdict. Older rows also store retry timing, provisional scan results, confirmed losses and recovered copies. A published row allows only a missing legacy verdict or accepted clearance. A system request for replacement can write a review event without a reviewer user ID. A clean digest is allowed only for an accepted scan and must match the revision's content digest. Record the new fingerprint in the existing privacy classification. A trigger clears the scan fingerprint and retry data on purge, keeping the correction history needed by the registration form.
2. Apply the shared inspection port to #148 staging under the existing blob lock. After a clean verdict, verify storage and publish the result in the same database transaction that consumes upload authority and updates the current revision. Existing cleanup handles a crash before that transaction. Public and staff byte reads return the checked buffer after the final scope and clearance checks.
3. Run the focused PostgreSQL document and registration tests against `neo_test_512`, plus typecheck, documentation checks and diff checks. Use only synthetic content. Rollout requires migration before new code and no old readers serving during the switchover.

## Operator rollout

1. Apply migration 178 before starting the new readers. After #643 qualifies the scanner, set `NEO_DOCUMENT_SCANNER_PATH` and the existing database and upload-storage configuration. The opt-in flag stays off by default.
2. From `platform/neo-api`, verify storage for the workspace, then run one rescan batch. The storage check requires all five newest retained files and five selected by revision ID to match, with overlap counted once. Both commands use read-only storage. Scanning checks storage again and can record provisional results if at least one sample matches. It saves a retry window before inspection. A batch works on at most five revisions.

   ```sh
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts check-storage '<workspace ID>'
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts scan '<workspace ID>'
   ```

   Review the scan counts and this read-only status query. If storage was wrong, fix the configuration and run the storage check and scan again. Previously missing or changed results are eligible for another check after five minutes. An unavailable scanner stops the batch without consuming attempts. Per-file failures can use up to three attempts.

   ```sql
   SELECT CASE
       WHEN status = 'replacement_requested' AND legacy_scan_reason IS NOT NULL THEN 'copy_requested'
       WHEN legacy_loss_confirmed_at IS NOT NULL THEN 'loss_confirmed'
       WHEN scan_attempts = 3 AND legacy_recovery_attempted THEN 'exhausted'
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

3. Preview the request command and review its counts by reason. The command refuses the whole run if any sampled file is missing or changed. Scanning can continue when some sampled files mismatch and at least one matches. Each cleared file must match its own digest, scanning contacts nobody, and missing or changed results spend no scan attempt. The request command rechecks each candidate and the current application when applying. Each run considers at most five candidates. Use the returned `nextAfter` with `--after '<revision ID>'` to advance past skipped files. Only `--apply` creates requests and reminders.

   ```sh
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts request-copies '<workspace ID>'
   NEO_DOCUMENT_LEGACY_RESCAN=1 node --import tsx scripts/rescan-legacy-documents.ts request-copies '<workspace ID>' --apply
   ```

   For a genuinely lost file, confirm the loss independently of this command. On `check-storage` and `request-copies`, specify `--confirmed-lost='<document ID>'`, `--operator='<workspace reviewer user ID>'` and `--loss-reason='<short operational reason>'`. Repeat `--confirmed-lost` for up to ten IDs. The configured storage must still lack the original bytes for each named file. The preview shows the exclusions. Applying records verified confirmations with their operator and reason before the strict storage sample. If other files still mismatch, the command reports the confirmed losses and creates no copy requests. Subsequent batches exclude recorded losses from the storage check. A provisional missing result still counts as a mismatch.

   If an original file returns, run the scan against the corrected storage. The copy preview reports a returned file as available for scanning unless it already has an infected or unsupported verdict. Those verdicts stay final, and a copy can be requested whether the original bytes are present or missing. A clean scan of the exact original bytes can restore the preceding review status and withdraw the latest system request and reminder while the original is current. Staff decisions take precedence. That recovered file satisfies the request on a reopened application. The applicant can resubmit from the registration page or authorized staff can choose **Resubmit application** in Applicant documents and confirm. The application stays in changes requested until one of them resubmits. If the recovered original expires first, its correction is outstanding again, including after the expired bytes are purged.

   Only an authenticated WhatsApp-origin registration can get a renewed link after the original grants expire. Its reminder directs the applicant to send `RESUME` from the same chat and programme. The link and correction credentials expire after ten minutes and retain the original revocation rules. Browser-only applicants can correct documents while their original grants remain valid. After browser access expires, the system suppresses correction reminders and shows staff that a fresh link is unavailable. Verified browser recovery is a separate follow-up.

   If the next copy expires, the same correction remains open. The applicant can replace it or explicitly omit it if the file is optional. Staff see the document and the applicant's omission option, while confirmation requires all included files to pass.

4. A matched original that returns after three attempts gets one extra scan. To manually retry exhausted files after fixing the scanner or storage problem, stop the batch and list the exhausted revisions. Run the storage check again before restarting.

   ```sql
   SELECT id, request_id, scan_attempts, legacy_scan_retry_at, legacy_recovery_attempted
   FROM neo_document_revisions
   WHERE workspace_id = '<workspace ID>' AND scan_state IS NULL
     AND (legacy_scan_reason IS NULL OR legacy_scan_reason IN ('missing', 'changed'))
     AND scan_attempts = 3 AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
     AND valid_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     AND retain_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
   ORDER BY id;
   ```

   Reset a reviewed revision by ID.

   ```sql
   UPDATE neo_document_revisions
   SET scan_attempts = 0, legacy_scan_retry_at = NULL, legacy_recovery_attempted = FALSE
   WHERE workspace_id = '<workspace ID>' AND id = '<reviewed revision ID>'
     AND scan_state IS NULL AND (legacy_scan_reason IS NULL OR legacy_scan_reason IN ('missing', 'changed'))
     AND scan_attempts = 3 AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
     AND valid_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     AND retain_until > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
   ```

5. To stop, stop invoking the commands and unset `NEO_DOCUMENT_LEGACY_RESCAN`. Use SIGINT, SIGTERM or SIGHUP to interrupt a scan. The command aborts the scanner group and waits for cleanup. Preserve recorded results and review events. If the application binary must go back past this change, keep upload and original-file readers out of service until clearance enforcement returns. The previous release can still run its original cleanup query. Migration 178 clears scan metadata automatically when that query marks a revision purged.

Only synthetic files are used for local qualification. No production run is recorded.
