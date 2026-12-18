# Bounded conversation context

The Commerce domain context contract exposes consolidation and replay. The
server calls `consolidateConversationContext` with the authenticated
participant, resolved workspace, owned chat session and an existing message
in that session. The workspace authorizer checks `workspace.read` and the
service checks exact tenant, domain, session and participant ownership before
reading sources or the journal. The first call for an anchor freezes the
current open state and the message history through that anchor. A retry uses
the recorded version and budgets. A different budget for the same anchor is
a conflict.

The v1 extractive summary puts active goals, constraints, pending
confirmations, unresolved blockers and active evidence references first.
Private text and payloads stay in their owning records. The summary carries
opaque source references, known workflow labels and allowlisted numeric
quantity and price constraints. A redacted reference is a cue to re-read the
current source through its existing permission checks before acting. The
summary conveys no permission, completion, or consent to reuse private data.

Recent history contributes message references and direction, newest first.
The default limits are 16,384 UTF-8 bytes and 8,192 conservative tokens, where
one UTF-8 byte is budgeted as one token. Both limits include the serialized
summary wrapper and provenance. Each frozen input candidate has a retained
or dropped decision with a reason. At most 256 history references are read
into the snapshot, plus a lookahead to record whether the older window was
omitted. The journal records size, retention and redaction counters and zero
provider calls/cost. Required context that cannot fit fails closed with a
typed error. No partial journal is written and the original sources remain
available.

Replay checks the tenant, owner, session and anchor, then runs the versioned
codec on the frozen, redacted snapshot. It checks the binding and digest and
compares the recomputed result with the saved result. The codec needs no
current goals or constraints, provider, or writes. Journal rows are immutable
while retained and cascade on workspace, participant, session or anchor
deletion. Conversation privacy fulfilment already deletes the session.

## Platform Core inventory

- Commerce and Homes both use the Platform Core turn dispatcher in
  `shared/provider-runtime.ts`, with separate domain adapters, storage and
  routing. Commerce stores message events, conversation goals and replay
  envelopes. Its shadow layer tracks goal constraints and active references,
  and the shared control plane stores confirmations and interruption context.
- The durable inbox/outbox, persisted goals and scheduled-action primitives
  exist. The general timer/task engine in #95 and the multi-intent contract
  in #96 remain open. The compaction contract takes a scoped, ordered list of
  open evidence. It needs no scheduling or intent decomposition, and can keep
  multiple open goals independently.
- The [open-source research](OPEN-SOURCE-RESEARCH.md) informed bounded
  selection and journaling. The service uses existing PostgreSQL and shared
  replay primitives.

The v1 source adapter is for Commerce sessions already owned by a canonical
workspace. Legacy Commerce and Homes WhatsApp sessions use literal tenant
identities. Automatically running compaction on those routes requires a
verified workspace binding and a Homes source adapter. This slice leaves
existing routing and planner inputs unchanged. Consented profile memory is
tracked in #177.
