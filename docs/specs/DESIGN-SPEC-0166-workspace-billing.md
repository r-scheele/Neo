# Workspace billing and entitlements

[Issue #166](https://github.com/r-scheele/Neo/issues/166) adds a workspace subscription and usage ledger. Plan names and limits come from versioned records. A disabled plan cannot be selected for a new subscription. Current subscribers keep the terms of their installed version.

The subscription determines access at a single server time. Billing periods, trials and grace periods use exclusive end times. A new period cannot overlap an ended one. A mid-period plan change preserves accrued usage. Cancellation takes effect at the end of the current active period; the workspace owner can resume before that point.

Message, AI and automation usage reset at a new billing period. Storage bytes and team seats remain occupied until the owning capability releases them. The shared service checks and records usage inside a workspace transaction. Repeating an accepted operation returns the recorded usage and allowance. Reusing its ID for different usage fails.

The owning capability supplies workspace and operation IDs after its own authorization. It keeps the billing write in the same transaction as its durable action. Billing serializes concurrent calls sharing that transaction, as well as calls on independent connections. Provider entry points retain their own claim and idempotency rules.

This source slice accepts sandbox plan changes and produces current and historical usage statements with optional invoice evidence. Invoices keep the configured plan amount and currency fixed for the period. A trusted sandbox adapter validates a receipt before it is compared with that invoice. Replays preserve the original decision and a second payment remains visible for reconciliation. Commercial proration, refunds and real charging remain outside the sandbox implementation. [#161](https://github.com/r-scheele/Neo/issues/161) owns document rendering.
