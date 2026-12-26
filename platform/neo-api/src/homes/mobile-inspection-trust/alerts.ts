import type { AppDatabase } from "../../shared/db";
import { enqueueHomesDeviceNotification } from "../mobile-privacy-notifications/notifications";
import { inspectionAlertRecipients } from "./offers";

/** One existing mobile outbox, also visible in the app. No WhatsApp duplicate send. */
export async function queueInspectionOpportunityAlerts(db: AppDatabase, tenantId: string, requestId: string, version: number) {
  for (const participantId of await inspectionAlertRecipients(db, tenantId, requestId)) {
    await enqueueHomesDeviceNotification(db, { tenantId, participantId, kind: "inspection_opportunity", targetType: "inspection_request", targetId: requestId,
      idempotencyKey: `inspection-opportunity:${requestId}:${version}:${participantId}` });
  }
}
