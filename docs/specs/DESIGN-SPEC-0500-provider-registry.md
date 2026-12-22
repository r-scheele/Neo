# DESIGN-SPEC-0500: Versioned provider registry

**Tracking issue** [#500](https://github.com/r-scheele/Neo/issues/500) · **Workflow** design-eng-implement

## Decision

Neo staff use the existing stepped-up admin session. Only current super admins can validate, save or publish; this temporary rule maps to scoped roles when #508 supplies them. Workspace membership grants no registry authority. Platform configuration uses the existing platform audit log, whose actor references are covered by participant erasure.

Migration 176 adds provider identities, environment-specific targets and immutable published revisions. It maps existing #164 provider and target keys using the owning workspace environment. Those legacy targets have no draft or publication until an operator supplies one. Connections keep their own grants, credentials, generations and callback receipts.

## Manifest and publication

- A single versioned schema accepts direct entry, import and attached AI drafts. Name and version identify a capability in the existing Platform Core contract format. Operations declare scopes, reviewed policy, explicit enablement, and optional field renames. Mapping values are literal field identifiers.
- Endpoints are approved HTTPS origins. Validation checks both DNS address families and requires all returned addresses to be public. Before dispatch, the caller must resolve again, check all results, pin the connection to a checked address while preserving HTTPS hostname verification, and reject redirects unless the next destination is independently approved and pinned. [OWASP SSRF guidance](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)
- Auth accepts a target-scoped operator secret reference. Published manifests never contain provider secrets. Exports, errors and audit omit the reference and raw input. Audit keeps a staff actor, time, reason code and changed field names.
- Saving a draft has zero provider effects. Publication checks the reviewed digest and draft generation under a target row lock, advances the generation, and inserts a revision PostgreSQL protects from modification and deletion. Export reimport preserves an identical draft. A redacted copy for a new target or changed auth must be bound before publication.

## Acceptance

1. The same parser rejects invalid auth, scopes, currency, endpoint, capability version and executable fields from each intake, and accepts a plain field rename.
2. Competing publications yield one winner. Old revisions and redacted audit remain readable.
3. Export and reimport preserve stable identity without creating a grant or activating a provider.
4. Discovery returns published candidates for an exact runtime environment, region, currency and enabled capability version. A legacy grant links only after workspace authorization and exact key matching.

## Release and rollback

Publishing provides a candidate for #501. #501 owns credential readiness, certification, activation, revocation and dispatch fences. #499 supplies provider-specific capability contracts, #554 and #536 supply importers, and #537 owns REST execution. Reverting the application removes the operator route and discovery reader. Keep the additive tables and historical revisions.
