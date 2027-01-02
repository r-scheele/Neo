# Reply preferences

Reply preferences have a separate consent purpose, `assistant_replies`. Workspace
profile memory stays scoped to programme reporting. A person explicitly asks Neo to
remember a supported choice. The store holds a language or reply length, the inbound
event that supplied it, and an expiry. It holds no free-text facts, precise locations
or message copies. Writes require the owned, active inbox event containing the
direct command. The worker checks for duplicates and late messages before invoking
the handler. The preference is scoped to the canonical person and tenant. It
can be shown, replaced by a new explicit choice or deleted immediately.

This slice supports the Commerce WhatsApp route. Homes routes and Homes accounts
using only Homes cannot save or load these choices. Homes-only deletion does not
erase this store. Adding Homes reply preferences requires extending that deletion
path and verifying that a later Homes sign-in cannot recover erased choices.

The retention period is 90 days from the last explicit save. This matches how long
Neo keeps an explicitly confirmed workspace preference and gives repeat users a
stable default. Ordinary messages and reads do not extend retention. The existing
privacy-fulfilment and expiry jobs remove these rows. Rolling back the conversation
handler stops importing them into new replies. For an application rollback, disable
the preference handler and retain the migration 219 compatibility build with
working expiry and erasure. An earlier image cannot erase these rows and cannot run
alone while the store contains saved preferences.

## In a conversation

The Commerce WhatsApp conversation handles these commands wherever private turns are on: locally, in tests and on
staging. Production does not enable private turns, so nothing changes there. `whatsapp/neo-commerce/src/preference-turn.ts`
runs the command inside the turn's transaction, after the duplicate check. No model sees the command, then
or later: it and the reply to it are left out when a model reads the chat.

| Send | Result |
| --- | --- |
| “Remember my reply length: brief” or “standard” | Saved for 90 days. Replaces the earlier length. |
| “Remember my reply language: Pidgin” or “English” | Saved for 90 days. Replaces the earlier language. |
| “Show my reply preferences” | Lists the saved choices. |
| “Forget my reply length”, “Forget my reply language” or “Forget my reply preferences” | Deletes them. |

A message can start with a command and go on to another request: “Remember my reply length: brief and remind me tomorrow
at 9am to call the plumber”. Neo saves the choice, and the reminder still asks for its own confirmation. If Neo cannot do
the other part this way, it says so and asks for it on its own. STOP must always be its own message, and Neo says so here.

A command later in a message is not read as one, because it may belong to what comes before it. “Remind me at 9am to call
the plumber and remember my reply length: brief” saves no preference, and the reminder review shows the full text. Start
with the command, or send it on its own. Forwarded messages save nothing.

Saved choices are given to the two writers of free replies: ordinary chat and the assistant that uses tools. They change
wording only. A different request in the current message comes first. Fixed replies, such as order cards, reminders and
confirmations, keep their wording.

Test: `platform/neo-api/test/reply-preferences-live.test.ts` sends signed messages on a Commerce and a Homes number. It
checks what the writers are told. It does not measure how well a live model follows it.
