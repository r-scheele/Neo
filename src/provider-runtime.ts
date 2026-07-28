import { createHash, randomUUID } from "node:crypto";

import type { AuditActor } from "./audit";
import { authorizeClosedBetaInbound, prepareClosedBetaInbound, type ClosedBetaPolicy } from "./closed-beta";
import { COMMERCE_CONVERSATION_DOMAIN_REGISTRATION } from "./commerce-conversation-domain";
import type { AppDatabase } from "./db";
import { completeMerchantNinVerification, type NinVerificationProvider } from "./nin-verification";
import type { UploadStorage } from "./uploads";
import { AmbiguousProviderError, ProviderResponseError, enqueueOutboxCommand, getOutboxCommand, receiveInboxEvent, resolveOutboxReconciliation, type DeliveryMode, type InboxEvent, type OutboxCommand } from "./durable-queue";
import { deliverPaymentInitializationCommand, recoverPaymentInitializationCommand, type PaymentInitializeCommandPayload, type PaymentProvider, type PaymentProviderInitiation, type PaymentWebhookEvent } from "./payments";
import { deliverPaymentRefundCommand, processPaymentAdjustmentInboxEvent, type PaymentRefundCommandPayload } from "./payment-adjustments";
import type { PaymentAdjustmentWebhookEvent, PaymentProviderEvent } from "./payments";
import { deliverPayoutTransferCommand, type PayoutTransferCommandPayload } from "./payout-execution";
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
import {
  ingestWhatsAppWebhook,
  isMetaWhatsAppNonMessageWebhook,
  ensureWhatsAppShipmentMilestone,
  processWhatsAppPaymentEvent,
  redactSensitiveIdentityEvent,
  type CatalogueAiProvider,
  type ConversationPlanner,
  type WhatsAppInboundWebhookEvent,
  type WhatsAppOutboundMessage,
  type WhatsAppOutboundDelivery,
  type WhatsAppProvider,
} from "./whatsapp";

export type WhatsAppSendCommandPayload = {
  chatSessionId?: string;
  sourceEventId?: string;
  message: WhatsAppOutboundMessage;
  failureFallback?: WhatsAppOutboundMessage;
};

export class WebhookReceiptError extends Error {
  constructor(readonly status: 400 | 401, message: string) { super(message); this.name = "WebhookReceiptError"; }
}

export type RuntimeWorkerDependencies = {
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
  identityHashSecret?: string;
  ninVerificationProvider?: NinVerificationProvider;
  uploadStorage?: UploadStorage;
  payoutProvider?: PayoutProvider;
  payoutTransfersEnabled?: boolean;
  paymentRefundsEnabled?: boolean;
  payoutEncryptionSecret?: string;
  automatedCommerceWritesEnabled: boolean;
  assistantDialoguePolicyEnabled?: boolean;
  assistantGroundedResponseEnabled?: boolean;
  retentionSellerAttentionEnabled?: boolean;
  retentionPostPurchaseEnabled?: boolean;
  retentionReorderEnabled?: boolean;
  retentionSavedIntentsEnabled?: boolean;
  retentionAlertsEnabled?: boolean;
  retentionPersonalizationEnabled?: boolean;
  closedBeta?: ClosedBetaPolicy;
  domainQueueRegistrations?: DomainQueueRegistration[];
};

export function createOutboxWhatsAppProvider(
  db: AppDatabase,
  provider: WhatsAppProvider,
  context: { sourceEventId: string; aggregateId: string; traceId: string },
): WhatsAppProvider {
  let sequence = 0;
  return {
    name: provider.name,
    verifyWebhookSignature: provider.verifyWebhookSignature.bind(provider),
    parseInboundWebhook: provider.parseInboundWebhook.bind(provider),
    downloadMedia: provider.downloadMedia ? provider.downloadMedia.bind(provider) : undefined,
    async sendMessage(message) {
      const orderingSequence = sequence++;
      const { deliveryFailureFallback, ...deliveryMessage } = message;
      const { command } = await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
        commandType: "whatsapp_send",
        aggregateType: "conversation",
        aggregateId: context.aggregateId,
        payload: {
          message: deliveryMessage,
          sourceEventId: context.sourceEventId,
          ...(deliveryFailureFallback ? { failureFallback: { ...deliveryFailureFallback, toPhoneNumber: message.toPhoneNumber } } : {}),
        },
        idempotencyKey: `${context.sourceEventId}:whatsapp_response:${orderingSequence}`,
        orderingSequence,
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

export async function deliverWhatsAppOutboxCommand(
  db: AppDatabase,
  command: OutboxCommand<WhatsAppSendCommandPayload>,
  provider: WhatsAppProvider,
): Promise<{ providerReference: string; response?: unknown }> {
  if (command.provider !== provider.name) throw new Error(`WhatsApp command provider ${command.provider} is not configured.`);
  const queuedReference = `outbox:${command.id}`;
  const alreadyDelivered = await db.queryOne<{ provider_message_id: string; raw_payload: string | null }>(
    "SELECT provider_message_id, raw_payload FROM message_events WHERE direction = 'outbound' AND provider_message_id <> $1 AND raw_payload LIKE $2 LIMIT 1",
    [queuedReference, `%\"commandId\":\"${command.id}\"%`],
  );
  if (alreadyDelivered) return { providerReference: alreadyDelivered.provider_message_id, response: alreadyDelivered.raw_payload ? JSON.parse(alreadyDelivered.raw_payload) : undefined };

  if (await isSupersededConversationReply(db, command, queuedReference)) {
    const providerReference = `superseded:${command.id}`;
    const response = { superseded: true, sourceEventId: command.payload.sourceEventId };
    await db.execute(
      `UPDATE message_events SET provider_message_id = $1, raw_payload = $2
       WHERE direction = 'outbound' AND provider_message_id = $3`,
      [providerReference, JSON.stringify({ ...response, commandId: command.id, idempotencyKey: command.idempotencyKey }), queuedReference],
    );
    return { providerReference, response };
  }

  let delivery;
  try {
    delivery = await provider.sendMessage({
      ...command.payload.message,
      commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10_000, traceId: command.traceId },
    });
  } catch (error) {
    if (error instanceof ProviderResponseError) throw error;
    if (isAmbiguousNetworkFailure(error)) {
      throw new AmbiguousProviderError(error instanceof Error ? error.message : "WhatsApp delivery outcome is unknown.");
    }
    throw error;
  }
  try {
    await persistWhatsAppOutboxDelivery(db, command, provider.name, delivery);
  } catch (error) {
    throw new AmbiguousProviderError(error instanceof Error ? error.message : "WhatsApp send succeeded but local persistence failed.", delivery.providerMessageId, delivery.rawPayload ?? delivery);
  }
  return { providerReference: delivery.providerMessageId, response: delivery.rawPayload ?? delivery };
}

async function enqueueWhatsAppFlowFailureFallback(
  db: AppDatabase,
  command: OutboxCommand<WhatsAppSendCommandPayload>,
  error: unknown,
): Promise<void> {
  const fallback = command.payload.failureFallback;
  if (!(error instanceof ProviderResponseError)
    || command.status !== "dead_letter"
    || command.payload.message.interactive?.type !== "flow"
    || !fallback) return;
  const queuedMessage = command.payload.chatSessionId
    ? { chat_session_id: command.payload.chatSessionId }
    : await db.queryOne<{ chat_session_id: string }>(
        "SELECT chat_session_id FROM message_events WHERE direction = 'outbound' AND provider_message_id = $1",
        [`outbox:${command.id}`],
      );
  await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
    tenantId: command.tenantId,
    domain: command.domain,
    commandContractVersion: command.commandContractVersion,
    commandType: "whatsapp_send",
    aggregateType: command.aggregateType,
    aggregateId: command.aggregateId,
    payload: {
      message: fallback,
      sourceEventId: command.payload.sourceEventId,
      ...(queuedMessage ? { chatSessionId: queuedMessage.chat_session_id } : {}),
    },
    idempotencyKey: `${command.idempotencyKey}:flow_failure_fallback`,
    orderingSequence: command.orderingSequence + 1,
    provider: command.provider,
    traceId: command.traceId,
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
  return `inbox:${event.id}`;
}

export async function receiveWhatsAppCallback(db: AppDatabase, input: { provider: WhatsAppProvider; rawBody: string; signature?: string; now?: string; closedBeta?: ClosedBetaPolicy; prepareSensitiveEvent?: (event: WhatsAppInboundWebhookEvent) => Promise<WhatsAppInboundWebhookEvent> }) {
  if (!input.provider.verifyWebhookSignature(input.rawBody, input.signature)) throw new WebhookReceiptError(401, "Invalid WhatsApp webhook signature.");
  if (input.provider.name === "meta" && isMetaWhatsAppNonMessageWebhook(input.rawBody)) {
    const eventId = `status:${sha256(input.rawBody)}`;
    return await receiveInboxEvent(db, {
      provider: input.provider.name,
      eventType: "whatsapp_status",
      providerEventId: eventId,
      conversationKey: "meta:status",
      payload: { ignored: true, kind: "non_message_waba_update" },
      payloadHashSource: input.rawBody,
      now: input.now,
    });
  }
  let event: WhatsAppInboundWebhookEvent;
  try {
    event = input.provider.parseInboundWebhook(input.rawBody);
    if (input.prepareSensitiveEvent) event = await input.prepareSensitiveEvent(event);
    event = redactSensitiveIdentityEvent(event);
  } catch (error) {
    throw new WebhookReceiptError(400, safeMalformedMessage(error, "Malformed signed WhatsApp event."));
  }
  event = prepareClosedBetaInbound(input.closedBeta, event);
  return await receiveInboxEvent(db, {
    provider: input.provider.name,
    eventType: "whatsapp_message",
    providerEventId: event.eventId,
    conversationKey: event.fromPhoneNumber,
    occurredAt: event.occurredAt,
    providerSequence: event.providerSequence,
    payload: event,
    payloadHashSource: input.rawBody,
    now: input.now,
  });
}

export async function receivePaymentCallback(db: AppDatabase, input: { provider: PaymentProvider; payload: unknown; rawBody: string; now?: string }) {
  let event: PaymentProviderEvent;
  try {
    event = input.provider.parseWebhook(input.payload);
  } catch (error) {
    const signature = /signature/i.test(error instanceof Error ? error.message : String(error));
    throw new WebhookReceiptError(signature ? 401 : 400, signature ? "Invalid payment webhook signature." : "Malformed signed payment event.");
  }
  const redacted = { ...event, rawPayload: redactProviderPayload(event.rawPayload) };
  return await receiveInboxEvent(db, {
    provider: input.provider.name,
    eventType: event.kind === "adjustment" ? "payment_adjustment_callback" : "payment_callback",
    providerEventId: event.eventId,
    conversationKey: event.providerReference,
    occurredAt: event.kind === "adjustment" ? event.occurredAt : event.confirmedAt,
    payload: redacted,
    payloadHashSource: input.rawBody,
    now: input.now,
  });
}

export async function receiveLogisticsCallback(db: AppDatabase, input: { provider: LogisticsProvider; rawBody: string; signature?: string; now?: string }) {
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
    now: input.now,
  });
}

export async function receivePayoutCallback(db: AppDatabase, input: { provider: PayoutProvider; rawBody: string; signature?: string; now?: string }) {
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
    now: input.now,
  });
}

export function createRuntimeWorkerHandlers(db: AppDatabase, dependencies: RuntimeWorkerDependencies) {
  const commerceTurnModule = defineDomainModule<InboxEvent<WhatsAppInboundWebhookEvent, "whatsapp_message">, unknown>({
    schemaVersion: "neo-domain-module-registration-v1",
    domain: "commerce",
    adapterVersion: COMMERCE_CONVERSATION_DOMAIN_REGISTRATION.adapterVersion,
    turnContractVersion: "neo-commerce-whatsapp-turn-v1",
    runtime: COMMERCE_CONVERSATION_DOMAIN_REGISTRATION,
    handleTurn: async (turn) => {
      const event = turn.payload;
      let inbound = event.payload;
      const betaAuthorization = await authorizeClosedBetaInbound(db, dependencies.closedBeta, inbound, event.id, event.createdAt);
      if (!betaAuthorization.authorized) {
        return { version: "neo-platform-turn-result-v1", domain: "commerce", contractVersion: "neo-commerce-whatsapp-turn-v1", outcome: "closed_beta_not_invited", payload: { outcome: "closed_beta_not_invited", ignored: true } };
      }
      if (inbound.identityVerificationRequestId) {
        if (!dependencies.ninVerificationProvider || !dependencies.identityHashSecret) throw new Error("NIN verification runtime is not configured.");
        const identityVerification = await completeMerchantNinVerification(db, {
          requestId: inbound.identityVerificationRequestId,
          encryptionSecret: dependencies.identityHashSecret,
          provider: dependencies.ninVerificationProvider,
        });
        inbound = { ...inbound, identityVerification };
      }
      const provider = dependencies.whatsappDeliveryMode === "outbox"
        ? createOutboxWhatsAppProvider(db, dependencies.whatsappProvider, { sourceEventId: event.id, aggregateId: event.conversationKey, traceId: inboxTraceId(event) })
        : dependencies.whatsappProvider;
      const lateEvent = await isLateConversationEvent(db, event);
      if (lateEvent) await db.execute("UPDATE inbox_events SET write_eligible = 0 WHERE id = $1", [event.id]);
      const result = await ingestWhatsAppWebhook(db, {
        verifiedEvent: inbound,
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
        addressFlowId: dependencies.addressFlowId,
        paymentFlowId: dependencies.paymentFlowId,
        buyerCheckoutFlowId: dependencies.buyerCheckoutFlowId,
        buyerCheckoutFlowEnabled: dependencies.buyerCheckoutFlowEnabled,
        sellerCatalogImportEnabled: dependencies.sellerCatalogImportEnabled,
        verificationFlowId: dependencies.verificationFlowId,
        identityHashSecret: dependencies.identityHashSecret,
        uploadStorage: dependencies.uploadStorage,
        payoutTransfersEnabled: dependencies.payoutTransfersEnabled,
        automatedCommerceWritesEnabled: dependencies.automatedCommerceWritesEnabled,
        assistantDialoguePolicyEnabled: dependencies.assistantDialoguePolicyEnabled,
        assistantGroundedResponseEnabled: dependencies.assistantGroundedResponseEnabled,
        retentionSellerAttentionEnabled: dependencies.retentionSellerAttentionEnabled,
        retentionPostPurchaseEnabled: dependencies.retentionPostPurchaseEnabled,
        retentionReorderEnabled: dependencies.retentionReorderEnabled,
        retentionSavedIntentsEnabled: dependencies.retentionSavedIntentsEnabled,
        retentionAlertsEnabled: dependencies.retentionAlertsEnabled,
        retentionPersonalizationEnabled: dependencies.retentionPersonalizationEnabled,
        inboxEvent: { id: event.id, tenantId: event.tenantId, occurredAt: event.occurredAt, providerSequence: event.providerSequence, receiptOrder: event.receiptOrder },
        lateEvent,
      });
      const outcome = betaAuthorization.enrolled ? "closed_beta_enrolled" : lateEvent ? "late_read_only" : "processed";
      return {
        version: "neo-platform-turn-result-v1", domain: "commerce", contractVersion: "neo-commerce-whatsapp-turn-v1", outcome,
        payload: { outcome, duplicate: result.duplicate, chatSessionId: result.session.id, messageEventId: result.message.id },
      };
    },
  });
  const platformRoot = createPlatformCompositionRoot(commerceTurnModule);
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
          contractVersion: "neo-commerce-whatsapp-turn-v1", payload: event,
        });
        return result.payload;
      },
      payment_callback: async (_database, queuedEvent) => {
        const event = queuedEvent as InboxEvent<PaymentWebhookEvent, "payment_callback">;
        const provider = dependencies.whatsappDeliveryMode === "outbox"
          ? createOutboxWhatsAppProvider(db, dependencies.whatsappProvider, { sourceEventId: event.id, aggregateId: event.conversationKey, traceId: inboxTraceId(event) })
          : dependencies.whatsappProvider;
        const result = await processWhatsAppPaymentEvent(db, { provider: dependencies.paymentProvider.name, event: event.payload, whatsappProvider: provider });
        return { duplicate: result.duplicate, orderNumber: result.order.orderNumber, paymentId: result.payment.id };
      },
      payment_adjustment_callback: async (_database, event) => await processPaymentAdjustmentInboxEvent(db, event as InboxEvent<PaymentAdjustmentWebhookEvent>, dependencies.whatsappProvider.name),
      logistics_callback: async (_database, queuedEvent) => {
        const event = queuedEvent as InboxEvent<LogisticsTrackingWebhookEvent, "logistics_callback">;
        const result = await processTrackingWebhookEvent(db, { provider: dependencies.logisticsProvider.name, event: event.payload });
        const provider = dependencies.whatsappDeliveryMode === "outbox"
          ? createOutboxWhatsAppProvider(db, dependencies.whatsappProvider, { sourceEventId: event.id, aggregateId: event.conversationKey, traceId: inboxTraceId(event) })
          : dependencies.whatsappProvider;
        await ensureWhatsAppShipmentMilestone(db, { order: result.order, shipmentStatus: result.shipment.status, provider, now: event.occurredAt });
        return { duplicate: result.duplicate, orderNumber: result.order.orderNumber, shipmentId: result.shipment.id };
      },
      payout_callback: async (_database, event) => await processPayoutCallbackEvent(db, event as InboxEvent<PayoutTransferProviderEvent>),
    },
    outbox: {
      whatsapp_send: async (_database, command) => await deliverWhatsAppOutboxCommand(db, command as OutboxCommand<WhatsAppSendCommandPayload>, dependencies.whatsappProvider),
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
  const queueDirectory = createDomainQueueDirectory(commerceQueue, ...(dependencies.domainQueueRegistrations ?? []));
  return {
    async inbox(event: InboxEvent) {
      return await dispatchDomainInbox(db, queueDirectory, event);
    },
    async outbox(command: OutboxCommand) {
      return await dispatchDomainOutbox(db, queueDirectory, command) as { providerReference?: string; response?: unknown } | void;
    },
    async afterOutboxFailure(command: OutboxCommand, error: unknown) {
      if (command.commandType === "whatsapp_send") {
        await enqueueWhatsAppFlowFailureFallback(db, command as OutboxCommand<WhatsAppSendCommandPayload>, error);
      }
    },
  };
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
  if (event.providerSequence && row.latest_processed_sequence) return event.providerSequence <= row.latest_processed_sequence;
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

function isAmbiguousNetworkFailure(error: unknown): boolean {
  return /abort|connection|econn|fetch failed|network|socket|timed?\s*out|timeout/i.test(error instanceof Error ? error.message : String(error));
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
