import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import {
  issueNeoPublicAccessToken,
  listNeoPublicAccessTokens,
  NEO_PUBLIC_ACCESS_ACTIONS,
  NEO_PUBLIC_ACCESS_ENTITY_TYPE,
  NeoPublicAccessError,
  resolveNeoPublicAccessToken,
  revokeNeoPublicAccessToken,
} from "../src/neo-core/public-access";
import { auditLogsForEntity } from "../src/shared/audit";

const NOW = "2026-12-15T10:00:00.000Z";
const EXPIRES = "2026-12-16T10:00:00.000Z";

async function ownerAndWorkspace(db: AppDatabase, phoneNumber: string, name: string) {
  const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name, environment: "test", now: NOW });
  return { user, workspace };
}

function expectsCode(code: string) {
  return (error: unknown) => error instanceof NeoPublicAccessError && error.code === code;
}

test("public access tokens are hashed, audited without secrets, listable and consume bounded uses", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348013700001", "Token Owner");
    const issued = await issueNeoPublicAccessToken(db, {
      actorUserId: owner.id,
      workspaceId: workspace.id,
      scopeType: "programme",
      scopeRef: "programme-1",
      capabilities: ["form.submit", "record.read"],
      label: "Team registration",
      expiresAt: EXPIRES,
      maxUses: 2,
      now: NOW,
    });
    assert.ok(issued.token.length >= 32);
    assert.equal(issued.record.workspaceId, workspace.id);
    assert.equal(issued.record.scopeType, "programme");
    assert.equal(issued.record.scopeRef, "programme-1");
    assert.deepEqual(issued.record.capabilities, ["form.submit", "record.read"].sort((a, b) => ["record.read", "form.submit", "document.upload", "document.download_own", "payment.initiate", "status.read_own"].indexOf(a) - ["record.read", "form.submit", "document.upload", "document.download_own", "payment.initiate", "status.read_own"].indexOf(b)));
    assert.equal(issued.record.label, "Team registration");
    assert.equal(issued.record.maxUses, 2);
    assert.equal(issued.record.usedCount, 0);

    const row = await db.queryOne<{ token_hash: string; used_count: number }>("SELECT token_hash, used_count FROM neo_public_access_tokens WHERE id = $1", [issued.record.id]);
    assert.equal(row?.token_hash.length, 64);
    assert.notEqual(row?.token_hash, issued.token);
    assert.equal(row?.used_count, 0);

    const logs = await auditLogsForEntity(db, NEO_PUBLIC_ACCESS_ENTITY_TYPE, issued.record.id);
    assert.deepEqual(logs.map((log) => log.action), [NEO_PUBLIC_ACCESS_ACTIONS.issued]);
    assert.equal(JSON.stringify(logs).includes(issued.token), false);
    assert.equal(JSON.stringify(logs).includes(row!.token_hash), false);

    const listed = await listNeoPublicAccessTokens(db, { actorUserId: owner.id, workspaceId: workspace.id });
    assert.equal(listed.length, 1);
    assert.equal(JSON.stringify(listed).includes("token_hash"), false);
    assert.equal(JSON.stringify(listed).includes(issued.token), false);

    const resolved = await resolveNeoPublicAccessToken(db, {
      token: issued.token,
      workspaceId: workspace.id,
      scopeType: "programme",
      scopeRef: "programme-1",
      requiredCapability: "form.submit",
      now: "2026-12-15T10:01:00.000Z",
    });
    assert.equal(resolved.id, issued.record.id);
    assert.equal(resolved.usedCount, 0);

    const consumedOne = await resolveNeoPublicAccessToken(db, {
      token: issued.token,
      workspaceId: workspace.id,
      scopeType: "programme",
      scopeRef: "programme-1",
      requiredCapability: "form.submit",
      consume: true,
      now: "2026-12-15T10:02:00.000Z",
    });
    assert.equal(consumedOne.usedCount, 1);
    const consumedTwo = await resolveNeoPublicAccessToken(db, {
      token: issued.token,
      workspaceId: workspace.id,
      scopeType: "programme",
      scopeRef: "programme-1",
      requiredCapability: "form.submit",
      consume: true,
      now: "2026-12-15T10:03:00.000Z",
    });
    assert.equal(consumedTwo.usedCount, 2);
    await assert.rejects(
      () => resolveNeoPublicAccessToken(db, { token: issued.token, workspaceId: workspace.id, scopeType: "programme", scopeRef: "programme-1", requiredCapability: "form.submit", consume: true, now: "2026-12-15T10:04:00.000Z" }),
      expectsCode("invalid_token"),
    );
    await assert.rejects(
      () => resolveNeoPublicAccessToken(db, { token: issued.token, workspaceId: workspace.id, now: "2026-12-15T10:04:00.000Z" }),
      expectsCode("invalid_token"),
    );
  } finally {
    await db.close();
  }
});

test("expired, tampered, scope-mismatched, cross-workspace and revoked tokens fail closed generically", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348013700002", "Token Owner");
    const other = await ownerAndWorkspace(db, "+2348013700003", "Other Owner");
    const issued = await issueNeoPublicAccessToken(db, {
      actorUserId: owner.id, workspaceId: workspace.id, scopeType: "submission", scopeRef: "submission-1",
      capabilities: ["status.read_own"], expiresAt: EXPIRES, now: NOW,
    });

    await assert.rejects(() => resolveNeoPublicAccessToken(db, { token: "short", now: NOW }), expectsCode("invalid_token"));
    await assert.rejects(() => resolveNeoPublicAccessToken(db, { token: `${issued.token}x`, now: NOW }), expectsCode("invalid_token"));
    await assert.rejects(() => resolveNeoPublicAccessToken(db, { token: issued.token, now: EXPIRES }), expectsCode("invalid_token"));
    await assert.rejects(() => resolveNeoPublicAccessToken(db, { token: issued.token, workspaceId: other.workspace.id, now: NOW }), expectsCode("invalid_token"));
    await assert.rejects(() => resolveNeoPublicAccessToken(db, { token: issued.token, workspaceId: workspace.id, scopeType: "programme", scopeRef: "programme-1", now: NOW }), expectsCode("invalid_token"));
    await assert.rejects(() => resolveNeoPublicAccessToken(db, { token: issued.token, workspaceId: workspace.id, scopeType: "submission", scopeRef: "submission-2", now: NOW }), expectsCode("invalid_token"));
    await assert.rejects(() => resolveNeoPublicAccessToken(db, { token: issued.token, workspaceId: workspace.id, scopeType: "submission", scopeRef: "submission-1", requiredCapability: "form.submit", now: NOW }), expectsCode("invalid_token"));
    await resolveNeoPublicAccessToken(db, { token: issued.token, workspaceId: workspace.id, scopeType: "submission", scopeRef: "submission-1", requiredCapability: "status.read_own", now: NOW });

    await assert.rejects(() => revokeNeoPublicAccessToken(db, { actorUserId: other.user.id, workspaceId: workspace.id, tokenId: issued.record.id, now: NOW }), expectsCode("forbidden"));
    await assert.rejects(() => listNeoPublicAccessTokens(db, { actorUserId: other.user.id, workspaceId: workspace.id }), expectsCode("forbidden"));
    await assert.rejects(() => issueNeoPublicAccessToken(db, { actorUserId: other.user.id, workspaceId: workspace.id, scopeType: "programme", scopeRef: "programme-1", capabilities: ["record.read"], expiresAt: EXPIRES, now: NOW }), expectsCode("forbidden"));

    const revoked = await revokeNeoPublicAccessToken(db, { actorUserId: owner.id, workspaceId: workspace.id, tokenId: issued.record.id, now: "2026-12-15T10:05:00.000Z" });
    assert.equal(revoked.status, "revoked");
    assert.equal(revoked.revokedByUserId, owner.id);
    assert.deepEqual(await revokeNeoPublicAccessToken(db, { actorUserId: owner.id, workspaceId: workspace.id, tokenId: issued.record.id, now: "2026-12-15T10:06:00.000Z" }), revoked);
    await assert.rejects(() => resolveNeoPublicAccessToken(db, { token: issued.token, workspaceId: workspace.id, scopeType: "submission", scopeRef: "submission-1", now: NOW }), expectsCode("invalid_token"));
    assert.deepEqual(
      (await auditLogsForEntity(db, NEO_PUBLIC_ACCESS_ENTITY_TYPE, issued.record.id)).map((log) => log.action),
      [NEO_PUBLIC_ACCESS_ACTIONS.issued, NEO_PUBLIC_ACCESS_ACTIONS.revoked],
    );

    await assert.rejects(() => issueNeoPublicAccessToken(db, { actorUserId: owner.id, workspaceId: workspace.id, scopeType: "programme", scopeRef: "programme-1", capabilities: ["record.read"], expiresAt: "2026-12-14T10:00:00.000Z", now: NOW }), expectsCode("invalid_input"));
    await assert.rejects(() => issueNeoPublicAccessToken(db, { actorUserId: owner.id, workspaceId: workspace.id, scopeType: "programme", scopeRef: "programme-1", capabilities: ["record.read"], expiresAt: "2026-04-01T10:00:00.000Z", now: NOW }), expectsCode("invalid_input"));
    await assert.rejects(() => issueNeoPublicAccessToken(db, { actorUserId: owner.id, workspaceId: workspace.id, scopeType: "programme", scopeRef: "programme-1", capabilities: ["unknown.capability"] as never, expiresAt: EXPIRES, now: NOW }), expectsCode("invalid_input"));
    await assert.rejects(() => issueNeoPublicAccessToken(db, { actorUserId: owner.id, workspaceId: workspace.id, scopeType: "unknown" as never, scopeRef: "programme-1", capabilities: ["record.read"], expiresAt: EXPIRES, now: NOW }), expectsCode("invalid_input"));
    await assert.rejects(() => issueNeoPublicAccessToken(db, { actorUserId: owner.id, workspaceId: workspace.id, scopeType: "programme", scopeRef: "programme-1", capabilities: ["record.read"], expiresAt: EXPIRES, maxUses: 0, now: NOW }), expectsCode("invalid_input"));
  } finally {
    await db.close();
  }
});

test("public token resolution applies the configured rate limit before revealing token validity", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348013700004", "Rate Limit Owner");
    const issued = await issueNeoPublicAccessToken(db, {
      actorUserId: owner.id, workspaceId: workspace.id, scopeType: "programme", scopeRef: "programme-1",
      capabilities: ["record.read"], expiresAt: EXPIRES, now: NOW,
    });
    const rateLimit = { bucketKey: "public-token-client-1", rule: { name: "public-token-test", max: 1, windowMs: 60000 } };
    await assert.rejects(
      () => resolveNeoPublicAccessToken(db, { token: "bad-token-value-that-is-long-enough", rateLimit, now: NOW }),
      expectsCode("invalid_token"),
    );
    await assert.rejects(
      () => resolveNeoPublicAccessToken(db, { token: issued.token, rateLimit, now: "2026-12-15T10:00:10.000Z" }),
      expectsCode("rate_limited"),
    );
    await resolveNeoPublicAccessToken(db, { token: issued.token, rateLimit: { ...rateLimit, bucketKey: "public-token-client-2" }, now: "2026-12-15T10:00:20.000Z" });
    await resolveNeoPublicAccessToken(db, { token: issued.token, now: "2026-12-15T10:00:30.000Z" });
  } finally {
    await db.close();
  }
});
