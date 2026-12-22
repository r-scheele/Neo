# Issue 278: Trusted MCP client

## Decisions

- A private resolver takes a reviewed registration key plus the exact deployment, app environment and provider mode. Versioned configuration pins provider, target reference, HTTPS resource and endpoint, trusted metadata and issuer origins, OAuth client ID, client profile, approved protocol revisions, bounds and tool policy reference. The initial fixture is test-only. #554 will supply equivalent reviewed records from #500.
- Use the shared guarded HTTPS client (#758) for one POST per message. It refuses redirects, validates and pins DNS at connect time, and bounds headers, bodies and time. Each request uses its exact registered endpoint. Discovery and initialization carry no bearer credential. A bearer supplied by the owning authorization layer is sent only to that endpoint.
- For `2026-07-28`, run `server/discover`, then set per-request version and empty client capabilities in `_meta`, and mirror version, method and tool name in the transport headers. Accept only an implemented revision in the registered profile and peer overlap. An incompatible probe fails closed. For the approved no-session `2025-11-25` profile, validate `initialize` then require an empty 202 acknowledgment to `notifications/initialized`. A session header fails closed in either profile.
- Request IDs are unique. Read bounded UTF-8 JSON or request-scoped SSE to its end, accepting exactly one correlated response. A supported progress notification carries data only. Refuse server requests and unsupported result types. Tool discovery and results remain untrusted. Only the owning policy can authorize an exact call. An input-required response goes back to the caller as data without continuation.
- Persist the negotiated revision on the existing #164 workspace connection, scoped to its generation and exact registration revision. Use the existing command's `awaiting_receipt` transition before I/O. A repeated or interrupted command stays blocked and is reconciled by the existing verified receipt path. A tool response alone does not settle the business effect. Migration 182 adds one column and no tables, credential storage or second ledger.
- Emit bounded diagnostics using provider, mode, revision, method class, elapsed time and error code. No request or response material, credentials or remote error text.

## Dependency decision

Reviewed `@modelcontextprotocol/client@2.6.0` (Apache-2.0, 8,154,717 unpacked bytes, eight direct dependencies including `@modelcontextprotocol/core@2.6.0`). The GitHub Advisory Database returned no entries matching these two exact versions. Its transport supports an injected fetch but also has independent reconnect, authorization, header recovery and input-fulfillment behavior. Neo needs only two scoped wire sequences and no automatic follow-up I/O. Use a narrow adapter over #758 without adding or copying the SDK. This removes the SDK paths covered by MCP-R2, R4 and S1–S6. OAuth discovery, exchange and refresh are separate work and must apply MCP-R3/R4 using the same guard. [SDK release](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v2.6.0) · [Redirect advisory](https://github.com/advisories/GHSA-6prh-2h8m-c8cw) · [Protocol versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)

## Build plan

1. Validate and snapshot reviewed registrations. Prove key-only selection and refusal before I/O.
2. Implement request framing and both approved profiles. Verify headers, capability gating, IDs, SSE limits, cancellations, deadlines and isolated diagnostics on #280 fakes.
3. Bind negotiation and single dispatch to existing #164 records. Restart with a fresh database connection, prove the pending command cannot be sent again, and reconcile using a signed synthetic receipt.
4. Document the boundary in architecture. Leave provider activation, OAuth, production callers, tool approval (#290) and registry publishing (#554) to their owners.
