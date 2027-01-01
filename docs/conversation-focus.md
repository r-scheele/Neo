# Conversation focus

Store only a pointer in the session's existing commerceState. Older sessions can omit focus.
Bind it after displaying one verified record. For example, after checking the search owner, mapped tenant,
source route and expiry, use the earlier of the search expiry and the conversation deadline.

```ts
const scope = { actorUserId, chatSessionId, tenantId: homesBrowseTenantId, routeId };
state.focus = recordFocus(scope, { kind: "home", id: row.id, version: row.version }, expiresAt);
```

Rebuild scope from the verified sender and route on each turn. Pass resolveFocus only live,
owned references relevant to the question. An exact kind, ID and version match can identify
the current record. Multiple plausible candidates need clarification. Missing or stale pointers
cannot select a substitute. A switch takes precedence. Delete state.focus on a switch before
binding a new selection. Leave unrelated goals intact.

Only use previous mode for an explicit return to earlier work. Supply openConversationGoals
from the verified session after checking the route, tenant and underlying records. Goal rows
do not carry tenant or route. The resolver checks actor and session and requires one suspended
goal. Never treat a match as consent or authorization. Recheck permissions, ownership and
version in the action handler. This helper neither writes to storage nor sends messages.

A WhatsApp rental results turn remembers the owned search ID and version for up to 24 hours or until the search expires, whichever comes first. A status question such as “Anything new yet?” rereads the search before showing current results. A new conversational topic clears this reference without cancelling the rental search. Existing conversations without a reference still use recent rental context. A reference cannot authorize an alert, change the budget or grant consent.

Run the conversation-focus and apartment-context-replay tests against isolated PostgreSQL. The latter checks the stored reference, a status question after 65 minutes and the switch to a reminder.

A customer can return to a rental, change the apartment budget and then cancel a shopping request. Each change needs its own confirmation. Neither affects a reminder. Run test/signed-multi-goal.test.ts to check the saved records and replies after restarting the worker.
