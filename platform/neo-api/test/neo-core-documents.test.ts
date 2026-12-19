import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { webResponseForRequest } from "../src/entry/web";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { createHomesMobileSession, HOMES_MOBILE_DEFAULT_TENANT_ID, homesMobileSessionCookie, revokeHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { renderNeoDocument } from "../src/neo-core/document-templates";
import { downloadNeoDocument, generateNeoDocument, issueNeoDocumentDownloadGrant } from "../src/neo-core/documents";
import { createNeoFormDraft, saveNeoFormDraft, submitNeoFormDraft } from "../src/neo-core/form-drafts";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, revokeNeoWorkspaceMember } from "../src/neo-core/membership";
import { createNeoProgrammeSandboxPaystackProvider, receiveNeoProgrammePaymentWebhook, reserveNeoProgrammePayment } from "../src/neo-core/programme-payment-intents";
import { createProgrammeInstance, createProgrammeSubmission, recordProgrammePaymentEvent, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspaceBilling, type NeoSandboxBillingAdapter } from "../src/neo-core/workspace-billing";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";

const now = new Date(Date.now() - 60_000).toISOString();
const expiresAt = () => new Date(Date.now() + 86_400_000).toISOString();

async function workspace(db: AppDatabase, phoneNumber: string, name: string) {
  const owner = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const row = await createNeoWorkspace(db, { actorUserId: owner.id, name, environment: "test" });
  return { workspaceId: row.id, actorUserId: owner.id };
}

async function programme(db: AppDatabase, actor: Awaited<ReturnType<typeof workspace>>, key: string,
  definition: typeof NEO_FOOTBALL_COMPETITION_EXAMPLE) {
  const draft = await createNeoApplicationDraft(db, { ...actor, key, name: key, definition, now });
  const application = { ...actor, definitionId: draft.id };
  const preview = await previewNeoApplicationDefinition(db, application);
  await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256, now });
  const instance = await createProgrammeInstance(db, { ...application, key, name: definition.identity.name, now, closesAt: expiresAt() });
  const scope = { ...actor, instanceId: instance.id };
  await transitionProgrammeInstanceStatus(db, { ...scope, to: "open", now });
  return { ...scope, definitionId: draft.id };
}

async function moveToApproved(db: AppDatabase, actor: Awaited<ReturnType<typeof workspace>>, submissionId: string) {
  await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId, to: "under_review" });
  await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId, to: "approved" });
}

async function homesSession(db: AppDatabase, phoneNumber: string) {
  const participant = await getOrCreateHomesParticipant(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, phoneNumber });
  const { session, token } = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phoneNumber, platform: "web" });
  return { cookie: homesMobileSessionCookie(token).split(";")[0]!, sessionId: session.sessionId, participantId: participant.id };
}

async function inviteReviewer(db: AppDatabase, actor: Awaited<ReturnType<typeof workspace>>, phoneNumber: string, definitionId?: string) {
  const reviewer = await createUser(db, { phoneNumber, name: "Programme reviewer", roles: ["buyer"] });
  const invite = await createNeoWorkspaceInvitation(db, { ...actor, invitedPhoneNumber: phoneNumber,
    roleKey: "reviewer", expiresAt: expiresAt(), scopes: definitionId ? [{ type: "application", ref: definitionId }] : undefined });
  const { member } = await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invite.token });
  return { userId: reviewer.id, memberId: member.id, ...await homesSession(db, phoneNumber) };
}

async function migrateBeforeDocuments(db: AppDatabase) {
  const directory = await mkdtemp(join(tmpdir(), "neo-doc-migrations-"));
  try {
    const migrations = resolve("db/migrations");
    for (const name of await readdir(migrations)) {
      // The current payment writer records signed receipt times (152). That migration only adds receipt columns.
      const paymentWriter = name === "152_neo_programme_payment_receipt_times.sql";
      if (name.endsWith(".sql") && (name < "140_" || paymentWriter)) await symlink(join(migrations, name), join(directory, name));
    }
    await runMigrations(db, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("versioned document rendering accepts plain text and rejects invalid bindings", () => {
  const input = { kind: "letter" as const, brand: "<img onerror='alert(1)'>", serial: "L-01", generatedAt: now,
    lines: [["Applicant", 'A & B "</dd><script>boom</script>']] as const };
  const html = renderNeoDocument(input);
  assert.match(html, /&lt;img onerror=&#39;alert\(1\)&#39;&gt;/);
  assert.match(html, /A &amp; B &quot;&lt;\/dd&gt;&lt;script&gt;boom&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<(img|script)\b/i);
  assert.throws(() => renderNeoDocument({ ...input, brand: "  " }), { code: "invalid_input" });
  assert.throws(() => renderNeoDocument({ ...input, kind: "constructor" as "letter" }), { code: "invalid_input" });
  assert.throws(() => renderNeoDocument({ ...input, lines: [["Amount", ""]] }), { code: "invalid_input" });
});

test("generated documents on PostgreSQL", async (t) => {
  const schema = `neo_doc_${randomUUID().replaceAll("-", "")}`;
  const url = testPostgresDatabaseUrl();
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  let secondConnection: AppDatabase | undefined;
  try {
    await migrateBeforeDocuments(db);
    const peer = openDatabase(url, { schema, dropSchemaOnClose: false });
    secondConnection = peer;
    const signingSecret = "synthetic-document-session-secret";
    const env = readEnv({ APP_ENV: "test", DATABASE_URL: url, AUTH_SESSION_SECRET: signingSecret,
      MOCK_WHATSAPP_PROVIDER: "true", MOCK_PAYMENT_PROVIDER: "true", MOCK_LOGISTICS_PROVIDER: "true",
      MOCK_AI_PROVIDER: "true", MOCK_IDENTITY_PROVIDER: "true", MOCK_UPLOAD_PROVIDER: "true" });
    function requestDocument(workspaceId: string, versionId: string,
      context: { cookie?: string; authorization?: string } = {}, route = "workspace", connection = db, method = "GET") {
      return webResponseForRequest(connection, env, method, `/${route}/documents/${workspaceId}/${versionId}`, undefined, context);
    }
    await t.test("populated upgrade preserves payment evidence used by football documents and private routes", async () => {
      const ownerPhone = "+2348016100001";
      const actor = await workspace(db, ownerPhone, "Football <North>");
      const outsider = await workspace(db, "+2348016100002", "Other");
      const football = await programme(db, actor, "football", NEO_FOOTBALL_COMPETITION_EXAMPLE);
      const { instanceId } = football;
      const application = await createProgrammeSubmission(db, { ...actor, instanceId, kind: "application", now });
      const submissionId = application.id;
      const sourceFields = { instanceId, submissionId };
      const confirmation = { source: { ...sourceFields, kind: "confirmation" as const }, operationKey: "confirmation-first" };
      for (let i = 0; i < 18; i += 1) {
        await createProgrammeSubmission(db, { ...actor, instanceId, kind: "participant", parentSubmissionId: submissionId, now });
      }
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId, to: "submitted", now });

      const intent = await reserveNeoProgrammePayment(db, {
        ...actor, ...sourceFields, provider: "paystack", ruleKey: "team_fee", operationKey: "football-capture", now,
      });
      const providerSecret = "sk_test_doc_synthetic_161";
      const provider = createNeoProgrammeSandboxPaystackProvider(providerSecret);
      const signed = (payload: unknown) => {
        const rawBody = JSON.stringify(payload);
        return { rawBody, signature: createHmac("sha512", providerSecret).update(rawBody).digest("hex") };
      };
      const capture = signed({
        event: "charge.success", data: { id: 16101, reference: intent.providerReference, status: "success",
          amount: intent.amountMinorUnits, currency: intent.currency, paid_at: now,
          metadata: { orderId: intent.id, orderNumber: intent.providerReference }, },
      });
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, capture, new Date(now))).disposition, "allocated");
      const event = await db.queryOne<{ allocated_event_id: string }>(
        "SELECT allocated_event_id FROM neo_programme_payment_receipts WHERE workspace_id = $1 AND intent_id = $2",
        [actor.workspaceId, intent.id],
      );
      assert.ok(event?.allocated_event_id);
      const readUpgradeRows = () => Promise.all([
        db.queryOne("SELECT * FROM neo_workspaces WHERE id = $1", [actor.workspaceId]),
        db.queryOne("SELECT * FROM neo_programme_submissions WHERE id = $1", [submissionId]),
        db.queryOne("SELECT * FROM neo_programme_payment_intents WHERE id = $1", [intent.id]),
        db.queryOne("SELECT * FROM neo_programme_payment_events WHERE id = $1", [event.allocated_event_id]),
        db.queryOne("SELECT * FROM neo_programme_payment_receipts WHERE intent_id = $1", [intent.id]),
      ]);
      const beforeUpgrade = await readUpgradeRows();
      assert.ok(beforeUpgrade.every(Boolean));
      assert.equal((await db.queryOne<{ name: string | null }>("SELECT to_regclass('neo_generated_documents') AS name"))?.name, null);
      await runMigrations(db);
      assert.deepEqual(await readUpgradeRows(), beforeUpgrade);
      assert.ok(await db.queryOne("SELECT 1 FROM schema_migrations WHERE id = '140_neo_generated_documents.sql'"));
      await assert.rejects(generateNeoDocument(db, actor, confirmation), { code: "conflict" });
      const request = { source: { ...sourceFields, kind: "receipt", allocatedEventId: event.allocated_event_id } as const,
        operationKey: "receipt-first" };
      await assert.rejects(generateNeoDocument(db, actor, {
        ...request, source: { ...request.source, allocatedEventId: intent.id }, operationKey: "unverified",
      }), { code: "not_found" });
      const issued = await generateNeoDocument(db, actor, request);
      const read = (versionId: string) => downloadNeoDocument(db, { ...actor, versionId });
      const before = await read(issued.versionId);
      assert.match(before.body, /10000000 NGN \(minor units\)/);
      assert.match(before.body, /Football &lt;North&gt;/);
      assert.doesNotMatch(before.body, /16101|sk_test_doc/);
      assert.equal(before.headers["Cache-Control"], "private, no-store");
      await assert.rejects(downloadNeoDocument(db, { ...outsider, versionId: issued.versionId }), { code: "not_found" });
      await assert.rejects(downloadNeoDocument(db, { workspaceId: actor.workspaceId,
        actorUserId: outsider.actorUserId, versionId: issued.versionId }), { code: "forbidden" });

      const refund = signed({ event: "refund.processed", data: { transaction: { id: 16101, reference: intent.providerReference },
        refund_reference: "document-refund-161", refund_amount: 2000000, currency: intent.currency } });
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, refund, new Date(now))).disposition, "refunded");
      const regenerated = await generateNeoDocument(db, actor, { ...request, operationKey: "after-refund", regenerateFrom: 1 });
      assert.equal(regenerated.serial, issued.serial);
      assert.match((await read(regenerated.versionId)).body, /8000000 NGN \(minor units\)/);
      assert.equal((await read(issued.versionId)).body, before.body);
      assert.deepEqual(await generateNeoDocument(db, actor, request), issued);
      await assert.rejects(generateNeoDocument(db, actor, { ...request, regenerateFrom: 1 }), { code: "conflict" });
      const statement = await generateNeoDocument(db, actor, {
        source: { ...sourceFields, kind: "statement" }, operationKey: "statement-after-refund",
      });
      assert.match((await read(statement.versionId)).body, /Outstanding by instalment<\/dt><dd>2000000 NGN/);

      await moveToApproved(db, actor, submissionId);
      const approved = await generateNeoDocument(db, actor, confirmation);
      assert.match((await read(approved.versionId)).body, /Registration confirmation/);
      const grant = await issueNeoDocumentDownloadGrant(db, actor, { versionId: issued.versionId, expiresAt: expiresAt() });
      const tokenInput = { ...actor, scopeType: "generated_document_version", scopeRef: issued.versionId,
        capabilities: ["document.download_own"], expiresAt: expiresAt(), maxUses: 1 } as const;
      const unboundGrant = await issueNeoPublicAccessToken(db, tokenInput);
      await assert.rejects(issueNeoPublicAccessToken(db, { ...tokenInput, scopeType: "programme" }), { code: "not_found" });
      const otherScopeGrant = await issueNeoPublicAccessToken(db, { ...tokenInput, scopeType: "programme", scopeRef: instanceId });
      await assert.rejects(issueNeoPublicAccessToken(db, { ...tokenInput, scopeType: "document_request" }), { code: "not_found" });
      await assert.rejects(issueNeoPublicAccessToken(db, { ...tokenInput, ...outsider }), { code: "not_found" });
      await assert.rejects(issueNeoPublicAccessToken(db, { ...tokenInput, capabilities: ["document.upload"] }), { code: "invalid_payload" });
      await assert.rejects(issueNeoPublicAccessToken(db, { ...tokenInput, maxUses: 2 }), { code: "invalid_payload" });
      assert.equal(grant.record.scopeType, "generated_document_version");
      assert.equal(grant.record.scopeRef, issued.versionId);
      assert.equal(Date.parse(grant.record.expiresAt) - Date.parse(grant.record.createdAt), 15 * 60_000);
      assert.equal(grant.record.maxUses, 1);
      const response = (token: string | undefined, versionId = issued.versionId, connection = db) =>
        requestDocument(actor.workspaceId, versionId, token ? { authorization: `Bearer ${token}` } : {}, "workspace", connection);
      for (const { token, record } of [otherScopeGrant, unboundGrant]) {
        assert.equal((await response(token))?.status, 404);
        assert.deepEqual(await db.queryOne("SELECT used_count FROM neo_public_access_tokens WHERE id = $1", [record.id]), { used_count: 0 });
      }
      assert.equal((await response(grant.token, regenerated.versionId))?.status, 404);
      const redeemed = await Promise.all([response(grant.token), response(grant.token, issued.versionId, peer)]);
      assert.deepEqual(redeemed.map((result) => result?.status).sort(), [200, 404]);
      assert.equal(redeemed.find((result) => result?.status === 200)?.body, before.body);
      assert.equal((await response(grant.token))?.status, 404);
      assert.deepEqual(await db.queryOne("SELECT used_count FROM neo_public_access_tokens WHERE id = $1", [grant.record.id]), { used_count: 1 });

      const shortExpiry = new Date(Date.now() + 60_000).toISOString();
      const expired = await issueNeoDocumentDownloadGrant(db, actor, { versionId: issued.versionId, expiresAt: shortExpiry });
      assert.equal(expired.record.expiresAt, shortExpiry);
      await db.execute("UPDATE neo_public_access_tokens SET expires_at = $2 WHERE id = $1", [expired.record.id, now]);
      assert.equal((await response(expired.token))?.status, 404);
      assert.deepEqual(await db.queryOne("SELECT used_count FROM neo_public_access_tokens WHERE id = $1", [expired.record.id]), { used_count: 0 });
      for (const expiresAt of [now, "invalid"]) {
        await assert.rejects(issueNeoDocumentDownloadGrant(db, actor, { versionId: issued.versionId, expiresAt }), { code: "invalid_input" });
      }
      const revoked = await issueNeoDocumentDownloadGrant(db, actor, { versionId: approved.versionId, expiresAt: expiresAt() });
      await revokeNeoPublicAccessToken(db, { ...actor, tokenId: revoked.record.id });
      assert.equal((await response(revoked.token, approved.versionId))?.status, 404);
      assert.equal((await response(undefined))?.status, 401);

      const reviewer = await inviteReviewer(db, actor, "+2348016100007", football.definitionId);
      const reviewerContext = { cookie: reviewer.cookie };
      assert.equal((await requestDocument(actor.workspaceId, approved.versionId, reviewerContext))?.status, 200);
      for (const document of [issued, statement]) {
        await assert.rejects(downloadNeoDocument(db, { workspaceId: actor.workspaceId, actorUserId: reviewer.userId,
          versionId: document.versionId }), { code: "forbidden" });
        assert.equal((await requestDocument(actor.workspaceId, document.versionId, reviewerContext))?.status, 404);
      }
      const other = await programme(db, actor, "other-application", NEO_FOOTBALL_COMPETITION_EXAMPLE);
      const otherSubmission = await createProgrammeSubmission(db, { ...actor, instanceId: other.instanceId, kind: "application", now });
      for (let i = 0; i < 18; i += 1) {
        await createProgrammeSubmission(db, { ...actor, instanceId: other.instanceId, kind: "participant",
          parentSubmissionId: otherSubmission.id, now });
      }
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: otherSubmission.id, to: "submitted", now });
      await moveToApproved(db, actor, otherSubmission.id);
      const otherDocument = await generateNeoDocument(db, actor, { ...confirmation,
        source: { ...confirmation.source, instanceId: other.instanceId, submissionId: otherSubmission.id } });
      assert.equal((await requestDocument(actor.workspaceId, otherDocument.versionId, reviewerContext))?.status, 404);
      await assert.rejects(issueNeoDocumentDownloadGrant(db, { ...actor, actorUserId: reviewer.userId }, {
        versionId: otherDocument.versionId, expiresAt: expiresAt(),
      }), { code: "forbidden" });
      await revokeNeoWorkspaceMember(db, { ...actor, memberId: reviewer.memberId });
      assert.equal((await requestDocument(actor.workspaceId, approved.versionId, reviewerContext))?.status, 404);
      await revokeHomesMobileSession(db, reviewer);
      assert.equal((await requestDocument(actor.workspaceId, approved.versionId, reviewerContext))?.status, 401);

      const address = await createAddress(db, {
        userId: actor.actorUserId, recipientName: "Football Office", phoneNumber: ownerPhone, line1: "Football Office", city: "Abuja", state: "FCT",
      });
      await createMerchant(db, { ownerUserId: actor.actorUserId, pickupAddressId: address.id, whatsappNumber: ownerPhone,
        businessName: "Football Office", category: "services", status: "active", verificationStatus: "verified", kycLevel: "basic" });
      const session = await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, ownerPhone)).token);
      const seller = sellerSessionCookie(session, signingSecret).split(";")[0]!;
      assert.equal((await requestDocument(actor.workspaceId, issued.versionId, { cookie: seller }, "seller"))?.body, before.body);
      assert.equal((await requestDocument(actor.workspaceId, issued.versionId, { cookie: seller }, "seller", db, "POST"))?.status, 405);
      assert.equal((await requestDocument(actor.workspaceId, issued.versionId, { cookie: seller }, "workspace"))?.status, 401);
      assert.equal((await requestDocument(actor.workspaceId, issued.versionId, { cookie: seller + "x" }, "seller"))?.status, 401);
      await db.execute("UPDATE seller_sessions SET expires_at = $2 WHERE id = $1", [session.id, now]);
      assert.equal((await requestDocument(actor.workspaceId, issued.versionId, { cookie: seller }, "seller"))?.status, 401);
    });
    await t.test("a legacy registration name comes from its record key without an application type check", async () => {
      const actor = await workspace(db, "+2348016100013", "Legacy registration");
      const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
      definition.identity.type = "custom";
      delete definition.records[0]!.nameFieldKey;
      const { instanceId } = await programme(db, actor, "legacy-registration", definition);
      const scope = { workspaceId: actor.workspaceId, instanceId };
      const form = await createNeoFormDraft(db, actor.actorUserId, { ...scope, formKey: "student_registration" });
      const ref = { ...scope, submissionId: form.submissionId };
      const saved = await saveNeoFormDraft(db, actor.actorUserId, { ...ref, expectedRevision: form.revision,
        answers: { student_details: { student_name: "Ada Bello", guardian_phone: "+2348016100014", programme: "junior" } } });
      await submitNeoFormDraft(db, actor.actorUserId, { ...ref, expectedRevision: saved.revision });
      await moveToApproved(db, actor, form.submissionId);
      const issued = await generateNeoDocument(db, actor, {
        source: { instanceId, submissionId: form.submissionId, kind: "student_id" }, operationKey: "legacy-name",
      });
      assert.match((await downloadNeoDocument(db, { ...actor, versionId: issued.versionId })).body, /<dd>Ada Bello<\/dd>/);
    });
    await t.test("academy prints approved student identity and preserves serials, versions and audit under concurrent commands", async () => {
      const actor = await workspace(db, "+2348016100003", "Academy");
      const academy = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
      const record = academy.records[0]!;
      record.nameFieldKey = "learner_full_name";
      record.fields[0]!.key = record.nameFieldKey;
      record.fields.unshift({ key: "student_name", label: "Previous name", type: "text", required: true });
      academy.forms[0]!.sections[0]!.fields.push(record.nameFieldKey);
      const { instanceId } = await programme(db, actor, "academy", academy);
      const submissions: string[] = [];
      for (const [name, identifier] of [["Nora David", "NEO-ACAD-001001"], ["Osas Alex", "NEO-ACAD-001002"]]) {
        const scope = { workspaceId: actor.workspaceId, instanceId };
        const created = await createNeoFormDraft(db, actor.actorUserId, { ...scope, formKey: "student_registration" });
        const ref = { ...scope, submissionId: created.submissionId };
        const saved = await saveNeoFormDraft(db, actor.actorUserId, { ...ref, expectedRevision: created.revision,
          answers: { student_details: { student_name: "Private previous name", learner_full_name: name, guardian_phone: "+2348016100004", student_identifier: identifier, programme: "junior" } } });
        await submitNeoFormDraft(db, actor.actorUserId, { ...ref, expectedRevision: saved.revision });
        await moveToApproved(db, actor, created.submissionId);
        submissions.push(created.submissionId);
      }
      const command = (submissionId: string) => ({ source: { instanceId, submissionId, kind: "student_id" as const }, operationKey: "first-id" });
      const first = command(submissions[0]!);
      const [id, retry, secondId] = await Promise.all([
        generateNeoDocument(db, actor, first), generateNeoDocument(peer, actor, first),
        generateNeoDocument(peer, actor, command(submissions[1]!)),
      ]);
      assert.deepEqual(id, retry);
      assert.match(id.serial, /^STUDENT_ID-\d{6,}$/);
      assert.notEqual(id.serial, secondId.serial);
      const owner = await homesSession(db, "+2348016100003");
      const firstDownload = await requestDocument(actor.workspaceId, id.versionId, { cookie: owner.cookie });
      const secondDownload = await requestDocument(actor.workspaceId, secondId.versionId, { cookie: owner.cookie });
      assert.equal(firstDownload?.status, 200);
      assert.equal(secondDownload?.status, 200);
      assert.match(String(firstDownload.body), /<dt>Student name<\/dt><dd>Nora David<\/dd><dt>Student ID<\/dt><dd>NEO-ACAD-000001<\/dd>/);
      assert.match(String(secondDownload.body), /<dt>Student name<\/dt><dd>Osas Alex<\/dd><dt>Student ID<\/dt><dd>NEO-ACAD-000002<\/dd>/);
      assert.ok(String(firstDownload.body).includes(`<dt>Document number</dt><dd>${id.serial}</dd>`));
      assert.doesNotMatch(String(firstDownload.body), /2348016100004|NEO-ACAD-000002|NEO-ACAD-001001|Private previous name/);
      if (process.env.NEO_TEST_DOCUMENT_EVIDENCE_FILE) {
        await writeFile(process.env.NEO_TEST_DOCUMENT_EVIDENCE_FILE, String(firstDownload.body));
      }
      const certificate = await generateNeoDocument(db, actor, {
        source: { ...first.source, kind: "certificate" }, operationKey: "first-certificate",
      });
      const checklist = await generateNeoDocument(db, actor, {
        source: { ...first.source, kind: "checklist" }, operationKey: "first-checklist",
      });
      assert.notEqual(certificate.serial, id.serial);
      assert.match((await downloadNeoDocument(db, { ...actor, versionId: checklist.versionId })).body, /Form validation<\/dt><dd>Complete/);
      await assert.rejects(issueNeoDocumentDownloadGrant(db, actor, { versionId: checklist.versionId, expiresAt: expiresAt() }), { code: "not_found" });

      const versions = await Promise.allSettled([
        generateNeoDocument(db, actor, { ...first, operationKey: "v2-a", regenerateFrom: 1 }),
        generateNeoDocument(peer, actor, { ...first, operationKey: "v2-b", regenerateFrom: 1 }),
      ]);
      assert.equal(versions.filter((result) => result.status === "fulfilled").length, 1);
      assert.equal(versions.filter((result) => result.status === "rejected" && result.reason?.code === "conflict").length, 1);
      assert.deepEqual(await db.query("SELECT revision FROM neo_generated_document_versions WHERE document_id = $1 ORDER BY revision", [id.documentId]),
        [{ revision: 1 }, { revision: 2 }]);
      assert.deepEqual(await db.query(
        "SELECT action FROM neo_workspace_audit_events WHERE subject_id = $1 ORDER BY sequence_number", [id.documentId],
      ), [{ action: "neo.document.generated" }, { action: "neo.document.regenerated" }]);
      await assert.rejects(db.execute("DELETE FROM neo_generated_document_versions WHERE id = $1", [id.versionId]), { code: "23514" });
    });
    await t.test("academy statement reconciles three instalments and rejects unlinked evidence", async () => {
      const actor = await workspace(db, "+2348016100008", "Academy Payments");
      const { instanceId } = await programme(db, actor, "academy-payments", NEO_TRAINING_ACADEMY_EXAMPLE);
      const submit = async () => {
        const application = await createProgrammeSubmission(db, { ...actor, instanceId, kind: "application", now });
        await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: application.id, to: "submitted", now });
        return { instanceId, submissionId: application.id };
      };
      const source = await submit();
      const secret = "sk_test_synthetic_academy_161";
      const provider = createNeoProgrammeSandboxPaystackProvider(secret);
      const send = (payload: unknown) => {
        const rawBody = JSON.stringify(payload);
        const signature = createHmac("sha512", secret).update(rawBody).digest("hex");
        return receiveNeoProgrammePaymentWebhook(db, provider, { rawBody, signature }, new Date(now));
      };
      const capture = async (instalmentKey: string, id: number, amount: number) => {
        const intent = await reserveNeoProgrammePayment(db, {
          ...actor, ...source, provider: "paystack", ruleKey: "tuition", instalmentKey, operationKey: instalmentKey, now,
        });
        const receipt = await send({ event: "charge.success", data: {
          id, reference: intent.providerReference, status: "success", amount, currency: intent.currency, paid_at: now,
          metadata: { orderId: intent.id, orderNumber: intent.providerReference },
        } });
        return { intent, receipt };
      };
      const first = await capture("first", 16111, 5_000_000);
      assert.equal(first.receipt.disposition, "allocated");
      assert.equal((await capture("second", 16112, 5_000_000)).receipt.disposition, "allocated");
      const wrong = await capture("third", 16113, 6_000_000);
      assert.equal(wrong.receipt.disposition, "reconcile_amount");
      assert.deepEqual(await db.queryOne(
        "SELECT disposition, allocated_event_id FROM neo_programme_payment_receipts WHERE workspace_id = $1 AND intent_id = $2",
        [actor.workspaceId, wrong.intent.id],
      ), { disposition: "reconcile_amount", allocated_event_id: null });
      const refund = await send({ event: "refund.processed", data: {
        transaction: { id: 16111, reference: first.intent.providerReference }, refund_reference: "academy-161-refund",
        refund_amount: 2_000_000, currency: "NGN",
      } });
      assert.equal(refund.disposition, "refunded");
      const statement = await generateNeoDocument(db, actor, {
        source: { ...source, kind: "statement" }, operationKey: "three-instalments",
      });
      const { body } = await downloadNeoDocument(db, { ...actor, versionId: statement.versionId });
      assert.ok(body.includes("<dt>Scheduled</dt><dd>15000000 NGN (minor units)</dd>"));
      assert.ok(body.includes("<dt>Verified, net of refunds</dt><dd>8000000 NGN (minor units)</dd>"));
      assert.ok(body.includes("<dt>Outstanding by instalment</dt><dd>7000000 NGN (minor units)</dd>"));
      assert.doesNotMatch(body, /16113|6000000 NGN/);

      const unlinked = await submit();
      const { event } = await recordProgrammePaymentEvent(db, { ...actor, ...unlinked, providerEventKey: "unlinked-synthetic",
        status: "verified", amountMinorUnits: 5_000_000, currency: "NGN", now });
      await assert.rejects(generateNeoDocument(db, actor, { source: { ...unlinked, kind: "receipt", allocatedEventId: event.id },
        operationKey: "unlinked-receipt" }), { code: "not_found" });
      await assert.rejects(generateNeoDocument(db, actor, { source: { ...unlinked, kind: "statement" },
        operationKey: "unlinked-statement" }), { code: "conflict" });
    });
    await t.test("billing documents use immutable invoice terms and matched receipt evidence", async () => {
      const workspaceName = "Ọ̀yọ́ Café 🎉";
      const actor = await workspace(db, "+2348016100006", workspaceName);
      const reviewer = await inviteReviewer(db, actor, "+2348016100005");
      const billing = createNeoWorkspaceBilling(db, {
        sandbox: { provider: "fixture", async verifyReceipt(payload) {
          return payload as Awaited<ReturnType<NeoSandboxBillingAdapter["verifyReceipt"]>>;
        } },
      });
      await db.execute(`INSERT INTO neo_billing_plan_versions
        (id, plan_key, version, display_name, limits, amount_minor_units, currency)
        VALUES ('doc-plan','docs',1,'Registration plan','{"storage_bytes":0}',200000,'NGN'),
               ('doc-plan-v2','docs',2,'Registration plan','{"storage_bytes":10000}',250000,'NGN')`);
      const now = Date.now();
      await confirmTestBillingChange(billing, { ...actor, operationId: "activate-billing", transition: { kind: "activate", planVersionId: "doc-plan",
        period: { startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 3_600_000).toISOString() } } });
      const invoice = await billing.issueSandboxInvoice(actor);
      const source = { kind: "invoice" as const, invoiceId: invoice.id };
      await assert.rejects(generateNeoDocument(db, actor, { source, operationKey: "invoice-before" }), {
        name: "NeoBillingEntitlementError", reason: "limit_reached",
      });
      assert.equal(await db.queryOne("SELECT id FROM neo_generated_documents WHERE workspace_id = $1", [actor.workspaceId]), undefined);
      await confirmTestBillingChange(billing, { ...actor, operationId: "expand-storage",
        transition: { kind: "change_plan", planVersionId: "doc-plan-v2" } });
      const prior = await generateNeoDocument(db, actor, { source, operationKey: "invoice-before" });
      assert.deepEqual(await generateNeoDocument(db, actor, { source, operationKey: "invoice-before" }), prior);
      const receipt = { invoiceId: invoice.id, currency: "NGN", environment: "sandbox" };
      const mismatch = await billing.reconcileSandboxReceipt({ ...actor, invoiceId: invoice.id,
        payload: { ...receipt, eventId: "wrong-amount", amountMinorUnits: 1 } });
      assert.equal(mismatch.disposition, "mismatch");
      const afterMismatch = await generateNeoDocument(db, actor, { source, operationKey: "invoice-mismatch", regenerateFrom: 1 });
      const read = (versionId: string) => downloadNeoDocument(db, { ...actor, versionId });
      const unpaid = /<dt>Payment status at generation<\/dt><dd>Unpaid<\/dd>/;
      assert.match((await read(afterMismatch.versionId)).body, unpaid);
      assert.match((await read(afterMismatch.versionId)).body, /<dt>Invoice amount<\/dt><dd>200000 NGN/);
      const matched = await billing.reconcileSandboxReceipt({ ...actor, invoiceId: invoice.id,
        payload: { ...receipt, eventId: "right-amount", amountMinorUnits: 200000 } });
      assert.equal(matched.disposition, "matched");
      const paid = await generateNeoDocument(db, actor, { source, operationKey: "invoice-paid", regenerateFrom: 2 });
      assert.match((await read(prior.versionId)).body, unpaid);
      assert.match((await read(afterMismatch.versionId)).body, unpaid);
      assert.match((await read(paid.versionId)).body, /<dd>Paid<\/dd>/);
      assert.match((await read(paid.versionId)).body, /200000 NGN/);
      const versions = await Promise.all([prior, afterMismatch, paid].map(({ versionId }) => read(versionId)));
      assert.ok(versions.every(({ body }) => body.includes(workspaceName)));
      const bytes = versions.reduce((total, { body: html }) => total + Buffer.byteLength(html, "utf8"), 0);
      assert.deepEqual((await billing.readStatement(actor.workspaceId, actor.actorUserId))?.usage.find(({ metric }) => metric === "storage_bytes"),
        { metric: "storage_bytes", units: String(bytes), evidenceCount: 3 });
      const owner = await homesSession(db, "+2348016100006");
      assert.equal((await requestDocument(actor.workspaceId, paid.versionId, { cookie: owner.cookie }))?.status, 200);
      await assert.rejects(downloadNeoDocument(db, { workspaceId: actor.workspaceId, actorUserId: reviewer.userId,
        versionId: paid.versionId }), { code: "forbidden" });
      assert.equal((await requestDocument(actor.workspaceId, paid.versionId, { cookie: reviewer.cookie }))?.status, 404);
      await assert.rejects(issueNeoDocumentDownloadGrant(db, actor, { versionId: paid.versionId, expiresAt: expiresAt() }), { code: "not_found" });
    });
  } finally {
    await secondConnection?.close();
    await db.close();
  }
});
