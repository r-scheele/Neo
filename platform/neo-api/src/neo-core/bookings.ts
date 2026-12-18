import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  DeferredCommandError, enqueueOutboxCommand, NEO_SCHEDULED_COMMAND, type OutboxCommand, type ScheduledOutboxHandler,
} from "../shared/durable-queue";
import {
  bookingInstant, bookingRules, generateBookingTimes, localBookingDate, NeoBookingError, type BookingTime, type NeoBookingRules,
} from "./booking-availability";
import { hasNeoProgrammeBookingPaymentRule, readNeoProgrammeBookingReceipt } from "./programme-payment-intents";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

const DOMAIN = "neo_core";
export const NEO_BOOKING_COMMAND_CONTRACT = "neo-booking-v1";
const SUBJECT = "neo_booking";
const MINUTE = 60_000;

type Scope = { workspaceId: string; scheduleId: string };
type Operator = Scope & { actorUserId: string; now?: string };
type Schedule = Scope & { rules: NeoBookingRules };
type BookingRow = {
  id: string; customer_key: string; status: "held" | "confirmed" | "cancelled" | "expired";
  starts_at: Date; ends_at: Date; expires_at: Date | null; revision: number; payment_evidence_key: string | null;
};
type WaitlistRow = {
  id: string; customer_key: string; starts_at: Date; status: "waiting" | "offered" | "booked" | "left";
  revision: number; position: string;
};
type Booking = ReturnType<typeof bookingResult>;
type JobKind = "expire" | "confirmed" | "rescheduled" | "cancelled" | "reminder" | "waitlist_ready";
type Job = { scheduleId: string; kind: JobKind; subjectId: string; revision: number; dueAt: string };
type BookingHandoff = Scope & {
  idempotencyKey: string; now: string;
} & (
  | { kind: "confirmed" | "rescheduled" | "cancelled" | "reminder"; booking: Booking }
  | { kind: "waitlist_ready"; waitlistId: string; customerKey: string; startsAt: string; revision: number }
);

const JOB_KINDS = new Set<JobKind>(["expire", "confirmed", "rescheduled", "cancelled", "reminder", "waitlist_ready"]);

function requiredText(value: string, label: string): string {
  if (typeof value !== "string" || value.length > 160 || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new NeoBookingError("invalid_input", `${label} is invalid.`);
  }
  return value.trim();
}

function digest(values: unknown) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function bookingResult(row: BookingRow) {
  return {
    id: row.id, customerKey: row.customer_key, status: row.status, revision: row.revision,
    startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
    expiresAt: row.expires_at?.toISOString() ?? null,
  };
}

async function audit(db: AppDatabase, scope: Scope, action: string, id: string, now: string, actorUserId?: string, subjectType = SUBJECT, metadata: Record<string, unknown> = {}) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: scope.workspaceId, actor: actorUserId ? { type: "user", userId: actorUserId } : { type: "system" },
    action: `neo.booking.${action}`, subjectType, subjectId: id, metadata: { scheduleId: scope.scheduleId, ...metadata }, now,
  });
}

export async function createNeoBookingSchedule(db: AppDatabase, input: Omit<Operator, "scheduleId"> & {
  name: string; rules: NeoBookingRules;
}) {
  const now = bookingInstant(input.now ?? new Date().toISOString());
  const name = requiredText(input.name, "Schedule name");
  const rules = bookingRules(input.rules);
  return await db.transaction(async (tx) => {
    const workspace = await lockWorkspace(tx, input.workspaceId);
    if (!workspace) throw new NeoBookingError("not_found", "Workspace is unavailable.");
    await resolveNeoCoreTenantContext(tx, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "programme.manage" });
    const payment = rules.payment;
    if (payment?.programmeRule && !await hasNeoProgrammeBookingPaymentRule(tx, {
      workspaceId: input.workspaceId, ...payment.programmeRule,
      amountMinorUnits: payment.amountMinorUnits, currency: payment.currency,
    })) {
      throw new NeoBookingError("invalid_input", "Choose a booking payment rule with the same amount and currency.");
    }
    const scheduleId = randomUUID();
    await tx.execute("INSERT INTO neo_booking_schedules (workspace_id, id, name, rules_json) VALUES ($1, $2, $3, $4)",
      [input.workspaceId, scheduleId, name, JSON.stringify(rules)]);
    await audit(tx, { workspaceId: input.workspaceId, scheduleId }, "schedule_created", scheduleId, now, input.actorUserId, "neo_booking_schedule");
    return { scheduleId, name, rules };
  });
}

async function lockWorkspace(db: AppDatabase, workspaceId: string) {
  return await db.queryOne<{ status: string }>("SELECT status FROM neo_workspaces WHERE id = $1 FOR SHARE", [workspaceId]);
}

async function loadSchedule(db: AppDatabase, { workspaceId, scheduleId }: Scope, lock = false): Promise<Schedule | undefined> {
  // Serialize slot changes while allowing payment refunds to append a notice referencing the schedule.
  const row = await db.queryOne<{ rules_json: NeoBookingRules }>(
    `SELECT rules_json FROM neo_booking_schedules WHERE workspace_id = $1 AND id = $2${lock ? " FOR NO KEY UPDATE" : ""}`,
    [workspaceId, scheduleId],
  );
  return row && { workspaceId, scheduleId, rules: row.rules_json };
}

async function operatorMutation<T>(db: AppDatabase, input: Operator, change: (tx: AppDatabase, schedule: Schedule, now: string) => Promise<T>) {
  return await db.transaction(async (tx) => {
    const context = { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "programme.manage" as const };
    await resolveNeoCoreTenantContext(tx, context);
    const schedule = await loadSchedule(tx, input, true);
    if (!schedule) throw new NeoBookingError("not_found", "Schedule is unavailable.");
    await lockWorkspace(tx, schedule.workspaceId);
    await resolveNeoCoreTenantContext(tx, context);
    return await change(tx, schedule, bookingInstant(input.now ?? new Date().toISOString()));
  });
}

async function occupancy(db: AppDatabase, scope: Scope, slots: BookingTime[], now: string, excludeId?: string) {
  if (!slots.length) return [];
  const rows = await db.query<{ occupied_from: Date; occupied_until: Date }>(
    `SELECT occupied_from, occupied_until FROM neo_bookings
     WHERE workspace_id = $1 AND schedule_id = $2 AND occupied_from < $4 AND occupied_until > $3
       AND (status = 'confirmed' OR (status = 'held' AND expires_at > $5))
       AND ($6::text IS NULL OR id <> $6)`,
    [scope.workspaceId, scope.scheduleId, slots[0].occupiedFrom, slots.at(-1)!.occupiedUntil, now, excludeId ?? null],
  );
  const changes = new Map<number, number>();
  for (const row of rows) {
    const start = row.occupied_from.getTime();
    const end = row.occupied_until.getTime();
    changes.set(start, (changes.get(start) ?? 0) + 1);
    changes.set(end, (changes.get(end) ?? 0) - 1);
  }
  return [...changes].sort(([a], [b]) => a - b);
}

export async function listNeoBookingAvailability(db: AppDatabase, input: Operator & { fromDate: string; throughDate: string }) {
  const now = bookingInstant(input.now ?? new Date().toISOString());
  await resolveNeoCoreTenantContext(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "programme.read" });
  const schedule = await loadSchedule(db, input);
  if (!schedule) throw new NeoBookingError("not_found", "Schedule is unavailable.");
  const slots = generateBookingTimes(schedule.rules, input.fromDate, input.throughDate).filter((slot) => slot.occupiedFrom > now);
  const changes = await occupancy(db, schedule, slots, now);
  let index = 0;
  let active = 0;
  return slots.map((slot) => {
    const start = Date.parse(slot.occupiedFrom);
    const end = Date.parse(slot.occupiedUntil);
    while (index < changes.length && changes[index][0] <= start) active += changes[index++][1];
    let peak = active;
    while (index < changes.length && changes[index][0] < end) {
      active += changes[index++][1];
      peak = Math.max(peak, active);
    }
    return { startsAt: slot.startsAt, endsAt: slot.endsAt, remaining: schedule.rules.capacity - peak };
  });
}

function requireSlot(rules: NeoBookingRules, startsAt: string, now: string): BookingTime {
  const date = localBookingDate(bookingInstant(startsAt), rules.timeZone);
  const slot = generateBookingTimes(rules, date, date).find((item) => item.startsAt === startsAt);
  if (!slot || slot.occupiedFrom <= now) throw new NeoBookingError("unavailable", "The slot is outside bookable hours.");
  return slot;
}

async function hasCapacity(db: AppDatabase, schedule: Schedule, slot: BookingTime, now: string, excludeId?: string) {
  let active = 0;
  const end = Date.parse(slot.occupiedUntil);
  for (const [instant, change] of await occupancy(db, schedule, [slot], now, excludeId)) {
    if (instant >= end) break;
    active += change;
    if (active >= schedule.rules.capacity) return false;
  }
  return true;
}

async function requireCapacity(db: AppDatabase, schedule: Schedule, slot: BookingTime, now: string, excludeId?: string) {
  if (!await hasCapacity(db, schedule, slot, now, excludeId)) throw new NeoBookingError("unavailable", "The slot is full.");
}

async function withRequest<T>(db: AppDatabase, scope: Scope, requestKey: string, intent: unknown, apply: () => Promise<T>): Promise<T> {
  const key = requiredText(requestKey, "Request key");
  const requestDigest = digest(intent);
  const saved = await db.queryOne<{ request_digest: string; result_json: T }>(
    "SELECT request_digest, result_json FROM neo_booking_requests WHERE workspace_id = $1 AND schedule_id = $2 AND request_key = $3",
    [scope.workspaceId, scope.scheduleId, key],
  );
  if (saved) {
    if (saved.request_digest !== requestDigest) throw new NeoBookingError("conflict", "The request key was already used.");
    return saved.result_json;
  }
  const result = await apply();
  await db.execute(
    "INSERT INTO neo_booking_requests (workspace_id, schedule_id, request_key, request_digest, result_json) VALUES ($1, $2, $3, $4, $5)",
    [scope.workspaceId, scope.scheduleId, key, requestDigest, JSON.stringify(result)],
  );
  return result;
}

export async function reserveNeoBooking(db: AppDatabase, input: Operator & { startsAt: string; customerKey: string; requestKey: string }) {
  const customerKey = requiredText(input.customerKey, "Customer key");
  const startsAt = bookingInstant(input.startsAt);
  return await operatorMutation(db, input, (tx, schedule, now) =>
    withRequest(tx, schedule, input.requestKey, ["reserve", input.actorUserId, customerKey, startsAt], async () => {
      const slot = requireSlot(schedule.rules, startsAt, now);
      await requireCapacity(tx, schedule, slot, now);
      const id = randomUUID();
      const payment = schedule.rules.payment;
      const expiresAt = payment ? new Date(Math.min(Date.parse(slot.occupiedFrom), Date.parse(now) + payment.holdMinutes * MINUTE)).toISOString() : null;
      const row = await tx.queryOne<BookingRow>(
        `INSERT INTO neo_bookings (workspace_id, schedule_id, id, customer_key, starts_at, ends_at, occupied_from, occupied_until, status, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [schedule.workspaceId, schedule.scheduleId, id, customerKey, startsAt, slot.endsAt, slot.occupiedFrom, slot.occupiedUntil,
          payment ? "held" : "confirmed", expiresAt],
      );
      const booking = bookingResult(row!);
      await markWaitlistBooked(tx, schedule, booking, now, input.actorUserId);
      await queueBookingState(tx, schedule, booking, "confirmed", now);
      await audit(tx, schedule, booking.status, id, now, input.actorUserId, SUBJECT, { startsAt, expiresAt });
      return booking;
    }));
}

async function loadBooking(db: AppDatabase, scope: Scope, id: string) {
  return await db.queryOne<BookingRow>("SELECT * FROM neo_bookings WHERE workspace_id = $1 AND schedule_id = $2 AND id = $3",
    [scope.workspaceId, scope.scheduleId, id]);
}

function isActive(booking: Booking, now: string) {
  return (booking.status === "confirmed" || (booking.status === "held" && booking.expiresAt! > now)) && booking.startsAt > now;
}

export async function changeNeoBooking(db: AppDatabase, input: Operator & { bookingId: string; requestKey: string } & (
  { action: "cancel" } | { action: "reschedule"; startsAt: string }
)) {
  if (input.action !== "cancel" && input.action !== "reschedule") throw new NeoBookingError("invalid_input", "Unknown booking action.");
  const nextStart = input.action === "reschedule" ? bookingInstant(input.startsAt) : null;
  return await operatorMutation(db, input, (tx, schedule, now) =>
    withRequest(tx, schedule, input.requestKey, [input.action, input.actorUserId, input.bookingId, nextStart], async () => {
      const previous = await loadBooking(tx, schedule, input.bookingId);
      if (!previous) throw new NeoBookingError("not_found", "Booking is unavailable.");
      const before = bookingResult(previous);
      if (!isActive(before, now)) throw new NeoBookingError("conflict", "The booking can no longer be changed.");
      if (nextStart === before.startsAt) return before;
      let row: BookingRow | undefined;
      if (nextStart) {
        const slot = requireSlot(schedule.rules, nextStart, now);
        await requireCapacity(tx, schedule, slot, now, before.id);
        const expiresAt = before.expiresAt && (before.expiresAt < slot.occupiedFrom ? before.expiresAt : slot.occupiedFrom);
        row = await tx.queryOne<BookingRow>(
          `UPDATE neo_bookings SET starts_at = $4, ends_at = $5, occupied_from = $6, occupied_until = $7,
             expires_at = $8, revision = revision + 1 WHERE workspace_id = $1 AND schedule_id = $2 AND id = $3 RETURNING *`,
          [schedule.workspaceId, schedule.scheduleId, before.id, nextStart, slot.endsAt, slot.occupiedFrom, slot.occupiedUntil, expiresAt],
        );
      } else {
        row = await finishBooking(tx, schedule, before.id, "cancelled");
      }
      const result = bookingResult(row!);
      if (nextStart) {
        await markWaitlistBooked(tx, schedule, result, now, input.actorUserId);
        await queueBookingState(tx, schedule, result, "rescheduled", now);
      } else if (before.status === "confirmed") {
        await queueJob(tx, schedule, { kind: "cancelled", subjectId: result.id, revision: result.revision, dueAt: now }, now);
      }
      await offerWaitlist(tx, schedule, before.startsAt, now);
      await audit(tx, schedule, nextStart ? "rescheduled" : "cancelled", before.id, now, input.actorUserId, SUBJECT,
        { previousStartsAt: before.startsAt, startsAt: result.startsAt, revision: result.revision });
      return result;
    }));
}

async function finishBooking(db: AppDatabase, scope: Scope, id: string, status: "cancelled" | "expired") {
  return await db.queryOne<BookingRow>(
    `UPDATE neo_bookings SET status = $4, expires_at = NULL, revision = revision + 1
     WHERE workspace_id = $1 AND schedule_id = $2 AND id = $3 RETURNING *`,
    [scope.workspaceId, scope.scheduleId, id, status],
  );
}

export async function confirmNeoBookingPayment(db: AppDatabase, input: Operator & { bookingId: string; intentId: string }) {
  const intentId = requiredText(input.intentId, "Payment intent");
  return await operatorMutation(db, input, async (tx, schedule, now) => {
    await resolveNeoCoreTenantContext(tx, { actorUserId: input.actorUserId, workspaceId: schedule.workspaceId, permission: "payment.manage" });
    const row = await loadBooking(tx, schedule, input.bookingId);
    const payment = schedule.rules.payment;
    if (!row || !payment) throw new NeoBookingError("not_found", "Payable booking is unavailable.");
    const before = bookingResult(row);
    const evidenceKey = digest(intentId);
    const replay = before.status === "confirmed" && row.payment_evidence_key === evidenceKey;
    if (!replay && (before.status !== "held" || !isActive(before, now))) {
      throw new NeoBookingError("conflict", "The payment hold is no longer active.");
    }
    const receipt = payment.programmeRule && await readNeoProgrammeBookingReceipt(tx, {
      workspaceId: schedule.workspaceId, submissionId: before.customerKey, intentId,
      amountMinorUnits: payment.amountMinorUnits, currency: payment.currency, now,
      instanceId: payment.programmeRule.instanceId, ruleKey: payment.programmeRule.ruleKey,
    });
    if (!receipt) {
      throw new NeoBookingError("payment_unverified", "Verified payment for this booking is required.");
    }
    if (replay) return before;
    const verifiedAt = input.now ? now : new Date().toISOString();
    if (!isActive(before, verifiedAt)) throw new NeoBookingError("conflict", "The payment hold is no longer active.");
    const confirmed = await tx.queryOne<BookingRow>(
      `UPDATE neo_bookings SET status = 'confirmed', expires_at = NULL, payment_evidence_key = $4, revision = revision + 1
       WHERE workspace_id = $1 AND schedule_id = $2 AND id = $3 RETURNING *`,
      [schedule.workspaceId, schedule.scheduleId, before.id, evidenceKey],
    ).catch((error: unknown) => {
      if ((error as { code?: string })?.code === "23505") throw new NeoBookingError("payment_unverified", "Payment evidence was already used.");
      throw error;
    });
    const result = bookingResult(confirmed!);
    await queueBookingState(tx, schedule, result, "confirmed", verifiedAt);
    await audit(tx, schedule, "payment_confirmed", result.id, verifiedAt, input.actorUserId);
    return result;
  });
}

export async function changeNeoBookingWaitlist(db: AppDatabase, input: Operator & {
  startsAt: string; customerKey: string; requestKey: string; action: "join" | "leave";
}) {
  if (input.action !== "join" && input.action !== "leave") throw new NeoBookingError("invalid_input", "Unknown waitlist action.");
  const startsAt = bookingInstant(input.startsAt);
  const customerKey = requiredText(input.customerKey, "Customer key");
  return await operatorMutation(db, input, (tx, schedule, now) =>
    withRequest(tx, schedule, input.requestKey, [input.action, input.actorUserId, customerKey, startsAt], async () => {
      const values = [schedule.workspaceId, schedule.scheduleId, startsAt, customerKey];
      const previous = await tx.queryOne<WaitlistRow>(
        "SELECT * FROM neo_booking_waitlist WHERE workspace_id = $1 AND schedule_id = $2 AND starts_at = $3 AND customer_key = $4", values,
      );
      if (input.action === "leave") {
        if (!previous) throw new NeoBookingError("not_found", "Waitlist entry is unavailable.");
        if (previous.status === "booked") throw new NeoBookingError("conflict", "The slot was booked.");
        if (previous.status !== "left") {
          await changeWaitlistStatus(tx, schedule, previous.id, "left");
          if (previous.status === "offered") await offerWaitlist(tx, schedule, startsAt, now);
          await audit(tx, schedule, "waitlist_left", previous.id, now, input.actorUserId, "neo_booking_waitlist");
        }
        return { id: previous.id, status: "left" as const };
      }
      const slot = requireSlot(schedule.rules, startsAt, now);
      if (previous?.status === "offered") return { id: previous.id, status: previous.status };
      if (previous?.status === "waiting") {
        const outstanding = await tx.queryOne(
          `SELECT 1 FROM neo_booking_waitlist
           WHERE workspace_id = $1 AND schedule_id = $2 AND starts_at = $3 AND status = 'offered'`,
          [schedule.workspaceId, schedule.scheduleId, startsAt],
        );
        const offeredId = outstanding ? undefined : await offerWaitlist(tx, schedule, startsAt, now);
        return { id: previous.id, status: offeredId === previous.id ? "offered" as const : previous.status };
      }
      if (await hasCapacity(tx, schedule, slot, now)) throw new NeoBookingError("conflict", "This slot is available to book.");
      const id = previous?.id ?? randomUUID();
      await tx.execute(
        `INSERT INTO neo_booking_waitlist (workspace_id, schedule_id, starts_at, customer_key, id, status)
         VALUES ($1, $2, $3, $4, $5, 'waiting')
         ON CONFLICT (workspace_id, schedule_id, starts_at, customer_key) DO UPDATE
         SET status = 'waiting', position = DEFAULT, revision = neo_booking_waitlist.revision + 1`,
        [...values, id],
      );
      await audit(tx, schedule, "waitlist_joined", id, now, input.actorUserId, "neo_booking_waitlist");
      return { id, status: "waiting" as const };
    }));
}

async function changeWaitlistStatus(db: AppDatabase, scope: Scope, id: string, status: WaitlistRow["status"]) {
  return await db.queryOne<WaitlistRow>(
    `UPDATE neo_booking_waitlist SET status = $4, revision = revision + 1
     WHERE workspace_id = $1 AND schedule_id = $2 AND id = $3 RETURNING *`,
    [scope.workspaceId, scope.scheduleId, id, status],
  );
}

async function markWaitlistBooked(db: AppDatabase, scope: Scope, booking: Booking, now: string, actorUserId: string) {
  const row = await db.queryOne<{ id: string }>(
    `UPDATE neo_booking_waitlist SET status = 'booked', revision = revision + 1
     WHERE workspace_id = $1 AND schedule_id = $2 AND starts_at = $3 AND customer_key = $4
       AND status IN ('offered', 'waiting') RETURNING id`,
    [scope.workspaceId, scope.scheduleId, booking.startsAt, booking.customerKey],
  );
  if (row) await audit(db, scope, "waitlist_booked", row.id, now, actorUserId, "neo_booking_waitlist");
}

async function offerWaitlist(db: AppDatabase, schedule: Schedule, startsAt: string, now: string, afterPosition?: string) {
  const waiting = await db.queryOne<WaitlistRow>(
    `SELECT * FROM neo_booking_waitlist WHERE workspace_id = $1 AND schedule_id = $2 AND starts_at = $3
       AND status = 'waiting' AND ($4::bigint IS NULL OR position > $4) ORDER BY position LIMIT 1`,
    [schedule.workspaceId, schedule.scheduleId, startsAt, afterPosition ?? null],
  );
  if (!waiting || !await waitlistSlotAvailable(db, schedule, startsAt, now)) return;
  const offered = (await changeWaitlistStatus(db, schedule, waiting.id, "offered"))!;
  await queueJob(db, schedule, { kind: "waitlist_ready", subjectId: offered.id, revision: offered.revision, dueAt: now }, now);
  await audit(db, schedule, "waitlist_offered", offered.id, now, undefined, "neo_booking_waitlist");
  return offered.id;
}

async function loadCurrentOffer(db: AppDatabase, scope: Scope, job: Job) {
  return await db.queryOne<WaitlistRow>(
    `SELECT * FROM neo_booking_waitlist WHERE workspace_id = $1 AND schedule_id = $2 AND id = $3
       AND status = 'offered' AND revision = $4`,
    [scope.workspaceId, scope.scheduleId, job.subjectId, job.revision],
  );
}

async function returnWaitlistOffer(db: AppDatabase, scope: Scope, entry: WaitlistRow, now: string) {
  await changeWaitlistStatus(db, scope, entry.id, "waiting");
  await audit(db, scope, "waitlist_returned", entry.id, now, undefined, "neo_booking_waitlist");
}

async function waitlistSlotAvailable(db: AppDatabase, schedule: Schedule, startsAt: string, now: string) {
  try {
    return await hasCapacity(db, schedule, requireSlot(schedule.rules, startsAt, now), now);
  } catch (error) {
    if (error instanceof NeoBookingError && error.code === "unavailable") return false;
    throw error;
  }
}

async function queueBookingState(db: AppDatabase, schedule: Schedule, booking: Booking, kind: "confirmed" | "rescheduled", now: string) {
  const subject = { subjectId: booking.id, revision: booking.revision };
  if (booking.expiresAt) {
    await queueJob(db, schedule, { ...subject, kind: "expire", dueAt: booking.expiresAt }, now);
    return;
  }
  await queueJob(db, schedule, { ...subject, kind, dueAt: now }, now);
  if (schedule.rules.reminderMinutes !== undefined) {
    const dueAt = new Date(Date.parse(booking.startsAt) - schedule.rules.reminderMinutes * MINUTE).toISOString();
    if (dueAt > now) await queueJob(db, schedule, { ...subject, kind: "reminder", dueAt }, now);
  }
}

function jobKey(workspaceId: string, job: Job) {
  return digest([workspaceId, job.scheduleId, job.kind, job.subjectId, job.revision, job.dueAt]);
}

async function queueJob(db: AppDatabase, scope: Scope, item: Omit<Job, "scheduleId">, now: string) {
  const payload: Job = { scheduleId: scope.scheduleId, ...item };
  const key = jobKey(scope.workspaceId, payload);
  await enqueueOutboxCommand(db, {
    tenantId: scope.workspaceId, domain: DOMAIN, commandContractVersion: NEO_BOOKING_COMMAND_CONTRACT,
    commandType: NEO_SCHEDULED_COMMAND, aggregateType: SUBJECT, aggregateId: key, actionId: key, payload,
    idempotencyKey: `neo-booking:${key}`, orderingSequence: 0, provider: "internal", notBefore: item.dueAt, maxAttempts: 4, now,
  });
}

function readJob(command: OutboxCommand): Job | undefined {
  const payload = command.payload as Partial<Job> | null;
  if (command.commandType !== NEO_SCHEDULED_COMMAND || command.domain !== DOMAIN || command.commandContractVersion !== NEO_BOOKING_COMMAND_CONTRACT
    || command.aggregateType !== SUBJECT || command.aggregateId !== command.actionId || !payload
    || typeof payload.scheduleId !== "string" || typeof payload.subjectId !== "string" || typeof payload.dueAt !== "string"
    || !JOB_KINDS.has(payload.kind!) || !Number.isSafeInteger(payload.revision) || payload.revision! < 1) {
    return undefined;
  }
  try {
    bookingInstant(payload.dueAt);
  } catch {
    return undefined;
  }
  const job = payload as Job;
  const key = jobKey(command.tenantId, job);
  return command.actionId === key && command.idempotencyKey === `neo-booking:${key}` ? job : undefined;
}

export async function handoffNeoBookingNotice(db: AppDatabase, event: BookingHandoff) {
  const target = "booking" in event
    ? { id: event.booking.id, customerKey: event.booking.customerKey, startsAt: event.booking.startsAt, revision: event.booking.revision }
    : { id: event.waitlistId, customerKey: event.customerKey, startsAt: event.startsAt, revision: event.revision };
  await db.execute(
    `INSERT INTO neo_booking_notices
       (workspace_id, schedule_id, id, subject_id, customer_key, kind, starts_at, revision, delivered_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (workspace_id, id) DO NOTHING`,
    [event.workspaceId, event.scheduleId, event.idempotencyKey, target.id, target.customerKey, event.kind, target.startsAt, target.revision, event.now],
  );
}

export async function listNeoBookingNotices(db: AppDatabase, input: Operator) {
  await resolveNeoCoreTenantContext(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "programme.read" });
  return await db.query<{ id: string; subject_id: string; customer_key: string; kind: BookingHandoff["kind"] | "payment_refunded"; starts_at: Date; revision: number; delivered_at: Date }>(
    `SELECT id, subject_id, customer_key, kind, starts_at, revision, delivered_at FROM neo_booking_notices
     WHERE workspace_id = $1 AND schedule_id = $2 ORDER BY delivered_at DESC, id DESC LIMIT 100`,
    [input.workspaceId, input.scheduleId],
  );
}

export function buildNeoBookingOutboxHandler(handoff?: (tx: AppDatabase, event: BookingHandoff) => Promise<void>): ScheduledOutboxHandler {
  async function deliver(db: AppDatabase, event: BookingHandoff) {
    // Commit the in-app notice or a downstream command with the booking job.
    if (!handoff) throw new DeferredCommandError(new Date(Date.parse(event.now) + 15 * MINUTE).toISOString());
    await handoff(db, event);
  }
  return {
    async lockScope(db, command) {
      const job = readJob(command);
      if (!job) return;
      await loadSchedule(db, { workspaceId: command.tenantId, scheduleId: job.scheduleId }, true);
      await lockWorkspace(db, command.tenantId);
    },
    async execute(db, command, now) {
      const job = readJob(command);
      if (!job) throw new Error("Invalid booking command.");
      if (job.dueAt > now) throw new DeferredCommandError(job.dueAt);
      const scope = { workspaceId: command.tenantId, scheduleId: job.scheduleId };
      const schedule = await loadSchedule(db, scope);
      const workspace = await db.queryOne<{ status: string }>("SELECT status FROM neo_workspaces WHERE id = $1", [scope.workspaceId]);
      if (!schedule || !workspace) return { outcome: "scope_unavailable" };
      const event = { ...scope, idempotencyKey: command.idempotencyKey, now };
      if (job.kind === "waitlist_ready") {
        const entry = await loadCurrentOffer(db, scope, job);
        if (workspace.status !== "active" || !entry) return { outcome: "stale" };
        const startsAt = entry.starts_at.toISOString();
        if (!await waitlistSlotAvailable(db, schedule, startsAt, now)) {
          await returnWaitlistOffer(db, scope, entry, now);
          return { outcome: "unavailable" };
        }
        await deliver(db, { ...event, kind: job.kind, waitlistId: entry.id, customerKey: entry.customer_key, startsAt, revision: entry.revision });
        await audit(db, scope, "waitlist_handed_off", entry.id, now, undefined, "neo_booking_waitlist");
        return { outcome: "handed_off" };
      }
      const record = await loadBooking(db, scope, job.subjectId);
      if (!record || record.revision !== job.revision) return { outcome: "stale" };
      const booking = bookingResult(record);
      if (job.kind === "expire") {
        if (booking.status !== "held" || !booking.expiresAt) return { outcome: "stale" };
        if (booking.expiresAt > now) throw new DeferredCommandError(booking.expiresAt);
        await finishBooking(db, scope, booking.id, "expired");
        if (workspace.status === "active") await offerWaitlist(db, schedule, booking.startsAt, now);
        await audit(db, scope, "expired", booking.id, now);
        return { outcome: "expired" };
      }
      const current = job.kind === "cancelled" ? booking.status === "cancelled" : booking.status === "confirmed" && booking.startsAt > now;
      if (workspace.status !== "active" || !current) return { outcome: "stale" };
      await deliver(db, { ...event, kind: job.kind, booking });
      await audit(db, scope, `${job.kind}_handed_off`, booking.id, now);
      return { outcome: "handed_off" };
    },
    async recordFailure(db, command, now) {
      const job = readJob(command);
      if (!job) return;
      const scope = { workspaceId: command.tenantId, scheduleId: job.scheduleId };
      const schedule = await loadSchedule(db, scope);
      if (!schedule) return;
      await audit(db, scope, command.status === "retry" ? "job_retry" : "job_failed", job.subjectId, now, undefined,
        job.kind === "waitlist_ready" ? "neo_booking_waitlist" : SUBJECT);
      if (command.status === "dead_letter" && job.kind === "waitlist_ready") {
        const entry = await loadCurrentOffer(db, scope, job);
        if (!entry) return;
        await returnWaitlistOffer(db, scope, entry, now);
        if ((await lockWorkspace(db, scope.workspaceId))?.status === "active") {
          // Keep the failed customer's position for a future offer and advance this handoff.
          await offerWaitlist(db, schedule, entry.starts_at.toISOString(), now, entry.position);
        }
      }
    },
  };
}
