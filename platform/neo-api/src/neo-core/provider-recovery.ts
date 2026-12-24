import type { AppDatabase } from "../shared/db";
import type { AuditActor } from "../shared/audit";
import {
  createDurableOutboxEvidenceVerifier, durableOutboxDispatchMarker, getOutboxCommand,
  NEO_PROVIDER_CAPABILITY, resolveOutboxReconciliation, type OutboxCommand,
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

const reminderContract = PROVIDER_LIFECYCLE_FIXTURE.operations.reminder_create.policy;

/** Extract and validate the typed registry pin plus the reviewed managed reminder identity. */
export function managedRecoveryPin(command: OutboxCommand): ManagedRecoveryPin | undefined {
  if (command.commandType !== NEO_PROVIDER_CAPABILITY || command.domain !== "neo-workspace"
      || command.commandContractVersion !== reminderContract.version) return undefined;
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
  clock?: () => string;
  /** Resolve the observed receipt for the exact pin and original attempt; undefined leaves the attempt unknown. */
  resolveReceipt: (
    command: OutboxCommand, pin: ManagedRecoveryPin, attempt: string,
  ) => Promise<ManagedRecoveryReceipt | undefined>;
  /** Lock the recovery authority rows before the outbox row; false leaves the attempt unknown. */
  lockRecoveryAuthority: (transaction: AppDatabase, command: OutboxCommand) => Promise<boolean>;
  actor: AuditActor;
  note: string;
}): Promise<ManagedRecoveryResult> {
  const clock = input.clock ?? (() => new Date().toISOString());
  const { commandId } = input;
  const command = await getOutboxCommand(input.db, commandId);
  const pin = managedRecoveryPin(command);
  if (!pin) return { outcome: "unknown", commandId, reason: "missing_pin" };
  const marker = durableOutboxDispatchMarker(command);
  if (!marker) return { outcome: "unknown", commandId, reason: "missing_marker" };

  const receipt = await input.resolveReceipt(command, pin, marker.attempt);
  if (!receipt || !validReceipt(receipt)) return { outcome: "unknown", commandId, reason: "receipt_unavailable" };

  // A terminal row whose reference already matches the immutable receipt identity is a duplicate.
  if (command.status === "completed" && command.providerReference === receipt.reference) {
    return { outcome: "duplicate", commandId, reference: receipt.reference };
  }

  // Issue read-only evidence for the original attempt and retain the exact issued object in this process.
  const verify = createDurableOutboxEvidenceVerifier(async (row, _marker, outcome, reference) => {
    if (outcome !== "succeeded" || reference !== receipt.reference || row.id !== command.id
        || row.tenantId !== command.tenantId || row.provider !== command.provider
        || row.idempotencyKey !== command.idempotencyKey || row.aggregateId !== command.aggregateId) return undefined;
    return { observedAt: receipt.observedAt, connectionGeneration: receipt.connectionGeneration, providerReference: reference };
  });
  let evidence: Awaited<ReturnType<typeof verify>>;
  try {
    evidence = await verify(input.db, commandId, "succeeded", clock, receipt.reference);
  } catch {
    return { outcome: "unknown", commandId, reason: "verification_refused" };
  }
  if (!("verified" in evidence)) return { outcome: "unknown", commandId, reason: "erased" };

  try {
    const settled = await input.db.transaction(async (transaction) => {
      if (!await input.lockRecoveryAuthority(transaction, command)) return undefined;
      return await resolveOutboxReconciliation(transaction, commandId, {
        outcome: "succeeded", providerReference: receipt.reference, evidence,
        actor: input.actor, note: input.note, now: clock(),
      });
    }, { requireTopLevel: true });
    if (!settled) return { outcome: "unknown", commandId, reason: "authority_withdrawn" };
    return { outcome: "succeeded", commandId, reference: receipt.reference };
  } catch {
    return { outcome: "unknown", commandId, reason: "settlement_refused" };
  }
}
