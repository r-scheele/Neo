# Engineering plan for dynamic forms

1. Compile typed additions, removals, optional fields and visibility rules against a
   known draft digest. Map each operation to the existing definition schema and run
   compatibility analysis. Verify stable output, stale edits and invalid references.
2. Bind previews and publication confirmation to the actor, session, expected draft
   digest and latest published version. Preserve existing published definitions.
3. Project steps, question types, styling and published payment rules from the
   programme version. Validate editable fields, calculate read-only totals, and
   resolve attachments only through the trusted submission lookup.
4. Bind recovery, updates and public submission to a specific draft. Lock the
   programme instance, require the current revision, validate the roster and detect
   duplicates in the same transaction as the existing submission transition.
5. Verify PostgreSQL draft recovery, exactly 18 complete players, token and audit
   boundaries, duplicate detection and concurrent submission. Recheck the existing
   definition and programme runtime. Independently review the combined change.
