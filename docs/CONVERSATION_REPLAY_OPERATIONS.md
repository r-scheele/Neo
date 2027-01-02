# Conversation replay operations

Neo records enough structured evidence to reproduce normal Commerce conversation decisions without screenshots. The production conversation remains useful to the user; the replay copy is a redacted, immutable engineering artifact.

Every inbound provider event is durably received by the inbox first. A completed normal Commerce turn then gets the replay envelope below. Duplicate, stale, malformed, Flow-protocol, queue, or pre-decision failure paths remain inspectable through inbox status, correlated lifecycle events, and `conversation_processing_failures`; the recurring Codex loop checks those records alongside candidate replay so a turn that failed before envelope creation is not invisible.

## What is recorded

After a normal decision completes, `conversation_replay_envelopes` stores one integrity-hashed envelope containing:

- the redacted inbound message, message type, media presence, and bounded context;
- the planner input, without the list of what the person has open (`openItems`), and proposed/effective structured output, without which
  of them the message is about (`openItem`) and the new details of an item for sale (`saleChange`). The stored response below can still show those details, because
  it is the reply the person was sent;
- previous and next conversation state;
- the typed tool plan and frozen tool outcomes;
- the grounded response and WhatsApp surface;
- the exact runtime, planner, policy, tool, composer, and application versions;
- latency, token, and cost measurements when available.

The envelope does not store private media bytes. Product and return images remain in protected object storage. Replay records that media existed and the structured decision it caused, which is enough to detect a behavior change without copying private files into the quality system.

Envelopes are append-only and may be removed only through the owning privacy/retention deletion path. An integrity failure is an evidence failure, not an application bug.

Digits that look like a phone, account or identity number are hidden in this copy. Neo's own references are kept in their own fields: IDs,
order numbers, and support and privacy references of the exact shape (`isStructuralReplayString` in
`platform/neo-api/src/shared/conversation-replay.ts`). The product code Neo makes for a product published in chat (`sku`) is kept only where
the copy also holds the merchant and draft IDs it was made from and the code matches them (`chatProductCode`). Any other code is cleaned,
because a seller can type one of any shape. Without this, a replay whose product code happened to contain such digits failed with "trusted
receipt binding is invalid". `test/conversation-replay.test.ts` checks it.

### Deletion requests confirmed with a tap

Replay accepts a tapped "Confirm request" only when it is exactly that person's own button. The live turn first checks the button
against the person, the conversation, its expiry and its content. It then stores the button's ID (`confirmationId`) in the signed action
record. The tapped message keeps the whole ID when the two are the same, because hiding digits could make two buttons look alike. Replay
compares them exactly and refuses any other button, and any tap recorded before this field existed. Typed text is judged as before. Replay works on
the copy alone: it reads and writes no database, so it never submits or deletes anything. The deletion test in `test/whatsapp.test.ts`
checks all of this.

## Interval audit

Run the current candidate against every conversation that has a new latest envelope:

```bash
npm run ai:replay:interval -- --candidate-release <immutable-release> --limit 100
```

`APPLICATION_RELEASE` may supply the immutable release label. Each `(conversation, latest envelope, candidate release)` is audited once, so a later message or a new release makes that conversation eligible again.

The command writes only `conversation_replay_audits` evidence and returns zero provider calls and zero Commerce writes. Results are:

| Status | Meaning | Required next step |
| --- | --- | --- |
| `passed` | Current behavior matches the recorded behavior after version-only differences are ignored. | None. |
| `diverged` | The first behavioral difference is known. | Export the redacted trace, reproduce it in the Lab, and decide whether production or the candidate is correct. |
| `coverage_gap` | The current candidate adapter cannot execute that supported route yet. | Extend the adapter and add a zero-effect replay test; do not call it a product bug. |
| `invalid_evidence` | The envelope chain failed integrity validation. | Quarantine the evidence and investigate storage/audit integrity. |
| `failed` | Candidate execution failed outside a declared coverage boundary. | Reproduce the failure and fix the runtime or adapter. |

The command exits non-zero for divergence, invalid evidence, or an unexpected candidate failure. A coverage gap is reported but does not masquerade as a regression.

## Codex repair loop

The recurring task follows one guarded sequence:

1. Read `AGENTS.md` and the current product/runbook contracts.
2. Run the interval audit against an immutable candidate release, then inspect unresolved processing failures, dead-letter inbox events, and correlated lifecycle failures that did not produce an envelope.
3. For each finding, export only the redacted trace and identify the first failing layer.
4. Reproduce the behavior in the isolated WhatsApp Lab through the real webhook, queue, runtime, and capture adapters.
5. Add the smallest deterministic regression fixture before changing behavior.
6. Fix the owning runtime, policy, adapter, or canonical asset—not the replay record or Lab renderer.
7. Run focused tests, Lab integration/browser journeys, and the complete diagnostic gate.
8. Commit, push, and deploy only when the exact release gates and protected target evidence pass. Otherwise report the specific blocker and leave production unchanged.

The task must never send a real WhatsApp message, move money, book a courier, mutate a provider, invent protected evidence, or deploy unrelated working-tree changes. A deployed candidate still needs post-deploy health verification and an exact release report.

## Reproducing product and image failures

In the WhatsApp Lab seller card, use **Product creation test steps**. Each control sends a real signed webhook event for the selected field, so stock, description, category, price, name, and photo can be sent in any order. The actual `Use this photo`, `Publish`, and `Confirm publish` controls continue the real workflow.

The Inspector's State view shows only product-draft completeness, missing fields, photo-review state, and review readiness. It deliberately does not echo the seller's product content. The Lab media adapter returns capture-only bytes plus Meta-shaped SHA-256 metadata; production accepts equivalent standard base64, URL-safe base64, or hexadecimal digest encodings while still requiring the bytes to match exactly.

## Boundaries

Offline replay and the Lab are diagnostics. They do not prove official-client rendering, deployed webhook reachability, provider credentials, or external effects. Any WhatsApp-visible production release still requires the signed staging and owner-approved physical-Android artifacts in [the WhatsApp release gate](WHATSAPP_STAGING_E2E.md).
