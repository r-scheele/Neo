# Implement workspace billing and entitlements

1. Add immutable plan terms and billing events, plus one current subscription per workspace.
2. Reuse owner authorization and the workspace audit chain for sandbox plan changes. Implement deterministic trial, grace, renewal and cancellation cutoffs.
3. Add replay-safe entitlement and metering methods. Share one authoritative usage calculation between checks, writes and statement reads.
4. Test cutoff boundaries, cross-workspace denial, version changes, idempotency after rollover and concurrent use of the final unit on PostgreSQL 17.
5. Connect the sandbox evidence adapter and invoice handoff. Verify the same quota decision through the web, WhatsApp and worker entry points before closing the issue.
