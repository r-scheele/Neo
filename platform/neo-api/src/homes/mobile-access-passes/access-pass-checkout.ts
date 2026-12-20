import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { insertAuditLogAsync } from "../../shared/audit";
import type { AppDatabase } from "../../shared/db";
import {
  confirmHomesAccessGrant,
  recordHomesAccessPaymentEvidence,
  revokeHomesAccessGrant,
  stageHomesAccessGrant,
  type HomesAccessBenefit,
} from "../homes-access";
import { getHomesAccessOffer, type HomesAccessOffer } from "./access-pass-offers";
import { HOMES_ACCESS_EARLY_ACCESS_UNAVAILABLE } from "./access-pass-entitlements";

export type HomesAccessCheckoutStatus =
  | "pending"
  | "awaiting_payment"
  | "paid"
  | "active"
  | "failed"
  | "expired"
  | "refunded";

export type HomesAccessCheckout = {
  id: string;
  tenantId: string;
  participantId: string;
  offerId: string;
  offerTitle: string;
  productId: string;
  productVersion: number;
  durationHours: number;
  benefits: HomesAccessBenefit[];
  amountMinorUnits: number;
  currency: string;
  status: HomesAccessCheckoutStatus;
  provider?: string;
  providerCheckoutUrl?: string;
  failureCode?: string;
  expiresAt: string;
  paidAt?: string;
  activatedAt?: string;
  refundedAt?: string;
  grantId?: string;
  /** When the activated grant runs out, once the pass is active. */
  grantExpiresAt?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};

/** The provider session a checkout needs. It never moves money by itself. */
export type HomesAccessCheckoutSession = {
  provider: string;
  providerReference: string;
  checkoutUrl?: string;
};

export type HomesAccessCheckoutProvider = {
  name: string;
  startCheckout(input: {
    checkoutId: string;
    amountMinorUnits: number;
    currency: string;
    participantPhone?: string;
    callbackUrl?: string;
    traceId?: string;
  }): Promise<HomesAccessCheckoutSession>;
};

export type HomesAccessWebhookEventType =
  | "payment_confirmed"
  | "payment_failed"
  | "payment_expired"
  | "payment_reversed";

export type HomesAccessWebhookEvent = {
  provider: string;
  eventId: string;
  type: HomesAccessWebhookEventType;
  /** Our checkout id, when the provider echoes it. */
  checkoutReference?: string;
  /** The provider's own payment reference. */
  providerReference?: string;
  amountMinorUnits?: number;
  currency?: string;
  occurredAt: string;
  rawPayload: unknown;
};

export type HomesAccessWebhookVerifier = {
  provider: string;
  verify(input: { headers: Record<string, string | undefined>; rawBody: string }): HomesAccessWebhookEvent;
};

export class HomesAccessCheckoutUnavailableError extends Error {
  constructor(message = "Homes access checkout is not available.") {
    super(message);
    this.name = "HomesAccessCheckoutUnavailableError";
  }
}

export class HomesAccessWebhookError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "HomesAccessWebhookError";
  }
}

const CHECKOUT_TTL_MINUTES = 30;

type CheckoutRow = {
  id: string;
  tenant_id: string;
  participant_id: string;
  offer_price_id: string;
  product_id: string;
  product_version: number;
  amount_minor_units: string | number;
  currency: string;
  status: HomesAccessCheckoutStatus;
  provider: string | null;
  provider_reference_hash: string | null;
  provider_checkout_url: string | null;
  payment_evidence_id: string | null;
  grant_id: string | null;
  failure_code: string | null;
  expires_at: string;
  paid_at: string | null;
  activated_at: string | null;
  refunded_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  title: string;
  duration_hours: number;
  benefits_json: string;
  grant_expires_at: string | null;
};

const CHECKOUT_COLUMNS = `c.id, c.tenant_id, c.participant_id, c.offer_price_id, c.product_id, c.product_version, c.amount_minor_units, c.currency,
  c.status, c.provider, c.provider_reference_hash, c.provider_checkout_url, c.payment_evidence_id, c.grant_id, c.failure_code,
  c.expires_at, c.paid_at, c.activated_at, c.refunded_at, c.version, c.created_at, c.updated_at,
  o.title, pr.duration_hours, pr.benefits_json, g.expires_at AS grant_expires_at`;

// The checkout, its offer and its product, with the grant's own expiry when a
// pass is already active.
const CHECKOUT_FROM = `FROM homes_access_checkouts c
     JOIN homes_access_offer_prices o ON o.id = c.offer_price_id AND o.tenant_id = c.tenant_id
     JOIN homes_access_products pr ON pr.id = c.product_id AND pr.tenant_id = c.tenant_id
     LEFT JOIN homes_access_grants g ON g.id = c.grant_id AND g.tenant_id = c.tenant_id`;

/**
 * Starts a checkout for one participant and one offer. Only one open checkout
 * may exist per participant and offer, so a retried tap never creates a second
 * bill. When no payment provider is configured the checkout stays pending and
 * says so: the app must not pretend a purchase started.
 */
export async function startHomesAccessCheckout(db: AppDatabase, input: {
  enabled: boolean;
  tenantId: string;
  participantId: string;
  offerId: string;
  provider: HomesAccessCheckoutProvider;
  traceId: string;
  callbackUrl?: string;
  now?: string;
}): Promise<HomesAccessCheckout> {
  if (!input.enabled) throw new Error("Homes urgency access is disabled. No checkout was started.");
  const offer = await getHomesAccessOffer(db, { tenantId: input.tenantId, offerId: input.offerId });
  if (!offer || offer.status !== "active") throw new Error("Homes access offer is not available.");
  if (offer.benefits.includes("early_access")) throw new Error(HOMES_ACCESS_EARLY_ACCESS_UNAVAILABLE);
  return await db.withAdvisoryLock(`homes-access-participant:${input.tenantId}:${input.participantId}`, async () => {
    const now = input.now ?? new Date().toISOString();
    // A live pass for the same product already delivers these benefits. Starting a
    // second checkout would charge again without adding anything, so refuse it.
    const activeGrant = await db.queryOne<{ id: string }>(
      `SELECT id FROM homes_access_grants
       WHERE tenant_id = $1 AND participant_id = $2 AND product_id = $3 AND status = 'active'
         AND (expires_at IS NULL OR expires_at > $4) LIMIT 1`,
      [input.tenantId, input.participantId, offer.productId, now],
    );
    if (activeGrant) throw new Error("This pass is already active. Nothing was charged again.");
    await db.execute(
      `UPDATE homes_access_checkouts SET status = 'expired', updated_at = $1, version = version + 1
       WHERE tenant_id = $2 AND participant_id = $3 AND offer_price_id = $4
         AND status IN ('pending','awaiting_payment') AND expires_at <= $1`,
      [now, input.tenantId, input.participantId, offer.id],
    );
    const open = await db.queryOne<CheckoutRow>(
      `SELECT ${CHECKOUT_COLUMNS} ${CHECKOUT_FROM}
       WHERE c.tenant_id = $1 AND c.participant_id = $2 AND c.offer_price_id = $3 AND c.status IN ('pending','awaiting_payment','paid')
       ORDER BY CASE WHEN c.status = 'paid' THEN 0 ELSE 1 END, c.created_at DESC, c.id`,
      [input.tenantId, input.participantId, offer.id],
    );
    if (open) return mapCheckout(open);

    const id = randomUUID();
    const expiresAt = new Date(Date.parse(now) + CHECKOUT_TTL_MINUTES * 60_000).toISOString();
    try {
      await db.execute(
        `INSERT INTO homes_access_checkouts (id, tenant_id, participant_id, offer_price_id, product_id, product_version, amount_minor_units, currency, status, expires_at, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,1,$10,$10)`,
        [id, input.tenantId, input.participantId, offer.id, offer.productId, offer.productVersion, offer.amountMinorUnits, offer.currency, expiresAt, now],
      );
    } catch (error) {
      // Two taps at once must not open two bills: the loser reads the winner.
      if (!isUniqueViolation(error)) throw error;
      const concurrent = await db.queryOne<CheckoutRow>(
        `SELECT ${CHECKOUT_COLUMNS} ${CHECKOUT_FROM}
         WHERE c.tenant_id = $1 AND c.participant_id = $2 AND c.offer_price_id = $3 AND c.status IN ('pending','awaiting_payment','paid')
       ORDER BY CASE WHEN c.status = 'paid' THEN 0 ELSE 1 END, c.created_at DESC, c.id`,
        [input.tenantId, input.participantId, offer.id],
      );
      if (!concurrent) throw error;
      return mapCheckout(concurrent);
    }
    const phone = await db.queryOne<{ canonical_phone: string }>(
      "SELECT canonical_phone FROM homes_participants WHERE id = $1 AND tenant_id = $2",
      [input.participantId, input.tenantId],
    );
    try {
      const session = await input.provider.startCheckout({
        checkoutId: id,
        amountMinorUnits: offer.amountMinorUnits,
        currency: offer.currency,
        ...(phone ? { participantPhone: phone.canonical_phone } : {}),
        ...(input.callbackUrl ? { callbackUrl: input.callbackUrl } : {}),
        traceId: input.traceId,
      });
      await db.execute(
        "UPDATE homes_access_checkouts SET status = 'awaiting_payment', provider = $1, provider_reference_hash = $2, provider_checkout_url = $3, updated_at = $4, version = version + 1 WHERE id = $5",
        [session.provider, sha256(session.providerReference), session.checkoutUrl ?? null, now, id],
      );
    } catch (error) {
      const code = error instanceof HomesAccessCheckoutUnavailableError ? "provider_unavailable" : "provider_error";
      await db.execute(
        "UPDATE homes_access_checkouts SET failure_code = $1, updated_at = $2, version = version + 1 WHERE id = $3",
        [code, now, id],
      );
    }
    await insertAuditLogAsync(db, {
      actor: { actorType: "user", actorId: input.participantId },
      action: "homes_access.checkout_started",
      entityType: "homes_access_checkout",
      entityId: id,
      before: null,
      after: { offerId: offer.id, amountMinorUnits: offer.amountMinorUnits, currency: offer.currency },
    });
    return mapCheckout((await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: id }))!);
  });
}

/**
 * Applies a signed provider callback. The signature is verified before any
 * state moves, a repeated event id is ignored, and money that does not match
 * the checkout never activates anything.
 */
export async function applyHomesAccessCheckoutWebhook(db: AppDatabase, input: {
  enabled: boolean;
  tenantId: string;
  verifier: HomesAccessWebhookVerifier;
  headers: Record<string, string | undefined>;
  rawBody: string;
  now?: string;
}): Promise<{ checkout: HomesAccessCheckout; duplicate: boolean }> {
  if (!input.enabled) throw new Error("Homes urgency access is disabled.");
  const event = input.verifier.verify({ headers: input.headers, rawBody: input.rawBody });
  if (!event.eventId.trim() || event.provider !== input.verifier.provider) {
    throw new HomesAccessWebhookError("invalid_event", "Homes access callback identity does not match its verifier.");
  }
  const now = input.now ?? new Date().toISOString();
  const eventIdHash = sha256(event.eventId);
  const resolved = await findCheckoutForEvent(db, { tenantId: input.tenantId, event });
  if (!resolved) throw new HomesAccessWebhookError("unknown_checkout", "Homes access checkout was not found for this event.");
  return await db.withAdvisoryLock(`homes-access-participant:${input.tenantId}:${resolved.participant_id}`, async () => {
    let callbackError: HomesAccessWebhookError | undefined;
    const result = await db.transaction(async (db) => {
      const checkout = (await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: resolved.id }))!;
      const duplicate = await db.queryOne<{ id: string }>(
        "SELECT id FROM homes_access_checkout_events WHERE tenant_id = $1 AND provider = $2 AND provider_event_id_hash = $3",
        [input.tenantId, event.provider, eventIdHash],
      );
      if (duplicate) return { checkout: mapCheckout(checkout), duplicate: true };

      await db.execute(
        `INSERT INTO homes_access_checkout_events (id, tenant_id, checkout_id, provider, provider_event_id_hash, event_type, amount_minor_units, currency, occurred_at, payload_digest, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [randomUUID(), input.tenantId, checkout.id, event.provider, eventIdHash, event.type, event.amountMinorUnits ?? null, event.currency ?? null, event.occurredAt, sha256(input.rawBody), now],
      );

      if (event.type === "payment_confirmed") {
        if (["active", "paid", "refunded"].includes(checkout.status)) return { checkout: mapCheckout(checkout), duplicate: false };
        // Erasure closes the owner's open checkouts. Money that still arrives is not a pass: the
        // checkout stays failed and the payment is recorded for staff refund review. No refund is sent.
        const owner = await db.queryOne<{ erased_at: string | null }>("SELECT erased_at FROM homes_participants WHERE id = $1 AND tenant_id = $2", [checkout.participant_id, input.tenantId]);
        const holdForRefundReview = async (reason: string) => {
          await db.execute(
            "UPDATE homes_access_checkouts SET status = 'failed', failure_code = 'refund_review', updated_at = $1, version = version + 1 WHERE id = $2 AND status NOT IN ('active','paid','refunded') AND failure_code IS DISTINCT FROM 'refund_review'",
            [now, checkout.id],
          );
          await insertAuditLogAsync(db, {
            actor: { actorType: "provider", actorId: event.provider },
            action: "homes_access.checkout_refund_review",
            entityType: "homes_access_checkout",
            entityId: checkout.id,
            before: { status: checkout.status, failureCode: checkout.failure_code },
            after: { status: "failed", failureCode: "refund_review", reason, amountMinorUnits: event.amountMinorUnits ?? null, currency: event.currency ?? null },
          });
          return { checkout: mapCheckout((await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: checkout.id }))!), duplicate: false };
        };
        if (owner?.erased_at || checkout.failure_code === "privacy_erased" || checkout.failure_code === "refund_review") {
          return await holdForRefundReview("paid_after_privacy_erasure");
        }
        // A confirmation must state the money it paid. A callback that omits the
        // amount or the currency is not evidence of anything, so it never pays.
        if (event.amountMinorUnits === undefined || !Number.isSafeInteger(Number(event.amountMinorUnits)) || Number(event.amountMinorUnits) !== Number(checkout.amount_minor_units)) {
          await failCheckout(db, { tenantId: input.tenantId, checkoutId: checkout.id, failureCode: "amount_mismatch", now });
          callbackError = new HomesAccessWebhookError("amount_mismatch", "Homes access payment does not match the checkout amount.");
          return { checkout: mapCheckout((await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: checkout.id }))!), duplicate: false };
        }
        if (!event.currency || event.currency !== checkout.currency) {
          await failCheckout(db, { tenantId: input.tenantId, checkoutId: checkout.id, failureCode: "currency_mismatch", now });
          callbackError = new HomesAccessWebhookError("currency_mismatch", "Homes access payment currency does not match the checkout.");
          return { checkout: mapCheckout((await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: checkout.id }))!), duplicate: false };
        }
        // One payment, one evidence record. A second confirmation for the same
        // checkout reuses the evidence the checkout already owns.
        const evidenceId = checkout.payment_evidence_id ?? await recordHomesAccessPaymentEvidence(db, {
          tenantId: input.tenantId,
          participantId: checkout.participant_id,
          provider: event.provider,
          providerReference: event.providerReference ?? event.eventId,
          status: "confirmed",
          amountMinorUnits: Number(checkout.amount_minor_units),
          currency: checkout.currency,
          observedAt: event.occurredAt,
          evidence: { eventType: event.type, checkoutId: checkout.id },
          now,
        });
        // The owner check above ran on an earlier snapshot. An erasure that committed since then
        // has closed this checkout; the guard re-reads both, so the money goes to refund review.
        const paid = await db.execute(
          `UPDATE homes_access_checkouts SET status = 'paid', paid_at = $1, payment_evidence_id = $2, provider = $3,
            provider_reference_hash = COALESCE(provider_reference_hash, $4), failure_code = NULL, updated_at = $5, version = version + 1
           WHERE id = $6 AND status NOT IN ('active','paid','refunded')
             AND failure_code IS DISTINCT FROM 'privacy_erased' AND failure_code IS DISTINCT FROM 'refund_review'
             AND NOT EXISTS (SELECT 1 FROM homes_participants owner WHERE owner.id = homes_access_checkouts.participant_id
               AND owner.tenant_id = homes_access_checkouts.tenant_id AND owner.erased_at IS NOT NULL)`,
          [now, evidenceId, event.provider, event.providerReference ? sha256(event.providerReference) : null, now, checkout.id],
        );
        if (Number(paid.changes) !== 1) {
          const current = (await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: checkout.id }))!;
          if (["active", "paid", "refunded"].includes(current.status)) return { checkout: mapCheckout(current), duplicate: true };
          // Erasure clears payment evidence of the erased participant; this one arrived after it.
          await db.execute("UPDATE homes_access_payment_evidence SET evidence_json = '{}', amount_minor_units = NULL, currency = NULL, updated_at = $1 WHERE id = $2", [now, evidenceId]);
          return await holdForRefundReview("paid_during_privacy_erasure");
        }
        await insertAuditLogAsync(db, {
          actor: { actorType: "provider", actorId: event.provider },
          action: "homes_access.checkout_paid",
          entityType: "homes_access_checkout",
          entityId: checkout.id,
          before: { status: checkout.status },
          after: { status: "paid", amountMinorUnits: Number(checkout.amount_minor_units), currency: checkout.currency },
        });
      } else if (event.type === "payment_failed") {
        if (["active", "paid", "refunded"].includes(checkout.status)) return { checkout: mapCheckout(checkout), duplicate: false };
        await failCheckout(db, { tenantId: input.tenantId, checkoutId: checkout.id, failureCode: "provider_failed", now });
      } else if (event.type === "payment_expired") {
        if (["pending", "awaiting_payment"].includes(checkout.status)) {
          await db.execute("UPDATE homes_access_checkouts SET status = 'expired', updated_at = $1, version = version + 1 WHERE id = $2", [now, checkout.id]);
        }
      } else if (event.type === "payment_reversed") {
        await reverseCheckout(db, { tenantId: input.tenantId, checkoutId: checkout.id, now });
      }
      return { checkout: mapCheckout((await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: checkout.id }))!), duplicate: false };
    });
    if (callbackError) throw callbackError;
    return result;
  });
}

/**
 * Activates a paid pass. The client cannot grant itself access: the server
 * checks that the checkout belongs to the participant and that provider-owned
 * payment evidence is confirmed before the grant is confirmed.
 */
export async function activateHomesAccessCheckout(db: AppDatabase, input: {
  enabled: boolean;
  tenantId: string;
  checkoutId: string;
  participantId: string;
  traceId: string;
  now?: string;
}): Promise<HomesAccessCheckout> {
  if (!input.enabled) throw new Error("Homes urgency access is disabled. No pass was activated.");
  const now = input.now ?? new Date().toISOString();
  return await db.withAdvisoryLock(`homes-access-participant:${input.tenantId}:${input.participantId}`, async () => db.transaction(async (db) => {
    const checkout = await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: input.checkoutId });
    if (!checkout || checkout.participant_id !== input.participantId) throw new Error("Homes access checkout was not found for this participant.");
    if (checkout.status === "active") return mapCheckout(checkout);
    if (checkout.status !== "paid") throw new Error("Homes access checkout is not paid. No pass was activated.");
    const evidence = await db.queryOne<{ status: string }>(
      "SELECT status FROM homes_access_payment_evidence WHERE id = $1 AND tenant_id = $2",
      [checkout.payment_evidence_id ?? "", input.tenantId],
    );
    if (!evidence || evidence.status !== "confirmed") throw new Error("Confirmed provider payment evidence is required before activation.");
    const existingGrant = await db.queryOne<{ id: string; expires_at: string | null; activated_at: string | null }>(
      `SELECT id, expires_at, activated_at FROM homes_access_grants
       WHERE tenant_id = $1 AND participant_id = $2 AND product_id = $3
         AND source = 'payment_evidence' AND payment_evidence_id = $4 AND status = 'active' FOR UPDATE`,
      [input.tenantId, input.participantId, checkout.product_id, checkout.payment_evidence_id],
    );
    let grant: { id: string; expiresAt?: string };
    if (existingGrant) {
      grant = { id: existingGrant.id, ...(existingGrant.expires_at ? { expiresAt: existingGrant.expires_at } : {}) };
    } else {
      const participant = await db.queryOne<{ canonical_phone: string }>(
        "SELECT canonical_phone FROM homes_participants WHERE id = $1 AND tenant_id = $2",
        [input.participantId, input.tenantId],
      );
      const conversationIdentity = `homes-mobile:${input.participantId}`;
      const actorId = participant?.canonical_phone ?? input.participantId;
      const staged = await stageHomesAccessGrant(db, {
        enabled: true,
        tenantId: input.tenantId,
        participantId: input.participantId,
        actorId,
        conversationIdentity,
        productId: checkout.product_id,
        source: "payment_evidence",
        paymentEvidenceId: checkout.payment_evidence_id ?? undefined,
        sourceEventId: `checkout-paid:${checkout.id}`,
        traceId: input.traceId,
        expiresAt: new Date(Date.parse(now) + 60 * 60_000).toISOString(),
        now,
      });
      grant = await confirmHomesAccessGrant(db, {
        enabled: true,
        tenantId: input.tenantId,
        grantId: staged.grant.id,
        participantId: input.participantId,
        actorId,
        conversationIdentity,
        token: staged.token,
        confirmationEventId: `checkout-activated:${checkout.id}`,
        traceId: input.traceId,
        now,
      });
    }
    await db.execute(
      "UPDATE homes_access_checkouts SET status = 'active', grant_id = $1, activated_at = $2, updated_at = $3, version = version + 1 WHERE id = $4",
      [grant.id, existingGrant?.activated_at ?? now, now, checkout.id],
    );
    await insertAuditLogAsync(db, {
      actor: { actorType: "user", actorId: input.participantId },
      action: "homes_access.checkout_activated",
      entityType: "homes_access_checkout",
      entityId: checkout.id,
      before: { status: "paid" },
      after: { status: "active", grantId: grant.id, expiresAt: grant.expiresAt },
    });
    const refreshed = mapCheckout((await getHomesAccessCheckoutRow(db, { tenantId: input.tenantId, checkoutId: checkout.id }))!);
    return { ...refreshed, ...(grant.expiresAt ? { grantExpiresAt: grant.expiresAt } : {}) };
  }));
}

/** Closes checkouts that were never paid. A paid checkout is never expired. */
export async function expireHomesAccessCheckouts(db: AppDatabase, input: { tenantId: string; now?: string }): Promise<number> {
  const now = input.now ?? new Date().toISOString();
  const rows = await db.query<CheckoutRow>(
    `SELECT ${CHECKOUT_COLUMNS} ${CHECKOUT_FROM}
     WHERE c.tenant_id = $1 AND c.status IN ('pending','awaiting_payment') AND c.expires_at <= $2`,
    [input.tenantId, now],
  );
  let expired = 0;
  for (const row of rows) {
    const changed = await db.execute(
      "UPDATE homes_access_checkouts SET status = 'expired', updated_at = $1, version = version + 1 WHERE id = $2 AND status IN ('pending','awaiting_payment')",
      [now, row.id],
    );
    if (Number(changed.changes) === 1) expired += 1;
  }
  return expired;
}

/** One checkout, owned by one participant. */
export async function getHomesAccessCheckout(db: AppDatabase, input: {
  tenantId: string;
  participantId: string;
  checkoutId: string;
}): Promise<HomesAccessCheckout | undefined> {
  const row = await db.queryOne<CheckoutRow>(
    `SELECT ${CHECKOUT_COLUMNS} ${CHECKOUT_FROM}
     WHERE c.tenant_id = $1 AND c.id = $2 AND c.participant_id = $3`,
    [input.tenantId, input.checkoutId, input.participantId],
  );
  return row ? mapCheckout(row) : undefined;
}

/** The participant's purchased access history, newest first. */
export async function listHomesAccessCheckouts(db: AppDatabase, input: {
  tenantId: string;
  participantId: string;
  limit?: number;
}): Promise<HomesAccessCheckout[]> {
  const rows = await db.query<CheckoutRow>(
    `SELECT ${CHECKOUT_COLUMNS} ${CHECKOUT_FROM}
     WHERE c.tenant_id = $1 AND c.participant_id = $2
     ORDER BY c.created_at DESC, c.id DESC LIMIT $3`,
    [input.tenantId, input.participantId, Math.min(Math.max(input.limit ?? 50, 1), 200)],
  );
  return rows.map(mapCheckout);
}

async function findCheckoutForEvent(db: AppDatabase, input: { tenantId: string; event: HomesAccessWebhookEvent }): Promise<CheckoutRow | undefined> {
  const event = input.event;
  if (!event.providerReference) return undefined;
  const checkout = await db.queryOne<CheckoutRow>(
    `SELECT ${CHECKOUT_COLUMNS} ${CHECKOUT_FROM}
     WHERE c.tenant_id = $1 AND c.provider = $2 AND c.provider_reference_hash = $3`,
    [input.tenantId, event.provider, sha256(event.providerReference)],
  );
  if (event.checkoutReference && checkout?.id !== event.checkoutReference) return undefined;
  return checkout;
}

async function getHomesAccessCheckoutRow(db: AppDatabase, input: { tenantId: string; checkoutId: string }): Promise<CheckoutRow | undefined> {
  return await db.queryOne<CheckoutRow>(
    `SELECT ${CHECKOUT_COLUMNS} ${CHECKOUT_FROM}
     WHERE c.tenant_id = $1 AND c.id = $2`,
    [input.tenantId, input.checkoutId],
  );
}

async function failCheckout(db: AppDatabase, input: { tenantId: string; checkoutId: string; failureCode: string; now: string }): Promise<void> {
  const changed = await db.execute(
    // A refund review records that money arrived after erasure; a later callback never clears it.
    "UPDATE homes_access_checkouts SET status = 'failed', failure_code = $1, updated_at = $2, version = version + 1 WHERE id = $3 AND status NOT IN ('active','paid','refunded') AND failure_code IS DISTINCT FROM 'refund_review'",
    [input.failureCode, input.now, input.checkoutId],
  );
  if (Number(changed.changes) === 1) {
    await insertAuditLogAsync(db, {
      actor: { actorType: "provider", actorId: "homes-access" },
      action: "homes_access.checkout_failed",
      entityType: "homes_access_checkout",
      entityId: input.checkoutId,
      before: null,
      after: { failureCode: input.failureCode },
    });
  }
}

async function reverseCheckout(db: AppDatabase, input: { tenantId: string; checkoutId: string; now: string }): Promise<void> {
  const checkout = await getHomesAccessCheckoutRow(db, input);
  if (!checkout) return;
  if (checkout.payment_evidence_id) {
    await db.execute(
      "UPDATE homes_access_payment_evidence SET status = 'reversed', updated_at = $1 WHERE id = $2 AND status = 'confirmed'",
      [input.now, checkout.payment_evidence_id],
    );
  }
  const grants = await db.query<{ id: string; status: string }>(
    `SELECT id, status FROM homes_access_grants WHERE tenant_id = $1 AND participant_id = $2
       AND (id = $3 OR (source = 'payment_evidence' AND payment_evidence_id = $4)) FOR UPDATE`,
    [input.tenantId, checkout.participant_id, checkout.grant_id, checkout.payment_evidence_id],
  );
  for (const grant of grants) {
    if (grant.status === "active" || grant.status === "pending_review") {
      await revokeHomesAccessGrant(db, {
        tenantId: input.tenantId,
        grantId: grant.id,
        participantId: checkout.participant_id,
        actorId: "homes-access-reconciliation",
        sourceEventId: `checkout-refunded:${checkout.id}:${grant.id}`,
        traceId: `homes-access-refund:${checkout.id}`,
        now: input.now,
      });
    }
  }
  await db.execute(
    "UPDATE homes_access_checkouts SET status = 'refunded', refunded_at = $1, updated_at = $2, version = version + 1 WHERE id = $3 AND status <> 'refunded'",
    [input.now, input.now, checkout.id],
  );
  await insertAuditLogAsync(db, {
    actor: { actorType: "provider", actorId: "homes-access" },
    action: "homes_access.checkout_refunded",
    entityType: "homes_access_checkout",
    entityId: checkout.id,
    before: { status: checkout.status },
    after: { status: "refunded" },
  });
}

function mapCheckout(row: CheckoutRow): HomesAccessCheckout {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    participantId: row.participant_id,
    offerId: row.offer_price_id,
    offerTitle: row.title,
    productId: row.product_id,
    productVersion: row.product_version,
    durationHours: row.duration_hours,
    benefits: JSON.parse(row.benefits_json) as HomesAccessBenefit[],
    amountMinorUnits: Number(row.amount_minor_units),
    currency: row.currency,
    status: row.status,
    ...(row.provider ? { provider: row.provider } : {}),
    ...(row.provider_checkout_url ? { providerCheckoutUrl: row.provider_checkout_url } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    expiresAt: row.expires_at,
    ...(row.paid_at ? { paidAt: row.paid_at } : {}),
    ...(row.activated_at ? { activatedAt: row.activated_at } : {}),
    ...(row.refunded_at ? { refundedAt: row.refunded_at } : {}),
    ...(row.grant_id ? { grantId: row.grant_id } : {}),
    ...(row.grant_expires_at ? { grantExpiresAt: row.grant_expires_at } : {}),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * A provider that is not configured. Checkout stays pending and the app says
 * so, instead of inventing a payment step.
 */
export const unavailableHomesAccessCheckoutProvider: HomesAccessCheckoutProvider = {
  name: "unavailable",
  async startCheckout() {
    throw new HomesAccessCheckoutUnavailableError();
  },
};

/**
 * Sandbox provider and matching signed verifier. It never moves money: it
 * issues a provider reference and signs test callbacks with an HMAC so the
 * webhook path can be exercised end to end without a live provider.
 */
export function createSandboxHomesAccessCheckoutProvider(input: { secret: string; name?: string }): {
  provider: HomesAccessCheckoutProvider;
  verifier: HomesAccessWebhookVerifier;
  signEvent(event: Omit<HomesAccessWebhookEvent, "provider" | "rawPayload"> & { rawPayload?: unknown }): { rawBody: string; headers: Record<string, string> };
  providerReferenceFor(checkoutId: string): string;
} {
  const providerName = input.name ?? "sandbox";
  const sign = (rawBody: string) => createHmac("sha256", input.secret).update(rawBody).digest("hex");
  const provider = {
    name: providerName,
    async startCheckout(request: { checkoutId: string; amountMinorUnits: number; currency: string }) {
      return {
        provider: providerName,
        providerReference: `sandbox_${request.checkoutId.replaceAll("-", "").slice(0, 20)}`,
        checkoutUrl: `sandbox://checkout/${request.checkoutId}`,
      };
    },
  } satisfies HomesAccessCheckoutProvider;
  const verifier: HomesAccessWebhookVerifier = {
    provider: providerName,
    verify({ headers, rawBody }) {
      const signature = headers["x-homes-access-signature"];
      if (!signature) throw new HomesAccessWebhookError("missing_signature", "Homes access callback signature is missing.");
      const expected = sign(rawBody);
      const given = Buffer.from(signature, "utf8");
      const wanted = Buffer.from(expected, "utf8");
      if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
        throw new HomesAccessWebhookError("invalid_signature", "Homes access callback signature does not match.");
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        throw new HomesAccessWebhookError("invalid_payload", "Homes access callback payload is not valid JSON.");
      }
      const type = String(payload.type ?? "");
      if (!["payment_confirmed", "payment_failed", "payment_expired", "payment_reversed"].includes(type)) {
        throw new HomesAccessWebhookError("unknown_event_type", "Homes access callback event type is not supported.");
      }
      return {
        provider: providerName,
        eventId: String(payload.eventId ?? ""),
        type: type as HomesAccessWebhookEventType,
        ...(payload.checkoutReference ? { checkoutReference: String(payload.checkoutReference) } : {}),
        ...(payload.providerReference ? { providerReference: String(payload.providerReference) } : {}),
        ...(payload.amountMinorUnits !== undefined ? { amountMinorUnits: Number(payload.amountMinorUnits) } : {}),
        ...(payload.currency ? { currency: String(payload.currency) } : {}),
        occurredAt: String(payload.occurredAt ?? new Date().toISOString()),
        rawPayload: payload,
      };
    },
  };
  return {
    provider,
    verifier,
    providerReferenceFor: (checkoutId: string) => `sandbox_${checkoutId.replaceAll("-", "").slice(0, 20)}`,
    signEvent(event) {
      const rawBody = JSON.stringify({
        eventId: event.eventId,
        type: event.type,
        checkoutReference: event.checkoutReference,
        providerReference: event.providerReference,
        amountMinorUnits: event.amountMinorUnits,
        currency: event.currency,
        occurredAt: event.occurredAt,
        ...(event.rawPayload && typeof event.rawPayload === "object" ? (event.rawPayload as Record<string, unknown>) : {}),
      });
      return { rawBody, headers: { "x-homes-access-signature": sign(rawBody) } };
    },
  };
}

export type HomesAccessCheckoutWithOffer = HomesAccessCheckout & { offer: HomesAccessOffer };
