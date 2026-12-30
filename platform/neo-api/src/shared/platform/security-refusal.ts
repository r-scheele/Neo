import { insertAuditLogAsync } from "../audit";
import type { AppDatabase } from "../db";

export type DisclosureDenialReason =
  | "unresolved_subject"
  | "field_outside_purpose"
  | "grant_mismatch"
  | "grant_expired"
  | "introduction_unavailable"
  | "recipient_unavailable"
  | "contact_hidden";

type SecurityDecision =
  | { event: "prompt_injection_signal"; reason: "untrusted_instruction_signal" }
  | { event: "unauthorized_tool_blocked"; reason: "choice_outside_scope" }
  | { event: "outbound_pii_guard_triggered"; reason: DisclosureDenialReason };

export async function recordExternalContentDecision(db: AppDatabase, eventId: string, decision: SecurityDecision): Promise<void> {
  await insertAuditLogAsync(db, {
    actor: { actorType: "system", actorId: "external-content-policy" },
    action: decision.event,
    entityType: "external_content_decision",
    entityId: eventId,
    before: null,
    after: { reason: decision.reason },
  });
}

export async function refuseExternalContentAction<T extends SecurityDecision>(
  db: AppDatabase, eventId: string, decision: T,
): Promise<{ allowed: false; reason: T["reason"]; reply: string }> {
  await recordExternalContentDecision(db, eventId, decision);
  return { allowed: false, reason: decision.reason, reply: "I can’t complete that request." };
}
