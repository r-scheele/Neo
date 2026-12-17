# Generic workflow and approval engine

[#143](https://github.com/r-scheele/Neo/issues/143) adds durable approvals for applications
that declare a review policy in a published version. Programmes using older versions keep
their current submission transitions.

## Policy

A policy names the programme application record type and lists steps in order. Within a step, named reviewer slots
can vote in parallel. A required count of one, every slot, or a number in between supports
any, all, or quorum. A person may vote once per step. Named reviewers must use their assignment while it is pending. Optional numeric conditions are
evaluated on the submission's saved answers. A missing or invalid value blocks submission.
Every policy includes at least one unconditional step.

Reviewer slots name a workspace role and can name a specific user. Publication checks assignments against the workspace. The reviewer must have
the current role and the required permission on the application. A deadline can transfer
pending slots to an escalation role. An explicitly delegable slot may be assigned to
another active reviewer in its role. Assignment changes invalidate older decision previews.

## Execution

Submissions start a run under the programme and submission locks. Each run retains the
answers and version reviewed. Approval progresses to the next applicable step. Rejection
and requests for changes require a reason and end the run. Resubmission creates a new run
with a new snapshot. Withdrawal prevents decisions on any pending run.

The decision preview binds the actor, authenticated session, task, revision, outcome and
reason. Sensitive steps also require a one-time secret delivered by a trusted channel to
the actor's verified account. Role and application scope are checked again when the
reviewer confirms. The run outcome and submission transition share a transaction, including
the existing payment reconciliation and audit rules. The approval card, queue, history and in-app notifications read role and application scope
within the same membership lock. The queue lists
pending assignments, including reassigned tasks, and the outcome feed lists decisions
for submissions created by that actor.
