# DESIGN-SPEC-0137: Secure public access tokens, registration links and ownership boundaries

**One-line summary:** Adds workspace-bound, capability-scoped, high-entropy public access tokens stored only as SHA-256 hashes with expiry, revocation, optional use limits and generic fail-closed verification for future registration pages, status portals and document links.
**Tracking issue:** #137
**Workflow path:** `design-eng-implement` (consolidated spec/plan in issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state
Future registration links, applicant portals and customer status pages need unauthenticated or limited-capability access without exposing record IDs, enumerable URLs or cross-workspace data. No public token authority exists yet. #134/#135 provide workspace identity/membership; #136 provides tenant context/guards.

## 2. Scope and non-goals
### In scope
- Additive migration `119_neo_public_access_tokens.sql` scoped to workspace with hashed token, scope type/ref, capability list, status, expiry, optional max uses/used counter, revocation and audit.
- `src/neo-core/public-access.ts`: issue/list/revoke/resolve/redeem service using #136 tenant context; raw token returned only once; generic invalid/expired/revoked/tampered/scope-mismatch/use-limit errors; optional rate-limit hook using existing `rate_limit_buckets`.
- Audit actions for issuance/revocation with token/hash excluded; token tests cover replay, scope widening, enumeration, expiry/revocation, cross-workspace, use limit and rate limit.

### Not in this spec
- Deferred: public registration/status web pages and forms (#144/#147), document upload portal (#148), programme/submission records (#139–#149), extended audit/retention (#138).
- Separate surfaces: existing WhatsApp Flow tokens/auth sessions and private uploads unchanged.
- Gates: none local; no production/provider actions.

### Preserved behaviors
- Existing auth/session/Flow token behaviour and #134–#136 tests unchanged.

## 3. Design
### 3.1 Overview
An authorized workspace actor (permission `workspace.manage_members` until capability-specific permissions exist) issues a token for a scope (`programme`, `submission`, `document_request`, `status_page`) and a bounded capability subset (`record.read`, `form.submit`, `document.upload`, `document.download_own`, `payment.initiate`, `status.read_own`). The raw 256-bit token is returned once; only SHA-256 hash is stored. Resolution hashes the token, locks/checks status/expiry/use limit, returns workspace/scope/capabilities or fails closed with one generic error; optionally consumes a use and enforces a rate-limit bucket. Revocation is idempotent and audited.

```mermaid
flowchart LR
    Owner["Workspace actor"] --> Issue["Issue / revoke token"]
    Issue --> Tokens[("hashed token rows")]
    Public["Public link holder"] --> Resolve["Resolve / redeem token"]
    Resolve --> Tokens
    Resolve --> Context["Workspace/scope/capabilities"]
```

### 3.2 Data model (migration 119)
`neo_public_access_tokens`: `id`, `workspace_id` FK, `token_hash` unique 64-hex, `scope_type`, `scope_ref`, `capabilities_json`, `label?`, `status` (`active|revoked|expired`), `expires_at`, `max_uses?`, `used_count`, `created_by_user_id`, `revoked_by_user_id?`, `revoked_at?`, timestamps; checks for status/revocation consistency, use bound, index on `(workspace_id,status,created_at,id)`, `(workspace_id,scope_type,scope_ref,status)`. Audit entity `neo_public_access_token`, actions issued/revoked, snapshots exclude raw token/hash.

### 3.3 Security/privacy
Server-resolved actor/workspace via #136 context; token hash only; generic error prevents enumeration; scope/capability/workspace checks; expiry/revocation/use limit; public capabilities bounded; no secrets in tokens/audit/logs; rate-limit hook uses existing buckets; no raw record data in token.

### 3.4 Environments
No flags/providers; local/test PostgreSQL 17.

## 4. Acceptance scenarios
1. Owner issues token for workspace scope/capabilities; raw token works once returned; DB stores only hash, audit has no raw token/hash (`test/neo-core-public-access.test.ts`).
2. Expired, revoked, tampered/unknown, wrong-scope, wrong-workspace and use-exhausted tokens fail closed with generic error; revoke is idempotent/audited (`test/neo-core-public-access.test.ts`).
3. Optional rate limit blocks repeated attempts deterministically without revealing token validity (`test/neo-core-public-access.test.ts`).
4. Existing #134–#136/Commerce/Homes/full suite remain green (`npm test`).

## 5. Unknowns proved
| Assumption | How checked | Result |
|---|---|---|
| Existing rate_limit_buckets can back token verification | Read `src/shared/rate-limit.ts` | Holds; consumeRateLimit returns allowed/retryAfter |
| Migration 119 follows 118 | `ls db/migrations` | Holds |
| Audit table accepts token entity | `src/shared/audit.ts` | Holds |

## 6. References
- `docs/neo-core/TARGET-ARCHITECTURE.md`, ADR-NC-002/012/013.
- `docs/specs/DESIGN-SPEC-0134-business-workspace.md`, `0135-membership-rbac.md`, `0136-tenant-isolation.md`.

## 7. Alternatives
| Option | Rejected because |
|---|---|
| Raw token or record ID in URL | Enumerable/leakage; server must hash high-entropy tokens. |
| Reuse WhatsApp session auth for public pages | Public applicants may not have accounts/sessions yet. |
| Store raw capabilities/token in client | Server must enforce scope/capabilities. |

## 8. Trade-offs
- Existing permission catalog has no public-link-specific permission; #137 uses `workspace.manage_members` as authorized workspace-admin proxy until application-specific permissions arrive.
- Token records are generic placeholders for future programme/submission scopes; no application schema yet.
- No caching; verification always reads authoritative DB state.

## 9. Rollout/rollback
Additive migration/module/tests/docs; no flag/route/provider. Revert app commit; table remains inert.

## 10. Future work
- Workspace audit/retention — `[deferred → #138]`; registration pages/portals — `[deferred → #147]`; document collection — `[deferred → #148]`.

## 11. Open questions
None.
