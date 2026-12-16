import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoGovernmentIdEvidenceAdapter, createNeoVerificationService } from "../src/neo-core/identity-verification";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { mockNinVerificationProvider } from "../src/shared/nin-verification";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("verification requires consent and scoped evidence, and never stores submitted identifiers", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348016300001", name: "Verification Lead", roles: ["merchant_owner"] });
    const subject = await createUser(db, { phoneNumber: "+2348012345678", name: "Programme Applicant", roles: ["buyer"] });
    const stranger = await createUser(db, { phoneNumber: "+2348016300002", name: "Other Member", roles: ["buyer"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Verification Workspace", environment: "test" });
    const another = await createNeoWorkspace(db, { actorUserId: stranger.id, name: "Other Workspace", environment: "test" });
    let now = new Date("2030-01-01T00:00:00Z");
    let vendorCalls = 0;
    let release!: () => void;
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => { started = resolve; });
    const providerReleased = new Promise<void>((resolve) => { release = resolve; });
    const service = createNeoVerificationService(db, {
      clock: () => now,
      adapters: {
        government_id: createNeoGovernmentIdEvidenceAdapter({
          name: "mock",
          async verifyNin(input) {
            vendorCalls += 1;
            return await mockNinVerificationProvider.verifyNin(input);
          },
        }, async (subjectId) => subjectId === subject.id ? subject.phoneNumber : undefined),
        document: async () => "retry",
        phone: async () => {
          started();
          await providerReleased;
          return "verified";
        },
      },
      reviewEvidence: async (_tx, context, evidence) =>
        context.subjectUserId === subject.id && context.kind === "document" && evidence === "verified-fixture-document" ? "verified" : undefined,
    });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id, subjectUserId: subject.id, purpose: "admissions", policyVersion: "v1" };
    const governmentId = await service.open({ ...actor, kind: "government_id" });
    const ref = { workspaceId: workspace.id, requestId: governmentId.requestId };
    const synthetic = "00000001630";
    assert.equal(governmentId.status, "awaiting_consent");
    await assert.rejects(service.verify(ref, subject.id, synthetic), { code: "blocked" });
    await assert.rejects(service.consent(ref, stranger.id, "grant", "v1"), { code: "forbidden" });
    await assert.rejects(service.consent(ref, subject.id, "grant", "wrong-policy"), { code: "blocked" });
    assert.equal(vendorCalls, 0);
    assert.equal((await service.consent(ref, subject.id, "grant", "v1")).status, "ready");
    await assert.rejects(service.read({ ...ref, workspaceId: another.id }, stranger.id), { code: "not_found" });
    await assert.rejects(service.read(ref, stranger.id), { code: "forbidden" });
    assert.equal((await service.verify(ref, subject.id, synthetic)).status, "verified");
    assert.equal(vendorCalls, 1);
    assert.equal((await service.read(ref, owner.id)).status, "verified");
    await assert.rejects(service.verify(ref, subject.id, synthetic), { code: "blocked" });

    const claim = { ...ref, requestId: (await service.open({ ...actor, kind: "phone" })).requestId };
    await service.consent(claim, subject.id, "grant", "v1");
    const check = service.verify(claim, subject.id, { clientClaim: true });
    await providerStarted;
    await assert.rejects(service.verify(claim, subject.id, { clientClaim: true }), { code: "blocked" });
    await service.consent(claim, subject.id, "withdraw", "v1");
    release();
    assert.equal((await check).status, "withdrawn");
    const state = await db.queryOne(
      "SELECT result FROM neo_verification_attempts WHERE workspace_id = $1 AND request_id = $2", [workspace.id, claim.requestId],
    );
    assert.deepEqual(state, { result: "discarded" });

    const document = { ...ref, requestId: (await service.open({ ...actor, kind: "document" })).requestId };
    await service.consent(document, subject.id, "grant", "v1");
    assert.equal((await service.verify(document, subject.id, synthetic)).status, "retry");
    await assert.rejects(service.verify(document, subject.id, synthetic), { code: "blocked" });
    for (const expected of ["retry", "review"]) {
      now = new Date(now.getTime() + 60_000);
      const resumed = await service.verify(document, subject.id, synthetic);
      assert.equal(resumed.status, expected);
    }
    await assert.rejects(service.review(document, stranger.id, "verified-fixture-document"), { code: "forbidden" });
    await assert.rejects(service.review(document, owner.id, { verified: true, screenshot: synthetic }), { code: "blocked" });
    assert.equal((await service.review(document, owner.id, "verified-fixture-document")).status, "verified");
    const rejected = { ...ref, requestId: (await service.open({ ...actor, kind: "document" })).requestId };
    await service.consent(rejected, subject.id, "grant", "v1");
    assert.equal((await service.reject(rejected, owner.id)).status, "rejected");

    now = new Date("2030-03-01T00:00:00Z");
    const reopened = createNeoVerificationService(db, { clock: () => now });
    assert.equal((await reopened.read(ref, subject.id)).status, "expired");
    assert.equal(await reopened.sweep(), 3);
    assert.equal(await reopened.sweep(), 0);
    assert.equal((await reopened.read(document, owner.id)).status, "expired");
    const data = JSON.stringify([
      await db.query("SELECT * FROM neo_verification_requests"),
      await db.query("SELECT * FROM neo_verification_attempts"),
      await db.query("SELECT * FROM neo_workspace_audit_events WHERE subject_type = 'neo_verification_request'"),
    ]);
    assert.doesNotMatch(data, /00000001630|verified-fixture-document|mock-nin-|clientClaim|08012345678/);
    assert.match(data, /neo\.verification\.expired/);
    await reopened.erase(document, owner.id);
    await assert.rejects(reopened.read(document, owner.id), { code: "not_found" });
    assert.deepEqual(await db.query(
      "SELECT id FROM neo_verification_attempts WHERE workspace_id = $1 AND request_id = $2", [workspace.id, document.requestId],
    ), []);
  } finally {
    await db.close();
  }
});
