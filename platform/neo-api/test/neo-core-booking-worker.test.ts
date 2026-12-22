import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { bookingRules, type NeoBookingRules } from "../src/neo-core/booking-availability";
import { changeNeoBooking, changeNeoBookingWaitlist, confirmNeoBookingPayment, createNeoBookingSchedule, reserveNeoBooking } from "../src/neo-core/bookings";
import {
  createNeoProgrammeSandboxPaystackProvider, getNeoProgrammePaymentPlan, receiveNeoProgrammePaymentWebhook,
  reserveNeoProgrammePayment, startNeoProgrammeSandboxCheckout,
} from "../src/neo-core/programme-payment-intents";
import { listNeoWorkspaceAuditEvents } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import {
  mockProgrammePaystack, programmeSandboxSecret, publicProgrammePaymentServer, sandboxUrl, seedPublicProgrammePayment, signedProgrammeCapture,
} from "./neo-core-public-payment-fixture";

const origin = "http://127.0.0.1:9459";
const sessionSecret = "synthetic-booking-session-secret";
const bookingRule = { key: "consultation", label: "Consultation", schedule: "one_off", purpose: "booking", amountMinorUnits: 5_000_000 } as const;

// This fixture rebinds the same port. Do not pool sockets across server shutdowns.
function fetchBooking(url: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set("connection", "close");
  return fetch(url, { ...init, headers });
}

async function startServer(db: AppDatabase, role: "web" | "worker") {
  const server = publicProgrammePaymentServer(db, { PROCESS_ROLE: role, APP_URL: origin, AUTH_SESSION_SECRET: sessionSecret });
  try {
    server.listen(9459, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function signIn(db: AppDatabase, userId: string, phoneNumber: string) {
  const address = await createAddress(db, {
    userId, recipientName: "Booking Lead", phoneNumber, line1: "Appointment Studio", city: "Abuja", state: "FCT",
  });
  await createMerchant(db, {
    ownerUserId: userId, pickupAddressId: address.id, whatsappNumber: phoneNumber, businessName: "Appointment Studio",
    category: "services", status: "active", verificationStatus: "verified", kycLevel: "basic",
  });
  const challenge = await createSellerAuthChallenge(db, phoneNumber);
  return sellerSessionCookie(await verifySellerAuthChallenge(db, challenge.token), sessionSecret).split(";")[0]!;
}

const day = 86_400_000;
function scheduleFixture() {
  const tomorrow = new Date(Date.now() + day);
  tomorrow.setUTCHours(12, 0, 0, 0);
  return {
    rules: {
      timeZone: "UTC", durationMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, capacity: 1,
      windows: [{ day: tomorrow.getUTCDay(), opens: "09:00", closes: "17:00" }], blackoutDates: [],
    },
    slot: (index: number) => new Date(tomorrow.getTime() + index * 1_800_000).toISOString(),
  };
}

function signedCapture(intent: { id: string; providerReference: string; amountMinorUnits: number; currency: string }, id: number) {
  return signedProgrammeCapture({
    id: intent.id, provider_reference: intent.providerReference, amount_minor_units: intent.amountMinorUnits, currency: intent.currency,
  }, id);
}

function signedRefund(reference: string, transactionId: number, amount: number, currency: string) {
  const body = JSON.stringify({ event: "refund.processed", data: {
    transaction: { id: transactionId, reference }, refund_reference: `booking-refund-${transactionId}`,
    refund_amount: amount, currency,
  } });
  return { body, signature: createHmac("sha512", programmeSandboxSecret).update(body).digest("hex") };
}

test("the seller HTTP route applies only canonical verified sandbox receipts to active bookings", async (t) => {
  const db = openTestDatabase();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await db.close();
    }
  });
  await runMigrations(db);
  const materialsRule = { key: "materials", label: "Materials", schedule: "one_off", amountMinorUnits: bookingRule.amountMinorUnits } as const;
  const { actor, applicant, programme, other } = await seedPublicProgrammePayment(db, (definition) => {
    definition.capacity.maxRecords = 2;
    definition.payments.rules.push(bookingRule, materialsRule);
  });
  const placed = await applicant(1, true);
  const paymentScope = { ...programme, submissionId: placed.submissionId };
  const refundApplicant = await applicant(2, true);
  const cookie = await signIn(db, actor.actorUserId, "+2348014700062");
  const outsider = await createUser(db, { phoneNumber: "+2348015900004", name: "Other Seller", roles: ["merchant_owner"] });
  const outsiderCookie = await signIn(db, outsider.id, outsider.phoneNumber);
  const otherWorkspace = await createNeoWorkspace(db, { actorUserId: outsider.id, name: "Other Studio", environment: "test" });
  const { rules, slot } = scheduleFixture();
  const payment = {
    amountMinorUnits: bookingRule.amountMinorUnits, currency: "NGN", holdMinutes: 10,
    programmeRule: { instanceId: programme.instanceId, ruleKey: bookingRule.key },
  };
  const { scheduleId } = await createNeoBookingSchedule(db, { ...actor, name: "Consultations", rules: { ...rules, payment } });
  await assert.rejects(createNeoBookingSchedule(db, {
    ...actor, name: "Consultations in USD", rules: { ...rules, payment: { ...payment, currency: "USD" } },
  }), { code: "invalid_input" });
  const scope = { ...actor, scheduleId };
  const otherScope = { workspaceId: otherWorkspace.id, actorUserId: outsider.id };
  async function legacySchedule(owner: typeof actor, name: string, legacyPayment: NonNullable<NeoBookingRules["payment"]>) {
    const legacyRules = { ...rules, payment: legacyPayment };
    await assert.rejects(createNeoBookingSchedule(db, { ...owner, name, rules: legacyRules }), { code: "invalid_input" });
    const scheduleId = randomUUID();
    // Older schedules can still contain bindings that schedule creation now rejects.
    await db.execute("INSERT INTO neo_booking_schedules (workspace_id, id, name, rules_json) VALUES ($1, $2, $3, $4)",
      [owner.workspaceId, scheduleId, name, JSON.stringify(bookingRules(legacyRules))]);
    return { ...owner, scheduleId };
  }
  const otherSchedule = await legacySchedule(otherScope, "Other workspace consultation", payment);
  const otherInstanceSchedule = { ...actor, ...await createNeoBookingSchedule(db, {
    ...actor, name: "Other intake consultations",
    rules: { ...rules, payment: { ...payment, programmeRule: { ...payment.programmeRule, instanceId: other.id } } },
  }) };
  const otherInstanceHold = await reserveNeoBooking(db, {
    ...otherInstanceSchedule, startsAt: slot(0), requestKey: "other-intake-hold", customerKey: placed.submissionId,
  });
  async function hold(index: number, customerKey = placed.submissionId, now?: string) {
    return reserveNeoBooking(db, { ...scope, startsAt: slot(index), requestKey: `hold-${index}`, customerKey, now });
  }
  const booking = await hold(0);
  const secondBooking = await hold(1);
  const otherCustomer = await hold(2, "different-customer");
  const elapsedHold = await hold(3, placed.submissionId, new Date(Date.now() - 3_600_000).toISOString());
  const refundHold = await hold(4, refundApplicant.submissionId);
  const materialsSchedule = await legacySchedule(actor, "Misconfigured materials schedule", {
    ...payment, programmeRule: { ...payment.programmeRule, ruleKey: materialsRule.key },
  });
  const materialsHold = await reserveNeoBooking(db, {
    ...materialsSchedule, startsAt: slot(0), requestKey: "materials-hold", customerKey: placed.submissionId,
  });
  const wrongAmountSchedule = await legacySchedule(actor, "Extended consultations", { ...payment, amountMinorUnits: 6_000_000 });
  const wrongAmount = await reserveNeoBooking(db, {
    ...wrongAmountSchedule, startsAt: slot(0), requestKey: "higher-fee", customerKey: placed.submissionId,
  });
  const otherTenant = await reserveNeoBooking(db, {
    ...otherSchedule, startsAt: slot(0), requestKey: "other-tenant", customerKey: placed.submissionId,
  });

  server = await startServer(db, "web");
  const sandbox = createNeoProgrammeSandboxPaystackProvider(programmeSandboxSecret);
  t.mock.method(globalThis, "fetch", mockProgrammePaystack(({ amount, currency }) => {
    assert.equal(amount, payment.amountMinorUnits);
    assert.equal(currency, payment.currency);
  }, origin));
  const apply = (id: string, intentId: string, session: string, schedule = scope) =>
    fetchBooking(`${origin}/seller/bookings/${schedule.workspaceId}/${schedule.scheduleId}/${id}/payment`, {
      method: "POST", headers: { cookie: session, "content-type": "application/json" }, body: JSON.stringify({ intentId }),
    });
  const receive = (body: string, signature: string) => fetchBooking(origin + "/webhooks/neo-core/paystack", {
    method: "POST", headers: { "x-paystack-signature": signature }, body,
  });
  const refund = (reference: string, transactionId: number, amount: number) => {
    const { body, signature } = signedRefund(reference, transactionId, amount, payment.currency);
    return receive(body, signature);
  };
  const lateIntent = await reserveNeoProgrammePayment(db, {
    ...paymentScope, provider: "paystack", ruleKey: bookingRule.key, operationKey: "expired-checkout",
    now: new Date(Date.now() - 3_600_000).toISOString(),
  });
  const intent = await startNeoProgrammeSandboxCheckout(db, {
    ...paymentScope, ruleKey: bookingRule.key, operationKey: "booking-first",
  }, { environment: "test", provider: sandbox });
  assert.equal(intent.checkoutUrl, sandboxUrl);
  const capture = signedCapture(intent, 15901);
  assert.equal((await apply(booking.id, intent.id, "")).status, 401);
  assert.equal((await apply(booking.id, intent.id, outsiderCookie)).status, 404);
  assert.equal((await receive(capture.body, "wrong-signature")).status, 401);
  assert.deepEqual(await db.query("SELECT intent_id FROM neo_programme_payment_receipts"), []);
  const callbackCounters = await db.query<{ bucket_key: string }>(
    "SELECT bucket_key FROM rate_limit_buckets WHERE bucket_key LIKE '%/webhooks/neo-core/paystack'",
  );
  assert.equal(callbackCounters.length, 1);
  assert.match(callbackCounters[0]!.bucket_key, /^invalid-webhook-signature:[0-9a-f]{64}:\/webhooks\/neo-core\/paystack$/);
  assert.equal((await apply(booking.id, intent.id, cookie)).status, 409);
  assert.equal((await receive(capture.body, capture.signature)).status, 200);
  assert.deepEqual(await (await receive(capture.body, capture.signature)).json(), { ok: true, duplicate: true });

  const late = signedCapture(lateIntent, 15902);
  assert.equal((await receive(late.body, late.signature)).status, 200);
  assert.deepEqual(await db.queryOne("SELECT disposition FROM neo_programme_payment_receipts WHERE intent_id = $1", [lateIntent.id]), { disposition: "refund_review" });
  assert.equal((await apply(secondBooking.id, lateIntent.id, cookie)).status, 409);

  const tuition = await reserveNeoProgrammePayment(db, {
    ...paymentScope, provider: "paystack", ruleKey: "tuition", instalmentKey: "first", operationKey: "first-tuition",
  });
  assert.equal(tuition.amountMinorUnits, intent.amountMinorUnits);
  const tuitionCapture = signedCapture(tuition, 15903);
  assert.equal((await receive(tuitionCapture.body, tuitionCapture.signature)).status, 200);
  const materials = await reserveNeoProgrammePayment(db, {
    ...paymentScope, provider: "paystack", ruleKey: materialsRule.key, operationKey: "materials",
  });
  const materialsCapture = signedCapture(materials, 15905);
  assert.equal((await receive(materialsCapture.body, materialsCapture.signature)).status, 200);
  const tuitionSlot = async () => (await getNeoProgrammePaymentPlan(db, paymentScope)).slots
    .find(({ ruleKey, instalmentKey }) => ruleKey === "tuition" && instalmentKey === "first");
  const tuitionBefore = await tuitionSlot();
  assert.equal(tuitionBefore?.verifiedMinorUnits, intent.amountMinorUnits);
  assert.equal(tuitionBefore?.outstandingMinorUnits, 0);
  const bookingState = (id: string) => db.queryOne(
    "SELECT status, revision, payment_evidence_key, expires_at FROM neo_bookings WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, id],
  );
  const queued = () => db.query(
    "SELECT id FROM outbox_commands WHERE tenant_id = $1 AND command_contract_version = 'neo-booking-v1' ORDER BY id", [actor.workspaceId],
  );
  const beforeWrongReceipt = await bookingState(booking.id);
  const beforeWrongRule = await bookingState(materialsHold.id);
  const beforeWrongInstance = await bookingState(otherInstanceHold.id);
  const beforeQueue = await queued();
  const beforeAudit = await listNeoWorkspaceAuditEvents(db, actor);
  assert.equal((await apply(booking.id, tuition.id, cookie)).status, 409, "the same receipt cannot pay tuition and confirm a consultation");
  assert.equal((await apply(booking.id, materials.id, cookie)).status, 409, "a different one-off rule cannot pay for the booking");
  assert.equal((await apply(materialsHold.id, materials.id, cookie, materialsSchedule)).status, 409, "a rule must be designated for booking");
  assert.equal((await apply(otherInstanceHold.id, intent.id, cookie, otherInstanceSchedule)).status, 409,
    "a receipt from another programme instance cannot pay for the booking");
  assert.deepEqual(await tuitionSlot(), tuitionBefore);
  assert.deepEqual(await bookingState(booking.id), beforeWrongReceipt);
  assert.deepEqual(await bookingState(materialsHold.id), beforeWrongRule);
  assert.deepEqual(await bookingState(otherInstanceHold.id), beforeWrongInstance);
  assert.deepEqual(await queued(), beforeQueue);
  assert.deepEqual(await listNeoWorkspaceAuditEvents(db, actor), beforeAudit);

  const refundedIntent = await reserveNeoProgrammePayment(db, {
    ...paymentScope, submissionId: refundApplicant.submissionId, provider: "paystack", ruleKey: bookingRule.key, operationKey: "refund-before-confirm",
  });
  const refundedCapture = signedCapture(refundedIntent, 15904);
  assert.equal((await receive(refundedCapture.body, refundedCapture.signature)).status, 200);
  assert.equal((await refund(refundedIntent.providerReference, 15904, refundedIntent.amountMinorUnits)).status, 200);
  assert.deepEqual(await db.queryOne(
    "SELECT intent.status, receipt.disposition FROM neo_programme_payment_intents intent JOIN neo_programme_payment_receipts receipt ON receipt.intent_id = intent.id WHERE intent.id = $1",
    [refundedIntent.id],
  ), { status: "refund_adjusted", disposition: "allocated" });
  const beforeRefundedReceipt = await bookingState(refundHold.id);
  assert.equal((await apply(refundHold.id, refundedIntent.id, cookie)).status, 409);
  assert.deepEqual(await bookingState(refundHold.id), beforeRefundedReceipt);

  assert.equal((await apply(otherCustomer.id, intent.id, cookie)).status, 409);
  assert.equal((await apply(wrongAmount.id, intent.id, cookie, wrongAmountSchedule)).status, 409);
  assert.equal((await apply(otherTenant.id, intent.id, outsiderCookie, otherSchedule)).status, 409);
  const confirmation = await apply(booking.id, intent.id, cookie);
  assert.equal(confirmation.status, 200);
  const confirmed = await confirmation.json() as { status: string };
  assert.equal(confirmed.status, "confirmed");
  assert.deepEqual(await (await apply(booking.id, intent.id, cookie)).json(), confirmed);
  const spent = await apply(secondBooking.id, intent.id, cookie);
  assert.equal(spent.status, 409);
  assert.match((await spent.json() as { error: string }).error, /already used/);

  const expired = await apply(elapsedHold.id, intent.id, cookie);
  assert.equal(expired.status, 409);
  assert.match((await expired.json() as { error: string }).error, /hold is no longer active/);
  assert.equal((await refund(intent.providerReference, 15901, 1_000)).status, 200);
  assert.deepEqual(await (await refund(intent.providerReference, 15901, 1_000)).json(), { ok: true, duplicate: true });
  assert.equal((await apply(booking.id, intent.id, cookie)).status, 409);
  const notices = await fetchBooking(`${origin}/seller/bookings/${scope.workspaceId}/${scheduleId}/notices`, { headers: { cookie } });
  assert.equal(notices.status, 200);
  const inbox = await notices.json() as { notices: { subject_id: string; kind: string }[] };
  assert.deepEqual(inbox.notices.map(({ subject_id, kind }) => [subject_id, kind]), [[booking.id, "payment_refunded"]]);
  assert.deepEqual(await db.query("SELECT id FROM neo_bookings WHERE status = 'confirmed'"), [{ id: booking.id }]);
  const audits = await listNeoWorkspaceAuditEvents(db, actor);
  assert.deepEqual(audits.filter(({ action }) => action === "neo.booking.payment_confirmed").map(({ subjectId }) => subjectId), [booking.id]);
  assert.deepEqual(audits.filter(({ action }) => action === "neo.booking.payment_refunded").map(({ subjectId }) => subjectId), [booking.id]);
});

test("a booking confirmed during a full refund always gets one staff notice and one audit entry", async (t) => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const url = testPostgresDatabaseUrl();
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  let otherConnection: AppDatabase | undefined;
  t.after(async () => {
    try { await otherConnection?.close(); } finally { await db.close(); }
  });
  await runMigrations(db);
  const peer = otherConnection = openDatabase(url, { schema, dropSchemaOnClose: false });
  const { actor, applicant, programme } = await seedPublicProgrammePayment(db, (definition) => {
    definition.capacity.maxRecords = 4;
    definition.payments.rules.push(bookingRule);
  });
  const { rules, slot } = scheduleFixture();
  const { scheduleId } = await createNeoBookingSchedule(db, { ...actor, name: "Consultations", rules: {
    ...rules, payment: {
      amountMinorUnits: bookingRule.amountMinorUnits, currency: "NGN", holdMinutes: 10,
      programmeRule: { instanceId: programme.instanceId, ruleKey: bookingRule.key },
    },
  } });
  const sandbox = createNeoProgrammeSandboxPaystackProvider(programmeSandboxSecret);

  for (let round = 1; round <= 4; round++) {
    const customer = await applicant(round, true);
    const scope = { ...actor, scheduleId };
    const intent = await reserveNeoProgrammePayment(db, {
      ...programme, submissionId: customer.submissionId, provider: "paystack", ruleKey: bookingRule.key, operationKey: `race-${round}`,
    });
    const transactionId = 15910 + round;
    const capture = signedCapture(intent, transactionId);
    await receiveNeoProgrammePaymentWebhook(db, sandbox, { rawBody: capture.body, signature: capture.signature });
    const held = await reserveNeoBooking(db, {
      ...scope, startsAt: slot(round), requestKey: `race-hold-${round}`, customerKey: customer.submissionId,
    });
    const adjustment = signedRefund(intent.providerReference, transactionId, intent.amountMinorUnits, intent.currency);
    const confirm = (connection: AppDatabase) => confirmNeoBookingPayment(connection, { ...scope, bookingId: held.id, intentId: intent.id });
    const refund = (connection: AppDatabase) => receiveNeoProgrammePaymentWebhook(connection, sandbox, {
      rawBody: adjustment.body, signature: adjustment.signature,
    });
    const confirmFirst = round % 2 === 1;
    const { result } = await db.transaction(async (tx) => {
      if (confirmFirst) assert.equal((await confirm(tx)).status, "confirmed");
      else assert.equal((await refund(tx)).disposition, "refunded");

      let settled = false;
      const result = Promise.allSettled([confirmFirst ? refund(peer) : confirm(peer)]).finally(() => { settled = true; });
      const deadline = Date.now() + 10_000;
      // Keep the first transaction uncommitted until the peer reaches its lock or finishes.
      while (!settled && !await tx.queryOne(
        "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
      )) {
        assert.ok(Date.now() < deadline, `Round ${round}: competing operation never reached the transaction barrier`);
        await delay(10);
      }
      return { result };
    });
    const [competing] = await result;
    const booking = await db.queryOne("SELECT status FROM neo_bookings WHERE id = $1", [held.id]);
    const notices = await db.query("SELECT kind FROM neo_booking_notices WHERE subject_id = $1", [held.id]);
    const audits = (await listNeoWorkspaceAuditEvents(db, actor))
      .filter(({ subjectId, action }) => subjectId === held.id && action === "neo.booking.payment_refunded");
    assert.deepEqual(await db.queryOne("SELECT status FROM neo_programme_payment_intents WHERE id = $1", [intent.id]),
      { status: "refund_adjusted" }, `Round ${round}: the full refund must be recorded`);
    if (booking?.status === "confirmed") {
      assert.deepEqual(notices, [{ kind: "payment_refunded" }], `Round ${round}: refunded confirmed booking must have one staff notice`);
      assert.equal(audits.length, 1);
    } else {
      assert.equal(booking?.status, "held");
      assert.equal(notices.length, 0);
      assert.equal(audits.length, 0);
    }
    if (confirmFirst) {
      assert.equal(booking?.status, "confirmed");
      assert.equal(competing.status, "fulfilled");
    } else {
      assert.equal(booking?.status, "held");
      assert.equal(competing.status, "rejected");
      assert.equal(competing.reason?.code, "payment_unverified");
    }
  }
});

test("the default app worker delivers reschedule, cancellation, waitlist and current reminder once after restart", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348015900003", name: "Booking Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Appointment Studio", environment: "test" });
    const cookie = await signIn(db, user.id, user.phoneNumber);
    const actor = { workspaceId: workspace.id, actorUserId: user.id };
    const { rules, slot } = scheduleFixture();
    const reminderMinutes = Math.ceil((Date.parse(slot(2)) - Date.now()) / 60_000) + 1;
    const now = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const { scheduleId } = await createNeoBookingSchedule(db, {
      ...actor, name: "Consultations", rules: { ...rules, reminderMinutes },
    });
    const scope = { ...actor, scheduleId, now };
    const first = await reserveNeoBooking(db, { ...scope, startsAt: slot(3), requestKey: "first", customerKey: "client-1" });
    const second = await reserveNeoBooking(db, { ...scope, startsAt: slot(4), requestKey: "second", customerKey: "client-2" });
    const waiting = await changeNeoBookingWaitlist(db, { ...scope, startsAt: slot(3), requestKey: "wait", action: "join", customerKey: "client-3" });
    const listPath = `${origin}/seller/bookings/${workspace.id}/${scheduleId}/notices`;
    const list = async () => {
      const response = await fetchBooking(listPath, { headers: { cookie } });
      assert.equal(response.status, 200);
      return (await response.json() as {
        notices: Array<{ id: string; kind: string; subject_id: string; customer_key: string; starts_at: string }>;
      }).notices;
    };
    async function waitForJobs() {
      const end = performance.now() + 8_000;
      while (await db.queryOne(
        `SELECT 1 FROM outbox_commands WHERE tenant_id = $1 AND command_contract_version = 'neo-booking-v1'
         AND status <> 'completed' AND canonical_payload_json::jsonb->>'dueAt' <= $2`,
        [workspace.id, new Date().toISOString()],
      )) {
        assert.ok(performance.now() < end, "the composed booking worker drains all jobs");
        await delay(25);
      }
    }

    const firstWorker = await startServer(db, "worker");
    try {
      await waitForJobs();
      assert.equal((await list()).filter(({ kind }) => kind === "confirmed").length, 2);
    } finally {
      await firstWorker.close();
    }

    const moved = await changeNeoBooking(db, { ...scope, bookingId: first.id, startsAt: slot(2), action: "reschedule", requestKey: "move" });
    await changeNeoBooking(db, { ...scope, bookingId: second.id, action: "cancel", requestKey: "cancel" });
    const followup = new Set(["rescheduled", "cancelled", "waitlist_ready"]);
    const rows = await db.query("SELECT kind FROM neo_booking_notices WHERE workspace_id = $1", [workspace.id]);
    assert.ok(rows.every(({ kind }) => !followup.has(String(kind))));

    const restarted = await startServer(db, "worker");
    let notices: Awaited<ReturnType<typeof list>>;
    try {
      await waitForJobs();
      assert.equal((await fetchBooking(listPath)).status, 401);
      assert.equal((await fetchBooking(listPath.replace(workspace.id, "another-workspace"), { headers: { cookie } })).status, 404);
      notices = await list();
      const delivered = notices.filter((item) => item.kind !== "confirmed");
      assert.deepEqual(delivered.map(({ kind, subject_id, customer_key, starts_at }) => [kind, subject_id, customer_key, starts_at]).sort(), [
        ["cancelled", second.id, "client-2", second.startsAt],
        ["reminder", first.id, "client-1", moved.startsAt],
        ["rescheduled", first.id, "client-1", moved.startsAt],
        ["waitlist_ready", waiting.id, "client-3", slot(3)],
      ]);
      const actions = (await listNeoWorkspaceAuditEvents(db, actor)).map(({ action, subjectId }) => [action, subjectId]);
      for (const [kind, id] of delivered.map(({ kind, subject_id }) => [kind, subject_id])) {
        assert.equal(actions.filter(([action, subject]) => action === `neo.booking.${kind === "waitlist_ready" ? "waitlist" : kind}_handed_off` && subject === id).length, 1);
      }
    } finally {
      await restarted.close();
    }
    const replayWorker = await startServer(db, "worker");
    try {
      await waitForJobs();
      assert.deepEqual(await list(), notices);
    } finally {
      await replayWorker.close();
    }
  } finally {
    await db.close();
  }
});
