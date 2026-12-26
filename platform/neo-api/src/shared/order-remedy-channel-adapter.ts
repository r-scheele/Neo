import {
  defineChannelOutcome,
  type ChannelOutcome,
  validateChannelOutcome,
} from "./channel-outcome";
import type { OrderRecord } from "../commerce/orders";
import {
  pendingOrderRemedyConfirmationId,
  type PendingActionRecord,
  type PendingCancelOrderPayload,
  type PendingRefundRequestPayload,
} from "./pending-actions";
import type { PaymentRecord } from "./payments";

export const ORDER_REMEDY_CHANNEL_ADAPTER_VERSION = "neo-order-remedy-channel-adapter-v1" as const;
export const ORDER_REMEDY_CHANNEL_LEGACY_ADAPTER_VERSION = "neo-order-remedy-channel-adapter-legacy-v1" as const;

export type OrderRemedyChannelRoute =
  | "reference_required"
  | "access_denied"
  | "not_eligible"
  | "review"
  | "cancellation_completed"
  | "refund_requested"
  | "confirmation_invalid";

export type OrderRemedyChannelOutcome = ChannelOutcome<
  OrderRemedyChannelRoute,
  "pending_action" | "pending_action_invalidation" | "order_cancellation" | "refund_request",
  "provide_order_reference" | "open_secure_tracking" | "confirm_or_keep" | "none"
>;

type RemedyAction = PendingActionRecord<PendingCancelOrderPayload> | PendingActionRecord<PendingRefundRequestPayload>;

export type OrderRemedyChannelAdapter = {
  version: typeof ORDER_REMEDY_CHANNEL_ADAPTER_VERSION | typeof ORDER_REMEDY_CHANNEL_LEGACY_ADAPTER_VERSION;
  referenceRequired(body?: string): OrderRemedyChannelOutcome;
  accessDenied(body?: string): OrderRemedyChannelOutcome;
  notEligible(input: {
    action: "cancel_order" | "request_refund";
    order: OrderRecord;
    payment?: PaymentRecord;
    reason?: string;
    composedBody?: string;
  }): OrderRemedyChannelOutcome;
  review(action: RemedyAction, prefix?: string, composedBody?: string): OrderRemedyChannelOutcome;
  cancellationCompleted(orderNumber: string, composedBody?: string): OrderRemedyChannelOutcome;
  refundRequested(order: OrderRecord, payment?: PaymentRecord, composedBody?: string): OrderRemedyChannelOutcome;
  confirmationInvalid(body: string, pendingActionInvalidated: boolean): OrderRemedyChannelOutcome;
};

export const orderRemedyChannelAdapter: OrderRemedyChannelAdapter = createAdapter(ORDER_REMEDY_CHANNEL_ADAPTER_VERSION);
export const legacyOrderRemedyChannelAdapter: OrderRemedyChannelAdapter = createAdapter(ORDER_REMEDY_CHANNEL_LEGACY_ADAPTER_VERSION);

export function orderRemedyCancellationSummary(order: OrderRecord, expiresAt: string): string {
  return [
    `Cancel order ${order.orderNumber}? We’ll show any refund step after cancellation is confirmed.`,
    "This unpaid order will release its reserved stock. It cannot cancel a captured payment.",
    `Confirmation expires ${formatExpiry(expiresAt)}. Nothing changes until you use Confirm cancellation below.`,
  ].join("\n");
}

/** A chargeback or an earlier refund can have taken a part, so the whole amount may not be promised. */
function refundAmount(order: OrderRecord, payment: PaymentRecord | undefined): string {
  return `${payment?.status === "partially_refunded" ? "what is left of " : ""}${formatNaira(payment?.amount ?? order.total)}`;
}

export function orderRemedyRefundSummary(order: OrderRecord, payment: PaymentRecord | undefined, expiresAt: string): string {
  return [
    `Request refund review for ${order.orderNumber} (${refundAmount(order, payment)} ${order.currency}).`,
    "This places the order in refund review and holds payout eligibility. It does not send money or call the payment provider.",
    `Confirmation expires ${formatExpiry(expiresAt)}. Nothing changes until you use Confirm refund below.`,
  ].join("\n");
}

export function orderRemedyRefundStatus(
  order: OrderRecord,
  payment: PaymentRecord | undefined,
  stage: "open" | "in progress" | "complete",
): string {
  const nextUpdateAt = new Date(Date.parse(order.updatedAt) + 48 * 60 * 60 * 1_000).toISOString();
  return [
    stage === "complete" ? `Your refund of ${formatNaira(payment?.amount ?? order.total)} is complete.` : stage === "open" ? "Your refund request is open." : "Your refund is in progress.",
    `Amount: ${refundAmount(order, payment)}`,
    `Stage: ${stage === "complete" ? "Complete" : stage === "open" ? "Review opened" : "Review in progress"}`,
    "Owner: Neo trust support",
    ...(stage === "open" ? ["No provider refund or money movement has been initiated."] : []),
    stage === "complete" ? `Completed: ${formatExpiry(order.updatedAt)}` : `Next update: by ${formatExpiry(nextUpdateAt)}`,
  ].join("\n");
}

export function validateOrderRemedyChannelOutcome(outcome: OrderRemedyChannelOutcome): void {
  validateChannelOutcome(outcome);
  if (outcome.route === "review"
    && (outcome.maximumWrites !== 1 || !outcome.allowedEffects.includes("pending_action"))) {
    throw new Error("Order-remedy review must bind exactly one pending action.");
  }
  if (outcome.route === "cancellation_completed"
    && (outcome.maximumWrites !== 1 || !outcome.allowedEffects.includes("order_cancellation"))) {
    throw new Error("Cancellation outcome must bind exactly one authorized cancellation.");
  }
  if (outcome.route === "refund_requested"
    && (outcome.maximumWrites !== 1 || !outcome.allowedEffects.includes("refund_request"))) {
    throw new Error("Refund outcome must bind exactly one authorized refund request.");
  }
  if (outcome.route === "confirmation_invalid") {
    const invalidated = outcome.allowedEffects.includes("pending_action_invalidation");
    if ((invalidated ? 1 : 0) !== outcome.maximumWrites) {
      throw new Error("Invalid confirmation must declare whether it invalidated one pending action.");
    }
  }
}

export function orderRemedyChannelOutcomeParity(
  current: OrderRemedyChannelAdapter,
  fallback: OrderRemedyChannelAdapter,
  fixture: { action: RemedyAction; order: OrderRecord; payment?: PaymentRecord },
): Array<{ route: OrderRemedyChannelRoute; parity: boolean }> {
  const cases: Array<[OrderRemedyChannelRoute, () => OrderRemedyChannelOutcome, () => OrderRemedyChannelOutcome]> = [
    ["reference_required", () => current.referenceRequired(), () => fallback.referenceRequired()],
    ["access_denied", () => current.accessDenied(), () => fallback.accessDenied()],
    ["not_eligible", () => current.notEligible({ action: "cancel_order", order: fixture.order, payment: fixture.payment }), () => fallback.notEligible({ action: "cancel_order", order: fixture.order, payment: fixture.payment })],
    ["review", () => current.review(fixture.action), () => fallback.review(fixture.action)],
    ["cancellation_completed", () => current.cancellationCompleted(fixture.order.orderNumber), () => fallback.cancellationCompleted(fixture.order.orderNumber)],
    ["refund_requested", () => current.refundRequested(fixture.order, fixture.payment), () => fallback.refundRequested(fixture.order, fixture.payment)],
    ["confirmation_invalid", () => current.confirmationInvalid("Confirmation rejected.", true), () => fallback.confirmationInvalid("Confirmation rejected.", true)],
  ];
  return cases.map(([route, currentOutcome, fallbackOutcome]) => {
    const left = currentOutcome();
    const right = fallbackOutcome();
    validateOrderRemedyChannelOutcome(left);
    validateOrderRemedyChannelOutcome(right);
    return { route, parity: JSON.stringify(left) === JSON.stringify(right) };
  });
}

function createAdapter(version: OrderRemedyChannelAdapter["version"]): OrderRemedyChannelAdapter {
  const outcome = (
    route: OrderRemedyChannelRoute,
    state: string,
    body: string,
    actions: OrderRemedyChannelOutcome["actions"],
    inputExpected: boolean,
    allowedEffects: OrderRemedyChannelOutcome["allowedEffects"],
    maximumWrites: number,
    recovery: OrderRemedyChannelOutcome["recovery"],
  ): OrderRemedyChannelOutcome => {
    const value: OrderRemedyChannelOutcome = defineChannelOutcome({
      route,
      state,
      body,
      actions,
      inputExpected,
      allowedEffects,
      maximumWrites,
      recovery,
    });
    validateOrderRemedyChannelOutcome(value);
    return value;
  };

  return {
    version,
    referenceRequired(body = "Send the Neo order reference from the buyer WhatsApp number before I stage this request.") {
      return outcome("reference_required", "order_tracking_needs_reference", body, [], true, [], 0, "provide_order_reference");
    },
    accessDenied(body = "I could not authorize that order for this WhatsApp buyer. Check the reference and try again; I changed nothing.") {
      return outcome("access_denied", "order_tracking_needs_reference", body, [], true, [], 0, "provide_order_reference");
    },
    notEligible(input) {
      const refundInProgress = input.action === "request_refund"
        && ["refund_requested", "refunded"].includes(input.order.status);
      const body = input.composedBody ?? (refundInProgress
        ? orderRemedyRefundStatus(input.order, input.payment, input.order.status === "refunded" ? "complete" : "in progress")
        : input.action === "cancel_order"
          ? "This order can’t be cancelled at its current stage. I have not changed the order or payment."
          : `${input.reason ?? "This order is not eligible for a refund request."} I have not changed the order or payment.`);
      return outcome(
        "not_eligible",
        "order_remedy_not_eligible",
        body,
        refundInProgress ? [{ id: `Track order ${input.order.orderNumber}`, title: "View status" }] : [],
        false,
        [],
        0,
        refundInProgress ? "open_secure_tracking" : "none",
      );
    },
    review(action, prefix, composedBody) {
      const body = composedBody ?? (prefix ? `${prefix}\n\n${action.displayedSummary}` : action.displayedSummary);
      return outcome(
        "review",
        "order_remedy_confirmation_pending",
        body,
        [
          { id: pendingOrderRemedyConfirmationId(action), title: action.actionType === "cancel_order" ? "Confirm cancellation" : "Confirm refund" },
          { id: "Track order", title: action.actionType === "cancel_order" ? "Keep order" : "View status" },
        ],
        false,
        ["pending_action"],
        1,
        "confirm_or_keep",
      );
    },
    cancellationCompleted(orderNumber, composedBody) {
      return outcome(
        "cancellation_completed",
        "buyer_order_cancelled",
        composedBody ?? `Order ${orderNumber} is cancelled. Reserved stock has been released. No refund was initiated because no captured payment was cancelled.`,
        [],
        false,
        ["order_cancellation"],
        1,
        "none",
      );
    },
    refundRequested(order, payment, composedBody) {
      return outcome(
        "refund_requested",
        "buyer_refund_requested",
        composedBody ?? orderRemedyRefundStatus(order, payment, "open"),
        [{ id: `Track order ${order.orderNumber}`, title: "View status" }],
        false,
        ["refund_request"],
        1,
        "open_secure_tracking",
      );
    },
    confirmationInvalid(body, pendingActionInvalidated) {
      return outcome(
        "confirmation_invalid",
        "order_remedy_confirmation_invalid",
        body,
        [],
        true,
        pendingActionInvalidated ? ["pending_action_invalidation"] : [],
        pendingActionInvalidated ? 1 : 0,
        "provide_order_reference",
      );
    },
  };
}

function formatExpiry(value: string): string {
  return new Intl.DateTimeFormat("en-NG", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "Africa/Lagos",
  }).format(new Date(value));
}

function formatNaira(amountMinor: number): string {
  return `NGN ${(amountMinor / 100).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
