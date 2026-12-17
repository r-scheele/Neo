import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createNeoApplicationVerificationService } from "../src/neo-core/application-verification";
import { createNeoVerificationService } from "../src/neo-core/identity-verification";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import { createProgrammeInstance, createProgrammeSubmission, createPublicProgrammeApplication, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("application verification binds the signed-in creator, consent and trusted evidence to the exact submission", async (t) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+12025550163", name: "Fixture Owner" });
    const applicant = await createUser(db, { phoneNumber: "+12025550164", name: "Fixture Applicant" });
    const reviewer = await createUser(db, { phoneNumber: "+12025550165", name: "Fixture Reviewer" });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Verification Fixtures", environment: "test" });
    const otherWorkspace = await createNeoWorkspace(db, { actorUserId: reviewer.id, name: "Other Fixtures", environment: "test" });
    const ownerScope = { workspaceId: workspace.id, actorUserId: owner.id };

    async function createProgramme(key: string) {
      const draft = await createNeoApplicationDraft(db, { ...ownerScope, key, name: key, definition: NEO_FOOTBALL_COMPETITION_EXAMPLE });
      const preview = await previewNeoApplicationDefinition(db, { ...ownerScope, definitionId: draft.id });
      const { version } = await publishNeoApplicationDefinition(db, {
        ...ownerScope, definitionId: draft.id, expectedDigest: preview.digestSha256,
      });
      const instance = await createProgrammeInstance(db, {
        ...ownerScope, definitionId: draft.id, versionId: version.id, key, name: key,
        closesAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      });
      await transitionProgrammeInstanceStatus(db, { ...ownerScope, instanceId: instance.id, to: "open" });
      return instance;
    }

    const programme = await createProgramme("identity-fixtures");
    const otherProgramme = await createProgramme("other-identity-fixtures");
    const inviteExpiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const applicantInvitation = await createNeoWorkspaceInvitation(db, {
      ...ownerScope, invitedPhoneNumber: applicant.phoneNumber, roleKey: "administrator", expiresAt: inviteExpiry,
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: applicant.id, token: applicantInvitation.token });
    await createNeoWorkspaceRole(db, {
      ...ownerScope, key: "fixture-reviewer", name: "Fixture Reviewer", permissions: ["verification.read", "verification.review"],
    });
    const reviewerInvitation = await createNeoWorkspaceInvitation(db, {
      ...ownerScope, invitedPhoneNumber: reviewer.phoneNumber, roleKey: "fixture-reviewer", expiresAt: inviteExpiry,
      scopes: [{ type: "application", ref: otherProgramme.definitionId }],
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: reviewerInvitation.token });

    const scope = { workspaceId: workspace.id, instanceId: programme.id };
    const application = await createProgrammeSubmission(db, {
      ...scope, actorUserId: applicant.id, kind: "application", answers: { subjectUserId: reviewer.id },
    });
    const sibling = await createProgrammeSubmission(db, { ...scope, actorUserId: applicant.id, kind: "application" });
    const { token } = await issueNeoPublicAccessToken(db, {
      ...ownerScope, scopeType: "programme", scopeRef: programme.id, capabilities: ["form.submit"], expiresAt: inviteExpiry,
    });
    const publicApplication = await createPublicProgrammeApplication(db, {
      ...scope, programmeToken: token, recordKey: NEO_FOOTBALL_COMPETITION_EXAMPLE.capacity.recordKey,
    });
    const target = { ...scope, submissionId: application.id };
    const siblingTarget = { ...scope, submissionId: sibling.id };

    const proof = randomUUID();
    const otherProof = randomUUID();
    const providerProof = randomUUID();
    const source = new Map<string, { workspaceId: string; requestId: string; result: "verified" }>();
    let now = new Date("2030-01-01T00:00:00Z");
    let checks = 0;
    let reviews = 0;
    const clock = () => now;
    const service = createNeoApplicationVerificationService(db, {
      clock,
      async checkEvidence(context, reference) {
        checks += 1;
        assert.deepEqual(context.application, { instanceId: programme.id, submissionId: application.id });
        assert.equal(context.subjectUserId, applicant.id);
        assert.equal(context.definitionId, programme.definitionId);
        return source.get(reference);
      },
      async reviewEvidence(_tx, _context, reference) {
        reviews += 1;
        return source.get(reference);
      },
    });
    const requestDetails = {
      kind: "document" as const, purpose: "application-verification", policyVersion: "v1",
      subjectUserId: reviewer.id, idempotencyKey: randomUUID(),
    };
    const unavailable = { name: "NeoVerificationError", code: "not_found", message: "The verification request is unavailable." };
    for (const submissionId of [target.submissionId, randomUUID()]) {
      await assert.rejects(service.open({ ...scope, submissionId }, applicant.id, requestDetails), unavailable);
    }
    await assert.rejects(service.open(target, owner.id, { ...requestDetails, idempotencyKey: "" }), { code: "invalid_input" });
    await assert.rejects(service.open({ ...scope, submissionId: publicApplication.id }, owner.id, requestDetails), { code: "blocked" });
    const [request, concurrentReplay] = await Promise.all([
      service.open(target, owner.id, requestDetails),
      createNeoApplicationVerificationService(db, { clock }).open(target, owner.id, requestDetails),
    ]);
    assert.deepEqual(concurrentReplay, request);
    assert.deepEqual(await db.query(
      "SELECT id FROM neo_verification_requests WHERE application_submission_id = $1", [target.submissionId],
    ), [{ id: request.requestId }]);
    assert.deepEqual(await db.query(
      "SELECT subject_id FROM neo_workspace_audit_events WHERE action = 'neo.verification.opened'",
    ), [{ subject_id: request.requestId }]);
    await assert.rejects(service.open(target, owner.id, { ...requestDetails, policyVersion: "v2" }), { code: "blocked" });
    await assert.rejects(service.open(target, applicant.id, requestDetails), unavailable);
    const siblingRequest = await service.open(siblingTarget, owner.id, requestDetails);
    assert.notEqual(siblingRequest.requestId, request.requestId);
    assert.equal(request.status, "awaiting_consent");
    const ref = { ...target, requestId: request.requestId };
    const siblingRef = { ...siblingTarget, requestId: siblingRequest.requestId };
    source.set(proof, { workspaceId: workspace.id, requestId: request.requestId, result: "verified" });
    source.set(otherProof, { workspaceId: workspace.id, requestId: siblingRequest.requestId, result: "verified" });
    await assert.rejects(service.read({ ...ref, workspaceId: otherWorkspace.id }, reviewer.id), { code: "not_found" });
    await assert.rejects(service.read({ ...ref, instanceId: otherProgramme.id }, owner.id), { code: "not_found" });
    await assert.rejects(service.consent({ ...siblingRef, requestId: ref.requestId }, applicant.id, "grant", "v1"), { code: "not_found" });
    await assert.rejects(createNeoVerificationService(db).read(ref, owner.id), { code: "not_found" });
    for (const requestId of [ref.requestId, randomUUID()]) {
      const denied = { ...ref, requestId };
      await assert.rejects(service.read(denied, reviewer.id), unavailable);
      await assert.rejects(service.consent(denied, owner.id, "grant", "v1"), unavailable);
      await assert.rejects(service.consent(denied, reviewer.id, "grant", "v1"), unavailable);
      await assert.rejects(service.verify(denied, reviewer.id, proof), unavailable);
      await assert.rejects(service.review(denied, reviewer.id, proof), unavailable);
      await assert.rejects(service.reject(denied, reviewer.id), unavailable);
      await assert.rejects(service.erase(denied, reviewer.id), unavailable);
    }
    await assert.rejects(service.consent(ref, applicant.id, "grant", "v2"), { code: "blocked" });
    await assert.rejects(service.verify(ref, applicant.id, proof), { code: "blocked" });
    assert.equal(checks, 0);

    assert.equal((await service.consent(ref, applicant.id, "grant", "v1")).status, "ready");
    const rawClaim = { verified: true, screenshot: "synthetic-private-evidence-marker" };
    await assert.rejects(service.verify(ref, applicant.id, rawClaim), { code: "invalid_input" });
    await assert.rejects(createNeoApplicationVerificationService(db, { clock }).verify(ref, applicant.id, proof), { code: "blocked" });
    assert.equal(checks, 0);
    assert.equal((await service.verify(ref, applicant.id, otherProof)).status, "review");
    assert.equal(checks, 1);
    await assert.rejects(service.review(ref, owner.id, rawClaim), { code: "invalid_input" });
    assert.equal(reviews, 0);
    await assert.rejects(service.review(ref, owner.id, otherProof), { code: "blocked" });
    assert.equal((await service.review(ref, owner.id, proof)).status, "verified");
    assert.equal((await service.read(ref, applicant.id)).status, "verified");
    assert.equal((await service.read(siblingRef, applicant.id)).status, "awaiting_consent");

    assert.deepEqual(await service.open(target, owner.id, requestDetails), request);
    const recheck = { ...requestDetails, idempotencyKey: randomUUID() };
    const providerRef = { ...target, requestId: (await service.open(target, owner.id, recheck)).requestId };
    assert.notEqual(providerRef.requestId, ref.requestId);
    assert.equal((await service.read(providerRef, applicant.id)).status, "awaiting_consent");
    await assert.rejects(service.verify(providerRef, applicant.id, providerProof), { code: "blocked" });
    source.set(providerProof, { workspaceId: workspace.id, requestId: providerRef.requestId, result: "verified" });
    await service.consent(providerRef, applicant.id, "grant", "v1");
    assert.equal((await service.verify(providerRef, applicant.id, providerProof)).status, "verified");

    const withdrawn = {
      ...target, requestId: (await service.open(target, owner.id, { ...requestDetails, idempotencyKey: randomUUID() })).requestId,
    };
    await service.consent(withdrawn, applicant.id, "grant", "v1");
    assert.equal((await service.consent(withdrawn, applicant.id, "withdraw", "v1")).status, "withdrawn");
    await assert.rejects(service.verify(withdrawn, applicant.id, proof), { code: "blocked" });

    now = new Date("2030-01-31T00:00:00Z");
    assert.equal((await service.read(ref, applicant.id)).status, "expired");
    await assert.rejects(service.consent(siblingRef, applicant.id, "grant", "v1"), { code: "blocked" });
    await assert.rejects(service.review(ref, owner.id, proof), { code: "blocked" });
    assert.deepEqual(await service.open(target, owner.id, requestDetails), request);
    assert.equal(await createNeoVerificationService(db, { clock }).sweep(), 3);
    assert.equal(checks, 2);
    assert.equal(reviews, 2);

    const stored = JSON.stringify([
      await db.query("SELECT * FROM neo_verification_requests"),
      await db.query("SELECT * FROM neo_verification_attempts"),
      await db.query("SELECT * FROM neo_workspace_audit_events WHERE subject_type = 'neo_verification_request'"),
    ]);
    for (const sensitive of [proof, otherProof, providerProof, rawClaim.screenshot, applicant.phoneNumber]) {
      assert.ok(!stored.includes(sensitive), "Verification storage contains captured evidence or contact details");
    }
    assert.match(stored, /neo\.verification\.expired/);
    await service.erase(ref, owner.id);
    await assert.rejects(service.read(ref, applicant.id), { code: "not_found" });
    assert.deepEqual(await db.query("SELECT id FROM neo_verification_attempts WHERE request_id = $1", [ref.requestId]), []);

    for (const action of ["withdraw", "erase"] as const) {
      await t.test(`application verification discards a late result after ${action}`, async () => {
        let start!: (reference: string) => void;
        let release!: () => void;
        const started = new Promise<string>((resolve) => { start = resolve; });
        const released = new Promise<void>((resolve) => { release = resolve; });
        const evidenceRef = randomUUID();
        const racingService = createNeoApplicationVerificationService(db, {
          clock,
          async checkEvidence(context, reference) {
            start(reference);
            await released;
            return { workspaceId: context.workspaceId, requestId: context.requestId, result: "verified" };
          },
        });
        const racingRequest = await racingService.open(target, owner.id, { ...requestDetails, idempotencyKey: randomUUID() });
        const racingRef = { ...target, requestId: racingRequest.requestId };
        await racingService.consent(racingRef, applicant.id, "grant", "v1");

        const check = racingService.verify(racingRef, applicant.id, evidenceRef);
        const attempts = () => db.query(
          "SELECT result FROM neo_verification_attempts WHERE workspace_id = $1 AND request_id = $2",
          [scope.workspaceId, racingRef.requestId],
        );
        try {
          const readReference = await Promise.race([
            started, check.then(() => assert.fail("Verification finished before the reader paused")),
          ]);
          assert.equal(readReference, evidenceRef);
          assert.equal((await racingService.read(racingRef, applicant.id)).status, "checking");
          assert.deepEqual(await attempts(), [{ result: "checking" }]);

          if (action === "withdraw") {
            assert.equal((await racingService.consent(racingRef, applicant.id, "withdraw", "v1")).status, "withdrawn");
            release();
            assert.equal((await check).status, "withdrawn");
            assert.equal((await racingService.read(racingRef, applicant.id)).status, "withdrawn");
            assert.deepEqual(await attempts(), [{ result: "discarded" }]);
          } else {
            await racingService.erase(racingRef, owner.id);
            release();
            await assert.rejects(check, unavailable);
            await assert.rejects(racingService.read(racingRef, applicant.id), unavailable);
            assert.deepEqual(await attempts(), []);
          }
          const audit = await db.query<{ action: string }>(
            "SELECT action FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_id = $2",
            [scope.workspaceId, racingRef.requestId],
          );
          assert.deepEqual(audit.map(({ action }) => action).sort(), [
            "check_started", "consented", "opened", action === "withdraw" ? "withdrawn" : "erased",
          ].map((event) => `neo.verification.${event}`).sort());
        } finally {
          release();
          await Promise.allSettled([check]);
        }
      });
    }
  } finally {
    await db.close();
  }
});
