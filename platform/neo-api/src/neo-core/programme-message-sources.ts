import type { AppDatabase } from "../shared/db";
import { handoffNeoApplicationMessages, type NeoMessageSourceEligibility } from "./application-messaging";
import { getEligibleNeoDocumentReminder, handoffNeoDocumentReminder, listDueNeoDocumentReminders } from "./document-collection";
import { readNeoDocumentCorrections } from "./document-review-state";
import { isNeoScheduledMessageEligible, type NeoScheduledMessageHandoff } from "./scheduled-actions";

export async function handoffNeoScheduledMessage(db: AppDatabase, action: NeoScheduledMessageHandoff, allowQueue: () => Promise<boolean>): Promise<boolean> {
  const messages = await handoffNeoApplicationMessages(db, {
    workspaceId: action.workspaceId, instanceId: action.instanceId, submissionId: action.submissionId,
    capabilityKey: action.capabilityKey, purpose: action.ruleKey,
    allowQueue,
    source: { kind: "schedule", id: action.actionId, versionId: action.versionId },
  });
  return messages.length > 0;
}

export const isNeoProgrammeMessageSourceEligible: NeoMessageSourceEligibility = async (db, source) => {
  if (source.kind === "schedule") return await isNeoScheduledMessageEligible(db, {
    workspaceId: source.workspaceId, instanceId: source.instanceId, submissionId: source.submissionId, actionId: source.id, now: source.now,
  });
  const reminder = await getEligibleNeoDocumentReminder(db, {
    workspaceId: source.workspaceId, instanceId: source.instanceId, reminderId: source.id, now: source.now,
  });
  if (reminder?.submissionId !== source.submissionId) return false;
  if (reminder.purpose !== "replacement_requested" || !await readNeoDocumentCorrections(db, source)) return true;
  const origin = await db.queryOne<{ command: string }>(
    `SELECT event.payload_json::jsonb ->> 'body' AS command
     FROM neo_public_registration_starts start
     JOIN inbox_events event ON event.tenant_id = start.workspace_id AND event.id = start.whatsapp_origin_event_id
     WHERE start.workspace_id = $1 AND start.instance_id = $2 AND start.submission_id = $3
       AND event.domain = 'neo-registration' AND event.event_type = 'whatsapp_message'`,
    [source.workspaceId, source.instanceId, source.submissionId],
  );
  const programmeKey = /^(?:register|resume) ([a-z][a-z0-9_-]{0,63})$/i.exec(origin?.command ?? "")?.[1];
  return programmeKey ? {
    instruction: `In the Neo WhatsApp chat where you registered, send RESUME ${programmeKey} to get a fresh link to replace your document.`,
  } : true;
};

export async function sweepNeoDocumentMessages(db: AppDatabase, input: { now: string; limit?: number }): Promise<number> {
  const due = await listDueNeoDocumentReminders(db, { ...input, submissionKind: "application" });
  let handedOff = 0;
  for (const reference of due) {
    const queued = await handoffNeoDocumentReminder(db, reference, async (tx, reminder) => {
      const purpose = `document_${reminder.purpose}`;
      const capabilities = await tx.query<{ capability_key: string }>(
        `SELECT DISTINCT capability_key FROM neo_application_message_templates
         WHERE workspace_id = $1 AND version_id = $2 AND purpose = $3 AND variant = '' ORDER BY capability_key LIMIT 2`,
        [reminder.workspaceId, reminder.versionId, purpose],
      );
      if (capabilities.length !== 1) return false;
      const messages = await handoffNeoApplicationMessages(tx, {
        workspaceId: reminder.workspaceId, instanceId: reminder.instanceId, submissionId: reminder.submissionId,
        capabilityKey: capabilities[0]!.capability_key, purpose,
        source: { kind: "document_reminder", id: reminder.reminderId, versionId: reminder.versionId },
      });
      return messages.length > 0;
    });
    if (queued) handedOff += 1;
  }
  return handedOff;
}
