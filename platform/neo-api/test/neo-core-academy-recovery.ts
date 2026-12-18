import assert from "node:assert/strict";
import { readNeoDocumentForReviewer } from "../src/neo-core/document-collection";
import { downloadNeoDocument, generateNeoDocument } from "../src/neo-core/documents";
import { exportNeoProgrammePaymentSummary } from "../src/neo-core/programme-payment-intents";
import { closeNeoProgrammeFromScheduledAction, getProgrammeSubmission } from "../src/neo-core/programme-runtime";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { openDatabase, testPostgresDatabaseUrl } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { createUploadStorageFromEnv } from "../src/shared/uploads";
import { syntheticPdf } from "./neo-core-public-document-fixture";

async function recover() {
  const { schema, programme, submissionId, card, identifier, reminderId, outsiderId, now, storageDirectory, requestId, letterId } =
    JSON.parse(process.argv[2]!);
  const { workspaceId, actorUserId } = programme;
  const databaseUrl = testPostgresDatabaseUrl();
  const db = openDatabase(databaseUrl, { schema, dropSchemaOnClose: false });
  try {
    const command = { source: { instanceId: programme.instanceId, submissionId, kind: "student_id" as const }, operationKey: "student-card" };
    assert.deepEqual(await generateNeoDocument(db, programme, command), card);
    const submission = await getProgrammeSubmission(db, { workspaceId, actorUserId, submissionId });
    assert.equal(submission.answers.student_identifier, identifier);
    assert.equal(submission.answers.learning_schedule, "weekend");
    assert.equal(submission.answers.qualification, "Secondary school");
    const storage = createUploadStorageFromEnv(readEnv({
      APP_ENV: "test", DATABASE_URL: databaseUrl, PRIVATE_UPLOAD_DIR: storageDirectory, MOCK_UPLOAD_PROVIDER: "true",
    }));
    const letter = { workspaceId, instanceId: programme.instanceId, submissionId, requestId, documentId: letterId };
    assert.deepEqual((await readNeoDocumentForReviewer(db, storage, actorUserId, letter)).data, syntheticPdf);
    await assert.rejects(readNeoDocumentForReviewer(db, storage, outsiderId, letter), { code: "not_found" });
    const download = { ...programme, versionId: card.versionId };
    const { body } = await downloadNeoDocument(db, download);
    assert.match(body, /Reni Ade/);
    assert.ok(body.includes(`<dt>Student ID</dt><dd>${identifier}</dd>`));
    assert.doesNotMatch(body, /2348015400001/);
    const summary = await exportNeoProgrammePaymentSummary(db, programme);
    assert.equal(summary.maximumMinorUnits, 3_000_000_000);
    assert.deepEqual(summary.rows, [{
      submissionId, submissionStatus: "approved", verifiedMinorUnits: 15_000_000,
      refundedMinorUnits: 0, outstandingMinorUnits: 0, pendingReconciliation: 0,
    }]);
    await assert.rejects(exportNeoProgrammePaymentSummary(db, { ...programme, actorUserId: outsiderId }), { code: "forbidden" });
    await assert.rejects(downloadNeoDocument(db, { ...download, actorUserId: outsiderId }), { code: "forbidden" });
    const worker = await runDurableWorkerOnce(db, {
      inbox: () => undefined, outbox: () => undefined,
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction,
        handoff: async () => assert.fail("Paid instalment reminder was delivered"),
      }),
    }, { now });
    assert.equal(worker.outbox?.actionId, reminderId);
    assert.equal(worker.outbox?.status, "completed");
    assert.equal((await verifyNeoWorkspaceAuditChain(db, { workspaceId, actorUserId })).valid, true);
  } finally {
    await db.close();
  }
}

void recover();
