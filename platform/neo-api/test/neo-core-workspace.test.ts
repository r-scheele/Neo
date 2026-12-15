import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import {
  archiveNeoWorkspace,
  createNeoWorkspace,
  getNeoWorkspaceForActor,
  listNeoWorkspacesForActor,
  NEO_WORKSPACE_ACTIONS,
  NEO_WORKSPACE_ENTITY_TYPE,
  NeoWorkspaceError,
  type CreateNeoWorkspaceInput,
} from "../src/neo-core/workspaces";

async function owner(db: AppDatabase, phoneNumber: string, name = "Owner") {
  return await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
}

test("a canonical owner creates, lists, reads and archives multiple workspaces with audited tenant identity", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const user = await owner(db, "+2348013400001", "Ada Owner");
    const first = await createNeoWorkspace(db, {
      actorUserId: user.id,
      name: " Abuja Football Competition ",
      slug: "abuja-football",
      businessType: "Sports association",
      address: "12 Wuse Road, Abuja",
      city: "Abuja",
      region: "FCT",
      environment: "test",
      now: "2026-12-15T10:00:00.000Z",
    });
    const second = await createNeoWorkspace(db, {
      actorUserId: user.id,
      name: "Coding Bootcamp",
      environment: "test",
      now: "2026-12-15T10:01:00.000Z",
    });

    assert.equal(first.tenantId, first.id);
    assert.equal(first.ownerUserId, user.id);
    assert.equal(first.name, "Abuja Football Competition");
    assert.equal(first.status, "active");
    assert.equal(first.address, "12 Wuse Road, Abuja");
    assert.equal(first.countryCode, "NG");
    assert.equal(first.timezone, "Africa/Lagos");
    assert.equal(first.locale, "en-NG");
    assert.equal(first.currency, "NGN");
    assert.match(second.slug, /^coding-bootcamp-[a-f0-9]{8}$/);
    assert.notEqual(first.id, second.id);

    assert.deepEqual((await listNeoWorkspacesForActor(db, { actorUserId: user.id })).map((workspace) => workspace.id), [first.id, second.id]);
    const read = await getNeoWorkspaceForActor(db, { actorUserId: user.id, workspaceId: first.id });
    assert.deepEqual(read, first);

    const archived = await archiveNeoWorkspace(db, { actorUserId: user.id, workspaceId: first.id, now: "2026-12-15T11:00:00.000Z" });
    assert.equal(archived.status, "archived");
    assert.equal(archived.archivedAt, "2026-12-15T11:00:00.000Z");
    assert.equal(archived.updatedAt, "2026-12-15T11:00:00.000Z");
    const archivedAgain = await archiveNeoWorkspace(db, { actorUserId: user.id, workspaceId: first.id, now: "2026-12-15T12:00:00.000Z" });
    assert.deepEqual(archivedAgain, archived);
    assert.deepEqual((await listNeoWorkspacesForActor(db, { actorUserId: user.id })).map((workspace) => workspace.id), [second.id, first.id]);

    const createdOneLogs = await auditLogsForEntity(db, NEO_WORKSPACE_ENTITY_TYPE, first.id);
    assert.deepEqual(createdOneLogs.map((log) => log.action), [NEO_WORKSPACE_ACTIONS.created, NEO_WORKSPACE_ACTIONS.archived]);
    assert.ok(createdOneLogs.every((log) => log.actor_type === "user" && log.actor_id === user.id && log.entity_id === first.id));
    assert.equal(createdOneLogs[0]?.before_snapshot, null);
    assert.match(createdOneLogs[0]?.after_snapshot ?? "", new RegExp(first.id));
    assert.match(createdOneLogs[1]?.before_snapshot ?? "", /"status":"active"/);
    assert.match(createdOneLogs[1]?.after_snapshot ?? "", /"status":"archived"/);
    assert.equal((await auditLogsForEntity(db, NEO_WORKSPACE_ENTITY_TYPE, second.id)).length, 1);
  } finally {
    await db.close();
  }
});

test("cross-owner reads and archives fail closed with no mutation or audit", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const alice = await owner(db, "+2348013400002", "Alice");
    const bob = await owner(db, "+2348013400003", "Bob");
    const workspace = await createNeoWorkspace(db, { actorUserId: alice.id, name: "Alice Workspace", environment: "test", now: "2026-12-15T10:00:00.000Z" });
    const before = await getNeoWorkspaceForActor(db, { actorUserId: alice.id, workspaceId: workspace.id });

    await assert.rejects(() => getNeoWorkspaceForActor(db, { actorUserId: bob.id, workspaceId: workspace.id }), (error: unknown) => error instanceof NeoWorkspaceError && error.code === "not_found");
    await assert.rejects(() => archiveNeoWorkspace(db, { actorUserId: bob.id, workspaceId: workspace.id }), (error: unknown) => error instanceof NeoWorkspaceError && error.code === "not_found");
    await assert.rejects(() => getNeoWorkspaceForActor(db, { actorUserId: alice.id, workspaceId: "missing-workspace" }), (error: unknown) => error instanceof NeoWorkspaceError && error.code === "not_found");
    assert.deepEqual(await listNeoWorkspacesForActor(db, { actorUserId: bob.id }), []);
    assert.deepEqual(await getNeoWorkspaceForActor(db, { actorUserId: alice.id, workspaceId: workspace.id }), before);
    assert.deepEqual((await auditLogsForEntity(db, NEO_WORKSPACE_ENTITY_TYPE, workspace.id)).map((log) => log.action), [NEO_WORKSPACE_ACTIONS.created]);
  } finally {
    await db.close();
  }
});

test("server-owned identity rejects spoofing and validates all bounded metadata", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const alice = await owner(db, "+2348013400004", "Alice");
    const bob = await owner(db, "+2348013400005", "Bob");
    const base: CreateNeoWorkspaceInput = { actorUserId: alice.id, name: "Validation Workspace", environment: "test" };

    for (const spoof of [{ ownerUserId: bob.id }, { tenantId: "spoofed-tenant" }, { id: "spoofed-workspace" }, { unknownField: true }]) {
      await assert.rejects(
        () => createNeoWorkspace(db, { ...base, ...spoof } as CreateNeoWorkspaceInput),
        (error: unknown) => error instanceof NeoWorkspaceError && error.code === "invalid_input",
      );
    }
    await assert.rejects(
      () => createNeoWorkspace(db, { ...base, actorUserId: "missing-user" }),
      (error: unknown) => error instanceof NeoWorkspaceError && error.code === "actor_not_found",
    );
    const invalidInputs: Array<[Partial<CreateNeoWorkspaceInput>, RegExp]> = [
      [{ name: "   " }, /Workspace name/],
      [{ name: "bad\nname" }, /Workspace name/],
      [{ slug: "Bad Slug" }, /slug/],
      [{ slug: "bad_slug" }, /slug/],
      [{ countryCode: "ng" }, /Country code/],
      [{ currency: "NG" }, /Currency/],
      [{ timezone: "Not/AZone" }, /Timezone/],
      [{ locale: "not a locale" }, /Locale/],
      [{ environment: "qa" as "test" }, /Environment/],
      [{ businessType: "x".repeat(81) }, /Business type/],
      [{ address: "x".repeat(241) }, /Address/],
    ];
    for (const [override, pattern] of invalidInputs) {
      await assert.rejects(
        () => createNeoWorkspace(db, { ...base, ...override }),
        (error: unknown) => error instanceof NeoWorkspaceError && error.code === "invalid_input" && pattern.test(error.message),
      );
    }
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspaces"))?.count, 0);

    const workspace = await createNeoWorkspace(db, { ...base, slug: "shared-slug", now: "2026-12-15T10:00:00.000Z" });
    await assert.rejects(
      () => createNeoWorkspace(db, { ...base, slug: "shared-slug" }),
      (error: unknown) => error instanceof NeoWorkspaceError && error.code === "slug_conflict",
    );
    const bobWorkspace = await createNeoWorkspace(db, { actorUserId: bob.id, name: "Bob Workspace", slug: "shared-slug", environment: "test" });
    assert.notEqual(bobWorkspace.id, workspace.id);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspaces"))?.count, 2);
    assert.equal(workspace.ownerUserId, alice.id);
  } finally {
    await db.close();
  }
});

test("database constraints reject malformed workspace rows even outside the service", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const user = await owner(db, "+2348013400007", "Constraint Owner");
    const insert = (overrides: {
      id?: string;
      slug?: string;
      status?: string;
      countryCode?: string;
      currency?: string;
      environment?: string;
      archivedAt?: string | null;
    } = {}) => db.execute(
      `INSERT INTO neo_workspaces (
        id, owner_user_id, name, slug, status, country_code, timezone, locale, currency, environment, created_at, updated_at, archived_at
      ) VALUES ($1, $2, 'Constraint Workspace', $3, $4, $5, 'Africa/Lagos', 'en-NG', $6, $7, '2026-12-15T10:00:00.000Z', '2026-12-15T10:00:00.000Z', $8)`,
      [
        overrides.id ?? "constraint-workspace",
        user.id,
        overrides.slug ?? "constraint-workspace",
        overrides.status ?? "active",
        overrides.countryCode ?? "NG",
        overrides.currency ?? "NGN",
        overrides.environment ?? "test",
        overrides.archivedAt ?? null,
      ],
    );

    await assert.rejects(() => insert({ status: "archived", archivedAt: null }));
    await assert.rejects(() => insert({ status: "active", archivedAt: "2026-12-15T11:00:00.000Z" }));
    await assert.rejects(() => insert({ id: "bad-slug", slug: "Bad-Slug" }));
    await assert.rejects(() => insert({ id: "bad-country", countryCode: "ng" }));
    await assert.rejects(() => insert({ id: "bad-currency", currency: "ngn" }));
    await assert.rejects(() => insert({ id: "bad-env", environment: "qa" }));
    await insert();
    await assert.rejects(() => insert({ id: "duplicate-slug", slug: "constraint-workspace" }));
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspaces"))?.count, 1);
  } finally {
    await db.close();
  }
});

test("audit failure rolls back workspace creation and archive atomically", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const user = await owner(db, "+2348013400006", "Audit Owner");
    let failingDb: AppDatabase;
    failingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes("INSERT INTO audit_logs")) throw new Error("injected workspace audit failure");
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
      /injected workspace audit failure/,
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspaces"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = $1", [NEO_WORKSPACE_ENTITY_TYPE]))?.count, 0);

    const existing = await createNeoWorkspace(db, { actorUserId: user.id, name: "Audit Archive Workspace", environment: "test", now: "2026-12-15T10:00:00.000Z" });
    await assert.rejects(
      () => archiveNeoWorkspace(failingDb, { actorUserId: user.id, workspaceId: existing.id, now: "2026-12-15T11:00:00.000Z" }),
      /injected workspace audit failure/,
    );
    const unchanged = await getNeoWorkspaceForActor(db, { actorUserId: user.id, workspaceId: existing.id });
    assert.equal(unchanged.status, "active");
    assert.equal(unchanged.archivedAt, undefined);
    assert.deepEqual((await auditLogsForEntity(db, NEO_WORKSPACE_ENTITY_TYPE, existing.id)).map((log) => log.action), [NEO_WORKSPACE_ACTIONS.created]);
  } finally {
    await db.close();
  }
});
