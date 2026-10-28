# Neo conversation flow review — 9 August 2026

## Scope and evidence

This review used the supplied WhatsApp screenshots, a protected read-only production log window, the current repository, focused PostgreSQL tests, and the WhatsApp Lab. It did not send a real WhatsApp message, mutate Meta, deploy, or claim device/provider certification.

The inspected production window showed successful `POST /webhooks/whatsapp` responses and `provider.event` records with `ok=true`; it contained no `level=error` or `ok=false` event matching the reported turns. This rules out a visible webhook outage in that window, but it does not prove outbound delivery or explain conversation decisions because message content is correctly absent from those operational logs.

## Findings closed

1. Native catalogue carts were still sent to the model before their deterministic cart route. A planner failure therefore replaced a valid cart with the generic “couldn’t interpret” reply. Structured catalogue orders now bypass the planner and enter the existing owner/state-bound cart path directly.
2. Recommendation copy advertised `Show more`, `Compare`, and `Change filters` even when the rendered message exposed only one list opener. Copy now names only the opener that exists on that surface: `View items` or `View options`.
3. The Lab planner routed `Add product` back to seller setup, hiding the real product journey from visual testing. The Lab now maps the action to the production `product_creation` runtime.
4. Product draft prompts attached `Add photo` and `Save and exit` to every arbitrary text question. Required-field prompts are now plain text; buttons remain for bounded review, media, publish, and cancel decisions.
5. An explicit stock answer given early could be stored as the product title and requested again later. Clearly labelled name, category, description, price, and stock facts are now merged into the durable draft regardless of field order, while Neo asks only for the true next missing field.
6. Media integrity failures exposed internal hash/metadata text. Neo still fails closed, but the seller sees only a safe recovery message with `Try photo again` and `Continue without photo`.
7. Sellers had no way to replace a generated shop name. A seller can now enter one new name, review the exact change, confirm it once, and receive the actual next workspace action. Store and merchant names update atomically, the stable slug remains unchanged, and an audit-backed database marker refuses later changes.
8. Replay existed per conversation but had no interval-wide execution ledger. `ai:replay:interval` now integrity-validates each changed conversation once per immutable candidate release, performs zero provider calls and zero Commerce writes, and records pass, behavioral divergence, adapter coverage gap, invalid evidence, or candidate failure separately.
9. Product-media verification assumed one SHA-256 text encoding even though the same digest may arrive as standard base64, URL-safe base64, or hexadecimal text. Neo now normalizes those representations and still compares the exact downloaded bytes in constant time. The Lab seller card exercises the real image path and exposes only draft completeness in its inspector.

## Flow research applied

- Interactive list messages should use their one list-opening action to expose bounded rows; the surrounding copy should not promise actions that are not rendered.
- Plain text remains the correct surface for one arbitrary value. A WhatsApp Flow earns its extra ceremony when several structured values are missing, validation must be grouped, or the user explicitly asks for the form.
- A future `product_draft` Flow should preload accepted chat facts, preserve them on `BACK` and recovery, return safe validation state on the same screen, and end at a draft checkpoint. Publication must remain a separate exact confirmation.
- Measure abandonment, repeated-question rate, media recovery, post-Flow clarification, and task completion by contract version before promoting a Flow over the native chat path.

Primary references: [Meta interactive list messages](https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages), [Meta WhatsApp Flows reference](https://developers.facebook.com/docs/whatsapp/flows/reference), and the official [WhatsApp Flows Tools](https://github.com/WhatsApp/WhatsApp-Flows-Tools).
