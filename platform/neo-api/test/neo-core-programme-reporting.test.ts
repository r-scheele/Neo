import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { createAppServer } from "../src/entry/dev-server";
import { webResponseForRequest } from "../src/entry/web";
import { createHomesMobileSession, HOMES_MOBILE_DEFAULT_TENANT_ID, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { assertNeoCoreDataClassificationCovers } from "../src/neo-core/data-classification";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, revokeNeoWorkspaceMember } from "../src/neo-core/membership";
import { exportNeoProgrammeReport, neoReportCsv, summarizeNeoReport } from "../src/neo-core/programme-report-output";
import {
  cancelNeoMonthlyReport, listNeoReportDeliveries, readNeoReportDelivery, scheduleNeoMonthlyReport, withNeoMonthlyReportOutbox,
} from "../src/neo-core/programme-report-schedules";
import { listNeoReportProgrammes, readNeoProgrammeReport, type NeoReportActor } from "../src/neo-core/programme-reporting";
import { closeNeoProgrammeFromScheduledAction, createProgrammeInstance } from "../src/neo-core/programme-runtime";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, enqueueOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { assertNeoPageBudget, assertNeoWireBudget } from "./neo-core-web-budget-fixture";

const JAN = "2026-01-01T00:00:00.000Z";
const JAN_END = "2026-01-31T23:59:59.999Z";
const FEB = "2026-02-01T00:00:00.000Z";
const FEB_MID = "2026-02-15T00:00:00.000Z";
const MAR = "2026-03-01T00:00:00.000Z";
const SECRET = "redaction-fixture-2026@example.test";

async function owner(db: AppDatabase, phone: string) {
  const user = await createUser(db, { phoneNumber: phone, name: "Programme owner", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Programme office", environment: "test", now: JAN });
  return { actorUserId: user.id, workspaceId: workspace.id };
}

async function programme(db: AppDatabase, actor: NeoReportActor, key: string, name: string) {
  const draft = await createNeoApplicationDraft(db, { ...actor, key, name, definition: NEO_FOOTBALL_COMPETITION_EXAMPLE, now: JAN });
  const preview = await previewNeoApplicationDefinition(db, { ...actor, definitionId: draft.id });
  const definition = await publishNeoApplicationDefinition(db, { ...actor, definitionId: draft.id, expectedDigest: preview.digestSha256, now: JAN });
  return await createProgrammeInstance(db, { ...actor, definitionId: draft.id, versionId: definition.version.id, key, name, now: JAN });
}

async function invite(db: AppDatabase, actor: NeoReportActor, phone: string, roleKey: string, definitionId: string) {
  const user = await createUser(db, { phoneNumber: phone, name: "Programme staff", roles: ["buyer"] });
  const invitation = await createNeoWorkspaceInvitation(db, { ...actor, invitedPhoneNumber: phone, roleKey,
    scopes: [{ type: "application", ref: definitionId }], expiresAt: "2026-01-15T00:00:00.000Z", now: JAN });
  const member = await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token: invitation.token, now: JAN });
  return { actor: { actorUserId: user.id, workspaceId: actor.workspaceId }, member, phone };
}

async function submission(db: AppDatabase, actor: NeoReportActor, instanceId: string, decidedAt: string | null) {
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_programme_submissions
    (id, workspace_id, instance_id, kind, record_key, answers_json, status, submitted_at, decided_at, created_by_user_id, created_at, updated_at)
    VALUES ($1,$2,$3,'application','team',$4,'approved',$5,$6,$7,$5,$5)`,
  [id, actor.workspaceId, instanceId, JSON.stringify({ email: SECRET }), JAN, decidedAt, actor.actorUserId]);
  return id;
}

async function paymentEvent(
  db: AppDatabase, scope: string[], amount: number, currency: string, status: string, at: string,
) {
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_programme_payment_events
    (id, workspace_id, instance_id, submission_id, provider_event_key, status, amount_minor_units, currency, occurred_at, recorded_at)
    VALUES ($1,$2,$3,$4,$1,$5,$6,$7,$8,$8)`, [id, ...scope, status, amount, currency, at]);
  return id;
}

async function capture(db: AppDatabase, scope: string[], amount: number, currency: string, at: string, allocated = true) {
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_programme_payment_intents
    (id, workspace_id, instance_id, submission_id, rule_key, operation_key, provider, provider_reference, amount_minor_units, currency, status, expires_at, created_at)
    VALUES ($1,$2,$3,$4,'team_fee',$1,'synthetic',$1,$5,$6,'confirmed',$7,$8)`, [id, ...scope, amount, currency, MAR, JAN]);
  const event = allocated ? await paymentEvent(db, scope, amount, currency, "verified", at) : null;
  await db.execute(`INSERT INTO neo_programme_payment_receipts
    (intent_id, workspace_id, instance_id, submission_id, provider, provider_event_id, provider_transaction_id, amount_minor_units, currency,
      disposition, allocated_event_id, confirmed_at, recorded_at)
    VALUES ($1,$2,$3,$4,'synthetic',$1,$1,$5,$6,$7,$8,$9,$9)`,
  [id, ...scope, amount, currency, allocated ? "allocated" : "reconcile_amount", event, at]);
  return id;
}

async function refund(db: AppDatabase, scope: string[], intent: string, amount: number, allocated: boolean) {
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_programme_payment_refunds
    (intent_id, workspace_id, instance_id, submission_id, provider, provider_case_reference, provider_transaction_id, matched_transaction,
     amount_minor_units, currency, recorded_at)
    VALUES ($1,$2,$3,$4,'synthetic',$5,$1,$6,$7,'NGN',$8)`, [intent, ...scope, id, allocated, amount, JAN_END]);
  if (!allocated) return;
  const event = await paymentEvent(db, scope, amount, "NGN", "refunded", FEB);
  await db.execute(`INSERT INTO neo_programme_payment_refund_allocations
     (workspace_id, instance_id, submission_id, provider, provider_case_reference, allocation_event_id)
     VALUES ($1,$2,$3,'synthetic',$4,$5)`, [...scope, id, event]);
}

const env = {
  APP_ENV: "test" as const, APP_URL: "http://127.0.0.1:9360", AUTH_SESSION_SECRET: "report-fixture-secret-for-tests-only",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
};

const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
let db: AppDatabase;
before(async () => {
  db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(db);
  const tables = await db.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND left(tablename, 4) = 'neo_'",
  );
  assertNeoCoreDataClassificationCovers(tables.map(({ tablename }) => tablename));
});
after(async () => { await db?.close(); });

test("compares programme months against allocated payment movements and scoped source counts", async () => {
  const actor = await owner(db, "+2348016000001");
  const first = await programme(db, actor, "league", '  =League <North> "A"');
  const second = await programme(db, actor, "academy", "Community Academy");
  const other = await owner(db, "+2348016000002");
  const foreign = await programme(db, other, "foreign", "Private other workspace");
  const staff = await invite(db, actor, "+2348016000003", "reviewer", first.definitionId);
  const firstApplication = await submission(db, actor, first.id, JAN_END);
  await submission(db, actor, first.id, FEB);
  await submission(db, actor, first.id, null);
  const foreignApplication = await submission(db, other, foreign.id, FEB);
  const scope = [actor.workspaceId, first.id, firstApplication];
  const receipt = await capture(db, scope, 10_000, "NGN", JAN_END);
  await refund(db, scope, receipt, 2_000, true);
  await refund(db, scope, receipt, 900, false);
  await capture(db, scope, 250, "USD", FEB);
  await capture(db, scope, 700, "USD", FEB, false);
  await capture(db, scope, 99, "EUR", FEB, false);
  await paymentEvent(db, scope, 999_999, "NGN", "verified", JAN);
  await capture(db, [other.workspaceId, foreign.id, foreignApplication], 999_999, "USD", FEB);
  await db.execute(`INSERT INTO neo_records (id, workspace_id, instance_id, record_type, data_json, created_by_user_id, updated_by_user_id, created_at, updated_at)
    VALUES ($1,$2,$3,'team',$4,$5,$5,$6,$6)`, [randomUUID(), actor.workspaceId, first.id, JSON.stringify({ private: SECRET }), actor.actorUserId, JAN_END]);

  const selection = { instanceIds: [first.id, second.id], metrics: ["revenue", "completion", "records"] };
  const input = { selection, fromMonth: "2026-01", throughMonth: "2026-02" };
  const report = await readNeoProgrammeReport(db, actor, input, FEB_MID);
  assert.deepEqual(report.months.map(({ before, inProgress }) => [before, inProgress]), [[FEB, false], [FEB_MID, true]]);
  const league = report.rows.filter((row) => row.instanceId === first.id);
  assert.deepEqual(league.map(({ completion }) => completion?.approvedApplications), [1, 1]);
  assert.deepEqual(league[0]?.records, [{ recordType: "team", activeCreated: 1 }]);
  assert.deepEqual(league[0]?.revenue, [{ currency: "NGN", grossMinor: "10000", refundedMinor: "0", netMinor: "10000",
    captures: 1, refunds: 0, unallocatedReceipts: 0, unlinkedRefunds: 1, legacyEvents: 1 }]);
  assert.deepEqual(league[1]?.revenue?.map((row) => [row.currency, row.netMinor, row.unallocatedReceipts]), [["EUR", null, 1], ["NGN", "-2000", 0], ["USD", "250", 1]]);
  assert.deepEqual(report.undatedApprovals.map(({ count }) => count), [1]);
  assert.deepEqual(report.rows.find((row) => row.instanceId === second.id)?.revenue, []);
  assert.doesNotMatch(JSON.stringify(report), /redaction-fixture|Private other workspace|999999|provider_transaction/i);
  assert.match(summarizeNeoReport(report), /net -2000 NGN minor units/);
  assert.match(neoReportCsv(report), /"'=League <North> ""A"""/);
  assert.match(neoReportCsv(report), /"-2000"/);
  assert.match(neoReportCsv(report), /No allocated payment evidence/);
  assert.equal(await exportNeoProgrammeReport(db, actor, report, "csv"), neoReportCsv(report));
  await assert.rejects(exportNeoProgrammeReport(db, actor, report, "pdf"), { code: "format_unavailable" });
  assert.equal(String(await exportNeoProgrammeReport(db, actor, report, "pdf", async (data) => {
    assert.equal(data.rows.length, 4);
    return Buffer.from("%PDF-fixture");
  })), "%PDF-fixture");

  const staffInput = { ...input, selection: { instanceIds: [first.id], metrics: ["completion"] } };
  assert.deepEqual((await listNeoReportProgrammes(db, staff.actor)).options.map((option) => option.id), [first.id]);
  const completion = await readNeoProgrammeReport(db, staff.actor, staffInput, FEB_MID);
  assert.equal(completion.rows.length, 2);
  await assert.rejects(exportNeoProgrammeReport(db, staff.actor, completion, "csv"), { code: "forbidden" });
  for (const selection of [
    { instanceIds: [first.id], metrics: ["revenue"] },
    { instanceIds: [first.id], metrics: ["records"] },
    { instanceIds: [first.id, second.id], metrics: ["completion"] },
  ]) await assert.rejects(readNeoProgrammeReport(db, staff.actor, { ...input, selection }, FEB_MID), { code: "forbidden" });
  await assert.rejects(readNeoProgrammeReport(db, actor, { ...input, selection: { ...selection, instanceIds: [foreign.id] } }, FEB_MID), { code: "not_found" });
  await assert.rejects(readNeoProgrammeReport(db, actor, { ...input, selection: { ...selection, rawColumns: ["email"] } }, FEB_MID), { code: "invalid_report" });

  const participant = await getOrCreateHomesParticipant(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, phoneNumber: staff.phone });
  const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: staff.phone, platform: "web" });
  const cookie = homesMobileSessionCookie(session.token).split(";")[0];
  const endpoint = `/workspace/reports/${actor.workspaceId}`;
  const query = `programme=${first.id}&metric=completion&from=2026-01&through=2026-02`;
  assert.equal((await webResponseForRequest(db, env, "GET", `${endpoint}?${query}`))?.status, 401);
  const page = await webResponseForRequest(db, env, "GET", `${endpoint}?${query}`, undefined, { cookie });
  assert.equal(page?.status, 200);
  assert.equal(page.headers?.["Cache-Control"], "private, no-store");
  assert.match(String(page.body), /League &lt;North&gt; &quot;A&quot;/);
  assertNeoPageBudget(String(page.body), 10_000, 3_500);
  assert.equal(page.compress, true);
  await assertNeoWireBudget(createAppServer({ db, env: { ...env, PROCESS_ROLE: "web" } }),
    `${endpoint}?${query}`, cookie!, 3_500, /Report results/);
  assert.match(String(page.body), /<meter/);
  assert.doesNotMatch(String(page.body), /Community Academy|redaction-fixture|Download CSV|Schedule monthly report/);
  assert.equal((await webResponseForRequest(db, env, "GET", `${endpoint}?${query}&format=csv`, undefined, { cookie }))?.status, 404);
  assert.equal((await webResponseForRequest(db, env, "POST", `${endpoint}/schedules`, query,
    { cookie, contentType: "application/x-www-form-urlencoded" }))?.status, 403);
  const ownerPhone = "+2348016000001";
  const ownerParticipant = await getOrCreateHomesParticipant(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, phoneNumber: ownerPhone });
  const ownerSession = await createHomesMobileSession(db, { participantId: ownerParticipant.id, canonicalPhone: ownerPhone, platform: "web" });
  const ownerCookie = homesMobileSessionCookie(ownerSession.token).split(";")[0];
  const programmePath = `/programmes/${actor.workspaceId}/${first.id}/${NEO_FOOTBALL_COMPETITION_EXAMPLE.pages[0]!.key}`;
  await createMerchant(db, { ownerUserId: actor.actorUserId, businessName: "Programme office",
    category: "Sports", whatsappNumber: ownerPhone });
  const sellerChallenge = await createSellerAuthChallenge(db, ownerPhone);
  const sellerSession = await verifySellerAuthChallenge(db, sellerChallenge.token);
  const sellerCookie = sellerSessionCookie(sellerSession, env.AUTH_SESSION_SECRET).split(";")[0];
  for (const [surface, accepted, rejected] of [
    ["workspace", ownerCookie, sellerCookie], ["seller", sellerCookie, ownerCookie],
  ] as const) {
    for (const path of [`/${surface}${programmePath}`, `/${surface}/reports/${actor.workspaceId}?${query}`]) {
      const authenticated = await webResponseForRequest(db, env, "GET", path, undefined, { cookie: `other=fixture; ${accepted}` });
      assert.equal(authenticated?.status, 200, path);
      assert.equal((await webResponseForRequest(db, env, "GET", path, undefined, { cookie: rejected }))?.status, 401, path);
    }
  }

  const ownerPage = await webResponseForRequest(db, env, "GET", `${endpoint}?${query}`, undefined, { cookie: ownerCookie });
  await db.execute("UPDATE neo_workspaces SET locale = 'ha-NG' WHERE id = $1", [actor.workspaceId]);
  const revenuePage = await webResponseForRequest(db, {
    ...env, NEO_PUBLIC_REGISTRATION_COPY: JSON.stringify({ draftHausaWorkspaces: [actor.workspaceId] }),
  }, "GET", `${endpoint}?${query}&metric=revenue`, undefined, { cookie: ownerCookie });
  assert.equal(revenuePage?.headers?.["Content-Language"], "ha-NG");
  assert.match(String(revenuePage?.body), /Rahotannin shiri/);
  assert.match(String(revenuePage?.body), /<span lang="en" dir="ltr">Scheduled reports<\/span>/);
  assert.match(String(revenuePage?.body), /aria-label="Report data"/);
  assert.match(String(revenuePage?.body), /NGN\s+100\.00/);
  assert.doesNotMatch(String(revenuePage?.body), /10000 net minor units/);
  await db.execute("UPDATE neo_workspaces SET locale = 'en-NG' WHERE id = $1", [actor.workspaceId]);
  const csrf = String(ownerPage?.body).match(/name="csrf" value="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(csrf);
  const sellerEndpoint = `/seller/reports/${actor.workspaceId}`;
  const sellerPage = await webResponseForRequest(db, env, "GET", `${sellerEndpoint}?${query}`, undefined, { cookie: sellerCookie });
  const sellerCsrf = String(sellerPage?.body).match(/name="csrf" value="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(sellerCsrf);
  const sellerRequest = { cookie: sellerCookie, contentType: "application/x-www-form-urlencoded" };
  assert.equal((await webResponseForRequest(db, env, "POST", `${sellerEndpoint}/schedules`,
    `${query}&csrf=${csrf}`, sellerRequest))?.status, 403);
  assert.equal((await webResponseForRequest(db, env, "POST", `${sellerEndpoint}/schedules`,
    `${query}&csrf=${sellerCsrf}`, sellerRequest))?.status, 303);
  const attachment = await webResponseForRequest(db, env, "GET", `${endpoint}?${query}&format=csv`, undefined, { cookie: ownerCookie });
  assert.equal(attachment?.headers?.["Content-Disposition"], 'attachment; filename="programme-report.csv"');
  const created = await webResponseForRequest(db, env, "POST", `${endpoint}/schedules`, `${query}&csrf=${csrf}`,
    { cookie: ownerCookie, contentType: "application/x-www-form-urlencoded" });
  assert.equal(created?.status, 303);
  const inbox = await webResponseForRequest(db, env, "GET", created.headers?.Location, undefined, { cookie: ownerCookie });
  assert.match(String(inbox?.body), /Stop schedule/);

});

test("monthly inbox recovers its lease and keeps snapshots private after membership changes", async () => {
  let worker: AppDatabase | undefined;
  try {
    worker = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const actor = await owner(db, "+2348016000011");
    const first = await programme(db, actor, "league", "City League");
    const staff = await invite(db, actor, "+2348016000012", "branch_manager", first.definitionId);
    const someoneElse = await invite(db, actor, "+2348016000013", "branch_manager", first.definitionId);
    const input = { instanceIds: [first.id], metrics: ["completion"] };
    await submission(db, actor, first.id, JAN);
    const results = await Promise.all([db, worker].map((connection) => scheduleNeoMonthlyReport(connection, staff.actor, input, JAN)));
    assert.equal(results.filter(({ created }) => created).length, 1);
    const id = results[0]!.id;
    assert.equal(results[1]?.id, id);
    const handlers = {
      inbox: () => undefined,
      outbox: () => { throw new Error("Report must run in the transactional scheduled worker."); },
      scheduledOutbox: withNeoMonthlyReportOutbox(buildNeoScheduledOutboxHandler({ closeProgramme: closeNeoProgrammeFromScheduledAction })),
    };
    assert.equal((await runDurableWorkerOnce(db, handlers, { now: JAN_END })).outbox, undefined);
    const claimed = await claimNextOutboxCommand(db, "interrupted", { now: FEB, leaseMs: 1, includeScheduledActions: true });
    assert.equal(claimed?.aggregateId, id);
    const recovery = await Promise.all([db, worker].map((connection) => runDurableWorkerOnce(connection, handlers, { now: "2026-02-01T00:00:00.002Z" })));
    assert.equal(recovery.filter(({ outbox }) => outbox?.status === "completed").length, 1);
    assert.deepEqual((await listNeoReportDeliveries(db, staff.actor)).map(({ month, status }) => [month, status]), [["2026-02", "pending"], ["2026-01", "delivered"]]);
    const snapshot = await readNeoReportDelivery(db, staff.actor, id, "2026-01");
    assert.equal(snapshot.rows[0]?.completion?.approvedApplications, 1);
    await submission(db, actor, first.id, JAN_END);
    assert.equal((await readNeoReportDelivery(db, staff.actor, id, "2026-01")).rows[0]?.completion?.approvedApplications, 1);
    await assert.rejects(readNeoReportDelivery(db, someoneElse.actor, id, "2026-01"), { code: "not_found" });
    await assert.rejects(cancelNeoMonthlyReport(db, someoneElse.actor, id, FEB), { code: "not_found" });
    await revokeNeoWorkspaceMember(db, { ...actor, memberId: staff.member.member.id, now: FEB_MID });
    await assert.rejects(readNeoReportDelivery(db, staff.actor, id, "2026-01"), { code: "forbidden" });
    assert.deepEqual(await listNeoReportDeliveries(db, staff.actor), []);
    const stopped = await runDurableWorkerOnce(worker, handlers, { now: MAR });
    assert.deepEqual(stopped.outbox?.response, { outcome: "access_revoked" });
    const deliveries = await db.query("SELECT month, status FROM neo_report_deliveries WHERE schedule_id = $1 ORDER BY month", [id]);
    assert.deepEqual(deliveries, [{ month: "2026-01", status: "delivered" }, { month: "2026-02", status: "access_revoked" }]);
    assert.equal((await db.queryOne<{ count: number }>(
      "SELECT count(*)::int AS count FROM neo_workspace_audit_events WHERE subject_id = $1 AND action = 'neo.report.delivered'", [id],
    ))?.count, 1);

    const active = await scheduleNeoMonthlyReport(db, actor, input, MAR);
    await cancelNeoMonthlyReport(db, actor, active.id, MAR);
    const replacement = await scheduleNeoMonthlyReport(db, actor, input, MAR);
    assert.notEqual(replacement.id, active.id);
    assert.deepEqual((await listNeoReportDeliveries(db, actor)).map((entry) => entry.status).sort(), ["cancelled", "pending"]);
  } finally {
    await worker?.close();
  }
});

test("a permanent report failure preserves its audit and delivers the next month without releasing unrelated work", async () => {
  const actor = await owner(db, "+2348016000021");
  const first = await programme(db, actor, "league", "City League");
  await submission(db, actor, first.id, FEB_MID);
  const { id } = await scheduleNeoMonthlyReport(db, actor, { instanceIds: [first.id], metrics: ["completion"] }, JAN);
  for (const [index, key] of ["first", "second"].entries()) {
    await enqueueOutboxCommand(db, {
      tenantId: actor.workspaceId, domain: "neo_core", commandType: "synthetic_unrelated",
      aggregateType: "synthetic_unrelated", aggregateId: id, payload: {}, provider: "internal",
      orderingSequence: index, idempotencyKey: `unrelated:${id}:${key}`, now: JAN_END, notBefore: FEB,
    });
  }
  const scheduled = withNeoMonthlyReportOutbox(buildNeoScheduledOutboxHandler({ closeProgramme: closeNeoProgrammeFromScheduledAction }));
  const handlers = {
    inbox: () => undefined,
    outbox: () => { throw new Error("Synthetic permanent unrelated failure"); },
    scheduledOutbox: {
      ...scheduled,
      async execute(...args: Parameters<typeof scheduled.execute>) {
        const result = await scheduled.execute(...args);
        if (args[2] === FEB) throw new Error("Synthetic permanent report failure");
        return result;
      },
    },
  };
  const failed = await runDurableWorkerOnce(db, handlers, { now: FEB });
  assert.equal(failed.outbox?.aggregateType, "neo_report_schedule");
  assert.equal(failed.outbox?.status, "dead_letter");
  assert.equal(failed.outbox.reconciliationStatus, "failed");
  assert.deepEqual((await listNeoReportDeliveries(db, actor)).map(({ month, status }) => [month, status]), [
    ["2026-02", "pending"], ["2026-01", "failed"],
  ]);
  await assert.rejects(readNeoReportDelivery(db, actor, id, "2026-01"), { code: "not_found" });

  const unrelatedFailure = await runDurableWorkerOnce(db, handlers, { now: FEB });
  assert.equal(unrelatedFailure.outbox?.idempotencyKey, `unrelated:${id}:first`);
  assert.equal(unrelatedFailure.outbox?.status, "dead_letter");
  assert.equal(unrelatedFailure.outbox.reconciliationStatus, "none");
  assert.equal((await runDurableWorkerOnce(db, handlers, { now: FEB })).outbox, undefined);

  const delivered = await runDurableWorkerOnce(db, handlers, { now: MAR });
  assert.deepEqual(delivered.outbox?.response, { outcome: "delivered" });
  assert.equal((await readNeoReportDelivery(db, actor, id, "2026-02")).rows[0]?.completion?.approvedApplications, 1);
  assert.equal((await runDurableWorkerOnce(db, handlers, { now: MAR })).outbox, undefined);
  assert.deepEqual(await db.query("SELECT month, status FROM neo_report_deliveries WHERE schedule_id = $1 ORDER BY month", [id]), [
    { month: "2026-01", status: "failed" }, { month: "2026-02", status: "delivered" }, { month: "2026-03", status: "pending" },
  ]);
  assert.deepEqual(await db.query(
    `SELECT action, metadata_json::jsonb->>'month' AS month FROM neo_workspace_audit_events
     WHERE subject_id = $1 AND action IN ('neo.report.failed', 'neo.report.delivered') ORDER BY month`, [id],
  ), [{ action: "neo.report.failed", month: "2026-01" }, { action: "neo.report.delivered", month: "2026-02" }]);
  assert.deepEqual(await db.query(
    "SELECT status FROM outbox_commands WHERE aggregate_type = 'synthetic_unrelated' AND aggregate_id = $1 ORDER BY ordering_sequence", [id],
  ), [{ status: "dead_letter" }, { status: "pending" }]);
});

test("the recipient can stop any of 52 active schedules even when history sorts ahead", async () => {
  const phone = "+2348016000031";
  const actor = await owner(db, phone);
  const programmes = [];
  for (let index = 1; index <= 6; index++) {
    programmes.push(await programme(db, actor, `programme-${index}`, `Community League ${index}`));
  }
  const ids: string[] = [];
  for (let mask = 1; mask <= 52; mask++) {
    const instanceIds = programmes.filter((_, index) => mask & (1 << index)).map(({ id }) => id);
    const input = { instanceIds, metrics: ["completion"] };
    const history = await scheduleNeoMonthlyReport(db, actor, input, FEB);
    await cancelNeoMonthlyReport(db, actor, history.id, FEB);
    const active = await scheduleNeoMonthlyReport(db, actor, input, JAN);
    ids.push(active.id);
  }

  const input = { instanceIds: [programmes[0]!.id], metrics: ["completion"] };
  const staff = await invite(db, actor, "+2348016000032", "branch_manager", programmes[0]!.definitionId);
  const foreign = await scheduleNeoMonthlyReport(db, staff.actor, input, JAN);
  await revokeNeoWorkspaceMember(db, { ...actor, memberId: staff.member.member.id, now: JAN_END });
  assert.deepEqual(await listNeoReportDeliveries(db, staff.actor), []);

  const participant = await getOrCreateHomesParticipant(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, phoneNumber: phone });
  const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phone, platform: "web" });
  const cookie = homesMobileSessionCookie(session.token).split(";")[0];
  const path = `/workspace/reports/${actor.workspaceId}/schedules`;
  const getInbox = async () => {
    const page = await webResponseForRequest(db, env, "GET", path, undefined, { cookie });
    assert.equal(page?.status, 200);
    return String(page.body);
  };
  const controls = (body: string) => [...body.matchAll(/name="cancel" value="([^"]+)"/g)].map((match) => match[1]!);
  const inbox = await getInbox();
  const before = controls(inbox);
  assert.deepEqual([...before].sort(), ids.sort());
  assert.doesNotMatch(inbox, new RegExp(foreign.id));
  const csrf = inbox.match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(csrf);
  const request = { cookie, contentType: "application/x-www-form-urlencoded" };
  const last = before[51]!;
  assert.equal((await webResponseForRequest(db, env, "POST", path, `cancel=${foreign.id}&csrf=${csrf}`, request))?.status, 404);
  assert.equal((await webResponseForRequest(db, env, "POST", path, `cancel=${last}&csrf=${csrf}`, request))?.status, 303);
  assert.deepEqual(controls(await getInbox()), before.slice(0, -1));
});
