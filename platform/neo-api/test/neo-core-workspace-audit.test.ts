import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createProgrammeInstance } from "../src/neo-core/programme-runtime";
import {
  assertNeoCoreDataClassificationCovers,
  assertParticipantErasureClassificationCovers,
  assertPlatformIdentityDataClassificationCovers,
  HOMES_PARTICIPANT_ERASURE_CLASSIFICATION,
  NEO_CORE_DATA_CLASSIFICATION,
  PARTICIPANT_ERASURE_SHARED_TABLES,
  participantErasureColumnGaps,
  PLATFORM_IDENTITY_DATA_CLASSIFICATION,
  PLATFORM_IDENTITY_DATA_CLASSIFICATION_MIGRATION,
  type NeoCoreTableClassification,
} from "../src/neo-core/data-classification";
import { purgeExpiredCanonicalIdentityProofs } from "../src/shared/identity";
import {
  canonicalParticipantMigration,
  migrateBeforeCanonicalParticipants,
} from "./canonical-participant-fixture";
import {
  acceptNeoWorkspaceInvitation,
  createNeoWorkspaceInvitation,
  createNeoWorkspaceRole,
  NEO_MEMBERSHIP_ACTIONS,
} from "../src/neo-core/membership";
import {
  issueNeoPublicAccessToken,
  NEO_PUBLIC_ACCESS_ACTIONS,
  revokeNeoPublicAccessToken,
} from "../src/neo-core/public-access";
import {
  listNeoWorkspaceAuditEvents,
  NeoWorkspaceAuditError,
  recordNeoWorkspaceAuditEvent,
  verifyNeoWorkspaceAuditChain,
} from "../src/neo-core/workspace-audit";

const NOW = "2026-12-15T10:00:00.000Z";

async function ownerAndWorkspace(db: AppDatabase, phoneNumber: string, name: string, extras: { address?: string; city?: string; region?: string } = {}) {
  const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name, environment: "test", now: NOW, ...extras });
  return { user, workspace };
}

function expectsCode(code: string) {
  return (error: unknown) => error instanceof NeoWorkspaceAuditError && error.code === code;
}

test("workspace audit events are immutable, digest-chained, correlated and redacted", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348013800001", "Audit Owner", {
      address: "14 Independence Avenue, Victoria Island",
      city: "Lagos",
      region: "Lagos State",
    });
    const baseline = await listNeoWorkspaceAuditEvents(db, { actorUserId: owner.id, workspaceId: workspace.id });
    assert.equal(baseline.length, 1);
    assert.equal(baseline[0]?.action, "neo.workspace.created");
    assert.equal(baseline[0]?.subjectId, workspace.id);
    assert.equal(baseline[0]?.sequenceNumber, 1);
    const baselineText = JSON.stringify(baseline[0]);
    assert.equal(baselineText.includes("14 Independence Avenue"), false);
    assert.equal(baselineText.includes("Victoria Island"), false);
    assert.equal(baselineText.includes("Lagos State"), false);
    assert.equal(baselineText.includes("[REDACTED]"), true);
    const first = await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: workspace.id,
      actor: { type: "user", userId: owner.id },
      action: "workspace.test.created",
      subjectType: "workspace",
      subjectId: workspace.id,
      correlationId: "corr-1",
      metadata: { name: "Audit Owner", token: "raw-secret-token", phoneNumber: "+2348013800001", nested: { email: "owner@example.test" } },
      now: "2026-12-15T10:00:00.000Z",
    });
    assert.equal(first.workspaceId, workspace.id);
    assert.equal(first.actorType, "user");
    assert.equal(first.actorUserId, owner.id);
    assert.equal(first.action, "workspace.test.created");
    assert.equal(first.subjectType, "workspace");
    assert.equal(first.subjectId, workspace.id);
    assert.equal(first.correlationId, "corr-1");
    assert.equal(first.previousDigest, baseline[0]?.digestSha256);
    assert.equal(first.digestSha256.length, 64);
    assert.equal(first.metadata.token, "[REDACTED]");
    assert.equal(first.metadata.phoneNumber, "[REDACTED]");
    assert.deepEqual(first.metadata.nested, { email: "[REDACTED]" });
    assert.equal(JSON.stringify(first.metadata).includes("raw-secret-token"), false);
    assert.equal(JSON.stringify(first.metadata).includes("+2348013800001"), false);

    const second = await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: workspace.id,
      actor: { type: "user", userId: owner.id },
      action: "workspace.test.updated",
      subjectType: "workspace",
      subjectId: workspace.id,
      correlationId: "corr-2",
      metadata: { status: "active" },
      now: "2026-12-15T10:01:00.000Z",
    });
    assert.equal(second.previousDigest, first.digestSha256);
    assert.notEqual(second.digestSha256, first.digestSha256);

    const listed = await listNeoWorkspaceAuditEvents(db, { actorUserId: owner.id, workspaceId: workspace.id });
    assert.deepEqual(listed.map((event) => event.id), [second.id, first.id, baseline[0]!.id]);
    const verified = await verifyNeoWorkspaceAuditChain(db, { actorUserId: owner.id, workspaceId: workspace.id });
    assert.deepEqual(verified, { valid: true, count: 3, lastDigest: second.digestSha256 });

    const outOfOrderTimestamp = await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: workspace.id,
      actor: { type: "user", userId: owner.id },
      action: "workspace.test.out_of_order",
      subjectType: "workspace",
      subjectId: workspace.id,
      correlationId: "corr-3",
      metadata: { status: "active" },
      now: "2026-12-15T09:00:00.000Z",
    });
    assert.equal(outOfOrderTimestamp.sequenceNumber, 4);
    assert.equal(outOfOrderTimestamp.previousDigest, second.digestSha256);
    const listedSequenceOrder = await listNeoWorkspaceAuditEvents(db, { actorUserId: owner.id, workspaceId: workspace.id });
    assert.deepEqual(listedSequenceOrder.map((event) => event.id), [outOfOrderTimestamp.id, second.id, first.id, baseline[0]!.id]);
    const verifiedOutOfOrder = await verifyNeoWorkspaceAuditChain(db, { actorUserId: owner.id, workspaceId: workspace.id });
    assert.deepEqual(verifiedOutOfOrder, { valid: true, count: 4, lastDigest: outOfOrderTimestamp.digestSha256 });

    await assert.rejects(
      () => db.execute("UPDATE neo_workspace_audit_events SET action = 'tampered' WHERE id = $1", [first.id]),
      /immutable/,
    );
    await assert.rejects(
      () => db.execute("DELETE FROM neo_workspace_audit_events WHERE id = $1", [first.id]),
      /immutable/,
    );
    await assert.rejects(
      () => db.execute("TRUNCATE neo_workspace_audit_events"),
      /immutable/,
    );
    await db.execute(
      `INSERT INTO neo_workspace_audit_events (
        id, workspace_id, sequence_number, actor_type, actor_user_id, action, subject_type, subject_id, correlation_id,
        metadata_json, previous_digest, digest_sha256, created_at
      ) VALUES ('forged-event', $1, 5, 'system', NULL, 'forged', 'workspace', $1, 'corr-forged', '{}', $2, $3, $4)`,
      [workspace.id, outOfOrderTimestamp.digestSha256, "0".repeat(64), "2026-12-15T08:00:00.000Z"],
    );
    const broken = await verifyNeoWorkspaceAuditChain(db, { actorUserId: owner.id, workspaceId: workspace.id });
    assert.equal(broken.valid, false);
    assert.equal(broken.count, 5);
    assert.equal(broken.brokenAt, "forged-event");

    await assert.rejects(
      () => recordNeoWorkspaceAuditEvent(db, { workspaceId: workspace.id, actor: { type: "system" }, action: "test", subjectType: "workspace", subjectId: workspace.id, metadata: { tooLong: "x".repeat(501) } }),
      expectsCode("invalid_payload"),
    );
    let deep: Record<string, unknown> = { leaf: "value" };
    for (let index = 0; index < 8; index += 1) deep = { nested: deep };
    await assert.rejects(
      () => recordNeoWorkspaceAuditEvent(db, { workspaceId: workspace.id, actor: { type: "system" }, action: "test", subjectType: "workspace", subjectId: workspace.id, metadata: deep }),
      expectsCode("invalid_payload"),
    );
  } finally {
    await db.close();
  }
});

test("workspace audit reads are workspace-scoped and permission-checked", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const alpha = await ownerAndWorkspace(db, "+2348013800002", "Alpha");
    const beta = await ownerAndWorkspace(db, "+2348013800003", "Beta");
    await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: alpha.workspace.id, actor: { type: "user", userId: alpha.user.id },
      action: "alpha.action", subjectType: "workspace", subjectId: alpha.workspace.id, now: "2026-12-15T10:01:00.000Z",
    });
    await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: beta.workspace.id, actor: { type: "user", userId: beta.user.id },
      action: "beta.action", subjectType: "workspace", subjectId: beta.workspace.id, now: "2026-12-15T10:01:00.000Z",
    });
    assert.deepEqual((await listNeoWorkspaceAuditEvents(db, { actorUserId: alpha.user.id, workspaceId: alpha.workspace.id })).map((event) => event.action), ["alpha.action", "neo.workspace.created"]);
    assert.deepEqual((await listNeoWorkspaceAuditEvents(db, { actorUserId: beta.user.id, workspaceId: beta.workspace.id })).map((event) => event.action), ["beta.action", "neo.workspace.created"]);
    await assert.rejects(
      () => listNeoWorkspaceAuditEvents(db, { actorUserId: alpha.user.id, workspaceId: beta.workspace.id }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => verifyNeoWorkspaceAuditChain(db, { actorUserId: beta.user.id, workspaceId: alpha.workspace.id }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => listNeoWorkspaceAuditEvents(db, { actorUserId: alpha.user.id, workspaceId: alpha.workspace.id, limit: 101 }),
      expectsCode("invalid_input"),
    );
  } finally {
    await db.close();
  }
});

test("classification registry covers every Neo Core table and declares privacy/retention rules", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const tables = async () => (await db.query<{ name: string }>(
      `SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace
       AND relkind IN ('r', 'p') AND left(relname, 4) = 'neo_' ORDER BY relname`,
    )).map(({ name }) => name);

    assertNeoCoreDataClassificationCovers(await tables());
    const uniqueNames = new Set(NEO_CORE_DATA_CLASSIFICATION.map((entry) => entry.table));
    assert.equal(uniqueNames.size, NEO_CORE_DATA_CLASSIFICATION.length);
    for (const entry of NEO_CORE_DATA_CLASSIFICATION) {
      assert.ok(entry.category.length > 0);
      assert.ok(entry.retention.kind && entry.retention.note.trim());
      assert.ok(entry.deletion.method && entry.deletion.note.trim());
      assert.ok(entry.legalHold === "supported" || entry.legalHold === "not_applicable");
      assert.ok(Array.isArray(entry.privacySensitiveFields));
    }
    await db.execute('CREATE TABLE IF NOT EXISTS "neo_unclassified_table" (id INTEGER PRIMARY KEY)');
    const expanded = await tables();
    assert.throws(() => assertNeoCoreDataClassificationCovers(expanded), /Missing: neo_unclassified_table/);
  } finally {
    await db.close();
  }
});

// Columns an entry leaves unclassified, or classifies twice. Every column must be listed as
// privacy-sensitive or explicitly non-sensitive (R724-10), so a new payer_email cannot slip through.
function columnClassificationGaps(entry: NeoCoreTableClassification, columns: readonly string[]): string[] {
  const sensitive = new Set(entry.privacySensitiveFields);
  const nonSensitive = new Set(entry.nonSensitiveFields ?? []);
  const gaps = columns.filter((column) => sensitive.has(column) === nonSensitive.has(column));
  for (const field of [...sensitive, ...nonSensitive]) if (!columns.includes(field)) gaps.push(`${field} (not a column)`);
  return gaps.sort();
}

test("platform identity registry classifies every table and column created from migration 172 on", async () => {
  assert.equal(PLATFORM_IDENTITY_DATA_CLASSIFICATION_MIGRATION, canonicalParticipantMigration);
  const db = openTestDatabase();
  try {
    const tables = async () => (await db.query<{ name: string }>(
      `SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace
       AND relkind IN ('r', 'p') ORDER BY relname`,
    )).map(({ name }) => name);
    const columnsOf = async (table: string) => (await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
      [table],
    )).map(({ column_name }) => column_name);
    await migrateBeforeCanonicalParticipants(db);
    const before = new Set(await tables());
    // Every migration from 172 on, not only 172. neo_ tables have their own exact registry above.
    await runMigrations(db);
    const createdSince172 = (await tables()).filter((name) => !before.has(name));
    const neoCoreTables = new Set(NEO_CORE_DATA_CLASSIFICATION.map((entry) => entry.table));
    for (const table of createdSince172.filter((name) => name.startsWith("neo_"))) assert.ok(neoCoreTables.has(table), table);
    assertPlatformIdentityDataClassificationCovers(createdSince172.filter((name) => !name.startsWith("neo_")));

    assert.equal(new Set(PLATFORM_IDENTITY_DATA_CLASSIFICATION.map((entry) => entry.table)).size, PLATFORM_IDENTITY_DATA_CLASSIFICATION.length);
    const identifying = /phone|hash|digest|user_id|participant_id|session_id|subject_id|email|name|address/;
    for (const entry of PLATFORM_IDENTITY_DATA_CLASSIFICATION) {
      assert.ok(entry.retention.note.trim() && entry.deletion.note.trim(), entry.table);
      assert.ok(entry.legalHold === "supported" || entry.legalHold === "not_applicable");
      if (entry.retention.kind === "days_after_expiry" || entry.retention.kind === "fixed_days") {
        assert.ok(Number.isInteger(entry.retention.days) && entry.retention.days! > 0, entry.table);
      }
      const columns = await columnsOf(entry.table);
      assert.ok(entry.nonSensitiveFields, `${entry.table} must list its non-sensitive columns explicitly`);
      assert.deepEqual(columnClassificationGaps(entry, columns), [], `${entry.table} has unclassified or doubly classified columns`);
      for (const column of columns.filter((name) => identifying.test(name))) {
        assert.ok(entry.privacySensitiveFields.includes(column), `${entry.table}.${column} is not classified as privacy-sensitive`);
      }
      if (columns.includes("expires_at")) {
        assert.equal(entry.retention.kind, "days_after_expiry", `${entry.table} must expire from expires_at`);
        assert.ok(await db.queryOne(
          "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1 AND indexdef LIKE '%(expires_at)%'",
          [entry.table],
        ), `${entry.table} needs an expiry index for its purge`);
      }
    }
    const proofs = PLATFORM_IDENTITY_DATA_CLASSIFICATION.find((entry) => entry.table === "web_checkout_identity_proofs")!;
    assert.equal(proofs.deletion.method, "participant_erase");
    assert.ok(proofs.privacySensitiveFields.includes("canonical_phone"));

    await db.execute("ALTER TABLE web_checkout_identity_proofs ADD COLUMN payer_email TEXT");
    assert.deepEqual(columnClassificationGaps(proofs, await columnsOf("web_checkout_identity_proofs")), ["payer_email"]);
    await db.execute('CREATE TABLE "unclassified_identity_table" (id TEXT PRIMARY KEY)');
    const expanded = (await tables()).filter((name) => !before.has(name) && !name.startsWith("neo_"));
    assert.throws(() => assertPlatformIdentityDataClassificationCovers(expanded), /Missing: unclassified_identity_table/);
  } finally {
    await db.close();
  }
});

test("participant erasure classifies every text and JSON column of every Homes and shared queue table", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const tables = async () => (await db.query<{ name: string }>(
      `SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r', 'p')
         AND (left(relname, 6) = 'homes_' OR relname = ANY($1::text[])) ORDER BY relname`,
      [[...PARTICIPANT_ERASURE_SHARED_TABLES]],
    )).map(({ name }) => name);
    // Every column that can hold text: only numbers, booleans and times may stay unclassified, so a
    // new text, JSON, array, citext or other user-defined column must be classified before it ships.
    const textColumnsOf = async (table: string) => (await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1
         AND data_type NOT IN ('smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision', 'boolean', 'date',
           'timestamp without time zone', 'timestamp with time zone', 'time without time zone', 'time with time zone', 'interval')
         ORDER BY column_name`,
      [table],
    )).map(({ column_name }) => column_name);
    const homesTables = await tables();
    assertParticipantErasureClassificationCovers(homesTables);
    assert.equal(new Set(HOMES_PARTICIPANT_ERASURE_CLASSIFICATION.map((entry) => entry.table)).size, HOMES_PARTICIPANT_ERASURE_CLASSIFICATION.length);

    // Tables whose rows a trigger refuses to UPDATE can only be reached by a dedicated, allowance-gated step.
    const guarded = new Set((await db.query<{ name: string }>(
      `SELECT DISTINCT c.relname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = current_schema()::regnamespace AND NOT t.tgisinternal AND (t.tgtype & 16) <> 0`,
    )).map(({ name }) => name));
    const unique = await db.query<{ table_name: string; definition: string }>(
      `SELECT c.relname AS table_name, pg_get_indexdef(i.indexrelid) AS definition FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
        WHERE c.relnamespace = current_schema()::regnamespace AND i.indisunique`,
    );
    for (const { table, participantErasure: columns } of HOMES_PARTICIPANT_ERASURE_CLASSIFICATION) {
      assert.deepEqual(participantErasureColumnGaps({ table, participantErasure: columns }, await textColumnsOf(table)), [], `${table} has unclassified or doubly classified text columns`);
      const redacted = [...(columns.redact ?? []), ...(columns.redactDistinct ?? []), ...(columns.redactJson ?? [])];
      if (redacted.length === 0) continue;
      assert.ok(columns.owner?.length, `${table} redacts columns but has no owner condition`);
      // Each owner and party condition is valid SQL scoped by tenant and participant.
      for (const condition of [...columns.owner!, ...(columns.party ?? [])]) {
        assert.match(condition, /\$2/, `${table} condition must name the participant`);
        await db.queryOne(`SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = $1 AND (${condition})`, ["tenant", "participant"]);
      }
      assert.ok(!guarded.has(table), `${table} refuses UPDATE in a trigger; erase it in a dedicated step`);
      // A table whose redacted rows belong to a listing or a report must say whether an erasure
      // hold on an open safety report keeps them (88C), so a new one cannot escape the hold.
      const allColumns = (await db.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1", [table],
      )).map(({ column_name }) => column_name);
      if (["homes_listings", "homes_listing_reports"].includes(table) || allColumns.includes("listing_id") || allColumns.includes("report_id")) {
        assert.ok(columns.heldBy, `${table} redacts rows of a listing or report: declare heldBy`);
      }
      if (typeof columns.heldBy === "object") {
        const column = "report" in columns.heldBy ? columns.heldBy.report : columns.heldBy.listing;
        assert.ok(allColumns.includes(column), `${table}.${column} (heldBy) is not a column`);
      }
      for (const column of [...(columns.redact ?? []), ...(columns.redactJson ?? [])]) {
        const collides = unique.some((index) => index.table_name === table && new RegExp(`[(, ]${column}[,)]`).test(index.definition));
        assert.ok(!collides, `${table}.${column} is UNIQUE: classify it as redactDistinct so redaction cannot collide`);
      }
    }

    // The ratchet catches a new free-text column and a new Homes table.
    const fees = HOMES_PARTICIPANT_ERASURE_CLASSIFICATION.find((entry) => entry.table === "homes_listing_fees")!;
    await db.execute("ALTER TABLE homes_listing_fees ADD COLUMN private_note TEXT");
    assert.deepEqual(participantErasureColumnGaps(fees, await textColumnsOf("homes_listing_fees")), ["private_note"]);
    await db.execute("ALTER TABLE homes_listing_fees ADD COLUMN extra_json JSONB");
    assert.deepEqual(participantErasureColumnGaps(fees, await textColumnsOf("homes_listing_fees")), ["extra_json", "private_note"]);
    await db.execute("ALTER TABLE homes_listing_fees ADD COLUMN aliases TEXT[], ADD COLUMN contact UUID, ADD COLUMN amount NUMERIC, ADD COLUMN seen_at TIMESTAMPTZ");
    assert.deepEqual(participantErasureColumnGaps(fees, await textColumnsOf("homes_listing_fees")), ["aliases", "contact", "extra_json", "private_note"]);
    await db.execute('CREATE TABLE "homes_unclassified" (id TEXT PRIMARY KEY, note TEXT)');
    const expanded = await tables();
    assert.throws(() => assertParticipantErasureClassificationCovers(expanded), /Missing: homes_unclassified/);
    assert.throws(() => assertParticipantErasureClassificationCovers(homesTables.filter((name) => name !== "homes_listing_fees")), /Extra: homes_listing_fees/);
  } finally {
    await db.close();
  }
});

test("participant erasure labels other than redaction stay exactly as reviewed", () => {
  // The ratchet proves every column is listed once, not that its label is honest. These are the
  // reviewed lists: moving a column out of erasedByStep or deferred into structured, or calling
  // participant text not personal, changes them and fails here until it is reviewed again.
  const labels = (kind: "deferred" | "notPersonal" | "erasedByStep" | "writtenByOthers" | "staffText") => Object.fromEntries(HOMES_PARTICIPANT_ERASURE_CLASSIFICATION.flatMap((entry) =>
    (entry.participantErasure[kind] ?? []).length > 0 ? [[entry.table, [...entry.participantErasure[kind]!].sort().join(" ")]] : []));
  assert.deepEqual(labels("deferred"), { homes_staff_action_events: "outcome trace_id" });
  // Text only someone else writes in the participant's own rows: replaced only where it names the
  // number. The report and evidence an agent writes, and risk evidence copying the lister's labels,
  // are the participant's own and are replaced whole (security review 5, S725E-1; R6-1).
  assert.deepEqual(labels("writtenByOthers"), {
    homes_inspection_requests: "quote_scope",
    homes_listing_reports: "escalation_reason outcome_reason",
    homes_listing_risk_signals: "review_note summary",
    homes_verification_reviews: "review_note",
  });
  for (const { table, participantErasure: columns } of HOMES_PARTICIPANT_ERASURE_CLASSIFICATION) {
    const redacted = [...(columns.redact ?? []), ...(columns.redactDistinct ?? []), ...(columns.redactJson ?? [])];
    for (const column of columns.writtenByOthers ?? []) assert.ok(redacted.includes(column), `${table}.${column} is writtenByOthers but not redacted`);
    for (const column of columns.staffText ?? []) assert.ok(columns.writtenByOthers?.includes(column), `${table}.${column} is staffText but not writtenByOthers`);
  }
  // Of the text others write, what staff or the system write keeps its wording with only the number
  // cut out; text another participant wrote (the agent's quote) is still replaced whole (88C).
  assert.deepEqual(labels("staffText"), {
    homes_listing_reports: "escalation_reason outcome_reason",
    homes_listing_risk_signals: "review_note summary",
    homes_verification_reviews: "review_note",
  });
  // What an erasure hold keeps until an open safety report is closed (88C), and what proceeds.
  assert.deepEqual(Object.fromEntries(HOMES_PARTICIPANT_ERASURE_CLASSIFICATION.flatMap((entry) => entry.participantErasure.heldBy
    ? [[entry.table, typeof entry.participantErasure.heldBy === "string" ? entry.participantErasure.heldBy : JSON.stringify(entry.participantErasure.heldBy)]] : [])), {
    homes_inspection_bookings: "not_held",
    homes_inspection_evidence: "not_held",
    homes_inspection_reports: "not_held",
    homes_inspection_requests: "not_held",
    homes_listing_fees: "not_held",
    homes_listing_media: "not_held",
    homes_listing_report_evidence: '{"report":"report_id"}',
    homes_listing_reports: '{"report":"id"}',
    homes_listing_risk_signals: '{"listing":"listing_id"}',
    // Counterparties read the listing, so its text goes at once; the hold keeps a staff-only copy.
    homes_listings: "not_held",
    homes_mobile_listing_profiles: "not_held",
    homes_rental_cost_reviews: "not_held",
    homes_verification_reviews: '{"listing":"listing_id"}',
  });
  assert.deepEqual(labels("notPersonal"), {
      homes_access_offer_prices: "summary title",
      homes_access_products: "benefits_json",
      homes_listing_relationships: "label",
      homes_mover_rewards: "disclosure_json",
      homes_privacy_requests: "acknowledgement deleted_summary retained_records",
      homes_rental_fee_types: "aliases_json default_payment_stage display_name payment_stages_json percentage_bases_json short_name",
      homes_report_reasons: "evidence_kinds guidance label",
      homes_reward_policies: "cancellation_rule dispute_rule eligibility_milestone fraud_review_rules payout_eligibility_rule reversal_rule",
    });
  assert.deepEqual(labels("erasedByStep"), {
      audit_logs: "after_snapshot before_snapshot ip_address",
      homes_access_checkouts: "provider_checkout_url",
      homes_access_events: "actor_id metadata_json trace_id",
      homes_access_payment_evidence: "evidence_json",
      homes_approved_testers: "note phone_number revoke_reason",
      homes_connection_events: "actor_id metadata_json trace_id",
      homes_identity_checks: "evidence_reference review_note",
      homes_inspection_agents: "display_name",
      homes_inspection_applications: "display_name experience review_reference",
      homes_inspection_arrangements: "access_note",
      homes_inspection_mutation_results: "result_json",
      homes_inspection_offers: "expense_description includes refund_terms",
      homes_inspection_payment_destinations: "account_last4 account_name account_number_encrypted bank_code bank_name",
      homes_inspection_provider_preferences: "areas_json",
      homes_journey_events: "actor_id metadata_json",
      homes_listing_events: "actor_id metadata_json trace_id",
      homes_listings: "conversation_identity rental_costs_json",
      homes_match_alerts: "conversation_identity",
      homes_mobile_auth_challenges: "canonical_phone",
      homes_mobile_device_tokens: "push_token",
      homes_mobile_notifications: "body deep_link last_error payload_json title",
      homes_mobile_session_events: "actor_id metadata_json",
      homes_mobile_sessions: "canonical_phone device_label",
      homes_participants: "canonical_phone",
      homes_rental_cost_drafts: "input_json",
      homes_search_events: "actor_id metadata_json trace_id",
      homes_search_subscriptions: "apartment_type area_label conversation_identity hard_requirements preferences",
      homes_privacy_erasure_holds: "held_listing_text retained_phone",
      homes_staff_action_events: "metadata_json reason",
      homes_workplaces: "label location_source",
      inbox_events: "conversation_key error_message payload_json result_json trace_id",
      outbox_aggregate_sequences: "aggregate_id",
      outbox_commands: "aggregate_id canonical_payload_json error_message provider_reference registry_operation_key registry_revision_id response_json trace_id",
      platform_pending_confirmations: "actor_id canonical_payload_json confirmation_event_id displayed_summary idempotency_key result_json session_id",
    });
});

test("the identity proof purge enforces the registry retention windows", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const now = "2026-12-15T10:00:00.000Z";
    const daysAgo = (days: number) => new Date(Date.parse(now) - days * 86_400_000).toISOString();
    const proofRetention = PLATFORM_IDENTITY_DATA_CLASSIFICATION.find((entry) => entry.table === "web_checkout_identity_proofs")!.retention.days!;
    const staffRetention = PLATFORM_IDENTITY_DATA_CLASSIFICATION.find((entry) => entry.table === "homes_staff_authorizations")!.retention.days!;
    for (const [id, expiresAt] of [["proof-old", daysAgo(proofRetention + 1)], ["proof-recent", daysAgo(proofRetention - 1)], ["proof-live", daysAgo(-1)]]) {
      await db.execute(
        `INSERT INTO web_checkout_identity_proofs (id, tenant_id, route_id, canonical_phone, intent_type, subject_id, intent_digest,
           browser_verifier_hash, token_hash, expires_at) VALUES ($1, 'neo', 'commerce-route', '+2348000000301', 'checkout', 'cart', 'd', 'v', $1, $2)`,
        [id, expiresAt],
      );
    }
    const user = await createUser(db, { phoneNumber: "+2348000000302", name: "Staff fixture", roles: ["ops_admin"] });
    await db.execute(
      `INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, user_id, created_at, updated_at)
       VALUES ('purge-participant', 'neo-homes', '+2348000000302', 'whatsapp', $1, $2, $2)`,
      [user.id, now],
    );
    await db.execute(
      `INSERT INTO homes_mobile_sessions (id, tenant_id, route_id, participant_id, canonical_phone, token_hash, platform, expires_at, created_at, last_seen_at)
       VALUES ('purge-session', 'neo-homes', 'homes-route', 'purge-participant', '+2348000000302', 'purge-token', 'native', $1, $2, $2)`,
      [daysAgo(-1), now],
    );
    for (const [id, expiresAt] of [["staff-old", daysAgo(staffRetention + 1)], ["staff-recent", daysAgo(staffRetention - 1)]]) {
      await db.execute(
        `INSERT INTO homes_staff_authorizations (id, tenant_id, route_id, participant_id, user_id, homes_session_id, verifier_hash, expires_at)
         VALUES ($1, 'neo-homes', 'homes-route', 'purge-participant', $2, 'purge-session', $1, $3)`,
        [id, user.id, expiresAt],
      );
    }
    assert.deepEqual(await purgeExpiredCanonicalIdentityProofs(db, now), { checkoutProofs: 1, staffAuthorizations: 1 });
    assert.deepEqual((await db.query<{ id: string }>("SELECT id FROM web_checkout_identity_proofs ORDER BY id")).map((row) => row.id), ["proof-live", "proof-recent"]);
    assert.deepEqual((await db.query<{ id: string }>("SELECT id FROM homes_staff_authorizations ORDER BY id")).map((row) => row.id), ["staff-recent"]);
    assert.deepEqual(await purgeExpiredCanonicalIdentityProofs(db, now), { checkoutProofs: 0, staffAuthorizations: 0 });
  } finally {
    await db.close();
  }
});

test("integrated workspace, membership and public-token mutations append immutable correlated events", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348013800010", "Integrated Owner");
    const invited = await createUser(db, { phoneNumber: "+2348013800011", name: "Integrated Invitee", roles: ["buyer"] });
    const role = await createNeoWorkspaceRole(db, {
      actorUserId: owner.id, workspaceId: workspace.id, key: "audit_helper", name: "Audit helper",
      permissions: ["workspace.read", "programme.read"], now: NOW,
    });
    assert.equal(role.key, "audit_helper");
    const { token: inviteToken } = await createNeoWorkspaceInvitation(db, {
      actorUserId: owner.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013800011",
      roleKey: "reviewer", expiresAt: "2026-12-16T10:00:00.000Z", now: NOW,
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: invited.id, token: inviteToken, now: "2026-12-15T10:02:00.000Z" });
    const actor = { actorUserId: owner.id, workspaceId: workspace.id };
    const draft = await createNeoApplicationDraft(db, {
      ...actor, key: "audit", name: "Audit Programme", definition: NEO_TRAINING_ACADEMY_EXAMPLE, now: NOW,
    });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256, now: NOW });
    const instance = await createProgrammeInstance(db, { ...application, key: "audit", name: "Audit Programme", now: NOW });
    const { record: publicToken, token: rawPublicToken } = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "programme", scopeRef: instance.id,
      capabilities: ["record.read"], label: "Audit link", expiresAt: "2026-12-16T10:00:00.000Z", now: NOW,
    });
    await revokeNeoPublicAccessToken(db, { actorUserId: owner.id, workspaceId: workspace.id, tokenId: publicToken.id, now: "2026-12-15T10:03:00.000Z" });

    const events = await listNeoWorkspaceAuditEvents(db, { actorUserId: owner.id, workspaceId: workspace.id, limit: 100 });
    const actions = new Set(events.map((event) => event.action));
    for (const expected of [
      "neo.workspace.created",
      NEO_MEMBERSHIP_ACTIONS.roleCreated,
      NEO_MEMBERSHIP_ACTIONS.invitationCreated,
      NEO_MEMBERSHIP_ACTIONS.invitationAccepted,
      NEO_MEMBERSHIP_ACTIONS.memberAdded,
      NEO_PUBLIC_ACCESS_ACTIONS.issued,
      NEO_PUBLIC_ACCESS_ACTIONS.revoked,
    ]) assert.ok(actions.has(expected), `missing ${expected}`);
    const verified = await verifyNeoWorkspaceAuditChain(db, { actorUserId: owner.id, workspaceId: workspace.id });
    assert.equal(verified.valid, true);
    assert.equal(verified.count, events.length);
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes(rawPublicToken), false);
    assert.equal(serialized.includes(inviteToken), false);
    assert.equal(serialized.includes("+2348013800011"), false);
  } finally {
    await db.close();
  }
});

test("immutable audit insertion failure rolls back workspace creation atomically", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const user = await createUser(db, { phoneNumber: "+2348013800020", name: "Rollback Owner", roles: ["merchant_owner"] });
    let failingDb: AppDatabase;
    failingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes("INSERT INTO neo_workspace_audit_events")) throw new Error("injected immutable audit failure");
            return await target.execute(sql, params);
          };
        }
        if (property === "transaction") {
          return <T>(action: (transaction: AppDatabase) => Promise<T> | T) => target.transaction(() => action(failingDb));
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(
      () => createNeoWorkspace(failingDb, { actorUserId: user.id, name: "Rollback Workspace", environment: "test" }),
      /injected immutable audit failure/,
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspaces"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'neo_workspace'"))?.count, 0);
  } finally {
    await db.close();
  }
});
