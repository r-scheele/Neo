import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import type { ReviewedItemDetails } from "../commerce/checkout-review";
import type { AppDatabase } from "./db";
import type { Currency, LogisticsProviderName, OrderStatus, PaymentStatus } from "./domain";

export const PENDING_ACTION_STATUSES = [
  "awaiting_confirmation",
  "confirmed",
  "executing",
  "completed",
  "cancelled",
  "expired",
  "invalidated",
] as const;

export type PendingActionStatus = (typeof PENDING_ACTION_STATUSES)[number];
export type PendingActionType = "place_order" | "join_group_deal" | "cancel_order" | "request_refund" | "request_privacy_deletion";

export type StagedDeliveryAddress = {
  recipientName: string;
  phoneNumber: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  country: string;
  landmark?: string;
  latitude?: number;
  longitude?: number;
  deliveryInstructions?: string;
  preferredDeliveryWindow?: "earliest_available" | "morning" | "afternoon" | "evening";
};

export type PendingDeliveryQuote = {
  provider: LogisticsProviderName;
  providerReference: string;
  service: string;
  fee: number;
  currency: Currency;
  promisedDeliveryWindow: string;
  pickupAddressId: string;
  expiresAt: string;
};

export type PendingPlaceOrderItem = {
  productId: string;
  productVariantId: string;
  productTitle: string;
  quantity: number;
  unitPrice: number;
  /** Read only for reviews without `reviewed`, and by servers from before it. */
  variantUpdatedAt: string;
  availableForSale: number;
  /** Missing in reviews made before these details were kept. */
  reviewed?: ReviewedItemDetails;
};

/** One thing that changed since the review before this one, in the words the buyer reads. `item` counts from 1; without it the change is about the whole order. */
export type PendingOrderChange = {
  kind: "total" | "price" | "delivery" | "option" | "name" | "shop" | "details" | "description" | "picture" | "stock";
  item?: number;
  lines: string[];
  /** The old amount of a price or total. */
  was?: number;
};

export type PendingPlaceOrderPayload = {
  cartId?: string;
  cartVersion?: number;
  buyerId: string;
  merchantId: string;
  storeId: string;
  productId: string;
  productVariantId: string;
  productTitle: string;
  quantity: number;
  stagedAddress: StagedDeliveryAddress;
  deliveryQuote: PendingDeliveryQuote;
  subtotal: number;
  deliveryFee: number;
  serviceFee: number;
  discount: number;
  total: number;
  currency: Currency;
  priceVersion: {
    unitPrice: number;
    variantUpdatedAt: string;
  };
  stockVersion: {
    availableForSale: number;
    variantUpdatedAt: string;
  };
  items?: PendingPlaceOrderItem[];
  /** Only in a review that replaced an older one. */
  changes?: PendingOrderChange[];
  expiresAt: string;
};

export type PendingGroupDealParticipationPayload = {
  buyerId: string;
  dealId: string;
  code: string;
  merchantId: string;
  storeId: string;
  productId: string;
  productVariantId: string;
  title: string;
  regularPrice: number;
  discountedPrice: number;
  currency: Currency;
  deadlineAt: string;
  threshold: number;
  joinedCount: number;
  availableForSale: number;
  dealUpdatedAt: string;
  stagedAddress: StagedDeliveryAddress;
  expiresAt: string;
};

export type PendingCancelOrderPayload = {
  buyerId: string;
  orderId: string;
  orderNumber: string;
  expectedOrderStatus: OrderStatus;
  expectedPaymentId?: string;
  expectedPaymentStatus?: PaymentStatus;
  reason: string;
  expiresAt: string;
};

export type PendingRefundRequestPayload = PendingCancelOrderPayload & {
  expectedPaymentId: string;
  expectedPaymentStatus: "confirmed" | "partially_refunded";
};

export type PendingPrivacyDeletionRequestPayload = {
  userId: string;
  scopeVersion: "neo-privacy-deletion-request-v1";
  expiresAt: string;
};

export type PendingActionPayload = PendingPlaceOrderPayload | PendingGroupDealParticipationPayload | PendingCancelOrderPayload | PendingRefundRequestPayload | PendingPrivacyDeletionRequestPayload;

type PendingActionRow = {
  id: string;
  chat_session_id: string;
  actor_user_id: string;
  action_type: PendingActionType;
  status: PendingActionStatus;
  canonical_payload_json: string;
  payload_digest: string;
  displayed_summary: string;
  expires_at: string;
  confirmation_event_id: string | null;
  confirmation_digest: string | null;
  confirmed_at: string | null;
  execution_started_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  expired_at: string | null;
  invalidated_at: string | null;
  invalidation_reason: string | null;
  result_entity_ids_json: string | null;
  created_at: string;
  updated_at: string;
};

export type PendingActionRecord<TPayload extends PendingActionPayload = PendingActionPayload> = {
  id: string;
  chatSessionId: string;
  actorUserId: string;
  actionType: PendingActionType;
  status: PendingActionStatus;
  payload: TPayload;
  payloadDigest: string;
  displayedSummary: string;
  expiresAt: string;
  confirmationEventId?: string;
  confirmationDigest?: string;
  confirmedAt?: string;
  executionStartedAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  expiredAt?: string;
  invalidatedAt?: string;
  invalidationReason?: string;
  resultEntityIds?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
};

export class PendingActionError extends Error {
  constructor(readonly code: "not_found" | "wrong_actor" | "wrong_action" | "invalid_token" | "not_open" | "expired" | "tampered", message: string) {
    super(message);
    this.name = "PendingActionError";
  }
}

export async function createPendingPlaceOrderAction(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    actorUserId: string;
    payload: PendingPlaceOrderPayload;
    displayedSummary: string;
    now?: string;
  },
): Promise<PendingActionRecord<PendingPlaceOrderPayload>> {
  return await createPendingAction(db, { ...input, actionType: "place_order", replacementReason: "Replaced by a newer checkout summary." });
}

export async function createPendingCancelOrderAction(
  db: AppDatabase,
  input: { chatSessionId: string; actorUserId: string; payload: PendingCancelOrderPayload; displayedSummary: string; now?: string },
): Promise<PendingActionRecord<PendingCancelOrderPayload>> {
  return await createPendingAction(db, { ...input, actionType: "cancel_order", replacementReason: "Replaced by a newer cancellation summary." });
}

export async function createPendingGroupDealParticipationAction(
  db: AppDatabase,
  input: { chatSessionId: string; actorUserId: string; payload: PendingGroupDealParticipationPayload; displayedSummary: string; now?: string },
): Promise<PendingActionRecord<PendingGroupDealParticipationPayload>> {
  return await createPendingAction(db, { ...input, actionType: "join_group_deal", replacementReason: "Replaced by a newer group-deal participation summary." });
}

export async function createPendingRefundRequestAction(
  db: AppDatabase,
  input: { chatSessionId: string; actorUserId: string; payload: PendingRefundRequestPayload; displayedSummary: string; now?: string },
): Promise<PendingActionRecord<PendingRefundRequestPayload>> {
  return await createPendingAction(db, { ...input, actionType: "request_refund", replacementReason: "Replaced by a newer refund-request summary." });
}

export async function createPendingPrivacyDeletionRequestAction(
  db: AppDatabase,
  input: { chatSessionId: string; actorUserId: string; payload: PendingPrivacyDeletionRequestPayload; displayedSummary: string; now?: string },
): Promise<PendingActionRecord<PendingPrivacyDeletionRequestPayload>> {
  return await createPendingAction(db, { ...input, actionType: "request_privacy_deletion", replacementReason: "Replaced by a newer privacy-deletion review." });
}

export async function getPendingAction<TPayload extends PendingActionPayload = PendingActionPayload>(db: AppDatabase, id: string): Promise<PendingActionRecord<TPayload>> {
  const row = await db.queryOne<PendingActionRow>("SELECT * FROM pending_actions WHERE id = $1", [id]);
  if (!row) throw new PendingActionError("not_found", "Pending action not found.");
  return mapPendingAction(row);
}

export async function latestOpenPendingAction<TPayload extends PendingActionPayload = PendingActionPayload>(db: AppDatabase, chatSessionId: string, actionType: PendingActionType): Promise<PendingActionRecord<TPayload> | undefined> {
  const row = await db.queryOne<PendingActionRow>(
    `SELECT * FROM pending_actions
     WHERE chat_session_id = $1 AND action_type = $2 AND status IN ('awaiting_confirmation', 'confirmed', 'executing')
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [chatSessionId, actionType],
  );
  return row ? mapPendingAction<TPayload>(row) : undefined;
}

/** The action a used confirmation already carried out, for the same person in the same chat. Undefined when it was never carried out. */
export async function completedPendingAction(
  db: AppDatabase,
  input: { actionId: string; actionType: PendingActionType; chatSessionId: string; actorUserId: string; payloadDigest?: string },
): Promise<PendingActionRecord | undefined> {
  const row = await db.queryOne<PendingActionRow>(
    `SELECT * FROM pending_actions
     WHERE id = $1 AND action_type = $2 AND chat_session_id = $3 AND actor_user_id = $4 AND status = 'completed'`,
    [input.actionId, input.actionType, input.chatSessionId, input.actorUserId],
  );
  const action = row ? mapPendingAction(row) : undefined;
  return action && (input.payloadDigest === undefined || safeDigestEqual(input.payloadDigest, action.payloadDigest)) ? action : undefined;
}

export async function beginPendingActionExecution<TPayload extends PendingActionPayload = PendingActionPayload>(
  db: AppDatabase,
  input: {
    actionId: string;
    actionType: PendingActionType;
    chatSessionId: string;
    actorUserId: string;
    payloadDigest: string;
    confirmationEventId: string;
    now?: string;
  },
): Promise<PendingActionRecord<TPayload>> {
  const now = input.now ?? new Date().toISOString();
  const action = await validatePendingActionConfirmation<TPayload>(db, input);

  return await db.transaction(async (transaction) => {
    const confirmed = await transaction.execute(
      `UPDATE pending_actions
       SET status = 'confirmed', confirmation_event_id = $1, confirmation_digest = $2, confirmed_at = $3, updated_at = $4
       WHERE id = $5 AND status = 'awaiting_confirmation'`,
      [requiredText(input.confirmationEventId, "Confirmation event id"), input.payloadDigest, now, now, action.id],
    );
    if (Number(confirmed.changes) !== 1) throw new PendingActionError("not_open", "This confirmation has already been claimed.");

    const executing = await transaction.execute(
      `UPDATE pending_actions SET status = 'executing', execution_started_at = $1, updated_at = $2
       WHERE id = $3 AND status = 'confirmed'`,
      [now, now, action.id],
    );
    if (Number(executing.changes) !== 1) throw new PendingActionError("not_open", "This confirmation could not be claimed for execution.");
    return await getPendingAction<TPayload>(transaction, action.id);
  });
}

export async function validatePendingActionConfirmation<TPayload extends PendingActionPayload = PendingActionPayload>(
  db: AppDatabase,
  input: {
    actionId: string;
    actionType: PendingActionType;
    chatSessionId: string;
    actorUserId: string;
    payloadDigest: string;
    now?: string;
  },
): Promise<PendingActionRecord<TPayload>> {
  const now = input.now ?? new Date().toISOString();
  const action = await getPendingAction<TPayload>(db, input.actionId);
  if (action.actionType !== input.actionType) throw new PendingActionError("wrong_action", "Confirmation does not match this action.");
  if (action.chatSessionId !== input.chatSessionId || action.actorUserId !== input.actorUserId) {
    throw new PendingActionError("wrong_actor", "Confirmation does not belong to this conversation.");
  }
  if (action.status !== "awaiting_confirmation") throw new PendingActionError("not_open", "This confirmation has already been used or is no longer available.");
  if (Date.parse(action.expiresAt) <= Date.parse(now)) {
    await db.execute(
      "UPDATE pending_actions SET status = 'expired', expired_at = $1, updated_at = $2 WHERE id = $3 AND status = 'awaiting_confirmation'",
      [now, now, action.id],
    );
    throw new PendingActionError("expired", "This checkout summary has expired.");
  }

  const storedCanonicalPayload = canonicalJson(action.payload);
  const storedDigest = digestCanonicalPayload(storedCanonicalPayload);
  if (!safeDigestEqual(storedDigest, action.payloadDigest)) {
    await invalidatePendingAction(db, action.id, "Stored action payload failed its integrity check.", now);
    throw new PendingActionError("tampered", "This checkout summary is no longer valid.");
  }
  if (!safeDigestEqual(input.payloadDigest, action.payloadDigest)) {
    throw new PendingActionError("invalid_token", "Confirmation token does not match this checkout summary.");
  }
  return action;
}

export async function completePendingAction(
  db: AppDatabase,
  actionId: string,
  resultEntityIds: Record<string, string>,
  now: string = new Date().toISOString(),
): Promise<PendingActionRecord> {
  return await db.transaction(async (transaction) => {
    const result = await transaction.execute(
      `UPDATE pending_actions
       SET status = 'completed', result_entity_ids_json = $1, completed_at = $2, updated_at = $3
       WHERE id = $4 AND status = 'executing'`,
      [canonicalJson(resultEntityIds), now, now, actionId],
    );
    if (Number(result.changes) !== 1) throw new PendingActionError("not_open", "Pending action is not executing.");
    return await getPendingAction(transaction, actionId);
  });
}

export async function cancelPendingAction(
  db: AppDatabase,
  input: { actionId: string; chatSessionId: string; actorUserId: string; now?: string },
): Promise<PendingActionRecord> {
  const now = input.now ?? new Date().toISOString();
  return await db.transaction(async (transaction) => {
    const action = await getPendingAction(transaction, input.actionId);
    if (action.chatSessionId !== input.chatSessionId || action.actorUserId !== input.actorUserId) {
      throw new PendingActionError("wrong_actor", "Cancellation does not belong to this conversation.");
    }
    const result = await transaction.execute(
      `UPDATE pending_actions SET status = 'cancelled', cancelled_at = $1, updated_at = $2
       WHERE id = $3 AND status = 'awaiting_confirmation'`,
      [now, now, action.id],
    );
    if (Number(result.changes) !== 1) throw new PendingActionError("not_open", "This action can no longer be cancelled.");
    return await getPendingAction(transaction, action.id);
  });
}

export async function invalidatePendingAction(
  db: AppDatabase,
  actionId: string,
  reason: string,
  now: string = new Date().toISOString(),
): Promise<PendingActionRecord> {
  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `UPDATE pending_actions
       SET status = 'invalidated', invalidated_at = $1, invalidation_reason = $2, updated_at = $3
       WHERE id = $4 AND status IN ('awaiting_confirmation', 'confirmed', 'executing')`,
      [now, requiredText(reason, "Invalidation reason"), now, actionId],
    );
    return await getPendingAction(transaction, actionId);
  });
}

export function pendingActionConfirmationId(action: Pick<PendingActionRecord, "id" | "payloadDigest">): string {
  return `confirm_order:${action.id}:${action.payloadDigest}`;
}

export function pendingActionCancellationId(action: Pick<PendingActionRecord, "id">): string {
  return `dismiss_checkout:${action.id}`;
}

export function pendingOrderRemedyConfirmationId(
  action: Pick<PendingActionRecord, "id" | "payloadDigest" | "actionType">,
): string {
  if (action.actionType === "cancel_order") return `confirm_cancel_order:${action.id}:${action.payloadDigest}`;
  if (action.actionType === "request_refund") return `confirm_refund_request:${action.id}:${action.payloadDigest}`;
  throw new Error("Order-remedy confirmation requires a cancellation or refund action.");
}

export function pendingGroupDealParticipationConfirmationId(
  action: Pick<PendingActionRecord, "id" | "payloadDigest" | "actionType">,
): string {
  if (action.actionType !== "join_group_deal") throw new Error("Group-deal confirmation requires a participation action.");
  return `confirm_group_deal:${action.id}:${action.payloadDigest}`;
}

export function pendingPrivacyDeletionConfirmationId(
  action: Pick<PendingActionRecord, "id" | "payloadDigest" | "actionType">,
): string {
  if (action.actionType !== "request_privacy_deletion") throw new Error("Privacy-deletion confirmation requires a privacy action.");
  return `confirm_privacy_request:${action.id}:${action.payloadDigest}`;
}

export function pendingPrivacyDeletionCancellationId(
  action: Pick<PendingActionRecord, "id" | "actionType">,
): string {
  if (action.actionType !== "request_privacy_deletion") throw new Error("Privacy-deletion cancellation requires a privacy action.");
  return `cancel_privacy_request:${action.id}`;
}

export function parsePendingActionConfirmation(value: string | undefined): { actionId: string; payloadDigest: string } | undefined {
  const match = value?.trim().match(/^confirm_order:([0-9a-f-]{36}):([0-9a-f]{64})$/i);
  return match?.[1] && match[2] ? { actionId: match[1], payloadDigest: match[2].toLowerCase() } : undefined;
}

export function parsePendingActionCancellation(value: string | undefined): { actionId: string } | undefined {
  const match = value?.trim().match(/^dismiss_checkout:([0-9a-f-]{36})$/i);
  return match?.[1] ? { actionId: match[1] } : undefined;
}

export function parsePendingOrderRemedyConfirmation(value: string | undefined): { actionId: string; actionType: Extract<PendingActionType, "cancel_order" | "request_refund">; payloadDigest: string } | undefined {
  const match = value?.trim().match(/^confirm_(cancel_order|refund_request):([0-9a-f-]{36}):([0-9a-f]{64})$/i);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  return {
    actionId: match[2],
    actionType: match[1].toLowerCase() === "cancel_order" ? "cancel_order" : "request_refund",
    payloadDigest: match[3].toLowerCase(),
  };
}

export function parsePendingGroupDealParticipationConfirmation(value: string | undefined): { actionId: string; payloadDigest: string } | undefined {
  const match = value?.trim().match(/^confirm_group_deal:([0-9a-f-]{36}):([0-9a-f]{64})$/i);
  return match?.[1] && match[2] ? { actionId: match[1], payloadDigest: match[2].toLowerCase() } : undefined;
}

export function parsePendingPrivacyDeletionConfirmation(value: string | undefined): { actionId: string; payloadDigest: string } | undefined {
  const match = value?.trim().match(/^confirm_privacy_request:([0-9a-f-]{36}):([0-9a-f]{64})$/i);
  return match?.[1] && match[2] ? { actionId: match[1], payloadDigest: match[2].toLowerCase() } : undefined;
}

export function parsePendingPrivacyDeletionCancellation(value: string | undefined): { actionId: string } | undefined {
  const match = value?.trim().match(/^cancel_privacy_request:([0-9a-f-]{36})$/i);
  return match?.[1] ? { actionId: match[1] } : undefined;
}

function mapPendingAction<TPayload extends PendingActionPayload = PendingActionPayload>(row: PendingActionRow): PendingActionRecord<TPayload> {
  return {
    id: row.id,
    chatSessionId: row.chat_session_id,
    actorUserId: row.actor_user_id,
    actionType: row.action_type,
    status: row.status,
    payload: JSON.parse(row.canonical_payload_json) as TPayload,
    payloadDigest: row.payload_digest,
    displayedSummary: row.displayed_summary,
    expiresAt: row.expires_at,
    confirmationEventId: row.confirmation_event_id ?? undefined,
    confirmationDigest: row.confirmation_digest ?? undefined,
    confirmedAt: row.confirmed_at ?? undefined,
    executionStartedAt: row.execution_started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    cancelledAt: row.cancelled_at ?? undefined,
    expiredAt: row.expired_at ?? undefined,
    invalidatedAt: row.invalidated_at ?? undefined,
    invalidationReason: row.invalidation_reason ?? undefined,
    resultEntityIds: row.result_entity_ids_json ? JSON.parse(row.result_entity_ids_json) as Record<string, string> : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function createPendingAction<TPayload extends PendingActionPayload>(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    actorUserId: string;
    actionType: PendingActionType;
    payload: TPayload;
    displayedSummary: string;
    replacementReason: string;
    now?: string;
  },
): Promise<PendingActionRecord<TPayload>> {
  const now = input.now ?? new Date().toISOString();
  const canonicalPayload = canonicalJson(input.payload);
  const payloadDigest = digestCanonicalPayload(canonicalPayload);
  const id = randomUUID();

  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `UPDATE pending_actions
       SET status = 'invalidated', invalidated_at = $1, invalidation_reason = $2, updated_at = $3
       WHERE chat_session_id = $4 AND action_type = $5 AND status = 'awaiting_confirmation'`,
      [now, input.replacementReason, now, input.chatSessionId, input.actionType],
    );
    await transaction.execute(
      `INSERT INTO pending_actions (
        id, chat_session_id, actor_user_id, action_type, status, canonical_payload_json,
        payload_digest, displayed_summary, expires_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'awaiting_confirmation', $5, $6, $7, $8, $9, $10)`,
      [id, input.chatSessionId, input.actorUserId, input.actionType, canonicalPayload, payloadDigest,
        requiredText(input.displayedSummary, "Pending action summary"), input.payload.expiresAt, now, now],
    );
    return await getPendingAction<TPayload>(transaction, id);
  });
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalValue(item)]),
  );
}

function digestCanonicalPayload(canonicalPayload: string): string {
  return createHash("sha256").update(canonicalPayload).digest("hex");
}

function safeDigestEqual(left: string, right: string): boolean {
  return left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function requiredText(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`${label} is required.`);
  return text;
}
