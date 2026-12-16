# Neo Core security and reliability baseline

The baseline covers the application and records services on programme commit
`a9b83fd6a764a04deee6245f562df123a4ce003a`. The checks used synthetic data,
PostgreSQL 17 and mock providers. It is the starting point for
[#167](https://github.com/r-scheele/Neo/issues/167).

| Boundary | Verified in this baseline | Evidence required as the programme expands |
| --- | --- | --- |
| Definitions and AI-proposed changes | The compiler rejects unknown keys, unsupported expressions, missing references, cycles and limits outside the schema. | Verify the conversational entry point submits proposed edits through the existing draft and confirmation flow. |
| Public links and applicant data | Public tokens are hashed, expire and can be revoked. The resolver checks the scope and capability supplied by the caller, enforces remaining uses and spends a use only when the caller requests consumption. Cross-workspace lookups and actions fail closed. | Verify that each route supplies scope, capability and rate checks and consumes bounded submission links when the action succeeds. Verify browser form submission and client rendering at the route boundary. |
| Uploads and exports | Existing tenant-isolation tests cover storage and export ownership boundaries. | Verify private upload and download ownership, allowed content and sizes, and deletion on the document capability. Verify rendered CSV and download permissions with synthetic records. |
| Audit and privacy | Workspace audit redacts sensitive values, protects the digest chain and rolls back with the write. All 17 Neo Core tables in the pinned schema have a category, retention rule and deletion policy. The environment checker kept synthetic credentials and the database URL out of output. | Verify policy execution across data deletion, private uploads and exported files, including the audit and record history paths. |
| Queue recovery | PostgreSQL tests cover inbox replay, expired leases, restart with stable provider keys, and ambiguous outcomes. The restore drill recovered the schema, application, record history and both audit chains into a fresh database. | Verify the scheduled-action worker through restart, cancellation and delivery handoff. |
| Observability | Shared lifecycle tests preserve trace correlation. The HTTP tests cover provider health and the correlation of duplicate WhatsApp receipts. The workspace audit records application and record changes. | Measure queue age and retries, trace a submission through verified payment and scheduled delivery, and record costs through the owning billing capability. Set operational thresholds using deployment evidence. |

The PostgreSQL baseline ran 22 cases across public access, tenant isolation, workspace audit,
the durable queue and HTTP observability. Six compiler and platform telemetry tests also
passed. The recorded command `npm audit --omit=dev --audit-level=high --json`
reported zero advisories for production dependencies in the API workspace
(`platform/neo-api`) at the check time.

For local operation and recovery steps, see the [operator runbook](OPERATOR-RUNBOOK.md).

Dependency advisory check recorded at 2026-12-16T15:06:45Z.
