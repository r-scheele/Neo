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

## Storage map

| Information | Source |
| --- | --- |
| Session and messages | `platform/neo-api/db/migrations/006_whatsapp_channel.sql:1` and `:17` |
| Commerce checkpoints and result references | `platform/neo-api/src/shared/conversation-goals.ts:76` and `platform/neo-api/db/migrations/050_conversation_shadow_state.sql:53` |
| Durable tasks and reminders | `platform/neo-api/src/neo-core/tasks.ts:224` and `platform/neo-api/src/neo-core/reminders.ts:297` |
| Saved home searches and shopping requests | `platform/neo-api/src/homes/homes-searches.ts:167` and `platform/neo-api/src/neo-core/demand-requests.ts:245` |
| Private sale drafts | `platform/neo-api/src/commerce/chat-item-draft.ts:42` |
| Notification settings and workspace profile memory | `platform/neo-api/db/migrations/186_neo_notifications.sql:10` and `platform/neo-api/src/neo-core/profile-memory.ts:55` |

When the neutral router connects the continuity handler, it can keep up to eight recent reference frames for three days in the
existing session metadata. A frame holds record pointers, an optional message ID, and
its original result order. It retains the displayed revision where a changed record
would invalidate the reference. A sale draft only keeps its reference and is re-read
in the owning handler. The planner can get a short summary of up to four current records
per kind. Neo rereads the target through its owning domain before using it. The record
version or confirmation the owning domain requires still applies.

A typed quote must match the original record. A verified control names its own
record and revision, even if WhatsApp includes a message reference with the tap. An expired,
missing or incompatible reference does not fall through to another task. If an item
disappears from a list, “the second one” still means the second position in the
original list. Returning to a search can use its saved record independently of
conversation focus. The activity overview labels a saved home search without consent
separately from active monitoring, and a reminder scheduled for the future separately
from delivery confirmed by the provider.

For a date range, use the latest revision shown in that range. Replacing it after
the date range makes that historical reference stale.

Run `node --test --test-concurrency=1 --import tsx test/conversation-continuity.test.ts test/activity-turn.test.ts`
from `platform/neo-api` with the isolated PostgreSQL test URL. These checks cover the
continuity and activity handlers. For signed WhatsApp routing, run the journey replays
against the branch that connects the continuity hooks.

Continuity resolves existing participants only. The same canonical identity checks
apply, and looking up a new sender cannot create a user or link a Homes account.

A targeted read of a saved WhatsApp rental uses its ID and current version even when the
same person has another search. Asking for an update checks the current catalogue
for that search. If its version has changed before the read, Neo asks which search
to use. Reading a rental does not activate alerts or change its criteria.

### Before connecting it to live replies

The [one staging reminder](RUNBOOK.md#the-one-staging-reminder-517) sends at most four messages. A reply reached through
focus needs no extra marking for it. In the change that connects the module:

- Keep creating the `reminder-chat` question for a new reminder. The one send is proved from that question, the signed
  message that asked for it and the signed tap on its button.
- Read reminders through `listReminders`, which leaves out the test's reminder once the test is over. Do not settle on a
  reminder kept in focus without finding it there again.
- Words alone can then open a reminder's question, as "pause that one" does. They cannot reach the test's reminder: a message
  during the test cancels it before the reply is worked out, and afterwards `listReminders` leaves it out. Keep
  `test/neo-reminder-four-messages.test.ts` ("words that only point at the test's reminder") passing with the module
  connected. It gives the planner's answer for each phrase.
