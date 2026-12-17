import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { bookingRules, generateBookingTimes, type NeoBookingRules } from "../src/neo-core/booking-availability";
import {
  buildNeoBookingOutboxHandler, changeNeoBooking, changeNeoBookingWaitlist, confirmNeoBookingPayment,
  createNeoBookingSchedule, listNeoBookingAvailability, reserveNeoBooking,
} from "../src/neo-core/bookings";
import { listNeoWorkspaceAuditEvents, verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, runDurableWorkerOnce, TransientProviderError } from "../src/shared/durable-queue";

const rules: NeoBookingRules = {
  timeZone: "Africa/Lagos", windows: [{ day: 1, opens: "09:00", closes: "12:00" }],
  durationMinutes: 30, bufferBeforeMinutes: 10, bufferAfterMinutes: 5, capacity: 1,
  blackoutDates: ["2030-01-14"], reminderMinutes: 30,
};
const now = "2030-01-07T06:00:00.000Z";
const first = "2030-01-07T08:10:00.000Z";
const second = "2030-01-07T08:55:00.000Z";

async function withDatabase(check: (db: AppDatabase, reconnect: () => AppDatabase) => Promise<void>) {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const url = testPostgresDatabaseUrl();
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    await check(db, () => openDatabase(url, { schema, dropSchemaOnClose: false }));
  } finally {
    await db.close();
  }
}

async function fixture(db: AppDatabase, scheduleRules = rules, phoneNumber = "+2348015900001") {
  const user = await createUser(db, { phoneNumber, name: "Booking Lead", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Appointment Studio", environment: "test" });
  const actor = { workspaceId: workspace.id, actorUserId: user.id, now };
  const { scheduleId } = await createNeoBookingSchedule(db, { ...actor, name: "Consultations", rules: scheduleRules });
  return { ...actor, scheduleId };
}

test("local opening hours, duration, both buffers, blackout dates and DST fold/gap are respected", () => {
  const slots = generateBookingTimes(bookingRules(rules), "2030-01-07", "2030-01-14");
  assert.equal(slots.length, 4);
  assert.deepEqual(slots[0], { startsAt: first, endsAt: "2030-01-07T08:40:00.000Z",
    occupiedFrom: "2030-01-07T08:00:00.000Z", occupiedUntil: "2030-01-07T08:45:00.000Z" });
  assert.equal(slots[1]?.startsAt, second);
  const ny = bookingRules({
    ...rules, timeZone: "America/New_York", windows: [{ day: 0, opens: "01:00", closes: "04:00" }],
    durationMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, blackoutDates: [],
  });
  assert.deepEqual(generateBookingTimes(ny, "2030-03-10", "2030-03-10").map((slot) => slot.startsAt.slice(11, 16)),
    ["06:00", "06:30", "07:00", "07:30"]);
  assert.deepEqual(generateBookingTimes(ny, "2030-11-03", "2030-11-03").map((slot) => slot.startsAt.slice(11, 16)),
    ["05:00", "05:30", "06:00", "06:30", "07:00", "07:30", "08:00", "08:30"]);
  assert.throws(() => bookingRules({ ...rules, timeZone: "+01:00" }), { code: "invalid_input" });
  assert.throws(() => bookingRules({ ...rules, blackoutDates: ["2030-02-30"] }), { code: "invalid_input" });
  assert.throws(() => generateBookingTimes(ny, "2030-03-01", "2030-04-01"), { code: "invalid_input" });
});

test("separate database connections cannot overbook or duplicate reservations; workspace access is scoped", async () => {
  await withDatabase(async (db, reconnect) => {
    const scope = await fixture(db);
    const other = await fixture(db, { ...rules, capacity: 2 }, "+2348015900002");
    const conn = reconnect();
    try {
      const reservation = { ...scope, startsAt: first, customerKey: "client-1", requestKey: "first" };
      const race = await Promise.allSettled([
        reserveNeoBooking(db, reservation),
        reserveNeoBooking(conn, { ...reservation, customerKey: "client-2", requestKey: "second" }),
      ]);
      assert.equal(race.filter((result) => result.status === "fulfilled").length, 1);
      assert.equal(race.find((result) => result.status === "rejected")?.reason.code, "unavailable");
      const retry = { ...reservation, startsAt: second, requestKey: "duplicate" };
      const [original, replay] = await Promise.all([reserveNeoBooking(db, retry), reserveNeoBooking(conn, retry)]);
      assert.deepEqual(original, replay);
      await assert.rejects(reserveNeoBooking(db, { ...retry, customerKey: "different" }), { code: "conflict" });
      await assert.rejects(reserveNeoBooking(db, { ...reservation, startsAt: "2030-01-07T08:15:00.000Z", requestKey: "off-grid" }),
        { code: "unavailable" });
      const range = { fromDate: "2030-01-07", throughDate: "2030-01-07" };
      assert.deepEqual((await listNeoBookingAvailability(db, { ...scope, ...range })).map(({ remaining }) => remaining), [0, 0, 1, 1]);
      await assert.rejects(listNeoBookingAvailability(db, { ...scope, ...range, actorUserId: other.actorUserId }));
      await assert.rejects(reserveNeoBooking(db, { ...reservation, scheduleId: other.scheduleId }), { code: "not_found" });
      await assert.rejects(changeNeoBooking(db, { ...other, bookingId: original.id, requestKey: "wrong-workspace", action: "cancel" }),
        { code: "not_found" });
      assert.deepEqual((await listNeoBookingAvailability(db, { ...other, ...range })).map(({ remaining }) => remaining), [2, 2, 2, 2]);
      const attempts = await Promise.allSettled([db, conn, db].map((connection, index) => reserveNeoBooking(connection, {
        ...other, startsAt: first, requestKey: `party-${index}`, customerKey: `client-${index}`,
      })));
      assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 2);
      assert.equal(attempts.find((result) => result.status === "rejected")?.reason.code, "unavailable");
    } finally {
      await conn.close();
    }
  });
});

test("verified payment must match the booking, cannot be reused and cannot revive an expired hold", async () => {
  await withDatabase(async (db, reconnect) => {
    const scope = await fixture(db, { ...rules, payment: { amountMinorUnits: 10000, currency: "NGN", holdMinutes: 10 } });
    const input = { ...scope, startsAt: first, customerKey: "client-1", requestKey: "hold" };
    const held = await reserveNeoBooking(db, input);
    assert.equal(held.status, "held");
    assert.equal(held.expiresAt, "2030-01-07T06:10:00.000Z");
    const evidence = {
      workspaceId: scope.workspaceId, scheduleId: scope.scheduleId, bookingId: held.id,
      currency: "NGN", amountMinorUnits: 10000, evidenceKey: "verified-capture-1", status: "verified" as const,
    };
    const target = { ...scope, bookingId: held.id };
    await assert.rejects(confirmNeoBookingPayment(db, target, async () => undefined), { code: "payment_unverified" });
    for (const invalid of [{ currency: "USD" }, { amountMinorUnits: 9999 }, { bookingId: randomUUID() }, { workspaceId: randomUUID() }]) {
      await assert.rejects(confirmNeoBookingPayment(db, target, async () => ({ ...evidence, ...invalid })), { code: "payment_unverified" });
    }
    const confirmed = await confirmNeoBookingPayment(db, target, async () => evidence);
    assert.equal(confirmed.status, "confirmed");
    assert.deepEqual(await confirmNeoBookingPayment(db, target, async () => undefined), confirmed);
    const expiring = await reserveNeoBooking(db, { ...input, startsAt: second, requestKey: "expiring" });
    await assert.rejects(confirmNeoBookingPayment(db, { ...scope, bookingId: expiring.id },
      async () => ({ ...evidence, bookingId: expiring.id })), { code: "payment_unverified" });
    const expiry = expiring.expiresAt!;
    await assert.rejects(confirmNeoBookingPayment(db, { ...scope, bookingId: expiring.id, now: expiry },
      async () => ({ ...evidence, bookingId: expiring.id })), { code: "conflict" });
    const newBooking = await reserveNeoBooking(db, { ...input, startsAt: second, requestKey: "reuse", now: expiry });
    assert.equal(newBooking.status, "held");
    const worker = reconnect();
    try {
      await work(worker, expiry);
      const expired = await readStatus(worker, expiring.id);
      assert.equal(expired?.status, "expired");
      assert.equal((await readStatus(worker, newBooking.id))?.status, "held");
      assert.equal((await readStatus(worker, held.id))?.status, "confirmed");
    } finally {
      await worker.close();
    }
  });
});

test("reschedule rollback, cancel, waitlist and revision-bound reminders survive a worker restart", async () => {
  await withDatabase(async (db, reconnect) => {
    const scope = await fixture(db, { ...rules, windows: [{ day: 1, opens: "09:00", closes: "13:00" }] });
    const firstBooking = await reserveNeoBooking(db, { ...scope, startsAt: first, customerKey: "client-1", requestKey: "first" });
    const secondBooking = await reserveNeoBooking(db, { ...scope, startsAt: second, customerKey: "client-2", requestKey: "second" });
    const waitlist = await changeNeoBookingWaitlist(db, { ...scope, startsAt: first, customerKey: "client-3", action: "join", requestKey: "join" });
    const trailing = await changeNeoBookingWaitlist(db, { ...scope, startsAt: first, customerKey: "client-4", action: "join", requestKey: "join-later" });
    await assert.rejects(changeNeoBooking(db, { ...scope, bookingId: firstBooking.id, startsAt: second, action: "reschedule", requestKey: "move-full" }),
      { code: "unavailable" });
    const third = "2030-01-07T09:40:00.000Z";
    const move = { ...scope, bookingId: firstBooking.id, startsAt: third, action: "reschedule" as const, requestKey: "move" };
    const moved = await changeNeoBooking(db, move);
    assert.deepEqual(await changeNeoBooking(db, move), moved);
    const cancelled = await changeNeoBooking(db, { ...scope, bookingId: secondBooking.id, action: "cancel", requestKey: "cancel" });
    assert.equal(cancelled.status, "cancelled");
    const events: Array<{ kind: string; idempotencyKey: string; booking?: { id: string; startsAt: string }; waitlistId?: string }> = [];
    const worker = reconnect();
    try {
      await work(worker, "2030-01-07T09:11:00.000Z", async (_tx, event) => { events.push(event); });
      // The first slot is already past, so no stale waitlist notification is sent.
      assert.equal(events.filter(({ kind }) => kind === "waitlist_ready").length, 0);
      assert.deepEqual(events.filter(({ kind }) => kind === "reminder").map(({ booking }) => booking?.startsAt), [third]);
      assert.deepEqual(events.filter(({ kind }) => kind === "rescheduled").map(({ booking }) => booking?.id), [firstBooking.id]);
      assert.deepEqual(events.filter(({ kind }) => kind === "cancelled").map(({ booking }) => booking?.id), [secondBooking.id]);
      await work(worker, "2030-01-07T09:11:00.000Z", async (_tx, event) => { events.push(event); });
      assert.equal(new Set(events.map(({ idempotencyKey }) => idempotencyKey)).size, events.length);
    } finally {
      await worker.close();
    }
    const auditAccess = { actorUserId: scope.actorUserId, workspaceId: scope.workspaceId };
    const audit = await listNeoWorkspaceAuditEvents(db, auditAccess);
    assert.ok(audit.some((entry) => entry.subjectId === waitlist.id && entry.action === "neo.booking.waitlist_offered"));
    assert.ok(!audit.some((entry) => entry.subjectId === trailing.id && entry.action === "neo.booking.waitlist_offered"));
    assert.ok((await verifyNeoWorkspaceAuditChain(db, auditAccess)).valid);
  });
});

test("waitlist ready and confirmation hand off once after restart with the same queued identity", async () => {
  await withDatabase(async (db, reconnect) => {
    const scope = await fixture(db);
    const reservation = { ...scope, startsAt: first, customerKey: "client-1", requestKey: "reserve" };
    const confirmed = await reserveNeoBooking(db, reservation);
    const join = { ...scope, startsAt: first, customerKey: "client-2", action: "join" as const, requestKey: "join" };
    const waiting = await changeNeoBookingWaitlist(db, join);
    assert.deepEqual(await changeNeoBookingWaitlist(db, join), waiting);
    const worker = reconnect();
    const events: string[] = [];
    try {
      await work(worker, now, async (_tx, event) => { events.push(event.kind); });
      await changeNeoBooking(db, { ...scope, bookingId: confirmed.id, action: "cancel", requestKey: "cancel" });
      await work(worker, now, async (_tx, event) => { events.push(event.kind); });
      assert.deepEqual(events.sort(), ["cancelled", "confirmed", "waitlist_ready"]);
      const replacement = await reserveNeoBooking(db, { ...reservation, customerKey: "client-2", requestKey: "replace" });
      assert.equal(replacement.status, "confirmed");
      const waitlist = await db.queryOne("SELECT status FROM neo_booking_waitlist WHERE id = $1", [waiting.id]);
      assert.deepEqual(waitlist, { status: "booked" });
    } finally {
      await worker.close();
    }
  });
});

test("terminal waitlist handoff failure rolls back the notice and advances in join order", async () => {
  await withDatabase(async (db, reconnect) => {
    const scope = await fixture(db);
    const input = { ...scope, startsAt: first };
    const booked = await reserveNeoBooking(db, { ...input, customerKey: "booked", requestKey: "reserve" });
    const entries: Array<{ id: string }> = [];
    for (const customerKey of ["first-in-line", "next-in-line", "last-in-line"]) {
      entries.push(await changeNeoBookingWaitlist(db, { ...input, customerKey, requestKey: customerKey, action: "join" }));
    }
    await db.execute("CREATE TABLE mock_booking_notices (waitlist_id TEXT PRIMARY KEY)");
    await work(db, now);
    await changeNeoBooking(db, { ...scope, bookingId: booked.id, requestKey: "cancel", action: "cancel" });
    const at = "2030-01-07T06:01:00.000Z";
    const worker = reconnect();
    try {
      const handoff: BookingHandoff = async (tx, event) => {
        if (event.kind !== "waitlist_ready") return;
        await tx.execute("INSERT INTO mock_booking_notices VALUES ($1)", [event.waitlistId]);
        if (event.waitlistId === entries[0].id) throw new Error("Synthetic permanent handoff failure.");
      };
      const processed = [await workOnce(worker, at, handoff), await workOnce(worker, at, handoff)];
      const failed = processed.find((command) => command?.status === "dead_letter");
      assert.equal(failed?.attempts, 1);
      await work(worker, at, handoff);
      assert.deepEqual(await db.query("SELECT waitlist_id FROM mock_booking_notices"), [{ waitlist_id: entries[1].id }]);
      assert.deepEqual(await db.query("SELECT status, revision FROM neo_booking_waitlist ORDER BY position"), [
        { status: "waiting", revision: 3 }, { status: "offered", revision: 2 }, { status: "waiting", revision: 1 },
      ]);

      const replacement = await reserveNeoBooking(db, {
        ...input, now: at, customerKey: "next-in-line", requestKey: "reserve-next",
      });
      await changeNeoBooking(db, { ...scope, now: at, bookingId: replacement.id, requestKey: "cancel-next", action: "cancel" });
      const notified: string[] = [];
      await work(worker, at, async (_tx, event) => {
        if (event.kind === "waitlist_ready") notified.push(event.waitlistId);
      });
      assert.deepEqual(notified, [entries[0].id]);
    } finally {
      await worker.close();
    }
  });
});

test("transient waitlist failure keeps the offer until the final worker claim expires", async () => {
  await withDatabase(async (db, reconnect) => {
    const scope = await fixture(db, { ...rules, payment: { amountMinorUnits: 10000, currency: "NGN", holdMinutes: 10 } });
    const input = { ...scope, startsAt: first };
    const hold = await reserveNeoBooking(db, { ...input, customerKey: "held", requestKey: "hold" });
    const head = await changeNeoBookingWaitlist(db, { ...input, customerKey: "head", requestKey: "join-head", action: "join" });
    const next = await changeNeoBookingWaitlist(db, { ...input, customerKey: "next", requestKey: "join-next", action: "join" });
    await changeNeoBooking(db, { ...scope, bookingId: hold.id, requestKey: "cancel", action: "cancel" });
    const retry = await workOnce(db, now, async () => { throw new TransientProviderError("Synthetic interruption."); });
    assert.equal(retry?.status, "retry");
    assert.deepEqual(await db.query("SELECT status FROM neo_booking_waitlist ORDER BY position"),
      [{ status: "offered" }, { status: "waiting" }]);
    let at = retry!.nextAttemptAt;
    for (let attempt = 2; attempt <= retry!.maxAttempts; attempt++) {
      const claim = await claimNextOutboxCommand(db, "abandoned-worker", { now: at, leaseMs: 1, includeScheduledActions: true });
      assert.equal(claim?.id, retry!.id);
      assert.equal(claim?.attempts, attempt);
      at = new Date(Date.parse(at) + 1).toISOString();
    }
    const worker = reconnect();
    try {
      let handoffCalls = 0;
      const failed = await workOnce(worker, at, async () => { handoffCalls++; });
      assert.equal(handoffCalls, 0);
      assert.equal(failed?.id, retry!.id);
      assert.equal(failed?.attempts, retry!.maxAttempts);
      assert.equal(failed?.status, "dead_letter");
      const notified: string[] = [];
      await work(worker, at, async (_tx, event) => {
        if (event.kind === "waitlist_ready") notified.push(event.waitlistId);
      });
      assert.deepEqual(notified, [next.id]);
      const audit = await listNeoWorkspaceAuditEvents(db, { actorUserId: scope.actorUserId, workspaceId: scope.workspaceId });
      assert.equal(audit.filter((entry) => entry.subjectId === head.id && entry.action === "neo.booking.job_failed").length, 1);
    } finally {
      await worker.close();
    }
  });
});

test("a fresh join recovers an idle waitlist without skipping an earlier customer", async () => {
  await withDatabase(async (db) => {
    const scope = await fixture(db, { ...rules, payment: { amountMinorUnits: 10000, currency: "NGN", holdMinutes: 10 } });
    const input = { ...scope, startsAt: first };
    const hold = await reserveNeoBooking(db, { ...input, customerKey: "held", requestKey: "hold" });
    const head = await changeNeoBookingWaitlist(db, { ...input, customerKey: "head", requestKey: "join-head", action: "join" });
    const later = { ...input, customerKey: "later", requestKey: "join-later", action: "join" as const };
    const trailing = await changeNeoBookingWaitlist(db, later);
    await changeNeoBooking(db, { ...scope, bookingId: hold.id, requestKey: "cancel", action: "cancel" });

    const attempted: string[] = [];
    const failHandoff: BookingHandoff = async (_tx, event) => {
      if (event.kind !== "waitlist_ready") assert.fail("Unexpected booking notice");
      attempted.push(event.waitlistId);
      throw new Error("Synthetic permanent handoff failure.");
    };
    assert.equal((await workOnce(db, now, failHandoff))?.status, "dead_letter");
    assert.equal((await workOnce(db, now, failHandoff))?.status, "dead_letter");
    assert.equal(await workOnce(db, now, failHandoff), undefined);
    assert.deepEqual(attempted, [head.id, trailing.id]);

    assert.deepEqual(await changeNeoBookingWaitlist(db, later), trailing);
    assert.equal(await workOnce(db, now, failHandoff), undefined);
    assert.deepEqual(await changeNeoBookingWaitlist(db, { ...later, requestKey: "fresh-join" }), trailing);
    assert.deepEqual(await changeNeoBookingWaitlist(db, { ...later, requestKey: "join-while-offered" }), trailing);
    const delivered: string[] = [];
    await work(db, now, async (_tx, event) => {
      if (event.kind === "waitlist_ready") delivered.push(event.waitlistId);
    });
    assert.deepEqual(delivered, [head.id]);
  });
});

type BookingHandoff = NonNullable<Parameters<typeof buildNeoBookingOutboxHandler>[0]>;

async function workOnce(db: AppDatabase, at: string, handoff: BookingHandoff) {
  return (await runDurableWorkerOnce(db, {
    inbox: () => assert.fail("Unexpected inbox work"),
    outbox: () => assert.fail("Unexpected external outbox work"),
    scheduledOutbox: buildNeoBookingOutboxHandler(handoff),
  }, { now: at })).outbox;
}

async function work(db: AppDatabase, at: string, handoff: BookingHandoff = async () => {}) {
  for (let index = 0; index < 30; index++) {
    const command = await workOnce(db, at, handoff);
    if (!command) return;
    assert.equal(command.status, "completed");
  }
  assert.fail("Unexpectedly large booking queue");
}

async function readStatus(db: AppDatabase, id: string) {
  return await db.queryOne<{ status: string }>("SELECT status FROM neo_bookings WHERE id = $1", [id]);
}
