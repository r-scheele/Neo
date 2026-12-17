# Implement workspace identity verification

1. Add migration 130 with scoped request and attempt records. Enforce one active claim and bind its attempt to the same workspace and request.
2. Add dedicated workspace permissions and classify both tables. Reuse tenant scope checks and workspace audit events.
3. Add consent, durable provider claims, bounded retries, authorized review, expiry and erasure. Keep raw capture in the call that uses it.
4. Exercise the service on isolated PostgreSQL 17 with the mock NIN provider and synthetic evidence adapters. Check role and subject denial, withdrawal during a check, retry limits, review, expiry, and audit and storage privacy.
5. Verify the exact patch in an independent review before publication. Programme integration requires the hosted checks for that commit.
