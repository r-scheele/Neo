import type { ConversationGoalRecord } from "./conversation-goals";

export type FocusScope = { actorUserId: string; chatSessionId: string; tenantId: string; routeId: string };
export type FocusReference = { kind: string; id: string; version?: string | number };
export type ConversationFocus = FocusScope & { reference: FocusReference; expiresAt: string };

export function recordFocus(scope: FocusScope, reference: FocusReference, expiresAt: string): ConversationFocus {
  const { actorUserId, chatSessionId, tenantId, routeId } = scope;
  const { kind, id, version } = reference;
  return { actorUserId, chatSessionId, tenantId, routeId, expiresAt,
    reference: version === undefined ? { kind, id } : { kind, id, version } };
}

function identifier(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validFocus(focus: ConversationFocus | undefined, now: string): focus is ConversationFocus {
  if (!focus || typeof focus.expiresAt !== "string" || !(Date.parse(focus.expiresAt) > Date.parse(now))) return false;
  const ref = focus.reference;
  return [focus.actorUserId, focus.chatSessionId, focus.tenantId, focus.routeId, ref?.kind, ref?.id].every(identifier)
    && (ref.version === undefined || identifier(ref.version) || (Number.isSafeInteger(ref.version) && Number(ref.version) >= 0));
}

type Resolution =
  | { status: "current"; reference: FocusReference }
  | { status: "previous"; goal: ConversationGoalRecord }
  | { status: "none" | "switch" | "ambiguous" | "stale" };

// Callers supply live candidates from the verified route and owner. Resolution never grants permission.
export function resolveFocus(input: {
  scope: FocusScope;
  now: string;
  focus?: ConversationFocus;
  references: readonly FocusReference[];
  goals?: readonly ConversationGoalRecord[];
  mode?: "current" | "previous" | "switch";
}): Resolution {
  const { mode, scope, focus, references } = input;
  if (mode === "switch") return { status: "switch" };
  if (![scope.actorUserId, scope.chatSessionId, scope.routeId, scope.tenantId].every(identifier)) return { status: "stale" };
  if (focus && (!validFocus(focus, input.now) || focus.actorUserId !== scope.actorUserId || focus.chatSessionId !== scope.chatSessionId
      || focus.routeId !== scope.routeId || focus.tenantId !== scope.tenantId)) return { status: "stale" };
  if (mode === "previous") {
    const goals = input.goals?.filter(goal => goal.status === "suspended" && goal.actorUserId === scope.actorUserId
      && goal.chatSessionId === scope.chatSessionId) ?? [];
    if (goals.length > 1) return { status: "ambiguous" };
    return goals[0] ? { status: "previous", goal: goals[0] } : { status: "none" };
  }
  if (!focus) return { status: references.length > 1 ? "ambiguous" : "none" };
  const ref = focus.reference;
  const live = references.find(r => r.kind === ref.kind && r.id === ref.id && r.version === ref.version);
  if (!live) return { status: "stale" };
  if (references.length > 1) return { status: "ambiguous" };
  return { status: "current", reference: live };
}
