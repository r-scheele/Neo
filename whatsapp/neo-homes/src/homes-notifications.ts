import type { AppDatabase } from '../../../platform/neo-api/src/shared/db';
import { AmbiguousProviderError, ProviderResponseError, startSingleSend, TransientProviderError, type OutboxCommand } from '../../../platform/neo-api/src/shared/durable-queue';
import type { UploadStorage } from '../../../platform/neo-api/src/shared/uploads';
import type { WhatsAppProvider, WhatsAppOutboundMessage } from '../../../platform/neo-api/src/shared/whatsapp-contracts';
import { publicHomesAreaLabel } from '../../../platform/neo-api/src/homes/homes-listings';
import { formatNaira, homesCostBreakdown, type HomesCostFee } from '../../../platform/neo-api/src/homes/homes-costs';
import { dispatchHomesMatchAlert, dispatchHomesListerConsentNotification, dispatchHomesIntroductionNotification, dispatchHomesMatchMedia, homesRentalCostNotificationAllowed, costListing, type HomesMatch, type PreparedHomesSend, type MatchAlertListing, type HomesMatchAlertCommandPayload, type HomesDomainNotificationCommandPayload } from '../../../platform/neo-api/src/homes/homes-matching';
import { homesMediaPreview } from './homes-native-media';
import { retireShownHomesOffer } from './homes-offers';

export async function deliverHomesDomainNotification(db: AppDatabase, command: OutboxCommand<HomesDomainNotificationCommandPayload>, provider: WhatsAppProvider, storage?: UploadStorage, mediaConfig?: { baseUrl: string; secret: string }, options?: { urgencyAccessEnabled?: boolean }): Promise<{ providerReference: string; response?: unknown }> {
  // Before any dispatch transaction: the journal write must not wait on the locks a send holds.
  // An introduction resolves its number at send time, so it names the recipient instead.
  await retireShownHomesOffer(db, { tenantId: command.tenantId, sourceEventId: command.id, traceId: command.traceId,
    ...(command.payload.kind === "introduction" ? { participantId: command.payload.recipientParticipantId } : { phoneNumber: command.payload.toPhoneNumber }) });
  if (command.payload.kind === "rental_cost_change") {
    const payload = command.payload;

    if (!await homesRentalCostNotificationAllowed(db, command as OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "rental_cost_change" }>>)) return { providerReference: `rental-cost-change:${command.id}:suppressed` };
    const send = await prepareHomesSend(provider, { toPhoneNumber: payload.toPhoneNumber, messageType: "text", body: "An apartment you expressed interest in has changed its rental costs. Review its current itemised Total package and charges paid separately before confirming anything further.", channelAddress: payload.channelAddress,
      commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10000, traceId: command.traceId } });
    // Asked again after the send guard's reads and as the last read before the call, so a STOP that arrived meanwhile still
    // counts. If either of these fails, nothing was sent and the notice is tried again.
    const allowed = await startSingleSend(db, command)
      .then(() => homesRentalCostNotificationAllowed(db, command as OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "rental_cost_change" }>>))
      .catch(() => { throw new TransientProviderError("Rental cost notice needs a retry. Nothing was sent."); });
    if (!allowed) return { providerReference: `rental-cost-change:${command.id}:suppressed` };
    try {
      const result = await send();
      return { providerReference: result.providerMessageId, response: result.rawPayload };
    } catch (error) {
      // Only a 4xx answer proves that Meta did not take it. 408 is a timeout, and `sendOnce` reports a 421 as unknown. After
      // anything else it may have arrived.
      if (error instanceof ProviderResponseError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
      throw new AmbiguousProviderError("The outcome of this rental cost notice is unknown.", error instanceof AmbiguousProviderError ? error.providerReference : undefined);
    }
  }
  if (command.payload.kind === "match_media") return await deliverHomesMatchMedia(db, command as OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "match_media" }>>, provider, storage, mediaConfig);
  if (command.payload.kind === "lister_consent") return await deliverListerConsentNotification(db, command as OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "lister_consent" }>>, provider);
  if (command.payload.kind === "introduction") return await deliverIntroductionNotification(db, command as OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "introduction" }>>, provider);
  return await deliverHomesMatchAlert(db, command as OutboxCommand<HomesMatchAlertCommandPayload>, provider, options);
}

/** Runs the send guard and allowance now, and leaves only the provider call for later. */
async function prepareHomesSend(provider: WhatsAppProvider, message: WhatsAppOutboundMessage): Promise<PreparedHomesSend> {
  return await provider.prepareMessageSend?.(message) ?? (() => provider.sendMessage(message));
}

export async function deliverHomesMatchAlert(db: AppDatabase, command: OutboxCommand<HomesMatchAlertCommandPayload>, provider: WhatsAppProvider, options?: { urgencyAccessEnabled?: boolean }): Promise<{ providerReference: string; response?: unknown }> {
return await dispatchHomesMatchAlert(db, command, async (current, listing, fees) => {
const message = matchAlertMessage(current, listing, fees);
return await prepareHomesSend(provider, {
    toPhoneNumber: command.payload.toPhoneNumber,
    ...message,
    channelAddress: command.payload.channelAddress,
    commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10_000, traceId: command.traceId },
  });
}, options);
}

async function deliverListerConsentNotification(db: AppDatabase, command: OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "lister_consent" }>>, provider: WhatsAppProvider): Promise<{ providerReference: string; response?: unknown }> {
return await dispatchHomesListerConsentNotification(db, command, async (match) => {
const body = "A qualified searcher is interested in your listing. Review whether to share both WhatsApp numbers. No contact details have been shared yet.";
const delivery = await provider.sendMessage({ toPhoneNumber: command.payload.toPhoneNumber, messageType: "interactive", body, interactive: { type: "button", body, buttons: [{ id: `homes:lister-consent:${match.id}:${command.payload.interestId}`, title: "Review consent" }, { id: `homes:lister-decline:${match.id}`, title: "Decline" }] }, channelAddress: command.payload.channelAddress, commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10_000, traceId: command.traceId } });
return delivery;
});
}

async function deliverIntroductionNotification(db: AppDatabase, command: OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "introduction" }>>, provider: WhatsAppProvider): Promise<{ providerReference: string; response?: unknown }> {
return await dispatchHomesIntroductionNotification(db, command, async (contacts) => {
const body = contacts.otherPhoneNumber === null
  ? "Your Neo Homes introduction is complete. The other person has chosen to keep their WhatsApp number private."
  : `Both people consented. You can now contact the other person on ${contacts.otherPhoneNumber}. This introduction is Neo Homes' terminal MVP outcome; Neo has not arranged rent, inspection, escrow, or tenancy.`;
const delivery = await provider.sendMessage({ toPhoneNumber: contacts.toPhoneNumber, messageType: "text", body, channelAddress: command.payload.channelAddress, commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10_000, traceId: command.traceId } });
return delivery;
});
}

async function deliverHomesMatchMedia(
  db: AppDatabase,
  command: OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "match_media" }>>,
  provider: WhatsAppProvider,
  storage: UploadStorage | undefined,
  mediaConfig?: { baseUrl: string; secret: string },
): Promise<{ providerReference: string; response?: unknown }> {
return await dispatchHomesMatchMedia(db, command, homesMediaPreview, async (message) => {
return await provider.sendMessage({
    ...message,
    toPhoneNumber: command.payload.toPhoneNumber,
    channelAddress: command.payload.channelAddress,
    commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10_000, traceId: command.traceId },
  });
}, storage, mediaConfig);
}

function matchAlertMessage(match: HomesMatch, listing: MatchAlertListing, fees: HomesCostFee[]): Pick<WhatsAppOutboundMessage, "messageType" | "body" | "interactive"> {
  const distance = match.distanceKm !== undefined ? ` It is ${match.distanceKm.toFixed(1)} km straight-line from your private reference.` : "";
  const rent = listing.rent_minor_units && listing.rent_period ? `${formatNaira(Number(listing.rent_minor_units))} ${listing.rent_period}` : "Ask before connecting";
  const costs = homesCostBreakdown(costListing(listing), fees);
  let body = [
    "One apartment matches your search.",
    "",
    `${listing.apartment_type ?? "Apartment"} • ${publicHomesAreaLabel(listing.area_label) ?? "Area shared privately"}`,
    `Rent: ${rent}`,
    ...costs.lines,
    `Total package${costs.complete ? "" : " not confirmed, known charges"}: ${formatNaira(costs.knownUpfrontMinorUnits)}`,
    "Confirm the terms before paying.",
    `Available: ${listing.availability_date ?? "Ask before connecting"}`,
    `Why it matches: ${match.reasons.join(", ")}.${distance}`,
    "",
    "Address and contacts stay private until mutual consent. Travel time needs fresh provider evidence and is never guaranteed.",
  ].join("\n");
  if (body.length > 1024) body = ["One apartment matches your search.", `Rent: ${rent}`,
    costs.complete ? `Total package: ${formatNaira(costs.knownUpfrontMinorUnits)}` : "Total package not confirmed.",
    "Open this apartment in Neo Homes to review every included charge and charge paid separately before confirming interest.",
    "Address and contacts stay private until mutual consent."].join("\n");
  return { messageType: "interactive", body, interactive: { type: "button", body, buttons: [{ id: `homes:interest:${match.id}`, title: "I'm interested" }, { id: `homes:decline:${match.id}`, title: "Not for me" }] } };
}
