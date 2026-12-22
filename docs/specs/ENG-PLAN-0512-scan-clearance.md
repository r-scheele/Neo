# ENG-PLAN-0512: Store document scan results

**Tracking issue** [#512](https://github.com/r-scheele/Neo/issues/512)
**Design** [Document scan clearance](DESIGN-SPEC-0512-scan-clearance.md)

1. Migration 178 adds bounded scan state, attempt count and a clean digest to `neo_document_revisions`. An older row has no verdict. A clean digest is allowed only for an accepted scan and must match the revision's content digest. Record the new fingerprint in the existing privacy classification. Clear it during the owning purge so deletion and erasure use the same path.
2. Apply the shared inspection port to #148 staging under the existing blob lock. After a clean verdict, verify storage and publish the result in the same database transaction that consumes upload authority and updates the current revision. Existing cleanup handles a crash before that transaction. Public and staff byte reads return the checked buffer after the final scope and clearance checks.
3. Run the focused PostgreSQL document and registration tests against `neo_test_512`, plus typecheck, documentation checks and diff checks. Use only synthetic content. Rollout requires migration before new code and no old readers serving during the switchover.
