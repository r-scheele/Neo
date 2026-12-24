import type { AppDatabase } from "../shared/db";
import type { AuditActor } from "../shared/audit";
import {
  createDurableOutboxEvidenceVerifier, durableOutboxDispatchMarker, getOutboxCommand,
  NEO_PROVIDER_CAPABILITY, recordDurableOutboxDispatchReferenceLocked, resolveOutboxReconciliation, type OutboxCommand,
} from "../shared/durable-queue";
import { capabilityInstant, capabilityReference } from "../shared/platform/domain-capability-contract";
import { PROVIDER_LIFECYCLE_FIXTURE } from "./provider-registry-rules";

/**
 * Original-attempt recovery for the reviewed managed reminder (fixture-only, default off).
 *
 * Resolves the stored marker, approval pin and scoped idempotency for the exact pinned contract, adapter and account
 * generation, matches the observed receipt to that pin, issues read-only evidence through the registered verifier, then
 * settles the attempt in one top-level transaction. The function owns the whole path: no boolean domain verifier and no
 * generic provider resend. Missing, invalid, erased or recovery-revoked bindings leave the attempt unknown with zero
 * resend.
 */

const reminderContract = PROVIDER_LIFECYCLE_FIXTURE.operations.reminder_create.policy;

export type ManagedRecoveryPin = {
  revisionId: string;
  operation: "reminder_create";
  fence: number;
};

export type ManagedRecoveryReceipt = {
  /** Immutable fixture receipt identity, used as the provider reference for settlement. */
  reference: string;
  observedAt: string;
  connectionGeneration: number;
};

export type ManagedRecoveryResult =
  | { outcome: "succeeded"; commandId: string; reference: string }
  | { outcome: "duplicate"; commandId: string; reference: string }
  | { outcome: "unknown"; commandId: string; reason: string };

/** Extract and validate the typed registry pin plus the reviewed managed reminder identity. */
export function managedRecoveryPin(command: OutboxCommand<unknown, string>): ManagedRecoveryPin | undefined {
  if (command.commandType !== NEO_PROVIDER_CAPABILITY || command.domain !== "neo-workspace"
      || command.commandContractVersion !== reminderContract.version) return undefined;
  const binding = command.payload as { capabilityId?: unknown; adapterVersion?: unknown } | undefined;
  if (binding?.capabilityId !== reminderContract.id || binding.adapterVersion !== PROVIDER_LIFECYCLE_FIXTURE.adapterVersion) {
    return undefined;
  }
  const { registryRevisionId, registryOperationKey, registryRevocationFence } = command;
  if (!registryRevisionId || registryOperationKey !== "reminder_create"
      || typeof registryRevocationFence !== "number" || !Number.isSafeInteger(registryRevocationFence) || registryRevocationFence < 0) {
    return undefined;
  }
  return { revisionId: registryRevisionId, operation: "reminder_create", fence: registryRevocationFence };
}

function validReceipt(receipt: ManagedRecoveryReceipt): boolean {
  try {
    capabilityReference(receipt.reference);
    capabilityInstant(receipt.observedAt);
    return Number.isSafeInteger(receipt.connectionGeneration) && receipt.connectionGeneration >= 1;
  } catch {
    return false;
  }
}

export async function runManagedProviderRecovery(input: {
  db: AppDatabase;
  commandId: string;
  /** The server-resolved workspace the caller may recover in. A command elsewhere does not exist for this caller. */
  workspaceId: string;
  clock?: () => string;
  /** Resolve the observed receipt for the exact pin and original attempt; undefined leaves the attempt unknown. */
  resolveReceipt: (
    command: OutboxCommand, pin: ManagedRecoveryPin, attempt: string,
  ) => Promise<ManagedRecoveryReceipt | undefined>;
  /** Prove the saved approval, pin and scoped idempotency key of the stored command; false leaves it unknown. */
  proveApproval: (transaction: AppDatabase, command: OutboxCommand) => Promise<boolean>;
  /** Lock the recovery authority rows before the outbox row; false leaves the attempt unknown. */
  lockRecoveryAuthority: (transaction: AppDatabase, command: OutboxCommand) => Promise<boolean>;
  /** Acceptance-harness pause between evidence issuance and the settlement locks. */
  afterEvidence?: () => Promise<void>;
  actor: AuditActor;
  note: string;
}): Promise<ManagedRecoveryResult> {
  const clock = input.clock ?? (() => new Date().toISOString());
  const { commandId } = input;
  const unknown = (reason: string): ManagedRecoveryResult => ({ outcome: "unknown", commandId, reason });
  const found = await input.db.queryOne<{ id: string }>(
    "SELECT id FROM outbox_commands WHERE id = $1 AND tenant_id = $2", [commandId, input.workspaceId]);
  if (!found) return unknown("not_found");
  const command = await getOutboxCommand(input.db, commandId);
  if (command.privacyErasedAt) return unknown("erased");
  const pin = managedRecoveryPin(command);
  if (!pin) return unknown("missing_pin");
  const marker = durableOutboxDispatchMarker(command);
  if (!marker) return unknown("missing_marker");

  const receipt = await input.resolveReceipt(command, pin, marker.attempt);
  if (!receipt || !validReceipt(receipt)) return unknown("receipt_unavailable");

  type Evidence = Awaited<ReturnType<ReturnType<typeof createDurableOutboxEvidenceVerifier>>>;
  /**
   * One top-level decision under the recovery authority and outbox locks. A terminal match is a duplicate, a second
   * reference is a conflict, and only a still-reconciling attempt with issued evidence settles. Undefined means the
   * attempt is open and needs evidence first.
   */
  async function decide(evidence?: Evidence): Promise<ManagedRecoveryResult | undefined> {
    return await input.db.transaction(async (transaction) => {
      if (!await input.lockRecoveryAuthority(transaction, command)) return unknown("authority_withdrawn");
      // Approval before outbox, the order dispatch and erasure use.
      await transaction.queryOne("SELECT id FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 FOR SHARE",
        [command.actionId, command.tenantId]);
      await transaction.queryOne("SELECT id FROM outbox_commands WHERE id = $1 FOR UPDATE", [commandId]);
      const current = await getOutboxCommand(transaction, commandId);
      if (current.privacyErasedAt) return unknown("erased");
      const currentPin = managedRecoveryPin(current);
      if (currentPin?.revisionId !== pin!.revisionId || currentPin.fence !== pin!.fence
          || durableOutboxDispatchMarker(current)?.attempt !== marker!.attempt) return unknown("binding_changed");
      if (!await input.proveApproval(transaction, current)) return unknown("unproven_approval");
      // A different reference for a settled attempt takes the existing late-reference conflict path, under these locks.
      if (current.errorType === "LateProviderReferenceConflict"
          || (current.providerReference && current.providerReference !== receipt!.reference)) {
        await recordDurableOutboxDispatchReferenceLocked(
          transaction, { ...command, leaseOwner: marker!.attempt }, receipt!.reference);
        return unknown("reference_conflict");
      }
      if (current.status === "completed") return { outcome: "duplicate" as const, commandId, reference: receipt!.reference };
      if (current.status !== "reconciling") return unknown("not_reconciling");
      if (!evidence || !("verified" in evidence)) return undefined;
      await resolveOutboxReconciliation(transaction, commandId, {
        outcome: "succeeded", providerReference: receipt!.reference, evidence,
        actor: input.actor, note: input.note, now: clock(),
      });
      return { outcome: "succeeded" as const, commandId, reference: receipt!.reference };
    }, { requireTopLevel: true });
  }

  const early = await decide();
  if (early) return early;

  // Issue read-only evidence for the original attempt and retain the exact issued object in this process.
  const verify = createDurableOutboxEvidenceVerifier(async (row, _marker, outcome, reference) => {
    if (outcome !== "succeeded" || reference !== receipt.reference || row.id !== command.id
        || row.tenantId !== command.tenantId || row.provider !== command.provider
        || row.idempotencyKey !== command.idempotencyKey || row.aggregateId !== command.aggregateId) return undefined;
    return { observedAt: receipt.observedAt, connectionGeneration: receipt.connectionGeneration, providerReference: reference };
  });
  let evidence: Evidence;
  try {
    evidence = await verify(input.db, commandId, "succeeded", clock, receipt.reference);
  } catch {
    // A concurrent identical delivery may have settled the attempt first.
    const raced = await decide();
    return raced ?? unknown("verification_refused");
  }
  if (!("verified" in evidence)) return unknown("erased");
  await input.afterEvidence?.();

  try {
    return (await decide(evidence))!;
  } catch {
    return unknown("settlement_refused");
  }
}
