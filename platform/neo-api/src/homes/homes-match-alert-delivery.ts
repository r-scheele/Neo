import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { getOutboxCommand, homesMatchAlertSend, isHomesMatchAlert, ProviderResponseError, resolveOutboxReconciliation, type HomesMatchAlertReceipt, type HomesMatchAlertSend } from "../shared/durable-queue";
import type { MetaWhatsAppStatusReceipt } from "../shared/whatsapp-provider";
import { recordHomesMatchAlertDelivered, type HomesMatchAlertCommandPayload } from "./homes-matching";

const RECEIPT_KEY = /^homes-match-alert:([0-9a-f-]{36}):[0-9a-f-]{36}$/;
/** The order of the receipts of one attempt. They can arrive in any order, so a late "sent" does not undo a failure. */
const RECEIPT_ORDER = { sent: 1, failed: 2, delivered: 3, read: 4 };

/** WhatsApp repeats this value in its signed receipts, which then name the exact attempt. */
export function homesMatchAlertReceiptKey(commandId: string): string { return `homes-match-alert:${commandId}:${randomUUID()}`; }

/** What the queue entry says once the next attempt may leave. Receipts of earlier attempts stay recognisable. */
export function startHomesMatchAlertSend(earlier: HomesMatchAlertSend | undefined, receiptKey: string): HomesMatchAlertSend {
  return { homesMatchAlertSend: "started", receiptDigests: [...earlier?.receiptDigests ?? [], digest(receiptKey)], receipts: earlier?.receipts };
}

const strongest = (receipts: HomesMatchAlertReceipt[]) => receipts.sort((a, b) => RECEIPT_ORDER[b.status] - RECEIPT_ORDER[a.status])[0];

/** Whether the alert may be sent again: not while WhatsApp has any attempt that it did not report as failed. */
function receiptOfAlert({ receiptDigests, receipts = {} }: HomesMatchAlertSend): HomesMatchAlertReceipt | undefined {
  return strongest(Object.values(receipts).filter(({ status }) => status !== "failed")) ?? receipts[receiptDigests.length - 1];
}

/** What became of the alert: an attempt was delivered, or the latest one failed. "sent" settles nothing, because that attempt can still fail. */
function settlingReceipt({ receiptDigests, receipts = {} }: HomesMatchAlertSend): HomesMatchAlertReceipt | undefined {
  const latest = receipts[receiptDigests.length - 1];
  return strongest(Object.values(receipts).filter(({ status }) => status === "delivered" || status === "read")) ?? (latest?.status === "failed" ? latest : undefined);
}

/** WhatsApp's own receipt says that it took one of the attempts. */
export function homesMatchAlertTaken(send: HomesMatchAlertSend | undefined): boolean {
  return send?.receipt !== undefined && send.receipt.status !== "failed";
}

/** WhatsApp turned the request itself down. After a server error it may still have the alert, also with one of Meta's error codes. */
export function homesMatchAlertRefused(error: unknown): boolean {
  return error instanceof ProviderResponseError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408;
}

/** Settles an alert whose outcome was unknown, once there is evidence of what became of it. */
export async function settleHomesMatchAlert(db: AppDatabase, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    if (!await tx.queryOne("SELECT id FROM outbox_commands WHERE id=$1 AND status IN ('reconciling','dead_letter') AND privacy_erased_at IS NULL FOR UPDATE", [id])) return;
    const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(tx, id);
    const send = homesMatchAlertSend(command);
    const receipt = send && settlingReceipt(send);
    if (!isHomesMatchAlert(command)) return;
    // WhatsApp refused the alert and has it after all. Its outcome is open again, so it no longer holds up alerts about other homes.
    if (command.status === "dead_letter" && command.reconciliationStatus !== "failed" && !receipt && homesMatchAlertTaken(send)) {
      await tx.execute("UPDATE outbox_commands SET status='reconciling',reconciliation_status='pending',updated_at=$1 WHERE id=$2", [new Date().toISOString(), id]);
      return;
    }
    // Any other dead letter only gives way to WhatsApp's own word that it delivered the alert.
    if (command.status === "dead_letter" && (!receipt || receipt.status === "failed")) return;
    const { alertId } = command.payload;
    const alert = await tx.queryOne<{ status: string }>("SELECT status FROM homes_match_alerts WHERE id=$1 AND tenant_id=$2", [alertId, command.tenantId]);
    const providerReference = alert?.status === "delivered" ? `homes-alert:${alertId}:delivered` : receipt?.providerReference ?? command.providerReference;
    if (!providerReference) return;
    const failed = alert?.status !== "delivered" && receipt?.status === "failed";
    if (failed) {
      await tx.execute("UPDATE homes_match_alerts SET status='failed',error_code='provider_delivery_failed',updated_at=$1 WHERE id=$2 AND tenant_id=$3 AND status='pending'",
        [new Date().toISOString(), alertId, command.tenantId]);
    } else await recordHomesMatchAlertDelivered(tx, command, providerReference);
    await resolveOutboxReconciliation(tx, id, {
      outcome: failed ? "failed" : "succeeded", providerReference,
      evidence: { verified: true, contractVersion: command.commandContractVersion, providerReference },
      actor: { actorType: "system", actorId: "homes-worker" }, note: "Verified WhatsApp match alert receipt",
    });
  });
}

/** Takes the receipts of a signed WhatsApp webhook. Only an alert that is not completed needs them. */
export async function receiveHomesMatchAlertReceipts(db: AppDatabase, receipts: readonly MetaWhatsAppStatusReceipt[]): Promise<boolean> {
  let found = false;
  for (const receipt of receipts) {
    const id = RECEIPT_KEY.exec(receipt.callbackData)?.[1];
    if (!id) continue;
    found = true;
    const settle = await db.transaction(async (tx) => {
      if (!await tx.queryOne("SELECT id FROM outbox_commands WHERE id=$1 AND status NOT IN ('completed','cancelled') AND privacy_erased_at IS NULL FOR UPDATE", [id])) return false;
      const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(tx, id);
      const send = homesMatchAlertSend(command);
      const attempt = send ? send.receiptDigests.indexOf(digest(receipt.callbackData)) : -1;
      const { channelAddress, toPhoneNumber } = command.payload;
      if (!send || attempt < 0 || channelAddress.businessAccountId !== receipt.address.businessAccountId
        || channelAddress.phoneNumberId !== receipt.address.phoneNumberId || toPhoneNumber.replace(/\D/g, "") !== receipt.recipient) return false;
      const known = send.receipts?.[attempt];
      if (!known || RECEIPT_ORDER[receipt.status] > RECEIPT_ORDER[known.status]) {
        send.receipts = { ...send.receipts, [attempt]: { status: receipt.status, providerReference: receipt.providerReference } };
        send.receipt = receiptOfAlert(send);
        await tx.execute("UPDATE outbox_commands SET response_json=$1 WHERE id=$2", [JSON.stringify(send), id]);
      }
      // In any other state the next attempt finds the receipt and settles the alert instead of sending it.
      return send.receipt !== undefined && (command.status === "reconciling" || command.status === "dead_letter");
    });
    if (settle) await settleHomesMatchAlert(db, id);
  }
  return found;
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
