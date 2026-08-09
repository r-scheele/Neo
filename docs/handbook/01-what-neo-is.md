# 1. What Neo is

Neo is the parent brand for distinct products. Neo Commerce is the conversational commerce product: it helps buyers and sellers complete a trusted transaction inside the communication channel they already use, WhatsApp. Neo Homes is a separately branded, default-off product for private home discovery and mutual-consent introductions; it is not a public extension of the Commerce number.

## The problem Neo solves

Social commerce is easy to start and hard to operate.

A buyer may find a product on Instagram, ask questions on WhatsApp, transfer money through a bank, wait for a rider, and keep screenshots in case something goes wrong. A seller may track stock, orders, payment evidence, delivery, and customer follow-ups in separate chats and notes.

The visible conversation is only a small part of the job. The difficult part is keeping every fact and effect consistent:

- Is the item actually in stock?
- Is this the current price?
- Does this seller own the listing?
- Did the payment provider confirm the exact amount and currency?
- Was a rider booked once or twice?
- Can this buyer see this order?
- Did the user confirm the current version of the action?

Neo solves that coordination problem while keeping the interaction familiar.

## Why Neo is not a chatbot

A chatbot usually treats a good answer as the outcome. Neo treats a correct, authorized, durable commerce state as the outcome.

Consider this request:

> “Find me a black air fryer under ₦40,000 and deliver it to Abuja.”

A language model can identify the product, colour, budget, and location. It cannot safely decide that a product is available, promise a delivery window, reserve stock, or charge the buyer.

Neo therefore splits the work:

1. The conversation layer interprets the request.
2. Deterministic policy decides what is allowed and what information is still needed.
3. Typed tools read current catalogue, trust, stock, address, and delivery facts.
4. A commerce workflow stages any consequential action.
5. The user reviews and explicitly confirms the exact current action.
6. Backend services execute once and persist evidence.
7. The response describes only the proven result.

This division is more reliable than giving the model direct database or provider access. It also makes failures explainable and testable.

## Who Neo serves

### Buyers

Buyers search across sellers, compare offers, build a one-store cart, review delivery and payment, track purchases, leave reviews, and open support or return cases.

Example:

> “Where is my Lagos glow wig?”

Neo resolves the words against that buyer’s owned purchases. If one order matches, it returns the current payment, order, shipment, tracking number, and recent courier events. If several match, it shows only that buyer’s bounded choices.

### Sellers

Sellers create a store and product drafts, publish listings, manage stock, accept and prepare orders, review delivery, see customers, stage follow-ups, inspect earnings, and follow payout state.

Neo keeps short actions in WhatsApp and sends multi-record or protected work to the seller workspace.

### Creators

Creators share tracked links and inspect attributed orders and commission state. Attribution can be locally complete while real payout transfer remains separately disabled or uncertified.

### Support and operations

Operators work in protected web queues. They own identity review, support cases, payment reconciliation, returns, private evidence, provider health, payout exceptions, privacy fulfilment, and financial divergence.

## Why WhatsApp comes first

The obvious alternative is to build a marketplace app and ask everyone to install it.

Neo starts with WhatsApp because that is where the relationship already exists. This reduces adoption friction and keeps notifications, questions, and recovery in one place.

WhatsApp is not used for every task. Neo chooses the smallest surface that can complete the next step safely:

| Interaction shape | Surface |
| --- | --- |
| One bounded choice | Button or list |
| Short structured mobile task | WhatsApp Flow |
| Arbitrary natural-language input | Chat |
| Persistent, multi-record, desktop, or operational work | Protected web |
| Regulated or provider-owned ceremony | Provider-hosted or specifically approved protected surface |

## The design philosophy

### Interpret flexibly; execute strictly

People can speak naturally. Effects still pass through exact types, ownership, state, and confirmation rules.

### The backend owns truth

The conversation, Flow, and web page are views over the same domain records. A channel must not create a second version of stock, payment, shipment, or payout truth.

### Show evidence, not confidence

Planner confidence helps recovery and evaluation. It does not make an unverified claim true.

### Make unsafe actions harder than safe reads

Reading public catalogue data may happen immediately. Creating an order, publishing a product, dispatching a shipment, sending a follow-up, requesting a refund, or moving money needs stronger identity, state, and confirmation.

### Fail closed, but preserve useful work

If price, stock, ownership, or quote state changed, Neo stops the old action and refreshes the review. It preserves the cart or draft where safe.

## What Neo deliberately is not

- It is not a model with unrestricted tools.
- It is not a public CRUD API for buyer or seller data.
- It is not a mobile app in the current product shape.
- It is not a wallet or escrow system.
- It is not proof that an external provider is live merely because an adapter exists.
- It is not allowed to describe sandbox movement as real money or real courier fulfilment.

Next: [System architecture](02-system-architecture.md).
