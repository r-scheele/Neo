import assert from "node:assert/strict";
import test from "node:test";

import type { AppDatabase } from "../src/shared/db";
import { getHomesListingOwned } from "../src/homes/homes-listings";
import { getHomesMobilePublishedListing } from "../src/homes/mobile-listings/service";

test("MV-L17 public projection suppresses stored addresses without changing private owner values", async () => {
  const addresses = [
    "12, Admiralty Way, Lekki",
    "12 O'Connell Street, Lekki",
    "12 O’Connell Street, Lekki",
    "12 Bode Thomas Boulevard, Surulere",
    "12 Admiralty Highway, Lekki",
    "12 Admiralty Str., Lekki",
    "Admiralty Way 12, Lekki",
    "١٢ Admiralty Way, Lekki",
  ];
  for (const areaLabel of [...addresses, "Wuse 2", "Lekki Phase 1", null]) {
    const row = {
      id: "qa-listing", tenant_id: "qa-tenant", owner_participant_id: "qa-owner",
      conversation_identity: "homes-primary:qa-owner", status: "published",
      area_label: areaLabel, rent_minor_units: null, version: 1,
    };
    const db = {
      queryOne: async () => row,
      query: async () => [],
    } as unknown as AppDatabase;
    const view = await getHomesMobilePublishedListing(db, { tenantId: row.tenant_id, listingId: row.id });
    assert.ok(view);
    assert.equal(view.areaLabel, addresses.includes(areaLabel ?? "") ? undefined : areaLabel ?? undefined);
    const owned = await getHomesListingOwned(db, {
      tenantId: row.tenant_id, listingId: row.id, ownerParticipantId: row.owner_participant_id,
      conversationIdentity: row.conversation_identity, actorId: "qa-owner",
    });
    assert.equal(owned.areaLabel, areaLabel ?? undefined);
    assert.equal(row.area_label, areaLabel);
    assert.equal("latitude" in view, false);
    assert.equal("longitude" in view, false);
  }
});
