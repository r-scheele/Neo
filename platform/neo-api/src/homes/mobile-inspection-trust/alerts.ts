import type { AppDatabase } from "../../shared/db";
import { enqueueHomesDeviceNotification } from "../mobile-privacy-notifications/notifications";
import { requireInspectionOpportunity } from "./offers";

/** One existing mobile outbox, also visible in the app. No WhatsApp duplicate send. */
export async function queueInspectionOpportunityAlerts(db: AppDatabase, tenantId: string, requestId: string, version: number) {
  const providers = await db.query<{ participant_id: string }>("SELECT participant_id FROM homes_inspection_provider_preferences WHERE tenant_id=$1 AND available=TRUE AND alerts=TRUE", [tenantId]);
  for (const provider of providers) {
    try {
      await requireInspectionOpportunity(db, { tenantId, participantId: provider.participant_id, roles: ["homes_user"] }, requestId, true);
      await enqueueHomesDeviceNotification(db, { tenantId, participantId: provider.participant_id, kind: "inspection_opportunity", targetType: "inspection_request", targetId: requestId,
        idempotencyKey: `inspection-opportunity:${requestId}:${version}:${provider.participant_id}` });
    } catch (error) { if ((error as { status?: number }).status !== 403) throw error; }
  }
}
