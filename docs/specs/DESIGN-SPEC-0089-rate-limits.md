# #89 Proxy-aware and per-actor rate limits

## Verified baseline

Programme base: `6f107a58b405844dfd3825598ada77f392d8aed7`.

- [HTTP limiter](../../platform/neo-api/src/entry/dev-server.ts#L1174) uses the socket peer for Homes and Commerce. Neo Core already hashes identifiers, normalizes IPv6 to /64 for counting and can peel a fixed hop count. Replace fixed hops with trusted ranges. Keep Neo Core's existing signed-in limits and route grouping.
- [Callback rules](../../platform/neo-api/src/entry/dev-server.ts#L1252) already exempt signed WhatsApp message POSTs. Staging verifies the other providers before limiting and Neo Core Paystack verifies first in every environment. A busy address can still block a valid callback. Keep existing signature checks and remove signed POSTs from the ingress counter.
- [Existing auth rules](../../platform/neo-api/src/entry/dev-server.ts#L1242) already cover seller/admin claim and verify, Homes challenge and verify, and return `Retry-After`. Extend coverage to creator and order claim and verify, signed-in Homes and remaining seller writes. The separate [Homes auth response](../../platform/neo-api/src/homes/homes-mobile-router.ts#L233) still needs `Retry-After`. [Commerce paid planning](../../whatsapp/neo-commerce/src/commerce-conversation.ts#L645) has no shared per-participant burst check. Speech transcription is a future #97 caller. Leave existing audio behavior in place.

## A. Client address and signed callbacks

In Coolify set `TRUSTED_PROXY_CIDRS` to the comma-separated networks or host CIDRs used exclusively by the proxies that forward requests to Neo. Those proxies must append the address they actually received or replace the header with the observed chain. Verify the route to Neo and keep the service reachable only through the intended proxy for that path. Never include client networks or a default route. Roll out in this order: set the proxy ranges, verify separate address buckets through Coolify, then rely on the strict address limits. No deployment is part of this change.

Start at the normalized socket peer. Ignore forwarding headers from an untrusted peer. For a trusted peer, peel `X-Forwarded-For` from the right and stop at the first untrusted address. Ignore everything farther left. Count mapped IPv4 as IPv4; group IPv6 by /64 only after trust resolution. Missing headers, multiple physical header fields, malformed addresses in the examined suffix or a chain containing only trusted addresses fall back to the socket peer. Empty configuration trusts loopback only. Where a deployed request has no resolved client, new anonymous claim and verification rules use a shared 600/minute ceiling; tighter verified actor and existing challenge controls still apply. Keep the existing Neo Core-only `TRUSTED_PROXY_HOPS` mode for private proxy peers when CIDRs are unset. An explicit CIDR setting takes precedence. With legacy hops and a public proxy peer, the socket address is used until the CIDRs are set. Invalid CIDRs trust no forwarding. Warn at startup when ranges are missing or invalid in deployment, and once on an unusable chain. Warnings name the setting and shared-limit risk without printing addresses.

| POST route | Existing successful path |
| --- | --- |
| `/webhooks/whatsapp` | Verified Meta messages or delivery statuses, with existing inbox and verified status handling |
| `/webhooks/whatsapp/flows` | Verified synchronous encrypted Flow response |
| `/webhooks/paystack` | Payment or transfer receipt, depending on verified event |
| `/webhooks/payout` | Payout receipt |
| `/webhooks/flutterwave` | Payment receipt |
| `/webhooks/kwik`, `/webhooks/sendbox` | Logistics receipts |
| `/webhooks/neo-core/paystack` | Programme payment receipt |
| `/api/homes/access-passes/webhook`, `/api/homes/mover-rewards/provider/paystack` | Homes checkout and mover reward callbacks when a verifier is configured |

All enabled callback paths keep their existing authority and idempotency. A verified request bypasses the rate counter and reaches its existing receipt or synchronous response. Reject invalid signatures before any business write. Up to one invalid-counter write per process can run at a time. Requests refused while that write is busy keep their signature error. Count recorded failures in a separate 20/minute per-route, per-address bucket. A bad signed envelope or unknown receiving channel returns 400. Reusing a durable event ID with different bytes returns 409. Receipt storage failure returns 503 so providers can retry. Use at most 128 unfinished callback reads and 64 MiB of buffered input per process. A resolved address or IPv6 /64 may hold up to 16 reads and 16 MiB. These bounds limit consumption and do not reserve capacity. With an unresolved client, only the process-wide bounds apply. At a slot or byte limit, evict the oldest unfinished read eligible to free the needed capacity. A body that has fully arrived is never evicted. The evicted request gets a retryable 503. Sustained arrivals can still evict a legitimate callback before its body finishes, and network or process overload can still prevent receipt. Keep the existing 6 MB WhatsApp message envelope limit. Limit payments, payouts, logistics and Flow requests to 512 KiB, based on the existing event fixtures. Homes callbacks retain 64 KiB. Release buffer space and body slots before receipt and abuse-counter writes. Only one invalid-counter write per process may hold or wait for a database connection, leaving pool capacity for receipts.

Keep GET WhatsApp setup verification under its own address limit. Identity browser returns and OAuth returns, including #283's future return, use their own state checks and throttling. Signed webhook treatment applies only to explicit callback POST routes.

Set and verify `TRUSTED_PROXY_CIDRS` before relying on intake protection in production. In single-process local pressure checks with ranges unset, 17 of 172 callbacks (9.9%) were displaced at the read limit and 49 of 172 (28.5%) at the byte limit. No callbacks were displaced with ranges set (173 of 173 accepted in each case). The reader returns 503 to an evicted request. It displaces the oldest eligible unfinished body when it needs space and skips fully arrived bodies. Only four retries succeeded while pressure continued. All remaining callbacks recovered after pressure ended, using shortened test retries. The checks did not cover several web processes, rotating IPv6 addresses or a real proxy. Protect the callback paths against larger floods at the network edge.

## B. Endpoint and actor limits

- Add 10/minute per address and operation for creator and order claim and verify. Standardize on fixed route groups so order references and URL variants cannot mint buckets.
- Check the verified Homes session once in the router before dispatch. Apply 120/minute to signed-in reads and 60/minute to writes. Sign-out remains available during a quota refusal or a counter outage. Existing Homes challenge and verify still use the 10/minute outer address limit and their own challenge controls. Apply 60/minute per verified seller for remaining seller writes. Preserve existing Neo Core rules for seller programme pages. An unverified session cannot set an actor key.
- At the WhatsApp paid work boundary, use the canonical participant resolved from a verified inbound route. Start with 10 AI turns and 5 speech jobs per minute, shared across processes. Keep deterministic turns, status handling and receipts outside the paid quota. A declined paid operation queues a truthful cooldown reply at most once per participant per minute using the existing outbox. Save each AI or speech quota decision on the inbox event in the same transaction as its counter update and any cooldown notice. Reuse the saved decision after crashes and retries. Connect the speech guard when #97 adds the provider call. The smallest protected Commerce seam is a per-turn permission and denial reply before its first paid planner, reply writer or catalogue AI call.
- Every 429 includes a positive `Retry-After` in seconds. The challenge-specific limit uses the challenge cooldown or expiry. Report a fixed rule name, keyed actor/address digest and retry time. Keep phones, complete addresses, dynamic path values and credentials out of keys and limiter logs.

## Storage and failure

Use the existing atomic PostgreSQL `rate_limit_buckets` upsert, shared across web and workers. Use the same existing `AUTH_SESSION_SECRET` on every replica and a namespace in the digest. Multi-process local runs also set a shared secret. Sweep expired rows in small indexed batches. Phase B migration 179 adds two nullable quota decision flags to existing inbox events. The sweep clears decisions 24 hours after completion. Retryable and manually replayable events keep their decisions until completion or erasure. Erasure clears the decisions and unlinks cooldown records. Cooldown aggregate and sequence keys use the opaque participant ID. No new table or dependency.

| Group | If the counter is unavailable |
| --- | --- |
| Valid signed callbacks and synchronous Flows | Continue to existing service. If receipt storage fails, preserve retry semantics and never acknowledge an unrecorded event. |
| Invalid signatures | Keep rejecting without the counter. |
| Public auth, claims, verification and existing Neo Core protections | Fail closed with 503. This avoids unbounded sends, attempts and abuse of protected operations. |
| Signed-in Homes and seller routes | Fail closed with 503 to bound protected reads and writes. |
| WhatsApp paid AI and speech | Fail closed for paid work. Existing durable worker retry handles a temporary outage. |

## Build plan

1. **A.** Ship CIDR resolution, private bucket keys, signed POST exemption, bounded verification, the invalid-signature bucket and bounded expiry cleanup. On PostgreSQL 17, check fixed-clock rollover, two processes sharing a quota, spoofed leftmost input, proxy fallback, header edge cases, and valid synthetic receipts during each provider's invalid flood. Verify the Flow response separately. Check counter outage and receipt outage separately. Hold an invalid bucket's database row locked under concurrent invalid traffic and verify that receipts still write. Hold the slow-body slots for one resolved client and verify that another receives a durable receipt. With no ranges configured, accept 20 valid callbacks even with four unfinished bodies. Verify that success, timeout, disconnect, and oversized input release the shared byte budget. Check deployed fallback and legacy-hops-only rollout.
2. **B.** Add endpoint groups and paid-work guards or report the protected hook that still needs to be connected. Check two participants behind one proxy, unverified actor IDs, cooldown delivery and concurrent retries. Remove each guard temporarily and verify that the corresponding focused regression fails. Run typecheck, docs checks, security and focused suites locally on `neo_test_0089` at port 5549. Full suite and independent review run at the PR gate. Roll back by reverting the relevant phase.
