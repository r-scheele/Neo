# DESIGN-SPEC-0758: Guard outbound HTTPS and restore checkout images

**Tracking issue:** #758
**Workflow path:** `spec-implement`
**Surfaces:** API shared infrastructure and Commerce checkout Flow. No public contract, schema, migration or configuration change.

## Problem and scope

Checkout's pinned lookup returns one address even when Node 24 asks for a list. The failed request shows the placeholder. Its address checker also misses special ranges. Put both checks in one HTTPS client. Checkout is the first caller. #278, #500, #536 and #632 own their later callers.

## Design

- **Destination.** A factory snapshots a caller's approved DNS hostnames and limits and returns a fetch-compatible function. Require HTTPS on the default port. Reject URL credentials, IP literals and hosts outside the exact allowlist. Resolve all OS addresses once per request. Reject empty, malformed or mixed public/special answers. Pin one checked address, preferring IPv4 in a dual-stack answer, and return it in the shape Node asks for. Keep the original hostname for Host, SNI and certificate verification. Use a fresh direct agent per request without Node's `proxyEnv` option. Node's environment-proxy setting changes the global agent, which this client never uses.
- **Address source.** Use Node's `BlockList` and reject all special-purpose entries, including those marked globally reachable. Also block IPv4 multicast and Azure's platform address, and restrict IPv6 to global unicast space before applying its special ranges. This excludes mapped, translated and other embedded IPv4 formats, including 6to4 and Teredo. Sources checked 2026-12-22: [IANA IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry), [IANA IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry), [IPv6 allocations](https://www.iana.org/assignments/ipv6-address-space), [Azure platform address](https://learn.microsoft.com/en-us/azure/virtual-network/what-is-ip-address-168-63-129-16).
- **Fetch and headers.** Take normal Fetch inputs and return a streaming `Response`. Accept caller headers for the validated target only. Reject caller control of Host, proxy, framing and hop-by-hop headers. Send `Accept-Encoding: identity` and reject encoded bodies before reading or decoding them. Response and decoded byte caps therefore coincide. Cap response headers separately. Reject every redirect, including same-origin, regardless of the caller's redirect mode. #278 should pass the guarded function to transport and OAuth, with credentialed requests scoped to their intended origin.
- **Time and cancellation.** Idle time bounds waiting for DNS, request preparation, connection, headers and gaps between response chunks. A separate total deadline covers the whole request and response body. A trusted stream policy may omit the total deadline for long-lived event streams. Idle, byte caps and cancellation still apply. Consume or cancel the body to release its resources.
- **Send state.** Errors expose a fixed code and send state without URL, headers, body, credentials or raw error causes. Wait for verified TLS (`secureConnect`) before calling `request.end`. Policy, DNS, connection and certificate failures before then are `not_sent`. From the call to `request.end`, use `may_have_been_sent` for transport faults, cancellation, timeouts, redirects and response limit failures. Callers in #499 and #522 can use this to reconcile uncertain effects. The client never retries.
- **Adoption and testing.** Implement with Node built-ins using [PR #757](https://github.com/r-scheele/Neo/pull/757) as design research. Add no dependency and copy no upstream code. Tests substitute the resolver and test CA inside the test process, with no production option for either. Local TLS verifies the original hostname while the test harness maps the pinned destination to loopback.

## Build plan

1. Add the shared client. Check special ranges, mixed answers, changing DNS, dual-stack selection, Node 24 TLS pinning, failure before and after verified TLS, redirects, size and header caps, compressed-body refusal, time limits, cancellation, cleanup and safe send-state errors. Add a source check for duplicate address guards.
2. Move the checkout image read onto the client. Verify the full Flow image path fails with the old lookup and succeeds with the new one. Preserve fallback, cache, 300 KB PNG/JPEG checks and data URIs. Try removing the address, redirect and size checks to prove the tests catch those changes.

Integration requires independent review and CI. Roll back by reverting the implementation commit.
