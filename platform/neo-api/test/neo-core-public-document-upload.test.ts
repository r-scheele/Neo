import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  createNeoRegistrationQueue, NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN,
} from "../../../whatsapp/neo-registration/src/registration";
import { createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { configuredDocumentScanner } from "../src/entry/neo-document-scanner";
import { neoPublicRegistrationResponse } from "../src/entry/neo-public-registration";
import { approveNeoMessageTemplate, bindNeoMessageRecipient, configureNeoMessageChannel, dispatchNeoApplicationMessage,
  inviteNeoMessageRecipient, listNeoInAppMessages, setNeoMessagePreference } from "../src/neo-core/application-messaging";
import { getEligibleNeoDocumentReminder, getNeoDocumentChecklist, listNeoDocumentApplicants, openNeoDocumentRequest, purgeExpiredNeoDocuments, requestLegacyNeoDocumentCopies, rescanLegacyNeoDocuments, reviewNeoDocument } from "../src/neo-core/document-collection";
import { readNeoDocumentCorrections } from "../src/neo-core/document-review-state";
import { createPublicNeoFormDraft, recoverNeoFormDraft } from "../src/neo-core/form-drafts";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import { isNeoProgrammeMessageSourceEligible, sweepNeoDocumentMessages } from "../src/neo-core/programme-message-sources";
import { transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, readNeoWhatsAppRegistrationAccess, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { openDatabase, runMigrations } from "../src/shared/db";
import { claimNextOutboxCommand, completeOutboxCommand, receiveInboxEvent } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { CHANNEL_ROUTE_SCHEMA_VERSION, type ChannelRoute } from "../src/shared/platform/channel-routing";
import { createUploadStorageFromEnv } from "../src/shared/uploads";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import {
  documentDatabase, documentOrigin, secret, seedPublicDocumentRegistration, startSyntheticDocumentServer, syntheticPdf, syntheticReplacement,
} from "./neo-core-public-document-fixture";
import { mockProgrammePaystack, publicProgrammePaymentServer } from "./neo-core-public-payment-fixture";
import { assertNeoPageBudget } from "./neo-core-web-budget-fixture";

const hidden = (html: string, name: string) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? assert.fail(name);
const uploadControls = /enctype="multipart\/form-data"/;
const request = (path: string, cookie?: string, body?: FormData | URLSearchParams) => fetch(documentOrigin + path, {
  method: body ? "POST" : "GET", redirect: "manual", headers: { connection: "close", ...(cookie && { cookie }) }, body,
});
const cookieFrom = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;
function postForm(html: string, action: string, answers = {}) {
  return new URLSearchParams({ csrf: hidden(html, "csrf"), revision: hidden(html, "revision"), action, ...answers });
}
function uploadForm(html: string, data = syntheticPdf, field = "school_letter") {
  const forms = html.match(/<form[^>]*enctype="multipart\/form-data"[\s\S]*?<\/form>/g) ?? [];
  const upload = forms.find((form) => hidden(form, "field") === field) ?? assert.fail(`upload form for ${field}`);
  const body = new FormData();
  for (const name of ["csrf", "field", "uploadOperation"]) body.set(name, hidden(upload, name));
  const revision = upload.match(/name="currentDocument" value="([^"]+)"/)?.[1];
  if (revision) body.set("currentDocument", revision);
  body.set("document", new Blob([new Uint8Array(data)], { type: "application/pdf" }), "school-letter.pdf");
  return body;
}
function csrfFor(path: string, cookie: string) {
  const credential = cookie.slice(cookie.indexOf("=") + 1);
  return createHmac("sha256", secret).update(JSON.stringify(["neo-portal-csrf", path, credential])).digest("base64url");
}
function scopedUpload(path: string, cookie: string, body: FormData) {
  body.set("csrf", csrfFor(`${path}/upload`, cookie));
  return body;
}

test("normal API startup serves registration uploads and a scoped post-submission replacement", async (t) => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(documentDatabase, { schema, dropSchemaOnClose: true });
  t.after(() => db.close());
  const storage = await mkdtemp(join(tmpdir(), "neo-147-upload-"));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const localStorage = createUploadStorageFromEnv(readEnv({
    APP_ENV: "test", DATABASE_URL: documentDatabase, PRIVATE_UPLOAD_DIR: storage, MOCK_UPLOAD_PROVIDER: "true",
  }));
  async function expireRetention(documentId: string) {
    const now = new Date().toISOString();
    const prior = await db.queryOne<{ storage_key: string }>(
      "UPDATE neo_document_revisions SET valid_until = $1, retain_until = $1 WHERE id = $2 RETURNING storage_key",
      [now, documentId],
    );
    assert.ok(prior?.storage_key);
    assert.deepEqual(await localStorage.get(prior.storage_key), syntheticPdf);
    return { now, key: prior.storage_key };
  }
  await runMigrations(db);
  const { actor, programme, join: registrationLink, versionId } = await seedPublicDocumentRegistration(db);
  const scanner = resolve("test/neo-core-public-document-scanner.sh");
  const resetRegistrationWindow = () => db.execute(
    `UPDATE rate_limit_buckets SET reset_at = $1
     WHERE bucket_key LIKE 'registration:%' OR bucket_key LIKE 'neo-document-upload:%'`, [new Date(0).toISOString()],
  );
  const countBlobs = async () => (await readdir(storage, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).length;
  async function applicant(index: number, mayUpload: boolean, whatsappOriginEventId?: string) {
    const entry = await request(await registrationLink(mayUpload));
    assert.equal(entry.status, 303);
    const startPath = entry.headers.get("location")!;
    const startCookie = cookieFrom(entry);
    const [token, operationKey, pageKey, formKey] = startCookie.slice(startCookie.indexOf("=") + 1).split(".") as [string, string, string, string];
    if (whatsappOriginEventId) {
      await createPublicNeoFormDraft(db, { ...programme, token, operationKey, pageKey, formKey, secret, whatsappOriginEventId });
    }
    const start = await request(startPath, startCookie);
    const started = await request(startPath, startCookie, new URLSearchParams({ csrf: hidden(await start.text(), "csrf") }));
    assert.equal(started.status, 303);
    return saveApplicant(index, started, operationKey);
  }
  async function saveApplicant(index: number, started: Response, operationKey = "") {
    const path = started.headers.get("location")!;
    const cookie = cookieFrom(started);
    const [formToken, statusToken] = cookie.slice(cookie.indexOf("=") + 1).split(".") as [string, string];
    const submissionId = path.split("/").at(-1)!;
    const view = () => request(path, cookie).then((response) => response.text());
    const saved = await request(path, cookie, postForm(await view(), "save", {
      "answer.student_details.0.student_name": index === 1 ? "Ada Bello" : "Tomi Ade",
      "answer.student_details.0.guardian_phone": `+234801470010${index}`,
      "answer.student_details.0.student_identifier": `NEO-ACAD-00010${index}`,
      "answer.student_details.0.programme": "senior",
    }));
    assert.equal(saved.status, 303, await saved.text());
    return { ...programme, submissionId, path, cookie, view, formToken, statusToken, operationKey };
  }
  type Guest = Awaited<ReturnType<typeof applicant>>;
  function resume(guest: Guest, form = guest.formToken, status = guest.statusToken) {
    return request(`${guest.path}/resume?${new URLSearchParams({ form, status })}`);
  }
  const upload = (guest: Guest, body: FormData, cookie = guest.cookie) => request(`${guest.path}/upload`, cookie, body);

  const stop = await startSyntheticDocumentServer(schema, storage, scanner);
  let second!: Guest;
  let secondUpload!: FormData;
  try {
    const first = await applicant(1, true, randomUUID());
    const registerAccess = () => readNeoWhatsAppRegistrationAccess(db, { ...programme, submissionId: first.submissionId, operationKey: first.operationKey, secret });
    second = await applicant(2, true);
    const limited = await applicant(3, false);
    // Give the limited applicant a request too, so the only difference is the grant capability.
    await openNeoDocumentRequest(db, actor.actorUserId, limited);
    const html = await first.view();
    assertNeoPageBudget(html, 7_500, 2_500);
    assert.match(html, /reopen this page to check whether your file arrived/);
    assert.match(html, /School letter<\/legend><p>Missing/);
    assert.match(html, /Supporting letter<\/legend><p>Missing/);
    assert.doesNotMatch(html, /Junior letter|storage_key|content_hash|review_sequence/);
    assert.equal((await request(first.path, first.cookie, postForm(html, "submit"))).status, 400);
    const firstUpload = uploadForm(html);
    secondUpload = uploadForm(await second.view());
    assert.equal((await resume(first, first.formToken, second.statusToken)).status, 404);
    assert.equal((await upload(second, firstUpload)).status, 403);
    assert.equal((await request(`${first.path}/upload`, undefined, firstUpload)).status, 404);
    const statusCookie = cookieFrom(await resume(first, "-"));
    assert.equal((await upload(first, scopedUpload(first.path, statusCookie, uploadForm(html)), statusCookie)).status, 403);
    assert.match(await limited.view(), /School letter<\/legend><p>Missing/);
    assert.doesNotMatch(await limited.view(), uploadControls);
    const limitedUpload = scopedUpload(limited.path, limited.cookie, uploadForm(html));
    assert.equal((await upload(limited, limitedUpload)).status, 403);
    t.diagnostic("Limited grant denied with its own cookie and valid CSRF; staff-opened request exists.");

    const misplacedCookie = first.cookie.replace(first.formToken, second.formToken);
    const foreignResume = await resume(first, second.formToken);
    assert.equal(foreignResume.status, 303);
    assert.match(cookieFrom(foreignResume), /=-\./);
    assert.doesNotMatch(await (await request(first.path, cookieFrom(foreignResume))).text(), uploadControls);
    assert.equal((await upload(first, scopedUpload(first.path, misplacedCookie, uploadForm(html)), misplacedCookie)).status, 404);

    const revoked = await applicant(4, true);
    const revokedUpload = uploadForm(await revoked.view());
    const grant = await db.queryOne<{ form_grant_id: string }>(
      "SELECT form_grant_id FROM neo_public_registration_starts WHERE workspace_id = $1 AND submission_id = $2",
      [actor.workspaceId, revoked.submissionId],
    );
    await revokeNeoPublicAccessToken(db, { ...actor, tokenId: grant!.form_grant_id });
    assert.match(cookieFrom(await resume(revoked)), /=-\./);
    assert.equal((await upload(revoked, revokedUpload)).status, 404);
    t.diagnostic("Foreign and revoked form grants denied with valid same-submission status credentials and CSRF.");

    const hiddenField = uploadForm(html);
    hiddenField.set("field", "junior_letter");
    assert.equal((await upload(first, hiddenField)).status, 404);
    const rejectedUpload = uploadForm(html, Buffer.from("%PDF-1.7\nOther content."));
    rejectedUpload.set("uploadOperation", "scanner-reject");
    const rejected = await upload(first, rejectedUpload);
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /did not pass document inspection/);
    const failureUpload = uploadForm(html, Buffer.from("%PDF-1.7\nSynthetic scanner failure."));
    failureUpload.set("uploadOperation", "scanner-error");
    const failed = await upload(first, failureUpload);
    assert.equal(failed.status, 503);
    assert.match(await failed.text(), /The file check failed/);
    for (const [marker, expected] of [["infected", /unsafe content was detected/], ["unsupported", /file type or contents cannot be checked/]] as const) {
      const sent = uploadForm(html, Buffer.from(`%PDF-1.7\nSynthetic scanner ${marker}.`));
      sent.set("uploadOperation", `scanner-${marker}`);
      const response = await upload(first, sent);
      assert.equal(response.status, 400);
      assert.match(await response.text(), expected);
    }
    assert.equal(await countBlobs(), 0);
    t.diagnostic("Scanner rejection returned 400; scanner process failure returned 503; both stored zero blobs.");

    async function submitMultipart(body: FormData) {
      const url = new URL(first.path + "/upload", documentOrigin);
      const request = new Request(url, { method: "POST", body });
      return neoPublicRegistrationResponse(db, readEnv({
        APP_ENV: "test", DATABASE_URL: documentDatabase, AUTH_SESSION_SECRET: secret,
      }), "POST", url.pathname.split("/").filter(Boolean), url.searchParams, {
        cookie: first.cookie, body: Buffer.from(await request.arrayBuffer()), contentType: request.headers.get("content-type")!,
        storage: localStorage, inspect: async () => assert.fail("Invalid uploads must stop before scanning"),
      });
    }
    assert.equal((await submitMultipart(uploadForm(html, Buffer.alloc(5_000_001)))).status, 400);
    assert.equal(await countBlobs(), 0);
    assert.equal((await upload(first, firstUpload)).status, 303);
    assert.equal((await upload(first, firstUpload)).status, 303);
    assert.equal((await submitMultipart(uploadForm(html, syntheticReplacement))).status, 409);
    assert.equal(await countBlobs(), 1);
    const readDraft = () => recoverNeoFormDraft(db, { ...first, token: first.formToken });
    const original = (await readDraft()).answers.student_details as Record<string, unknown>;
    const requestRow = await db.queryOne<{ id: string }>(
      "SELECT id FROM neo_document_requests WHERE workspace_id = $1 AND submission_id = $2", [actor.workspaceId, first.submissionId],
    );
    const review = { ...first, requestId: requestRow!.id, documentId: original.school_letter as string,
      expectedStatus: "awaiting_review" as const, expectedReviewSequence: 0 };
    assert.equal(typeof original.school_letter, "string");
    assert.match(await second.view(), /School letter<\/legend><p>Missing/);
    const firstSubmission = postForm(await first.view(), "submit");
    assert.equal((await request(first.path, first.cookie, firstSubmission)).status, 303);
    assert.equal((await request(first.path, first.cookie, firstSubmission)).status, 303);
    await reviewNeoDocument(db, actor.actorUserId, { ...review, decision: "accepted" });
    await db.execute("UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL, scan_attempts = 0 WHERE id = $1", [review.documentId]);
    const pendingScanPage = await first.view();
    assert.match(pendingScanPage, /File check pending/);
    assert.doesNotMatch(pendingScanPage, /You can upload a fresh copy to continue/);
    assert.doesNotMatch(pendingScanPage, uploadControls);
    assert.equal((await registerAccess())?.formToken, null);
    const staffView = (await getNeoDocumentChecklist(db, actor.actorUserId, review)).checklist[0];
    assert.equal(staffView?.status, "accepted");
    assert.equal(staffView?.documentId, review.documentId);
    assert.equal(staffView?.reviewSequence, 1);
    assert.deepEqual(staffView?.scan, { state: "check_pending" });
    const applicantList = await listNeoDocumentApplicants(db, actor.actorUserId, first);
    assert.equal(applicantList.items.find(({ submissionId }) => submissionId === first.submissionId)?.completion, "incomplete");
    assert.equal((await rescanLegacyNeoDocuments(db, { storage: localStorage, inspect: async () => "unsupported" }, actor)).reasons.unsupported, 1);
    assert.doesNotMatch(await first.view(), /New copy needed/);
    const copyPreview = await requestLegacyNeoDocumentCopies(db, localStorage, actor);
    assert.deepEqual(copyPreview.reasons, { unsupported: 1, infected: 0, missing: 0, changed: 0 });
    assert.equal(copyPreview.requested, 0);
    assert.equal((await getNeoDocumentChecklist(db, actor.actorUserId, review)).checklist[0]?.status, "accepted");
    assert.equal((await requestLegacyNeoDocumentCopies(db, localStorage, { ...actor, apply: true })).requested, 1);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage: localStorage, inspect: configuredDocumentScanner(scanner)! }, actor)).cleared, 0);
    const replacementEvent = await db.queryOne(
      "SELECT reviewer_user_id, decision, review_sequence FROM neo_document_review_events WHERE revision_id = $1 AND review_sequence = 2",
      [review.documentId],
    );
    assert.deepEqual(replacementEvent, { reviewer_user_id: null, decision: "replacement_requested", review_sequence: 2 });
    assert.ok(await db.queryOne("SELECT id FROM neo_document_reminders WHERE revision_id = $1 AND review_sequence = 2", [review.documentId]));
    assert.match(await first.view(), /Registration status[\s\S]*New copy needed[\s\S]*The file type or contents cannot be checked/);
    assert.equal((await upload(first, firstUpload)).status, 403);
    assert.doesNotMatch(await first.view(), uploadControls);

    assert.equal((await registerAccess())?.formToken, null);
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: first.submissionId, to: "changes_requested" });
    assert.doesNotMatch(await (await request(first.path, statusCookie)).text(), uploadControls);
    await db.execute("UPDATE neo_document_revisions SET valid_until = $1 WHERE workspace_id = $2 AND id = $3",
      [new Date().toISOString(), actor.workspaceId, review.documentId]);
    const fresh = await registerAccess();
    assert.ok(fresh?.formToken, "REGISTER restores the scoped replacement form");
    const renewed = cookieFrom(await resume(first, fresh.formToken, fresh.statusToken));
    assert.equal(renewed, first.cookie);
    const replacementPage = await first.view();
    assert.match(replacementPage, /Replace requested documents[\s\S]*School letter<\/legend><p>New copy needed/);
    assert.equal(replacementPage.match(/enctype="multipart\/form-data"/g)?.length, 1);
    assert.doesNotMatch(replacementPage, /Save draft|Submit replacement|Ada Bello/);
    const otherField = uploadForm(replacementPage, syntheticReplacement);
    otherField.set("field", "supporting_letter");
    otherField.delete("currentDocument");
    assert.equal((await upload(first, otherField)).status, 404);
    const stale = uploadForm(replacementPage, syntheticReplacement);
    stale.delete("currentDocument");
    assert.equal((await upload(first, stale)).status, 409);
    const expiredStatusPage = await (await request(first.path, statusCookie)).text();
    assert.match(expiredStatusPage, /Registration status[\s\S]*School letter<\/legend><p>New copy needed/);
    assert.doesNotMatch(expiredStatusPage, uploadControls);
    assert.equal((await upload(first, scopedUpload(first.path, statusCookie, uploadForm(replacementPage)), statusCookie)).status, 403);
    const rejectedReplacement = uploadForm(replacementPage, Buffer.from("%PDF-1.7\nRejected replacement."));
    rejectedReplacement.set("uploadOperation", "scanner-reject-replacement");
    assert.equal((await upload(first, rejectedReplacement)).status, 400);
    assert.equal(await countBlobs(), 1);
    assert.match(await first.view(), /School letter<\/legend><p>New copy needed/);
    const replacement = uploadForm(replacementPage, syntheticReplacement);
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "paused" });
    assert.equal((await upload(first, replacement)).status, 403);
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    assert.equal((await upload(first, replacement)).status, 303);
    assert.equal((await upload(first, replacement)).status, 303);
    const current = (await readDraft()).answers.student_details as Record<string, unknown>;
    assert.equal(current.student_name, "Ada Bello");
    assert.equal(typeof current.school_letter, "string");
    assert.notEqual(current.school_letter, original.school_letter);
    assert.equal(await countBlobs(), 2);
    const updated = await first.view();
    assert.doesNotMatch(updated, uploadControls);
    assert.equal((await request(first.path, first.cookie, postForm(updated, "save"))).status, 404);
    const resubmit = postForm(updated, "submit");
    const combined = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "submission", scopeRef: first.submissionId,
      capabilities: ["status.read_own", "document.upload", "payment.initiate"],
      maxUses: 1, expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const paymentServer = publicProgrammePaymentServer(db, { AUTH_SESSION_SECRET: secret });
    paymentServer.listen(0, "127.0.0.1");
    await once(paymentServer, "listening");
    const paymentOrigin = `http://127.0.0.1:${(paymentServer.address() as AddressInfo).port}`;
    let paymentCalls = 0;
    t.mock.method(globalThis, "fetch", mockProgrammePaystack(() => { paymentCalls += 1; }, paymentOrigin));
    try {
      const resumePath = `${first.path}/resume?${new URLSearchParams({ form: first.formToken, status: combined.token })}`;
      const paymentRequest = (path: string, cookie?: string, body?: URLSearchParams) => fetch(paymentOrigin + path, {
        method: body ? "POST" : "GET", redirect: "manual", headers: cookie ? { cookie } : undefined, body,
      });
      const correctionCookie = cookieFrom(await paymentRequest(resumePath));
      const beforeCheckout = await (await paymentRequest(first.path, correctionCookie)).text();
      assert.match(beforeCheckout, /Submit replacement/);
      const checkoutForm = beforeCheckout.match(/<form method="post" action="[^"]+\/checkout">([\s\S]*?)<\/form>/)?.[1];
      assert.ok(checkoutForm);
      const checkout = new URLSearchParams(["csrf", "rule", "instalment", "checkout"].map((name) => [name, hidden(checkoutForm, name)]));
      const openCorrection = postForm(beforeCheckout, "submit");
      assert.equal((await paymentRequest(`${first.path}/checkout`, correctionCookie, checkout)).status, 200);
      const spent = await (await paymentRequest(first.path, correctionCookie)).text();
      assert.doesNotMatch(spent, /Submit replacement|Start sandbox checkout/);
      assert.match(spent, /Continue sandbox checkout/);
      assert.equal((await paymentRequest(first.path, correctionCookie, openCorrection)).status, 404);
      assert.deepEqual(await db.queryOne("SELECT status FROM neo_programme_submissions WHERE id = $1", [first.submissionId]), { status: "changes_requested" });
      assert.equal((await paymentRequest(`${first.path}/checkout`, correctionCookie, checkout)).status, 200);
      assert.equal(paymentCalls, 1);
      assert.deepEqual(await db.queryOne("SELECT used_count FROM neo_public_access_tokens WHERE id = $1", [combined.record.id]), { used_count: 1 });
      t.diagnostic("147-L209-02: Checkout spends the final use, hides correction submit, and denies the already open correction. Checkout retry reuses the reservation.");
    } finally {
      t.mock.restoreAll();
      paymentServer.closeAllConnections();
      await new Promise<void>((resolve) => paymentServer.close(() => resolve()));
    }

    await reviewNeoDocument(db, actor.actorUserId, { ...review, documentId: current.school_letter as string, decision: "accepted" });
    assert.equal((await request(first.path, first.cookie, resubmit)).status, 303);
    assert.equal((await request(first.path, first.cookie, resubmit)).status, 303);
    assert.equal((await registerAccess())?.formToken, null);
    const status = await first.view();
    assert.match(status, /Registration status[\s\S]*School letter<\/legend><p>Accepted/);
    assert.match(status, /Supporting letter<\/legend><p>Missing/);
    assert.doesNotMatch(status, /Ada Bello|school-letter\.pdf|Upload document|Replace document/);
    assert.equal((await upload(first, replacement)).status, 403);
    t.diagnostic("Single expired correction stayed scoped, survived scanner refusal and pause, and resubmitted on the same registration.");

    await reviewNeoDocument(db, actor.actorUserId, {
      ...review, documentId: current.school_letter as string, expectedStatus: "accepted", expectedReviewSequence: 1,
      decision: "replacement_requested",
    });
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: first.submissionId, to: "changes_requested" });
    const nextReplacement = uploadForm(await first.view(), syntheticReplacement);
    const expiredAt = new Date().toISOString();
    await db.execute("UPDATE neo_document_revisions SET valid_until = $1 WHERE workspace_id = $2 AND id = $3",
      [expiredAt, actor.workspaceId, current.school_letter]);
    await db.execute(`UPDATE neo_public_access_tokens SET expires_at = $1 WHERE workspace_id = $2 AND id = (
      SELECT form_grant_id FROM neo_public_registration_starts WHERE workspace_id = $2 AND submission_id = $3)`,
      [expiredAt, actor.workspaceId, first.submissionId]);
    assert.match(cookieFrom(await resume(first)), /=-\./);
    assert.doesNotMatch(await first.view(), uploadControls);
    assert.equal((await upload(first, nextReplacement)).status, 404);
    assert.equal((await request(first.path, first.cookie, resubmit)).status, 404);
    assert.equal(await countBlobs(), 2);
    t.diagnostic("Expired original form grant stayed read-only and could neither upload nor replay a submission.");

    const multiple = await applicant(5, true);
    const fields = ["school_letter", "supporting_letter"];
    const priors = new Map<string, string>();
    for (const field of fields) {
      assert.equal((await upload(multiple, uploadForm(await multiple.view(), syntheticPdf, field))).status, 303);
      priors.set(field, String(uploadForm(await multiple.view(), syntheticPdf, field).get("currentDocument")));
    }
    assert.equal((await request(multiple.path, multiple.cookie, postForm(await multiple.view(), "submit"))).status, 303);
    const multiRequest = await db.queryOne<{ id: string }>(
      "SELECT id FROM neo_document_requests WHERE workspace_id = $1 AND submission_id = $2", [actor.workspaceId, multiple.submissionId],
    );
    for (const documentId of priors.values()) {
      await reviewNeoDocument(db, actor.actorUserId, { ...multiple, requestId: multiRequest!.id, documentId,
        expectedStatus: "awaiting_review", expectedReviewSequence: 0, decision: "replacement_requested" });
    }
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: multiple.submissionId, to: "changes_requested" });
    assert.equal((await upload(multiple, uploadForm(await multiple.view(), syntheticReplacement))).status, 303);
    const schoolPrior = await expireRetention(priors.get("school_letter")!);
    const supportingPrior = await expireRetention(priors.get("supporting_letter")!);
    assert.deepEqual(await purgeExpiredNeoDocuments(db, {
      ...localStorage,
      async remove(key) {
        if (key === supportingPrior.key) throw new Error("Synthetic temporary deletion failure.");
        await localStorage.remove(key);
      },
    }, { workspaceId: actor.workspaceId, now: supportingPrior.now }), { removed: 1, retry: 1 });
    assert.deepEqual(await localStorage.get(supportingPrior.key), syntheticPdf);
    const inspectRetention = () => db.query(
      `SELECT id, status, storage_key, display_name, content_type, size_bytes, content_hash,
          operation_key, uploaded_by_token_id, scan_state, scan_attempts, scan_digest FROM neo_document_revisions WHERE id IN ($1, $2) ORDER BY status`,
      [priors.get("supporting_letter"), priors.get("school_letter")],
    );
    const [pending, purged] = await inspectRetention();
    assert.equal(pending?.status, "purge_pending");
    const redacted = (id: string) => ({
      id, status: "purged", storage_key: null, display_name: null, content_type: null, size_bytes: null,
      content_hash: null, operation_key: null, uploaded_by_token_id: null, scan_state: null, scan_attempts: 0, scan_digest: null,
    });
    assert.deepEqual(purged, redacted(priors.get("school_letter")!));
    await assert.rejects(localStorage.get(schoolPrior.key), { code: "ENOENT" });

    const pendingPage = await multiple.view();
    const checkOutstanding = (html: string) => {
      assert.match(html, /Supporting letter<\/legend><p>Replacement requested/, "retained correction before replacement");
      assert.equal(html.match(/enctype="multipart\/form-data"/g)?.length, 1);
      assert.doesNotMatch(html, /Submit replacement|Save draft|school-letter\.pdf|storage_key|content_hash/);
    };
    checkOutstanding(pendingPage);
    const pendingUpload = uploadForm(pendingPage, syntheticReplacement, "supporting_letter");
    const correctionRetry = new Date(Date.parse(supportingPrior.now) + 60_000).toISOString();
    assert.deepEqual(await purgeExpiredNeoDocuments(db, localStorage, {
      workspaceId: actor.workspaceId, now: correctionRetry,
    }), { removed: 1, retry: 0 });
    await assert.rejects(localStorage.get(supportingPrior.key), { code: "ENOENT" });
    assert.deepEqual((await inspectRetention()).map((row) => row.id).sort(), [...priors.values()].sort());
    for (const row of await inspectRetention()) assert.deepEqual(row, redacted(String(row.id)));
    const outstanding = await multiple.view();
    checkOutstanding(outstanding);
    assert.equal(cookieFrom(await resume(multiple)), multiple.cookie);
    const multiStatusCookie = multiple.cookie.replace(/=.*/, `=-.${multiple.statusToken}`);
    assert.doesNotMatch(await (await request(multiple.path, multiStatusCookie)).text(), uploadControls);
    assert.equal((await upload(multiple, scopedUpload(multiple.path, multiStatusCookie,
      uploadForm(outstanding, syntheticReplacement, "supporting_letter")), multiStatusCookie)).status, 403);
    assert.equal((await upload(multiple, scopedUpload(multiple.path, second.cookie,
      uploadForm(outstanding, syntheticReplacement, "supporting_letter")), second.cookie)).status, 404);
    const unrelated = uploadForm(outstanding, syntheticReplacement, "supporting_letter");
    unrelated.set("field", "junior_letter");
    unrelated.delete("currentDocument");
    assert.equal((await upload(multiple, unrelated)).status, 404);
    const multiDraft = await recoverNeoFormDraft(db, { ...multiple, token: multiple.formToken });
    const multiGrant = await db.queryOne<{ id: string; expires_at: string }>(
      `SELECT token.id, token.expires_at FROM neo_public_access_tokens token
       JOIN neo_public_registration_starts start ON start.workspace_id = token.workspace_id AND start.form_grant_id = token.id
       WHERE start.workspace_id = $1 AND start.submission_id = $2`, [actor.workspaceId, multiple.submissionId],
    );
    assert.ok(multiGrant);
    await db.execute("UPDATE neo_public_access_tokens SET expires_at = $1 WHERE workspace_id = $2 AND id = $3",
      [supportingPrior.now, actor.workspaceId, multiGrant.id]);
    assert.match(cookieFrom(await resume(multiple)), /=-\./);
    assert.equal((await upload(multiple, uploadForm(outstanding, syntheticReplacement, "supporting_letter"))).status, 404);
    await db.execute("UPDATE neo_public_access_tokens SET expires_at = $1 WHERE workspace_id = $2 AND id = $3",
      [multiGrant.expires_at, actor.workspaceId, multiGrant.id]);
    assert.equal((await request(multiple.path, multiple.cookie, new URLSearchParams({
      csrf: csrfFor(multiple.path, multiple.cookie), revision: String(multiDraft.revision), action: "submit",
    }))).status, 404);
    const duplicate = uploadForm(outstanding, syntheticReplacement, "supporting_letter");
    assert.equal((await upload(multiple, pendingUpload)).status, 303);
    assert.equal((await upload(multiple, pendingUpload)).status, 303);
    assert.equal((await upload(multiple, duplicate)).status, 409);
    const multiSubmit = await multiple.view();
    assert.match(multiSubmit, /Submit replacement/);
    assert.equal((await request(multiple.path, multiple.cookie, postForm(multiSubmit, "submit"))).status, 303);
    assert.match(await multiple.view(), /Registration status[\s\S]*Supporting letter<\/legend><p>Awaiting review/);
    const replacements = await db.query<{ id: string; field_key: string; replaces_revision_id: string }>(
      `SELECT id, field_key, replaces_revision_id FROM neo_document_revisions
       WHERE workspace_id = $1 AND request_id = $2 AND replaced_at IS NULL AND status = 'awaiting_review'`,
      [actor.workspaceId, multiRequest!.id],
    );
    assert.deepEqual(new Map(replacements.map((row) => [row.field_key, row.replaces_revision_id])), priors);
    const receipts = await db.query<{ revision: number }>(
      "SELECT revision FROM neo_form_submission_receipts WHERE workspace_id = $1 AND submission_id = $2",
      [actor.workspaceId, multiple.submissionId],
    );
    assert.equal(receipts.length, 2);
    assert.equal(new Set(receipts.map(({ revision }) => revision)).size, 2);
    t.diagnostic("Retention cleanup preserved and fulfilled the outstanding replacements.");

    const next = replacements.find(({ field_key }) => field_key === "supporting_letter")!;
    const decision = { ...multiple, requestId: multiRequest!.id, documentId: next.id,
      expectedStatus: "awaiting_review" as const, expectedReviewSequence: 0 };
    await reviewNeoDocument(db, actor.actorUserId, { ...decision, decision: "replacement_requested" });
    await reviewNeoDocument(db, actor.actorUserId, { ...decision, expectedStatus: "replacement_requested",
      expectedReviewSequence: 1, decision: "accepted" });
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: multiple.submissionId, to: "changes_requested" });
    const cancelledAt = new Date().toISOString();
    await db.execute("UPDATE neo_document_revisions SET valid_until = $1, retain_until = $1 WHERE id = $2", [cancelledAt, next.id]);
    assert.deepEqual(await purgeExpiredNeoDocuments(db, localStorage, {
      workspaceId: actor.workspaceId, now: cancelledAt,
    }), { removed: 1, retry: 0 });
    // Simulate predecessors left unlinked by an older upload after cleanup.
    await db.execute(
      "UPDATE neo_document_revisions SET replaced_at = NULL WHERE workspace_id = $1 AND id IN ($2, $3)",
      [actor.workspaceId, priors.get("school_letter"), priors.get("supporting_letter")],
    );
    assert.match(await multiple.view(), /Registration status[\s\S]*Supporting letter<\/legend><p>Missing/);
    assert.doesNotMatch(await multiple.view(), uploadControls);
    assert.match(cookieFrom(await resume(multiple)), /=-\./);
    assert.equal((await upload(multiple, duplicate)).status, 404);
    assert.equal((await request(multiple.path, multiple.cookie, new URLSearchParams({
      csrf: csrfFor(multiple.path, multiple.cookie), revision: hidden(multiSubmit, "revision"), action: "submit",
    }))).status, 303); // The already submitted receipt is idempotent.
    assert.equal((await request(multiple.path, multiple.cookie, new URLSearchParams({
      csrf: csrfFor(multiple.path, multiple.cookie), revision: String(Number(hidden(multiSubmit, "revision")) + 1), action: "submit",
    }))).status, 404);
    t.diagnostic("Retention correction negative checks passed.");

    await transitionProgrammeInstanceStatus(db, { ...programme, to: "paused" });
    assert.equal((await upload(second, secondUpload)).status, 403);
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    assert.equal((await upload(second, secondUpload)).status, 303);
    assert.equal(await countBlobs(), 4);
    t.diagnostic("Identical valid upload denied while paused and accepted when the programme reopened.");
  } finally {
    await stop();
  }

  // This is a later registration visit. Expire only the loopback registration budget in this test schema.
  await resetRegistrationWindow();
  const stopWithoutScanner = await startSyntheticDocumentServer(schema, storage);
  try {
    const html = await second.view();
    assert.match(html, /Document upload is temporarily unavailable/);
    assert.doesNotMatch(html, uploadControls);
    assert.equal((await upload(second, secondUpload)).status, 503);
    assert.equal(await countBlobs(), 4);
    t.diagnostic("Normal entry without scanner returned 503 and put no additional blob.");
  } finally {
    await stopWithoutScanner();
  }
  const stopDraftScanner = await startSyntheticDocumentServer(schema, storage, scanner);
  try {
    await t.test("a recovered original lets either the applicant or staff resubmit over HTTP", async () => {
      const staffPhone = "+2348014700148";
      await createMerchant(db, { ownerUserId: actor.actorUserId, businessName: "Admissions Desk", category: "Services", whatsappNumber: staffPhone });
      const staffSession = await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, staffPhone)).token);
      const staffCookie = sellerSessionCookie(staffSession, secret).split(";")[0]!;
      const listPath = `/seller/programmes/${actor.workspaceId}/${programme.instanceId}/document-checklists/applicants`;
      const readerPhone = "+2348014700512";
      const reader = await createUser(db, { phoneNumber: readerPhone, name: "Document reader", roles: ["merchant_owner"] });
      const role = await createNeoWorkspaceRole(db, { ...actor, key: "document_reader", name: "Document reader", permissions: ["document.read"] });
      const invite = await createNeoWorkspaceInvitation(db, { ...actor, invitedPhoneNumber: readerPhone, roleKey: role.key,
        expiresAt: new Date(Date.now() + 60_000).toISOString() });
      await acceptNeoWorkspaceInvitation(db, { actorUserId: reader.id, token: invite.token });
      await createMerchant(db, { ownerUserId: reader.id, businessName: "Separate desk", category: "Services", whatsappNumber: readerPhone });
      const readerSession = await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, readerPhone)).token);
      const readerCookie = sellerSessionCookie(readerSession, secret).split(";")[0]!;
      const phone = "+2348014700513";
      const route: ChannelRoute = { schemaVersion: CHANNEL_ROUTE_SCHEMA_VERSION, routeId: "test-academy-registration",
        accountId: "test-account", addressId: "test-number", channel: "whatsapp", provider: "mock", tenantId: actor.workspaceId,
        enabled: true, environment: "test", domain: NEO_REGISTRATION_DOMAIN, eventContractVersion: NEO_REGISTRATION_EVENTS,
        turnContractVersion: NEO_REGISTRATION_TURN, operationalProfile: { displayAddress: "+2348014700199", credentialProfileId: "test", credentialVersion: "test",
          featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test" } };
      const grant = new URL(await registrationLink(true), documentOrigin).searchParams.get("token")!;
      let reply = "";
      const queue = createNeoRegistrationQueue({ origin: documentOrigin, secret, routes: new Map([[route.routeId, route]]),
        programmes: [{ routeId: route.routeId, programmeKey: "academy", instanceId: programme.instanceId,
          pageKey: "enrolment", formKey: "student_registration", programmeToken: grant }],
        providers: new Map([[route.routeId, { ...mockWhatsAppProvider, sendMessage(message) {
          reply = message.body ?? "";
          return { providerMessageId: randomUUID(), rawPayload: {} };
        } }]]) });
      async function claimCommand(matches: (id: string, key: string) => boolean) {
        for (let n = 0; n < 30; n++) {
          const command = await claimNextOutboxCommand(db, "scanner-correction-test");
          if (!command) break;
          if (matches(command.id, command.idempotencyKey)) return command;
        }
        assert.fail("The correction command was not queued");
      }
      async function chat(body: string, fromPhoneNumber = phone) {
        const id = randomUUID();
        const { event } = await receiveInboxEvent(db, { tenantId: actor.workspaceId, domain: route.domain, provider: route.provider,
          eventContractVersion: NEO_REGISTRATION_EVENTS, eventType: "whatsapp_message", providerEventId: id,
          conversationKey: `${route.routeId}:${fromPhoneNumber}`,
          payload: { eventId: id, providerMessageId: id, fromPhoneNumber, messageType: "text", body, rawPayload: null, channelRoute: route,
            channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId } } });
        await queue.inbox.whatsapp_message!(db, event);
        const command = await claimCommand((_id, key) => key.endsWith(event.id));
        reply = "";
        const result = await queue.outbox.whatsapp_send!(db, command);
        await completeOutboxCommand(db, command.id, result as { providerReference?: string });
        return { reply, commandId: command.id };
      }
      const replyLink = (message: string) => {
        const url = new URL(message.split("\n").at(-1)!);
        return url.pathname + url.search;
      };
      const purpose = "document_replacement_requested";
      const inApp = "synthetic_corrections";
      await configureNeoMessageChannel(db, { ...actor, channel: "in_app", routeKey: inApp, enabled: true, currency: "NGN", estimate: 0, limit: 0 },
        new Map([[inApp, { workspaceId: actor.workspaceId, channel: "in_app" }]]));
      await approveNeoMessageTemplate(db, { ...actor, versionId, channel: "in_app", purpose, capabilityKey: "notifications",
        body: "Please replace the requested document for {{programme_name}}." });
      async function bindReminder(guest: Guest, phoneNumber: string) {
        const recipient = await createUser(db, { phoneNumber, name: "Synthetic applicant", roles: ["buyer"] });
        await inviteNeoMessageRecipient(db, { ...programme, submissionId: guest.submissionId, recipientUserId: recipient.id });
        const recipientScope = { workspaceId: actor.workspaceId, actorUserId: recipient.id };
        await bindNeoMessageRecipient(db, { ...guest, ...recipientScope });
        await setNeoMessagePreference(db, { ...recipientScope, channel: "in_app", purpose, consented: true });
        return recipientScope;
      }
      for (const [number, finish] of [[6, "applicant"], [7, "staff"], [8, "expired"], [9, "browser"]] as const) {
        const guest = finish === "expired"
          ? await saveApplicant(number, await request(replyLink((await chat("register academy")).reply)))
          : await applicant(number, true, finish === "browser" ? undefined : randomUUID());
        assert.equal((await upload(guest, uploadForm(await guest.view()))).status, 303);
        if (finish === "staff" || finish === "expired") {
          assert.equal((await upload(guest, uploadForm(await guest.view(), syntheticPdf, "supporting_letter"))).status, 303);
        }
        const originalForm = await guest.view();
        assert.equal((await request(guest.path, guest.cookie, postForm(originalForm, "submit"))).status, 303);
        const field = finish === "staff" ? "supporting_letter" : "school_letter";
        const original = await db.queryOne<{ id: string; storage_key: string; request_id: string }>(
          `SELECT revision.id, revision.storage_key, revision.request_id FROM neo_document_revisions revision
           JOIN neo_document_requests request ON request.workspace_id = revision.workspace_id AND request.id = revision.request_id
           WHERE request.submission_id = $1 AND revision.field_key = $2`, [guest.submissionId, field],
        );
        assert.ok(original);
        const doc = { ...guest, requestId: original.request_id, documentId: original.id };
        const resubmitPath = `${listPath}/${guest.submissionId}/${original.request_id}/resubmit`;
        await reviewNeoDocument(db, actor.actorUserId, { ...doc, expectedStatus: "awaiting_review", expectedReviewSequence: 0, decision: "accepted" });
        if (finish === "staff") {
          const required = await db.queryOne<{ id: string }>(
            "SELECT id FROM neo_document_revisions WHERE request_id = $1 AND field_key = 'school_letter'", [original.request_id],
          );
          assert.ok(required);
          await reviewNeoDocument(db, actor.actorUserId, { ...doc, documentId: required.id, expectedStatus: "awaiting_review",
            expectedReviewSequence: 0, decision: "accepted" });
        }
        await db.execute("UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL WHERE id = $1", [original.id]);
        await localStorage.remove(original.storage_key);
        const confirmedLoss = { documentIds: [original.id], operator: actor.actorUserId, reason: "Synthetic missing original" };
        assert.equal((await requestLegacyNeoDocumentCopies(db, localStorage, { ...actor, confirmedLoss, apply: true })).requested, 1);
        await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: guest.submissionId, to: "changes_requested" });
        assert.match(await guest.view(), /New copy needed/);
        assert.equal((await request(resubmitPath, staffCookie)).status, 404);
        await localStorage.put(original.storage_key, { data: syntheticPdf, contentType: "application/pdf" });
        assert.ok((await rescanLegacyNeoDocuments(db, { storage: localStorage, inspect: configuredDocumentScanner(scanner)! }, actor)).cleared >= 1);
        const application = async () => db.queryOne<{ status: string; answers_json: string }>(
          "SELECT status, answers_json FROM neo_programme_submissions WHERE id = $1", [guest.submissionId],
        );
        assert.equal((await application())?.status, "changes_requested");
        if (finish === "expired") {
          const supporting = await db.queryOne<{ id: string }>(
            "SELECT id FROM neo_document_revisions WHERE request_id = $1 AND field_key = 'supporting_letter'", [original.request_id],
          );
          assert.ok(supporting);
          await reviewNeoDocument(db, actor.actorUserId, { ...doc, documentId: supporting.id, expectedStatus: "awaiting_review",
            expectedReviewSequence: 0, decision: "replacement_requested" });
          assert.equal((await upload(guest, uploadForm(await guest.view(), syntheticReplacement, "supporting_letter"))).status, 303);
          const reminder = await db.queryOne<{ id: string }>(
            "SELECT id FROM neo_document_reminders WHERE revision_id = $1 AND purpose = 'missing'", [original.id],
          );
          assert.ok(reminder, "Recovery schedules a reminder if the original expires before resubmission");
          assert.equal(await getEligibleNeoDocumentReminder(db, { ...guest, reminderId: reminder.id, now: new Date().toISOString() }), undefined);
          const past = new Date(Date.now() - 1_000).toISOString();
          await db.execute("UPDATE neo_document_revisions SET valid_until = $2, retain_until = $2 WHERE id = $1", [original.id, past]);
          await db.execute("UPDATE neo_document_reminders SET due_at = $2 WHERE id = $1", [reminder.id, past]);
          const now = new Date().toISOString();
          assert.ok(await getEligibleNeoDocumentReminder(db, { ...guest, reminderId: reminder.id, now }));
          assert.equal((await readNeoDocumentCorrections(db, guest))?.canResubmit, false);
          const staff = await request(resubmitPath, staffCookie);
          assert.equal(staff.status, 200);
          const staffPage = await staff.text();
          assert.match(staffPage, /School letter<\/strong> The file expired/);
          assert.doesNotMatch(staffPage, /Confirm resubmission/);
          await purgeExpiredNeoDocuments(db, localStorage, { workspaceId: actor.workspaceId, now });
          assert.deepEqual(await db.queryOne("SELECT status FROM neo_document_revisions WHERE id = $1", [original.id]), { status: "purged" });
          assert.ok(await getEligibleNeoDocumentReminder(db, { ...guest, reminderId: reminder.id, now }));
          await db.execute(`UPDATE neo_public_access_tokens token SET expires_at = $2, status = 'expired'
            FROM neo_public_registration_starts start WHERE start.submission_id = $1
              AND token.workspace_id = start.workspace_id AND token.id IN (start.form_grant_id, start.status_grant_id)`, [guest.submissionId, past]);
          assert.equal((await request(guest.path, guest.cookie)).status, 404);
          assert.equal((await resume(guest)).status, 404);
          const recipientScope = await bindReminder(guest, phone);
          assert.equal(await sweepNeoDocumentMessages(db, { now }), 1);
          const delivery = await db.queryOne<{ outbox_id: string }>(
            "SELECT outbox_id FROM neo_application_messages WHERE submission_id = $1 AND source_id = $2", [guest.submissionId, reminder.id],
          );
          assert.ok(delivery);
          const command = await claimCommand((id) => id === delivery.outbox_id);
          await dispatchNeoApplicationMessage(db, command, undefined, undefined, isNeoProgrammeMessageSourceEligible);
          const messages = await listNeoInAppMessages(db, recipientScope);
          const resumeCommand = messages[0]?.rendered_body.match(/RESUME [a-z0-9_-]+/)?.[0];
          assert.equal(resumeCommand, "RESUME academy");
          assert.doesNotMatch((await chat(resumeCommand, "+2348014700514")).reply, /https?:\/\//);
          const first = await chat(resumeCommand);
          const freshPath = replyLink(first.reply);
          assert.equal(freshPath.split("/whatsapp")[0], guest.path);
          const reopened = await request(freshPath);
          assert.equal(reopened.status, 303, await reopened.clone().text());
          const freshCookie = cookieFrom(reopened);
          const correction = { ...guest, cookie: freshCookie, view: () => request(guest.path, freshCookie).then((response) => response.text()) };
          const expiredPage = await correction.view();
          assert.match(expiredPage, /School letter<\/strong> The file expired/);
          assert.doesNotMatch(expiredPage, /<button>Resubmit application|<button>Submit replacement/);
          assert.equal(expiredPage.match(/enctype="multipart\/form-data"/g)?.length, 1);
          assert.equal((await upload(correction, uploadForm(expiredPage, syntheticReplacement))).status, 303);
          const firstReplacement = JSON.parse((await application())!.answers_json).school_letter as string;
          assert.notEqual(firstReplacement, original.id);
          await db.execute("UPDATE neo_document_revisions SET valid_until = $2, retain_until = $2 WHERE id = $1", [firstReplacement, past]);
          await db.execute("UPDATE neo_document_reminders SET due_at = $2 WHERE revision_id = $1 AND purpose = 'missing'", [firstReplacement, past]);
          const nextReminder = await db.queryOne<{ id: string }>(
            "SELECT id FROM neo_document_reminders WHERE revision_id = $1 AND purpose = 'missing'", [firstReplacement],
          );
          assert.ok(await getEligibleNeoDocumentReminder(db, { ...guest, reminderId: nextReminder!.id, now }));
          await purgeExpiredNeoDocuments(db, localStorage, { workspaceId: actor.workspaceId, now });
          await db.execute("UPDATE outbox_commands SET created_at = $2 WHERE id = $1",
            [first.commandId, new Date(Date.now() - 11 * 60_000).toISOString()]);
          await db.execute("UPDATE neo_public_access_tokens SET expires_at = $2 WHERE scope_ref = $1 AND correction_form_grant_id IS NOT NULL",
            [guest.submissionId, past]);
          assert.equal((await request(freshPath)).status, 404);
          assert.equal((await request(guest.path, freshCookie)).status, 404);
          const secondPath = replyLink((await chat(resumeCommand)).reply);
          const second = await request(secondPath);
          assert.equal(second.status, 303);
          const secondCookie = cookieFrom(second);
          const originalGrants = await db.queryOne<{ status_grant_id: string }>(
            "SELECT status_grant_id FROM neo_public_registration_starts WHERE submission_id = $1", [guest.submissionId],
          );
          assert.ok(originalGrants);
          await revokeNeoPublicAccessToken(db, { ...actor, tokenId: originalGrants.status_grant_id });
          assert.equal((await request(guest.path, secondCookie)).status, 404);
          assert.equal((await request(secondPath)).status, 404);
          assert.doesNotMatch((await chat(resumeCommand)).reply, /https?:\/\//);
          // Restore the synthetic original grant to exercise completion on the same fixture.
          await db.execute("UPDATE neo_public_access_tokens SET status = 'expired', revoked_at = NULL, revoked_by_user_id = NULL WHERE id = $1",
            [originalGrants.status_grant_id]);
          const secondPage = await (await request(guest.path, secondCookie)).text();
          assert.match(secondPage, /School letter<\/strong> The file expired/);
          const currentDraft = await recoverNeoFormDraft(db, { ...guest, token: secondCookie.split("=")[1]!.split(".")[0]! });
          const illegal = new URLSearchParams({ csrf: csrfFor(guest.path, secondCookie), revision: String(currentDraft.revision),
            action: "submit", omitDocument: firstReplacement });
          assert.ok([400, 404].includes((await request(guest.path, secondCookie, illegal)).status), "An expired required file cannot be omitted");
          assert.equal((await application())?.status, "changes_requested");
          assert.equal((await upload(guest, uploadForm(secondPage, syntheticPdf), secondCookie)).status, 303);
          const saved = JSON.parse((await application())!.answers_json);
          assert.notEqual(saved.school_letter, firstReplacement);
          const staffReady = await (await request(resubmitPath, staffCookie)).text();
          assert.match(staffReady, /Confirm resubmission/);
          const staffChoice = new URLSearchParams({ csrf: hidden(staffReady, "csrf"), revision: hidden(staffReady, "revision"),
            omitDocument: saved.supporting_letter });
          await db.execute("UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL WHERE id = $1", [saved.supporting_letter]);
          const awaitingStaff = await (await request(resubmitPath, staffCookie)).text();
          assert.match(awaitingStaff, /Supporting letter<\/strong> The file is waiting for a check.[\s\S]*The applicant can leave it out/);
          assert.doesNotMatch(awaitingStaff, /Confirm resubmission/);
          await db.execute(`UPDATE neo_document_revisions SET scan_state = 'accepted', scan_digest = content_hash,
              valid_until = $2, retain_until = $2 WHERE id = $1`, [saved.supporting_letter, past]);
          await purgeExpiredNeoDocuments(db, localStorage, { workspaceId: actor.workspaceId, now });
          assert.deepEqual(await db.queryOne("SELECT status FROM neo_document_revisions WHERE id = $1", [saved.supporting_letter]), { status: "purged" });
          const expiredOptionalStaff = await (await request(resubmitPath, staffCookie)).text();
          assert.match(expiredOptionalStaff, /Supporting letter<\/strong> The file expired.[\s\S]*The applicant can leave it out/);
          assert.doesNotMatch(expiredOptionalStaff, /Confirm resubmission/);
          assert.equal((await request(resubmitPath, staffCookie, staffChoice)).status, 409);
          const uploaded = await (await request(guest.path, secondCookie)).text();
          assert.match(uploaded, /Submit without Supporting letter\. The file expired\./);
          assert.match(uploaded, /<button>Submit replacement<\/button>/);
          const submitForm = uploaded.match(/<form\b[^>]*>(?:(?!<\/form>)[\s\S])*name="action" value="submit"[\s\S]*?<\/form>/)?.[0];
          assert.ok(submitForm);
          assert.equal((await request(guest.path, secondCookie, postForm(submitForm, "submit"))).status, 404);
          const choice = postForm(submitForm, "submit", { omitDocument: saved.supporting_letter });
          choice.append("omitDocument", saved.school_letter);
          assert.ok([400, 404].includes((await request(guest.path, secondCookie, choice)).status), "Cannot omit the cleared required file");
          choice.delete("omitDocument");
          choice.append("omitDocument", saved.supporting_letter);
          assert.deepEqual(JSON.parse((await application())!.answers_json), saved);
          const submitted = await request(guest.path, secondCookie, choice);
          assert.equal(submitted.status, 303, await submitted.text());
          assert.equal((await request(guest.path, secondCookie, choice)).status, 303);
          assert.equal((await application())?.status, "submitted");
          const finalAnswers = JSON.parse((await application())!.answers_json);
          assert.equal(finalAnswers.supporting_letter, undefined);
          assert.equal(finalAnswers.school_letter, saved.school_letter);
          assert.deepEqual(await db.queryOne(`SELECT COUNT(*) AS count FROM neo_public_registration_starts
            WHERE workspace_id = $1 AND instance_id = $2 AND programme_grant_id = (
              SELECT programme_grant_id FROM neo_public_registration_starts WHERE submission_id = $3
            )`, [guest.workspaceId, guest.instanceId, guest.submissionId]), { count: 1 });
          assert.doesNotMatch((await chat(resumeCommand)).reply, /https?:\/\//);
          continue;
        }
        if (finish === "browser") {
          await resetRegistrationWindow();
          const recipient = await bindReminder(guest, "+2348014700515");
          const past = new Date(Date.now() - 1_000).toISOString();
          const now = new Date().toISOString();
          const expireFile = async (id: string) => {
            await db.execute("UPDATE neo_document_revisions SET valid_until = $2, retain_until = $2 WHERE id = $1", [id, past]);
            await purgeExpiredNeoDocuments(db, localStorage, { workspaceId: actor.workspaceId, now });
            const reminder = await db.queryOne<{ id: string }>(
              "UPDATE neo_document_reminders SET due_at = $2 WHERE revision_id = $1 AND purpose = 'missing' RETURNING id", [id, past],
            );
            assert.ok(reminder);
            return reminder;
          };
          await expireFile(original.id);
          assert.equal((await resume(guest)).status, 303);
          const page = await guest.view();
          assert.match(page, /School letter<\/strong> The file expired/);
          assert.equal((await upload(guest, uploadForm(page, syntheticReplacement))).status, 303);
          const replacementId = JSON.parse((await application())!.answers_json).school_letter;
          const reminder = await expireFile(replacementId);
          assert.ok(await getEligibleNeoDocumentReminder(db, { ...guest, reminderId: reminder.id, now }));
          await sweepNeoDocumentMessages(db, { now });
          const queued = await db.queryOne<{ outbox_id: string }>(
            "SELECT outbox_id FROM neo_application_messages WHERE submission_id = $1 AND source_id = $2", [guest.submissionId, reminder.id],
          );
          assert.ok(queued);
          await db.execute(`UPDATE neo_public_access_tokens token SET expires_at = $2, status = 'expired'
            FROM neo_public_registration_starts start WHERE start.submission_id = $1
              AND token.workspace_id = start.workspace_id AND token.id IN (start.form_grant_id, start.status_grant_id)`, [guest.submissionId, past]);
          assert.equal(await getEligibleNeoDocumentReminder(db, { ...guest, reminderId: reminder.id, now }), undefined,
            "Expired browser grants stop reminder eligibility");
          await dispatchNeoApplicationMessage(db, await claimCommand((id) => id === queued.outbox_id),
            undefined, undefined, isNeoProgrammeMessageSourceEligible);
          assert.deepEqual(await listNeoInAppMessages(db, recipient), []);
          assert.equal((await request(guest.path, guest.cookie)).status, 404);
          assert.equal((await resume(guest)).status, 404);
          const staff = await (await request(resubmitPath, staffCookie)).text();
          assert.match(staff, /browser registration link is unavailable.*no WhatsApp recovery link/);
          assert.doesNotMatch(staff, /Confirm resubmission/);
          assert.match(await (await request(listPath, staffCookie)).text(), /browser registration link is unavailable/);
          assert.equal((await application())?.status, "changes_requested");
          continue;
        }
        if (finish === "applicant") {
          await db.execute(
            `UPDATE neo_public_access_tokens token SET max_uses = 1, used_count = 1
             FROM neo_public_registration_starts start WHERE start.submission_id = $1
               AND token.workspace_id = start.workspace_id AND token.id = start.status_grant_id`, [guest.submissionId],
          );
          await transitionProgrammeInstanceStatus(db, { ...programme, to: "paused" });
          assert.doesNotMatch(await guest.view(), /Resubmit application/);
          assert.equal((await request(resubmitPath, staffCookie)).status, 404);
          await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
        }
        const applicantPage = await guest.view();
        assert.match(applicantPage, /original document was found[\s\S]*Resubmit application/);
        assert.doesNotMatch(applicantPage, uploadControls);
        assert.notEqual(hidden(applicantPage, "revision"), hidden(originalForm, "revision"));
        const list = await request(`${listPath}?completion=complete&limit=100`, staffCookie);
        assert.equal(list.status, 200);
        const listHtml = await list.text();
        assert.ok(listHtml.includes(resubmitPath), "Staff see the recovered application in the complete list");
        const readerList = await request(`${listPath}?completion=complete&limit=100`, readerCookie);
        assert.equal(readerList.status, 200, await readerList.clone().text());
        assert.doesNotMatch(await readerList.text(), new RegExp(resubmitPath), "Document readers without programme.manage see no resubmit link");
        assert.equal((await request(resubmitPath, readerCookie)).status, 404);
        if (finish === "applicant") {
          const submitted = await request(guest.path, guest.cookie, postForm(applicantPage, "submit"));
          assert.equal(submitted.status, 303, await submitted.text());
        } else {
          assert.equal((await request(resubmitPath)).status, 401);
          const confirmation = await request(resubmitPath, staffCookie);
          assert.equal(confirmation.status, 200);
          const html = await confirmation.text();
          const payload = new URLSearchParams({ csrf: hidden(html, "csrf"), revision: hidden(html, "revision") });
          assert.equal((await request(resubmitPath, staffCookie, new URLSearchParams({ revision: payload.get("revision")! }))).status, 403);
          const stale = new URLSearchParams(payload);
          stale.set("revision", String(Number(payload.get("revision")) - 1));
          assert.equal((await request(resubmitPath, staffCookie, stale)).status, 409);
          assert.equal((await application())?.status, "changes_requested");
          await db.execute(`UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL
            WHERE request_id = $1 AND field_key = 'school_letter'`, [original.request_id]);
          const waiting = await guest.view();
          assert.match(waiting, /School letter<\/strong> The file is waiting for a check/);
          assert.doesNotMatch(waiting, /<button>Resubmit application/);
          const staffWaiting = await (await request(resubmitPath, staffCookie)).text();
          assert.match(staffWaiting, /School letter<\/strong> The file is waiting for a check/);
          assert.doesNotMatch(staffWaiting, /Confirm resubmission/);
          assert.ok((await rescanLegacyNeoDocuments(db, { storage: localStorage, inspect: configuredDocumentScanner(scanner)! }, actor)).cleared >= 1);
          const submitted = await request(resubmitPath, staffCookie, payload);
          assert.equal(submitted.status, 303, await submitted.text());
        }
        assert.equal((await application())?.status, "submitted");
        assert.equal(JSON.parse((await application())!.answers_json)[field], original.id);
        assert.equal((await request(resubmitPath, staffCookie)).status, 404);
        await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: guest.submissionId, to: "changes_requested" });
        assert.equal(await readNeoDocumentCorrections(db, guest), undefined, "Recovery from before the latest submission is spent");
        assert.doesNotMatch(await guest.view(), /Resubmit application/);
      }
    });

    await resetRegistrationWindow();
    await t.test("a legacy draft saves both files and can choose whether to omit the pending optional file", async () => {
      const draftGuest = second;
      const supportingUpload = uploadForm(await draftGuest.view(), syntheticPdf, "supporting_letter");
      assert.equal((await upload(draftGuest, supportingUpload)).status, 303);
      const draftAnswers = async () => (await recoverNeoFormDraft(db, {
        ...draftGuest, token: draftGuest.formToken,
      })).answers.student_details as Record<string, unknown>;
      const originalIds = await draftAnswers();
      const originalPrimary = originalIds.school_letter;
      const originalSupporting = originalIds.supporting_letter;
      assert.equal(typeof originalPrimary, "string");
      assert.equal(typeof originalSupporting, "string");
      await db.execute(
        "UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL, scan_attempts = 0 WHERE id IN ($1, $2)",
        [originalPrimary, originalSupporting],
      );
      const legacyPage = await draftGuest.view();
      assert.match(legacyPage, /File check pending. You can upload a fresh copy to continue/);
      assert.match(legacyPage, uploadControls);
      const saved = await request(draftGuest.path, draftGuest.cookie, postForm(legacyPage, "save", {
        "answer.student_details.0.student_name": "Tomi Ade Updated",
        "answer.student_details.0.guardian_phone": "+2348014700102",
        "answer.student_details.0.student_identifier": "NEO-ACAD-000102",
        "answer.student_details.0.programme": "senior",
      }));
      assert.equal(saved.status, 303, await saved.text());
      assert.equal((await draftAnswers()).school_letter, originalPrimary);
      assert.equal((await draftAnswers()).supporting_letter, originalSupporting);
      assert.equal((await upload(draftGuest, uploadForm(await draftGuest.view(), syntheticReplacement))).status, 303);
      assert.notEqual((await draftAnswers()).school_letter, originalPrimary);
      assert.equal((await draftAnswers()).supporting_letter, originalSupporting);
      const ready = await draftGuest.view();
      assert.match(ready, /Submit without Supporting letter/);
      const withoutChoice = await request(draftGuest.path, draftGuest.cookie, postForm(ready, "submit"));
      assert.equal(withoutChoice.status, 400);
      assert.match(await withoutChoice.text(), /Provide a verified upload/);
      const choice = postForm(ready, "submit");
      choice.append("omitDocument", String(originalSupporting));
      await db.execute("UPDATE neo_document_revisions SET scan_state = 'accepted', scan_digest = content_hash WHERE id = $1", [originalSupporting]);
      const stale = await request(draftGuest.path, draftGuest.cookie, choice);
      assert.equal(stale.status, 400);
      assert.equal((await draftAnswers()).supporting_letter, originalSupporting);
      const cleanOptional = await draftGuest.view();
      assert.doesNotMatch(cleanOptional, /Submit without Supporting letter/);
      const forged = postForm(cleanOptional, "submit");
      forged.append("omitDocument", String(originalSupporting));
      assert.equal((await request(draftGuest.path, draftGuest.cookie, forged)).status, 400);
      await db.execute("UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL WHERE id = $1", [originalSupporting]);
      await db.execute("UPDATE neo_document_revisions SET status = 'rejected' WHERE id = $1", [originalSupporting]);
      const rejectedOptional = await draftGuest.view();
      assert.match(rejectedOptional, /Submit without Supporting letter\. Staff rejected this file\./);
      assert.doesNotMatch(rejectedOptional, /Supporting letter\. This file has not cleared its check/);
      const submitted = await request(draftGuest.path, draftGuest.cookie, choice);
      assert.equal(submitted.status, 303, await submitted.text());
      const stored = await db.queryOne<{ answers_json: string }>("SELECT answers_json FROM neo_programme_submissions WHERE id = $1", [draftGuest.submissionId]);
      assert.equal(JSON.parse(stored!.answers_json).supporting_letter, undefined);
    });
  } finally {
    await stopDraftScanner();
  }
});
