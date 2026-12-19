# Neo Core Programme — Master Roadmap

GitHub is the authoritative lifecycle record. This file is the durable repository
mirror of the [master roadmap issue #128](https://github.com/r-scheele/Neo/issues/128).

> **Product direction (2026-12-18).** Neo is one product on one public WhatsApp number. Commerce,
> Homes and Registrations are capabilities inside that experience, not separate customer products.
> Customers describe what they need in text, pictures, documents or voice notes. Neo staff install,
> certify and manage every integration. The consolidated Neo roadmap and all new GitHub issues are
> owned by the Neo everyday tasks backlog (issues from #258). Do not create a competing backlog from
> this programme; #128 tracks the Neo Core programme scope within it.

## Accepted direction

Neo extends the existing modular monolith and Neo Platform Core with reusable
business-workspace, application-definition and shared-capability foundations. The
first commercial vertical is **Neo Registrations**, proven through four acceptance
scenarios:

1. Football competition: 32 teams, exactly 18 players per team, ₦100,000 per team,
   organiser approval before participation.
2. Training academy: 200 students, ₦150,000 in three equal ₦50,000 instalments,
   documents, preferred schedules and generated student IDs.
3. Education-consultant document collection: checklists, secure uploads, review,
   missing-document reminders, expiry and replacement.
4. Group travel management: travellers, documents, payments, itineraries,
   accommodation and approvals on the same engine.

Business owners interact through WhatsApp for conversation and coordination. Secure
web pages carry complex forms, dashboards, document uploads, payments and portals.
Dynamic interfaces are generated from validated configuration and a controlled
component registry, never from arbitrary model-generated code.

Existing identity, payment, messaging, queue, worker, upload, audit, telemetry,
reconciliation and replay infrastructure is preserved and extended. Commerce and
Homes behaviour must not regress.

## Workflow and integration

- Each implementation agent owns one issue at a time. Run dependency-ready issues in
  parallel under the capacity and ownership rules in [Execution Order](EXECUTION-ORDER.md).
- Commits, branches, pull requests and issue updates are authorised by the programme
  directive. Production deployment, real money, real messages and production database
  changes remain outside the programme boundary.
- Every change uses an isolated worktree and branch, runs proportional verification,
  receives independent review where required, and records evidence before completion.
- `main` triggers the protected production auto-deploy workflow. Programme work
  integrates on `programme/neo-core`. The final pull request to `main` must account
  for automatic production promotion before its merge is authorised. See
  [ARCHITECTURE-DECISIONS.md](ARCHITECTURE-DECISIONS.md) ADR-NC-008.
- The complete issue list and dependencies live in
  [ISSUE-INDEX.md](ISSUE-INDEX.md) and [issue-manifest.json](issue-manifest.json).

## Milestones

| Milestone | Outcome | Tracking |
|---|---|---|
| M0 | Verified baseline, persisted audit, workflow reconciliation, open-source research and complete dependency-ordered backlog | [#128](https://github.com/r-scheele/Neo/issues/128), [#172](https://github.com/r-scheele/Neo/issues/172), [#173](https://github.com/r-scheele/Neo/issues/173) |
| M1 | Business workspace identity, membership, ownership, scoped RBAC, tenant isolation, public access tokens and audit boundaries | [#129](https://github.com/r-scheele/Neo/issues/129), [#134](https://github.com/r-scheele/Neo/issues/134)–[#138](https://github.com/r-scheele/Neo/issues/138) |
| M2 | Persistent runtime and intelligence gaps from audit and open-source research | [#92](https://github.com/r-scheele/Neo/issues/92), [#95](https://github.com/r-scheele/Neo/issues/95), [#96](https://github.com/r-scheele/Neo/issues/96), [#98](https://github.com/r-scheele/Neo/issues/98), [#173](https://github.com/r-scheele/Neo/issues/173), [#174](https://github.com/r-scheele/Neo/issues/174)–[#177](https://github.com/r-scheele/Neo/issues/177) |
| M3 | Generic application definitions, immutable versions, programme instances, records, workflow, forms, interfaces, schedules, public pages, documents and programme payments | [#130](https://github.com/r-scheele/Neo/issues/130), [#139](https://github.com/r-scheele/Neo/issues/139)–[#149](https://github.com/r-scheele/Neo/issues/149) |
| M4 | Football competition end-to-end acceptance scenario | [#131](https://github.com/r-scheele/Neo/issues/131), [#153](https://github.com/r-scheele/Neo/issues/153) |
| M5 | Training academy reuse acceptance scenario | [#131](https://github.com/r-scheele/Neo/issues/131), [#154](https://github.com/r-scheele/Neo/issues/154) |
| M6 | Conversational application creation, editing, permissions and audit across generated surfaces | [#130](https://github.com/r-scheele/Neo/issues/130), [#150](https://github.com/r-scheele/Neo/issues/150)–[#152](https://github.com/r-scheele/Neo/issues/152) |
| M7 | Remaining shared capabilities, platform billing, security, evaluation and scale | [#132](https://github.com/r-scheele/Neo/issues/132), [#155](https://github.com/r-scheele/Neo/issues/155)–[#170](https://github.com/r-scheele/Neo/issues/170) |
| M8 | Isolated browser and computer execution | [#133](https://github.com/r-scheele/Neo/issues/133), [#171](https://github.com/r-scheele/Neo/issues/171) |
| M9 | Industry templates, commercial validation, internationalisation and accessibility | [#169](https://github.com/r-scheele/Neo/issues/169), [#170](https://github.com/r-scheele/Neo/issues/170), [#157](https://github.com/r-scheele/Neo/issues/157) |

## Existing work reused

The programme does not recreate the engineering foundation, unified WhatsApp entry,
canonical identity, shared intelligence, transaction safety, Abuja pilot, payments
and logistics, local services or channel work already tracked in issues #84–#125.
Those issues are linked from [ISSUE-INDEX.md](ISSUE-INDEX.md) and mapped in
[REQUIREMENTS-TRACEABILITY.md](REQUIREMENTS-TRACEABILITY.md).

## Completion rule

An implementation issue is complete only after implementation, automated
verification, independent review, correction of confirmed findings, accurate
documentation, recorded evidence and integration. The programme stops only when all
authorised executable work is complete and verified, or a genuine external blocker
or hard environment limit prevents further safe progress.
