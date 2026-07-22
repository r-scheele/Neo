# Neo documentation rewrite audit

**Audit date:** 22 July 2026

**Scope:** repository documentation, public documentation source, current Platform/Commerce architecture, principal commerce services, migrations, tests, and operational boundaries.

**Evidence rule:** current source and tests outrank prose; protected deployed evidence is required for live operational claims.

## Executive finding

Neo had extensive documentation but no single learning path.

The same file often tried to be:

- current architecture;
- dated audit evidence;
- implementation ledger;
- roadmap;
- deployment status;
- onboarding guide.

This produced accurate fragments and contradictory conclusions. A new engineer could read hundreds of lines before learning the central model: the language layer proposes; deterministic Commerce owns truth and effects.

The rewrite creates one concept-first engineering handbook, keeps product contracts and runbooks separate, and labels audit/history material as dated evidence.

## Consistency audit

### 1. Current and historical architecture were mixed

The 14 July conversational-commerce audit retained its original SQLite and pre-inbox runtime map beside later remediation notes. Its capability table still included “missing” concurrency and an “incorrect” privacy implementation even though current source contains PostgreSQL worker claims, advisory locks, state versions, durable queues, and a fail-closed privacy completion assessment.

**Resolution:** the audit remains a dated remediation record. Current architecture now lives in `docs/handbook/`.

### 2. Platform Core was described as a plan after completion

`NEO_PLATFORM_EXTRACTION_PLAN.md` and `NEO_ASSISTANT_ARCHITECTURE_PLAN.md` contain valuable design reasoning, but their names and delivery queues made completed work look like active target architecture.

**Resolution:** the handbook explains current Core and conversation behavior. Completed plans are labelled as decision records and no longer belong in the first-week reading path.

### 3. Capability state was duplicated

Buyer Flow, payout adapter, test count, telemetry, and provider state appeared in handoff prose, plans, traceability, the public portal, activation docs, and audits.

Examples found by the 21 July systemic audit:

- buyer Flow described as both unactivated and published/enabled;
- payout described as lacking a live adapter even though a Paystack adapter exists but remains disabled/uncertified;
- Platform telemetry described as owned while production-wide emission is unwired;
- several different test counts presented as current.

**Resolution:** the handbook uses evidence vocabulary and conservative repository-level status. Mutable live state is explicitly delegated to protected runtime evidence. The long-term fix remains a generated capability/profile registry.

### 4. Product truth and implementation detail were interleaved

The specification, architecture, user journey, Flow plan, and retention plan repeated the same behavior with different depth and age.

**Resolution:** responsibilities are now explicit:

- handbook: how the system works;
- user journey and specification: what people should experience;
- runbooks: how to operate it;
- audits/history: why it changed and what remains open;
- public portal: public-safe projection, not private operational proof.

### 5. The documentation started too low

Existing material often introduced migration numbers, contract versions, and phase history before explaining the problem those mechanisms solve.

**Resolution:** every handbook chapter starts from a problem and uses a realistic buyer or seller example before implementation references.

### 6. Source maps overstated completeness

The generated dependency graph was useful for broad navigation but stale for current Flow, Platform, retention, and provider paths. The graph query for this rewrite centered on old test fixtures and migration imports.

**Resolution:** the graph is treated as a navigation aid only. Material conclusions were checked against current source, tests, migrations, and the latest systemic audit.

## Missing documentation report

The following conceptual coverage was missing or too fragmented before the rewrite:

| Missing or weak topic | New location |
| --- | --- |
| One first-week reading path | `docs/handbook/README.md` |
| Plain-English explanation of why Neo is not a chatbot | `01-what-neo-is.md` |
| Platform Core versus Commerce boundary | `02-system-architecture.md` |
| One complete message-to-outcome sequence | `03-message-lifecycle.md` |
| Goals, context, constraints, policy, tools, grounding, replay in one model | `04-conversation-engine.md` |
| Domain state machines connected to conversation behavior | `05-commerce-workflows.md` |
| Retry versus reconciliation and layered idempotency | `06-reliability-safety-operations.md` |
| Feature-extension checklist that preserves every boundary | `07-extending-neo.md` |
| Evidence vocabulary separating code from live operation | `08-capability-status-and-roadmap.md` |
| Explicit deprecated-architecture replacements | `docs/history/deprecated-architecture.md` |

## Deprecated architecture report

The rewrite marks the following as historical rather than silently deleting them:

1. Synchronous SQLite application runtime.
2. Planning before durable webhook receipt.
3. Provider calls inside the same local transaction that persisted results.
4. Address completion as implicit order/payment authorization.
5. Flat conversation snapshot as the only memory model.
6. Post-handler inference of tool execution.
7. Ungrounded model-authored final commerce facts.
8. Direct or status-only payout thinking without balanced ledger and provider evidence.
9. Web-first fallback merely because an application URL exists.
10. Documentation snapshots as live capability truth.

The reason, replacement, and surviving compatibility boundary for each item are in `docs/history/deprecated-architecture.md`.

## Information architecture after the rewrite

```mermaid
flowchart TD
    Root["README: two-minute orientation"] --> Handbook["Handbook: current architecture"]
    Handbook --> Product["Product contracts: intended experience"]
    Handbook --> Runbooks["Runbooks: operational procedure"]
    Handbook --> Status["Capability evidence and roadmap"]
    History["Audits and history: dated decisions"] --> Handbook
    Source["Source and tests: executable truth"] --> Handbook
    Live["Protected runtime evidence: deployed truth"] --> Status
```

## Recommendations for future documentation

### Do now

1. Treat handbook changes as part of architecture changes, not cleanup after implementation.
2. Keep every live-state claim dated and evidence-scoped.
3. Run `npm run docs:check`; it now includes the canonical repository Markdown link and diagram-fence scan.
4. Update source, test, product contract, handbook, public portal, and handoff together when their boundary changes.
5. Preserve audits as dated records; never use an old finding table as current capability status.

### Next system improvement

Build the SPR-04 capability/profile registry. It should combine code state, supported profiles, flags, certification, evidence freshness, audience, and safe claim wording. Generate status tables and fail closed when evidence is absent or stale.

## Onboarding outcome

A new engineer now starts with seven conceptual chapters and one status chapter. They can understand why Neo uses its architecture before reading contract versions or migration history.

The intended first-week path is in `docs/handbook/README.md`.
