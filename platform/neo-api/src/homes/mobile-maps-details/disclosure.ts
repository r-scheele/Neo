import type { AppDatabase } from "../../shared/db";

export type HomesListingDisclosure = {
  contact: { visible: boolean; canonicalPhone: string | null; basis: "owner" | "staff" | "introduction" | "not_authorized" };
  exactLocationVisible: boolean;
};

/** authorizedStaff is supplied only after the shared staff authorization check. */
export async function homesListingDisclosure(db: AppDatabase, scope: { tenantId: string; participantId: string; authorizedStaff?: boolean }, listingId: string, matchId?: string): Promise<HomesListingDisclosure> {
  const denied: HomesListingDisclosure = { contact: { visible: false, canonicalPhone: null, basis: "not_authorized" }, exactLocationVisible: false };
  const owner = await db.queryOne<{ owner_participant_id: string; canonical_phone: string }>(
    `SELECT l.owner_participant_id, p.canonical_phone FROM homes_listings l
      JOIN homes_participants p ON p.id = l.owner_participant_id AND p.tenant_id = l.tenant_id
      WHERE l.id = $1 AND l.tenant_id = $2 AND p.canonical_phone NOT LIKE 'deleted:%'`, [listingId, scope.tenantId]);
  if (!owner) return denied;
  const basis = owner.owner_participant_id === scope.participantId ? "owner" : scope.authorizedStaff ? "staff" : undefined;
  if (basis) return { contact: { visible: true, canonicalPhone: owner.canonical_phone, basis }, exactLocationVisible: true };
  const introduced = await db.queryOne(`SELECT i.id FROM homes_introductions i
    JOIN homes_matches m ON m.id = i.match_id AND m.tenant_id = i.tenant_id AND m.status = 'introduced'
    WHERE i.tenant_id = $1 AND m.listing_id = $2 AND i.lister_participant_id = $3 AND i.seeker_participant_id = $4
      AND i.status = 'introduced' AND ($5::text IS NULL OR m.id = $5)`, [scope.tenantId, listingId, owner.owner_participant_id, scope.participantId, matchId ?? null]);
  if (!introduced) return denied;
  const table = await db.queryOne<{ name: string | null }>("SELECT to_regclass(current_schema() || '.homes_mobile_privacy_settings')::text AS name");
  if (!table?.name) return denied;
  const settings = await db.queryOne<{ contact_visible_after_introduction: boolean; exact_location_visible: boolean }>(
    "SELECT contact_visible_after_introduction, exact_location_visible FROM homes_mobile_privacy_settings WHERE tenant_id = $1 AND participant_id = $2", [scope.tenantId, owner.owner_participant_id]);
  const visible = settings?.contact_visible_after_introduction ?? true;
  return { contact: { visible, canonicalPhone: visible ? owner.canonical_phone : null, basis: visible ? "introduction" : "not_authorized" }, exactLocationVisible: settings?.exact_location_visible ?? false };
}
