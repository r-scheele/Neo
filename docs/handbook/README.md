# Neo engineering handbook

This handbook teaches Neo in the order a new engineer naturally needs it.

You do not need AI experience to start. The central idea is that Neo combines a flexible language interface with a deterministic commerce system. The language layer helps a person express intent. The commerce layer owns truth and effects.

## Reading order

| Chapter | Question it answers |
| --- | --- |
| [1. What Neo is](01-what-neo-is.md) | What problem does Neo solve, and why is it not a chatbot? |
| [2. System architecture](02-system-architecture.md) | What are the major parts, and where are the trust boundaries? |
| [3. Message lifecycle](03-message-lifecycle.md) | What happens from a WhatsApp message to a safe outcome? |
| [4. Conversation engine](04-conversation-engine.md) | How do goals, context, policy, tools, responses, and replay work together? |
| [5. Commerce workflows](05-commerce-workflows.md) | How do catalogue, checkout, payment, delivery, support, and finance change state? |
| [6. Reliability, safety, and operations](06-reliability-safety-operations.md) | How does Neo survive duplicates, failures, restarts, and unsafe requests? |
| [7. Extending Neo](07-extending-neo.md) | How should an engineer add a feature without bypassing the architecture? |
| [8. Capability status and roadmap](08-capability-status-and-roadmap.md) | What is implemented, enabled, certified, incomplete, or planned? |

## A two-minute mental model

```mermaid
flowchart LR
    Person["Buyer or seller"] --> Channel["WhatsApp, Flow, or web"]
    Channel --> Understand["Understand the request"]
    Understand --> Policy["Apply deterministic policy"]
    Policy --> Tools["Run typed reads or stage one action"]
    Tools --> Domain["Commerce authority"]
    Domain --> Evidence["PostgreSQL and provider evidence"]
    Evidence --> Response["Grounded response"]
    Response --> Person
```

The model can propose what a person means. It cannot make stock exist, confirm a payment, decide ownership, or move money.

## How to use this handbook during work

Start with the chapter for the concept you are changing. Then follow its implementation references into source, migrations, and tests. Finally, read the relevant product contract or runbook.

Examples:

- Changing how “any price” works: read [Conversation engine](04-conversation-engine.md), then the buyer discovery section of the [user journey](../NEO_USER_JOURNEY.md).
- Adding a seller action: read [Extending Neo](07-extending-neo.md), then the seller journey and action/confirmation source.
- Changing a provider callback: read [Reliability, safety, and operations](06-reliability-safety-operations.md), then the [provider certification runbook](../PROVIDER_CERTIFICATION.md).
- Changing public copy: read [Capability status and roadmap](08-capability-status-and-roadmap.md), then [outcome messaging](../NEO_OUTCOME_MESSAGING.md).

## Documentation rule

Do not record mutable deployment state as timeless architecture.

Architecture says what a gate means. A runbook says how to operate it. Protected runtime evidence says whether a specific deployment currently passed it.
