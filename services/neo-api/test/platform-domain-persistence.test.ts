import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import {
  appendPlatformExecution,
  defineDomainPersistenceRegistration,
  platformExecutionForScope,
  PlatformDomainPersistenceError,
  resolvePersistedDomainIdentity,
} from "../src/shared/platform/domain-persistence";

const commercePersistence = defineDomainPersistenceRegistration({
  schemaVersion: "neo-domain-persistence-registration-v1",
  domain: "commerce",
  adapterVersion: "neo-conversation-tools-v20",
  legacyTenantId: "neo",
});

const referencePersistence = defineDomainPersistenceRegistration({
  schemaVersion: "neo-domain-persistence-registration-v1",
  domain: "reference",
  adapterVersion: "reference-domain-adapter-v1",
});

test("legacy Commerce identities resolve through explicit verified defaults", () => {
  assert.deepEqual(resolvePersistedDomainIdentity(commercePersistence, {}), {
    tenantId: "neo",
    domain: "commerce",
    domainAdapterVersion: "neo-conversation-tools-v20",
  });
  assert.throws(
    () => resolvePersistedDomainIdentity(referencePersistence, {}),
    (error: Error) => error instanceof PlatformDomainPersistenceError && error.code === "domain_mismatch",
  );
});

test("forward migration backfills existing conversation records with Commerce identity and versions", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const now = "2026-07-18T12:00:00.000Z";
    await db.execute(
      `INSERT INTO chat_sessions (id, channel, phone_number, role_context, state, started_at, last_message_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      ["legacy-session", "whatsapp", "+2348000000000", "buyer", "idle", now, now],
    );
    const row = await db.queryOne<{ tenant_id: string; domain: string; domain_adapter_version: string }>(
      "SELECT tenant_id, domain, domain_adapter_version FROM chat_sessions WHERE id = $1",
      ["legacy-session"],
    );
    assert.deepEqual(row, {
      tenant_id: "neo",
      domain: "commerce",
      domain_adapter_version: "neo-conversation-tools-v23",
    });
  } finally {
    await db.close();
  }
});

test("generic execution persistence isolates tenant and domain and preserves contract versions", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await appendPlatformExecution(db, referencePersistence, {
      tenantId: "tenant-a",
      actorId: "user-1",
      subjectId: "subject-1",
      conversationId: "conversation-1",
      payloadSchemaVersion: "reference-operation-state-v1",
      channel: "api",
      executionType: "operation_simulation",
      executionKey: "operation-1",
      contractVersions: { workflow: "reference-operation-workflow-v1", policy: "reference-operation-policy-v1" },
      state: { amount: 12_000, currency: "NGN", status: "awaiting_confirmation" },
      createdAt: "2026-07-18T12:00:00.000Z",
    });
    const record = await platformExecutionForScope<typeof referencePersistence.domain, { amount: number; currency: string; status: string }>(
      db,
      referencePersistence,
      { tenantId: "tenant-a", executionKey: "operation-1" },
    );
    assert.equal(record?.domain, "reference");
    assert.equal(record?.state.status, "awaiting_confirmation");
    assert.equal(record?.contractVersions.policy, "reference-operation-policy-v1");
    assert.equal(await platformExecutionForScope(db, referencePersistence, { tenantId: "tenant-b", executionKey: "operation-1" }), undefined);
    assert.rejects(
      () => platformExecutionForScope(db, commercePersistence, { tenantId: "tenant-a", executionKey: "operation-1" }),
      (error: Error) => error instanceof PlatformDomainPersistenceError && error.code === "domain_mismatch",
    );
    await assert.rejects(
      () => db.execute("UPDATE platform_execution_records SET state_json = $1 WHERE execution_key = $2", ["{}", "operation-1"]),
      /immutable/i,
    );
  } finally {
    await db.close();
  }
});
