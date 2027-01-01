# 3. How a message becomes an outcome

This chapter follows one WhatsApp message through Neo.

Example:

> “Show me black shoes under ₦50,000.”

## 1. Receive before thinking

Meta sends a signed webhook to Neo.

If a Homes message or caption was withheld for privacy, Neo asks the sender to try again without the secret. It skips the attachment and leaves the current question open.

The HTTP boundary verifies the request, resolves the signed receiving WABA and `phone_number_id` to one enabled vertical route, normalizes and redacts the payload, and writes an inbox event before returning success to Meta. Each receipt gets its own server-generated `x-request-id`. The inbox assigns an independent execution trace that stays with the queue work through retries. Duplicate receipts keep the original trace. A verified receipt returns the execution trace in `X-Neo-Execution-Trace`. Retained receipt logs use the separate acknowledgement ID. An unknown or disabled number is rejected before durable receipt. Planning does not happen inside the webhook response.

```mermaid
sequenceDiagram
    participant M as Meta
    participant H as HTTP service
    participant DB as PostgreSQL
    participant W as Worker

    M->>H: Signed webhook
    H->>H: Verify, route, normalize, redact
    H->>DB: Insert inbox event
    DB-->>H: Committed or duplicate
    H-->>M: HTTP 200
    W->>DB: Claim event with lease
```

Why this matters: OpenAI or another downstream dependency can be slow or unavailable without losing the inbound event or making Meta wait for the whole turn.

`src/provider-runtime.ts` owns verified callback receipt and provider dispatch. `src/durable-queue.ts` owns inbox/outbox status, leases, retry, reconciliation, and dead letters.

## 2. Serialize the conversation

The worker claims the inbox event and resolves the conversation identity from the route ID plus canonical sender phone number. This prevents the same person using two Neo numbers from sharing one vertical conversation lock or checkpoint.

The selected route also follows every outbound command. The worker resolves the route-specific provider credential and exact receiving `phone_number_id`; if either binding is absent, it sends nothing. The queue trace projection excludes route credentials and provider identifiers. Provider health and release evidence use hashes of Meta account, phone-number, and display-number identifiers.

Neo processes one conversation in order. PostgreSQL advisory locks and state versions prevent two workers from safely believing they both own the same turn. Provider sequence and occurrence metadata identify late messages.

A late event is retained as evidence but cannot reuse stale authority to perform a write. Neo asks for fresh review when a consequential action may no longer be current.

## 3. Enter the registered domain

The worker wraps the event in a versioned Platform turn envelope:

- tenant;
- domain;
- channel;
- actor;
- event;
- occurrence time;
- contract version;
- payload.

The Platform composition root dispatches the turn to the module named by the durable route. Commerce is the existing production product path. The default-off Homes runtime handles its resumable listing, search, matching, interest, and introduction flow only when the exact Homes route and Homes-specific beta gates pass. Unknown domains, mismatched contracts, disabled Homes flags, or a Commerce route carrying Homes intent fail before any Homes business write.

This boundary prevents a channel branch from silently choosing a different runtime contract.

### Tapped notification buttons

A tap on a notification template's button is answered by `platform/neo-api/src/shared/notifications/taps.ts` instead of being planned. It is honoured only from the phone the notification went to, while that notification is current, and it never approves a consequential action.

A notification kind can register its own reply where the runtime worker is composed. `job_updates` does: the tap replies with that daily job report, looked up for its owner only and passed through the outbound disclosure guard. A tap with no matching report keeps the default behaviour. `platform/neo-api/test/neo-job-report-tap.test.ts` checks this with mock providers.

### Due reminders

A due reminder is a proactive notice, not a reply. It carries the person's own words to that person only, with Done,
Snooze 15 mins and Reschedule buttons whose ids (`rt:due:...`) are checked again by the reminder conversation. See the
RUNBOOK, "Due reminders", for when it is sent or held.

Just before a notification goes out, Neo runs the send guard, then reads once more whether the notice is still covered, and last whether the person has stopped it: a STOP that is waiting or applied, withdrawn consent, a pause, or a cancelled task. This covers reminders, task updates, summaries, item alerts and property alerts. A STOP saved before that last read prevents the send. One saved after it is too late for that message and applies to the next. If the guard refuses, the notice is held as `send_refused`. Nothing was sent, so any money held for it is released. A dropped or busy database connection is not a refusal: the guard and the cost read are each tried up to three times on the same attempt, and a check that stays unreadable puts the notice back with `check_unavailable`, to be decided again after 30 seconds. Putting it back is retried for about 20 seconds. If the database stays away longer than that, or the worker stops or loses its claim, the next worker looks at whether the notice was handed to the provider. Neo saves that handover in the same statement as the last STOP check, and never calls the provider without it. A notice that was not handed over is taken back: its hold is released, and after 30 seconds every check runs again. One that was, or may have been, handed over reads as unknown and is never resent, because Neo cannot tell whether it went out. If it has no tries left, a notice that is taken back fails as `dispatch_error` and holds no money. A clear refusal, or any other error in the cost read, holds the notice.

## 4. Restore current context

Neo loads the durable chat session and relevant Commerce state:

- active goal and workflow checkpoint;
- current constraints;
- recent grounded result references;
- cart or pending checkout;
- seller workflow checkpoint;
- support pause state;
- actor and ownership context.

Context is bounded. Neo does not treat every old message as permanent truth.

Example:

1. User: “Show me black shoes under ₦50,000.”
2. Neo finds no result.
3. User: “Remove the budget.”

Neo keeps `black shoes` and clears only the minimum and maximum price constraints.

## 5. Understand the turn

The OpenAI planner returns a strict structured proposal. It may propose:

- intents;
- extracted entities;
- semantic goal and constraint changes;
- required tools;
- missing information;
- whether confirmation appears to be present;
- a response plan.

The proposal is not authority. Neo normalizes it, applies deterministic language rules where exact enforcement matters, and rejects unknown values.

For Nigerian price language, `src/commerce-language.ts` recognizes forms such as `30k to 40k`, `no pass 40k`, and `my budget na 40k`. A model-proposed stale price cannot override an explicit “any price” reset.

## 6. Apply deterministic dialogue policy

`src/conversation-policy.ts` decides whether the proposed semantic change is legal and consistent with current state.

Examples:

- A switch from shoes to phones clears shoe-specific colour, size, price, seller-location, and delivery constraints.
- A refinement from black shoes to black size-42 shoes keeps the product and colour.
- Order tracking cannot inherit shopping filters.
- A complete product request is allowed to search even when planner confidence is only moderate.
- A genuinely uncertain product identity produces one targeted question instead of a generic loop.

The policy result is stored with the decision trace.

## 7. Compile typed tools

The required tool names are compiled through the Commerce tool registry.

Each registration declares:

- read or action;
- dependencies;
- authorization requirement;
- confirmation requirement;
- idempotency rule;
- result schema version.

For a search, Neo may execute `search_products`. For checkout, `create_order` depends on current product details, inventory, and delivery options.

The backend may add required tools even when the model omitted them. A planner cannot remove an ownership check or a required confirmation dependency.

## 8. Execute reads or stage one action

Reads return current typed facts. Actions pass through registered authorization and idempotency boundaries.

Consequential work is normally staged before execution. The user sees a canonical summary and receives an action-specific confirmation control.

```mermaid
flowchart LR
    Proposal["Proposed action"] --> Stage["Stage canonical payload"]
    Stage --> Summary["Show exact summary"]
    Summary --> Confirm["Action-specific confirmation"]
    Confirm --> Revalidate["Re-read ownership and current facts"]
    Revalidate --> Execute["Execute once"]
```

Free-text “yes” does not replace an action-bound confirmation.

## 9. Persist domain state and provider commands

A deterministic domain service performs the state transition inside a database transaction.

If an external effect is needed, the same transaction writes an outbox command with a stable idempotency key. Provider delivery happens after commit.

Example: continuing to pay can create a payment-pending order, reserve inventory, and enqueue payment initialization. It must not claim that payment or the order is confirmed. Only verified payment evidence can do that later.

### When a reply is rejected

The outbound sender inventory tracks both Flow and text replacements under `enqueueWhatsAppFailureFallback`. Run `node --import tsx --test test/security-outbound-inventory.test.ts` from `platform/neo-api` to check that the queue call still matches the reviewed entry.

If Meta rejects a reply's buttons, list or link with HTTP 400 and code 100, 131008, 131009 or 131051, nothing was sent. The worker queues the same words once as plain text. It runs no action and takes no payment. A newer customer message still supersedes it. Once a reply has a Flow fallback or a text copy, replaying the rejected command sends nothing.

**Unknown fallback outcome.** A Flow fallback or text copy that times out may have arrived. It stays `reconciling`: `queue:ops` refuses both replay and `reconcile-failed`, whatever note or reference is given, because Neo stores no receipt that could prove it did not arrive. `reconcile-succeeded` still records it as delivered when the provider shows it was. Unlike other unknown replies, it does not hold back later replies to the customer, since it will never be sent again.

A worker marks a fallback as started, with its claim's own name, in the command's `response_json` before handing it to Meta. Each claim of a fallback has a different owner, so a worker whose lease was taken over can neither send nor change the command. If the next worker finds the mark, it moves the command to `reconciling` without sending. The one exception to the takeover rule is the worker that made the mark: if Meta's answer reaches it late, that answer is the evidence, so success completes the command and a refusal is handled as usual, including the retry or the text copy. Only a refusal (an error status other than 408, or a failure before the request) counts as not sent. A timeout or a `200` that cannot be read, such as one without a message id, leaves the command `reconciling`. A crash between the mark and the request also leaves it there, although nothing was sent. Other replies are reclaimed and sent as before. If Meta accepts a fallback and Neo then fails to record it as completed, it waits for reconciliation with Meta's message id and cannot be replayed.

The text copy lists only choices that work when typed: a bound choice of the chat's current offer by its label (or its row number), and a control whose title is its id. Confirmation tokens, delivery and saved request controls need a tap, so they are left out and the text says so. The copy takes over the rejected reply's message record, so a typed label is still checked against the latest thing Neo said.

No text copy is sent after a timeout or a server error, because the first message may have arrived. Other rejections, such as a closed service window, credentials or rate limits, get none either, nor do product cards, notifications or a failure Meta reports later by webhook.

**Open staging.** The text copy of a customer reply, including one that follows a Flow's fallback, is sent without provider certification under the reply's own conditions: the queue is sending it, to the number whose signed message it answers, within 24 hours of that message. A rejected sign-in link's text copy still needs certification. Check with `node --import tsx --test test/interactive-reply-fallback-staging.test.ts`.

**Server errors are separate from the text copy.** The queue itself retries the same interactive message after 502, 503 or 504, up to eight attempts, so it can arrive twice if Meta accepted it before failing. A 500 is not retried. In both cases no text copy follows.

**Flows.** A Flow uses the fallback written for it, now only after a 4xx rejection other than 408. Before, it was also sent after a 500 or exhausted 502 to 504 retries. In those cases the customer now gets nothing further until they write again; the command stays in the dead letters for an operator. The Flow fallback also takes over the rejected message record, so its listed titles can be typed.

Check with `node --import tsx --test test/interactive-reply-fallback.test.ts test/commerce-bound-choices.test.ts` from `platform/neo-api`.

## 10. Compose a grounded response

The response composer receives goals, typed facts, blockers, policy results, and state transitions. It selects a response purpose and a surface.

It does not receive permission to invent missing facts.

For product results, it can use current title, price, seller, stock, trust, and variant facts. It cannot infer “fast delivery” from high stock. Delivery copy requires a current quote.

Surface selection follows the next step:

- bounded options: buttons or lists;
- structured mobile task: Flow;
- arbitrary input: text;
- persistent or protected work: web link.

## 11. Record replay and quality evidence

Every normal WhatsApp decision records a redacted, integrity-hashed, versioned replay envelope.

The envelope captures enough information to validate and compare the decision offline without reading the live database, calling a provider, creating an auth challenge, or sending a message.

Risk-based grading selects corrections, repeated failures, low-confidence consequential turns, finance, and support. Human-approved failures can become regression fixtures.

## Failure example

Suppose the catalogue price changes after the buyer reviewed checkout.

1. The old confirmation reaches the pending-action boundary.
2. Neo re-reads price, stock, address, quote, and ownership.
3. The payload no longer matches current facts.
4. Neo invalidates the old action.
5. The buyer sees the old and new value and must review again.
6. No order or payment is created from the stale confirmation.

This is safer than trusting a button merely because Neo originally generated it.

Next: [The conversation engine](04-conversation-engine.md).
