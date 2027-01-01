import type { AppDatabase } from "../db";
import { getOutboxCommand, ProviderResponseError, resolveOutboxReconciliation } from "../durable-queue";
import { withCanonicalParticipantLock } from "../identity";
import type { ChannelRouteDirectory } from "../platform/channel-routing";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../whatsapp-contracts";
import type { MetaWhatsAppStatusReceipt } from "../whatsapp-provider";
import { recordNotificationCost } from "./cost";
import { reminderId } from "./contract";
import { notificationBody, REMINDER_DUE } from "./disclosure";
import { NotificationRejectedError, updateDelivery, type NotificationAdapter } from "./dispatch";
import { notificationParticipant, recordProviderMarketingOptOut } from "./preferences";

const callbackPrefix = "neo-notification:";

/** Handled by the reminder conversation, which checks the owner and the version again. Titles fit WhatsApp's 20 characters. */
const REMINDER_ACTIONS = [["done", "Done"], ["snooze", "Snooze 15 mins"], ["reschedule", "Reschedule"]] as const;

export function createNotificationWhatsAppAdapter(provider: WhatsAppProvider): NotificationAdapter {
  return {
    prepare({ attemptId, deliveryId, toPhoneNumber, route, intents, eligibility, report, itemLink }) {
      const [first] = intents;
      const template = eligibility.mode === "template" ? eligibility.template : undefined;
      const body = template && first?.eventType === "reminder" ? REMINDER_DUE : notificationBody(intents, report);
      const reminder = first?.eventType === "reminder" && intents.length === 1 ? { id: reminderId(first), version: first.data.version } : undefined;
      const action = (key: string) => reminder && REMINDER_ACTIONS.some(([name]) => name === key)
        ? `rt:due:${key}:${reminder.id}:${reminder.version}` : undefined;
      const choices = template?.quickReplies.map((reply) => ({
        ...reply, id: action(reply.choiceKey) ?? `${callbackPrefix}${attemptId}:${reply.index}`,
      })) ?? [];
      const interactive = reminder && !template ? {
        type: "button" as const, body,
        buttons: REMINDER_ACTIONS.map(([name, title]) => ({ id: action(name)!, title })),
      } : undefined;
      const components: Array<Record<string, unknown>> = [];
      if (template?.bodyParameters.length) {
        components.push({ type: "body", parameters: template.bodyParameters.map((text) => ({ type: "text", text })) });
      }
      if (template && itemLink) {
        components.push({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: itemLink }] });
      }
      for (const choice of choices) {
        components.push({
          type: "button", sub_type: "quick_reply", index: String(choice.index),
          parameters: [{ type: "payload", payload: choice.id }],
        });
      }
      const message: WhatsAppOutboundMessage = {
        toPhoneNumber, messageType: template ? "template" : interactive ? "interactive" : "text",
        // A free-form item alert has no button, so its public link goes in the text.
        body: !template && itemLink && first?.eventType === "item_match" ? `${body}\n${itemLink}` : body,
        ...(interactive && { interactive }),
        channelAddress: { routeId: route.routeId, businessAccountId: route.accountId, phoneNumberId: route.addressId },
        commandContext: {
          commandId: attemptId, idempotencyKey: attemptId, attempt: 1, timeoutMs: 10_000,
          traceId: first.correlationId, statusCallbackData: callbackPrefix + attemptId,
        },
        ...(template && { template: { name: template.name, languageCode: template.languageCode, components } }),
      };
      let dispatch: () => ReturnType<WhatsAppProvider["sendMessage"]> = () => provider.sendMessage(message);
      return {
        content: { body, parameters: template?.bodyParameters ?? [] },
        offer: choices.length ? { id: deliveryId, choices } : undefined,
        async ready() {
          // A refusal is raised by send(), where its outcome is recorded.
          dispatch = await provider.prepareMessageSend?.(message).catch((error: unknown) => () => { throw error; }) ?? dispatch;
        },
        async send() {
          try {
            return { providerReference: (await dispatch()).providerMessageId };
          } catch (error) {
            if (error instanceof ProviderResponseError) {
              const response = error.response as { error?: { code?: number } } | undefined;
              const code = response?.error?.code;
              if (code === 131050) throw new NotificationRejectedError("provider_opt_out");
              if (code === 131049) throw new NotificationRejectedError("provider_frequency_cap");
              if (error.status && error.status >= 400 && error.status < 500) {
                throw new NotificationRejectedError("provider_rejected", error.status === 429);
              }
            }
            throw error;
          }
        },
      };
    },
  };
}

type ReceiptState = "accepted" | "delivered" | "read" | "failed";
const receiptOrder = { started: 0, unknown: 0, rejected: 5, accepted: 1, failed: 2, delivered: 3, read: 4 };

export async function receiveVerifiedNotificationStatuses(
  db: AppDatabase, receipts: readonly MetaWhatsAppStatusReceipt[], routes: ChannelRouteDirectory | undefined,
  environment: string | undefined, now: string, rawBody?: string, accountTimeZone?: string,
) {
  let found = false;
  for (const receipt of receipts) {
    const id = receipt.callbackData.startsWith(callbackPrefix) ? receipt.callbackData.slice(callbackPrefix.length) : "";
    if (!/^[0-9a-f-]{36}$/.test(id) || !environment || !routes) continue;
    const route = [...routes.values()].find((candidate) => candidate.enabled && candidate.provider === "meta"
      && candidate.channel === "whatsapp" && candidate.environment === environment
      && candidate.accountId === receipt.address.businessAccountId && candidate.addressId === receipt.address.phoneNumberId);
    if (!route) continue;
    const owner = await db.queryOne<{ participantId: string }>(
      `SELECT delivery.participant_id AS "participantId" FROM neo_notification_attempts attempt
       JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id
       WHERE attempt.id = $1 AND delivery.route_id = $2 AND attempt.provider = $3 AND attempt.account_id = $4
         AND attempt.address_id = $5 AND attempt.environment = $6`,
      [id, route.routeId, route.provider, route.accountId, route.addressId, route.environment],
    );
    if (!owner || (await notificationParticipant(db, owner.participantId))?.phone !== `+${receipt.recipient}`) continue;
    const recognized = await withCanonicalParticipantLock(db, `+${receipt.recipient}`, async (tx) => {
      if ((await notificationParticipant(tx, owner.participantId))?.phone !== `+${receipt.recipient}`) return false;
      const attempt = await tx.queryOne<{
        deliveryId: string; commandId: string; state: keyof typeof receiptOrder; reference: string | null;
      }>(
        `SELECT delivery.id AS "deliveryId", delivery.outbox_id AS "commandId", attempt.state,
           attempt.provider_reference AS reference FROM neo_notification_attempts attempt
         JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id WHERE attempt.id = $1 FOR UPDATE OF attempt`, [id],
      );
      if (!attempt || (attempt.reference && attempt.reference !== receipt.providerReference) || attempt.state === "rejected") return false;
      const state: ReceiptState = receipt.status === "sent" ? "accepted" : receipt.status;
      // Only new evidence counts: a redelivered receipt must not undo a later opt-in.
      if (state === "failed" && receiptOrder[state] > receiptOrder[attempt.state] && rawBody && reportsMarketingOptOut(rawBody, receipt)) {
        await recordProviderMarketingOptOut(tx, owner.participantId);
      }
      if (receiptOrder[state] > receiptOrder[attempt.state]) {
        const changed = await tx.execute(
          `UPDATE neo_notification_attempts SET state = $2, provider_reference = $3, updated_at = $4 WHERE id = $1
           AND NOT EXISTS (SELECT 1 FROM neo_notification_attempts other
             WHERE other.id <> $1 AND other.provider_reference = $3 AND other.provider = $5
               AND other.account_id = $6 AND other.address_id = $7 AND other.environment = $8)`,
          [id, state, receipt.providerReference, now, route.provider, route.accountId, route.addressId, route.environment],
        );
        if (!changed.changes) return false;
        await updateDelivery(tx, attempt.deliveryId, state, state === "failed" ? "provider_delivery_failed" : null, now);
      }
      const command = await getOutboxCommand(tx, attempt.commandId);
      if (command.status === "reconciling"
        || (command.status === "dead_letter" && (state === "delivered" || state === "read")
          && receiptOrder[state] > receiptOrder[attempt.state])) {
        const actual = receiptOrder[state] > receiptOrder[attempt.state] ? state : attempt.state;
        await resolveOutboxReconciliation(tx, attempt.commandId, {
          outcome: actual === "failed" ? "failed" : "succeeded", providerReference: receipt.providerReference,
          evidence: { verified: true, contractVersion: command.commandContractVersion, providerReference: receipt.providerReference },
          actor: { actorType: "system", actorId: "neo-notifications" }, note: "Verified WhatsApp notification receipt", now,
        });
      }
      await recordNotificationCost(tx, id, accountTimeZone);
      return true;
    });
    found ||= recognized;
  }
  return found;
}

function reportsMarketingOptOut(rawBody: string, receipt: MetaWhatsAppStatusReceipt) {
  try {
    const body = JSON.parse(rawBody) as { entry?: Array<{ id: string; changes?: Array<{
      value?: {
        metadata?: { phone_number_id?: string };
        statuses?: Array<{ id: string; recipient_id: string; biz_opaque_callback_data: string; errors?: Array<{ code: number }> }>;
      };
    }> }> };
    return body.entry?.some((entry) => entry.id === receipt.address.businessAccountId && entry.changes?.some(({ value }) =>
      value?.metadata?.phone_number_id === receipt.address.phoneNumberId && value.statuses?.some((status) =>
        status.id === receipt.providerReference && status.recipient_id === receipt.recipient
        && status.biz_opaque_callback_data === receipt.callbackData && status.errors?.some((error) => error.code === 131050)))) === true;
  } catch {
    return false;
  }
}
