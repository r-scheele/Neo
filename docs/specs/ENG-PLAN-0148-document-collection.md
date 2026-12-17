# Document collection implementation and verification

1. Apply migration 127 for published policies, submission requests, file
   revisions, reviewer history and reminder handoffs. Reuse the existing
   private upload storage and ownership checks.
2. Verify version pinning, checklist visibility and file metadata for football,
   academy and education consultant definitions. Exercise the academy request
   from the normal form draft entry point with synthetic files.
3. Verify request and reviewer scope, token revocation, the one-use receipt,
   failed inspection, document replacement, queue and checklist projections,
   reminder retries, and storage cleanup on PostgreSQL 17 with mock storage.
4. Run API typecheck, documentation checks and the existing form, upload,
   public-access and workspace-audit regressions. Record the candidate and
   independent review before committing. All three hosted checks apply to the
   commit published for programme integration.

The worker uses the configured private upload storage to clean eligible files
in bounded batches. It retries failed deletions after one minute. The reminder
adapter must enqueue its work in the transaction supplied by the document
service and use the reminder ID as the deduplication key. Channel delivery and
the scanner used by the public route require their respective integrations.
