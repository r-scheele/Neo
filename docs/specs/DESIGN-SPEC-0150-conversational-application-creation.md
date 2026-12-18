# Conversational application creation

[Neo #150](https://github.com/r-scheele/Neo/issues/150) lets a workspace member with
programme management permission describe a registration process in plain language.
Neo asks for missing material terms or uses the existing compiler to prepare a preview.
The preview contains the proposed form fields and repeat limits, capacity, currency,
fees and instalments, approval steps, pages and other configuration. An edit or answer
goes back through preview before publication.

The planner proposes JSON. Neo validates the proposal, checks the workspace's eligible
approval roles and binds capacity, participant counts, fees, instalments, approver,
closing time and optional terms to the corresponding clauses of the request. If a
material term does not match, the seller sees a clarification question. A preview
writes no draft or confirmation row.

The signed-in seller opens `/seller/programmes/{workspaceId}/create`, describes
the process and reviews the proposal in the browser. The same workspace-wide
programme management permission applies to the owner and a delegated manager.
The seller can revise the description and preview again, or choose Publish on
the exact review.

The publish action requires a five-minute server signature over the compiled definition
digest, workspace, actor and authenticated session. The user confirms the exact preview.
The existing lifecycle creates the draft, publishes immutable version 1 and records both
audit events in one transaction. The workspace application key prevents repeated or
concurrent confirmation from creating a second application.

Publishing creates a definition version. Opening a registration programme and enabling
external delivery or collection follow their existing workflows.

The first version verifies a single registration capacity, one fee per
registration, one repeated participant group, equal instalments with explicit
due days, one unconditional approver role, and explicitly requested closing
terms. It asks for clarification when a material term falls outside those
patterns. The compact Abuja football request treats the listed fee as per team
and organiser approval as the workspace owner's approval unless an existing
organiser role is explicitly matched.
