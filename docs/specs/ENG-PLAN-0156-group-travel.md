# Group travel engineering plan

Source is d9b4f1ec67ac26f3aa4cc15eae71bf71f48eff2a, which includes the approved document and programme payment implementations.

1. Add a standalone application definition using existing record, form, page, workflow, payment, and schedule contracts. Create the configured reviewer role in the workspace before publishing. Publish with the same lifecycle calls used by the football and academy examples. Seal the supplied document policy for the published version.
2. Use the optional capacity record binding to start the staff form against an existing booking. Check missing, wrong-type, cross-programme, cross-workspace, archived and duplicate bookings, and verify a reference edit leaves the link intact. Use the PostgreSQL acceptance test to exercise workspace isolation, generic links, private PDF upload and review, missing-document reminder eligibility, signed mock Paystack instalments and retry, durable due-date reminder, and confirmed approval.
3. Verify the generated staff overview against saved data. Capture the actual overview in a browser using a synthetic local session.
4. Run scoped existing football, academy and document tests in serial. Provide the exact patch and evidence for the parent review and integration.

No migration or engine-specific travel branch is required. The fixture deliberately exercises a single traveller per booking and manual coordinator approval. Document and payment services retain their existing ownership and security rules.
