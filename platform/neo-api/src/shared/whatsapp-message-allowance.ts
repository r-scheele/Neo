import { meterNeoSandboxOperation, NeoBillingEntitlementError } from "../neo-core/workspace-billing";
import type { AppDatabase } from "./db";
import { isRetryablePostgresError, TransientProviderError, type OutboxCommand } from "./durable-queue";

export async function requireWhatsAppMessageAllowance(db: AppDatabase, command: OutboxCommand): Promise<void> {
  try {
    const entitlement = await meterNeoSandboxOperation(db, {
      workspaceId: command.tenantId, source: "whatsapp_outbox", operationId: command.id, metric: "messages", delta: 1,
    });
    if (entitlement?.allowed === false) throw new NeoBillingEntitlementError(entitlement.reason);
  } catch (error) {
    if (isRetryablePostgresError(error)) throw new TransientProviderError("WhatsApp message allowance needs a retry.");
    throw error;
  }
}
