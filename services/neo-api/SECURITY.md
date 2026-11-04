# Security

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability or include secrets, customer data, payment details, identity details, or private upload links in repository discussions.

Report the issue privately to the repository owner with:

- the affected route or component;
- a minimal reproduction;
- the potential impact;
- any relevant logs with secrets and personal data removed.

Rotate or revoke any credential that may have been exposed. Provider secrets belong in local `.env` files or the deployment secret store and must never be committed.

## Supported version

Security fixes are applied to the current `main` branch. Neo is not yet approved for unsupervised production operation; the outstanding production-safety work is tracked in the architecture audit.
