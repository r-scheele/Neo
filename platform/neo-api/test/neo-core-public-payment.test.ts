import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { readPublicNeoProgrammePayments, reserveNeoProgrammePayment } from "../src/neo-core/programme-payment-intents";
import { issueNeoPublicAccessToken, resolveNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createObservability, type StructuredLogEvent } from "../src/shared/observability";
import { mockProgrammePaystack, programmeSandboxSecret, publicProgrammePaymentServer, sandboxUrl, seedPublicProgrammePayment, signedProgrammeCapture } from "./neo-core-public-payment-fixture";

function checkoutFields(html: string, index = 0) {
  const form = [...html.matchAll(/<form method="post" action="[^"]+\/checkout">([\s\S]*?)<\/form>/g)][index]?.[1];
  assert.ok(form, "expected a checkout form");
  return new URLSearchParams([...form.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map(([, key, value]) => [key!, value!]));
}

function checkoutWithProof(cookie: string, path: string, fields: URLSearchParams) {
  const credential = cookie.slice(cookie.indexOf("=") + 1);
  const form = new URLSearchParams(fields);
  form.set("csrf", createHmac("sha256", "synthetic-public-payment-session-secret").update(JSON.stringify([
    "neo-portal-csrf", path, JSON.stringify([credential, form.get("rule"), form.get("instalment"), form.get("checkout")]),
  ])).digest("base64url"));
  return form;
}

test("bound public checkout verifies payment evidence and denies invalid actions on the real HTTP route", async (t) => {
  const db = openTestDatabase();
  const events: StructuredLogEvent[] = [];
  const observability = createObservability({ write: (line) => events.push(JSON.parse(line)) });
  let server: ReturnType<typeof publicProgrammePaymentServer> | undefined;
  try {
    await runMigrations(db);
    const { applicant, actor, other, expiresAt } = await seedPublicProgrammePayment(db, {
      key: "paid_notice", trigger: { type: "on_payment_verified" },
      action: { type: "notify", capability: "notifications" },
    });
    const placed = await applicant(1, true);
    const unplaced = await applicant(2, false);
    await assert.rejects(unplaced.submitDraft(), /capacity is full/i);
    server = publicProgrammePaymentServer(db, { PROCESS_ROLE: "all" }, observability);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let providerCalls = 0;
    t.mock.method(globalThis, "fetch", mockProgrammePaystack((details) => {
      providerCalls += 1;
      assert.equal(details.amount, 5_000_000);
      assert.equal(details.currency, "NGN");
      assert.equal(details.metadata.orderNumber, details.reference);
      assert.equal(details.reference, `neo-reg-${details.metadata.orderId}`);
    }, origin));
    const request = (path: string, cookie?: string, body?: URLSearchParams) =>
      fetch(origin + path, { redirect: "manual", headers: cookie ? { cookie } : undefined, body, method: body ? "POST" : "GET" });
    async function cookieFor(resume: string) {
      const response = await request(resume);
      assert.equal(response.status, 303);
      return response.headers.get("set-cookie")!.split(";")[0]!;
    }

    const placedCookie = await cookieFor(placed.resume());
    const initial = await (await request(placed.path, placedCookie)).text();
    const fresh = await (await request(placed.path, placedCookie)).text();
    assert.match(initial, /First instalment/);
    assert.match(initial, /Outstanding balance<\/dt><dd>NGN 150,000\.00/);
    assert.doesNotMatch(initial, /Tomi Ade|Ada Bello|provider_reference/);
    const first = checkoutFields(initial);
    assert.deepEqual(checkoutFields(fresh), first, "a refresh retains the operation and its proof");
    const action = `${placed.path}/checkout`;
    assert.equal((await request(action, placedCookie)).status, 404);
    assert.equal((await request(action, placedCookie, new URLSearchParams({ checkout: first.get("checkout")! }))).status, 403);
    const swapped = new URLSearchParams(first);
    swapped.set("instalment", "second");
    assert.equal((await request(action, placedCookie, swapped)).status, 403);
    assert.equal((await request(placed.resume(placed.statusToken, placed.path.replace(placed.instanceId, other.id)))).status, 404);
    assert.equal((await request(placed.resume(placed.statusToken, placed.path.replace(placed.workspaceId, "other-workspace")))).status, 404);
    assert.equal((await request(unplaced.resume(placed.statusToken))).status, 404);
    assert.equal((await request(placed.resume(placed.formToken))).status, 404);

    const statusOnly = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "submission", scopeRef: placed.submissionId, capabilities: ["status.read_own"], expiresAt,
    });
    const readOnlyCookie = await cookieFor(placed.resume(statusOnly.token));
    const readOnlyPage = await (await request(placed.path, readOnlyCookie)).text();
    assert.match(readOnlyPage, /Outstanding balance<\/dt><dd>NGN 150,000\.00/);
    assert.doesNotMatch(readOnlyPage, /sandbox checkout/i);
    assert.equal((await request(action, readOnlyCookie, checkoutWithProof(readOnlyCookie, action, first))).status, 404);
    const unplacedCookie = await cookieFor(unplaced.resume());
    assert.doesNotMatch(await (await request(unplaced.path, unplacedCookie)).text(), /sandbox checkout|Outstanding balance/i);
    const unavailableAction = `${unplaced.path}/checkout`;
    assert.equal((await request(unavailableAction, unplacedCookie, checkoutWithProof(unplacedCookie, unavailableAction, first))).status, 409);
    assert.equal(providerCalls, 0);
    const falseClaim = new URLSearchParams(first);
    falseClaim.set("paid", "true");
    falseClaim.set("amount", "1");
    falseClaim.set("currency", "USD");
    falseClaim.set("submissionId", unplaced.submissionId);
    const results = await Promise.all([request(action, placedCookie, first), request(action, placedCookie, falseClaim)]);
    for (const result of results) {
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("referrer-policy"), "no-referrer");
      assert.match(await result.text(), new RegExp(sandboxUrl));
    }
    assert.equal(providerCalls, 1);
    const intents = await db.query<{ id: string; provider_reference: string; amount_minor_units: number; currency: string; submission_id: string }>(
      "SELECT id, provider_reference, amount_minor_units, currency, submission_id FROM neo_programme_payment_intents",
    );
    assert.equal(intents.length, 1);
    const intent = intents[0]!;
    assert.equal(intent.submission_id, placed.submissionId);
    assert.deepEqual(await db.queryOne("SELECT actor_type, actor_user_id FROM neo_workspace_audit_events WHERE subject_id = $1", [intent.id]),
      { actor_type: "public_token", actor_user_id: null });
    const pending = await (await request(placed.path, placedCookie)).text();
    assert.match(pending, /Verified payments<\/dt><dd>NGN 0\.00/);
    assert.match(pending, /Continue sandbox checkout/);
    assert.doesNotMatch(pending, /checkout\.paystack\.com|neo-reg-/);
    assert.deepEqual(checkoutFields(pending), first);
    const capture = signedProgrammeCapture(intent);
    const postCapture = (signature: string) => fetch(origin + "/webhooks/neo-core/paystack", {
      method: "POST", headers: { "x-paystack-signature": signature }, body: capture.body,
    });
    for (let attempt = 0; attempt < 20; attempt++) {
      const rejected = await postCapture("invalid");
      assert.equal(rejected.status, 401);
      await rejected.arrayBuffer();
    }
    const throttled = await postCapture("invalid");
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get("retry-after")) > 0);
    await throttled.arrayBuffer();
    assert.match(await (await request(placed.path, placedCookie)).text(), /NGN 150,000\.00/);
    const [accepted, invalidDuringReceipt] = await Promise.all([postCapture(capture.signature), postCapture("invalid")]);
    assert.deepEqual(await accepted.json(), { ok: true, duplicate: false });
    assert.equal(invalidDuringReceipt.status, 429);
    await invalidDuringReceipt.arrayBuffer();
    assert.deepEqual(await (await postCapture(capture.signature)).json(), { ok: true, duplicate: true });
    const paid = await (await request(placed.path, placedCookie)).text();
    const deadline = performance.now() + 8_000;
    while (!await db.queryOne(`SELECT 1 FROM neo_scheduled_actions action
      JOIN outbox_commands command ON command.id = action.outbox_id AND command.tenant_id = action.workspace_id
      WHERE action.submission_id = $1 AND command.status = 'completed'`, [placed.submissionId])) {
      assert.ok(performance.now() < deadline, "expected a settled scheduled action");
      await delay(25);
    }
    const spans = events.filter(({ event }) => event === "neo_core.operation");
    const paymentSpans = spans.filter(({ operation }) => operation === "payment_callback");
    assert.deepEqual(paymentSpans.filter(({ status }) => status !== 200).map(({ status, outcome }) => [status, outcome]), [
      ...Array.from({ length: 20 }, () => [401, "blocked"]), [429, "blocked"], [429, "blocked"],
    ]);
    const completedPayments = paymentSpans.filter(({ status }) => status === 200);
    assert.deepEqual(completedPayments.map(({ outcome }) => outcome), ["completed", "completed"]);
    const [captured, replayed] = completedPayments;
    const [rejected] = paymentSpans;
    assert.notEqual(rejected?.traceId, captured?.traceId);
    assert.equal(captured?.traceId, replayed?.traceId);
    assert.match(String(captured?.traceId), /^[a-f0-9]{64}$/);
    for (const operation of ["submission_status", "payment_checkout"]) {
      assert.ok(spans.some((span) => span.operation === operation && span.status === 200 && span.traceId === captured?.traceId));
    }
    const deadlineForTelemetry = performance.now() + 4_000;
    while (!events.some(({ operation }) => operation === "scheduled_action")) {
      assert.ok(performance.now() < deadlineForTelemetry, "Expected the detached schedule observation.");
      await delay(25);
    }
    const scheduled = events.find(({ operation }) => operation === "scheduled_action");
    assert.equal(scheduled?.traceId, captured?.traceId);
    assert.match(String(scheduled?.executionTraceId), /^trace_/);
    assert.equal(scheduled?.attempt, 1);
    const logOutput = JSON.stringify(events);
    for (const privateValue of [programmeSandboxSecret, placed.workspaceId, placed.submissionId, placed.formToken,
      placed.statusToken, placedCookie, capture.signature, intent.provider_reference, "Tomi Ade", "NEO-ACAD-000101"]) {
      assert.equal(logOutput.includes(privateValue), false);
    }
    assert.match(paid, /Verified payments<\/dt><dd>NGN 50,000\.00/);
    assert.match(paid, /Outstanding balance<\/dt><dd>NGN 100,000\.00/);
    assert.match(await (await request(placed.path, readOnlyCookie)).text(), /NGN 100,000\.00/);
    assert.equal((await request(action, placedCookie, first)).status, 303);
    assert.equal(providerCalls, 1);
    const second = checkoutFields(paid);
    assert.equal(second.get("instalment"), "second");
    assert.equal((await request(action, placedCookie, second)).status, 200);
    await db.execute("UPDATE neo_programme_payment_intents SET created_at = $1, expires_at = $2 WHERE instalment_key = 'second'",
      [new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() - 30_000).toISOString()]);
    const expired = await (await request(placed.path, placedCookie)).text();
    assert.match(expired, /An earlier checkout still needs a payment update/);
    assert.equal(checkoutFields(expired).get("instalment"), "third");
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: placed.submissionId, to: "withdrawn" });
    assert.equal((await request(action, placedCookie, second)).status, 409);
    assert.doesNotMatch(await (await request(placed.path, placedCookie)).text(), /Start sandbox checkout|Continue sandbox checkout/);
    assert.equal(providerCalls, 2);
    await revokeNeoPublicAccessToken(db, { ...actor, tokenId: statusOnly.record.id });
    assert.equal((await request(placed.path, readOnlyCookie)).status, 404);
    await db.execute("UPDATE neo_public_access_tokens SET expires_at = created_at WHERE token_hash = $1",
      [createHash("sha256").update(placed.statusToken).digest("hex")]);
    assert.equal((await request(placed.path, placedCookie)).status, 404);
  } finally {
    t.mock.restoreAll();
    if (server) {
      const started = server;
      started.closeAllConnections();
      await new Promise<void>((resolve) => started.close(() => resolve()));
    }
    await db.close();
  }
});

test("the Paystack webhook records unusable signed payment times once for refund review", async (t) => {
  const db = openTestDatabase();
  const warnings: unknown[] = [];
  const observability = createObservability({ write(line) {
    const { timestamp, ...entry } = JSON.parse(line);
    if (entry.event === "programme.payment_time_review") warnings.push(entry);
  } });
  const server = publicProgrammePaymentServer(db, {}, observability);
  try {
    await runMigrations(db);
    const { applicant, actor, programme } = await seedPublicProgrammePayment(db);
    const placed = await applicant(1, true);
    const receivedAt = new Date();
    const future = new Date(receivedAt.getTime() + 300_001).toISOString();
    const cases = [
      { instalment: "first", paidAt: future, reason: "future" },
      { instalment: "second", paidAt: undefined, reason: "missing" },
      { instalment: "third", paidAt: "2030-03-09 12:00:00", reason: "invalid" },
    ];
    const intents: Awaited<ReturnType<typeof reserveNeoProgrammePayment>>[] = [];
    for (const { instalment } of cases) {
      intents.push(await reserveNeoProgrammePayment(db, {
        ...programme, submissionId: placed.submissionId, ruleKey: "tuition", instalmentKey: instalment,
        provider: "paystack", operationKey: `payment-time-${instalment}`, now: receivedAt.toISOString(),
      }));
    }
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/neo-core/paystack`;
    t.mock.timers.enable({ apis: ["Date"], now: receivedAt });
    for (const [index, { paidAt, reason }] of cases.entries()) {
      const intent = intents[index]!;
      const body = JSON.stringify({ event: "charge.success", data: {
        id: 14800 + index, reference: intent.providerReference, status: "success", amount: intent.amountMinorUnits,
        currency: intent.currency, paid_at: paidAt, metadata: { orderId: intent.id, orderNumber: intent.providerReference },
      } });
      const signature = createHmac("sha512", programmeSandboxSecret).update(body).digest("hex");
      const submit = (signed?: string) => fetch(url, {
        method: "POST", headers: signed ? { "x-paystack-signature": signed } : undefined, body,
      });
      const receipts = () => db.query(
        `SELECT disposition, confirmed_at, signed_confirmed_at, payment_time_issue, allocated_event_id
         FROM neo_programme_payment_receipts receipt JOIN neo_programme_payment_intents intent ON intent.id = receipt.intent_id
         WHERE intent.provider_reference = $1`, [intent.providerReference],
      );
      const audits = () => db.query(
        `SELECT metadata_json::jsonb ->> 'paymentTimeIssue' AS reason FROM neo_workspace_audit_events
         WHERE workspace_id = $1 AND subject_id = $2 AND action = 'neo.programme_payment.receipt_recorded'`, [actor.workspaceId, intent.id],
      );
      assert.equal((await submit()).status, 401);
      assert.equal((await submit("invalid")).status, 401);
      assert.deepEqual(await receipts(), []);
      assert.deepEqual(await audits(), []);
      assert.equal(warnings.length, index);
      const deliveries = await Promise.all([submit(signature), submit(signature)]);
      assert.ok(deliveries.every((delivery) => delivery.status === 200));
      const acknowledgements = new Set(await Promise.all(deliveries.map((delivery) => delivery.json())));
      assert.deepEqual(acknowledgements, new Set([
        { ok: true, duplicate: false }, { ok: true, duplicate: true },
      ]));
      if (reason === "future") {
        t.mock.timers.setTime(Date.parse(future));
        const replay = await submit(signature);
        assert.equal(replay.status, 200);
        assert.deepEqual(await replay.json(), { ok: true, duplicate: true });
        t.mock.timers.setTime(receivedAt.getTime());
      }
      assert.deepEqual(await receipts(), [{
        disposition: "refund_review", confirmed_at: receivedAt.toISOString(), signed_confirmed_at: reason === "future" ? future : null,
        payment_time_issue: reason, allocated_event_id: null,
      }]);
      assert.deepEqual(await audits(), [{ reason }]);
      assert.deepEqual(warnings[index], {
        event: "programme.payment_time_review", level: "warn", reason,
      });
    }
    // A different charge on an intent that already holds an unusable-time receipt is still recorded.
    const repeat = intents[1]!;
    const second = JSON.stringify({ event: "charge.success", data: {
      id: 14900, reference: repeat.providerReference, status: "success", amount: repeat.amountMinorUnits,
      currency: repeat.currency, metadata: { orderId: repeat.id, orderNumber: repeat.providerReference },
    } });
    const secondDelivery = await fetch(url, {
      method: "POST", headers: { "x-paystack-signature": createHmac("sha512", programmeSandboxSecret).update(second).digest("hex") }, body: second,
    });
    assert.equal(secondDelivery.status, 200);
    assert.deepEqual(await secondDelivery.json(), { ok: true, duplicate: false });
    assert.deepEqual(await db.query(
      `SELECT provider_transaction_id, disposition, payment_time_issue FROM neo_programme_payment_receipts
       WHERE intent_id = $1 ORDER BY provider_transaction_id`, [repeat.id],
    ), [
      { provider_transaction_id: "14801", disposition: "refund_review", payment_time_issue: "missing" },
      { provider_transaction_id: "14900", disposition: "refund_review", payment_time_issue: "missing" },
    ]);
    assert.equal(warnings.length, cases.length + 1);
    assert.deepEqual(await db.query("SELECT id FROM neo_programme_payment_events WHERE submission_id = $1", [placed.submissionId]), []);
  } finally {
    t.mock.timers.reset();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});

test("payment details stay readable when sandbox checkout is disabled", async () => {
  const db = openTestDatabase();
  const server = publicProgrammePaymentServer(db, { PAYSTACK_SECRET_KEY: "sk_live_synthetic_disabled" });
  try {
    await runMigrations(db);
    const { applicant } = await seedPublicProgrammePayment(db);
    const placed = await applicant(1, true);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const opened = await fetch(origin + placed.resume(), { redirect: "manual" });
    assert.equal(opened.status, 303);
    const cookie = opened.headers.get("set-cookie")!.split(";")[0]!;
    const html = await (await fetch(origin + placed.path, { headers: { cookie } })).text();
    assert.match(html, /Outstanding balance<\/dt><dd>NGN 150,000\.00/);
    assert.doesNotMatch(html, /sandbox checkout/i);
    assert.equal((await fetch(origin + placed.path + "/checkout", { method: "POST", headers: { cookie }, body: new URLSearchParams() })).status, 403);
    assert.equal((await fetch(origin + "/webhooks/neo-core/paystack", { method: "POST", body: "{}" })).status, 404);
    assert.equal((await readPublicNeoProgrammePayments(db, { ...placed, token: placed.statusToken }, false))?.outstanding, 15_000_000);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});

test("a spent checkout grant keeps status and can recover only its reservation", async (t) => {
  const db = openTestDatabase();
  const server = publicProgrammePaymentServer(db);
  try {
    await runMigrations(db);
    const { applicant, actor, expiresAt } = await seedPublicProgrammePayment(db);
    const placed = await applicant(1, true);
    const other = await applicant(2, false);
    const issueGrant = () => issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "submission", scopeRef: placed.submissionId,
      capabilities: ["status.read_own", "payment.initiate"], maxUses: 1, expiresAt,
    });
    const grant = await issueGrant();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const references: string[] = [];
    let verifications = 0;
    const paystack = mockProgrammePaystack(({ reference }) => {
      references.push(reference);
      if (references.length === 1) throw new Error("Synthetic initialization response lost");
    }, origin);
    const fetchWithRecovery: typeof fetch = async (input, init) => {
      if (String(input) === `https://api.paystack.co/transaction/verify/${references[0]}`) {
        verifications += 1;
        return Response.json({ status: false }, { status: 404 });
      }
      return paystack(input, init);
    };
    t.mock.method(globalThis, "fetch", fetchWithRecovery);

    const request = (path: string, cookie?: string, body?: URLSearchParams) =>
      fetch(origin + path, { redirect: "manual", headers: cookie ? { cookie } : undefined, body, method: body ? "POST" : "GET" });
    async function open(token: string) {
      const resumed = await request(placed.resume(token));
      assert.equal(resumed.status, 303);
      return resumed.headers.get("set-cookie")!.split(";")[0]!;
    }

    const cookie = await open(grant.token);
    const action = placed.path + "/checkout";
    const initial = await (await request(placed.path, cookie)).text();
    const first = checkoutFields(initial);
    const second = checkoutFields(initial, 1);
    assert.equal((await request(action, cookie, first)).status, 409);

    const reservation = () => db.queryOne<{ id: string; provider_reference: string; status: string }>(
      "SELECT id, provider_reference, status FROM neo_programme_payment_intents WHERE submission_id = $1", [placed.submissionId],
    );
    const reserved = await reservation();
    assert.equal(reserved?.status, "review");
    assert.equal(reserved?.provider_reference, references[0]);
    const uses = () => db.queryOne("SELECT used_count FROM neo_public_access_tokens WHERE id = $1", [grant.record.id]);
    assert.deepEqual(await uses(), { used_count: 1 });

    const resumedCookie = await open(grant.token);
    const resumed = await request(placed.path, resumedCookie);
    assert.equal(resumed.status, 200);
    const resumable = await resumed.text();
    assert.match(resumable, /Outstanding balance<\/dt><dd>NGN 150,000\.00/);
    assert.match(resumable, /Continue sandbox checkout/);
    assert.doesNotMatch(resumable, /Start sandbox checkout/);
    assert.deepEqual(checkoutFields(resumable), first);
    assert.equal((await request(action, cookie, second)).status, 404, "a valid earlier form cannot start a second instalment");
    const changed = new URLSearchParams(first);
    changed.set("checkout", "public-checkout-" + "A".repeat(43));
    assert.equal((await request(action, cookie, checkoutWithProof(cookie, action, changed))).status, 404);
    const wrongAction = other.path + "/checkout";
    assert.equal((await request(other.resume(grant.token))).status, 404);
    assert.equal((await request(other.path, cookie)).status, 404);
    assert.equal((await request(wrongAction, cookie, checkoutWithProof(cookie, wrongAction, first))).status, 404);

    const otherGrant = await issueGrant();
    const otherCookie = await open(otherGrant.token);
    await resolveNeoPublicAccessToken(db, { token: otherGrant.token, requiredCapability: "payment.initiate", consume: true });
    const otherStatus = await request(placed.path, otherCookie);
    assert.equal(otherStatus.status, 200);
    assert.doesNotMatch(await otherStatus.text(), /Continue sandbox checkout/);
    assert.equal((await request(action, otherCookie, checkoutWithProof(otherCookie, action, first))).status, 404);
    assert.equal(references.length, 1);
    assert.equal(verifications, 0);

    // Discard the recovered response as if the browser lost it after initialization.
    const recovered = await request(action, resumedCookie, first);
    assert.equal(recovered.status, 200);
    await recovered.body?.cancel();
    const replay = await request(action, cookie, first);
    assert.equal(replay.status, 200);
    assert.match(await replay.text(), new RegExp(sandboxUrl));
    assert.deepEqual(references, [reserved?.provider_reference, reserved?.provider_reference]);
    assert.equal(verifications, 1);
    assert.deepEqual(await reservation(), { ...reserved, status: "pending" });
    assert.deepEqual(await uses(), { used_count: 1 });
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_programme_payment_intents"), { count: 1 });

    await db.execute("UPDATE neo_public_access_tokens SET expires_at = created_at WHERE id = $1", [grant.record.id]);
    for (const path of [placed.resume(grant.token), placed.path]) {
      assert.equal((await request(path, cookie)).status, 404);
    }
    assert.equal((await request(action, cookie, first)).status, 404);
    await db.execute("UPDATE neo_public_access_tokens SET expires_at = $1 WHERE id = $2", [expiresAt, grant.record.id]);
    await revokeNeoPublicAccessToken(db, { ...actor, tokenId: grant.record.id });
    for (const path of [placed.resume(grant.token), placed.path]) {
      assert.equal((await request(path, cookie)).status, 404);
    }
    assert.equal((await request(action, cookie, first)).status, 404);
    assert.equal(references.length, 2);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});

test("payment status and checkout use the registration catalog, timezone and English fallback", async (t) => {
  const db = openTestDatabase();
  await runMigrations(db);
  const { applicant, actor, programme } = await seedPublicProgrammePayment(db);
  const placed = await applicant(1, true);
  const due = "2026-01-01T02:00:00.000Z";
  await db.execute("UPDATE neo_programme_submissions SET first_submitted_at = $1 WHERE id = $2", [due, placed.submissionId]);
  const locale = "ar-EG";
  const timeZone = "America/New_York";
  const server = publicProgrammePaymentServer(db, { NEO_PUBLIC_REGISTRATION_COPY: JSON.stringify({
    locale, timeZone, dir: "rtl", messages: {
      "ui.programmePayments": "رسوم <البرنامج>",
      "ui.outstandingBalance": "الرصيد المتبقي",
      "ui.paymentDue": "موعد الدفع {date}",
      "ui.startCheckout": "ابدأ الدفع",
      "ui.continueCheckout": "تابع الدفع",
      "ui.openSandbox": "افتح صفحة الدفع",
      "ui.checkoutUnavailable": "الدفع غير متاح",
      [`data.${actor.workspaceId}.${programme.instanceId}.payment.tuition.instalment.first`]: "القسط الأول",
    },
  }) });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    t.mock.method(globalThis, "fetch", mockProgrammePaystack(() => {}, origin));
    const resume = await fetch(origin + placed.resume(), { redirect: "manual" });
    const headers = { cookie: resume.headers.get("set-cookie")!.split(";")[0]! };
    const status = async () => (await fetch(origin + placed.path, { headers })).text();
    const initial = await status();
    assert.match(initial, /lang="ar-EG" dir="rtl"/);
    assert.match(initial, /رسوم &lt;البرنامج&gt;/);
    assert.match(initial, /<legend>القسط الأول<\/legend>/);
    assert.match(initial, /<span lang="en" dir="ltr">Refunds<\/span>/);
    assert.match(initial, /الرصيد المتبقي<\/dt><dd>NGN ١٥٠٬٠٠٠٫٠٠/);
    const localDate = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(due));
    assert.ok(initial.includes(`موعد الدفع <bdi>${localDate}</bdi>`));
    assert.match(initial, /<button>ابدأ الدفع<\/button>/);
    const checkout = () => fetch(origin + placed.path + "/checkout", { method: "POST", headers, body: checkoutFields(initial) });
    const success = await checkout();
    assert.equal(success.status, 200);
    const html = await success.text();
    assert.match(html, /<h1 lang="en" dir="ltr">Sandbox checkout<\/h1>/);
    assert.match(html, /افتح صفحة الدفع/);
    assert.match(html, /<span lang="en" dir="ltr">Back to registration status<\/span>/);
    assert.match(await status(), /<button>تابع الدفع<\/button>/);
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: placed.submissionId, to: "withdrawn" });
    const error = await checkout();
    assert.equal(error.status, 409);
    const message = await error.text();
    assert.match(message, /<h1>الدفع غير متاح<\/h1>/);
    assert.match(message, /role="alert"><span lang="en" dir="ltr">Return to your registration status/);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});
