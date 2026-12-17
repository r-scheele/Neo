# Engineering plan for workflow and approvals

1. Extend the definition compiler with a bounded, optional review policy. Verify that older
   definitions retain their digests.
2. Add composite database keys, review runs, task deadlines, decision evidence and a
   submission guard. Preserve the programme's lock order and payment reconciliation.
3. Expose service calls for decision previews, confirmation, delegation, scoped queue,
   card and notification reads. Use the existing confirmation store for exact-action
   binding and connect the deadline sweep to the backend worker.
4. Verify against disposable PostgreSQL 17. Exercise sequential and parallel branches,
   threshold boundaries, role changes after preview, step-up, duplicate votes, correction
   snapshots, withdrawal, delegation, and concurrent escalation. Run type checking,
   documentation, programme checks and independent review. Require all GitHub checks on the
   reviewed commit before integration.
