import type { AppDatabase } from "../shared/db";
import {
  getNotificationPermission, getNotificationPreferences, setNotificationPurposeConsent, syncNotificationInbox, withNotificationParticipant,
} from "../shared/notifications/preferences";
import { listBuyerSavedIntents, removeBuyerSavedIntent } from "../shared/saved-intents";
import {
  applyDemandAlertReview, DemandRequestError, getDemandRequest, getDemandReview, openDemandReview,
  type DemandAlertChoice, type DemandRequest, type DemandReview,
} from "./demand-requests";

/**
 * Turning match alerts on for one private request (#976 phase C). The caller resolves the participant and the
 * route on the server. Nothing here sends a message. Consent is recorded only for `grantConsent`, the buyer's own tap.
 */

export type LegacyAlert = { id: string; label: string };
export type DemandAlertBlock =
  /** No working public item link yet, so the choice is not offered. */
  | { status: "unavailable" }
  | { status: "opted_out" }
  /** The separate item match alert consent is missing. */
  | { status: "consent_required" }
  /** Older saved searches may already alert for this. `replaceable` is the one that can be named and removed. */
  | { status: "overlap"; alerts: LegacyAlert[]; replaceable?: LegacyAlert }
  /** An older alert is on its way and its outcome is not known yet. */
  | { status: "send_in_progress" };

const key = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Active older searches that could alert for the same thing. Two wordings cannot be proved different, so every
 * product or search alert counts while its owner holds a legacy alert consent. `exact` names the same words.
 */
export async function legacyAlertOverlap(db: AppDatabase, participantId: string, requestId: string):
  Promise<(LegacyAlert & { exact: boolean })[]> {
  const consented = await db.queryOne(`SELECT 1 FROM buyer_notification_consents WHERE buyer_id = $1 AND status = 'granted'
    AND purpose IN ('restock_alert', 'price_alert', 'saved_search_match')`, [participantId]);
  if (!consented) return [];
  const request = await db.queryOne<{ product: string }>(
    "SELECT requirements->>'product' AS product FROM neo_demand_requests WHERE id = $1 AND participant_id = $2", [requestId, participantId]);
  return (await listBuyerSavedIntents(db, participantId)).filter((intent) => intent.intentType !== "cart")
    .map((intent) => ({
      id: intent.id, label: intent.label,
      exact: intent.intentType === "search" && key(intent.normalizedQuery ?? "") === key(request?.product ?? ""),
    }));
}

/** A queued or attempted alert frees its saved search only once its outcome is proved. */
async function sendInProgress(db: AppDatabase, savedIntentId: string) {
  return Boolean(await db.queryOne(`SELECT 1 FROM buyer_notification_deliveries delivery
    LEFT JOIN outbox_commands command ON command.id = delivery.outbox_command_id
    WHERE delivery.saved_intent_id = $1 AND (delivery.status = 'reconciling'
      OR (delivery.send_started_at IS NOT NULL AND delivery.status <> 'delivered' AND command.status IS DISTINCT FROM 'completed')
      OR (delivery.status = 'queued' AND command.status IS DISTINCT FROM 'completed' AND command.status IS DISTINCT FROM 'cancelled'))`,
  [savedIntentId]));
}

async function blocked(tx: AppDatabase, participantId: string, requestId: string, replaceSavedIntentId: string | undefined,
  available: boolean, consenting = false): Promise<DemandAlertBlock | { replaces?: LegacyAlert }> {
  if (!available) return { status: "unavailable" };
  const preferences = await getNotificationPreferences(tx, participantId);
  if (preferences.optedOut || preferences.marketingOptedOut) return { status: "opted_out" };
  if (!consenting && !(await getNotificationPermission(tx, participantId, "purpose", "item_match_alerts"))?.granted) {
    return { status: "consent_required" };
  }
  const overlap = await legacyAlertOverlap(tx, participantId, requestId);
  if (!overlap.length) {
    if (replaceSavedIntentId) throw new DemandRequestError("conflict", "That saved search has changed. Read it again.");
    return {};
  }
  const only = overlap.length === 1 && overlap[0].exact ? { id: overlap[0].id, label: overlap[0].label } : undefined;
  if (!only || only.id !== replaceSavedIntentId) {
    return { status: "overlap", alerts: overlap.map(({ id, label }) => ({ id, label })), ...(only ? { replaceable: only } : {}) };
  }
  return await sendInProgress(tx, only.id) ? { status: "send_in_progress" } : { replaces: only };
}

/** Holds the participant lock with every waiting STOP already applied. */
function withAppliedChoices<T>(db: AppDatabase, participantId: string, action: (tx: AppDatabase) => Promise<T>) {
  return withNotificationParticipant(db, participantId, async (tx, phone) => {
    while (!await syncNotificationInbox(tx, participantId, phone));
    return await action(tx);
  });
}

/** Holds the choice for approval. Nothing changes and no older search is removed yet. */
export async function openDemandAlertReview(db: AppDatabase, participantId: string, input: DemandAlertChoice & {
  tenantId: string; routeBinding: string; requestId: string; expectedVersion: number; available: boolean;
}, now = Date.now()): Promise<DemandAlertBlock | { status: "review"; review: DemandReview; replaces?: LegacyAlert }> {
  const { frequency, replaceSavedIntentId, tenantId, routeBinding, requestId, expectedVersion } = input;
  if (frequency !== "each_match" && frequency !== "daily_digest") throw new DemandRequestError("invalid_input", "Choose how often.");
  return await withAppliedChoices(db, participantId, async (tx) => {
    // Ownership first, so another participant's request answers as absent before anything about alerts.
    await getDemandRequest(tx, participantId, requestId, now);
    const check = await blocked(tx, participantId, requestId, replaceSavedIntentId, input.available);
    if ("status" in check) return check;
    const review = await openDemandReview(tx, participantId, {
      tenantId, routeBinding, action: "alerts", requestId, expectedVersion,
      choice: { frequency, ...(check.replaces ? { replaceSavedIntentId: check.replaces.id } : {}) },
    }, now);
    return { status: "review", review, ...(check.replaces ? { replaces: check.replaces } : {}) };
  });
}

/** Rechecks everything, then turns the alert on and removes the named older search in one transaction. */
export async function approveDemandAlert(db: AppDatabase, participantId: string, reviewId: string, routeBinding: string,
  options: { available: boolean; grantConsent?: boolean }, now = Date.now()): Promise<DemandAlertBlock | { status: "on"; request: DemandRequest; removed?: LegacyAlert }> {
  return await withAppliedChoices(db, participantId, async (tx) => {
    const review = await getDemandReview(tx, participantId, reviewId, routeBinding, now);
    if (review?.action !== "alerts") throw new DemandRequestError("conflict", "That review is no longer open. Read the request again.");
    const { replaceSavedIntentId } = review.proposal as DemandAlertChoice;
    // The tap on a disclosure is the consent. The review is only read while still open, so a STOP that closed it
    // leaves consent off. Consent is written last: the caller keeps its transaction after a refusal, so anything
    // that can stop the alert is checked first.
    const consenting = Boolean(options.grantConsent);
    if (consenting) {
      const request = await getDemandRequest(tx, participantId, review.requestId!, now);
      if (request.state !== "active" || request.version !== review.expectedVersion) {
        throw new DemandRequestError("conflict", "That review is no longer open. Read the request again.");
      }
    }
    const check = await blocked(tx, participantId, review.requestId!, replaceSavedIntentId, options.available, consenting);
    if ("status" in check) return check;
    if (consenting) await setNotificationPurposeConsent(tx, participantId, "item_match_alerts", true);
    const { request } = await applyDemandAlertReview(tx, participantId, reviewId, routeBinding, now);
    if (check.replaces) await removeBuyerSavedIntent(tx, participantId, check.replaces.id);
    return { status: "on", request, ...(check.replaces ? { removed: check.replaces } : {}) };
  });
}
