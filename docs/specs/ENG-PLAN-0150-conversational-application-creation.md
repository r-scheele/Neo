# Conversational application creation verification

1. Run the shared domain planner with a versioned application-specific request and
   strict local output decoding. Use the existing compiler and runtime approval and
   scheduling checks. Keep preview and confirmation as separate calls.
2. Exercise the Abuja football directive, academy instalments and group travel with
   mock planner output. Compare canonical previews and check capacity, participant
   limits, amounts and approvals. Verify swapped totals, omitted participant limits,
   a substituted fee or approver, invented automation, refunds and closing dates
   all produce clarification. Exercise ambiguous, unsupported and invalid plans.
3. Verify no draft, version, audit or confirmation writes during preview. Deny missing,
   tampered, expired, foreign-session and replayed confirmations. Verify double submit
   creates one immutable version and that failed publication rolls back the draft.
4. Check patch applicability, backend types and the affected PostgreSQL 17 tests.
   Apply shared HTTP and provider wiring separately and review the combined candidate
   after #149 integrates.

Open `/seller/programmes/{workspaceId}/create` as a signed-in seller, including
a delegated member holding only workspace-wide programme management permission.
Verify signed-out access is denied, revise a request that needs clarification,
review the stated terms, and publish using the form. Verify no records are
written until Publish, that exactly one immutable version is written, and
that no registration programme opens. The separate wiring preserves the
authenticated JSON endpoints at `/create/preview` and `/create/publish`.
