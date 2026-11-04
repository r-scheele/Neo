import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { createHomesSearchAgent, runHomesSearchAgentCommand } from "../src/homes/mobile-search-agent/service";
import type { HomesMobileSession } from "../src/homes/mobile-search-agent/types";

test("the default mobile capture retains the exact Jabi request and asks one missing clarification", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: "neo-homes", phoneNumber: "+2348000000281" });
    const session = { tenantId: "neo-homes", participantId: participant.id, canonicalPhone: participant.canonicalPhone, conversationIdentity: "whatsapp:+2348000000281", routeId: "homes-primary" } as HomesMobileSession;
    const result = await runHomesSearchAgentCommand(db, session, createHomesSearchAgent(), {
      type: "capture_text", text: "I need a 1 bedroom flat in Jabi. It should not be more than ₦2 million and should be close to FMC.",
    });
    assert.equal(result.outcome, "capture_clarification_needed");
    assert.equal(result.clarification?.match(/\?/g)?.length, 1);
    assert.doesNotMatch(result.clarification ?? "", /which area|where.*looking|desired area/i);
    const row = await db.queryOne<{ apartment_type: string; area_label: string; preferences: string; unresolved_budget_minor_units: number }>(
      "SELECT apartment_type, area_label, preferences, unresolved_budget_minor_units FROM homes_search_subscriptions WHERE participant_id=$1", [participant.id],
    );
    assert.equal(row?.apartment_type, "1 bedroom flat");
    assert.equal(row?.area_label, "Jabi");
    assert.match(row?.preferences ?? "", /FMC/);
    assert.equal(Number(row?.unresolved_budget_minor_units), 200_000_000);
  } finally { await db.close(); }
});
