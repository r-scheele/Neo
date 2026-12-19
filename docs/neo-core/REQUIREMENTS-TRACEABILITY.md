# Neo Core Requirements Traceability

This matrix maps the directive's 45 programme areas and the product vision's sixteen
shared capabilities to verified existing work, existing GitHub issues or newly created
GitHub issues. GitHub remains authoritative for issue state. The machine-readable
mapping of issue metadata is [issue-manifest.json](issue-manifest.json).

Status vocabulary: **implemented** means current source/test evidence exists;
**tracked** means an issue owns the deliverable; **research/commercial** marks a
validation gate; **gap** means no adequate implementation exists yet.

## Programme areas

| # | Area | Current evidence / status | Owning issue(s) |
|---|---|---|---|
| 1 | Engineering foundations and baseline verification | Baseline partially verified; audit persisted | [#172](https://github.com/r-scheele/Neo/issues/172), [#128](https://github.com/r-scheele/Neo/issues/128) |
| 2 | Persistent-agent research and selective reuse | Delegated source research; no dependency adopted | [#173](https://github.com/r-scheele/Neo/issues/173) |
| 3 | Durable execution improvements | Existing inbox/outbox/worker/replay; multi-day timers gap | [#95](https://github.com/r-scheele/Neo/issues/95), [#146](https://github.com/r-scheele/Neo/issues/146) |
| 4 | Shared intelligence and memory | Commerce consolidation and consented programme profile memory are integrated. Model budgets and the procedure registry are complete. Automatic WhatsApp compaction and WhatsApp profile-memory use remain open. | [#92](https://github.com/r-scheele/Neo/issues/92), [#94](https://github.com/r-scheele/Neo/issues/94), [#96](https://github.com/r-scheele/Neo/issues/96), [#98](https://github.com/r-scheele/Neo/issues/98), [#174](https://github.com/r-scheele/Neo/issues/174)–[#177](https://github.com/r-scheele/Neo/issues/177) |
| 5 | Canonical identity | Commerce users and Homes participants exist; unification gap | [#88](https://github.com/r-scheele/Neo/issues/88) |
| 6 | Business workspaces | Gap; no canonical workspace model | [#134](https://github.com/r-scheele/Neo/issues/134) |
| 7 | Organisation membership | Gap; fixed global roles only | [#135](https://github.com/r-scheele/Neo/issues/135) |
| 8 | Tenant isolation | Partial `tenant_id` columns; hardcoded `"neo"` and no complete boundary | [#136](https://github.com/r-scheele/Neo/issues/136) |
| 9 | Scoped permissions | Application-scoped permissions, audit and owner history are verified on generated surfaces. #152 is closed. | [#102](https://github.com/r-scheele/Neo/issues/102), [#135](https://github.com/r-scheele/Neo/issues/135), [#152](https://github.com/r-scheele/Neo/issues/152) |
| 10 | Application definitions | Gap; fixed domain modules and hand-built forms/pages | [#139](https://github.com/r-scheele/Neo/issues/139) |
| 11 | Application versioning | Gap; no immutable published application versions | [#140](https://github.com/r-scheele/Neo/issues/140) |
| 12 | Programme instances | Gap; current Core is turn/conversation-centric | [#141](https://github.com/r-scheele/Neo/issues/141) |
| 13 | Generic records and relationships | Gap; per-domain hand-designed tables | [#142](https://github.com/r-scheele/Neo/issues/142) |
| 14 | Workflow execution | Partial single-action confirmations and Homes-specific review | [#143](https://github.com/r-scheele/Neo/issues/143) |
| 15 | Dynamic forms | Gap; only fixed signed WhatsApp Flow assets | [#144](https://github.com/r-scheele/Neo/issues/144) |
| 16 | Public registration links | Public registration links and capability-token access are integrated. #147 is closed. | [#137](https://github.com/r-scheele/Neo/issues/137), [#147](https://github.com/r-scheele/Neo/issues/147) |
| 17 | Customer portals | Customer status portals are integrated. #147 is closed. | [#147](https://github.com/r-scheele/Neo/issues/147) |
| 18 | Document collection | Document checklists, secure uploads, review and replacement reminders are integrated. #148 is closed. | [#148](https://github.com/r-scheele/Neo/issues/148) |
| 19 | Payment management | Programme payment links, verified evidence and instalments are integrated. #149 is closed. | [#124](https://github.com/r-scheele/Neo/issues/124), [#149](https://github.com/r-scheele/Neo/issues/149) |
| 20 | Approval workflows | Gap beyond single-action confirmations | [#143](https://github.com/r-scheele/Neo/issues/143) |
| 21 | Messaging | Application messaging and WhatsApp delivery receipt reconciliation are integrated. #158 is closed. | [#158](https://github.com/r-scheele/Neo/issues/158) |
| 22 | Scheduling | Generic booking and availability, verified payment and booking notices are integrated. #159 is closed. | [#146](https://github.com/r-scheele/Neo/issues/146), [#159](https://github.com/r-scheele/Neo/issues/159) |
| 23 | Reporting | Programme reporting, scheduled reports and export are integrated. #160 is closed. | [#160](https://github.com/r-scheele/Neo/issues/160) |
| 24 | Automation | Durable queue exists; user-defined rules gap | [#146](https://github.com/r-scheele/Neo/issues/146) |
| 25 | Identity verification | Reusable verification and HTTP privacy coverage are integrated. #163 is closed. Live verification needs a certified evidence reader. | [#163](https://github.com/r-scheele/Neo/issues/163) |
| 26 | Document generation | Programme document generation is integrated. #161 is closed. | [#161](https://github.com/r-scheele/Neo/issues/161) |
| 27 | Communication campaigns | Communication campaigns and consented broadcasts are integrated. #162 is closed. | [#162](https://github.com/r-scheele/Neo/issues/162) |
| 28 | External integrations | Business-system connections and credential-boundary coverage are integrated. #164 is closed. | [#164](https://github.com/r-scheele/Neo/issues/164) |
| 29 | Data intelligence | Programme insights use the configured planner with a local fallback. #165 is closed. | [#165](https://github.com/r-scheele/Neo/issues/165) |
| 30 | Generative user interfaces | Gap; server-rendered hand-built pages | [#145](https://github.com/r-scheele/Neo/issues/145) |
| 31 | Natural-language application creation | Natural-language application creation with deterministic preview and publish is integrated. #150 is closed. | [#150](https://github.com/r-scheele/Neo/issues/150) |
| 32 | Conversational application editing | Conversational application editing with version preservation and safe migration is integrated. #151 is closed. | [#151](https://github.com/r-scheele/Neo/issues/151) |
| 33 | Browser and computer execution | Gap; authorised bounded runtime required | [#171](https://github.com/r-scheele/Neo/issues/171) |
| 34 | Human intervention and recovery | Partial support/HITL foundations; generic takeover/recovery gap | [#112](https://github.com/r-scheele/Neo/issues/112), [#171](https://github.com/r-scheele/Neo/issues/171) |
| 35 | Cost management | Application creation and programme insights selection use model budgets. Workspace plans enforce the AI allowance. #166 and #175 are closed. | [#98](https://github.com/r-scheele/Neo/issues/98), [#166](https://github.com/r-scheele/Neo/issues/166), [#175](https://github.com/r-scheele/Neo/issues/175) |
| 36 | Platform billing | [Sandbox plans, usage limits and evidence](WORKSPACE-BILLING.md) are integrated. #166 is closed. Live billing activation remains external. | [#166](https://github.com/r-scheele/Neo/issues/166) |
| 37 | Observability | Existing lifecycle telemetry/replay; Neo Core application lifecycle baseline gap | [#167](https://github.com/r-scheele/Neo/issues/167) |
| 38 | Security and privacy | Existing provider/route/privacy controls; new surfaces need threat model and isolation | [#101](https://github.com/r-scheele/Neo/issues/101), [#104](https://github.com/r-scheele/Neo/issues/104), [#105](https://github.com/r-scheele/Neo/issues/105), [#88](https://github.com/r-scheele/Neo/issues/88), [#89](https://github.com/r-scheele/Neo/issues/89), [#137](https://github.com/r-scheele/Neo/issues/137), [#167](https://github.com/r-scheele/Neo/issues/167) |
| 39 | Reliability and performance | Existing durable queues/retries/safety; restart/capacity performance proof needed | [#95](https://github.com/r-scheele/Neo/issues/95), [#167](https://github.com/r-scheele/Neo/issues/167) |
| 40 | Evaluation and regression testing | Neo Core scenario evaluation runs in PostgreSQL CI and uploads fixture-bound evidence. #168 is closed. | [#99](https://github.com/r-scheele/Neo/issues/99), [#168](https://github.com/r-scheele/Neo/issues/168) |
| 41 | Neo Registrations | All four acceptance scenarios are integrated. #154–#156 are closed. #153 awaits a completeness check. | [#131](https://github.com/r-scheele/Neo/issues/131), [#153](https://github.com/r-scheele/Neo/issues/153), [#154](https://github.com/r-scheele/Neo/issues/154), [#155](https://github.com/r-scheele/Neo/issues/155), [#156](https://github.com/r-scheele/Neo/issues/156) |
| 42 | Industry-specific commercial templates | Future; validate demand before claiming | [#169](https://github.com/r-scheele/Neo/issues/169) |
| 43 | Commercial validation | Hypothesis only; must not fabricate evidence | [#157](https://github.com/r-scheele/Neo/issues/157) |
| 44 | Internationalisation and accessibility | Existing Nigerian language research; Neo Core UI/doc gaps | [#120](https://github.com/r-scheele/Neo/issues/120), [#123](https://github.com/r-scheele/Neo/issues/123), [#170](https://github.com/r-scheele/Neo/issues/170) |
| 45 | Release and operational readiness | Existing promotion/certification gates; new surfaces require gates | [#91](https://github.com/r-scheele/Neo/issues/91), [#116](https://github.com/r-scheele/Neo/issues/116), [#167](https://github.com/r-scheele/Neo/issues/167) |

## Shared capability catalogue

| Capability | Priority | Current status | Owning issue(s) |
|---|---|---|---|
| Dynamic forms | P0 | Gap; fixed WhatsApp Flows only | [#144](https://github.com/r-scheele/Neo/issues/144) |
| Records and databases | P0 | Gap; per-domain SQL tables | [#142](https://github.com/r-scheele/Neo/issues/142) |
| Document collection | P0 | Document checklists, secure uploads, review and replacement reminders are integrated. #148 is closed. | [#148](https://github.com/r-scheele/Neo/issues/148) |
| Approval workflows | P0 | Partial action confirmations; gap in multi-stage engine | [#143](https://github.com/r-scheele/Neo/issues/143) |
| Messaging | P0 | Application messaging and delivery receipt reconciliation are integrated. #158 is closed. | [#158](https://github.com/r-scheele/Neo/issues/158) |
| Permissions | P0 | Application-scoped permissions, audit and owner history are integrated. #152 is closed. | [#135](https://github.com/r-scheele/Neo/issues/135), [#152](https://github.com/r-scheele/Neo/issues/152) |
| Dynamic interfaces | P0 | Gap; hand-built web pages | [#145](https://github.com/r-scheele/Neo/issues/145) |
| Payment management | P0 | Programme payment links and instalments are integrated. #149 is closed. | [#149](https://github.com/r-scheele/Neo/issues/149), [#124](https://github.com/r-scheele/Neo/issues/124) |
| Reporting | P0 | Programme reporting, scheduled reports and export are integrated. #160 is closed. | [#160](https://github.com/r-scheele/Neo/issues/160) |
| Scheduling | P1 | Generic booking, verified payment and booking notices are integrated. #159 is closed. | [#159](https://github.com/r-scheele/Neo/issues/159) |
| Automation | P1 | Durable queues; user-defined rules gap | [#146](https://github.com/r-scheele/Neo/issues/146) |
| Identity and verification | P1 | Reusable verification and HTTP privacy checks are integrated. #163 is closed. | [#163](https://github.com/r-scheele/Neo/issues/163) |
| Document generation | P1 | Programme document generation is integrated. #161 is closed. | [#161](https://github.com/r-scheele/Neo/issues/161) |
| Communication campaigns | P1 | Communication campaigns and consented broadcasts are integrated. #162 is closed. | [#162](https://github.com/r-scheele/Neo/issues/162) |
| External integrations | P1 | Business-system connections and credential-boundary checks are integrated. #164 is closed. | [#164](https://github.com/r-scheele/Neo/issues/164) |
| Data intelligence | P2 | The programme insights planner and local fallback are integrated. #165 is closed. | [#165](https://github.com/r-scheele/Neo/issues/165) |

## Acceptance scenario traceability

| Scenario | Requirements | Issue |
|---|---|---|
| Football competition | 32 teams, 18 players per team, ₦100,000, organiser approval, capacity, payment binding, reminders, closure, export | [#153](https://github.com/r-scheele/Neo/issues/153) |
| Training academy | 200 students, ₦150,000 in three ₦50,000 instalments, documents, schedules, student IDs, isolation, max ₦30,000,000 | [#154](https://github.com/r-scheele/Neo/issues/154) |
| Education-consultant documents | Checklists, uploads, review, reminders, replacements, completion checklist | [#155](https://github.com/r-scheele/Neo/issues/155) |
| Group travel | Travellers, documents, payments, approvals, itineraries, accommodation | [#156](https://github.com/r-scheele/Neo/issues/156) |

For the [#152 permissions matrix](../../platform/neo-api/test/neo-core-permission-acceptance.test.ts),
the [football competition test](../../platform/neo-api/test/neo-core-football-competition.test.ts)
also covers the [organiser approval-decision HTTP routes](../../platform/neo-api/src/entry/neo-programme-reviews.ts)
from [#224](https://github.com/r-scheele/Neo/pull/224). It posts to
`/workspace/reviews/{workspaceId}/{instanceId}/{taskId}/preview` and `/confirm`,
and verifies that an organiser can confirm a decision and an outside user cannot open the task.

## Maintenance rule

When an issue is completed or materially re-scoped, update the manifest, issue index,
this matrix and the master roadmap in the same change. A requirement must not disappear
because context was compacted or an issue was split.
