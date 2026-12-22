# Bounded public reads

[#632](https://github.com/r-scheele/Neo/issues/632) provides an internal read service and a durable outbox handler. Default workers only refuse reads or clear expired evidence. There is no endpoint or live key setting. Even with an injected resolver the adapter only accepts synthetic `.test` provider origins in local/test environments.

## Recovery

- Find an acquisition by its workspace, task and opaque Neo acquisition ID. Known provider IDs and a validated page cursor can resume from the stored outbox command. The worker sends no second POST after an unclear start.
- An unknown start without a provider job ID retains its reservation. Once a provider has been qualified, an operator must match the original request to verified provider records before settling the hold. There is no automatic replacement job or operator mutation endpoint in this change. Missing or inconsistent usage also retains a hold.
- Evidence is unavailable after 15 minutes. The expiry command clears request content, results and cursor. If a worker is down, drain due expiry commands when it returns. Workspace deletion cascades. Cached reads share the original evidence and expiry. A revoked policy blocks retrieval and clears the stored evidence when accessed.
- Keep workspace/task scope and approval for the exact public query or URL in the caller's server-side resolver. Do not send private profile fields, personal queries, files, login material or headers to source sites. Source output is untrusted. Search and map only return candidates and do not schedule additional reads.

## Activation gates

[#633](https://github.com/r-scheele/Neo/issues/633) owns watch state and a reviewed consumer, including rights revocation and any future participant-owned deletion path. [#694](https://github.com/r-scheele/Neo/issues/694) owns commercial permission, production credential binding, vendor robots and redirect controls, and measured charges. Firecrawl controls traffic from its service to target sites, so Neo's HTTPS guard cannot enforce that leg. Keep the runtime disabled until those controls and retention are qualified. Search and job status document credits used. Scrape and map responses without verified total credits fail closed. [#529](https://github.com/r-scheele/Neo/issues/529) owns sessions and writes. [#693](https://github.com/r-scheele/Neo/issues/693) owns replacement evaluation.
