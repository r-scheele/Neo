# Workspace identity verification

[Issue #163](https://github.com/r-scheele/Neo/issues/163) adds verification requests for document, government ID, phone and business checks. Each request has a canonical workspace and subject, an optional programme definition, a purpose and a fixed consent policy version.

Workspace owners can request verification and grant dedicated permissions to staff. Staff access applies the stored workspace or application scope. The existing trusted session must supply the actor. Subjects consent to their own request. A user-supplied status, screenshot or assertion cannot verify a request.

The core records one active attempt under a row lock and calls the configured evidence adapter with capture held in memory. An explicit retry result permits another capture after one minute, up to three provider attempts. Exceptions and expired claims require staff review. A response received after withdrawal, expiry or replacement cannot verify the request. A reviewer can reject a request directly. Approval requires an independently configured evidence reader using the authorized transaction.

The government ID adapter reuses the established NIN provider contract. It compares the provider's registered phone with a verified phone supplied by the trusted subject resolver. Bank account resolution alone supplies insufficient evidence of identity. Other evidence adapters are injected by the application that owns the verified source. This change introduces no live provider configuration.

Capture values and raw provider data stay out of SQL records, prompts, queue payloads, errors and audit metadata. A request expires after 30 days, including on read before the sweep runs. Authorized erasure removes the subject-linked request and attempt rows. The audit chain retains its existing minimal event with the request ID, check kind and actor.
