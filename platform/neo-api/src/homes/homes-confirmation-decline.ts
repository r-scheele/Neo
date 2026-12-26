import type { AppDatabase } from "../shared/db";
import { cancelDomainConfirmation, PlatformDomainConfirmationError, type DomainConfirmationRegistration } from "../shared/platform/domain-confirmation";
import { CONSENT_CONFIRMATION, INTEREST_CONFIRMATION } from "./homes-matching";
import { MEDIA_PERMISSION_CONFIRMATION } from "./homes-photos";
import { SEARCH_ACTIONS } from "./homes-searches";
import { VISIT_ACCEPTANCE_CONFIRMATION } from "./homes-visit-confirmation";

const DECLINABLE: DomainConfirmationRegistration<"homes", string, unknown>[] = [SEARCH_ACTIONS, INTEREST_CONFIRMATION, CONSENT_CONFIRMATION, MEDIA_PERMISSION_CONFIRMATION, VISIT_ACCEPTANCE_CONFIRMATION];

export type HomesConfirmationDecline = { actionType: string; subjectId: string; status: "cancelled" | "already_confirmed" | "closed" };
type Row = { action_type: string; subject_id: string; payload_digest: string; status: string };

/**
 * "Not now" on a Homes review: cancels that one pending confirmation, only for the actor and chat it
 * was staged for. Undefined when they have no such confirmation.
 */
export async function declineHomesConfirmation(db: AppDatabase, input: {
  tenantId: string; confirmationId: string; actorId: string; conversationIdentity: string; now?: string;
}): Promise<HomesConfirmationDecline | undefined> {
  const read = async () => await db.queryOne<Row>(
    `SELECT action_type, subject_id, payload_digest, status FROM platform_pending_confirmations
     WHERE id = $1 AND tenant_id = $2 AND domain = 'homes' AND actor_id = $3 AND session_id = $4`,
    [input.confirmationId, input.tenantId, input.actorId, input.conversationIdentity],
  );
  let row = await read();
  const registration = DECLINABLE.find((item) => row && row.action_type in item.codecs);
  if (!row || !registration) return undefined;
  if (row.status === "awaiting_confirmation") {
    try {
      await cancelDomainConfirmation(db, registration, {
        tenantId: input.tenantId, token: `confirm:homes:${row.action_type}:${input.confirmationId}:${row.payload_digest}`,
        actorId: input.actorId, subjectId: row.subject_id, sessionId: input.conversationIdentity, now: input.now,
      });
      return { actionType: row.action_type, subjectId: row.subject_id, status: "cancelled" };
    } catch (error) {
      // Another turn closed it first: report where it ended up.
      if (!(error instanceof PlatformDomainConfirmationError) || error.code !== "not_open") throw error;
      row = (await read())!;
    }
  }
  return { actionType: row.action_type, subjectId: row.subject_id, status: row.status === "completed" ? "already_confirmed" : "closed" };
}

/**
 * The newest open review that is sent without a stored offer (publication, photo or video
 * permission, visit time), unless a listing, search or renter question in this chat moved on since.
 */
export async function findUnofferedHomesReview(db: AppDatabase, input: {
  tenantId: string; participantId: string; actorId: string; conversationIdentity: string; now: string;
}): Promise<{ id: string; actionType: string; payloadDigest: string; createdAt: string } | undefined> {
  const row = await db.queryOne<{ id: string; action_type: string; payload_digest: string; created_at: string }>(
    `SELECT c.id, c.action_type, c.payload_digest, c.created_at FROM platform_pending_confirmations c
     WHERE c.tenant_id = $1 AND c.domain = 'homes' AND c.actor_id = $2 AND c.session_id = $3
       AND c.status = 'awaiting_confirmation' AND c.expires_at > $4
       AND c.action_type IN ('publish_listing', 'permit_matched_media', 'permit_matched_videos', 'accept_self_visit')
       AND NOT EXISTS (SELECT 1 FROM homes_listings l WHERE l.tenant_id = c.tenant_id AND l.owner_participant_id = $5
         AND l.conversation_identity = c.session_id AND l.status IN ('draft', 'review') AND l.id <> c.subject_id AND l.updated_at > c.created_at)
       AND NOT EXISTS (SELECT 1 FROM homes_search_subscriptions s WHERE s.tenant_id = c.tenant_id AND s.participant_id = $5
         AND s.conversation_identity = c.session_id AND s.status = 'draft' AND s.updated_at > c.created_at)
       AND NOT EXISTS (SELECT 1 FROM homes_renter_context r WHERE r.tenant_id = c.tenant_id AND r.participant_id = $5
         AND r.pending_kind IS NOT NULL AND r.updated_at > c.created_at)
     ORDER BY c.created_at DESC, c.id DESC LIMIT 1`,
    [input.tenantId, input.actorId, input.conversationIdentity, input.now, input.participantId],
  );
  return row ? { id: row.id, actionType: row.action_type, payloadDigest: row.payload_digest, createdAt: row.created_at } : undefined;
}
