import assert from "node:assert/strict";
import test from "node:test";

import {
  digestScopedWebHandoff,
  issueScopedWebHandoff,
  MAX_SCOPED_WEB_HANDOFF_MS,
  planScopedWebHandoffSubmit,
  ScopedWebHandoffError,
  verifyScopedWebHandoff,
} from "../src/shared/presentation/web-handoff";
import type { ScopedWebHandoffClaims, ScopedWebHandoffStore } from "../src/shared/presentation/web-handoff";

const now = new Date("2026-12-24T12:00:00.000Z");
const expected = { purpose: "appointments.book", route: "whatsapp.homes" };
const claims = {
  actorId: "actor-1",
  goalId: "goal-1",
  subjectId: "subject-1",
  subjectVersion: "v3",
  ...expected,
  issuedAt: now.toISOString(),
  expiresAt: "2026-12-24T12:30:00.000Z",
};

function memoryStore() {
  const rows = new Map<string, ScopedWebHandoffClaims>();
  const consumed = new Set<string>();
  const store: ScopedWebHandoffStore = {
    async insert(digest, value) { rows.set(digest, value); },
    async read(digest) { return rows.get(digest); },
    async consume(digest) {
      if (consumed.has(digest)) return false;
      consumed.add(digest);
      return true;
    },
    async isConsumed(digest) { return consumed.has(digest); },
  };
  return { store, rows, consumed };
}

const isCurrent = async () => true;
const viewerActorId = claims.actorId;
const code = (expectedCode: string) => (error: unknown) => error instanceof ScopedWebHandoffError && error.code === expectedCode;

test("the token is an opaque random id and the claims stay server-side", async () => {
  const { store, rows } = memoryStore();
  const token = await issueScopedWebHandoff({ store, claims: { ...claims, phone: "+2348012345678" } as never, now });
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(token, await issueScopedWebHandoff({ store, claims, now }));
  assert.deepEqual(rows.get(digestScopedWebHandoff(token)), claims);
  assert.ok(![...rows.keys()].includes(token));
});

test("the signed-in owner can load it from the URL; the server re-checks ownership", async () => {
  const { store } = memoryStore();
  const token = await issueScopedWebHandoff({ store, claims, now });
  assert.deepEqual(await verifyScopedWebHandoff({ token, store, expected, viewerActorId, isCurrent, now }), claims);
  await assert.rejects(() => verifyScopedWebHandoff({ token, store, expected, viewerActorId, isCurrent: async () => false, now }), code("token_binding_mismatch"));
  for (const wrong of [{ purpose: "other" }, { route: "whatsapp.commerce" }]) {
    await assert.rejects(() => verifyScopedWebHandoff({ token, store, expected: { ...expected, ...wrong }, viewerActorId, isCurrent, now }), code("token_binding_mismatch"));
  }
});

test("lifetime is bounded", async () => {
  const { store, rows } = memoryStore();
  const tooLong = new Date(now.getTime() + MAX_SCOPED_WEB_HANDOFF_MS + 1).toISOString();
  for (const expiresAt of [tooLong, now.toISOString(), "never"]) {
    await assert.rejects(() => issueScopedWebHandoff({ store, claims: { ...claims, expiresAt }, now }), code("invalid_claims"));
  }
  await assert.rejects(() => issueScopedWebHandoff({ store, claims: { ...claims, issuedAt: "2027-01-01T00:00:00.000Z", expiresAt: "2027-01-01T00:10:00.000Z" }, now }), code("invalid_claims"));
  assert.equal(rows.size, 0);
  const token = await issueScopedWebHandoff({ store, claims, now });
  await assert.rejects(() => verifyScopedWebHandoff({ token, store, expected, viewerActorId, isCurrent, now: new Date(claims.expiresAt) }), code("expired_token"));
});

test("unknown and altered tokens fail closed without consuming", async () => {
  const { store, consumed } = memoryStore();
  const token = await issueScopedWebHandoff({ store, claims, now });
  for (const altered of [` ${token}`, `${token}\n`, "a".repeat(43), ""]) {
    assert.deepEqual(await planScopedWebHandoffSubmit({ token: altered, store, expected, viewerActorId, isCurrent, now }), { status: "rejected", reason: "invalid_token" });
  }
  assert.equal(consumed.size, 0);
});

test("a token is accepted once, including under concurrent submits, as a prepare step only", async () => {
  const { store } = memoryStore();
  const token = await issueScopedWebHandoff({ store, claims, now });
  const submit = () => planScopedWebHandoffSubmit({ token, store, expected, viewerActorId, isCurrent, now });
  const plans = await Promise.all([submit(), submit(), submit()]);
  const accepted = plans.filter((plan) => plan.status === "accepted");
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0], { status: "accepted", claims, operationKey: digestScopedWebHandoff(token), effect: "prepare" });
  assert.deepEqual(await submit(), { status: "rejected", reason: "replayed" });
});

test("a forwarded link is useless to another viewer and is not consumed", async () => {
  const { store, consumed } = memoryStore();
  const token = await issueScopedWebHandoff({ store, claims, now });
  for (const viewer of ["actor-2", ""]) {
    const access = { token, store, expected, viewerActorId: viewer, isCurrent, now };
    await assert.rejects(() => verifyScopedWebHandoff(access), code("token_binding_mismatch"));
    assert.deepEqual(await planScopedWebHandoffSubmit(access), { status: "rejected", reason: "token_binding_mismatch" });
  }
  assert.equal(consumed.size, 0);
  assert.equal((await planScopedWebHandoffSubmit({ token, store, expected, viewerActorId, isCurrent, now })).status, "accepted");
});

test("a consumed token no longer loads", async () => {
  const { store } = memoryStore();
  const token = await issueScopedWebHandoff({ store, claims, now });
  const access = { token, store, expected, viewerActorId, isCurrent, now };
  await planScopedWebHandoffSubmit(access);
  await assert.rejects(() => verifyScopedWebHandoff(access), code("replayed"));
});

test("a consumed token reports replayed to its owner even after it expires or its record moves on", async () => {
  const { store } = memoryStore();
  const token = await issueScopedWebHandoff({ store, claims, now });
  const access = { token, store, expected, viewerActorId, isCurrent, now };
  await planScopedWebHandoffSubmit(access);
  await assert.rejects(() => verifyScopedWebHandoff({ ...access, now: new Date(claims.expiresAt) }), code("replayed"));
  await assert.rejects(() => verifyScopedWebHandoff({ ...access, isCurrent: async () => false }), code("replayed"));
  await assert.rejects(() => verifyScopedWebHandoff({ ...access, viewerActorId: "actor-2" }), code("token_binding_mismatch"));
});

test("a submit that lands during the ownership check is reported as replayed", async () => {
  const { store } = memoryStore();
  const token = await issueScopedWebHandoff({ store, claims, now });
  const landsFirst = async () => {
    await store.consume(digestScopedWebHandoff(token));
    return false;
  };
  await assert.rejects(() => verifyScopedWebHandoff({ token, store, expected, viewerActorId, isCurrent: landsFirst, now }), code("replayed"));
});
