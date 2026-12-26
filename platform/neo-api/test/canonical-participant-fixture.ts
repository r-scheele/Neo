import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { getOrCreateHomesParticipant, type HomesParticipant } from "../src/homes/homes-listings";
import { runMigrations, type AppDatabase } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";

export const canonicalParticipantMigration = "172_canonical_participant.sql";
export const fixtureTime = "2026-12-01T00:00:00.000Z";

async function migrateSelected(db: AppDatabase, include: (name: string) => boolean): Promise<void> {
  const migrations = resolve("db/migrations");
  const selected = mkdtempSync(join(tmpdir(), "neo-canonical-participant-"));
  try {
    for (const name of readdirSync(migrations)) {
      if (name.endsWith(".sql") && include(name)) symlinkSync(join(migrations, name), join(selected, name));
    }
    await runMigrations(db, selected);
  } finally {
    rmSync(selected, { recursive: true, force: true });
  }
}

export async function migrateBeforeCanonicalParticipants(db: AppDatabase): Promise<void> {
  await migrateSelected(db, (name) => name < canonicalParticipantMigration);
}

export async function migrateThroughCanonicalParticipants(db: AppDatabase): Promise<void> {
  await migrateSelected(db, (name) => name <= canonicalParticipantMigration);
}

export async function insertFixtureUser(db: AppDatabase, id: string, phone: string, roles = "[]"): Promise<void> {
  await db.execute(
    "INSERT INTO users (id, phone_number, roles_json, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)",
    [id, phone, roles, fixtureTime],
  );
}

export async function insertFixtureHomesParticipant(db: AppDatabase, id: string, phone: string, tenant = "neo-homes"): Promise<void> {
  await db.execute(
    "INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) VALUES ($1, $2, $3, 'whatsapp', $4, $4)",
    [id, tenant, phone, fixtureTime],
  );
}

export async function seedCanonicalParticipantMigrationFixture(db: AppDatabase): Promise<void> {
  await insertFixtureUser(db, "commerce-only", "+2348000000101", '["buyer"]');
  await insertFixtureUser(db, "existing-overlap", "+2348000000102", '["ops_admin"]');
  await insertFixtureUser(db, "deleted-commerce", "deleted:historical-request", '["buyer"]');
  await insertFixtureUser(db, "alias-only", "08000000104");
  await insertFixtureUser(db, "competing-canonical", "+2348000000105");
  await insertFixtureUser(db, "competing-alias", "2348000000105");
  await insertFixtureUser(db, "foreign-overlap", "+2348000000106");
  await insertFixtureHomesParticipant(db, "homes-only", "+2348000000103");
  await insertFixtureHomesParticipant(db, "homes-overlap", "+2348000000102");
  await insertFixtureHomesParticipant(db, "deleted-homes", `deleted:${"a".repeat(64)}`);
  await insertFixtureHomesParticipant(db, "alias-conflict", "+2348000000104");
  await insertFixtureHomesParticipant(db, "alias-duplicate", "+2348000000105");
  await insertFixtureHomesParticipant(db, "foreign", "+2348000000106", "another-tenant");
  await insertFixtureHomesParticipant(db, "malformed", "+2348000000107 ext 12");
  await insertFixtureHomesParticipant(db, "first-tenant-duplicate", "+2348000000108", "neo");
  await insertFixtureHomesParticipant(db, "second-tenant-duplicate", "+2348000000108");
  await db.execute(
    `INSERT INTO homes_mobile_sessions (id, tenant_id, route_id, participant_id, canonical_phone, token_hash,
       platform, expires_at, created_at, last_seen_at)
     VALUES ('existing-session', 'neo-homes', 'homes-route', 'homes-overlap', '+2348000000102', 'synthetic-token-hash',
       'native', '2027-12-31T00:00:00.000Z', $1, $1)`,
    [fixtureTime],
  );
  await db.execute(
    `INSERT INTO homes_listings (id, tenant_id, owner_participant_id, conversation_identity, source_route_id,
       source_event_id, status, created_at, updated_at)
     VALUES ('existing-listing', 'neo-homes', 'homes-overlap', 'homes-route:+2348000000102', 'homes-route',
       'existing-listing-event', 'draft', $1, $1)`,
    [fixtureTime],
  );
  await db.execute(
    `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, state, conversation_identity, started_at, last_message_at)
     VALUES ('existing-chat', 'whatsapp', 'commerce-only', '+2348000000101', 'buyer', 'identified',
       'whatsapp:commerce-route:+2348000000101', $1, $1)`,
    [fixtureTime],
  );
  await db.execute(
    `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
     VALUES ('old-request-a', 'commerce-only', '+2348000000101', 'deletion', 'pending', 'SYNTHETIC-A', $1),
            ('old-request-b', 'commerce-only', '+2348000000199', 'deletion', 'fulfilment_blocked', 'SYNTHETIC-B', $1)`,
    [fixtureTime],
  );
}

/**
 * A Homes participant provisioned as a verified first contact on the Homes route, so it is
 * linked to its canonical user the way WhatsApp entry and mobile sign-in link it.
 */
export async function verifiedHomesParticipant(db: AppDatabase, phoneNumber: string, tenantId = "neo-homes"): Promise<HomesParticipant> {
  const canonical = canonicalEntryFromVerifiedRoute({ routeId: "homes-primary", tenantId, domain: "homes" }, phoneNumber);
  return await getOrCreateHomesParticipant(db, { tenantId, phoneNumber, canonical });
}
