# Implementation plan

1. Archive assigned base 5a2f3f80c6663649cbb12baf95ad2453cbdd4375 outside the checkout. Resolve dependencies from the installed #144 workspace.
2. Reuse #144's form operations and #140's version publisher. Reuse the #150 session-bound preview signature for the new edit action. Hold the definition lock while checking the preview and publishing. Use the existing version and submission tables.
3. Wire the authenticated seller browser/JSON route and the #150 publish-result entry point. Keep those wiring changes in a separate patch.
4. Run Node 24 typecheck and serial focused tests on assigned PostgreSQL 17, using synthetic data and mocked providers. Capture real seller browser states through the assigned port. Record command exits, candidate hashes, patch validation, limitations and parent review status.
