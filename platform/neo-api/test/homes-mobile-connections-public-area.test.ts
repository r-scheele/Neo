import assert from "node:assert/strict";
import test from "node:test";
import type { AppDatabase } from "../src/shared/db";
import { INTEREST_CONFIRMATION } from "../src/homes/homes-matching";
import { connectionListingSummary, type HomesConnectionMatchRow } from "../src/homes/mobile-connections/projections";
import { stageHomesMobileInterest } from "../src/homes/mobile-connections/service";
import type { HomesConnectionsScope } from "../src/homes/mobile-connections/types";

const scope: HomesConnectionsScope = { tenantId: "neo-homes", participantId: "seeker", conversationIdentity: "mock-seeker", displayName: null };
const row = {
  match_id: "match", listing_id: "listing", subscription_id: "search", seeker_participant_id: "seeker", lister_participant_id: "owner",
  match_status: "eligible", listing_status: "published", search_status: "active", notification_consent: true,
  listing_version: 1, match_listing_version: 1, subscription_version: 1, match_subscription_version: 1,
  listing_expires_at: null, search_expires_at: null, eligibility_digest: "a".repeat(64),
  apartment_type: "Two-bedroom flat", rent_minor_units: 350000000, rent_period: "annual", rent_periods_due_upfront: 1,
  fees_confirmed: true, reason_json: "[]", availability_date: null,
} as HomesConnectionMatchRow;

// Pure projection checks. The fee query is stubbed; no database is opened.
test("MC-S2 public connection summaries suppress addresses and preserve owner and district values", async () => {
  const db = { query: async () => [] } as unknown as AppDatabase;
  for (const area of ["12 Admiralty Highway, Lekki", "12 Admiralty Str., Lekki", "Admiralty Way 12, Lekki", "١٢ Admiralty Way, Lekki"]) {
    const input = { ...row, area_label: area };
    for (const participantId of ["seeker", "stranger"]) {
      assert.equal((await connectionListingSummary(db, { ...scope, participantId }, input)).areaLabel, null);
    }
    assert.equal((await connectionListingSummary(db, { ...scope, participantId: "owner" }, input)).areaLabel, area);
    assert.equal(input.area_label, area, "the stored/private value is untouched");
  }
  for (const area of ["Wuse 2", "Lekki Phase 1"]) {
    assert.equal((await connectionListingSummary(db, scope, { ...row, area_label: area })).areaLabel, area);
  }
});

test("MC-S2 existing interest review replay never returns a stored street address", async () => {
  const input = { ...row, area_label: "12 Admiralty Highway, Lekki" };
  const confirmationId = "8d491273-c7e0-4d20-8dd7-1f47989a51c8";
  const payload = { matchId: row.match_id, listingId: row.listing_id, listingVersion: 1, subscriptionId: row.subscription_id,
    subscriptionVersion: 1, seekerParticipantId: scope.participantId, eligibilityDigest: row.eligibility_digest };
  const db = {
    withAdvisoryLock: async (_key: string, action: () => Promise<unknown>) => action(),
    query: async () => [],
    queryOne: async (sql: string) => {
      if (sql.includes("FROM homes_matches m")) return input;
      if (sql.includes("FROM homes_interests")) return { interest_id: "interest", status: "review" };
      if (sql.includes("SELECT id FROM platform_pending_confirmations")) return { id: confirmationId };
      if (sql.includes("SELECT * FROM platform_pending_confirmations")) return {
        id: confirmationId, tenant_id: scope.tenantId, action_type: "express_interest",
        action_contract_version: INTEREST_CONFIRMATION.actionContractVersion,
        payload_schema_version: INTEREST_CONFIRMATION.codecs.express_interest.payloadSchemaVersion,
        canonical_payload_json: JSON.stringify(payload), payload_digest: "b".repeat(64),
        displayed_summary: "Interest in 12 Admiralty Highway, Lekki", status: "awaiting_confirmation", expires_at: "2026-10-21T13:15:00.000Z",
      };
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as AppDatabase;
  const result = await stageHomesMobileInterest(db, scope, { matchId: row.match_id, now: "2026-10-21T13:00:00.000Z" });
  assert.equal(result.idempotent, true);
  assert.ok(result.token);
  assert.doesNotMatch(result.summary, /Admiralty|12/);
  assert.match(result.summary, /in a shared area/);
  assert.equal(input.area_label, "12 Admiralty Highway, Lekki");
});
