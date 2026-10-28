import type { AppDatabase } from "../../shared/db";
import { homesPublicAreaFor } from "./location";
import type { HomesAreaCatalogEntry } from "./types";

/** Area choices come from published inventory and the viewer's own records. */
export async function homesAreaCatalog(db: AppDatabase, scope: { tenantId: string; participantId: string }): Promise<HomesAreaCatalogEntry[]> {
  const rows = await db.query<{ area_label: string; latitude: number | null; longitude: number | null }>(
    `SELECT area_label, latitude, longitude FROM homes_listings
      WHERE tenant_id = $1 AND (status = 'published' OR owner_participant_id = $2) AND area_label IS NOT NULL
     UNION ALL
     SELECT area_label, reference_latitude AS latitude, reference_longitude AS longitude FROM homes_search_subscriptions
      WHERE tenant_id = $1 AND participant_id = $2 AND area_label IS NOT NULL`,
    [scope.tenantId, scope.participantId],
  );
  const areas = new Map<string, HomesAreaCatalogEntry>();
  for (const row of rows) {
    const area = homesPublicAreaFor(row.latitude !== null && row.longitude !== null ? { latitude: Number(row.latitude), longitude: Number(row.longitude) } : undefined, row.area_label);
    if (area.label !== "Area not provided" && !areas.has(area.label.toLowerCase())) areas.set(area.label.toLowerCase(), area);
  }
  return [...areas.values()].sort((a, b) => a.label.localeCompare(b.label));
}
