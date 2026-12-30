import { neoBrand } from "../../../platform/neo-api/src/shared/brand";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { declineHomesConfirmation } from "../../../platform/neo-api/src/homes/homes-confirmation-decline";
import { normalizeNigerianWhatsAppPhone } from "../../../platform/neo-api/src/shared/phone";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { HomesSupplyConversationResult } from "./homes-conversation";
import { HOMES_OFFER_PURPOSE, HOMES_OFFER_TTL_MS, renderHomesOffer } from "./homes-offers";
import { homesReply, type HomesChoice } from "./homes-replies";
import { confirmHomesInterest, confirmAndQueueHomesIntroduction, declineHomesIntroduction, declineHomesMatch, queueHomesListerConsentNotification, queueHomesMatchMediaNotifications, stageHomesInterest, stageHomesListerConsent, withdrawHomesInterest } from "../../../platform/neo-api/src/homes/homes-matching";

export async function processHomesConnectionConversation(db: AppDatabase, input: {
  tenantId: string; conversationIdentity: string; routeId: string; sourceEventId: string; traceId: string;
  event: WhatsAppInboundWebhookEvent; now?: string;
}): Promise<HomesSupplyConversationResult | undefined> {
  const body = input.event.body?.trim() ?? "";
  const participant = await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2", [input.tenantId, normalizeNigerianWhatsAppPhone(input.event.fromPhoneNumber)]);
  if (!participant) return undefined;
  const now = input.now ?? new Date().toISOString();
  const notNow = body.match(/^homes:connection:not-now(?::([0-9a-f-]{36}))?$/i);
  if (notNow) {
    const declined = notNow[1] ? await declineHomesConfirmation(db, { tenantId: input.tenantId, confirmationId: notNow[1], actorId: input.event.fromPhoneNumber, conversationIdentity: input.conversationIdentity, now }) : undefined;
    const reply = declined?.status === "already_confirmed" ? "That was already confirmed, so “Not now” did not undo it."
      : declined?.actionType.startsWith("permit_matched_") ? "No new permission was given. Nothing changed."
        : declined?.actionType === "accept_self_visit" ? "You have not accepted that visit time. Your visit is unchanged."
        : "No contact details were shared. Your current Homes request remains unchanged.";
    return text("homes_connection_review_kept", reply, declined?.status === "cancelled" ? 1 : 0);
  }
  const interestClick = body.match(/^homes:interest:([0-9a-f-]{36})$/i);
  if (interestClick) {
    try {
      const staged = await stageHomesInterest(db, { tenantId: input.tenantId, matchId: interestClick[1], seekerParticipantId: participant.id, actorId: input.event.fromPhoneNumber, conversationIdentity: input.conversationIdentity, sourceEventId: input.sourceEventId, traceId: input.traceId, expiresAt: new Date(Date.parse(now) + 15 * 60_000).toISOString(), now });
      if (`${staged.summary}\n\nConfirm your interest?`.length > 1024) return text("homes_interest_review_in_app", `Open this apartment in the ${neoBrand("neo").name} app to review every included charge and charge paid separately before confirming interest.`, 1, staged.interestId);
      return await review(db, input, participant.id, interestClick[1]!, now, "homes_interest_review_ready", HOMES_OFFER_PURPOSE.interest, `${staged.summary}\n\nConfirm your interest?`, staged.token, "Confirm interest", staged.interestId);
    } catch { return text("homes_interest_rejected", "That match is no longer current or does not belong to your search. Nothing changed.", 0); }
  }
  const seekerDecline = body.match(/^homes:decline:([0-9a-f-]{36})$/i);
  if (seekerDecline) {
    try { await declineHomesMatch(db, { tenantId: input.tenantId, matchId: seekerDecline[1], seekerParticipantId: participant.id, sourceEventId: input.sourceEventId, traceId: input.traceId, now }); return text("homes_match_declined", "Got it. Neo will not continue this match.", 1); }
    catch { return text("homes_match_decline_rejected", "That match is no longer available. Nothing changed.", 0); }
  }
  const consentClick = body.match(/^homes:lister-consent:([0-9a-f-]{36}):([0-9a-f-]{36})$/i);
  if (consentClick) {
    try {
      const staged = await stageHomesListerConsent(db, { tenantId: input.tenantId, matchId: consentClick[1], interestId: consentClick[2], listerParticipantId: participant.id, actorId: input.event.fromPhoneNumber, conversationIdentity: input.conversationIdentity, sourceEventId: input.sourceEventId, expiresAt: new Date(Date.parse(now) + 15 * 60_000).toISOString(), now });
      return await review(db, input, participant.id, consentClick[1]!, now, "homes_lister_consent_review_ready", HOMES_OFFER_PURPOSE.listerConsent, `${staged.summary}\n\nConfirm contact sharing?`, staged.token, "Confirm sharing", consentClick[2]!);
    } catch { return text("homes_lister_consent_rejected", "That introduction request is no longer current or is not for your listing. Nothing changed.", 0); }
  }
  const listerDecline = body.match(/^homes:lister-decline:([0-9a-f-]{36})$/i);
  if (listerDecline) {
    try { await declineHomesIntroduction(db, { tenantId: input.tenantId, matchId: listerDecline[1], listerParticipantId: participant.id, sourceEventId: input.sourceEventId, traceId: input.traceId, now }); return text("homes_introduction_declined", "The introduction was declined. No contact details were shared.", 1); }
    catch { return text("homes_introduction_decline_rejected", "That request is no longer available. Nothing changed.", 0); }
  }
  if (/^confirm:homes:express_interest:/i.test(body)) {
    const record = await confirmationRecord(db, input.tenantId, body);
    if (!record) return text("homes_interest_confirmation_rejected", "That interest action is invalid. Nothing changed.", 0);
    try {
      const confirmed = await confirmHomesInterest(db, { tenantId: input.tenantId, interestId: record.subjectId, seekerParticipantId: participant.id, actorId: input.event.fromPhoneNumber, conversationIdentity: input.conversationIdentity, token: body, confirmationEventId: input.sourceEventId, traceId: input.traceId, now });
      if (input.event.channelAddress) {
        await queueHomesMatchMediaNotifications(db, { tenantId: input.tenantId, matchId: confirmed.matchId, seekerParticipantId: participant.id, routeId: input.routeId, channelAddress: input.event.channelAddress, traceId: input.traceId, now });
        await queueHomesListerConsentNotification(db, { tenantId: input.tenantId, matchId: confirmed.matchId, interestId: confirmed.interestId, listerParticipantId: confirmed.listerParticipantId, routeId: input.routeId, channelAddress: input.event.channelAddress, sourceEventId: input.sourceEventId, traceId: input.traceId });
      }
      return text("homes_interest_expressed", "Your interest was sent. No contact details were shared. Neo will ask the person who listed this apartment for consent.", 1, confirmed.interestId, [{ id: `homes:withdraw-interest:${confirmed.interestId}`, title: "Withdraw interest" }, { id: "my options", title: "Current options" }]);
    } catch { return text("homes_interest_confirmation_rejected", "That interest confirmation is stale, expired, or not yours. Nothing changed.", 0); }
  }
  if (/^confirm:homes:consent_introduction:/i.test(body)) {
    const record = await confirmationRecord(db, input.tenantId, body);
    if (!record) return text("homes_introduction_confirmation_rejected", "That contact-sharing action is invalid. Nothing changed.", 0);
    const payload = record.payload as { matchId?: string; listerParticipantId?: string };
    try {
      const introduced = await confirmAndQueueHomesIntroduction(db, {
        tenantId: input.tenantId, matchId: payload.matchId ?? "", interestId: record.subjectId, listerParticipantId: participant.id,
        actorId: input.event.fromPhoneNumber, conversationIdentity: input.conversationIdentity, token: body,
        confirmationEventId: input.sourceEventId, traceId: input.traceId, now,
      }, { routeId: input.routeId, channelAddress: input.event.channelAddress });
      if (!introduced.allowed) return text("homes_introduction_delivery_blocked", introduced.reply, 0);
      return text("homes_introduction_created", "Both people consented. The introduction is complete. Contact details follow each person's privacy settings.", introduced.value.replayed ? 0 : 1, introduced.value.introductionId, [{ id: "my options", title: "Current options" }]);
    } catch { return text("homes_introduction_confirmation_rejected", "I couldn’t confirm that contact-sharing request. Nothing changed.", 0); }
  }
  const withdrawClick = body.match(/^homes:withdraw-interest:([0-9a-f-]{36})$/i);
  if (withdrawClick || /^withdraw interest$/i.test(body)) {
    const interest = await db.queryOne<{ id: string }>("SELECT id FROM homes_interests WHERE tenant_id = $1 AND seeker_participant_id = $2 AND status IN ('review','expressed') AND ($3::text IS NULL OR id=$3) ORDER BY updated_at DESC, id DESC LIMIT 1", [input.tenantId, participant.id, withdrawClick?.[1] ?? null]);
    if (!interest) return text("homes_interest_not_found", "You have no current interest to withdraw.", 0);
    await withdrawHomesInterest(db, { tenantId: input.tenantId, interestId: interest.id, seekerParticipantId: participant.id, sourceEventId: input.sourceEventId, traceId: input.traceId, now });
    return text("homes_interest_withdrawn", "Your interest was withdrawn. No contact details will be shared.", 1);
  }
  return undefined;
}

async function confirmationRecord(db: AppDatabase, tenantId: string, token: string): Promise<{ subjectId: string; payload: unknown } | undefined> {
  const id = token.split(":")[3]; if (!id) return undefined;
  const row = await db.queryOne<{ subject_id: string; canonical_payload_json: string }>("SELECT subject_id, canonical_payload_json FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = 'homes'", [id, tenantId]);
  return row ? { subjectId: row.subject_id, payload: JSON.parse(row.canonical_payload_json) } : undefined;
}
/** The consent question through the engine: confirming is restricted to its button or exact label. */
async function review(db: AppDatabase, input: Parameters<typeof processHomesConnectionConversation>[1], participantId: string, matchId: string, now: string,
  outcome: string, purpose: string, body: string, token: string, title: string, id: string): Promise<HomesSupplyConversationResult> {
  const search = await db.queryOne<{ id: string; version: number }>("SELECT s.id, s.version FROM homes_matches m JOIN homes_search_subscriptions s ON s.id = m.subscription_id AND s.tenant_id = m.tenant_id WHERE m.tenant_id = $1 AND m.id = $2", [input.tenantId, matchId]);
  const message = search && await renderHomesOffer(db, input, { subscriptionId: search.id, participantId, version: search.version }, {
    version: "1", purpose, body, scope: { participant: participantId, workspace: input.tenantId, goal: search.id },
    expiresAt: new Date(Date.parse(now) + HOMES_OFFER_TTL_MS).toISOString(),
    choices: [
      { key: "confirm", label: title, action: { id: purpose, args: { reply: token } }, effect: "consequential" },
      { key: "not-now", label: "Not now", action: { id: purpose, args: { reply: `homes:connection:not-now:${token.split(":")[3]}` } }, effect: "read" },
    ],
  }, now);
  if (!message) return text("homes_connection_review_unavailable", "That request could not be shown in full. No contact details were shared.", 0);
  return { outcome, listingId: id, writes: 1, message };
}
function text(outcome: string, body: string, writes: 0 | 1, id?: string, choices: HomesChoice[] = []): HomesSupplyConversationResult { return { outcome, message: homesReply(body, choices), writes, ...(id ? { listingId: id } : {}) }; }
