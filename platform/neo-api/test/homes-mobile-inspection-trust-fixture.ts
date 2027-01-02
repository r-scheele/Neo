import { readFileSync } from "node:fs";
import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";

import type { AppDatabase } from "../src/shared/db";
import type { UploadStorage } from "../src/shared/uploads";
import {
  addHomesListingMedia,
  createOrResumeHomesListingDraft,
  getOrCreateHomesParticipant,
  publishHomesListing,
  setHomesListingLocation,
  stageHomesListingPublication,
  updateHomesListingDetails,
  type HomesListing,
} from "../src/homes/homes-listings";
import { publishInspectionAgentSlots, registerInspectionAgent } from "../src/homes/mobile-inspection-trust/agents";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";

/** Shared fixtures for the inspection and listing trust tests. */

export const TENANT = "neo-homes";
export const NOW = "2026-08-03T10:00:00.000Z";

const jpeg = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));
export const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };

export async function seedListing(db: AppDatabase, phone: string, area: string, rentMinorUnits = 3_500_000_00,
  { apartmentType = "Two-bedroom flat", publishedAt = "2026-08-03T10:06:00.000Z" } = {}): Promise<HomesListing> {
  const created = await createOrResumeHomesListingDraft(db, { tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`, sourceRouteId: "homes-primary", sourceEventId: `listing:${phone}`, traceId: `trace:listing:${phone}`, now: NOW });
  const scope = { tenantId: TENANT, actorId: phone, ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: `homes-primary:${phone}` };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude: 9.0765, longitude: 7.3986, source: "whatsapp_shared_location", sourceEventId: `location:${phone}`, traceId: `trace:location:${phone}`, now: "2026-08-03T10:01:00.000Z" });
  listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType, rentMinorUnits, rentPeriod: "annual", rentPeriodsDueUpfront: 1, feesConfirmed: true, availabilityDate: "2026-09-01", areaLabel: area, sourceEventId: `details:${phone}`, traceId: `trace:details:${phone}`, now: "2026-08-03T10:02:00.000Z" });
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "interior", provider: "meta", providerMediaId: `inside:${phone}`, providerMessageId: `inside:${phone}`, sourceEventId: `inside:${phone}`, traceId: `trace:inside:${phone}`, file: { contentType: "image/jpeg", fileName: "inside.jpg", data: jpeg }, now: "2026-08-03T10:03:00.000Z" })).listing;
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "exterior", provider: "meta", providerMediaId: `outside:${phone}`, providerMessageId: `outside:${phone}`, sourceEventId: `outside:${phone}`, traceId: `trace:outside:${phone}`, file: { contentType: "image/jpeg", fileName: "outside.jpg", data: jpeg }, now: "2026-08-03T10:04:00.000Z" })).listing;
  listing = await confirmFixtureRentalCosts(db, scope);
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: listing.version, sourceEventId: `review:${phone}`, traceId: `trace:review:${phone}`, expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
  return await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: `publish:${phone}`, traceId: `trace:publish:${phone}`, now: publishedAt });
}

export async function seedAgent(
  db: AppDatabase,
  input: { phone: string; name: string; city: string; serviceArea: string; fee?: number; window?: number; cancellationFee?: number },
) {
  const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: input.phone, now: NOW });
  const staff = await resolveInspectionActor(db, { tenantId: TENANT, staffRole: "operations" });
  const agent = await registerInspectionAgent(db, staff, {
    participantId: participant.id,
    displayName: input.name,
    city: input.city,
    serviceArea: input.serviceArea,
    services: ["listing_inspection"],
    languages: ["en"],
    inspectionFeeMinorUnits: input.fee ?? 25_000_00,
    cancellationWindowHours: input.window ?? 48,
    cancellationFeeMinorUnits: input.cancellationFee ?? 5_000_00,
    scopeSummary: "Room by room condition check with dated photos.",
    approvalReference: "staff-approval-4711",
    approvedAt: "2026-08-01T09:00:00.000Z",
    approvalExpiresAt: "2027-08-01T09:00:00.000Z",
    now: NOW,
  });
  const slots = await publishInspectionAgentSlots(db, staff, {
    agentId: agent.id,
    slots: [
      { startsAt: "2026-08-10T09:00:00.000Z", endsAt: "2026-08-10T11:00:00.000Z" },
      { startsAt: "2026-08-11T09:00:00.000Z", endsAt: "2026-08-11T11:00:00.000Z" },
      { startsAt: "2026-08-12T09:00:00.000Z", endsAt: "2026-08-12T11:00:00.000Z" },
    ],
    now: NOW,
  });
  return { participant, agent, slots, staff };
}
