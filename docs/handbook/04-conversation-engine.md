# 4. The conversation engine

Neo’s conversation engine turns natural language into bounded, testable work. It is composed of several contracts because “understanding the sentence” is not enough to complete commerce safely.

## The complete loop

```mermaid
flowchart LR
    Message["Message"] --> Planner["Conversation understanding"]
    Planner --> Context["Context resolution"]
    Context --> Policy["Deterministic policy"]
    Policy --> Plan["Typed tool plan"]
    Plan --> Tools["Authorized tool execution"]
    Tools --> Workflow["Goal and workflow progress"]
    Workflow --> Compose["Grounded response composition"]
    Compose --> Surface["Text, list, buttons, Flow, or web"]
    Tools --> Replay["Replay and evaluation evidence"]
```

## Conversation understanding

### Problem

People do not speak in API parameters. They omit details, correct themselves, refer to earlier results, and combine requests.

### Neo’s solution

The planner returns a strict structured decision rather than executable code or a free-form answer. It proposes intent, entities, state changes, tools, missing information, and response direction.

### Why this is better than direct model tool calls

A structured proposal can be normalized, versioned, rejected, replayed, and compared. Direct calls would couple model behavior to commerce authority and make a model regression capable of causing a real effect.

### Boundary

The planner may be wrong. Backend policy and tools remain authoritative.

## Reading amounts in a message

`scanLocalValues` in `src/shared/local-values.ts` finds the prices, budgets and dates in Commerce and Homes messages. The rules for what counts as money are in [design spec 0527](../specs/DESIGN-SPEC-0527-local-values.md).

There is no limit on the length of a message, and one process answers everybody. So the work must grow in step with the length of the text, whatever the text says. When you change this file:

- Do not run a pattern over the rest of the text, or over everything before an amount, once for each amount. Ask `TextMatches`. It runs each pattern over the text once and answers for any part of it.
- Do not cut the text at a fixed distance. A refusal or a period far from the amount can change what it means.
- Avoid patterns that retry a long run of spaces or digits from each of its characters.

`neo-local-values.test.ts` holds recorded readings for words far from their amount, and compares the work for a message with the work for one sixteen times as long.

## Goal management

### Problem

Useful commerce work often spans many turns and interruptions.

### Neo’s solution

Neo stores durable conversation goals and workflow checkpoints. A goal records the work being pursued, required and completed tools, blockers, status, and resume point.

`conversation_goals` owns execution progress. Shadow goals and checkpoint memory help resolve references and resume work but do not authorize an action.

### Example

1. A buyer is reviewing checkout.
2. The buyer asks, “Is the seller verified?”
3. Neo answers the safe read.
4. The checkout goal remains suspended.
5. “Continue” restores the current checkpoint after revalidation.

### Responsibilities

- track open, suspended, completed, and cancelled work;
- preserve parent/child relationships for interruptions such as tracking or support;
- close only the named task when the user cancels;
- revalidate current authority before resuming;
- keep durable order, payment, shipment, and finance records outside conversational memory.

### Failure cases

- expired checkpoint;
- subject deleted or changed;
- actor no longer owns the record;
- a mandatory whole-conversation support hold still pauses automation;
- remembered result no longer matches current catalogue state.

These cases refresh, restart, or require human resume. They do not silently continue.

## Context resolution

### Problem

Words such as “the second one,” “that order,” or “remove the budget” depend on previous outcomes.

### Neo’s solution

Neo stores bounded, session-scoped references to grounded results. Context resolution can map an ordinal, demonstrative, saved cart, order, seller product, or workflow name back to a current subject.

Every important reference is revalidated:

- products against publication and stock;
- carts against ownership and version;
- orders against buyer ownership and legal state;
- seller records against merchant ownership;
- workflow checkpoints against expiry and current state.

### Why bounded references matter

Re-reading the entire transcript would be ambiguous and expensive. Treating model memory as authority would be unsafe. Bounded references connect language to exact backend subjects.

## Constraint lifecycle

Constraints are not a single bag of permanent preferences. Each accepted constraint has a lifecycle.

| Operation | Meaning |
| --- | --- |
| Set | Add or replace an explicit value |
| Keep | Preserve a relevant value during refinement |
| Clear | Remove a value the user rejected |
| Supersede | Replace an older goal or incompatible value |
| Relax | Broaden a search after a no-result outcome |

Example:

> User: “Black shoes under ₦50,000.”
>
> Neo: No result.
>
> User: “Any price is fine.”

The product and colour remain. Both price bounds are cleared. The original no-result outcome explains why relaxation is useful, but the user’s new instruction is the authority.

## Deterministic policy enforcement

Policy evaluates a proposed semantic change against the current goal, state, and supported contract.

Policy owns rules such as:

- whether a goal switch clears stale constraints;
- whether a follow-up is a refinement or replacement;
- whether a read is safe to execute;
- whether a proposed action is outside the supported boundary;
- whether a response must ask a question or can use a grounded result;
- whether identity, ownership, or confirmation is missing.

Policy is deterministic so the same input and state produce the same decision. This makes regression tests meaningful.

The word patterns behind these rules read messages of any length on the one process that answers everybody, so a pattern must read a long run of spaces, letters or repeated words once, not again from each of its characters: use `inOrder` from `src/shared/words-in-order.ts` for words that follow each other, and add new readers to `neo-long-messages.test.ts`, which compares the work for one long message with the work for sixteen short ones.

## Safe tool orchestration

The registry in `src/commerce-conversation-tools.ts` is the contract between conversation and Commerce.

### Reads

Reads disclose facts and must satisfy their authorization rule. Examples:

- `search_products`: public catalogue facts;
- `get_order_status`: verified buyer and owned order;
- `list_seller_orders`: verified seller and owned merchant;
- `get_seller_payout_summary`: verified seller and ledger-backed totals.

### Actions

Actions change state or stage an effect. Examples:

- `update_buyer_cart`;
- `create_order`;
- `request_refund`;
- `publish_seller_product`;
- `queue_seller_customer_follow_up`;
- `request_human_support`.

Each action declares dependencies, authorization, confirmation, and idempotency.

### Backend-owned requirements

The model is not trusted to list every necessary tool. Neo can add required reads or confirmation steps.

For example, `create_order` depends on product details, inventory, and delivery options. The action cannot bypass those facts because the planner forgot one.

## Confirmation gates

### Problem

Natural-language agreement is easy to misunderstand, replay, or apply to the wrong version of a task.

### Neo’s solution

A pending action stores:

- action type;
- canonical payload;
- SHA-256 payload digest;
- actor, session, and subject bindings;
- displayed summary;
- expiry;
- one-time status;
- result reference.

The confirmation control carries the action identity and digest. Execution rechecks current state.

### Example

“Publish this product” first displays the exact product, price, and stock. Only `Confirm publish` for that checkpoint can publish. Saving a form, adding a photo, sending free text, replaying an old button, or changing the draft invalidates that authority.

### Declining

On Homes WhatsApp, saying no cancels the pending confirmation for the same person and chat. The older confirm button, or its typed label, then changes nothing and says so.

A decline button names what it declines and covers the search action review, interest review, contact-sharing consent, photo or video permission and listing publication. The visit time review has no decline button. It is honoured even while staff own the conversation or matching is off, and a late “Not now” after a confirmation says it was already confirmed.

A typed refusal such as “no”, “no thanks”, “not now” or “cancel” answers only the prompt that is on screen: a search action, interest, contact-sharing, photo or video permission, listing publication or visit time review, or the match alerts question. “Don't share” answers only a contact review, and “No alerts” or “don't notify me” only the alerts question. Any later turn or notification moves on from the prompt, and the message then takes its usual route. That includes a turn received earlier than the prompt (the queue runs turns in the order they were sent): it cannot answer the prompt, but it still moves on from it. Permission, publication and visit reviews have no stored offer, so showing one is noted in the participant’s journey journal. Refusing a visit time leaves the visit itself unchanged.

Saying no to match alerts is kept on that search. From then on a bare “yes” does not turn alerts on; the customer has to say “notify me” or tap an accept button on a newly asked question; the repeated question says so. While staff own the conversation the decline is only acknowledged, with no search results.

A button sent before this behaviour was added carries no confirmation id, so declining it cancels nothing and the confirmation lapses with its own window. `whatsapp/neo-homes/test/homes-decline-confirmation.test.ts` checks these cases.

## Conversation state machines

Neo has two related kinds of state machine:

1. Conversation workflow state: goals, checkpoints, blockers, and resume.
2. Domain state: carts, orders, payments, shipments, cases, payouts, and privacy requests.

Conversation state helps the user navigate. Domain state is authoritative for the business outcome.

Never treat a conversation checkpoint as evidence that payment, delivery, or payout happened.

## Grounding and response composition

### Problem

A correct tool result can still be described badly or paired with the wrong UI surface.

### Neo’s solution

The grounded response composer receives typed facts, blockers, policy decisions, transitions, and goal state. It returns:

- response purpose;
- grounded facts;
- recovery policy;
- next step;
- copy;
- WhatsApp surface.

### Example

For a no-stock result, Neo names the exact executed query and attaches the category list. It does not claim that unrelated items are matches.

For an unauthorized order read, the response contains a blocker and no order facts.

### Surface selection

Surface follows purpose:

- `buttons` for a small action set;
- `option_list` for bounded choices;
- `product_list` for initial current matches;
- `flow` for a structured mobile task;
- `cta_url` for persistent or protected work;
- `text` for focused questions, notices, and arbitrary input.

### Which Commerce taps still count

Some Commerce rows and buttons have ids that name no record, such as a list position or `mark_ready`. When one is sent in answer to a message, its id is replaced by a control id that is bound to that chat, the records on screen and an expiry ([`commerce-bound-choices.ts`](../../whatsapp/neo-commerce/src/commerce-bound-choices.ts)). This covers product, seller order and customer lists, order card actions, return and reorder options, product draft buttons, and Continue / Cancel this task.

| Choice | Stays usable for | Tied to |
| --- | --- | --- |
| Buttons on a seller's order card (accept, preparing, ready, dispatch, complete) | 24 hours, including after a quiet spell | That one order |
| Every other bound choice | 30 minutes | The records on screen |

A tap changes nothing and gets an out-of-date reply when it comes from another chat, when the records have changed, when it has expired, or when a newer set of bound choices has been sent. Two exceptions:

- **A greeting.** Its Continue / Cancel buttons do not replace the list or card sent before them. Both stay usable, each under its own record check and expiry.
- **An expired order card** whose order is still the selected one. Neo sends the order as it stands now, with working buttons, and does not run the old action.

**A second tap** on the same button, with no other turn from that chat in between and within 30 minutes, never acts again.

1. If the first reply is still queued for delivery (`pending`, `processing` or `retry`), Neo leaves it to arrive.
2. Otherwise Neo sends it again, but only while it is still the latest message to that chat and the card of any order it was about would still read the same (status, payment, shipment, delivery quote and next action).
3. If not, Neo shows that order as it is now, or says the option is out of date.

Only message ids are kept for this. A reply is rebuilt from its outbox command, which erasure empties, or in local direct delivery from what the mock provider echoed. A direct delivery through another provider keeps no content to resend, so it falls to step 3.

**A confirmation that was already carried out** can be tapped again at any time. Nothing runs, no draft or basket changes, and a pending payment stays pending.

| Button | What a later tap is told |
| --- | --- |
| Confirm request (delete my data) | The status of the request it submitted, with the same reference |
| Confirm publish or its Cancel | The product is already published, with its price and stock now. If the first answer is still queued, that one is left to arrive |
| Pay Now, its Cancel or Edit Checkout, and Confirm join | The confirmation has already been used or is no longer available |

Only the chat's last confirmed publication is remembered. An older publication card, one whose product is no longer published, or one without a draft gets the out-of-date reply; if another draft is waiting for review, that draft is shown again. In the same way, a checkout that is still open is shown again after a tap on an earlier one. An expired, cancelled or foreign Confirm request is still refused, and nothing is submitted.

A current tap, or the exact button label typed while that message is still the latest, goes to the same parsers, reviews and confirmations as before. Typed numbers are read as before. While support holds a chat, a tap runs nothing and the history records the label that was tapped.

Ids that already name an order or carry a confirmation token are unchanged, as are Flows, static menus and messages Neo sends on its own. The stored offers, last tap and last publication are left out of the planner's context and of a support case's resume point.

To check: `test/commerce-bound-choices.test.ts` and `test/whatsapp-second-tap.test.ts` in `platform/neo-api`.

## Workflow management

Workflows derive progress from requested tools and actual outcomes.

A goal is complete only when its required tools actually executed or the contract explicitly allows completion without them. Blocked tools suspend progress and record the blocker.

This prevents a persuasive response from being mistaken for completed work.

## Replay infrastructure

### Production replay

Every normal decision has a redacted, integrity-hashed envelope. Operators can export and validate historical traces with SELECT-only access.

Candidate replay uses frozen executions. It does not:

- query the live database;
- write state;
- call a provider;
- send WhatsApp;
- create an authentication challenge;
- infer new action authority.

Action replay additionally checks bound result evidence. Seller actions require durable receipts loaded independently from the candidate output.

### Why replay matters

If a model, prompt, tool schema, policy, or response composer changes, replay can show the first layer where behavior diverges without reproducing a real side effect.

### Compare recorded replies offline

A direct reply can have a recorded message without grounded composition. Candidate replay reports that gap as unsupported. One unsupported turn prevents candidate replay of the full conversation. A recorded reply cannot reconstruct private records or controls.

For evaluation, record the same ordered text inputs in two independent local mock sessions. Pass their exported traces to `compareRecordedReplies(baseline, candidate)` in `platform/neo-api/src/shared/conversation-replay.ts`. It verifies both traces and rejects empty, unequal, redacted, URL or non-text inputs.

Only one recorded outbound message per turn is compared. The ordered `replies` statuses distinguish missing messages on either or both sides. When both messages exist, a redaction placeholder or HTTP(S) link in either body makes the comparison `unverifiable` because masking or removing URL parameters can hide differences. The layer diff compares stored evidence only and may include session and version differences.

Matching text does not establish equivalent initial state, timing or fixtures. This check cannot verify additional replies, button payloads, delivery or correctness. It gives no candidate execution credit.

Check with `node --import tsx --test test/recorded-replies.test.ts` from `platform/neo-api`.

### Interval replay

`npm run ai:replay:interval -- --candidate-release <immutable-release>` selects each conversation whose latest envelope has not yet been checked against that release. The audit validates the complete envelope chain, re-executes supported turns with frozen facts, ignores version-label-only changes, records the first behavioral difference, and performs zero provider calls and zero Commerce writes.

An unsupported candidate route is recorded as a `coverage_gap`, not silently passed and not mislabelled as a user-facing bug. Divergence, invalid evidence, and unexpected candidate failure are blocking findings. The operating and repair procedure is in [Conversation replay operations](../CONVERSATION_REPLAY_OPERATIONS.md).

## Behavioral regression testing

Neo’s quality loop has four levels:

1. Pure tests for policy, parsing, state, and composition.
2. PostgreSQL integration tests for ownership, transitions, and idempotency.
3. Recorded multi-turn benchmark fixtures through the real conversation runtime.
4. Cost-controlled live model smoke tests before planner or prompt deployment.

The recorded benchmark is deterministic and must produce zero unintended writes.

## Planner evaluation

`ai:smoke:openai` tests structured planner coverage. `ai:smoke:conversation` tests the planner through the real WhatsApp session, router, tool plan, catalogue search, correction, clarification, and no-stock path.

A planner-only pass cannot prove the full conversation outcome.

## Quality review

Risk-based grading always selects high-risk categories such as corrections, repeated failures, finance, support, and low-confidence consequential turns. Ordinary turns are sampled deterministically.

Human approval is required before a suggested correction becomes a durable regression fixture. This prevents an unreviewed grader opinion from becoming policy.

## Current limitation

The Platform Core defines lifecycle telemetry and transition contracts, but production-wide durable emission and general outcome SLOs remain incomplete. Replay is strong historical evidence; it is not yet a complete production observability system.

Next: [Commerce workflows](05-commerce-workflows.md).
