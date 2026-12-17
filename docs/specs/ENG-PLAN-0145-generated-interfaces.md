# Generated programme pages verification

1. Define the component registry and validate its bindings with the existing
   compiler. Check valid configuration for each implemented component and
   refusals for unsupported props, layouts and cross-type bindings.
2. Bind the page loader to authenticated staff scope or a verified public
   grant. Test role, workspace and programme mismatches on PostgreSQL 17.
   Verify that data outside the viewer's scope is absent from the response.
3. Render the football overview, teams and payments views and the academy
   overview and enrolment views through the same registry. Verify pagination,
   escaped content, empty states and the draft preview. Capture desktop and
   mobile screenshots from the local app with synthetic data.
4. Run the compiler, application lifecycle, records, forms and web regression
   checks. Save the candidate and evidence for independent review before
   opening a PR against the programme branch.
