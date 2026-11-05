import { formatMoney } from "../shared/domain";
import type { AppDatabase } from "../shared/db";
import { groupDealPageByCode, joinGroupDeal, type GroupDealJoinResult } from "./group-deals";
import {
  executeRegisteredConversationAction,
  groupDealParticipationToolFact,
  type ConversationToolExecution,
  type GroupDealParticipationToolFact,
} from "../shared/conversation-plan";
import { composeGroundedWorkflowResponse, type GroundedBuyerDiscoveryResponse } from "../shared/conversation-response";
import {
  beginPendingActionExecution,
  completePendingAction,
  createPendingGroupDealParticipationAction,
  invalidatePendingAction,
  type PendingActionRecord,
  type PendingGroupDealParticipationPayload,
  type StagedDeliveryAddress,
} from "../shared/pending-actions";

export const BUYER_GROUP_DEAL_ACTION_VERSION = "neo-buyer-group-deal-action-v1" as const;

export class BuyerGroupDealActionError extends Error {
  constructor(public readonly code: "writes_disabled", message: string) {
    super(message);
    this.name = "BuyerGroupDealActionError";
  }
}

export type StagedGroupDealParticipation = {
  version: typeof BUYER_GROUP_DEAL_ACTION_VERSION;
  action: PendingActionRecord<PendingGroupDealParticipationPayload>;
  response: GroundedBuyerDiscoveryResponse;
};

export type ConfirmedGroupDealParticipation = {
  version: typeof BUYER_GROUP_DEAL_ACTION_VERSION;
  action: PendingActionRecord<PendingGroupDealParticipationPayload>;
  result: GroupDealJoinResult;
  execution: ConversationToolExecution;
  fact: GroupDealParticipationToolFact;
  response: GroundedBuyerDiscoveryResponse;
};

export async function stageGroupDealParticipation(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    actorUserId: string;
    buyerId: string;
    code: string;
    stagedAddress: StagedDeliveryAddress;
    now?: Date;
  },
): Promise<StagedGroupDealParticipation> {
  if (!input.actorUserId.trim() || input.actorUserId !== input.buyerId) {
    throw new Error("Group deal participation requires the verified buyer.");
  }
  const now = input.now ?? new Date();
  const page = await groupDealPageByCode(db, input.code, { now });
  if (!page || page.deal.status !== "active") throw new Error("This group deal is no longer accepting buyers.");
  if (page.participants.some((participant) => participant.buyerId === input.buyerId)) {
    throw new Error("This buyer has already joined the group deal.");
  }
  if (page.product.availableForSale < page.joinedCount + 1) {
    throw new Error("This group deal no longer has enough available stock for another buyer.");
  }
  const expiresAt = new Date(Math.min(Date.parse(page.deal.deadlineAt), now.getTime() + 15 * 60_000)).toISOString();
  const action = await createPendingGroupDealParticipationAction(db, {
    chatSessionId: input.chatSessionId,
    actorUserId: input.actorUserId,
    payload: {
      buyerId: input.buyerId,
      dealId: page.deal.id,
      code: page.deal.code,
      merchantId: page.deal.merchantId,
      storeId: page.deal.storeId,
      productId: page.deal.productId,
      productVariantId: page.deal.productVariantId,
      title: page.deal.title,
      regularPrice: page.deal.regularPrice,
      discountedPrice: page.deal.discountedPrice,
      currency: page.deal.currency,
      deadlineAt: page.deal.deadlineAt,
      threshold: page.deal.threshold,
      joinedCount: page.joinedCount,
      availableForSale: page.product.availableForSale,
      dealUpdatedAt: page.deal.updatedAt,
      stagedAddress: input.stagedAddress,
      expiresAt,
    },
    displayedSummary: groupDealConfirmationSummary(page.deal.title, page.deal.discountedPrice, page.deal.currency, page.remainingToSuccess, expiresAt),
    now: now.toISOString(),
  });
  return {
    version: BUYER_GROUP_DEAL_ACTION_VERSION,
    action,
    response: composeGroundedWorkflowResponse({
      purpose: "group_deal_participation_confirmation",
      groundedFacts: [{ source: "session", sourceId: action.id, kind: "pending_group_deal_participation", value: pendingGroupDealFact(action) }],
      recovery: "review_group_deal_confirmation",
      nextStep: "confirm_group_deal_participation",
      surface: "buttons",
      body: action.displayedSummary,
    }),
  };
}

export async function confirmGroupDealParticipation(
  db: AppDatabase,
  input: {
    actionId: string;
    chatSessionId: string;
    actorUserId: string;
    payloadDigest: string;
    confirmationEventId: string;
    automatedCommerceWritesEnabled: boolean;
    now?: Date;
  },
): Promise<ConfirmedGroupDealParticipation> {
  if (!input.automatedCommerceWritesEnabled) {
    throw new BuyerGroupDealActionError("writes_disabled", "Automated commerce writes are paused; this confirmation remains pending.");
  }
  const now = input.now ?? new Date();
  let action = await beginPendingActionExecution<PendingGroupDealParticipationPayload>(db, {
    actionId: input.actionId,
    actionType: "join_group_deal",
    chatSessionId: input.chatSessionId,
    actorUserId: input.actorUserId,
    payloadDigest: input.payloadDigest,
    confirmationEventId: input.confirmationEventId,
    now: now.toISOString(),
  });
  if (action.payload.buyerId !== input.actorUserId) {
    await invalidatePendingAction(db, action.id, "Confirmed buyer no longer matches the staged participant.", now.toISOString());
    throw new Error("Group deal confirmation does not belong to this buyer.");
  }
  try {
    const confirmed = await executeRegisteredConversationAction({
      tool: "join_group_deal",
      authorization: { kind: "pending_action", actorUserId: input.actorUserId, idempotencyKey: action.id, pendingAction: action },
      execute: async () => await joinGroupDeal(db, {
        actor: { actorType: "user", actorId: input.actorUserId },
        code: action.payload.code,
        buyerId: action.payload.buyerId,
        stagedAddress: action.payload.stagedAddress,
        expected: {
          dealId: action.payload.dealId,
          merchantId: action.payload.merchantId,
          storeId: action.payload.storeId,
          productId: action.payload.productId,
          productVariantId: action.payload.productVariantId,
          regularPrice: action.payload.regularPrice,
          discountedPrice: action.payload.discountedPrice,
          currency: action.payload.currency,
          deadlineAt: action.payload.deadlineAt,
          threshold: action.payload.threshold,
          joinedCount: action.payload.joinedCount,
          availableForSale: action.payload.availableForSale,
          dealUpdatedAt: action.payload.dealUpdatedAt,
        },
        now,
      }),
      summarize: (result) => groupDealParticipationToolFact({
        chatSessionId: input.chatSessionId,
        actorUserId: input.actorUserId,
        actionId: action.id,
        confirmationEventId: input.confirmationEventId,
        result,
      }),
    });
    const fact = confirmed.execution.result as GroupDealParticipationToolFact;
    action = await completePendingAction(db, action.id, {
      participantId: confirmed.value.participant.id,
      ...(confirmed.value.order ? { orderId: confirmed.value.order.id } : {}),
    }, now.toISOString()) as PendingActionRecord<PendingGroupDealParticipationPayload>;
    const orderCommitted = fact.conversion.state === "order_committed";
    const body = orderCommitted
      ? `You joined ${fact.deal.title}. The threshold was reached and order ${fact.conversion.orderNumber} was committed at ${formatMoney(fact.conversion.total ?? 0, fact.conversion.currency)}.`
      : `You joined ${fact.deal.title}. ${fact.deal.remainingToSuccess} more ${fact.deal.remainingToSuccess === 1 ? "buyer is" : "buyers are"} needed before any order exists.`;
    const response = composeGroundedWorkflowResponse({
      purpose: "group_deal_participation_result",
      groundedFacts: [{ source: "tool", sourceId: "join_group_deal", kind: "authorized_group_deal_participation", value: fact }],
      recovery: "none",
      nextStep: orderCommitted ? "review_group_deal_order" : "wait_for_group_deal_threshold",
      surface: "text",
      body,
    });
    return { version: BUYER_GROUP_DEAL_ACTION_VERSION, action, result: confirmed.value, execution: confirmed.execution, fact, response };
  } catch (error) {
    await invalidatePendingAction(db, action.id, error instanceof Error ? error.message : "Group deal participation failed.", now.toISOString());
    throw error;
  }
}

function groupDealConfirmationSummary(title: string, price: number, currency: string, remaining: number, expiresAt: string): string {
  return [
    `Join ${title} at ${formatMoney(price, currency)}.`,
    `${remaining} more ${remaining === 1 ? "buyer is" : "buyers are"} currently needed. An order exists only if the threshold conversion commits.`,
    `Confirmation expires ${new Date(expiresAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })}. Nothing changes until you use the bound confirmation button.`,
  ].join("\n");
}

function pendingGroupDealFact(action: PendingActionRecord<PendingGroupDealParticipationPayload>): Record<string, unknown> {
  return {
    actionId: action.id,
    actionType: action.actionType,
    buyerId: action.payload.buyerId,
    dealId: action.payload.dealId,
    code: action.payload.code,
    productId: action.payload.productId,
    productVariantId: action.payload.productVariantId,
    regularPrice: action.payload.regularPrice,
    discountedPrice: action.payload.discountedPrice,
    currency: action.payload.currency,
    deadlineAt: action.payload.deadlineAt,
    threshold: action.payload.threshold,
    joinedCount: action.payload.joinedCount,
    availableForSale: action.payload.availableForSale,
    expiresAt: action.expiresAt,
  };
}
