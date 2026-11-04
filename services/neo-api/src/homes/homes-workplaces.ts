import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { publicHomesAreaLabel } from "./homes-listings";
import { homesListingDisclosure } from "./mobile-maps-details/disclosure";
import { homesGreatCircleDistanceKm } from "./mobile-maps-details/geo";
import { homesSafeViewportFor } from "./mobile-maps-details/location";

/** The HTTP adapter must resolve this scope from the verified session. */
export type HomesWorkplaceScope = { tenantId: string; participantId: string };
export type HomesWorkplacePoint = { latitude: number; longitude: number };
export type HomesWorkplace = {
  label: string | null;
  point: HomesWorkplacePoint | null;
  source: "place_search" | "manual" | "device" | null;
  version: number;
};
export type HomesWorkplaceComparison = {
  matchId: string;
  listingId: string;
  workplaceLabel: string;
  publicApartmentLabel: string;
  distanceKm: number | null;
  distanceBasis: "public_area" | "property";
  approximate: boolean;
  measurement: "straight_line";
  explanation: string;
};

type WorkplaceRow = {
  label: string | null;
  latitude: string | number | null;
  longitude: string | number | null;
  location_source: HomesWorkplace["source"];
  version: number;
};

export async function homesWorkplace(db: AppDatabase, scope: HomesWorkplaceScope): Promise<HomesWorkplace> {
  await requireParticipant(db, scope);
  const row = await db.queryOne<WorkplaceRow>(
    "SELECT label, latitude, longitude, location_source, version FROM homes_workplaces WHERE tenant_id=$1 AND participant_id=$2",
    [scope.tenantId, scope.participantId],
  );
  return row ? projectWorkplace(row) : { label: null, point: null, source: null, version: 0 };
}

export async function saveHomesWorkplace(db: AppDatabase, input: HomesWorkplaceScope & {
  expectedVersion: number;
  sourceEventId: string;
  workplace: { label: string; point?: HomesWorkplacePoint; source: NonNullable<HomesWorkplace["source"]> } | null;
}): Promise<HomesWorkplace> {
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || !input.sourceEventId?.trim()) {
    throw new Error("Review the current workplace before saving.");
  }
  const label = input.workplace?.label.trim() ?? null;
  const source = input.workplace?.source ?? null;
  const point = input.workplace?.point ?? null;
  if (input.workplace && (!label || label.length > 120 || /[\u0000-\u001f\u007f]/.test(label))) {
    throw new Error("Enter a workplace label between 1 and 120 characters.");
  }
  if (source !== null && !["place_search", "manual", "device"].includes(source)) throw new Error("Choose a supported workplace location source.");
  if (point) validatePoint(point);
  if ((source === "device" || source === "place_search") && !point) throw new Error("Choose the location before saving.");
  const digest = createHash("sha256").update(JSON.stringify({ label, point, source, expectedVersion: input.expectedVersion })).digest("hex");
  return await db.withAdvisoryLock(`homes-workplace:${input.tenantId}:${input.participantId}`, async () => await db.transaction(async (tx) => {
    await requireParticipant(tx, input);
    const prior = await tx.queryOne<{ payload_digest: string }>(
      "SELECT payload_digest FROM homes_workplace_changes WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3",
      [input.tenantId, input.participantId, input.sourceEventId],
    );
    if (prior) {
      if (prior.payload_digest !== digest) throw new Error("This workplace save was already used for a different change.");
      return await homesWorkplace(tx, input);
    }
    const current = await homesWorkplace(tx, input);
    if (current.version !== input.expectedVersion) throw new Error("Your workplace changed. Refresh it before saving.");
    const version = current.version + 1;
    const now = new Date().toISOString();
    await tx.execute(`INSERT INTO homes_workplaces (tenant_id,participant_id,label,latitude,longitude,location_source,version,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id,participant_id) DO UPDATE SET
      label=EXCLUDED.label,latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,location_source=EXCLUDED.location_source,
      version=EXCLUDED.version,updated_at=EXCLUDED.updated_at`,
    [input.tenantId, input.participantId, label, point?.latitude ?? null, point?.longitude ?? null, source, version, now]);
    await tx.execute(`INSERT INTO homes_workplace_changes (tenant_id,participant_id,source_event_id,payload_digest,version,created_at)
      VALUES ($1,$2,$3,$4,$5,$6)`, [input.tenantId, input.participantId, input.sourceEventId, digest, version, now]);
    return await homesWorkplace(tx, input);
  }));
}

export async function homesWorkplaceComparisons(db: AppDatabase, input: HomesWorkplaceScope & {
  matchId?: string;
  sort?: "distance" | "default";
  now?: string;
}): Promise<HomesWorkplaceComparison[]> {
  const workplace = await homesWorkplace(db, input);
  if (!workplace.label) return [];
  const rows = await db.query<{
    match_id: string; listing_id: string; latitude: string | number | null; longitude: string | number | null; area_label: string | null; apartment_type: string | null;
    exact_permitted: boolean;
  }>(`SELECT m.id AS match_id,l.id AS listing_id,l.latitude,l.longitude,l.area_label,l.apartment_type,
    EXISTS (SELECT 1 FROM homes_introductions i
      WHERE i.tenant_id=m.tenant_id AND i.match_id=m.id AND i.listing_id=l.id
      AND i.seeker_participant_id=m.seeker_participant_id AND i.lister_participant_id=m.lister_participant_id
      AND m.status='introduced' AND m.listing_version=l.version
      AND (SELECT COUNT(DISTINCT c.party) FROM homes_introduction_consents c
        WHERE c.tenant_id=m.tenant_id AND c.match_id=m.id AND c.status='consented'
        AND c.match_digest=m.eligibility_digest
        AND ((c.party='seeker' AND c.participant_id=m.seeker_participant_id)
          OR (c.party='lister' AND c.participant_id=m.lister_participant_id)))=2) AS exact_permitted
    FROM homes_matches m JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id
    JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id AND s.participant_id=m.seeker_participant_id
    WHERE m.tenant_id=$1 AND m.seeker_participant_id=$2 AND ($3::text IS NULL OR m.id=$3)
      AND m.status IN ('eligible','interested','introduced') AND l.status='published'
      AND l.owner_participant_id=m.lister_participant_id AND l.owner_participant_id<>m.seeker_participant_id
      AND (l.expires_at IS NULL OR l.expires_at>$4) AND s.status<>'deleted'
    ORDER BY m.created_at DESC,m.id`, [input.tenantId, input.participantId, input.matchId ?? null, input.now ?? new Date().toISOString()]);
  const comparisons = await Promise.all(rows.map(async (row): Promise<HomesWorkplaceComparison> => {
    const exact = row.exact_permitted && (await homesListingDisclosure(db, input, row.listing_id, row.match_id)).exactLocationVisible;
    const basis = exact ? "property" : "public_area";
    let km: number | null = null;
    if (workplace.point && row.latitude !== null && row.longitude !== null) {
      const property = { latitude: Number(row.latitude), longitude: Number(row.longitude) };
      const target = exact ? property : homesSafeViewportFor(property, row.area_label ?? undefined).approximateCenter;
      km = Number(straightLineKilometres(workplace.point, target).toFixed(exact ? 2 : 1));
    }
    return { matchId: row.match_id, listingId: row.listing_id, workplaceLabel: workplace.label!, distanceKm: km,
      publicApartmentLabel: `${row.apartment_type ?? "Apartment"}, ${publicHomesAreaLabel(row.area_label) ?? "area not supplied"}`,
      distanceBasis: basis, approximate: !exact, measurement: "straight_line",
      explanation: !workplace.point ? "Choose a location for your workplace to compare distance."
        : exact ? "Straight-line comparison uses the property location after mutual consent and location disclosure permission. This is not a driving route."
          : "Approximate straight-line comparison uses the public area, not the private property location. This is not a driving route." };
  }));
  if (input.sort === "distance") comparisons.sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) || a.matchId.localeCompare(b.matchId));
  return comparisons;
}

export function straightLineKilometres(a: HomesWorkplacePoint, b: HomesWorkplacePoint): number {
  validatePoint(a);
  validatePoint(b);
  return homesGreatCircleDistanceKm(a, b);
}

function validatePoint(point: HomesWorkplacePoint): void {
  if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude) || Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180) {
    throw new Error("Choose a valid location.");
  }
}

async function requireParticipant(db: AppDatabase, scope: HomesWorkplaceScope): Promise<void> {
  const participant = await db.queryOne<{ id: string }>(
    "SELECT id FROM homes_participants WHERE id=$1 AND tenant_id=$2 AND canonical_phone NOT LIKE 'deleted:%'",
    [scope.participantId, scope.tenantId],
  );
  if (!participant) throw new Error("Your verified Homes account is required.");
}

function projectWorkplace(row: WorkplaceRow): HomesWorkplace {
  return { label: row.label, source: row.location_source, version: row.version,
    point: row.latitude !== null && row.longitude !== null ? { latitude: Number(row.latitude), longitude: Number(row.longitude) } : null };
}
