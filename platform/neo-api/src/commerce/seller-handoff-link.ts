/**
 * The contextual link to the courier handoff page for one paid order that is waiting on it.
 *
 * The link only names a server-side record. The page still needs the signed-in shop owner, checks the
 * order again on load and on submit, and saving the address never accepts the order.
 */
import type { AppDatabase } from "../shared/db";
import { confirmationWebHandoffStore } from "../shared/platform/web-handoff-store";
import {
  issueScopedWebHandoff, planScopedWebHandoffSubmit, type ScopedWebHandoffAccess, type ScopedWebHandoffSubmitPlan,
} from "../shared/presentation/web-handoff";

const TENANT_ID = "neo";
const BINDING = { purpose: "commerce.seller_handoff_point", route: "whatsapp.commerce" } as const;
const LIFETIME_MS = 30 * 60 * 1000;

export const SELLER_HANDOFF_LINK_PATH = /^\/seller\/handoff\/([A-Za-z0-9_-]{43})$/;

/** The merchant's own order while it still waits for acceptance, with the version a link is bound to. */
export async function sellerHandoffSubject(db: AppDatabase, merchantId: string, orderId: string) {
  const row = await db.queryOne<{ orderNumber: string; updatedAt: string; ownerUserId: string; pickupAddressId: string | null }>(
    `SELECT orders.order_number AS "orderNumber", orders.updated_at AS "updatedAt",
       merchants.owner_user_id AS "ownerUserId", merchants.pickup_address_id AS "pickupAddressId"
     FROM orders JOIN merchants ON merchants.id = orders.merchant_id
     WHERE orders.id = $1 AND orders.merchant_id = $2 AND orders.status = 'paid'`,
    [orderId, merchantId],
  );
  return row && { ...row, version: `paid:${row.updatedAt}:${row.pickupAddressId ?? "none"}` };
}

/** The page path to send; the plain handoff page when the order no longer needs a bound link. */
export async function issueSellerHandoffPath(
  db: AppDatabase,
  input: { merchantId: string; orderId: string; now: string },
): Promise<"/seller/handoff" | `/seller/handoff/${string}`> {
  const subject = await sellerHandoffSubject(db, input.merchantId, input.orderId);
  if (!subject) return "/seller/handoff";
  const token = await issueScopedWebHandoff({
    store: confirmationWebHandoffStore(db, TENANT_ID),
    now: new Date(input.now),
    claims: {
      ...BINDING,
      actorId: subject.ownerUserId,
      goalId: `seller.accept_order:${input.orderId}`,
      subjectId: input.orderId,
      subjectVersion: subject.version,
      issuedAt: input.now,
      expiresAt: new Date(Date.parse(input.now) + LIFETIME_MS).toISOString(),
    },
  });
  return `/seller/handoff/${token}`;
}

/** What the serving page passes to load and submit; the viewer comes from the seller session. */
export function sellerHandoffAccess(
  db: AppDatabase,
  token: string,
  viewer: { userId: string; merchantId: string },
): ScopedWebHandoffAccess {
  return {
    token,
    store: confirmationWebHandoffStore(db, TENANT_ID),
    viewerActorId: viewer.userId,
    expected: BINDING,
    isCurrent: async (claims) => {
      const subject = await sellerHandoffSubject(db, viewer.merchantId, claims.subjectId);
      return subject?.ownerUserId === claims.actorId && subject.version === claims.subjectVersion;
    },
  };
}

/**
 * Consumes the link and runs the save in one transaction. The order row stays locked until it
 * commits, so a cancellation or refund cannot land between the order check and the write.
 */
export async function submitSellerHandoff(
  db: AppDatabase,
  input: { token: string; viewer: { userId: string; merchantId: string }; orderId: string; save: (tx: AppDatabase) => Promise<unknown> },
): Promise<ScopedWebHandoffSubmitPlan> {
  return await db.transaction(async (tx) => {
    await tx.queryOne("SELECT id FROM orders WHERE id = $1 AND merchant_id = $2 FOR UPDATE", [input.orderId, input.viewer.merchantId]);
    const plan = await planScopedWebHandoffSubmit(sellerHandoffAccess(tx, input.token, input.viewer));
    if (plan.status === "accepted") await input.save(tx);
    return plan;
  });
}
