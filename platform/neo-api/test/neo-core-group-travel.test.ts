import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import {
  createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import {
  getNeoDocumentChecklist, handoffNeoDocumentReminder, listDueNeoDocumentReminders, openNeoDocumentRequest,
  reviewNeoDocument, sealNeoDocumentPolicy, uploadPublicNeoDocument,
} from "../src/neo-core/document-collection";
import { createNeoFormDraft, readNeoPublicRegistrationForm, saveNeoFormDraft, submitNeoFormDraft } from "../src/neo-core/form-drafts";
import { loadNeoGeneratedPage } from "../src/neo-core/generated-pages";
import { archiveGenericRecord, createGenericRecord, getGenericRecord, listRelatedRecords, restoreGenericRecord, updateGenericRecord } from "../src/neo-core/generic-records";
import { NEO_GROUP_TRAVEL_DOCUMENT_RULES, NEO_GROUP_TRAVEL_EXAMPLE, NEO_GROUP_TRAVEL_REVIEWER_ROLE } from "../src/neo-core/group-travel";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import {
  createNeoProgrammeSandboxPaystackProvider, getNeoProgrammePaymentPlan, receiveNeoProgrammePaymentWebhook,
  startNeoProgrammeSandboxCheckout,
} from "../src/neo-core/programme-payment-intents";
import {
  closeNeoProgrammeFromScheduledAction, createProgrammeInstance, createProgrammeSubmission, getProgrammeSubmission, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus,
} from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { createNeoWorkflowEngine } from "../src/neo-core/workflow-engine";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { UploadStorage } from "../src/shared/uploads";

test("group travel reuses tenant-scoped booking records, documents, instalments, reminders and approval", async (t) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348015600001", name: "Trip organiser", roles: ["merchant_owner"] });
    const reviewer = await createUser(db, { phoneNumber: "+2348015600002", name: "Travel reviewer", roles: ["buyer"] });
    const outsider = await createUser(db, { phoneNumber: "+2348015600003", name: "Other organiser", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Coast Group Travel", environment: "test" });
    const other = await createNeoWorkspace(db, { actorUserId: outsider.id, name: "Other Travel Group", environment: "test" });
    const manager = { workspaceId: workspace.id, actorUserId: owner.id };
    const role = NEO_GROUP_TRAVEL_REVIEWER_ROLE;
    await createNeoWorkspaceRole(db, { ...manager, key: role.key, name: role.name, permissions: role.permissions });
    const definition = NEO_GROUP_TRAVEL_EXAMPLE;
    const draft = await createNeoApplicationDraft(db, { ...manager, key: definition.identity.slug!, name: definition.identity.name, definition });
    const application = { ...manager, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const { version } = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    await sealNeoDocumentPolicy(db, { ...manager, versionId: version.id, rules: NEO_GROUP_TRAVEL_DOCUMENT_RULES });
    const { token: invite } = await createNeoWorkspaceInvitation(db, {
      ...manager, invitedPhoneNumber: reviewer.phoneNumber, roleKey: role.key,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invite });

    const instance = await createProgrammeInstance(db, { ...application, key: "coast_trip", name: "Cape Coast group trip" });
    const scope = { workspaceId: workspace.id, instanceId: instance.id };
    const programme = { ...scope, actorUserId: owner.id };
    const reviewerProgramme = { ...scope, actorUserId: reviewer.id };
    const otherProgramme = { workspaceId: other.id, instanceId: instance.id, actorUserId: outsider.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });

    const trip = await createGenericRecord(db, { ...programme, recordType: "trip", data: { trip_name: instance.name } });
    const traveller = await createGenericRecord(db, { ...programme, recordType: "traveller", data: { traveller_name: "Maya Bello" } });
    const bookingReference = "COAST-01";
    const booking = await createGenericRecord(db, {
      ...programme, recordType: "booking", data: { booking_reference: bookingReference }, duplicateFields: ["booking_reference"],
      links: { trip: [trip.id], traveller: [traveller.id] },
    });
    const stop = await createGenericRecord(db, {
      ...programme, recordType: "itinerary_stop", data: { stop_name: "Cape Coast arrival", visit_date: "2030-03-25" }, links: { trip: [trip.id] },
    });
    const accommodation = await createGenericRecord(db, {
      ...programme, recordType: "accommodation", data: { room_preference: "Twin room", room_assignment: "Room 204" },
      links: { booking: [booking.id] },
    });
    for (const [recordId, fieldKey, direction, target] of [
      [booking.id, "trip", "outgoing", trip.id], [booking.id, "traveller", "outgoing", traveller.id],
      [trip.id, "trip", "incoming", stop.id], [booking.id, "booking", "incoming", accommodation.id],
    ] as const) {
      const related = await listRelatedRecords(db, { ...programme, recordId, fieldKey, direction });
      assert.ok(related.some(({ id }) => id === target));
    }
    await assert.rejects(listRelatedRecords(db, { ...otherProgramme, recordId: booking.id, fieldKey: "traveller" }), { code: "not_found" });

    const secondInstance = await createProgrammeInstance(db, { ...application, key: "second_trip", name: "Second group trip" });
    const foreignManager = { workspaceId: other.id, actorUserId: outsider.id };
    await createNeoWorkspaceRole(db, { ...foreignManager, key: role.key, name: role.name, permissions: role.permissions });
    const foreignDraft = await createNeoApplicationDraft(db, {
      ...foreignManager, key: definition.identity.slug!, name: definition.identity.name, definition,
    });
    const foreignApplication = { ...foreignManager, definitionId: foreignDraft.id };
    const foreignPreview = await previewNeoApplicationDefinition(db, foreignApplication);
    await publishNeoApplicationDefinition(db, { ...foreignApplication, expectedDigest: foreignPreview.digestSha256 });
    const foreignInstance = await createProgrammeInstance(db, { ...foreignApplication, key: "foreign_trip", name: "Other group trip" });
    async function createOtherBooking(bookingProgramme: typeof programme) {
      const otherTrip = await createGenericRecord(db, { ...bookingProgramme, recordType: "trip", data: { trip_name: "Other trip" } });
      const otherTraveller = await createGenericRecord(db, { ...bookingProgramme, recordType: "traveller", data: { traveller_name: "Other traveller" } });
      return await createGenericRecord(db, {
        ...bookingProgramme, recordType: "booking", data: { booking_reference: bookingReference },
        links: { trip: [otherTrip.id], traveller: [otherTraveller.id] },
      });
    }
    const otherTripBooking = await createOtherBooking({ ...manager, instanceId: secondInstance.id });
    const foreignBooking = await createOtherBooking({ ...foreignManager, instanceId: foreignInstance.id });
    const startBooking = (linkedRecordId?: string) => createNeoFormDraft(db, owner.id, {
      ...scope, formKey: "travel_booking", linkedRecordId,
    });
    await assert.rejects(startBooking(), { code: "invalid_input" });
    for (const invalidId of [randomUUID(), traveller.id, otherTripBooking.id, foreignBooking.id]) {
      await assert.rejects(startBooking(invalidId), { code: "not_found" });
    }
    const publicLink = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "programme", scopeRef: instance.id, capabilities: ["form.submit"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await assert.rejects(readNeoPublicRegistrationForm(db, {
      ...scope, formKey: "travel_booking", pageKey: "booking", token: publicLink.token,
    }), { code: "not_found" });
    const bookingSubject = { ...manager, recordId: booking.id };
    await archiveGenericRecord(db, bookingSubject);
    await assert.rejects(startBooking(booking.id), { code: "not_found" });
    await restoreGenericRecord(db, bookingSubject);
    await assert.rejects(createProgrammeSubmission(db, { ...programme, kind: "application", answers: { booking_reference: bookingReference } }),
      { code: "invalid_input" });

    const form = await startBooking(booking.id);
    assert.equal(form.submissionId, booking.id);
    await assert.rejects(startBooking(booking.id), { code: "conflict" });
    const subject = { ...scope, submissionId: form.submissionId };
    const opened = await openNeoDocumentRequest(db, owner.id, subject);
    const request = { ...subject, requestId: opened.requestId };
    assert.deepEqual(opened.checklist.map(({ fieldKey, status }) => [fieldKey, status]), [["travel_document", "missing"]]);
    await assert.rejects(getNeoDocumentChecklist(db, outsider.id, request), { code: "not_found" });
    const reminders = await listDueNeoDocumentReminders(db, { workspaceId: workspace.id, now: new Date().toISOString() });
    assert.equal(reminders.length, 1);
    const documentReminderSubjects: string[] = [];
    const handoffDocument = () => handoffNeoDocumentReminder(db, reminders[0]!, async (_tx, reminder) => {
      assert.equal(reminder.purpose, "missing");
      documentReminderSubjects.push(reminder.submissionId);
    });
    assert.equal(await handoffDocument(), true);
    assert.equal(await handoffDocument(), false);
    assert.deepEqual(documentReminderSubjects, [subject.submissionId]);

    const uploadToken = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "document_request", scopeRef: opened.requestId, capabilities: ["document.upload"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(), maxUses: 1,
    });
    const files = new Map<string, Buffer>();
    const storage: UploadStorage = {
      async put(key, file) { files.set(key, file.data); },
      async get(key) {
        const data = files.get(key);
        if (!data) throw Object.assign(new Error("Missing in-memory file."), { code: "ENOENT" });
        return data;
      },
      async remove(key) { files.delete(key); },
    };
    const document = await uploadPublicNeoDocument(db, {
      ...request, token: uploadToken.token, fieldKey: "travel_document", operationKey: "coast-travel-document",
      file: { fileName: "travel-document.pdf", contentType: "application/pdf", data: Buffer.from("%PDF-1.7\nSynthetic travel document") },
    }, { storage, inspect: async () => "accepted" });
    assert.equal(document.status, "awaiting_review");
    assert.equal(files.size, 1);
    await reviewNeoDocument(db, reviewer.id, {
      ...request, documentId: document.documentId, expectedStatus: "awaiting_review", expectedReviewSequence: 0, decision: "accepted",
    });
    assert.equal((await getNeoDocumentChecklist(db, reviewer.id, request)).checklist[0]?.status, "accepted");
    const attached = await saveNeoFormDraft(db, owner.id, {
      ...subject, expectedRevision: form.revision, answers: { booking_details: { travel_document: document.documentId } },
    });
    const submit = () => submitNeoFormDraft(db, owner.id, { ...subject, expectedRevision: attached.revision });
    await archiveGenericRecord(db, bookingSubject);
    await assert.rejects(submit(), { code: "not_found" });
    assert.equal((await getProgrammeSubmission(db, { ...manager, submissionId: subject.submissionId })).status, "draft");
    await restoreGenericRecord(db, bookingSubject);
    await assert.rejects(transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: subject.submissionId, to: "submitted" }),
      { code: "invalid_transition" });
    const submitted = await submit();
    assert.equal(submitted.status, "submitted");
    await updateGenericRecord(db, { ...bookingSubject, data: { booking_reference: "COAST-01A" } });
    await assert.rejects(startBooking(booking.id), { code: "conflict" });
    await assert.rejects(transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: subject.submissionId, to: "approved" }),
      { code: "invalid_transition" });

    const payer = { ...subject, actorUserId: owner.id };
    const readPlan = () => getNeoProgrammePaymentPlan(db, payer);
    await assert.rejects(getNeoProgrammePaymentPlan(db, { ...otherProgramme, submissionId: subject.submissionId }), { code: "not_found" });
    const firstPlan = await readPlan();
    assert.equal(firstPlan.currency, "NGN");
    assert.deepEqual(firstPlan.slots.map(({ instalmentKey, outstandingMinorUnits }) => [instalmentKey, outstandingMinorUnits]),
      [["deposit", 4_000_000], ["balance", 8_000_000]]);
    const secret = "sk_test_group_travel_fixture";
    const provider = createNeoProgrammeSandboxPaystackProvider(secret);
    const initialize = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "https://api.paystack.co/transaction/initialize");
      const { reference } = JSON.parse(await new Response(init.body).text());
      return Response.json({ status: true, data: { reference, authorization_url: "https://checkout.paystack.com/synthetic-travel" } });
    });
    async function pay(instalmentKey: string, transactionId: number, now: string) {
      const intent = await startNeoProgrammeSandboxCheckout(db, {
        ...payer, ruleKey: "trip_fee", instalmentKey, operationKey: `coast-${instalmentKey}`, now,
      }, { environment: "test", provider });
      const rawBody = JSON.stringify({
        event: "charge.success", data: { id: transactionId, reference: intent.providerReference, status: "success",
          amount: intent.amountMinorUnits, currency: intent.currency, paid_at: now,
          metadata: { orderId: intent.id, orderNumber: intent.providerReference } },
      });
      const webhook = { rawBody, signature: createHmac("sha512", secret).update(rawBody).digest("hex") };
      await assert.rejects(receiveNeoProgrammePaymentWebhook(db, provider, { ...webhook, signature: "wrong" }, new Date(now)),
        /Invalid Paystack webhook signature/);
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, webhook, new Date(now))).disposition, "allocated");
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, webhook, new Date(now))).duplicate, true);
    }
    const [deposit, balance] = firstPlan.slots;
    await pay("deposit", 1561, deposit!.dueAt!);
    const afterDeposit = (await readPlan()).slots;
    assert.deepEqual(afterDeposit.map(({ outstandingMinorUnits, reminders }) => [outstandingMinorUnits, reminders.length]),
      [[0, 0], [8_000_000, 1]]);
    const paymentReminderSubjects: Array<string | null> = [];
    const handlers = {
      inbox: () => undefined,
      outbox: () => undefined,
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction,
        handoff: async (_tx, action) => {
          assert.equal(action.ruleKey, "trip_instalment_reminder");
          paymentReminderSubjects.push(action.submissionId);
        },
      }),
    };
    const runReminder = (now: string) => runDurableWorkerOnce(db, handlers, { now });
    await runReminder(deposit!.dueAt!);
    assert.deepEqual(paymentReminderSubjects, []);
    assert.equal((await runReminder(balance!.dueAt!)).outbox?.status, "completed");
    assert.equal((await runReminder(balance!.dueAt!)).outbox, undefined);
    assert.deepEqual(paymentReminderSubjects, [subject.submissionId]);
    await pay("balance", 1562, balance!.dueAt!);
    assert.equal(initialize.mock.callCount(), 2);
    assert.deepEqual((await readPlan()).slots.map(({ outstandingMinorUnits }) => outstandingMinorUnits), [0, 0]);

    const workflow = createNeoWorkflowEngine(db);
    const actor = { userId: reviewer.id, sessionId: "travel-review-session" };
    const queue = await workflow.listReviewQueue(actor, scope);
    assert.equal(queue.length, 1);
    const decision = { workspaceId: scope.workspaceId, taskId: queue[0]!.taskId };
    await assert.rejects(workflow.getApprovalCard({ userId: outsider.id, sessionId: "other-review-session" }, decision), { code: "forbidden" });
    const approval = await workflow.previewDecision(actor, { ...decision, decision: "approve" });
    await workflow.confirmDecision(actor, { ...decision, confirmationId: approval.id, token: approval.token });
    const accepted = await getProgrammeSubmission(db, { ...manager, submissionId: subject.submissionId });
    assert.equal(accepted.status, "approved");
    assert.equal(accepted.paymentStatus, "verified");
    const linkedBooking = await getGenericRecord(db, { ...manager, recordId: accepted.id });
    assert.equal(linkedBooking.instanceId, instance.id);
    assert.equal(linkedBooking.recordType, "booking");
    assert.equal(linkedBooking.data.booking_reference, "COAST-01A");
    assert.deepEqual((await listRelatedRecords(db, { ...programme, recordId: linkedBooking.id, fieldKey: "traveller" })).map(({ id }) => id),
      [traveller.id]);

    const overview = { ...reviewerProgramme, pageKey: "trip_overview" };
    const page = await loadNeoGeneratedPage(db, overview);
    const component = (key: string) => page.components.find((item) => item.key === key)?.content;
    assert.deepEqual(component("status"), { kind: "summary", items: [{ label: "Approved bookings", value: 1 }] });
    assert.match(JSON.stringify(component("payment_totals")), /120,000\.00/);
    assert.match(JSON.stringify(component("itinerary")), /Cape Coast arrival/);
    assert.match(JSON.stringify(component("rooms")), /Room 204/);
    assert.ok(!JSON.stringify(page).includes(document.documentId));
    await assert.rejects(loadNeoGeneratedPage(db, { ...otherProgramme, pageKey: "trip_overview" }), { code: "not_found" });
  } finally {
    await db.close();
  }
});
