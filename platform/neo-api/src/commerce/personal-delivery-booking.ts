// ENG-PLAN-0967 Phases B and C: confirm, book, cancel and track a TEST delivery for a personal item.
// The courier is injected and sandbox only. Nothing here pays, messages or marks an item sold.
// No worker or route calls runDeliveryBooking yet; without an injected courier every attempt waits.
import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { executeOperationalEffect } from "../shared/operations/convergence-scanner";
import { claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation, readBoundDomainConfirmation } from "../shared/platform/domain-confirmation";
import { canTransitionShipmentStatus } from "../shared/shipments";
import type { ShipmentStatus } from "../shared/domain";
import {
  approvals, audit, CONFIRMATION_MS, confirmations, currentQuotes, DeliveryUnavailableError, digestOf, locked, points,
  termsDigest, unavailable, withArrangement,
  type Arrangement, type BookingPayload, type DeliveryActor, type DeliveryDeps, type DeliveryPackage, type DeliveryPoint,
  type QuoteRow, type TestCourier,
} from "./personal-delivery";

export type SandboxCourier = TestCourier & {
  /** Must be idempotent on `reference`. A thrown error means the outcome is unknown, never that it failed. */
  book(input: { kind: "personal_simulation"; reference: string; quantity: number; package: DeliveryPackage;
    collectAfter: string; collectBefore: string; pickup: DeliveryPoint; destination: DeliveryPoint }):
    Promise<{ booked: true; courierReference: string } | { booked: false }>;
  /** `refused` only when the courier proves it will never hold this booking. */
  lookup(input: { reference: string }): Promise<{ status: "booked"; courierReference: string } | { status: "refused" | "unknown" }>;
  cancel(input: { reference: string; courierReference: string }): Promise<{ cancelled: boolean }>;
  /** Verifies the signature and returns the event. Throws before anything is written. */
  readEvent(body: string, signature: string): { eventId: string; courierReference: string; status: ShipmentStatus };
};

export type BookingDeps = Omit<DeliveryDeps, "couriers"> & {
  couriers?: SandboxCourier[];
  /** Operational hold check. Defaults to the shared logistics booking guard. */
  guard?: (effect: () => Promise<void>, scopes: { itemReference: string; arrangementId: string }) => Promise<void>;
};

export type BookingState = "pending" | "started" | "unknown" | "booked" | "not_booked" | "cancel_requested" | "cancelled";

type Attempt = {
  reference: string; tenant_id: string; arrangement_id: string; arrangement_revision: number; exchange_id: string;
  buyer_id: string; owner_id: string; item_reference: string; quantity: number; quote_id: string; courier: string;
  fee_kobo: string | number; payer: "buyer" | "owner"; state: BookingState; tracking_status: ShipmentStatus | null;
  courier_reference: string | null;
};

export const TEST_BOOKING_NOTICE = "Test only: no courier is sent and no payment is taken.";
const CALL_TIMEOUT_MS = 10_000;
const BEFORE_PICKUP: (ShipmentStatus | null)[] = ["booked", "pickup_scheduled"];
class StaleBooking extends Error {}

const bookingDigest = (arrangement: Arrangement, terms: string, quote: QuoteRow) =>
  digestOf({ terms, revision: arrangement.revision, quote: quote.id, fee: Number(quote.fee_kobo), courier: quote.courier });

async function agreedQuote(tx: AppDatabase, arrangement: Arrangement, quoteId: string) {
  const quote = (await currentQuotes(tx, arrangement)).find((row) => row.id === quoteId);
  if (!quote || !arrangement.terms) throw new StaleBooking("That delivery price is no longer available. Ask for new prices.");
  const rows = await points(tx, arrangement.id);
  return { quote, rows, digest: bookingDigest(arrangement, termsDigest(arrangement, rows), quote) };
}

const bookedBy = (tx: AppDatabase, arrangement: Arrangement, digest: string) => approvals(tx, arrangement, digest, "booking");

async function assertUnitFree(tx: AppDatabase, itemReference: string, wanted: number, available: number, except = "") {
  // Every attempt that may have left, is leaving or has arrived counts, across all buyers.
  const held = await tx.queryOne<{ n: number }>(`SELECT COALESCE(SUM(quantity),0)::int AS n FROM personal_delivery_attempts
    WHERE item_reference=$1 AND reference<>$2 AND state NOT IN ('not_booked','cancelled')`, [itemReference, except]);
  if (held!.n + wanted > available) throw new StaleBooking("That item is already being delivered.");
}

async function review(db: AppDatabase, deps: BookingDeps, actor: DeliveryActor, id: string, quoteId: string,
  sessionId: string, actionType: "booking" | "dispatch") {
  return withArrangement(db, deps, actor, id, async (tx, { arrangement, side }) => {
    const { quote, digest } = await agreedQuote(tx, arrangement, quoteId);
    const agreed = await bookedBy(tx, arrangement, digest);
    const terms = arrangement.terms!;
    const payerId = terms.payer === "buyer" ? arrangement.buyer_id : arrangement.owner_id;
    if (actionType === "booking" && actor.userId !== payerId && !agreed.has(payerId)) {
      throw new Error("The payer chooses the courier first: that is the person paying for delivery.");
    }
    if (actionType === "dispatch") {
      if (side !== "pickup") throw unavailable();
      if (!agreed.has(arrangement.buyer_id) || !agreed.has(arrangement.owner_id)) {
        throw new Error("Both of you need to approve this delivery price first.");
      }
    }
    const payload: BookingPayload = { arrangementId: id, revision: arrangement.revision, digest, quoteId, reference: randomUUID() };
    const { token } = await createDomainConfirmation(tx, confirmations, {
      tenantId: actor.tenantId, actionType, actorId: actor.userId, subjectId: id, sessionId, payload,
      displayedSummary: actionType === "booking" ? "Approve this test delivery price" : "Book test delivery",
      idempotencyKey: randomUUID(),
      expiresAt: new Date(Math.min(Date.now() + CONFIRMATION_MS, quote.valid_until.getTime())).toISOString(),
    });
    return { token, notice: TEST_BOOKING_NOTICE, courier: quote.courier, feeKobo: Number(quote.fee_kobo), payer: terms.payer,
      window: quote.delivery_window };
  });
}

export const reviewDeliveryBooking = (db: AppDatabase, deps: BookingDeps, actor: DeliveryActor, id: string,
  quoteId: string, sessionId: string) => review(db, deps, actor, id, quoteId, sessionId, "booking");
export const reviewTestBooking = (db: AppDatabase, deps: BookingDeps, actor: DeliveryActor, id: string,
  quoteId: string, sessionId: string) => review(db, deps, actor, id, quoteId, sessionId, "dispatch");

export async function confirmDeliveryBooking(db: AppDatabase, deps: BookingDeps, actor: DeliveryActor, id: string,
  sessionId: string, token: string, eventId: string): Promise<{ status: "approved" }> {
  const binding = { tenantId: actor.tenantId, actorId: actor.userId, subjectId: id, sessionId, token };
  if ((await readBoundDomainConfirmation(db, confirmations, binding)).status === "completed") return { status: "approved" };
  return withArrangement(db, deps, actor, id, async (tx, { arrangement }) => {
    if ((await readBoundDomainConfirmation(tx, confirmations, binding)).status === "completed") return { status: "approved" as const };
    const claimed = await claimDomainConfirmation(tx, confirmations, { ...binding, confirmationEventId: eventId });
    const { quoteId, digest, revision } = claimed.payload as BookingPayload;
    if (claimed.actionType !== "booking" || (await agreedQuote(tx, arrangement, quoteId)).digest !== digest) {
      throw new Error("This delivery price changed. Review it again.");
    }
    await tx.execute(`INSERT INTO personal_delivery_decisions
      (arrangement_id,actor_id,action,revision,terms_digest,receipt_reference,review_deadline)
      VALUES ($1,$2,'booking',$3,$4,$5,$6) ON CONFLICT (arrangement_id,actor_id,action,revision)
      DO UPDATE SET terms_digest=EXCLUDED.terms_digest, receipt_reference=EXCLUDED.receipt_reference`,
    [id, actor.userId, revision, digest, claimed.id, claimed.expiresAt]);
    await audit(tx, actor.userId, "approve_booking", id, revision);
    await completeDomainConfirmation(tx, confirmations, { tenantId: actor.tenantId, id: claimed.id, result: { revision } });
    return { status: "approved" as const };
  });
}

/** The owner's separate confirmation. It records the attempt; runDeliveryBooking calls the courier. */
export async function confirmTestBooking(db: AppDatabase, deps: BookingDeps, actor: DeliveryActor, id: string,
  sessionId: string, token: string, eventId: string): Promise<{ reference: string; state: BookingState }> {
  const binding = { tenantId: actor.tenantId, actorId: actor.userId, subjectId: id, sessionId, token };
  // A repeated press answers with the same booking, after a restart, a sale or an expired price too.
  const repeated = async (on: AppDatabase) => {
    const earlier = await readBoundDomainConfirmation(on, confirmations, binding);
    if (earlier.status !== "completed") return;
    const { reference } = earlier.payload as BookingPayload;
    const attempt = await on.queryOne<Attempt>("SELECT * FROM personal_delivery_attempts WHERE reference=$1", [reference]);
    if (!attempt) throw unavailable();
    return { reference, state: attempt.state };
  };
  const done = await repeated(db);
  if (done) return done;
  return withArrangement(db, deps, actor, id, async (tx, { arrangement, item, side }) => {
    const again = await repeated(tx);
    if (again) return again;
    if (side !== "pickup") throw unavailable();
    const claimed = await claimDomainConfirmation(tx, confirmations, { ...binding, confirmationEventId: eventId });
    const { quoteId, digest, reference, revision } = claimed.payload as BookingPayload;
    const current = await agreedQuote(tx, arrangement, quoteId);
    const agreed = await bookedBy(tx, arrangement, current.digest);
    if (claimed.actionType !== "dispatch" || current.digest !== digest
      || !agreed.has(arrangement.buyer_id) || !agreed.has(arrangement.owner_id)) {
      throw new Error("This delivery price changed. Review it again.");
    }
    const terms = arrangement.terms!;
    await assertUnitFree(tx, arrangement.item_reference, terms.quantity, item.quantity);
    await tx.execute(`INSERT INTO personal_delivery_attempts(reference,tenant_id,arrangement_id,arrangement_revision,exchange_id,
      buyer_id,owner_id,item_reference,quantity,quote_id,courier,fee_kobo,payer) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [reference, actor.tenantId, id, revision, arrangement.exchange_id, arrangement.buyer_id, arrangement.owner_id,
      arrangement.item_reference, terms.quantity, quoteId, current.quote.courier, current.quote.fee_kobo, terms.payer]);
    await audit(tx, actor.userId, "confirm_test_booking", id, revision);
    await completeDomainConfirmation(tx, confirmations, { tenantId: actor.tenantId, id: claimed.id, result: { revision } });
    return { reference, state: "pending" as BookingState };
  });
}

const read = (db: AppDatabase, reference: string) =>
  db.queryOne<Attempt>("SELECT * FROM personal_delivery_attempts WHERE reference=$1", [reference]);

// Every write names the states it may leave, so a late or concurrent answer cannot overwrite a newer one.
async function move(db: AppDatabase, reference: string, from: BookingState[], to: BookingState, courierReference?: string) {
  const row = await db.queryOne(`UPDATE personal_delivery_attempts SET state=$3, updated_at=clock_timestamp(),
    courier_reference=COALESCE($4, courier_reference),
    tracking_status=CASE WHEN $4::text IS NOT NULL AND tracking_status IS NULL THEN 'booked' ELSE tracking_status END
    WHERE reference=$1 AND state = ANY($2::text[]) RETURNING reference`, [reference, from, to, courierReference ?? null]);
  return Boolean(row);
}

async function within<T>(answer: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([answer, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Courier did not answer.")), CALL_TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function askToCancel(db: AppDatabase, courier: SandboxCourier, attempt: Attempt) {
  try {
    const { cancelled } = await within(courier.cancel({ reference: attempt.reference, courierReference: attempt.courier_reference! }));
    await move(db, attempt.reference, ["cancel_requested"], cancelled ? "cancelled" : "booked");
  } catch {
    // Still requested: the courier may or may not have cancelled.
  }
}

const sharedGuard = (db: AppDatabase): NonNullable<BookingDeps["guard"]> => (effect, scopes) =>
  executeOperationalEffect(db, { effectType: "logistics_booking", scopes: [
    { scopeType: "personal_item", scopeId: scopes.itemReference },
    { scopeType: "personal_delivery", scopeId: scopes.arrangementId },
  ] }, effect);

/**
 * The worker step, safe to repeat and to run twice at once. It books a pending attempt once; after that it only
 * asks the courier what happened to the same reference. Must not run inside a transaction.
 */
export async function runDeliveryBooking(db: AppDatabase, deps: BookingDeps, reference: string): Promise<void> {
  const attempt = await read(db, reference);
  const courier = deps.couriers?.find((candidate) => candidate.id === attempt?.courier);
  if (!attempt || !courier) return;
  if (attempt.state === "cancel_requested") return askToCancel(db, courier, attempt);
  if (attempt.state === "started" || attempt.state === "unknown") {
    const found = await within(courier.lookup({ reference })).catch(() => ({ status: "unknown" as const }));
    if (found.status === "booked") await move(db, reference, ["started", "unknown"], "booked", found.courierReference);
    else await move(db, reference, ["started", "unknown"], found.status === "refused" ? "not_booked" : "unknown");
    return;
  }
  if (attempt.state !== "pending") return;

  const owner = { tenantId: attempt.tenant_id, userId: attempt.owner_id };
  let entered = false;
  let booking: Parameters<SandboxCourier["book"]>[0] | undefined;
  const start = async () => {
    entered = true;
    try {
      booking = await withArrangement(db, deps, owner, attempt.arrangement_id, async (tx, { arrangement, item }) => {
        if (arrangement.revision !== attempt.arrangement_revision) throw new StaleBooking();
        const { quote, rows, digest } = await agreedQuote(tx, arrangement, attempt.quote_id);
        const agreed = await bookedBy(tx, arrangement, digest);
        if (!agreed.has(arrangement.buyer_id) || !agreed.has(arrangement.owner_id) || quote.courier !== courier.id) {
          throw new StaleBooking();
        }
        await assertUnitFree(tx, attempt.item_reference, attempt.quantity, item.quantity, reference);
        if (!await move(tx, reference, ["pending"], "started")) return undefined;
        const place = (side: "pickup" | "destination"): DeliveryPoint => {
          const { area, contact, address, directions } = rows.find((row) => row.side === side)!;
          return { area, contact, address, directions };
        };
        const terms = arrangement.terms!;
        return { kind: "personal_simulation" as const, reference, quantity: terms.quantity, package: terms.package,
          collectAfter: terms.collectAfter, collectBefore: terms.collectBefore, pickup: place("pickup"),
          destination: place("destination") };
      });
    } catch (error) {
      // Nothing was sent. Only a definite change releases the unit; a busy database leaves it pending.
      if (!(error instanceof DeliveryUnavailableError || error instanceof StaleBooking)) throw error;
      await move(db, reference, ["pending"], "not_booked");
    }
    if (!booking) return;
    try {
      const answer = await within(courier.book(booking));
      if (answer.booked) await move(db, reference, ["started", "unknown"], "booked", answer.courierReference);
      else await move(db, reference, ["started", "unknown"], "not_booked");
    } catch {
      await move(db, reference, ["started"], "unknown");
    }
  };
  try {
    await (deps.guard ?? sharedGuard(db))(start, { itemReference: attempt.item_reference, arrangementId: attempt.arrangement_id });
  } catch (error) {
    if (entered) throw error;
    // Refused before the courier could be reached, so the unit is free again.
    await move(db, reference, ["pending"], "not_booked");
  }
}

const isParty = (attempt: Attempt | undefined, actor: DeliveryActor): attempt is Attempt => Boolean(attempt)
  && attempt!.tenant_id === actor.tenantId && (actor.userId === attempt!.buyer_id || actor.userId === attempt!.owner_id);

const summary = (attempt: Attempt, actor: DeliveryActor) => ({
  reference: attempt.reference, state: attempt.state, trackingStatus: attempt.tracking_status, courier: attempt.courier,
  feeKobo: Number(attempt.fee_kobo), payer: attempt.payer, role: actor.userId === attempt.owner_id ? "owner" as const : "buyer" as const,
  simulated: true as const, exchangeId: attempt.exchange_id,
});

/** Either original party, also after the conversation ended or the item sold. Never an address or contact. */
export async function viewDeliveryBooking(db: AppDatabase, actor: DeliveryActor, reference: string) {
  const attempt = await read(db, reference);
  if (!isParty(attempt, actor)) throw unavailable();
  return summary(attempt, actor);
}

export async function listDeliveryBookings(db: AppDatabase, actor: DeliveryActor, limit = 3) {
  const rows = await db.query<Attempt>(`SELECT * FROM personal_delivery_attempts
    WHERE tenant_id=$1 AND $2 IN (buyer_id, owner_id) ORDER BY created_at DESC, reference LIMIT $3`,
  [actor.tenantId, actor.userId, limit]);
  return rows.map((row) => summary(row, actor));
}

/** Safe inside a caller's transaction when `deps.couriers` is empty: the request is recorded for the worker step. */
export async function cancelTestBooking(db: AppDatabase, deps: BookingDeps, actor: DeliveryActor, reference: string) {
  const requested = await locked(db, async (tx) => {
    const attempt = await tx.queryOne<Attempt>("SELECT * FROM personal_delivery_attempts WHERE reference=$1 FOR UPDATE", [reference]);
    if (!isParty(attempt, actor)) throw unavailable();
    if (attempt.state === "cancelled" || attempt.state === "not_booked") return;
    if (attempt.state === "started" || attempt.state === "unknown") {
      throw new Error("We are still checking the booking. Try cancelling again shortly.");
    }
    if (attempt.state !== "pending" && !BEFORE_PICKUP.includes(attempt.tracking_status)) {
      throw new Error("The item was already collected, so this booking cannot be cancelled.");
    }
    await move(tx, reference, ["pending", "booked"], attempt.state === "pending" ? "cancelled" : "cancel_requested");
    await audit(tx, actor.userId, "cancel_test_booking", attempt.arrangement_id, attempt.arrangement_revision);
    return attempt.state === "pending" ? undefined : attempt;
  });
  const courier = deps.couriers?.find((candidate) => candidate.id === requested?.courier);
  if (requested && courier) await askToCancel(db, courier, requested);
  return viewDeliveryBooking(db, actor, reference);
}

export async function recordDeliveryEvent(db: AppDatabase, deps: BookingDeps,
  input: { courier: string; body: string; signature: string }): Promise<"applied" | "duplicate" | "ignored"> {
  const courier = deps.couriers?.find((candidate) => candidate.id === input.courier);
  if (!courier) throw unavailable();
  const event = courier.readEvent(input.body, input.signature);
  return db.transaction(async (tx) => {
    const attempt = await tx.queryOne<Attempt>(
      "SELECT * FROM personal_delivery_attempts WHERE courier=$1 AND courier_reference=$2 FOR UPDATE",
      [courier.id, event.courierReference]);
    if (!attempt || !event.eventId) throw unavailable();
    const fresh = await tx.queryOne(`INSERT INTO personal_delivery_events(courier,event_id,reference,status)
      VALUES ($1,$2,$3,$4) ON CONFLICT (courier,event_id) DO NOTHING RETURNING event_id`,
    [courier.id, event.eventId, attempt.reference, event.status]);
    if (!fresh) return "duplicate";
    if (!["booked", "cancel_requested"].includes(attempt.state)
      || !canTransitionShipmentStatus(attempt.tracking_status!, event.status)) return "ignored";
    await tx.execute("UPDATE personal_delivery_attempts SET tracking_status=$2, updated_at=clock_timestamp() WHERE reference=$1",
      [attempt.reference, event.status]);
    // Collected before the courier acted on a cancellation: the request can no longer apply.
    if (!BEFORE_PICKUP.includes(event.status)) await move(tx, attempt.reference, ["cancel_requested"], "booked");
    return "applied";
  });
}

/** For restart and operator recovery: run each through runDeliveryBooking. */
export async function unresolvedDeliveryBookings(db: AppDatabase): Promise<string[]> {
  const rows = await db.query<{ reference: string }>(`SELECT reference FROM personal_delivery_attempts
    WHERE state IN ('pending','started','unknown','cancel_requested') ORDER BY created_at, reference LIMIT 100`);
  return rows.map((row) => row.reference);
}
