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

In a conversation that has the preference handler enabled, send “Remember my reply
length: brief” or “Remember my reply language: Pidgin”. To inspect the saved choices,
send “Show my reply preferences”. Use the same remember command to correct a choice,
or send “Forget my reply length”, “Forget my reply language” or “Forget my reply preferences”.
The preference affects reply defaults. A different request in the current turn takes precedence.
