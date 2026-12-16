# Implement public programme registration and status

1. Reuse the existing token store, programme lifecycle and form revision service. Add atomic guest start and a scoped receipt for safe retries. Preserve public actor attribution and test a concurrent start against a capped programme link.
2. Add the first-party exchange, resume and status routes. Use scoped cookies, CSRF, request limits and the controlled rendering contract. Cover one-use submit replay, revoked and expired credentials, and cross-programme denial.
3. Connect own-document and own-payment projections through their verified services. Exercise invalid upload and payment evidence, review status, and action denial for a guest.
4. Connect the existing WhatsApp entry and return path. Verify it with synthetic delivery and an actual browser journey on desktop and mobile.
5. Independently review the exact candidate, resolve findings and record hosted PostgreSQL, Verify and WhatsApp Lab checks before integration.
