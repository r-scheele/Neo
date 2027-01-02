import { readChatDraft } from "../../../platform/neo-api/src/commerce/chat-item-draft";
import { publishedCatalogueVariant } from "../../../platform/neo-api/src/commerce/catalog";
import { eligibleOwner } from "../../../platform/neo-api/src/commerce/personal-items";
import { listDemandRequests } from "../../../platform/neo-api/src/neo-core/demand-requests";
import { listReminders, type ReminderState } from "../../../platform/neo-api/src/neo-core/reminders";
import { redactedConversationHistory } from "../../../platform/neo-api/src/shared/conversation-about-neo";
import {
  boundContinuity, recordBoundOutcome, resolveBoundTarget,
  type TurnCandidate, type TurnContinuityState, type TurnGoal, type TurnOutcome, type TurnResolution, type TurnTarget,
} from "../../../platform/neo-api/src/shared/conversation-continuity";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { resolveCanonicalParticipant, type CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import { readHomeSearchActivity, reminderActivityStatus } from "./activity-turn";
import { otherHomeSearch } from "./property-watch";

export type { TurnContinuityState, TurnGoal, TurnTarget };
export type TurnContinuityScope = {
  context: CanonicalParticipantContext;
  chatSessionId?: string;
  /** Participant resolved by the turn's transaction. Required only when recording the outcome. */
  actorUserId?: string;
  homesTenantId?: string;
  now: string;
  quotedMessageId?: string;
  state?: TurnContinuityState;
};

type CandidateList = {
  state: TurnContinuityState; candidates: TurnCandidate[]; overflow: Set<TurnCandidate["kind"]>; alsoHasAppSearch: boolean;
};
const RESOLUTION_LIMIT = 100;
const PROMPT_LIMIT_PER_KIND = 4;

function binding(scope: TurnContinuityScope, sessionId: string, actorUserId: string) {
  return { sessionId, actorUserId, tenantId: scope.context.tenantId, routeId: scope.context.routeId, now: scope.now };
}

function shortLabel(value: string | null | undefined, fallback: string) {
  return (value?.replace(/[\p{Cc}\s]+/gu, " ").trim() || fallback).slice(0, 80);
}

export function referenceableReminder(state: ReminderState, operation?: TurnGoal["operation"]) {
  if (operation === "pause" || operation === "cancel") {
    return state === "scheduled" || state === "paused" || (operation === "cancel" && state === "sending");
  }
  return state !== "cancelled" && state !== "done";
}

async function readCandidates(db: AppDatabase, scope: TurnContinuityScope, goal?: TurnGoal): Promise<CandidateList | undefined> {
  const { context, chatSessionId, now, homesTenantId } = scope;
  const participant = await resolveCanonicalParticipant(db, context, { existingOnly: true });
  if (!participant || (scope.actorUserId && scope.actorUserId !== participant.userId) || !Number.isFinite(Date.parse(now))) return;
  const { userId } = participant;
  if (!await db.queryOne(`SELECT 1 FROM users u WHERE u.id=$1 AND ${eligibleOwner}`, [userId])) return;

  // Routed inbox turns use the route-bound conversation identity, not the phone-only legacy session.
  const session = chatSessionId && await db.queryOne(
    `SELECT 1 FROM chat_sessions WHERE id=$1 AND channel='whatsapp' AND (user_id=$2 OR user_id IS NULL)
       AND conversation_identity=$3 AND phone_number=$4`,
    [chatSessionId, userId, `whatsapp:${context.routeId}:${context.phoneNumber}`, context.phoneNumber],
  );
  if (chatSessionId && !session) return;
  const state = boundContinuity(binding(scope, chatSessionId ?? "", userId), session ? scope.state : undefined);
  const reference = goal?.reference;
  const kind = reference?.type === "selected" ? reference.target.kind : reference?.kind;
  const include = (candidate: TurnCandidate["kind"]) => !kind || kind === candidate;
  const homes = homesTenantId && include("home_search") ? await readHomeSearchActivity(db, {
    userId, now, homesTenantId, tenantId: context.tenantId, routeId: context.routeId, phone: participant.canonicalPhone,
    commerceOnly: true, limit: RESOLUTION_LIMIT + 1,
  }) : [];
  const reminders = include("reminder") ? await listReminders(db, { context, routeId: context.routeId, now }) : [];
  const requests = include("item_request") ? await listDemandRequests(db, userId, Date.parse(now)) : [];
  const frames = [state.focus, ...state.recent];
  const pointers = frames.flatMap(frame => frame ? [...frame.targets, ...(frame.target ? [frame.target] : [])] : []);
  const focusedFrame = scope.quotedMessageId
    ? state.recent.find(frame => frame.messageId === scope.quotedMessageId)
    : state.focus;
  const recentPointers = reference?.type === "recent" ? frames
    .filter(frame => frame && Date.parse(reference.from) <= Date.parse(frame.at) && Date.parse(frame.at) < Date.parse(reference.to))
    .flatMap(frame => frame ? [...frame.targets, ...(frame.target ? [frame.target] : [])] : []) : [];
  const productPointers = reference?.type === "recent" ? recentPointers : !reference || reference.type === "named" ? pointers
    : reference?.type === "selected" ? [reference.target]
    : focusedFrame ? [...focusedFrame.targets, ...(focusedFrame.target ? [focusedFrame.target] : [])] : [];
  const productIds = new Set(include("product_variant")
    ? productPointers.filter(ref => ref.kind === "product_variant").map(ref => ref.id) : []);
  const listingLimit = goal && include("listing") ? RESOLUTION_LIMIT + 1 : PROMPT_LIMIT_PER_KIND;
  const selectedListing = reference?.type === "selected" && reference.target.kind === "listing" ? reference.target.id : null;
  const listingRows = include("listing") ? await db.query<{
    reference: string; name: string | null; revision: number; created_at: string | null; state: string;
  }>(
    `SELECT i.reference, COALESCE(i.web_facts,i.facts)->>'name' AS name,
       CASE WHEN i.state='draft' THEN s.revision ELSE i.version END AS revision,
       s.created_at::text, i.state
     FROM neo_personal_items i LEFT JOIN personal_web_submissions s ON s.reference=i.reference AND s.user_id=$2
     WHERE i.participant_id=$2 AND ($3::text IS NULL OR i.reference=$3)
       AND ((s.tenant_id=$1 AND i.state='draft' AND s.creation_key LIKE 'chat:%' AND s.draft_until>clock_timestamp())
         OR ((s.tenant_id=$1 OR s.id IS NULL) AND i.state IN ('published','paused') AND i.expires_at>$5))
     ORDER BY s.created_at DESC NULLS LAST, i.reference LIMIT $4`, [context.tenantId, userId, selectedListing, listingLimit, now],
  ) : [];
  const listings: TurnCandidate[] = listingRows.slice(0, RESOLUTION_LIMIT).map(row => ({ kind: "listing", id: row.reference,
    revision: row.revision, label: shortLabel(row.name, "Listing"), state: row.state, updatedAt: row.created_at ?? undefined }));
  if (selectedListing && listings[0]?.state === "draft") {
    const draft = await readChatDraft(db, userId, selectedListing);
    if (!draft) listings.length = 0;
    else listings[0]!.revision = draft.version;
  }
  const products: TurnCandidate[] = [];
  for (const id of goal ? productIds : [...productIds].slice(0, PROMPT_LIMIT_PER_KIND)) {
    const product = await publishedCatalogueVariant(db, id, now);
    if (product) products.push({ kind: "product_variant", id, revision: product.variant.updatedAt, state: "available",
      label: shortLabel(product.product.title, "Catalogue item") });
  }
  const overflow: CandidateList["overflow"] = new Set();
  if (homes.length > RESOLUTION_LIMIT) overflow.add("home_search");
  // Existing readers cap at 100. At that boundary a singleton match is not proof of uniqueness.
  if (listingRows.length > RESOLUTION_LIMIT) overflow.add("listing");
  if (reminders.length >= RESOLUTION_LIMIT && goal?.operation !== "pause") overflow.add("reminder");
  const candidates: TurnCandidate[] = [
    ...homes.slice(0, RESOLUTION_LIMIT).map(row => ({ kind: "home_search" as const, id: row.id, revision: row.version,
      state: row.activityStatus,
      label: shortLabel([row.apartment_type, row.area_label].filter(Boolean).join(" in "), "Home search"), updatedAt: row.updated_at })),
    ...reminders.filter(row => referenceableReminder(row.state, goal?.operation)).map(row => ({
      kind: "reminder" as const, id: row.id, revision: row.version, state: reminderActivityStatus(row), label: shortLabel(row.text, "Reminder"),
    })),
    ...requests.filter(row => ["draft", "active", "paused"].includes(row.state)).map(row => ({
      kind: "item_request" as const, id: row.id, revision: row.version, state: row.state === "active" && row.requirements.notify === "none"
        ? "saved, alerts off" : row.state,
      label: shortLabel(row.requirements.product, "Saved item request"), updatedAt: row.updatedAt,
    })),
    ...listings,
    ...products,
  ];
  const alsoHasAppSearch = homes.length > 0 && reference?.type === "none" && kind === "home_search"
    && Boolean(await otherHomeSearch(db, userId, now));
  return { state, candidates, overflow, alsoHasAppSearch };
}

/** A bounded summary from live records. Chat bodies, raw reminders and internal ids stay out of the prompt. */
export async function loadTurnContext(db: AppDatabase, scope: TurnContinuityScope) {
  const snapshot = await db.transaction(tx => readCandidates(tx, scope));
  if (!snapshot) return;
  const perKind = new Map<TurnCandidate["kind"], number>();
  return snapshot.candidates.flatMap(({ kind, state, label }) => {
    const count = perKind.get(kind) ?? 0;
    if (count >= PROMPT_LIMIT_PER_KIND) return [];
    perKind.set(kind, count + 1);
    const text = kind === "reminder" ? "Reminder"
      : redactedConversationHistory({ recent: [{ from: "person", text: label.replace(/\S+@\S+/g, "[email]") }] }).recent[0]!.text;
    return [{ kind, state, label: text }];
  });
}

/** The same live records with their pointers, for a turn that lets the planner pick one. */
export async function readTurnRecords(db: AppDatabase, scope: TurnContinuityScope) {
  return db.transaction(async tx => {
    await tx.execute("SET LOCAL statement_timeout = '500ms'");
    // Read as for showing a record, so a list is not cut at the short prompt limit.
    return readCandidates(tx, scope, { operation: "show", reference: { type: "none" } });
  });
}

/** Call from the inbound transaction and dispatch through the existing domain ownership and confirmation checks. */
export async function resolveTurnTarget(db: AppDatabase, scope: TurnContinuityScope, goal: TurnGoal): Promise<TurnResolution> {
  if (["none", "start", "list"].includes(goal.operation)) return { status: "none" };
  const reference = goal.reference;
  const kind = "kind" in reference ? reference.kind : reference.type === "selected" ? reference.target.kind : undefined;
  const snapshot = await db.transaction(tx => readCandidates(tx, scope, goal));
  if (!snapshot) return { status: "stale" };
  const { state, candidates, overflow, alsoHasAppSearch } = snapshot;
  const result = resolveBoundTarget({ goal, state, candidates, quotedMessageId: scope.quotedMessageId });
  if (!scope.quotedMessageId && alsoHasAppSearch && result.status === "resolved") {
    return { status: "ambiguous", options: ["Your WhatsApp search", "Your Homes app search"] };
  }
  const exact = scope.quotedMessageId || ["quoted", "selected", "ordinal", "focus"].includes(reference.type);
  if (!exact && result.status === "resolved" && (kind ? overflow.has(kind) : overflow.size > 0)) {
    return { status: "ambiguous", options: [] };
  }
  return result;
}

/** Team A writes the returned pointers together with the rest of the owned chat session. */
export function recordTurnOutcome(scope: TurnContinuityScope, previous: TurnContinuityState | undefined, outcome: TurnOutcome) {
  if (!scope.chatSessionId || !scope.actorUserId) return previous;
  return recordBoundOutcome(binding(scope, scope.chatSessionId, scope.actorUserId), previous, outcome);
}
