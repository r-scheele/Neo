import type { RuntimeEnv } from "../../shared/env";
import { createHmac, randomUUID } from "node:crypto";
import type { AppDatabase } from "../../shared/db";
import { receiveInboxEvent } from "../../shared/durable-queue";
import { postJournalTransaction, reverseJournalTransaction } from "../../shared/finance/ledger";
import { createPaystackPaymentProvider } from "../../shared/payments";
import { InspectionTrustError, inspectionBadRequest, inspectionConflict, inspectionForbidden, requireStaff } from "./authorization";
import { inspectionSandboxSecret } from "./banking";
import { getInspectionAgent, isAgentEligible } from "./agents";
import { inspectionListingContext } from "./arrangements";
import { inspectionMutation } from "./mutation";
import { getInspectionBookingForRequest, getInspectionRequest } from "./requests";
import { sha256 } from "./support";
import type { InspectionBooking, InspectionRequest, ResolvedInspectionActor } from "./types";

const payableStatuses = ["confirmed", "rescheduled", "in_progress", "completed"];
const refundReviewStatuses = ["cancelled", "disputed"];

type Attempt = { id: string; tenant_id: string; booking_id: string; recipient_participant_id: string; amount_minor_units: number | string;
  status: string; provider_reference: string; quote_digest: string; created_at: string; capture_journal_id: string | null };

export async function inspectionPaymentSummary(db: AppDatabase, actor: ResolvedInspectionActor, requestId: string, env?: RuntimeEnv) {
  const request = await getInspectionRequest(db, actor, requestId);
  const booking = await getInspectionBookingForRequest(db, actor, requestId);
  const attempts = booking ? await db.query<Attempt>("SELECT * FROM homes_inspection_payment_attempts WHERE tenant_id=$1 AND booking_id=$2", [actor.tenantId, booking.id]) : [];
  let sandboxEnabled = false;
  try { inspectionSandboxSecret(env); sandboxEnabled = true; } catch { /* Live money stays closed without recipient approval. */ }
  let listing = null;
  try { listing = await inspectionListingContext(db, actor, request.listingId); } catch { /* Historical payments remain readable after a listing closes. */ }
  const isRequester = actor.participantId === request.requesterParticipantId;
  let startPayment = false;
  let blockedReason: string | null = null;
  if (sandboxEnabled && isRequester && !attempts.length) {
    try { await requirePayableInspection(db,actor,request,booking); startPayment = true; }
    catch (error) { if (!(error instanceof InspectionTrustError)) throw error; blockedReason = error.message; }
  }
  const refunded = attempts.some(attempt => attempt.status === "sandbox_refunded");
  const needsRefundReview = refundReviewStatuses.includes(booking?.status ?? "") && attempts.some(attempt => !!attempt.capture_journal_id && !refunded);
  return { bookingId: booking?.id ?? null, attempts: attempts.map(attempt => ({ id: attempt.id, chargeKind: "inspector_service", amountMinorUnits: Number(attempt.amount_minor_units), status: attempt.status })),
    inspectorServiceMinorUnits: booking?.feeMinorUnits ?? request.quote?.feeMinorUnits ?? 0, viewingFee: listing?.viewingFee ?? null,
    dueNowMinorUnits: 0, liveCollectionEnabled: false, sandboxEnabled,
    actions: { startPayment, confirmPayment: sandboxEnabled && isRequester && payableStatuses.includes(booking?.status ?? "") && attempts.some(attempt => attempt.status === "pending"),
      refundPayment: sandboxEnabled && !!actor.staffRole && actor.roles.includes("staff_operations") && needsRefundReview }, blockedReason,
    recipientStatus: "approval_required", payoutStatus: "disabled", refundStatus: refunded ? "sandbox_refunded" : needsRefundReview ? "staff_review_required" : "not_requested",
    terms: "No real money is due in Neo. Sandbox service payment is simulated after booking. Funds are not earned or paid out. Live service-payment timing, delivery acceptance, cancellation, refund and release terms require an approved inspector recipient agreement. Viewing fees need their own approved access and release terms." };
}

async function requirePayableInspection(db: AppDatabase, actor: ResolvedInspectionActor, request: InspectionRequest, booking: InspectionBooking | undefined) {
  if (!booking || !payableStatuses.includes(booking.status)) throw inspectionConflict("This booking cannot be paid.");
  if (booking.feeMinorUnits <= 0) throw inspectionConflict("No service fee is due.");
  const agent = await getInspectionAgent(db, actor, booking.agentId);
  if (!agent || !isAgentEligible(agent, new Date().toISOString())) throw inspectionConflict("The inspector needs current approval before a new payment.");
  const bank = await db.queryOne("SELECT id FROM homes_inspection_payment_destinations WHERE tenant_id=$1 AND participant_id=$2 AND status='sandbox_confirmed'", [actor.tenantId, agent.participantId]);
  if (!bank) throw inspectionConflict("The inspector has not confirmed sandbox bank details.");
  const listing = await db.queryOne<{ version: number; status: string; expires_at: string | null }>("SELECT version,status,expires_at FROM homes_listings WHERE tenant_id=$1 AND id=$2 FOR SHARE", [actor.tenantId, request.listingId]);
  const original = await db.queryOne<{ listing_version: number }>("SELECT listing_version FROM homes_inspection_bookings WHERE id=$1", [booking.id]);
  if (!listing || listing.status !== "published" || listing.version !== original?.listing_version || (listing.expires_at && listing.expires_at <= new Date().toISOString())) throw inspectionConflict("The apartment changed or is no longer available. Staff must review before payment.");
  return { booking,agent };
}

export async function startInspectionSandboxPayment(db: AppDatabase, actor: ResolvedInspectionActor, input: { requestId: string; confirmed: boolean; expectedAmountMinorUnits: number; sourceEventId: string }, env?: RuntimeEnv) {
  inspectionSandboxSecret(env);
  return inspectionMutation(db, actor, "startInspectionSandboxPayment", input, async tx => {
    const request = await getInspectionRequest(tx, actor, input.requestId);
    if (actor.participantId !== request.requesterParticipantId || input.confirmed !== true) throw inspectionForbidden("The renter must review and confirm the sandbox payment.");
    await tx.queryOne("SELECT id FROM homes_inspection_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [actor.tenantId, request.id]);
    const { booking,agent } = await requirePayableInspection(tx,actor,request,await getInspectionBookingForRequest(tx, actor, request.id));
    if (booking.feeMinorUnits !== input.expectedAmountMinorUnits || booking.feeMinorUnits <= 0) throw inspectionConflict("The amount changed, or no service fee is due.");
    const existing = await tx.queryOne<Attempt>("SELECT * FROM homes_inspection_payment_attempts WHERE tenant_id=$1 AND booking_id=$2 AND charge_kind='inspector_service'", [actor.tenantId, booking.id]);
    if (!existing) {
      const id = randomUUID();
      const now = new Date().toISOString();
      await tx.execute(`INSERT INTO homes_inspection_payment_attempts(id,tenant_id,booking_id,charge_kind,recipient_participant_id,amount_minor_units,status,provider_reference,quote_digest,created_at,updated_at)
        VALUES($1,$2,$3,'inspector_service',$4,$5,'pending',$6,$7,$8,$8)`, [id, actor.tenantId, booking.id, agent.participantId, booking.feeMinorUnits, `inspection_sandbox_${id}`, sha256(JSON.stringify({ bookingId: booking.id, offerId: request.selectedOfferId, amount: booking.feeMinorUnits })), now]);
    }
    return inspectionPaymentSummary(tx, actor, request.id, env);
  });
}

/** This local driver exercises the existing signed provider parser and ledger. It never contacts Paystack. */
export async function simulateInspectionCallback(db: AppDatabase, actor: ResolvedInspectionActor, input: { requestId: string; refund?: boolean; confirmed: boolean; sourceEventId: string }, env?: RuntimeEnv) {
  return inspectionMutation(db, actor, "simulateInspectionCallback", input, async db => {
  const secret = inspectionSandboxSecret(env);
  if (input.confirmed !== true) throw inspectionBadRequest("Confirm the sandbox simulation.");
  const request = await getInspectionRequest(db, actor, input.requestId);
  if (input.refund) requireStaff(actor);
  else if (request.requesterParticipantId !== actor.participantId) throw inspectionForbidden();
  const booking = await getInspectionBookingForRequest(db, actor, request.id);
  if (!booking) throw inspectionConflict("No booking exists.");
  if (!input.refund && !payableStatuses.includes(booking.status)) throw inspectionConflict("This booking needs staff review instead of a new payment confirmation.");
  const attempt = await db.queryOne<Attempt>("SELECT * FROM homes_inspection_payment_attempts WHERE tenant_id=$1 AND booking_id=$2 AND charge_kind='inspector_service'", [actor.tenantId, booking.id]);
  if (!attempt) throw inspectionConflict("Start the reviewed sandbox payment first.");
  if (input.refund && !refundReviewStatuses.includes(booking.status)) throw inspectionConflict("Staff refund review requires a cancellation or dispute.");
  const rawBody = JSON.stringify({ event: input.refund ? "refund.processed" : "charge.success", data: { id: `${attempt.id}:${input.refund ? "refund" : "capture"}`,
    reference: attempt.provider_reference, transaction_reference: attempt.provider_reference, refund_reference: `${attempt.id}:refund`, status: "success",
    amount: Number(attempt.amount_minor_units), fees: 0, currency: "NGN", paid_at: attempt.created_at,
    metadata: { orderId: attempt.id, orderNumber: attempt.quote_digest } } });
  await applyInspectionSandboxCallback(db, { tenantId: actor.tenantId, rawBody, signature: createHmac("sha512", `sk_test_${secret}`).update(rawBody).digest("hex") }, env);
  return inspectionPaymentSummary(db, actor, request.id, env);
  });
}

export async function applyInspectionSandboxCallback(db: AppDatabase, input: { tenantId: string; rawBody: string; signature: string }, env?: RuntimeEnv) {
  const secret = inspectionSandboxSecret(env);
  const provider = createPaystackPaymentProvider({ secretKey: `sk_test_${secret}` });
  let event;
  try { event = provider.parseWebhook({ rawBody: input.rawBody, signature: input.signature }); }
  catch { throw inspectionBadRequest("Invalid sandbox payment callback."); }
  return db.transaction(async tx => {
    const attempt = await tx.queryOne<Attempt>("SELECT * FROM homes_inspection_payment_attempts WHERE tenant_id=$1 AND provider_reference=$2 FOR UPDATE", [input.tenantId, event.providerReference]);
    if (!attempt || event.currency !== "NGN" || event.amount !== Number(attempt.amount_minor_units)) throw inspectionBadRequest("The callback amount, currency or payment binding does not match.");
    const refund = event.kind === "adjustment";
    if (event.kind === "adjustment" && (event.adjustmentType !== "refund" || event.status !== "succeeded")) throw inspectionBadRequest("Unsupported sandbox adjustment.");
    if (!refund && (event.status !== "confirmed" || event.orderId !== attempt.id || event.orderNumber !== attempt.quote_digest)) throw inspectionBadRequest("The callback does not confirm this reviewed payment.");
    const receipt = await receiveInboxEvent(tx, { tenantId: input.tenantId, domain: "homes", provider: "homes-inspection-sandbox", eventType: "inspection_payment_sandbox", providerEventId: event.eventId,
      conversationKey: `inspection:${attempt.booking_id}`, payload: { attemptId: attempt.id, refund, amount: event.amount, currency: event.currency }, payloadHashSource: input.rawBody });
    if (receipt.duplicate) {
      if (receipt.event.payloadHash !== sha256(input.rawBody)) throw inspectionConflict("This callback was replayed with changed details.");
      return { status: attempt.status };
    }
    const booking = await tx.queryOne<{ status: string }>("SELECT status FROM homes_inspection_bookings WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [input.tenantId, attempt.booking_id]);
    if (refund) {
      if (!attempt.capture_journal_id || !refundReviewStatuses.includes(booking?.status ?? "")) throw inspectionConflict("This payment needs staff refund review.");
      await reverseJournalTransaction(tx, { transactionId: attempt.capture_journal_id, sourceType: "homes_inspection_sandbox", sourceId: attempt.id, sourceEventId: event.eventId,
        idempotencyKey: `inspection-sandbox-refund:${attempt.id}`, description: "Simulated inspection refund, no real money", occurredAt: new Date().toISOString() });
      await tx.execute("UPDATE homes_inspection_payment_attempts SET status='sandbox_refunded',updated_at=$1 WHERE id=$2", [new Date().toISOString(), attempt.id]);
    } else {
      if (attempt.status !== "pending") throw inspectionConflict("This sandbox payment already has a final outcome.");
      const code = refundReviewStatuses.includes(booking?.status ?? "") ? "inspection_sandbox_review" : "inspection_sandbox_held";
      const journal = await postJournalTransaction(tx, { transactionType: "homes_inspection_sandbox_capture", sourceType: "homes_inspection_sandbox", sourceId: attempt.id,
        sourceEventId: event.eventId, idempotencyKey: `inspection-sandbox-capture:${attempt.id}`, policyVersion: "inspection-sandbox-no-release-v1", currency: "NGN",
        description: "Simulated service payment, no real money or payout entitlement", occurredAt: new Date().toISOString(), entries: [
          { account: { ownerType: "platform", ownerId: input.tenantId, accountCode: "inspection_sandbox_clearing", accountClass: "asset", normalSide: "debit", currency: "NGN" }, direction: "debit", amount: event.amount!, memo: "Simulated callback confirmation" },
          { account: { ownerType: "platform", ownerId: input.tenantId, accountCode: code, accountClass: "liability", normalSide: "credit", currency: "NGN" }, direction: "credit", amount: event.amount!, memo: "No recipient payable or earned balance" },
        ] });
      await tx.execute("UPDATE homes_inspection_payment_attempts SET status=$1,capture_journal_id=$2,updated_at=$3 WHERE id=$4", [code === "inspection_sandbox_review" ? "refund_review" : "sandbox_confirmed", journal.id, new Date().toISOString(), attempt.id]);
    }
    await tx.execute("UPDATE inbox_events SET status='completed',completed_at=$1,updated_at=$1 WHERE id=$2", [new Date().toISOString(), receipt.event.id]);
    return { status: refund ? "sandbox_refunded" : "sandbox_confirmed" };
  });
}
