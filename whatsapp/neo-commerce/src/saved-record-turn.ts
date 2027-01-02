import { operationErrorMetadata } from "../../../platform/neo-api/src/neo-core/operation-telemetry";
import type { SavedRecord, SavedRecordChoice } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { maskLongNumbers, redactedConversationHistory } from "../../../platform/neo-api/src/shared/conversation-about-neo";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { listingView } from "./listing-view";
import { presentPrivateReply } from "./private-presentation";
import { reviewHomeFocus, type TurnFocus } from "./property-watch";
import { handleSavedRequestTurn } from "./saved-requests";
import { REMINDER_WAITING, reminderWaiting, taskConversation } from "./task-conversation";
import { readTurnRecords, resolveTurnTarget, type TurnContinuityScope, type TurnGoal, type TurnTarget } from "./turn-continuity";

// The sender's saved records on one turn: what the planner may point at, and what opening one shows.
// Nothing here changes a record. Every change keeps the owning card's own button and confirmation.

const PER_KIND = 10;

/** `reminder` is the one last opened, as it is now. */
export type SavedRecords = { records: SavedRecord[]; targets: Map<string, TurnTarget>; reminder?: TurnTarget };

const safe = (label: string) => maskLongNumbers(redactedConversationHistory({
  recent: [{ from: "person", text: label.replace(/\S+@\S+/g, "[email]") }] }).recent[0]!.text);

/** A failed or slow read never stops a turn: the planner then works without records. */
export async function loadSavedRecords(db: AppDatabase, scope: TurnContinuityScope,
  kinds: readonly SavedRecord["kind"][]): Promise<SavedRecords | undefined> {
  try {
    const snapshot = await readTurnRecords(db, scope);
    if (!snapshot) return;
    const records: SavedRecord[] = [], targets = new Map<string, TurnTarget>(), counts = new Map<string, number>();
    const focus = snapshot.state.focus;
    const pointer = focus?.target ?? (focus?.targets.length === 1 ? focus.targets[0] : undefined);
    let reminder: TurnTarget | undefined;
    for (const candidate of snapshot.candidates) {
      const kind = kinds.find(value => value === candidate.kind);
      const count = counts.get(candidate.kind) ?? 0;
      if (!kind || count >= PER_KIND) continue;
      counts.set(kind, count + 1);
      const id = "record_" + (records.length + 1);
      // Reminder text is never given to a model.
      records.push({ id, kind, label: kind === "reminder" ? "a reminder" : safe(candidate.label), state: candidate.state });
      targets.set(id, { kind, id: candidate.id, revision: candidate.revision });
      // By id alone: its version moves when its own card or a delivery changes it.
      if (kind === "reminder" && pointer?.kind === kind && pointer.id === candidate.id) reminder = targets.get(id);
    }
    return records.length ? { records, targets, ...(reminder && { reminder }) } : undefined;
  } catch (error) {
    console.warn("whatsapp.saved_records.unread", operationErrorMetadata(error));
    return;
  }
}

export type SavedRecordTurn = {
  event: WhatsAppInboundWebhookEvent;
  scope: TurnContinuityScope;
  context: CanonicalParticipantContext;
  userId: string;
  phone: string;
  loaded: SavedRecords;
  choice: SavedRecordChoice;
  focus?: TurnFocus;
  routeBinding: string;
  ownerEntry?: string;
  /** Lets a price sent next apply to the draft just opened, as after opening it by tap. */
  listingTurn: NonNullable<Parameters<typeof listingView>[4]>;
  alertsAvailable: boolean;
  deliveryAvailableAt?: (dueAt: string) => Promise<boolean>;
};

const text = (body: string): WhatsAppOutboundMessagePayload => ({ messageType: "text", body });
const gone = "I couldn’t find that one any more. Nothing was changed.";
const VIEWS: ReadonlyArray<SavedRecordChoice["operation"]> = ["show", "continue"];
const REQUEST_ACTIONS = { show: "show", continue: "show", revise: "show", pause: "pause", resume: "resume", cancel: "cancel", complete: "fulfil" } as const;

export async function savedRecordReply(tx: AppDatabase, turn: SavedRecordTurn): Promise<{ message: WhatsAppOutboundMessagePayload; target?: TurnTarget; listed?: boolean }> {
  const { choice, loaded, scope, userId, event } = turn;
  const picked = choice.id ? loaded.targets.get(choice.id) : choice.focus ? loaded.reminder : undefined;
  if (choice.id && !picked) return { message: text(gone) };
  const reference: TurnGoal["reference"] = picked ? { type: "selected", target: picked }
    : choice.words ? { type: "named", kind: choice.kind, hint: choice.words } : { type: "none", kind: choice.kind };
  if (choice.kind === "reminder" && await reminderWaiting(tx, { tenantId: scope.context.tenantId, routeId: scope.context.routeId, userId, now: scope.now })) {
    return { listed: true, message: text(REMINDER_WAITING) };
  }
  // The reminder “that one” meant is no longer there, so another is never opened in its place.
  const found = choice.focus && !picked ? { status: "none" as const } : await resolveTurnTarget(tx, scope, { operation: choice.operation, reference });
  if (choice.kind === "reminder" && found.status !== "resolved") {
    // Neo can’t tell which one, so it lists them to choose from. The list changes nothing.
    const list = await taskConversation(tx, { tenantId: scope.context.tenantId, routeId: scope.context.routeId, userId, now: scope.now,
      context: turn.context, eventId: event.eventId, deliveryAvailableAt: turn.deliveryAvailableAt, text: "show my reminders" });
    // After a list, “that one” no longer means the reminder opened before it.
    return { listed: true, message: list ? presentPrivateReply("reminder", list) : text("Which reminder do you mean? Nothing was changed.") };
  }
  if (found.status === "ambiguous") {
    const names = found.options.join(" or ");
    return { message: text(names ? `Which one do you mean: ${names}? Nothing was changed.` : "Which one do you mean? Nothing was changed.") };
  }
  if (found.status !== "resolved") return { message: text(gone) };
  const { target } = found;
  const unchanged = VIEWS.includes(choice.operation) ? "" : "Nothing has changed yet.\n";
  if (target.kind === "home_search") {
    const reply = await reviewHomeFocus(tx, { tenantId: scope.context.tenantId, routeId: scope.context.routeId, phone: turn.phone,
      userId, now: scope.now, focus: turn.focus, homesBrowseTenantId: scope.homesTenantId },
      "resume_home", false, { id: target.id, version: Number(target.revision), card: true });
    return { target, message: presentPrivateReply("property", { ...reply, body: unchanged + reply.body }) };
  }
  if (target.kind === "reminder") {
    const reply = await taskConversation(tx, { tenantId: scope.context.tenantId, routeId: scope.context.routeId, userId, now: scope.now,
      context: turn.context, eventId: event.eventId, deliveryAvailableAt: turn.deliveryAvailableAt, openReminderId: target.id });
    // The card's words are stored with its buttons, so nothing is put in front of them.
    return reply ? { target, message: presentPrivateReply("reminder", reply) } : { message: text(gone) };
  }
  if (target.kind === "item_request") {
    const reply = await handleSavedRequestTurn(tx, { participantId: userId, tenantId: scope.context.tenantId, routeBinding: turn.routeBinding,
      inboundEventId: event.eventId, alertsAvailable: turn.alertsAvailable, controlId: `saved-request:${REQUEST_ACTIONS[choice.operation]}:${target.id}:${target.revision}` });
    return reply ? { target, message: presentPrivateReply("saved", { body: reply.replyText, choices: reply.controls }) } : { message: text(gone) };
  }
  const reply = await listingView(tx, { ...event, messageType: "interactive", body: "listing:" + target.id }, userId, turn.ownerEntry, turn.listingTurn);
  return reply ? { target, message: presentPrivateReply("listing", { ...reply, body: unchanged + reply.body }) } : { message: text(gone) };
}
