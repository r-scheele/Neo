import { chatPhoto } from "../commerce/chat-photo";
import { answerAdminSignIn } from "../commerce/admin-chat-sign-in";
import { recordReplyCost, settleReplyCost } from "./costs/whatsapp-pricing";
import { reminderFallbackText } from "../../../../whatsapp/neo-commerce/src/task-conversation";
import { verifiedPrivateHomesRoute } from "../../../../whatsapp/neo-commerce/src/private-turn";
import { applyNotificationIngressForEvent, applyVerifiedNotificationIngress, notificationIngressAlongside, verifiedNotificationIngress, withLegacyNotificationPolicy, type VerifiedNotificationIngress } from "./notifications/preferences";
import { claimRetentionSend, isCheckoutReminder, receiveVerifiedRetentionStatuses, releaseRetentionSend, retentionCallbackData, retentionSendUnproven } from "./retention-notifications";
import { receiveVerifiedNotificationStatuses } from "./notifications/whatsapp";
import { recordNotificationQueueFailure } from "./notifications/dispatch";
import { isNotificationTap, isStaffOwnedConversation, resolveNotificationTap } from "./notifications/taps";
import type { DeclaredFlow } from "./presentation/flow-selection";
import { publishedCommerceFlowIds } from "./published-commerce-flows";
import { createHash, randomUUID } from "node:crypto";

import { NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, registrationAcceptanceReceipts, sanitizeNeoRegistrationInbound } from "../../../../whatsapp/neo-registration/src/registration";

import type { AuditActor } from "./audit";
import { operationErrorMetadata } from "../neo-core/operation-telemetry";
import { authorizeClosedBetaInbound, prepareClosedBetaInbound, type ClosedBetaPolicy } from "./closed-beta";
import { COMMERCE_CONVERSATION_DOMAIN_REGISTRATION } from "../commerce/commerce-conversation-domain";
import { bindReservedConnection, type AppDatabase } from "./db";
import { hasNeoSandboxBilling, NeoBillingEntitlementError } from "../neo-core/workspace-billing";
import { FIRECRAWL_DOMAIN, registerFirecrawlQueue } from "../neo-core/firecrawl-reads";
import { requireWhatsAppMessageAllowance } from "./whatsapp-message-allowance";
import type { AppEnv, RuntimeEnv } from "./env";
import type { CommerceSupplyOrchestrator } from "../commerce/commerce-supply";
import { isErasedPhone } from "./domain";
import { HOMES_DOMAIN_MODULE } from "../homes/homes-domain";
import { processHomesRewardPaymentInbox } from "../homes/homes-mover-payments";
import { homesRewardEvidenceFromRecords } from "../homes/homes-mover-evidence";
import { processHomesConversation } from "../../../../whatsapp/neo-homes/src/homes-conversation";
import { homesNativeMediaAllowed, refreshHomesNativeMediaUrl } from "../homes/homes-native-media";
import { homesReply } from "../../../../whatsapp/neo-homes/src/homes-replies";
import { HOMES_MOBILE_DEFAULT_TENANT_ID } from "../homes/homes-mobile-auth";
import { deliverHomesMobileAuthCommand, type HomesMobileAuthDeliveryPayload } from "../homes/homes-mobile-auth-delivery";
import { deliverHomesDomainNotification } from "../../../../whatsapp/neo-homes/src/homes-notifications";
import { retireShownHomesOffer } from "../../../../whatsapp/neo-homes/src/homes-offers";
import { type HomesDomainNotificationCommandPayload } from "../homes/homes-matching";
import { completeMerchantNinVerification, type NinVerificationProvider } from "./nin-verification";
import type { UploadStorage } from "./uploads";
import { HOMES_ACCESS_STANDARD_ALERT_DELAY_MINUTES } from "../homes/mobile-access-passes/access-pass-entitlements";
import { AmbiguousProviderError, DeferredCommandError, homesMatchAlertSend, HomesMatchAlertNotSentError, isHomesMatchAlert, ProviderResponseError, TransientProviderError, enqueueOutboxCommand, getOutboxCommand, inboxEventPrivacyErased, isAmbiguousProviderFailure, isSentOnce, isRetryableDurablePreDispatchDatabaseError, isRetryablePostgresError, receiveInboxEvent, resolveOutboxReconciliation, REPLY_PRIORITY, refuseSecondSend, singleSendStarted, startSingleSend, type DeliveryMode, type InboxEvent, type OutboxCommand } from "./durable-queue";
import { deliverPaymentInitializationCommand, recoverPaymentInitializationCommand, type PaymentInitializeCommandPayload, type PaymentProvider, type PaymentProviderInitiation, type PaymentWebhookEvent } from "./payments";
import { deliverPaymentRefundCommand, processPaymentAdjustmentInboxEvent, type PaymentRefundCommandPayload } from "../commerce/payment-adjustments";
import { withoutErasedPayer, type PaymentAdjustmentWebhookEvent, type PaymentProviderEvent } from "./payments";
import { closeCancelledPayoutCommand, deliverPayoutTransferCommand, type PayoutTransferCommandPayload } from "./payout-execution";
import { processPayoutCallbackEvent } from "./payout-reconciliation";
import { disabledPayoutProvider, type PayoutProvider, type PayoutTransferProviderEvent } from "./payout-provider";
import { deliverShipmentBookingCommand, deliverShipmentQuoteCommand, processTrackingWebhookEvent, recoverShipmentBookingCommand, type LogisticsBookCommandPayload, type LogisticsProvider, type LogisticsQuoteCommandPayload, type LogisticsShipmentBooking, type LogisticsTrackingWebhookEvent } from "./shipments";
import {
  createDomainQueueDirectory,
  defineDomainQueueRegistration,
  dispatchDomainInbox,
  dispatchDomainOutbox,
  type DomainQueueRegistration,
} from "./platform/domain-queue";
import { createPlatformCompositionRoot, defineDomainModule, executePlatformTurn } from "./platform/domain-module";
import type { ChannelRoute, ChannelRouteDirectory } from "./platform/channel-routing";
import { type PersonalShoppingOptions, ingestWhatsAppWebhook, ensureWhatsAppShipmentMilestone, processWhatsAppPaymentEvent } from "../../../../whatsapp/neo-commerce/src/commerce-conversation";
import { ProviderCertificationRequiredError } from "./provider-certification";
import { isBoundControlId, typedLabel } from "../../../../whatsapp/neo-commerce/src/commerce-bound-choices";
import type { ChatMetadata } from "./commerce-conversation-contracts";
import { normalizeLabel } from "./presentation";
import { isDirectMetaText, isMetaWhatsAppNonMessageWebhook, metaWhatsAppChannelAddress, metaWhatsAppEnvelopeAddresses, metaWhatsAppPricingEvidence, metaWhatsAppStatusReceipts, redactSensitiveIdentityEvent, type MetaWhatsAppStatusReceipt, StagingWhatsAppDispatchError } from "./whatsapp-provider";
import { databaseUnavailable, recordHomesMatchAlertDelivered, type HomesMatchAlertCommandPayload } from "../homes/homes-matching";
import { homesMatchAlertReceiptKey, homesMatchAlertRefused, homesMatchAlertTaken, receiveHomesMatchAlertReceipts, settleHomesMatchAlert, startHomesMatchAlertSend } from "../homes/homes-match-alert-delivery";
import { type CatalogueAiProvider, type ConversationPlanner } from "./commerce-conversation-contracts";
import type { WebLookupProvider } from "./conversation-web-lookup";
import { type WhatsAppInboundWebhookEvent, type WhatsAppOutboundMessage, type WhatsAppOutboundDelivery, type WhatsAppProvider } from "./whatsapp-contracts";
import { assertInboundEventNotErased, canonicalParticipantPhoneKeyOf, InboundMessageErasedError, withCanonicalParticipantLock } from "./identity";
import { resolveWhatsAppNumberRoute } from "./whatsapp-routing";
import { notificationTapHandlers } from "./notifications/taps";
import { jobReportTapReply } from "../../../../whatsapp/neo-commerce/src/job-report-presentation";

export type WhatsAppSendCommandPayload = {
  chatSessionId?: string;
  sourceEventId?: string;
  routeId?: string;
  message: WhatsAppOutboundMessage;
  failureFallback?: WhatsAppOutboundMessage;
};

export class WebhookReceiptError extends Error {
  constructor(readonly status: 400 | 401 | 503, message: string) { super(message); this.name = "WebhookReceiptError"; }
}

class UnregisteredWhatsAppNumberError extends WebhookReceiptError {
  constructor() { super(400, "WhatsApp receiving number is not registered for this environment."); }
}

export type PersonalShoppingRuntime = Omit<PersonalShoppingOptions, "itemAlertsAvailable" | "priceAlertsAvailable"> & {
  priceAlertsAvailable?: (route: ChannelRoute, phone: string) => boolean | Promise<boolean>;
  itemAlertsAvailable?: (route: ChannelRoute, phone: string) => boolean | Promise<boolean>;
};

export type RuntimeWorkerDependencies = PersonalShoppingRuntime & {
  whatsappProvider: WhatsAppProvider;
  paymentProvider: PaymentProvider;
  logisticsProvider: LogisticsProvider;
  conversationPlanner: ConversationPlanner;
  applicationRelease?: string;
  aiProvider?: CatalogueAiProvider;
  whatsappDeliveryMode: DeliveryMode;
  paymentDeliveryMode: DeliveryMode;
  logisticsDeliveryMode: DeliveryMode;
  appUrl?: string;
  metaCatalogId?: string;
  addressFlowId?: string;
  paymentFlowId?: string;
  buyerCheckoutFlowId?: string;
  buyerCheckoutFlowEnabled?: boolean;
  sellerCatalogImportEnabled?: boolean;
  verificationFlowId?: string;
  /** Where each configured Flow is published. Omit to send the configured ids on every route. */
  publishedFlows?: readonly DeclaredFlow[];
  identityHashSecret?: string;
  ninVerificationProvider?: NinVerificationProvider;
  uploadStorage?: UploadStorage;
  payoutProvider?: PayoutProvider;
  payoutTransfersEnabled?: boolean;
  paymentRefundsEnabled?: boolean;
  payoutEncryptionSecret?: string;
  automatedCommerceWritesEnabled: boolean;
  commerceEnabled?: boolean;
  webLookupEnabled?: boolean;
  assistantToolsEnabled?: boolean;
  webLookupProvider?: WebLookupProvider;
  stagingCommerceEnv?: RuntimeEnv;
  assistantDialoguePolicyEnabled?: boolean;
  assistantGroundedResponseEnabled?: boolean;
  retentionSellerAttentionEnabled?: boolean;
  retentionPostPurchaseEnabled?: boolean;
  retentionReorderEnabled?: boolean;
  retentionSavedIntentsEnabled?: boolean;
  retentionAlertsEnabled?: boolean;
  saleImages?: Parameters<typeof chatPhoto>[1];
  ownerEntry?: (route: { tenantId: string; routeId: string }) => Promise<string | undefined>;
  savedRequestsEnabled?: boolean;
  retentionPersonalizationEnabled?: boolean;
  supplyOrchestrator?: CommerceSupplyOrchestrator;
  supplyComparisonEnabled?: boolean;
  closedBeta?: ClosedBetaPolicy;
  homesEnabled?: boolean;
  homesSupplyEnabled?: boolean;
  homesDemandEnabled?: boolean;
  homesMatchingEnabled?: boolean;
  homesUrgencyAccessEnabled?: boolean;
  homesClosedBeta?: ClosedBetaPolicy;
  whatsappProvidersByRouteId?: ReadonlyMap<string, WhatsAppProvider>;
  domainQueueRegistrations?: DomainQueueRegistration[];
  homesMobileAuth?: { env: RuntimeEnv; route?: ChannelRoute };
  /** The default WhatsApp number, which staff sign-in links are sent from. */
  signInPhoneNumberId?: string;
};

/**
 * An answer to somebody who just wrote moves ahead of standard work, unless an older message to the same person
 * is already waiting: then it queues behind that one, so the chat keeps its order.
 */
async function replyPriority(db: AppDatabase, phoneNumber: string): Promise<number | undefined> {
  const key = canonicalParticipantPhoneKeyOf(phoneNumber);
  if (!key) return undefined;
  // Only messages count: a payment or delivery job for the same person is not part of the chat. Most payloads carry
  // the number. Introductions, notifications and programme messages name the person by ID.
  const waiting = await db.queryOne(
    `SELECT 1 FROM outbox_commands command
     WHERE (command.status IN ('retry', 'processing') OR (command.status = 'pending' AND command.next_attempt_at <= $1)) AND command.priority > $2
       AND ((command.command_type IN ('whatsapp_send', 'domain_notification') AND strpos(command.canonical_payload_json, $3) > 0)
         OR (command.command_type = 'domain_notification' AND command.canonical_payload_json LIKE ANY (ARRAY(
           SELECT '%' || person.id || '%' FROM homes_participants person WHERE canonical_participant_phone_key(person.canonical_phone) = $4)))
         OR (command.command_type = 'neo_notification' AND EXISTS (SELECT 1 FROM neo_notification_deliveries delivery
           JOIN users person ON person.id = delivery.participant_id
           WHERE delivery.outbox_id = command.id AND canonical_participant_phone_key(person.phone_number) = $4))
         OR (command.command_type = 'neo_application_message' AND EXISTS (SELECT 1 FROM neo_application_messages message
           JOIN users person ON person.id = message.recipient_user_id
           WHERE message.outbox_id = command.id AND canonical_participant_phone_key(person.phone_number) = $4)))
     LIMIT 1`,
    [new Date().toISOString(), REPLY_PRIORITY, key.slice(-10), key],
  );
  return waiting ? undefined : REPLY_PRIORITY;
}

export function createOutboxWhatsAppProvider(
  db: AppDatabase,
  provider: WhatsAppProvider,
  context: {
    sourceEventId: string; aggregateId: string; traceId: string; tenantId?: string; domain?: string; commandContractVersion?: string;
    /** The person whose message is being answered. Only sends to this number are replies. */
    replyTo?: string;
  },
): WhatsAppProvider {
  let sequence = 0;
  return {
    name: provider.name,
    verifyWebhookSignature: provider.verifyWebhookSignature.bind(provider),
    parseInboundWebhook: provider.parseInboundWebhook.bind(provider),
    downloadMedia: provider.downloadMedia ? provider.downloadMedia.bind(provider) : undefined,
    async sendMessage(message) {
      const orderingSequence = sequence++;
      const { deliveryFailureFallback, alongsideEventId, ...deliveryMessage } = message;
      const { command } = await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
        tenantId: context.tenantId,
        domain: context.domain,
        commandContractVersion: context.commandContractVersion,
        commandType: "whatsapp_send",
        aggregateType: "conversation",
        aggregateId: context.aggregateId,
        payload: {
          message: deliveryMessage,
          sourceEventId: alongsideEventId ?? context.sourceEventId,
          ...(message.channelAddress?.routeId ? { routeId: message.channelAddress.routeId } : {}),
          ...(deliveryFailureFallback ? {
            failureFallback: {
              ...deliveryFailureFallback,
              toPhoneNumber: message.toPhoneNumber,
              ...(message.channelAddress ? { channelAddress: message.channelAddress } : {}),
            },
          } : {}),
        },
        idempotencyKey: `${context.sourceEventId}:whatsapp_response:${orderingSequence}`,
        orderingSequence,
        priority: context.replyTo === message.toPhoneNumber ? await replyPriority(db, message.toPhoneNumber) : undefined,
        provider: provider.name,
        traceId: context.traceId,
      });
      return {
        providerMessageId: `outbox:${command.id}`,
        rawPayload: { queued: true, commandId: command.id, idempotencyKey: command.idempotencyKey },
      };
    },
  };
}

export function createRoutedWhatsAppProvider(
  provider: WhatsAppProvider,
  channelAddress: NonNullable<WhatsAppInboundWebhookEvent["channelAddress"]>,
  routeId?: string,
): WhatsAppProvider {
  return {
    name: provider.name,
    verifyWebhookSignature: provider.verifyWebhookSignature.bind(provider),
    parseInboundWebhook: provider.parseInboundWebhook.bind(provider),
    downloadMedia: provider.downloadMedia ? provider.downloadMedia.bind(provider) : undefined,
    sendMessage(message) {
      return provider.sendMessage({ ...message, channelAddress: { ...channelAddress, ...(routeId ? { routeId } : {}) } });
    },
  };
}

export async function deliverWhatsAppOutboxCommand(
  db: AppDatabase,
  command: OutboxCommand<WhatsAppSendCommandPayload>,
  provider: WhatsAppProvider,
  homesMediaSecret?: string,
): Promise<{ providerReference: string; response?: unknown }> {
  if (command.provider !== provider.name) throw new Error(`WhatsApp command provider ${command.provider} is not configured.`);
  const queuedReference = `outbox:${command.id}`;
  const alreadyDelivered = await db.queryOne<{ provider_message_id: string; raw_payload: string | null }>(
    "SELECT provider_message_id, raw_payload FROM message_events WHERE direction = 'outbound' AND provider_message_id <> $1 AND raw_payload LIKE $2 LIMIT 1",
    [queuedReference, `%\"commandId\":\"${command.id}\"%`],
  );
  if (alreadyDelivered) return { providerReference: alreadyDelivered.provider_message_id, response: alreadyDelivered.raw_payload ? JSON.parse(alreadyDelivered.raw_payload) : undefined };

  // The recipient's data was erased, so nobody is left to write to. Erasure empties a command that was already queued and marks its key.
  const wasEmptied = !command.payload.message && isErasedPhone(command.idempotencyKey);
  if (wasEmptied || isErasedPhone(command.payload.message.toPhoneNumber)) return { providerReference: `cancelled:${command.id}`, response: { reasonCode: "recipient_erased" } };

  let homesMediaUrl: string | undefined;
  if (command.domain === "homes" && command.payload.message.mediaUrl) {
    try {
      homesMediaUrl = homesMediaSecret && command.payload.routeId ? await refreshHomesNativeMediaUrl(db, new URL(command.payload.message.mediaUrl), homesMediaSecret, command.payload.message.toPhoneNumber, command.payload.routeId) : undefined;
    } catch { homesMediaUrl = undefined; }
    if (!homesMediaUrl) {
      await db.execute("UPDATE homes_media_dispatches SET status='failed' WHERE tenant_id=$1 AND source_event_id=$2 AND status='prepared'", [command.tenantId, command.payload.sourceEventId]);
      const providerReference = `superseded:${command.id}`;
      const response = { superseded: true, reason: "homes_media_no_longer_permitted", sourceEventId: command.payload.sourceEventId };
      await db.execute("UPDATE message_events SET provider_message_id=$1,raw_payload=$2 WHERE direction='outbound' AND provider_message_id=$3", [providerReference, JSON.stringify({ ...response, commandId: command.id, idempotencyKey: command.idempotencyKey }), queuedReference]);
      return { providerReference, response };
    }
  }

  const replacement = isSentOnce(command);
  refuseSecondSend(command);

  // A replayed reply that already has a Flow fallback or a text copy stays unsent, so the customer is not told twice.
  const replaced = command.payload.message.interactive && await db.queryOne(
    "SELECT id FROM outbox_commands WHERE idempotency_key IN ($1, $2)",
    [`${command.idempotencyKey}:flow_failure_fallback`, `${command.idempotencyKey}:text_fallback`]);
  if (replaced || await isSupersededConversationReply(db, command, queuedReference)) {
    const providerReference = `superseded:${command.id}`;
    const response = { superseded: true, sourceEventId: command.payload.sourceEventId };
    await db.execute(
      `UPDATE message_events SET provider_message_id = $1, raw_payload = $2
       WHERE direction = 'outbound' AND provider_message_id = $3`,
      [providerReference, JSON.stringify({ ...response, commandId: command.id, idempotencyKey: command.idempotencyKey }), queuedReference],
    );
    return { providerReference, response };
  }

  try {
    await requireWhatsAppMessageAllowance(db, command);
  } catch (error) {
    if (error instanceof NeoBillingEntitlementError && homesMediaUrl) {
      try {
        await db.execute("UPDATE homes_media_dispatches SET status='failed' WHERE tenant_id=$1 AND source_event_id=$2 AND status='prepared'", [command.tenantId, command.payload.sourceEventId]);
      } catch (settlementError) {
        if (isRetryablePostgresError(settlementError)) throw new TransientProviderError("Homes media quota denial needs a retry.");
        throw settlementError;
      }
    }
    throw error;
  }

  let retentionToken: string | undefined;
  if (command.aggregateType === "retention_notification") {
    let unproven = false;
    let reasonCode = "no_longer_wanted";
    const blocked = await withLegacyNotificationPolicy(db, command.aggregateId, async (tx, optedOut) => {
      // Command before delivery, the order STOP and receipts also take.
      await tx.queryOne("SELECT id FROM outbox_commands WHERE id = $1 FOR UPDATE", [command.id]);
      const current = await getOutboxCommand(tx, command.id);
      if (current.status !== "processing") return true;
      if (await isCheckoutReminder(tx, command.id)) {
        if (!optedOut) return false;
        reasonCode = "opted_out";
      } else {
        retentionToken = optedOut ? undefined : await claimRetentionSend(tx, command);
        if (retentionToken) return false;
        // Cancelling would lose the unknown outcome. It goes to reconciliation instead, without another send.
        if (await retentionSendUnproven(tx, command.id)) { unproven = true; return false; }
      }
      await tx.execute(
        `UPDATE outbox_commands SET status = 'cancelled', error_type = 'NotificationOptOut',
           lease_owner = NULL, lease_expires_at = NULL, updated_at = $2 WHERE id = $1 AND status = 'processing'`,
        [command.id, new Date().toISOString()],
      );
      return true;
    }).catch(() => { throw new TransientProviderError("Retention notification policy requires a retry."); });
    if (blocked) return { providerReference: `cancelled:${command.id}`, response: { reasonCode } };
    if (unproven) throw new AmbiguousProviderError("An earlier saved search alert attempt has no proved outcome.");
  }

  if (replacement) await startSingleSend(db, command);

  let delivery;
  try {
    delivery = await provider.sendMessage({
      ...command.payload.message,
      ...(homesMediaUrl ? { mediaUrl: homesMediaUrl } : {}),
      commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10_000, traceId: command.traceId,
        ...(retentionToken ? { statusCallbackData: retentionCallbackData(retentionToken) } : {}) },
    });
  } catch (error) {
    // A saved search alert retries only after an explicit 4xx rejection (408 is a timeout). Every other failure
    // waits for reconciliation, so it is never resent on its own and its outcome can still be recorded.
    if (retentionToken) {
      if (!(error instanceof ProviderResponseError && error.status !== undefined
        && error.status >= 400 && error.status < 500 && error.status !== 408)) {
        throw new AmbiguousProviderError(error instanceof Error ? error.message : "WhatsApp delivery outcome is unknown.");
      }
      await releaseRetentionSend(db, command.id, retentionToken);
    }
    // For a fallback, only a refusal proves nothing was taken. A reply that cannot be read, such as a 200 without a
    // message id, may follow an accepted message.
    const refused = error instanceof TransientProviderError || error instanceof ProviderCertificationRequiredError
      || (error instanceof ProviderResponseError && error.status !== undefined && error.status >= 400 && error.status !== 408);
    if (replacement && !refused) {
      throw new AmbiguousProviderError(error instanceof Error ? error.message : "WhatsApp delivery outcome is unknown.");
    }
    if (error instanceof ProviderResponseError) throw error;
    if (isAmbiguousProviderFailure(error)) {
      throw new AmbiguousProviderError(error instanceof Error ? error.message : "WhatsApp delivery outcome is unknown.");
    }
    throw error;
  }
  try {
    await persistWhatsAppOutboxDelivery(db, command, provider.name, delivery);
    if (command.domain === "homes" && command.payload.message.mediaUrl) await db.execute("UPDATE homes_media_dispatches SET status='accepted' WHERE tenant_id=$1 AND source_event_id=$2 AND status='prepared'", [command.tenantId, command.payload.sourceEventId]);
  } catch (error) {
    await recordReplyLine(db, command, delivery.providerMessageId);
    throw new AmbiguousProviderError(error instanceof Error ? error.message : "WhatsApp send succeeded but local persistence failed.", delivery.providerMessageId, delivery.rawPayload ?? delivery);
  }
  // Measured only after the delivery is saved, so bookkeeping never widens the window in which it could be lost.
  await recordReplyLine(db, command, delivery.providerMessageId);
  return { providerReference: delivery.providerMessageId, response: delivery.rawPayload ?? delivery };
}

/** Measures an accepted free-form reply. Bookkeeping must never fail, delay for long or repeat the send. */
async function recordReplyLine(db: AppDatabase, command: OutboxCommand<WhatsAppSendCommandPayload>, providerReference: string) {
  const { message, routeId, sourceEventId } = command.payload;
  if (command.provider !== "meta" || !routeId || !sourceEventId || message.messageType === "template") return;
  // Each step holds cost locks only briefly and gives up rather than delaying the reply queue.
  const bounded = <T>(work: (tx: AppDatabase) => Promise<T>) => db.transaction(async (tx) => {
    await tx.execute("SET LOCAL lock_timeout = '500ms'");
    return work(tx);
  });
  try {
    const line = await bounded((tx) => recordReplyCost(tx, { commandId: command.id, attempt: command.attempts,
      sourceEventId, routeId, providerReference, toPhoneNumber: message.toPhoneNumber, occurredAt: new Date() }));
    // Pricing may already be stored. Without the billing time zone here, only a free message settles now.
    if (line) await bounded((tx) => settleReplyCost(tx, line.route, line.referenceHash));
  } catch (error) {
    console.warn("whatsapp.reply_cost.unrecorded", operationErrorMetadata(error));
  }
}

const HOMES_MATCH_QUOTA_SETTLEMENT = "homes_match_alert_quota_settlement";
const HOMES_MATCH_QUOTA_SETTLEMENT_JSON = JSON.stringify(HOMES_MATCH_QUOTA_SETTLEMENT);

class HomesMatchAlertQuotaDenied extends Error {}

async function settleHomesMatchAlertQuotaDenial(db: AppDatabase, command: OutboxCommand, alertId: string) {
  try {
    await db.execute(
      `UPDATE homes_match_alerts SET status='suppressed',error_code='billing_entitlement_denied',updated_at=$1
       WHERE tenant_id=$2 AND id=$3 AND outbox_command_id=$4 AND status='pending'`,
      [new Date().toISOString(), command.tenantId, alertId, command.id],
    );
  } catch (error) {
    if (!isRetryablePostgresError(error) && !databaseUnavailable(error)) throw error;
    // Quota already denied the send. Retry only the settlement, even after renewal.
    throw new DeferredCommandError(new Date(Date.now() + 5000).toISOString(),
      "Homes match alert quota denial needs a retry.", HOMES_MATCH_QUOTA_SETTLEMENT);
  }
  return { providerReference: `homes-alert:${alertId}:suppressed` };
}

const HOMES_ALLOWANCE_WAIT_MS = 15 * 60_000;
type HomesAllowanceWait = { limitMs: number; blockedUntil: Map<string, number>; blocked?: Error };

/**
 * Binds the allowance check that runs just before a Homes notification is sent. Nothing has been sent yet, so a
 * blocked, lost or restarting database waits without using an attempt. After `wait.limitMs` it uses the normal attempts.
 * One blocked try makes the workspace's other alerts wait too, whatever their age, so they do not each hold a worker
 * lane for seconds. Each kind of notification sends one message; one that sends more could repeat the first here.
 */
function bindHomesAllowance(command: OutboxCommand, wait: HomesAllowanceWait, check: () => Promise<void>): () => Promise<void> {
  const bound = bindReservedConnection(check);
  return async () => {
    const until = wait.blockedUntil.get(command.tenantId) ?? 0;
    if (until > Date.now()) {
      throw wait.blocked = new DeferredCommandError(new Date(until).toISOString(), "Homes message allowance is blocked.");
    }
    try {
      await bound();
      wait.blockedUntil.delete(command.tenantId);
    }
    catch (error) {
      // Releasing a lost delivery connection can replace the quota error. Keep the decision for this command.
      if (error instanceof HomesMatchAlertQuotaDenied) throw wait.blocked = error;
      const restarting = /^57P0[23]$/.test((error as { code?: string } | null)?.code ?? "");
      if (!restarting && !(error instanceof TransientProviderError) && !isRetryableDurablePreDispatchDatabaseError(error)) throw error;
      const now = Date.now();
      for (const [tenantId, end] of wait.blockedUntil) if (end <= now) wait.blockedUntil.delete(tenantId);
      wait.blockedUntil.set(command.tenantId, now + 30_000);
      wait.blocked = now - Date.parse(command.createdAt) < wait.limitMs
        ? new DeferredCommandError(new Date(now + 30_000).toISOString(), "Homes message allowance is blocked.")
        : new TransientProviderError("Homes message allowance needs a retry.");
      throw wait.blocked;
    }
  };
}

/**
 * Sends a Homes notice at most once. The mark is saved after the allowance and the send guard, outside the delivery's
 * transaction, so it stays when that transaction is lost. `failure` says what an error of the delivery means for the send.
 */
function sendHomesNoticeOnce(db: AppDatabase, command: OutboxCommand, provider: WhatsAppProvider, requireAllowance: () => Promise<void>, receiptKey?: string) {
  // In a transaction, because only that is ended on the reserved connection when its time is up.
  const mark = bindReservedConnection(() => db.transaction((tx) => startSingleSend(tx, command)));
  let step: "before" | "marked" | "sending" | "refused" = "before";
  let reference: string | undefined;
  let refusal: unknown;
  let sent: WhatsAppOutboundDelivery | undefined;
  const prepareMessageSend = async (message: WhatsAppOutboundMessage) => {
    const tracked = receiptKey ? { ...message, commandContext: { ...message.commandContext!, statusCallbackData: receiptKey } } : message;
    if (!receiptKey) await requireAllowance();
    const send = await provider.prepareMessageSend?.(tracked) ?? (() => provider.sendMessage(tracked));
    if (receiptKey) await requireAllowance();
    step = "marked";
    if (!receiptKey) await mark();
    return async () => {
      step = "sending";
      try {
        const delivery = await send();
        sent = delivery;
        reference = delivery.providerMessageId;
        return delivery;
      } catch (error) {
        // Only these prove that Meta did not take it. 408 is a timeout, and `sendOnce` reports a 421 as unknown.
        if (error instanceof TransientProviderError || (error instanceof ProviderResponseError
          && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408)) {
          step = "refused";
          refusal = error;
        }
        throw error;
      }
    };
  };
  return {
    provider: { ...provider, prepareMessageSend, async sendMessage(message: WhatsAppOutboundMessage) { return await (await prepareMessageSend(message))(); } },
    outcome: () => ({ sent, sending: step === "sending" || step === "refused" }),
    failure(error: unknown): unknown {
      if (step === "before") return error;
      if (step === "refused") return refusal;
      if (step === "marked") return new TransientProviderError("Homes notice needs a retry. Nothing was sent.");
      return new AmbiguousProviderError("The outcome of this Homes notice is unknown.",
        reference ?? (error instanceof AmbiguousProviderError ? error.providerReference : undefined));
    },
  };
}

/** Counts the message and stores, in the same transaction, that it is about to be sent. */
async function requireHomesMatchAlertAllowance(db: AppDatabase, command: OutboxCommand, receiptKey: string): Promise<void> {
  let quotaDenied = false;
  try {
    await db.transaction(async tx => {
      // Check the stored decision in case this worker claimed before another worker saved it.
      const row = await tx.queryOne<{ response_json: string | null }>(
        `SELECT response_json FROM outbox_commands
         WHERE id=$1 AND tenant_id=$2 AND domain='homes' AND command_type='domain_notification' AND status='processing'
           AND lease_owner=$3 AND lease_expires_at=$4 FOR UPDATE`,
        // A worker that stood still can find that another one has taken over. Only one of them may send.
        [command.id, command.tenantId, command.leaseOwner, command.leaseExpiresAt],
      );
      if (!row) throw new Error("Homes match alert command is not processing in this tenant.");
      if (row.response_json === HOMES_MATCH_QUOTA_SETTLEMENT_JSON) {
        quotaDenied = true;
        return;
      }
      const earlier = homesMatchAlertSend({ ...command, response: row.response_json === null ? undefined : JSON.parse(row.response_json) as unknown });
      // The receipt of an earlier attempt arrived after this one was claimed.
      if (homesMatchAlertTaken(earlier)) throw new AmbiguousProviderError("WhatsApp already took this match alert.");
      try {
        await requireWhatsAppMessageAllowance(tx, command);
      } catch (error) {
        if (!(error instanceof NeoBillingEntitlementError)) throw error;
        quotaDenied = true;
        await tx.execute("UPDATE outbox_commands SET response_json=$1 WHERE id=$2", [HOMES_MATCH_QUOTA_SETTLEMENT_JSON, command.id]);
        return;
      }
      await tx.execute("UPDATE outbox_commands SET response_json=$1 WHERE id=$2", [JSON.stringify(startHomesMatchAlertSend(earlier, receiptKey)), command.id]);
    });
  } catch (error) {
    if (!isRetryableDurablePreDispatchDatabaseError(error) && !databaseUnavailable(error)) throw error;
    if (!quotaDenied) throw new HomesMatchAlertNotSentError("Homes match alert allowance needs a retry.");
    // The marker write rolled back. Still settle the known denial through the alert path.
  }
  if (quotaDenied) throw new HomesMatchAlertQuotaDenied();
}

/** Meta's codes for a message it will not take in this shape: 400 with one of these means nothing was sent. */
const UNSUPPORTED_MESSAGE_CODES = new Set([100, 131008, 131009, 131051]);

/**
 * The same reply as plain text, for buttons, a list or a link that the provider rejected. It performs no action.
 * Only choices that work when typed are listed: a bound control of the chat's current offer, by its label, or a
 * control whose title is its id, which typing sends exactly as a tap would.
 */
async function textReplyFallback(db: AppDatabase, command: OutboxCommand<WhatsAppSendCommandPayload>, error: ProviderResponseError): Promise<WhatsAppOutboundMessage | undefined> {
  const { message, sourceEventId } = command.payload;
  const interactive = message?.interactive;
  const code = (error.response as { error?: { code?: unknown } } | undefined)?.error?.code;
  if (command.aggregateType !== "conversation" || !sourceEventId || error.status !== 400
    || !UNSUPPORTED_MESSAGE_CODES.has(code as number)
    || (interactive?.type !== "button" && interactive?.type !== "list" && interactive?.type !== "cta_url")) return;

  const controls = interactive.type === "button" ? interactive.buttons
    : interactive.type === "list" ? interactive.sections.flatMap(section => section.rows) : [];
  if (controls.some(control => control.id.startsWith("rt:"))) {
    const body = await reminderFallbackText(db, command.tenantId, message.channelAddress?.routeId,
      message.toPhoneNumber, interactive.body, controls);
    return { toPhoneNumber: message.toPhoneNumber, channelAddress: message.channelAddress, messageType: "text", body };
  }
  const shown = await db.queryOne<{ id: string; metadata_json: string | null }>(
    `SELECT message.id, session.metadata_json FROM message_events message
     JOIN chat_sessions session ON session.id = message.chat_session_id
     WHERE message.direction = 'outbound' AND message.provider_message_id = $1`, [`outbox:${command.id}`],
  );
  const presentation = shown?.metadata_json ? (JSON.parse(shown.metadata_json) as ChatMetadata).presentation : undefined;
  const offer = presentation && presentation.choiceMessageId === shown!.id ? presentation.choiceOffer : undefined;
  let listed = 0;
  let total = 0;
  const line = ({ id, title, description }: { id: string; title: string; description?: string }) => {
    total += 1;
    const typed = isBoundControlId(id) ? offer && typedLabel(offer, id) : normalizeLabel(id) === normalizeLabel(title) ? title : undefined;
    if (!typed) return [];
    listed += 1;
    // A numbered row is chosen by its number, which is not its title.
    return [`- ${title}${description ? `: ${description}` : ""}${normalizeLabel(typed) === normalizeLabel(title) ? "" : ` (reply ${typed})`}`];
  };
  const choices = interactive.type === "button" ? interactive.buttons.flatMap(line)
    : interactive.type === "list" ? interactive.sections.flatMap((section) => {
      const rows = section.rows.flatMap(line);
      return rows.length && section.title ? [section.title, ...rows] : rows;
    })
    : [];
  const next = interactive.type === "cta_url" ? `${interactive.buttonText}: ${interactive.url}`
    : !listed ? "Those actions need a tap, so tell me in words what you'd like."
      : listed < total ? "To choose, reply as shown. Some actions need a tap and are not listed." : "To choose, reply as shown.";
  const body = [
    "I couldn't show tap options here.",
    interactive.headerText,
    interactive.body,
    choices.length ? ["Options:", ...choices].join("\n") : undefined,
    interactive.footerText,
    next,
  ].filter(Boolean).join("\n\n");
  return { toPhoneNumber: message.toPhoneNumber, ...(message.channelAddress ? { channelAddress: message.channelAddress } : {}),
    messageType: "text", body };
}

async function enqueueWhatsAppFailureFallback(
  db: AppDatabase,
  command: OutboxCommand<WhatsAppSendCommandPayload>,
  error: unknown,
): Promise<void> {
  // A timeout or server error may still have been delivered, so only an explicit client rejection falls back.
  if (!(error instanceof ProviderResponseError) || command.status !== "dead_letter"
    || error.status === undefined || error.status < 400 || error.status >= 500 || error.status === 408) return;
  const flow = command.payload.message?.interactive?.type === "flow";
  const fallback = flow ? command.payload.failureFallback : await textReplyFallback(db, command, error);
  if (!fallback) return;
  const queuedMessage = command.payload.chatSessionId
    ? { chat_session_id: command.payload.chatSessionId }
    : await db.queryOne<{ chat_session_id: string }>(
        "SELECT chat_session_id FROM message_events WHERE direction = 'outbound' AND provider_message_id = $1",
        [`outbox:${command.id}`],
      );
  // A deletion holds the person's lock too, so it either sees the new message or is seen here.
  const exclusively = <T>(action: (transaction: AppDatabase) => Promise<T>) => canonicalParticipantPhoneKeyOf(fallback.toPhoneNumber)
    ? withCanonicalParticipantLock(db, fallback.toPhoneNumber, action) : db.transaction(action);
  await exclusively(async (transaction) => {
    // An account deletion can have taken the rejected reply since. Then nothing may take its place.
    if (await transaction.queryOne("SELECT id FROM outbox_commands WHERE id = $1 AND privacy_erased_at IS NOT NULL", [command.id])) return;
    const { command: replacement } = await enqueueOutboxCommand<WhatsAppSendCommandPayload>(transaction, {
    tenantId: command.tenantId,
    domain: command.domain,
    commandContractVersion: command.commandContractVersion,
    commandType: "whatsapp_send",
    aggregateType: command.aggregateType,
    aggregateId: command.aggregateId,
    payload: {
      message: fallback,
      sourceEventId: command.payload.sourceEventId,
      ...(command.payload.routeId ? { routeId: command.payload.routeId } : {}),
      ...(queuedMessage ? { chatSessionId: queuedMessage.chat_session_id } : {}),
    },
    idempotencyKey: `${command.idempotencyKey}:${flow ? "flow_failure_fallback" : "text_fallback"}`,
    orderingSequence: command.orderingSequence + 1,
    priority: command.priority === REPLY_PRIORITY ? await replyPriority(db, fallback.toPhoneNumber) : undefined,
    provider: command.provider,
    traceId: command.traceId,
    });
    // The fallback takes over the rejected reply's record. A new, newer record would make typed choices look out of date.
    await transaction.execute(
      `UPDATE message_events SET provider_message_id = $1, message_type = $2, body = $3, raw_payload = $4
       WHERE direction = 'outbound' AND provider_message_id = $5`,
      [`outbox:${replacement.id}`, fallback.messageType, fallback.body ?? fallback.interactive?.body ?? null,
        JSON.stringify({ queued: true, commandId: replacement.id, idempotencyKey: replacement.idempotencyKey }), `outbox:${command.id}`],
    );
  });
}

async function isSupersededConversationReply(
  db: AppDatabase,
  command: OutboxCommand<WhatsAppSendCommandPayload>,
  queuedReference: string,
): Promise<boolean> {
  const sourceEventId = command.payload.sourceEventId;
  if (!sourceEventId || command.aggregateType !== "conversation") return false;
  const queuedMessageSession = await db.queryOne<{ latest_processed_event_id: string | null; phone_number: string; conversation_identity: string | null }>(
    `SELECT session.latest_processed_event_id, session.phone_number, session.conversation_identity
     FROM message_events message
     JOIN chat_sessions session ON session.id = message.chat_session_id
     WHERE message.direction = 'outbound' AND message.provider_message_id = $1`,
    [queuedReference],
  );
  const row = queuedMessageSession ?? (command.payload.chatSessionId
    ? await db.queryOne<{ latest_processed_event_id: string | null; phone_number: string; conversation_identity: string | null }>(
        "SELECT latest_processed_event_id, phone_number, conversation_identity FROM chat_sessions WHERE id = $1",
        [command.payload.chatSessionId],
      )
    : undefined);
  if (row && command.aggregateId !== row.phone_number && command.aggregateId !== row.conversation_identity) return false;
  return Boolean(row?.latest_processed_event_id && row.latest_processed_event_id !== sourceEventId);
}

async function persistWhatsAppOutboxDelivery(
  db: AppDatabase,
  command: OutboxCommand<WhatsAppSendCommandPayload>,
  providerName: string,
  delivery: WhatsAppOutboundDelivery,
): Promise<void> {
  const queuedReference = `outbox:${command.id}`;
  await db.transaction(async (transaction) => {
    const rawPayload = JSON.stringify({ ...(objectValue(delivery.rawPayload)), commandId: command.id, idempotencyKey: command.idempotencyKey });
    const updated = await transaction.execute(
      `UPDATE message_events SET provider_message_id = $1, raw_payload = $2
       WHERE direction = 'outbound' AND provider_message_id = $3`,
      [delivery.providerMessageId, rawPayload, queuedReference],
    );
    if (Number(updated.changes) === 0 && command.payload.chatSessionId) {
      const exists = await transaction.queryOne("SELECT id FROM message_events WHERE provider_message_id = $1", [delivery.providerMessageId]);
      if (exists) return;
      const body = command.payload.message.body ?? command.payload.message.interactive?.body ?? null;
      await transaction.execute(
        `INSERT INTO message_events (
          id, chat_session_id, provider, direction, provider_message_id, message_type, body, media_url,
          parsed_intent, ai_response_id, raw_payload, created_at
        ) VALUES ($1, $2, $3, 'outbound', $4, $5, $6, $7, NULL, NULL, $8, $9)`,
        [randomUUID(), command.payload.chatSessionId, providerName, delivery.providerMessageId, command.payload.message.messageType,
          body, command.payload.message.mediaUrl ?? null, rawPayload, new Date().toISOString()],
      );
    }
  });
}

export async function reconcileProviderCommandSucceeded(
  db: AppDatabase,
  id: string,
  input: { providerReference?: string; actor: AuditActor; note: string; now?: string },
) {
  const command = await getOutboxCommand(db, id);
  if (command.status !== "reconciling") throw new Error("Only reconciling outbox commands can be recovered.");
  if (command.commandType === "payout_transfer") {
    throw new Error("Payout transfer reconciliation requires the signed callback and evidence flow in Phase 3B.5.");
  }
  if (command.commandType === "payment_refund") {
    throw new Error("Payment refund reconciliation requires signed adjustment evidence; generic command resolution is disabled.");
  }
  const providerReference = input.providerReference ?? command.providerReference;
  if (!providerReference) throw new Error("Provider reference is required to reconcile a successful command.");
  if (command.commandType === "payment_initialize") {
    const response = requireObject(command.response, "Stored payment response") as PaymentProviderInitiation;
    if (response.providerReference !== providerReference) throw new Error("Payment reconciliation reference does not match the stored provider response.");
    await recoverPaymentInitializationCommand(db, command as OutboxCommand<PaymentInitializeCommandPayload>, response);
  } else if (command.commandType === "logistics_book") {
    const response = requireObject(command.response, "Stored courier response") as LogisticsShipmentBooking;
    if (response.providerReference !== providerReference) throw new Error("Courier reconciliation reference does not match the stored provider response.");
    await recoverShipmentBookingCommand(db, command as OutboxCommand<LogisticsBookCommandPayload>, response);
  } else if (command.commandType === "whatsapp_send") {
    await persistWhatsAppOutboxDelivery(db, command as OutboxCommand<WhatsAppSendCommandPayload>, command.provider,
      { providerMessageId: providerReference, rawPayload: command.response });
  }
  return await resolveOutboxReconciliation(db, id, { outcome: "succeeded", providerReference, actor: input.actor, note: input.note, now: input.now });
}

export function inboxTraceId(event: InboxEvent): string {
  return event.traceId;
}

type WhatsAppCallbackInput = {
  provider: WhatsAppProvider;
  rawBody: string;
  signature?: string;
  traceId?: string;
  now?: string;
  closedBeta?: ClosedBetaPolicy;
  allowMockNotificationRoute?: boolean;
  registrationProgrammes?: Parameters<typeof sanitizeNeoRegistrationInbound>[1];
  prepareSensitiveEvent?: (event: WhatsAppInboundWebhookEvent) => Promise<WhatsAppInboundWebhookEvent>;
  channelRoutes?: ChannelRouteDirectory;
  environment?: AppEnv;
  whatsappAccountTimeZone?: string;
};
type WhatsAppStatusReceiver = (verifiedReceipts: readonly MetaWhatsAppStatusReceipt[]) => Promise<boolean>;
type SignInReceiver = {
  matches(body?: string): boolean;
  receive(event: WhatsAppInboundWebhookEvent & { channelRoute: ChannelRoute }): Promise<void>;
};
type WhatsAppInboxReceipt = Awaited<ReturnType<typeof receiveInboxEvent>>;

export function receiveWhatsAppCallback(db: AppDatabase, input: WhatsAppCallbackInput & { receiveApplicationStatuses: WhatsAppStatusReceiver; signIn?: SignInReceiver }): Promise<WhatsAppInboxReceipt | undefined>;
export function receiveWhatsAppCallback(db: AppDatabase, input: WhatsAppCallbackInput): Promise<WhatsAppInboxReceipt>;
export async function receiveWhatsAppCallback(db: AppDatabase, input: WhatsAppCallbackInput & { receiveApplicationStatuses?: WhatsAppStatusReceiver; signIn?: SignInReceiver }): Promise<WhatsAppInboxReceipt | undefined> {
  if (!input.provider.verifyWebhookSignature(input.rawBody, input.signature)) throw new WebhookReceiptError(401, "Invalid WhatsApp webhook signature.");
  if (input.environment === "staging" || (!input.environment && [...input.channelRoutes?.values() ?? []].some((route) => route.environment === "staging"))) {
    try {
      if (input.environment !== "staging" || !input.channelRoutes) throw new Error();
      if (input.provider.name === "meta") {
        const addresses = metaWhatsAppEnvelopeAddresses(input.rawBody);
        if (!addresses.length) throw new Error();
        for (const channelAddress of addresses) resolveInboundRoute(input.channelRoutes, input.provider.name, "staging", { channelAddress });
      } else {
        resolveInboundRoute(input.channelRoutes, input.provider.name, "staging", input.provider.parseInboundWebhook(input.rawBody));
      }
    } catch {
      throw new WebhookReceiptError(400, "WhatsApp receiving number is not registered for this environment.");
    }
  }
  if (input.provider.name === "meta") {
    const receipts = metaWhatsAppStatusReceipts(input.rawBody);
    const statusEvent = await receiveRegistrationReceipts(db, input, receipts);
    const applicationStatus = await input.receiveApplicationStatuses?.(receipts).catch(() => {
      throw new WebhookReceiptError(503, "WhatsApp delivery receipts could not be recorded.");
    });
    // Stored first so that the notification cost line can read it. Losing it must not fail or repeat a receipt.
    await receivePricingEvidence(db, input).catch((error) => {
      console.warn("whatsapp.pricing_evidence.unrecorded", operationErrorMetadata(error));
    });
    const notificationStatus = await receiveVerifiedNotificationStatuses(
      db, receipts, input.channelRoutes, input.environment, input.now ?? new Date().toISOString(), input.rawBody,
      input.whatsappAccountTimeZone,
    ).catch(() => { throw new WebhookReceiptError(503, "WhatsApp notification receipts could not be recorded."); });
    const retentionStatus = await receiveVerifiedRetentionStatuses(
      db, receipts, input.channelRoutes, input.environment, input.now ?? new Date().toISOString(),
    ).catch(() => { throw new WebhookReceiptError(503, "WhatsApp saved search receipts could not be recorded."); });
    const alertStatus = await receiveHomesMatchAlertReceipts(db, receipts)
      .catch(() => { throw new WebhookReceiptError(503, "WhatsApp match alert receipts could not be recorded."); });
    if (isMetaWhatsAppNonMessageWebhook(input.rawBody)) {
      if (statusEvent || applicationStatus || ((notificationStatus || retentionStatus || alertStatus) && input.receiveApplicationStatuses)) return statusEvent;
      return await receiveIgnoredWhatsAppDelivery(db, input, "non_message_waba_update");
    }
  }
  let events: WhatsAppInboundWebhookEvent[];
  try {
    const provider = input.provider as WhatsAppProvider & {
      parseInboundWebhookBatch?: (rawBody: string) => WhatsAppInboundWebhookEvent[];
    };
    events = provider.parseInboundWebhookBatch?.(input.rawBody) ?? [provider.parseInboundWebhook(input.rawBody)];
  } catch (error) {
    throw new WebhookReceiptError(400, safeMalformedMessage(error, "Malformed signed WhatsApp event."));
  }
  // A batch parser skips what it cannot read. Nothing left is an acknowledged delivery, not a retry.
  if (!events.length) return await receiveIgnoredWhatsAppDelivery(db, input, "no_supported_messages");
  // Each message stands alone. An unregistered number is not ours and is dropped; any other failure
  // is raised after the rest are stored, so redelivery retries it and deduplicates the others.
  let first: WhatsAppInboxReceipt | undefined;
  let consumed = false;
  let failure: unknown;
  let unregistered: UnregisteredWhatsAppNumberError | undefined;
  for (const event of events) {
    try {
      // Never persist a sign-in proof, including malformed or forwarded attempts.
      if (input.signIn && (input.signIn.matches(event.body) || input.signIn.matches(event.buttonText))) {
        const channelRoute = input.channelRoutes && resolveInboundRoute(input.channelRoutes, input.provider.name, input.environment, event);
        if (channelRoute?.domain === "commerce" && input.provider.name === "meta" && isDirectMetaText(event)) {
          try {
            await input.signIn.receive({ ...event, channelRoute });
          } catch {
            throw new WebhookReceiptError(503, "WhatsApp sign-in could not be processed.");
          }
        }
        consumed = true;
        continue;
      }
      const receipt = await receiveVerifiedWhatsAppMessage(db, input, event);
      first ??= receipt;
    } catch (error) {
      if (error instanceof UnregisteredWhatsAppNumberError) unregistered = error;
      else failure ??= error;
    }
  }
  if (failure) throw failure;
  if (!first && !consumed) throw unregistered;
  return first;
}

async function receiveIgnoredWhatsAppDelivery(
  db: AppDatabase, input: WhatsAppCallbackInput, kind: "non_message_waba_update" | "no_supported_messages",
) {
  const route = input.channelRoutes
    ? resolveInboundRoute(input.channelRoutes, input.provider.name, input.environment, { channelAddress: metaWhatsAppChannelAddress(input.rawBody) })
    : undefined;
  return await receiveInboxEvent(db, {
    tenantId: route?.tenantId,
    domain: route?.domain,
    eventContractVersion: route?.eventContractVersion,
    completed: ignoredDeliveryCompletion(route),
    provider: input.provider.name,
    eventType: "whatsapp_status",
    providerEventId: `status:${sha256(input.rawBody)}`,
    conversationKey: route ? `${route.routeId}:status` : "meta:status",
    payload: { ignored: true, kind, ...(route ? { channelRoute: route } : {}) },
    payloadHashSource: input.rawBody,
    traceId: input.traceId,
    now: input.now,
  });
}

/**
 * What the domain's whatsapp_status handler records for a receipt that matched nothing. An unknown domain
 * or event contract stays pending, so the worker still dead-letters it.
 */
function ignoredDeliveryCompletion(route: ChannelRoute | undefined) {
  const domain = route?.domain ?? "commerce";
  const contract = route?.eventContractVersion ?? "neo-commerce-provider-events-v1";
  if (domain === NEO_REGISTRATION_DOMAIN && contract === NEO_REGISTRATION_EVENTS) {
    const outcome = "registration_status_ignored";
    return { outcome, result: { outcome, accepted: 0 } };
  }
  if ((domain === "commerce" && contract === "neo-commerce-provider-events-v1")
    || (domain === "homes" && contract === "neo-homes-provider-events-v1")) {
    return { outcome: "processed", result: { ignored: true } };
  }
}

async function receiveVerifiedWhatsAppMessage(
  db: AppDatabase, input: WhatsAppCallbackInput, verified: WhatsAppInboundWebhookEvent,
) {
  let event = verified;
  let route: ChannelRoute | undefined;
  let notificationIngress: VerifiedNotificationIngress | undefined;
  try {
    if (input.channelRoutes) {
      // The test adapter signs the mock envelope for a configured WhatsApp route.
      const routeProvider = input.allowMockNotificationRoute && input.provider.name === "mock"
        && (input.environment === "local" || input.environment === "test") ? "meta" : input.provider.name;
      route = resolveInboundRoute(input.channelRoutes, routeProvider, input.environment, event);
    }
    if (db.dialect === "postgres" && route) notificationIngress = verifiedNotificationIngress(route, verified);
    if (route?.domain === NEO_REGISTRATION_DOMAIN) {
      event = sanitizeNeoRegistrationInbound({ ...event, channelRoute: route }, input.registrationProgrammes ?? []);
    } else {
      if (input.prepareSensitiveEvent) event = await input.prepareSensitiveEvent(event);
      event = redactSensitiveIdentityEvent(event);
      if (route) event = { ...event, channelRoute: route };
      event = prepareClosedBetaInbound(input.closedBeta, event);
    }
  } catch (error) {
    if (error instanceof WebhookReceiptError) throw error;
    throw new WebhookReceiptError(400, safeMalformedMessage(error, "Malformed signed WhatsApp event."));
  }
  const now = input.now ?? new Date().toISOString();
  const receipt = await receiveInboxEvent(db, {
    tenantId: route?.tenantId,
    domain: route?.domain,
    eventContractVersion: route?.eventContractVersion,
    provider: input.provider.name,
    eventType: "whatsapp_message",
    providerEventId: route ? `${route.routeId}:${event.eventId}` : event.eventId,
    conversationKey: route ? `${route.routeId}:${event.fromPhoneNumber}` : event.fromPhoneNumber,
    occurredAt: event.occurredAt,
    providerSequence: event.providerSequence,
    payload: event,
    payloadHashSource: input.rawBody,
    traceId: input.traceId,
    now,
    alongside: notificationIngress && notificationIngressAlongside(notificationIngress, now),
  });
  if (!notificationIngress) return receipt;
  // Inbox acceptance survives a bookkeeping failure. Dispatch consumes the same durable facts
  // under the participant lock before any provider reservation and fails closed on pending work.
  await applyVerifiedNotificationIngress(db, notificationIngress.phone).catch(() => undefined);
  return receipt;
}

async function receiveRegistrationReceipts(db: AppDatabase, input: {
  channelRoutes?: ChannelRouteDirectory;
  provider: WhatsAppProvider;
  rawBody: string;
  environment?: AppEnv;
  traceId?: string;
  now?: string;
}, statuses: readonly MetaWhatsAppStatusReceipt[]) {
  if (!input.channelRoutes) return;
  const byRoute = new Map<ChannelRoute, MetaWhatsAppStatusReceipt[]>();
  for (const receipt of statuses) {
    if (receipt.status === "failed") continue;
    let route: ChannelRoute;
    try {
      route = resolveInboundRoute(input.channelRoutes, input.provider.name, input.environment, { channelAddress: receipt.address });
    } catch {
      // An unconfigured receiving address must not suppress another route's receipts.
      continue;
    }
    if (route.domain !== NEO_REGISTRATION_DOMAIN || route.accountId !== receipt.address.businessAccountId
      || route.addressId !== receipt.address.phoneNumberId) continue;
    const receipts = byRoute.get(route) ?? [];
    receipts.push(receipt);
    byRoute.set(route, receipts);
  }

  if (!byRoute.size) return;
  const envelopeId = `status:${sha256(input.rawBody)}`;
  let first;
  for (const [route, candidates] of byRoute) {
    const receipts = registrationAcceptanceReceipts(candidates);
    if (!receipts.length) continue;
    const received = await receiveInboxEvent(db, {
      tenantId: route.tenantId,
      domain: route.domain,
      eventContractVersion: route.eventContractVersion,
      provider: input.provider.name,
      eventType: "whatsapp_status",
      providerEventId: `${envelopeId}:${route.routeId}`,
      conversationKey: `${route.routeId}:status`,
      payload: { channelRoute: route, receipts },
      payloadHashSource: input.rawBody,
      traceId: input.traceId,
      now: input.now,
    });
    first ??= received;
  }
  return first;
}

/**
 * Keeps the pricing Meta states on signed receipts, per registered number. Each row is stored completed, so
 * no worker or domain handler reads it, and it sits apart from the receipt's own row.
 */
async function receivePricingEvidence(db: AppDatabase, input: WhatsAppCallbackInput) {
  if (!input.channelRoutes) return;
  const byRoute = new Map<ChannelRoute, ReturnType<typeof metaWhatsAppPricingEvidence>[number]["pricing"][]>();
  for (const { address, pricing } of metaWhatsAppPricingEvidence(input.rawBody)) {
    let route: ChannelRoute;
    try {
      route = resolveInboundRoute(input.channelRoutes, input.provider.name, input.environment, { channelAddress: address });
    } catch {
      continue;
    }
    if (route.accountId !== address.businessAccountId || route.addressId !== address.phoneNumberId) continue;
    byRoute.set(route, [...byRoute.get(route) ?? [], pricing]);
  }
  for (const [route, receipts] of byRoute) {
    await receiveInboxEvent(db, {
      tenantId: route.tenantId,
      domain: route.domain,
      eventContractVersion: route.eventContractVersion,
      provider: input.provider.name,
      eventType: "whatsapp_status",
      providerEventId: `pricing:${sha256(input.rawBody)}:${route.routeId}`,
      conversationKey: `${route.routeId}:pricing`,
      payload: { kind: "meta_pricing_evidence", routeId: route.routeId, accountId: route.accountId, addressId: route.addressId, receipts },
      payloadHashSource: input.rawBody,
      completed: { outcome: "processed", result: { pricingEvidence: receipts.length } },
      traceId: input.traceId,
      now: input.now,
    });
    for (const referenceHash of new Set(receipts.map((receipt) => receipt.providerReferenceSha256))) {
      await settleReplyCost(db, route, referenceHash, input.whatsappAccountTimeZone).catch((error) => {
        console.warn("whatsapp.reply_cost.unsettled", operationErrorMetadata(error));
      });
    }
  }
}

export { verifiedPrivateHomesRoute };

export function stagingSaveAllowed(env: RuntimeEnv, route: Pick<ChannelRoute, "environment" | "domain" | "enabled"> | undefined, sender: string): boolean {
  const phone = canonicalParticipantPhoneKeyOf(sender);
  return env.APP_ENV === "staging" && env.STAGING_SAVED_REQUESTS_ENABLED === true
    && route?.environment === "staging" && route.enabled && route.domain === "commerce"
    && !!phone && (env.STAGING_OPEN_ACCESS_ENABLED === true
      || (env.STAGING_ALLOWED_RECIPIENT_PHONES?.includes(phone) === true && env.CLOSED_BETA_PHONE_NUMBERS?.includes(phone) === true));
}

function resolveInboundRoute(
  directory: ChannelRouteDirectory,
  provider: string,
  environment: AppEnv | undefined,
  event: Pick<WhatsAppInboundWebhookEvent, "channelAddress">,
): ChannelRoute {
  try {
    return resolveWhatsAppNumberRoute(directory, provider, environment ?? "production", event);
  } catch {
    throw new UnregisteredWhatsAppNumberError();
  }
}

export function parseVerifiedPaymentCallback(provider: PaymentProvider, payload: unknown): PaymentProviderEvent {
  try {
    return provider.parseWebhook(payload);
  } catch (error) {
    const signature = /signature/i.test(error instanceof Error ? error.message : String(error));
    throw new WebhookReceiptError(signature ? 401 : 400, signature ? "Invalid payment webhook signature." : "Malformed signed payment event.");
  }
}

export async function receivePaymentCallback(db: AppDatabase, input: { provider: PaymentProvider; payload: unknown; rawBody: string; traceId?: string; now?: string }) {
  const event = await withoutErasedPayer(db, input.provider.name, parseVerifiedPaymentCallback(input.provider, input.payload));
  const redacted = { ...event, ...("rawPayload" in event && { rawPayload: redactProviderPayload(event.rawPayload) }) };
  return await receiveInboxEvent(db, {
    provider: input.provider.name,
    eventType: event.kind === "adjustment" ? "payment_adjustment_callback" : "payment_callback",
    providerEventId: event.eventId,
    conversationKey: event.providerReference,
    occurredAt: event.kind === "adjustment" ? event.occurredAt : event.confirmedAt,
    payload: redacted,
    payloadHashSource: input.rawBody,
    traceId: input.traceId,
    now: input.now,
  });
}

export async function receiveLogisticsCallback(db: AppDatabase, input: { provider: LogisticsProvider; rawBody: string; signature?: string; traceId?: string; now?: string }) {
  if (!input.provider.verifyWebhook?.(input.rawBody, input.signature)) throw new WebhookReceiptError(401, `Invalid ${input.provider.name} webhook signature.`);
  let event: LogisticsTrackingWebhookEvent;
  try {
    event = input.provider.parseTrackingWebhook(JSON.parse(input.rawBody));
  } catch {
    throw new WebhookReceiptError(400, "Malformed signed logistics event.");
  }
  const redacted = { ...event, rawPayload: redactProviderPayload(event.rawPayload) };
  return await receiveInboxEvent(db, {
    provider: input.provider.name,
    eventType: "logistics_callback",
    providerEventId: event.eventId,
    conversationKey: event.trackingNumber,
    occurredAt: event.occurredAt,
    payload: redacted,
    payloadHashSource: input.rawBody,
    traceId: input.traceId,
    now: input.now,
  });
}

export async function receivePayoutCallback(db: AppDatabase, input: { provider: PayoutProvider; rawBody: string; signature?: string; traceId?: string; now?: string }) {
  if (!input.provider.verifyTransferCallback(input.rawBody, input.signature)) throw new WebhookReceiptError(401, "Invalid payout webhook signature.");
  let event: PayoutTransferProviderEvent;
  try {
    event = input.provider.parseTransferCallback(input.rawBody);
  } catch {
    throw new WebhookReceiptError(400, "Malformed signed payout event.");
  }
  const redacted = { ...event, rawPayload: redactProviderPayload(event.rawPayload) };
  return await receiveInboxEvent(db, {
    provider: input.provider.name,
    eventType: "payout_callback",
    providerEventId: event.eventId,
    conversationKey: event.providerReference ?? event.idempotencyKey ?? event.eventId,
    occurredAt: event.occurredAt,
    payload: redacted,
    payloadHashSource: input.rawBody,
    traceId: input.traceId,
    now: input.now,
  });
}

export function createRuntimeWorkerHandlers(db: AppDatabase, dependencies: RuntimeWorkerDependencies) {
  // Notification kinds with a reply of their own to a tapped button.
  notificationTapHandlers.job_updates = jobReportTapReply;
  const homesBlockedUntil = new Map<string, number>();
  const commerceTurnModule = defineDomainModule<InboxEvent<WhatsAppInboundWebhookEvent, "whatsapp_message">, unknown>({
    schemaVersion: "neo-domain-module-registration-v1",
    domain: "commerce",
    adapterVersion: COMMERCE_CONVERSATION_DOMAIN_REGISTRATION.adapterVersion,
    turnContractVersion: "neo-commerce-whatsapp-turn-v1",
    runtime: COMMERCE_CONVERSATION_DOMAIN_REGISTRATION,
    handleTurn: async (turn) => {
      const event = turn.payload;
      let inbound = event.payload;
      // Staff sign-in is not a conversation turn: it is answered before any of one, on the default number only.
      const signedIn = await answerAdminSignIn(db, {
        message: inbound, eventId: event.id, receivedAt: event.createdAt, appUrl: dependencies.appUrl, phoneNumberId: dependencies.signInPhoneNumberId,
        send: async (transaction, challengeId, message) => await (dependencies.whatsappDeliveryMode === "outbox"
          ? createOutboxWhatsAppProvider(transaction, dependencies.whatsappProvider, { sourceEventId: `admin-challenge:${challengeId}`, aggregateId: message.toPhoneNumber, traceId: inboxTraceId(event) })
          : dependencies.whatsappProvider).sendMessage(message),
      });
      if (signedIn) {
        return { version: "neo-platform-turn-result-v1", domain: "commerce", contractVersion: "neo-commerce-whatsapp-turn-v1", outcome: "admin_sign_in_sent", payload: { outcome: "admin_sign_in_sent" } };
      }
      const betaAuthorization = await authorizeClosedBetaInbound(db, dependencies.closedBeta, inbound, event.id, event.createdAt);
      if (!betaAuthorization.authorized) {
        return { version: "neo-platform-turn-result-v1", domain: "commerce", contractVersion: "neo-commerce-whatsapp-turn-v1", outcome: "closed_beta_not_invited", payload: { outcome: "closed_beta_not_invited", ignored: true } };
      }
      if (dependencies.commerceEnabled !== false && inbound.identityVerificationRequestId) {
        if (!dependencies.ninVerificationProvider || !dependencies.identityHashSecret) throw new Error("NIN verification runtime is not configured.");
        const identityVerification = await completeMerchantNinVerification(db, {
          requestId: inbound.identityVerificationRequestId,
          encryptionSecret: dependencies.identityHashSecret,
          provider: dependencies.ninVerificationProvider,
        });
        inbound = { ...inbound, identityVerification };
      }
      const routeProvider = whatsappProviderForRoute(dependencies, inbound.channelRoute?.routeId);
      const useOutbox = dependencies.whatsappDeliveryMode === "outbox"
        || (inbound.channelRoute?.tenantId === event.tenantId && await hasNeoSandboxBilling(db, event.tenantId));
      const deliveryProvider = useOutbox
        ? createOutboxWhatsAppProvider(db, routeProvider, { sourceEventId: event.id, aggregateId: event.conversationKey, traceId: inboxTraceId(event), tenantId: event.tenantId, replyTo: inbound.fromPhoneNumber })
        : routeProvider;
      const provider = inbound.channelAddress
        ? createRoutedWhatsAppProvider(deliveryProvider, inbound.channelAddress, inbound.channelRoute?.routeId)
        : deliveryProvider;
      const lateEvent = await isLateConversationEvent(db, event);
      if (lateEvent) await db.execute("UPDATE inbox_events SET write_eligible = 0 WHERE id = $1", [event.id]);
      const result = await ingestWhatsAppWebhook(db, {
        verifiedEvent: inbound,
        privateTurnsEnabled: dependencies.privateTurnsEnabled,
        privateHomesRoute: verifiedPrivateHomesRoute(dependencies.privateHomesRoute, inbound.channelRoute),
        reminderDeliveryAvailable: dependencies.reminderDeliveryAvailable,
        propertyDeliveryAvailable: dependencies.propertyDeliveryAvailable,
        homesBrowseTenantId: dependencies.stagingCommerceEnv ? HOMES_MOBILE_DEFAULT_TENANT_ID : dependencies.homesBrowseTenantId,
        publicItemLink: dependencies.publicItemLink,
        interestSite: dependencies.interestSite,
        deliveryUrl: dependencies.deliveryUrl,
        itemAlertsAvailable: inbound.channelRoute?.enabled && await dependencies.itemAlertsAvailable?.(inbound.channelRoute, inbound.fromPhoneNumber),
        priceAlertsAvailable: inbound.channelRoute?.enabled && await dependencies.priceAlertsAvailable?.(inbound.channelRoute, inbound.fromPhoneNumber),
        provider,
        aiProvider: dependencies.aiProvider,
        conversationPlanner: dependencies.conversationPlanner,
        applicationRelease: dependencies.applicationRelease,
        paymentProvider: dependencies.paymentProvider,
        paymentDeliveryMode: dependencies.paymentDeliveryMode,
        logisticsProvider: dependencies.logisticsProvider,
        logisticsDeliveryMode: dependencies.logisticsDeliveryMode,
        appUrl: dependencies.appUrl,
        metaCatalogId: dependencies.metaCatalogId,
        ...publishedCommerceFlowIds(dependencies, dependencies.publishedFlows, inbound.channelRoute),
        buyerCheckoutFlowEnabled: dependencies.buyerCheckoutFlowEnabled,
        sellerCatalogImportEnabled: dependencies.sellerCatalogImportEnabled,
        identityHashSecret: dependencies.identityHashSecret,
        uploadStorage: dependencies.uploadStorage,
        payoutTransfersEnabled: dependencies.payoutTransfersEnabled,
        automatedCommerceWritesEnabled: dependencies.automatedCommerceWritesEnabled,
        commerceEnabled: dependencies.commerceEnabled,
        webLookupEnabled: dependencies.webLookupEnabled,
        assistantToolsEnabled: dependencies.assistantToolsEnabled,
        webLookupProvider: dependencies.webLookupProvider,
        stagingCommerceEnv: dependencies.stagingCommerceEnv,
        assistantDialoguePolicyEnabled: dependencies.assistantDialoguePolicyEnabled,
        assistantGroundedResponseEnabled: dependencies.assistantGroundedResponseEnabled,
        retentionSellerAttentionEnabled: dependencies.retentionSellerAttentionEnabled,
        retentionPostPurchaseEnabled: dependencies.retentionPostPurchaseEnabled,
        retentionReorderEnabled: dependencies.retentionReorderEnabled,
        retentionSavedIntentsEnabled: dependencies.retentionSavedIntentsEnabled,
        retentionAlertsEnabled: dependencies.retentionAlertsEnabled,
        ownerEntry: dependencies.ownerEntry,
        salePhoto: dependencies.ownerEntry ? chatPhoto(db, dependencies.saleImages, provider) : undefined,
        savedRequestsEnabled: dependencies.savedRequestsEnabled && (!dependencies.stagingCommerceEnv
          || stagingSaveAllowed(dependencies.stagingCommerceEnv, inbound.channelRoute, inbound.fromPhoneNumber)),
        retentionPersonalizationEnabled: dependencies.retentionPersonalizationEnabled,
        supplyOrchestrator: dependencies.supplyOrchestrator,
        supplyComparisonEnabled: dependencies.supplyComparisonEnabled,
        inboxEvent: {
          id: event.id,
          tenantId: event.tenantId,
          domain: event.domain,
          conversationKey: event.conversationKey,
          occurredAt: event.occurredAt,
          providerSequence: event.providerSequence,
          receiptOrder: event.receiptOrder,
          traceId: event.traceId,
        },
        lateEvent,
      });
      const outcome = betaAuthorization.enrolled ? "closed_beta_enrolled" : lateEvent ? "late_read_only" : "processed";
      return {
        version: "neo-platform-turn-result-v1", domain: "commerce", contractVersion: "neo-commerce-whatsapp-turn-v1", outcome,
        payload: { outcome, duplicate: result.duplicate, chatSessionId: result.session.id, messageEventId: result.message.id },
      };
    },
  });
  const platformRoot = createPlatformCompositionRoot(commerceTurnModule, HOMES_DOMAIN_MODULE);
  const commerceQueue = defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: "commerce",
    eventContractVersion: "neo-commerce-provider-events-v1",
    commandContractVersion: "neo-commerce-provider-commands-v1",
    inbox: {
      whatsapp_status: async () => ({ ignored: true }),
      whatsapp_message: async (_database, queuedEvent) => {
        const event = queuedEvent as InboxEvent<WhatsAppInboundWebhookEvent, "whatsapp_message">;
        const result = await executePlatformTurn<InboxEvent<WhatsAppInboundWebhookEvent, "whatsapp_message">, unknown>(platformRoot, {
          version: "neo-platform-turn-envelope-v1", tenantId: event.tenantId, domain: event.domain, channel: "whatsapp",
          actorId: event.payload.fromPhoneNumber, eventId: event.id, occurredAt: event.occurredAt,
          contractVersion: event.payload.channelRoute?.turnContractVersion ?? "neo-commerce-whatsapp-turn-v1", payload: event,
        });
        return result.payload;
      },
      payment_callback: async (_database, queuedEvent) => {
        const event = queuedEvent as InboxEvent<PaymentWebhookEvent, "payment_callback">;
        const provider = dependencies.whatsappDeliveryMode === "outbox"
          ? createOutboxWhatsAppProvider(db, dependencies.whatsappProvider, { sourceEventId: event.id, aggregateId: event.conversationKey, traceId: inboxTraceId(event) })
          : dependencies.whatsappProvider;
        const result = await processWhatsAppPaymentEvent(db, { provider: dependencies.paymentProvider.name, event: event.payload, whatsappProvider: provider, appUrl: dependencies.appUrl });
        return { duplicate: result.duplicate, orderNumber: result.order.orderNumber, paymentId: result.payment.id };
      },
      payment_adjustment_callback: async (_database, event) => await processPaymentAdjustmentInboxEvent(db, event as InboxEvent<PaymentAdjustmentWebhookEvent>, dependencies.whatsappProvider.name),
      logistics_callback: async (_database, queuedEvent) => {
        const event = queuedEvent as InboxEvent<LogisticsTrackingWebhookEvent, "logistics_callback">;
        const result = await processTrackingWebhookEvent(db, { provider: dependencies.logisticsProvider.name, event: event.payload });
        const provider = dependencies.whatsappDeliveryMode === "outbox"
          ? createOutboxWhatsAppProvider(db, dependencies.whatsappProvider, { sourceEventId: event.id, aggregateId: event.conversationKey, traceId: inboxTraceId(event) })
          : dependencies.whatsappProvider;
        await ensureWhatsAppShipmentMilestone(db, { order: result.order, shipmentStatus: result.shipment.status, provider, appUrl: dependencies.appUrl, now: event.occurredAt });
        return { duplicate: result.duplicate, orderNumber: result.order.orderNumber, shipmentId: result.shipment.id };
      },
      payout_callback: async (_database, event) => await processPayoutCallbackEvent(db, event as InboxEvent<PayoutTransferProviderEvent>),
    },
    outbox: {
      whatsapp_send: async (_database, command) => {
        const typed = command as OutboxCommand<WhatsAppSendCommandPayload>;
        return await deliverWhatsAppOutboxCommand(db, typed, whatsappProviderForRoute(dependencies, typed.payload.routeId));
      },
      payment_initialize: async (_database, command) => await deliverPaymentInitializationCommand(db, command as OutboxCommand<PaymentInitializeCommandPayload>, dependencies.paymentProvider),
      payment_refund: async (_database, command) => await deliverPaymentRefundCommand(db, command as OutboxCommand<PaymentRefundCommandPayload>, dependencies.paymentProvider, dependencies.paymentRefundsEnabled ?? false),
      logistics_quote: async (_database, command) => await deliverShipmentQuoteCommand(db, command as OutboxCommand<LogisticsQuoteCommandPayload>, dependencies.logisticsProvider),
      logistics_book: async (_database, command) => await deliverShipmentBookingCommand(db, command as OutboxCommand<LogisticsBookCommandPayload>, dependencies.logisticsProvider),
      payout_transfer: async (_database, command) => {
        if (!dependencies.payoutEncryptionSecret) throw new Error("Payout recipient encryption is not configured.");
        return await deliverPayoutTransferCommand(db, command as OutboxCommand<PayoutTransferCommandPayload>, {
          provider: dependencies.payoutProvider ?? disabledPayoutProvider,
          transfersEnabled: dependencies.payoutTransfersEnabled ?? false,
          encryptionSecret: dependencies.payoutEncryptionSecret,
        });
      },
    },
  });
  const homesQueue = defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: "homes",
    eventContractVersion: "neo-homes-provider-events-v1",
    commandContractVersion: "neo-homes-provider-commands-v1",
    inbox: {
      homes_mover_payment_callback: async (_database, event) => await processHomesRewardPaymentInbox(db, { inboxEventId: event.id, evidence: homesRewardEvidenceFromRecords }),
      whatsapp_status: async () => ({ ignored: true }),
      whatsapp_message: async (_database, queuedEvent) => {
        const event = queuedEvent as InboxEvent<WhatsAppInboundWebhookEvent, "whatsapp_message">;
        if (!dependencies.homesEnabled) return { outcome: "homes_disabled", ignored: true, writes: 0 };
        const betaAuthorization = await authorizeClosedBetaInbound(db, dependencies.homesClosedBeta, event.payload, event.id, event.createdAt);
        if (!betaAuthorization.authorized) return { outcome: "closed_beta_not_invited", ignored: true };
        const routeId = event.payload.channelRoute?.routeId;
        if (!routeId || event.payload.channelRoute?.domain !== "homes") {
          throw new Error("Homes inbox event is missing its exact Homes WhatsApp route binding.");
        }
        const routeProvider = whatsappProviderForRoute(dependencies, routeId);
        const result = await processHomesConversation(db, {
          tenantId: event.tenantId,
          conversationIdentity: event.conversationKey,
          routeId,
          sourceEventId: event.id,
          traceId: inboxTraceId(event),
          event: event.payload,
          provider: routeProvider,
          uploadStorage: dependencies.uploadStorage,
          mediaConfig: { baseUrl: dependencies.appUrl ?? "", secret: dependencies.identityHashSecret ?? "" },
          now: event.createdAt,
          features: {
            supply: Boolean(dependencies.homesSupplyEnabled),
            demand: Boolean(dependencies.homesDemandEnabled),
            matching: Boolean(dependencies.homesMatchingEnabled),
            urgencyAccess: Boolean(dependencies.homesUrgencyAccessEnabled),
          },
        });
        const useOutbox = dependencies.whatsappDeliveryMode === "outbox"
          || (event.payload.channelRoute.tenantId === event.tenantId && await hasNeoSandboxBilling(db, event.tenantId));
        const deliveryProvider = useOutbox
          ? createOutboxWhatsAppProvider(db, routeProvider, {
            sourceEventId: event.id,
            aggregateId: event.conversationKey,
            traceId: inboxTraceId(event),
            tenantId: event.tenantId,
            domain: "homes",
            commandContractVersion: "neo-homes-provider-commands-v1",
            replyTo: event.payload.fromPhoneNumber,
          })
          : routeProvider;
        const provider = event.payload.channelAddress
          ? createRoutedWhatsAppProvider(deliveryProvider, event.payload.channelAddress, event.payload.channelRoute?.routeId)
          : deliveryProvider;
        let message = result.message;
        if (message.mediaUrl) {
          let allowed = false;
          try { allowed = Boolean(dependencies.identityHashSecret && await homesNativeMediaAllowed(db, new URL(message.mediaUrl), dependencies.identityHashSecret, event.payload.fromPhoneNumber, routeId)); } catch { allowed = false; }
          if (!allowed) {
            await db.execute("UPDATE homes_media_dispatches SET status='failed' WHERE tenant_id=$1 AND source_event_id=$2 AND status='prepared'", [event.tenantId, event.id]);
            message = homesReply("This home's media changed before it could be sent. Choose current options to see its latest details.", [{ id: "my options", title: "Current options" }]);
          }
        }
        // The reply goes out (or is queued) under the canonical participant lock erasure takes, after
        // a last look at the inbox row: a message erased while its turn ran is never answered.
        await whileInboundMessageLive(db, event, async () => await provider.sendMessage({
          toPhoneNumber: event.payload.fromPhoneNumber,
          ...message,
        }));
        if (!useOutbox && message.mediaUrl) await db.execute("UPDATE homes_media_dispatches SET status='accepted' WHERE tenant_id=$1 AND source_event_id=$2 AND status='prepared'", [event.tenantId, event.id]);
        return { outcome: result.outcome, listingId: result.listingId, writes: result.writes };
      },
    },
    outbox: {
      whatsapp_send: async (_database, command) => {
        if ((command.payload as Partial<HomesMobileAuthDeliveryPayload>).kind === "homes_mobile_auth_v1") {
          // Sign-in uses the platform's fixed Homes route and does not spend workspace message quota.
          if (!dependencies.homesMobileAuth) throw new Error("Homes mobile verification delivery is not configured.");
          return await deliverHomesMobileAuthCommand(db, command as OutboxCommand<HomesMobileAuthDeliveryPayload>, {
            ...dependencies.homesMobileAuth, provider: dependencies.whatsappProvidersByRouteId?.get(dependencies.homesMobileAuth.route?.routeId ?? ""),
          });
        }
        const typed = command as OutboxCommand<WhatsAppSendCommandPayload>;
        return await deliverWhatsAppOutboxCommand(db, typed, whatsappProviderForRoute(dependencies, typed.payload.routeId), dependencies.identityHashSecret);
      },
      domain_notification: async (_database, command) => {
        const typed = command as OutboxCommand<HomesDomainNotificationCommandPayload>;
        const payload = typed.payload;
        const matchAlert = payload.kind === undefined || payload.kind === "match_alert" ? payload : undefined;
        if (matchAlert && typed.response === HOMES_MATCH_QUOTA_SETTLEMENT) {
          return await settleHomesMatchAlertQuotaDenial(db, typed, matchAlert.alertId);
        }
        // The delivery was saved with its alert, so only the command was left to finish.
        const earlier = matchAlert && homesMatchAlertSend(typed);
        if (matchAlert && (singleSendStarted(typed) || earlier?.homesMatchAlertSend === "started" || homesMatchAlertTaken(earlier))) {
          const delivered = await db.queryOne(
            "SELECT 1 FROM homes_match_alerts WHERE id = $1 AND tenant_id = $2 AND outbox_command_id = $3 AND status = 'delivered'",
            [matchAlert.alertId, typed.tenantId, typed.id]).catch(() => undefined);
          if (delivered) return { providerReference: `homes-alert:${matchAlert.alertId}:delivered` };
          throw new AmbiguousProviderError("Homes match alert outcome requires verification.");
        }
        refuseSecondSend(typed);
        if (!dependencies.homesEnabled || !dependencies.homesMatchingEnabled) return;
        const provider = whatsappProviderForRoute(dependencies, payload.routeId);
        // With urgency access a standard alert is first due 30 minutes after it was queued.
        const wait: HomesAllowanceWait = { blockedUntil: homesBlockedUntil, limitMs: HOMES_ALLOWANCE_WAIT_MS
          + (matchAlert && dependencies.homesUrgencyAccessEnabled ? HOMES_ACCESS_STANDARD_ALERT_DELAY_MINUTES * 60_000 : 0) };
        const receiptKey = homesMatchAlertReceiptKey(typed.id);
        // Commit quota usage or denial outside the delivery transaction, even if it rolls back.
        // Delivery holds rows that requests wait on, so this must not wait for the pool they fill.
        const requireAllowance = bindHomesAllowance(typed, wait, () => matchAlert
          ? requireHomesMatchAlertAllowance(db, typed, receiptKey)
          : requireWhatsAppMessageAllowance(db, typed));
        const once = sendHomesNoticeOnce(db, typed, provider, requireAllowance, matchAlert ? receiptKey : undefined);
        try {
          return await deliverHomesDomainNotification(db, typed, once.provider, dependencies.uploadStorage, { baseUrl: dependencies.appUrl ?? "", secret: dependencies.identityHashSecret ?? "" }, { urgencyAccessEnabled: dependencies.homesUrgencyAccessEnabled });
        } catch (error) {
          if (matchAlert && wait.blocked instanceof HomesMatchAlertQuotaDenied) {
            return await settleHomesMatchAlertQuotaDenial(db, typed, matchAlert.alertId);
          }
          if (wait.blocked) throw wait.blocked;
          if (!matchAlert) throw once.failure(error);
          const { sent, sending } = once.outcome();
          if (matchAlert && sent) {
            // WhatsApp has the alert and only the database failed after that, so only the record is made again.
            const { providerMessageId, rawPayload } = sent;
            await db.transaction((tx) => recordHomesMatchAlertDelivered(tx, typed as OutboxCommand<HomesMatchAlertCommandPayload>, providerMessageId))
              .catch(() => { throw new AmbiguousProviderError("Homes match alert was sent but not recorded.", providerMessageId); });
            return { providerReference: providerMessageId, response: rawPayload };
          }
          if (matchAlert && sending) {
            // The provider says itself that the alert did not go out.
            if (error instanceof TransientProviderError) throw new HomesMatchAlertNotSentError(error.message);
            if (error instanceof StagingWhatsAppDispatchError) throw new ProviderResponseError(error.message, undefined);
            // After anything but a refusal another try could send the alert twice.
            if (!homesMatchAlertRefused(error)) throw new AmbiguousProviderError("Homes match alert outcome requires verification.");
          }
          // Nothing was sent yet, so a deadlock or a lost database costs a retry, not the alert and every later one of its search.
          if (matchAlert && !sending && (isRetryablePostgresError(error) || databaseUnavailable(error))) {
            throw new HomesMatchAlertNotSentError(`Homes match alert was not sent: database error ${(error as { code?: string }).code ?? "without a code"}.`);
          }
          throw error;
        }
      },
    },
  });
  const extraQueues = dependencies.domainQueueRegistrations ?? [];
  const firecrawlQueues = extraQueues.some(({ domain }) => domain === FIRECRAWL_DOMAIN) ? [] : [registerFirecrawlQueue()];
  const queueDirectory = createDomainQueueDirectory(commerceQueue, homesQueue, ...extraQueues, ...firecrawlQueues);
  return {
    async inbox(event: InboxEvent) {
      // A claimed event can be erased before its handler runs; its claim copy still holds the
      // message, so it is never dispatched once the row is erased.
      if (await inboxEventPrivacyErased(db, event.id)) return { outcome: "privacy_erased" };
      try {
        const result = await answerNotificationTap(db, dependencies, event) ?? await dispatchDomainInbox(db, queueDirectory, event);
        if (db.dialect === "postgres") await applyNotificationIngressForEvent(db, event.id).catch(() => undefined);
        return result;
      } catch (error) {
        // Erasure emptied the message after this check; the turn stopped before it created or sent anything.
        if (error instanceof InboundMessageErasedError) return { outcome: "privacy_erased" };
        throw error;
      }
    },
    async outbox(command: OutboxCommand) {
      return await dispatchDomainOutbox(db, queueDirectory, command) as { providerReference?: string; response?: unknown } | void;
    },
    async afterOutboxFailure(command: OutboxCommand, error: unknown) {
      await recordNotificationQueueFailure(db, command, command.updatedAt);
      // The receipt can be faster than the answer.
      if (command.status === "reconciling" && isHomesMatchAlert(command)) await settleHomesMatchAlert(db, command.id);
      if (command.commandType === "payout_transfer") await closeCancelledPayoutCommand(db, command.id);
      if (command.commandType === "whatsapp_send") {
        await enqueueWhatsAppFailureFallback(db, command as OutboxCommand<WhatsAppSendCommandPayload>, error);
      }
    },
  };
}

/** The one routing hook for notification quick replies; every other message returns undefined. */
async function answerNotificationTap(db: AppDatabase, dependencies: RuntimeWorkerDependencies, inboxEvent: InboxEvent) {
  const event = inboxEvent as InboxEvent<WhatsAppInboundWebhookEvent, "whatsapp_message">;
  const { domain } = event;
  if (db.dialect !== "postgres" || event.eventType !== "whatsapp_message" || (domain !== "commerce" && domain !== "homes")
    || !isNotificationTap(event.payload)) return;
  const route = event.payload.channelRoute;
  if (route?.domain !== domain) return;
  const betaPolicy = domain === "homes" ? dependencies.homesClosedBeta : dependencies.closedBeta;
  const gated = (domain === "homes" && !dependencies.homesEnabled)
    || !(await authorizeClosedBetaInbound(db, betaPolicy, event.payload, event.id, event.createdAt)).authorized;
  const staffOwned = await isStaffOwnedConversation(db, {
    domain, tenantId: event.tenantId, conversationKey: event.conversationKey, phone: event.payload.fromPhoneNumber,
  });
  const resolution = await resolveNotificationTap(db, route, event.payload, event.createdAt, { stopOnly: gated || staffOwned });
  // A stop is honoured either way; the domain handler owns whatever a gated or staff-held message gets back.
  if (!resolution || gated || staffOwned) return;

  const routeProvider = whatsappProviderForRoute(dependencies, route.routeId);
  const useOutbox = dependencies.whatsappDeliveryMode === "outbox"
    || (route.tenantId === event.tenantId && await hasNeoSandboxBilling(db, event.tenantId));
  const deliveryProvider = useOutbox
    ? createOutboxWhatsAppProvider(db, routeProvider, {
      sourceEventId: event.id, aggregateId: event.conversationKey, traceId: inboxTraceId(event), tenantId: event.tenantId,
      replyTo: event.payload.fromPhoneNumber,
      ...(domain === "homes" && { domain, commandContractVersion: "neo-homes-provider-commands-v1" }),
    })
    : routeProvider;
  const provider = event.payload.channelAddress
    ? createRoutedWhatsAppProvider(deliveryProvider, event.payload.channelAddress, route.routeId)
    : deliveryProvider;
  // This reply replaces whatever Homes was asking, as a notification does.
  if (domain === "homes") await retireShownHomesOffer(db, { tenantId: event.tenantId, phoneNumber: event.payload.fromPhoneNumber, sourceEventId: event.id, traceId: inboxTraceId(event) });
  await whileInboundMessageLive(db, event, async () => await provider.sendMessage({
    toPhoneNumber: event.payload.fromPhoneNumber, messageType: "text", body: resolution.reply,
  }));
  return { outcome: "notification_tap", status: resolution.status };
}

function whatsappProviderForRoute(dependencies: RuntimeWorkerDependencies, routeId: string | undefined): WhatsAppProvider {
  if (!routeId) return dependencies.whatsappProvider;
  const provider = dependencies.whatsappProvidersByRouteId?.get(routeId);
  if (dependencies.whatsappProvidersByRouteId && !provider) {
    throw new Error(`WhatsApp route ${routeId} has no bound provider credential profile.`);
  }
  return provider ?? dependencies.whatsappProvider;
}

/**
 * Runs a Homes reply under the sender's canonical participant lock, the lock erasure holds while
 * it empties the number's inbox events, and only while this event is not erased. Either the reply
 * is sent or queued before erasure starts, where erasure then cancels anything queued, or erasure
 * has committed and nothing is sent.
 */
async function whileInboundMessageLive<T>(db: AppDatabase, event: InboxEvent<WhatsAppInboundWebhookEvent>, action: () => Promise<T>): Promise<T> {
  const live = async (database: AppDatabase) => { await assertInboundEventNotErased(database, event.id); return await action(); };
  return canonicalParticipantPhoneKeyOf(event.payload.fromPhoneNumber)
    ? await withCanonicalParticipantLock(db, event.payload.fromPhoneNumber, async (transaction) => await live(transaction))
    : await live(db);
}

async function isLateConversationEvent(db: AppDatabase, event: InboxEvent): Promise<boolean> {
  const row = await db.queryOne<{
    latest_processed_sequence: string | null;
    latest_processed_occurred_at: string | null;
    latest_processed_receipt_order: number | null;
  }>(
    `SELECT latest_processed_sequence, latest_processed_occurred_at, latest_processed_receipt_order
     FROM chat_sessions WHERE conversation_identity = $1`,
    [`whatsapp:${event.conversationKey}`],
  );
  if (!row?.latest_processed_occurred_at) return false;
  // WhatsApp counts whole seconds, so two messages can share a sequence. Then the order of arrival decides.
  if (event.providerSequence && row.latest_processed_sequence && event.providerSequence !== row.latest_processed_sequence) {
    return event.providerSequence < row.latest_processed_sequence;
  }
  if (event.occurredAt !== row.latest_processed_occurred_at) return event.occurredAt < row.latest_processed_occurred_at;
  return event.receiptOrder <= (row.latest_processed_receipt_order ?? -1);
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : { providerResponse: value };
}

function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }

function safeMalformedMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return /requires|unsupported|malformed|invalid/i.test(message) ? fallback : fallback;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} is unavailable.`);
  return value as Record<string, unknown>;
}

function redactProviderPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactProviderPayload);
  if (!value || typeof value !== "object") return value;
  const sensitive = /^(email|phone|phone_number|first_name|last_name|name|address|authorization|card|account_number|nin|bvn)$/i;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, sensitive.test(key) ? "[REDACTED]" : redactProviderPayload(item)]));
}
