# DESIGN-SPEC-0500: Versioned provider registry

**Tracking issue** [#500](https://github.com/r-scheele/Neo/issues/500) · **Workflow** design-eng-implement

## Decision

Neo staff use the existing admin session. Only current super admins can operate the registry. Publishing also requires step-up within the existing 15-minute window. #508 will supply scoped roles. Workspace membership grants no registry authority.

Migration 176 adds platform provider identities, environment-specific targets and immutable published revisions. It backfills provider identities only. The unique target key is provider, environment and target key. PostgreSQL freezes these identity fields and restricts deletion of referenced rows.

A #164 connection keeps its own workspace account key, grants, credentials, generations and receipts. Its nullable registry target link is set from trusted server configuration on an owner-authorized connect or reauthorization. Legacy grants stay unlinked until reauthorized. Two workspaces can link their grants to the same target, and deleting a workspace deletes its grants and account keys. The link reader only returns active connections and cannot confer authority. #501 must require reauthorization when the destination origin, auth profile or required scopes change. #164 continues to enforce current consent and generation.

## Manifest and publication

- The same bounded schema validates direct entry, import and attached AI drafts. Literal field renames are declarative data. Each capability binding stores #499's qualified `{ id, version }` and resolves it through that contract directory only. A missing contract or directory blocks validation and publication. #94 owns customer-turn tool discovery. Platform `CapabilityId` remains deployment truth.
- Each revision declares `native`, `declarative` or `mcp`. A native target names a reviewed registered adapter. #537 supplies generic declarative REST execution and #554 supplies MCP registration. #500 makes published configuration discoverable to trusted runtimes.
- Endpoints are HTTPS origins. The draft review shows added, changed and removed origins. Publishing the reviewed digest approves those origins. A changed origin needs fresh #501 certification before dispatch. Callers must resolve both address families again, check every result, pin the connection to a checked address with HTTPS hostname verification, and reject redirects unless separately approved and pinned. [OWASP SSRF guidance](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)
- Auth accepts only a target-scoped operator secret reference. Exports, errors and audit omit that reference and raw input. The immutable revision keeps a fixed reason code, changed field names and prior revision ID. The existing platform audit retains the actor and is covered by staff erasure.
- Saving a draft has zero provider effects. Publication requires the reviewed redacted digest and full draft generation under a target lock. It advances the generation and inserts a revision protected from modification and deletion. Reimporting an identical export preserves the draft. A redacted import that changes the draft must be rebound before publication.

## Acceptance

1. Every intake rejects executable fields and invalid auth, scope, currency, endpoint and capability versions, and accepts a literal rename.
2. Two declarative providers for the same capability version publish and appear in discovery through configuration alone.
3. Competing publications yield one winner. Older revisions, their reason codes and their changed fields remain readable after staff erasure.
4. Active grants can link to one shared target through their own account keys. Unlinked, revoked or foreign connections confer no authority. Callback replay on a pre-migration grant continues to work.
5. Discovery returns enabled operations on the latest revision matching the runtime environment, region, currency and exact capability. Older revisions load by exact ID for pinned work.

## Release and rollback

Until #501, withdraw a candidate from discovery by publishing a revision with its operations disabled. #501 activation and dispatch fences override discovery and pins. Certification and pins bind the immutable revision ID. The stored digest includes credential references and the visible review digest excludes them. Adapter versions come from the reviewed native registration or the generic executor, the credential version is the reference suffix, and callback URLs come from the reviewed deployment binding. A new manifest schema is added alongside existing readable revisions. Application rollback removes the route and discovery reader while retaining additive tables and revisions.
