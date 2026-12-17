# Neo Core Execution Order

Start from verified dependencies on the programme integration branch or from a pinned,
approved dependency commit in a managed stack. Merge prerequisite changes first.
Before integrating a dependent issue, update it against the current programme branch
and reverify the combined behavior. Independent issues can run in parallel when their
file ownership and resources are disjoint and their shared contracts are defined.
One coordinator oversees up to ten active sub-agents, subject to actual available
capacity. Each implementation agent owns one issue at a time.
The coordinator assigns unique migration numbers and records each worker's branch,
verified base, checkout, test database and evidence before editing starts. The order
below is the dependency-ordered starting point. Record any source-backed sequencing
change in the programme handoff.

## Phase 0 — Programme foundation

1. [#172](https://github.com/r-scheele/Neo/issues/172) — persist verified audit,
   baseline evidence, target architecture, traceability and durable programme records.
2. [#173](https://github.com/r-scheele/Neo/issues/173) — open-source research and
   selective-reuse decisions.
3. Existing [#90](https://github.com/r-scheele/Neo/issues/90) / PR
   [#126](https://github.com/r-scheele/Neo/pull/126) — reconcile the engineering
   workflow; keep it on the integration path until merged.

## Phase 1 — Missing infrastructure foundations

Strict dependency chain, each issue independently reviewable:

1. [#134](https://github.com/r-scheele/Neo/issues/134) — canonical business workspace
   and organisation identity.
2. [#135](https://github.com/r-scheele/Neo/issues/135) — organisation membership,
   invitations and scoped RBAC.
3. [#136](https://github.com/r-scheele/Neo/issues/136) — tenant isolation contract and
   cross-tenant regression suite.
4. [#137](https://github.com/r-scheele/Neo/issues/137) — secure public access tokens
   and ownership boundaries.
5. [#138](https://github.com/r-scheele/Neo/issues/138) — workspace audit, retention
   and privacy boundaries.

Existing hardening issues that intersect these foundations remain tracked:
[#88](https://github.com/r-scheele/Neo/issues/88), [#89](https://github.com/r-scheele/Neo/issues/89),
[#102](https://github.com/r-scheele/Neo/issues/102), [#104](https://github.com/r-scheele/Neo/issues/104),
[#105](https://github.com/r-scheele/Neo/issues/105), [#124](https://github.com/r-scheele/Neo/issues/124).

## M2 — Persistent runtime and intelligence gaps

After or alongside the workspace foundation, address verified Platform Core gaps from
the audit and research without replacing working Neo primitives:
[#174](https://github.com/r-scheele/Neo/issues/174) bounded context consolidation,
[#175](https://github.com/r-scheele/Neo/issues/175) per-goal/turn cost budgets,
[#176](https://github.com/r-scheele/Neo/issues/176) reusable procedure registry and
[#177](https://github.com/r-scheele/Neo/issues/177) consented long-term profile memory.
They coordinate with existing [#95](https://github.com/r-scheele/Neo/issues/95),
[#98](https://github.com/r-scheele/Neo/issues/98), [#102](https://github.com/r-scheele/Neo/issues/102)
and [#105](https://github.com/r-scheele/Neo/issues/105). Do not block the first
commercial registration slice on unrelated advanced agent functionality.

## Phase 2 — Application and process engine

1. [#139](https://github.com/r-scheele/Neo/issues/139) — definition schema and
   deterministic compiler.
2. [#140](https://github.com/r-scheele/Neo/issues/140) — definition lifecycle,
   immutable publishing and compatibility.
3. [#141](https://github.com/r-scheele/Neo/issues/141) — programme instances,
   participants, submissions and capacity.
4. [#142](https://github.com/r-scheele/Neo/issues/142) — generic records and
   relationships.
5. [#143](https://github.com/r-scheele/Neo/issues/143) — workflow and approvals.
6. [#144](https://github.com/r-scheele/Neo/issues/144) — dynamic forms and
   conversational editing.
7. [#145](https://github.com/r-scheele/Neo/issues/145) — component registry and
   generated interfaces.
8. [#146](https://github.com/r-scheele/Neo/issues/146) — scheduled actions and
   automation.
9. [#147](https://github.com/r-scheele/Neo/issues/147) — public registration and
   status portals.
10. [#148](https://github.com/r-scheele/Neo/issues/148) — document collection.
11. [#149](https://github.com/r-scheele/Neo/issues/149) — programme payment
    management.

Issues that can proceed in parallel only when their ownership is disjoint and their
contracts are fixed first: for example definition schema/compiler precedes records,
forms, interfaces and workflow; workspace/membership precedes application permissions.

## Phase 3 — First commercial product

1. [#153](https://github.com/r-scheele/Neo/issues/153) — football competition
   end-to-end acceptance scenario.
2. [#154](https://github.com/r-scheele/Neo/issues/154) — training academy reuse.
3. Compute and record whether academy needed programme-specific engineering; correct
   any abstraction failure before expanding.
4. [#155](https://github.com/r-scheele/Neo/issues/155) — education-consultant document
   collection.
5. [#156](https://github.com/r-scheele/Neo/issues/156) — group travel management.

## Phase 4 — Conversational creation and remaining capabilities

1. [#150](https://github.com/r-scheele/Neo/issues/150) — natural-language application
   creation.
2. [#151](https://github.com/r-scheele/Neo/issues/151) — conversational editing.
3. [#152](https://github.com/r-scheele/Neo/issues/152) — application-scoped
   permissions and change history.
4. Shared capabilities in dependency order: [#158](https://github.com/r-scheele/Neo/issues/158),
   [#159](https://github.com/r-scheele/Neo/issues/159), [#160](https://github.com/r-scheele/Neo/issues/160),
   [#161](https://github.com/r-scheele/Neo/issues/161), [#162](https://github.com/r-scheele/Neo/issues/162),
   [#163](https://github.com/r-scheele/Neo/issues/163), [#164](https://github.com/r-scheele/Neo/issues/164),
   [#165](https://github.com/r-scheele/Neo/issues/165), [#166](https://github.com/r-scheele/Neo/issues/166),
   [#167](https://github.com/r-scheele/Neo/issues/167), [#168](https://github.com/r-scheele/Neo/issues/168).
5. [#171](https://github.com/r-scheele/Neo/issues/171) — isolated browser/computer
   execution after security and permission foundations.
6. [#169](https://github.com/r-scheele/Neo/issues/169), [#170](https://github.com/r-scheele/Neo/issues/170),
   [#157](https://github.com/r-scheele/Neo/issues/157) — templates, localisation and
   commercial validation.

## Existing M0–M7 backlog

Issues #84–#125 remain in their existing milestones and continue to be the source for
unified entry, canonical identity, shared intelligence, trust/permissions, Abuja
merchant pilot, certified payments/logistics, local services, cross-domain execution
and channel/localisation work. They are not duplicated by the Neo Core programme;
cross-references live in [REQUIREMENTS-TRACEABILITY.md](REQUIREMENTS-TRACEABILITY.md).
