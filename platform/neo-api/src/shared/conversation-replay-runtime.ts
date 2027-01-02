import { compileConversationToolPlan, CONVERSATION_TOOL_REGISTRY, CONVERSATION_TOOL_REGISTRY_VERSION, type BuyerCartMutationToolFact, type BuyerCheckoutOrderToolFact, type BuyerCheckoutPaymentToolFact, type BuyerCheckoutQuoteAcceptanceToolFact, type BuyerOrderRemedyActionToolFact, type BuyerOrderReviewActionToolFact, type BuyerPendingCheckoutToolFact, type BuyerSavedCartToolFact, type CatalogueToolFact, type ConversationToolExecution, type ConversationToolResult, type GroupDealParticipationToolFact, type GroupDealToolFact, type HumanSupportActionFact, type OrderStatusToolFact, type PrivacyDeletionActionFact, type SellerCatalogueItemToolFact, type SellerCatalogueListToolFact, type SellerCustomerDetailToolFact, type SellerCustomerListToolFact, type SellerCustomerSummaryToolFact, type SellerOrderDetailToolFact, type SellerOrderListToolFact, type SellerPayoutSummaryToolFact, type SellerProductDraftToolFact, type SellerWorkspaceStatusToolFact } from "./conversation-plan";
import { applyBuyerDiscoveryDialoguePolicy, DIALOGUE_POLICY_VERSION, type BuyerDiscoveryOutcomeContext } from "./conversation-policy";
import {
  createConversationReplayEnvelope,
  conversationBuyerActionReplayEvidence,
  diffConversationReplayTraces,
  replayConversationTrace,
  redactConversationReplayEvidence,
  verifyConversationActionReplayBinding,
  CONVERSATION_RUNTIME_VERSION,
  type ConversationReplayDiff,
  type ConversationReplayEnvelope,
  type ConversationReplayActionReceiptEvidence,
  type ConversationReplayTrace,
} from "./conversation-replay";
import {
  composeGroundedBuyerDiscoveryResponse,
  composeGroundedOrderTrackingResponse,
  composeGroundedSellerOrderResponse,
  composeGroundedSellerPayoutResponse,
  composeGroundedSellerCustomerResponse,
  composeGroundedSellerWorkspaceStatusResponse,
  composeGroundedSellerProductResponse,
  composeGroundedPrivacyDeletionResponse,
  composeGroundedHumanSupportResponse,
  composeGroundedSellerActionResponse,
  composeGroundedWorkflowResponse,
  GROUNDED_RESPONSE_COMPOSER_VERSION,
  type GroundedBuyerDiscoveryResponse,
  type GroundedResponseFact,
} from "./conversation-response";
import { parseBuyerProductReference } from "./conversation-reference";
import {
  applyConversationDecision,
  buyerSearchQuery,
  detectConversationFailures,
  syncCommerceSessionState,
  validateRequiredTools,
  type CommerceSessionState,
  type ConversationToolName,
} from "./conversation-state";
import { conversationPlanNeedsClarification, createConversationDecisionTrace, groundConcreteBuyerDiscoveryPlan, groundSellerOrderReadPlan, groundSellerPayoutReadPlan, groundSellerCustomerReadPlan, groundBuyerPreActionReadPlan, groundSellerWorkspaceStatusReadPlan, groundSellerProductReadPlan, groundPrivacyDeletionIntakePlan, groundHumanSupportEscalationPlan, groundSellerRegistrationActionPlan, groundSellerProductPublicationActionPlan, groundSellerOrderFulfilmentActionPlan, groundSellerCustomerFollowUpActionPlan, groundSellerProtectedHandoffActionPlan, normalizeConversationPlan } from "../../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type ConversationPlan } from "./commerce-conversation-contracts";
import { replayFrozenSellerAction, sellerActionResultDigest, sellerFulfilmentReplayDigest, sellerReplayAuthorityDigest, SELLER_ACTION_REPLAY_VERSION, type SellerActionAuthorization, type SellerActionFact, type SellerCustomerFollowUpActionFact, type SellerFulfilmentReplayBinding, type SellerOrderFulfilmentActionFact, type SellerProductPublicationActionFact, type SellerProtectedHandoffActionFact, type SellerRegistrationActionFact, type SellerReplayAuthorityBinding } from "../commerce/seller-conversation-actions";
import type { SellerOrderActionIntent } from "../commerce/seller-orders";

export const CONVERSATION_CANDIDATE_ADAPTER_VERSION = "neo-conversation-candidate-adapter-v21" as const;
export const CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION = "neo-conversation-candidate-plans-v1" as const;

export type ConversationCandidatePlanBundle = {
  schemaVersion: typeof CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION;
  applicationRelease: string;
  planner: {
    provider: string;
    model: string;
    promptVersion: string;
    schemaVersion: string;
  };
  outputs: Array<{
    decisionId: string;
    messageEventId: string;
    plan: unknown;
  }>;
};

export type ConversationCandidateReplayResult = {
  trace: ConversationReplayTrace;
  diff: ConversationReplayDiff;
  coverage: {
    adapterVersion: typeof CONVERSATION_CANDIDATE_ADAPTER_VERSION;
    scope: "grounded_authorization_aware_replay";
    turnsReexecuted: number;
    frozenToolFactsReused: number;
    providerCalls: 0;
    databaseReads: 0;
    databaseWrites: 0;
  };
};

function sellerReplayAuthorityForTurn(
  production: ConversationReplayEnvelope,
  authorization: SellerActionAuthorization,
  subjectType: SellerReplayAuthorityBinding["subjectType"],
  subjectId: string,
): SellerReplayAuthorityBinding {
  return {
    chatSessionId: production.chatSessionId,
    sessionUserId: authorization.actorUserId,
    actorUserId: authorization.actorUserId,
    subjectType,
    subjectId,
  };
}

function groundedSellerActionResult(production: ConversationReplayEnvelope, tool: string): SellerActionFact {
  const composition = record(production.response.composition, "grounded response composition");
  const grounded = array(composition.groundedFacts)
    .map((value) => record(value, "grounded seller action fact"))
    .find((value) => value.source === "tool" && value.sourceId === tool && value.kind === "authorized_seller_action_result");
  if (!grounded?.value) {
    throw new Error(`Candidate replay requires independently recorded grounded action evidence for decision ${production.decisionId}.`);
  }
  return structuredClone(grounded.value) as SellerActionFact;
}

function trustedSellerActionReceipt(
  trace: ConversationReplayTrace,
  production: ConversationReplayEnvelope,
  tool: string,
): ConversationReplayActionReceiptEvidence {
  const execution = array(record(production.tools.trace, "tool trace").results)
    .map((value) => record(value, "tool execution"))
    .find((value) => value.tool === tool && value.status === "executed");
  const evidence = execution?.evidence ? record(execution.evidence, "seller action evidence pointer") : undefined;
  const receiptId = string(evidence?.receiptId);
  const receipt = receiptId ? trace.actionReceipts?.[receiptId] : undefined;
  if (!receipt || receipt.receiptId !== receiptId) {
    throw new Error(`Candidate replay requires trusted persisted receipt evidence for decision ${production.decisionId}.`);
  }
  return structuredClone(receipt);
}

function executedSellerOrderActionTool(production: ConversationReplayEnvelope): string {
  const execution = array(record(production.tools.trace, "tool trace").results)
    .map((value) => record(value, "tool execution"))
    .find((value) => value.status === "executed" && string(value.tool)?.startsWith("seller_order_"));
  const tool = string(execution?.tool);
  if (!tool) throw new Error(`Candidate replay requires one completed seller order action for decision ${production.decisionId}.`);
  return tool;
}

export function reexecuteConversationReplayTrace(
  productionTrace: ConversationReplayTrace,
  input: { applicationRelease?: string; candidatePlans?: ConversationCandidatePlanBundle; actionBindingVerificationKey?: string },
): ConversationCandidateReplayResult {
  const production = replayConversationTrace(productionTrace);
  const candidatePlans = input.candidatePlans ? validateCandidatePlanBundle(input.candidatePlans, production) : undefined;
  const requestedRelease = input.applicationRelease === undefined ? undefined : candidateRelease(input.applicationRelease);
  if (candidatePlans && requestedRelease && candidatePlans.applicationRelease !== requestedRelease) {
    throw new Error("Candidate application release does not match the candidate-plan bundle.");
  }
  const applicationRelease = requestedRelease ?? candidatePlans?.applicationRelease;
  if (!applicationRelease) throw new Error("Candidate application release is required.");
  const candidateTurns: ConversationReplayEnvelope[] = [];
  let frozenToolFactsReused = 0;

  for (const [index, productionTurn] of production.turns.entries()) {
    const previousTurn = production.turns[index - 1];
    const previousCandidateTurn = candidateTurns[index - 1];
    // Direct replies record an outbound message but no grounded inputs to regenerate it.
    if (productionTurn.response.message && productionTurn.response.composition === undefined
      && !productionTurn.versions.responseComposer && !productionTurn.tools.actionBinding) {
      throw new Error("Unsupported replay turn: recorded reply has no grounded response composition.");
    }
    const purpose = replayPurpose(productionTurn);
    const sellerActionReceipt = purpose === "seller_protected_handoff_ready" ? trustedSellerActionReceipt(production, productionTurn, "open_seller_protected_handoff")
      : purpose?.startsWith("seller_customer_follow_up_") ? trustedSellerActionReceipt(production, productionTurn, "queue_seller_customer_follow_up")
      : purpose === "seller_order_action_completed" ? trustedSellerActionReceipt(production, productionTurn, executedSellerOrderActionTool(productionTurn))
      : purpose === "seller_product_published" ? trustedSellerActionReceipt(production, productionTurn, "publish_seller_product")
      : purpose === "seller_registration_completed" ? trustedSellerActionReceipt(production, productionTurn, "create_seller_workspace")
      : undefined;
    const postPurchaseAction = toolExecutions(productionTurn).some((execution) => execution.status === "executed" && ["cancel_order", "request_refund", "create_review"].includes(execution.tool))
      || Boolean(purpose?.startsWith("order_remedy") || purpose?.startsWith("order_cancellation") || purpose?.startsWith("refund_request") || purpose?.startsWith("order_review"));
    const checkoutAction = toolExecutions(productionTurn).some((execution) => execution.status === "executed" && ["update_buyer_cart", "accept_checkout_quote", "create_order", "initiate_payment"].includes(execution.tool));
    const result = postPurchaseAction
      ? reexecuteBuyerPostPurchaseActionTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
          input.actionBindingVerificationKey,
        )
      : checkoutAction
      ? reexecuteBuyerCheckoutActionTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
          input.actionBindingVerificationKey,
        )
      : purpose === "group_deal_participation_result"
      ? reexecuteGroupDealParticipationTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
          input.actionBindingVerificationKey,
        )
      : purpose === "human_support_opened" || purpose === "human_support_already_open"
      ? reexecuteHumanSupportEscalationTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
          input.actionBindingVerificationKey,
        )
      : purpose === "privacy_deletion_intake_recorded" || purpose === "privacy_deletion_intake_duplicate"
      ? reexecutePrivacyDeletionIntakeTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
          input.actionBindingVerificationKey,
        )
      : purpose === "seller_protected_handoff_ready"
      ? reexecuteSellerProtectedHandoffActionTurn(productionTurn, applicationRelease, candidatePlans?.outputs.get(productionTurn.decisionId), candidatePlans?.planner, sellerActionReceipt)
      : purpose?.startsWith("seller_customer_follow_up_")
      ? reexecuteSellerCustomerFollowUpActionTurn(productionTurn, applicationRelease, candidatePlans?.outputs.get(productionTurn.decisionId), candidatePlans?.planner, sellerActionReceipt)
      : purpose === "seller_order_action_completed"
      ? reexecuteSellerOrderFulfilmentActionTurn(productionTurn, applicationRelease, candidatePlans?.outputs.get(productionTurn.decisionId), candidatePlans?.planner, sellerActionReceipt)
      : purpose === "seller_product_published"
      ? reexecuteSellerProductPublicationActionTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
          sellerActionReceipt,
        )
      : purpose === "seller_registration_completed"
      ? reexecuteSellerRegistrationActionTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
          sellerActionReceipt,
        )
      : purpose === "checkout_address_required" || purpose === "checkout_confirmation" || purpose === "checkout_recovery"
      ? reexecuteBuyerPreActionReadTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        )
      : purpose?.startsWith("seller_catalogue") || purpose?.startsWith("seller_product")
      ? reexecuteSellerProductReadTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        )
      : purpose?.startsWith("seller_workspace")
      ? reexecuteSellerWorkspaceStatusReadTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        )
      : purpose?.startsWith("seller_customer")
      ? reexecuteSellerCustomerReadTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        )
      : purpose?.startsWith("seller_payout")
      ? reexecuteSellerPayoutReadTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        )
      : purpose?.startsWith("seller_order")
      ? reexecuteSellerOrderReadTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        )
      : purpose === "order_tracking_result" || purpose === "order_tracking_reference_required" || purpose === "order_tracking_selection_required" || purpose === "order_tracking_access_denied"
      ? reexecuteBuyerOrderTrackingTurn(
          productionTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        )
      : purpose === "product_selected" || purpose === "selection_unavailable"
      ? reexecuteBuyerResultSelectionTurn(
          productionTurn,
          previousCandidateTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        )
      : purpose === "selection_required" || purpose === "product_context"
        ? reexecuteBuyerBoundedContextTurn(
            productionTurn,
            previousCandidateTurn,
            applicationRelease,
            candidatePlans?.outputs.get(productionTurn.decisionId),
            candidatePlans?.planner,
          )
        : purpose === "group_deal_result" || purpose === "group_deal_no_results"
          ? reexecutePublicGroupDealTurn(
              productionTurn,
              applicationRelease,
              candidatePlans?.outputs.get(productionTurn.decisionId),
              candidatePlans?.planner,
            )
      : reexecuteBuyerDiscoveryTurn(
          productionTurn,
          previousTurn,
          applicationRelease,
          candidatePlans?.outputs.get(productionTurn.decisionId),
          candidatePlans?.planner,
        );
    candidateTurns.push(result.turn);
    frozenToolFactsReused += result.frozenToolFactsReused;
  }

  const trace: ConversationReplayTrace = {
    schemaVersion: production.schemaVersion,
    chatSessionId: production.chatSessionId,
    turns: candidateTurns,
    ...(production.actionReceipts ? { actionReceipts: structuredClone(production.actionReceipts) } : {}),
  };
  return {
    trace,
    diff: diffConversationReplayTraces(production, trace),
    coverage: {
      adapterVersion: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      scope: "grounded_authorization_aware_replay",
      turnsReexecuted: candidateTurns.length,
      frozenToolFactsReused,
      providerCalls: 0,
      databaseReads: 0,
      databaseWrites: 0,
    },
  };
}

function reexecuteGroupDealParticipationTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  actionBindingVerificationKey?: string,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const plan = normalizeConversationPlan(proposedOutput);
  if (plan.action !== "none"
    || !plan.requiresConfirmation
    || !sameStrings(plan.requiredTools ?? [], ["join_group_deal"])
    || plan.semanticDelta?.goal.type !== "buyer_group_deal_participation") {
    throw new Error(`Candidate replay group-deal participation requires only the confirmed typed participation authority for decision ${production.decisionId}.`);
  }
  const steps = array(production.tools.compiledPlan).map((value) => record(value, "compiled group-deal participation step"));
  if (steps.length !== 1
    || steps[0]?.tool !== "join_group_deal"
    || steps[0]?.kind !== "action"
    || steps[0]?.authorization !== "pending_action"
    || steps[0]?.idempotency !== "pending_action") {
    throw new Error(`Candidate replay group-deal participation rejects a frozen tool contract without pending-action authorization and idempotency for decision ${production.decisionId}.`);
  }
  const execution = toolExecutions(production).find((result) => result.tool === "join_group_deal");
  if (execution?.status !== "executed") {
    throw new Error(`Candidate replay group-deal participation requires exact committed action evidence for decision ${production.decisionId}.`);
  }
  const fact = structuredClone(record(execution.result, "group-deal participation result")) as unknown as GroupDealParticipationToolFact;
  const authorization = record(fact.authorization, "group-deal participation authorization");
  if (authorization.kind !== "pending_action"
    || authorization.chatSessionId !== production.chatSessionId
    || !string(authorization.actorUserId)
    || authorization.actorUserId !== authorization.subjectBuyerId
    || !string(authorization.actionId)
    || !string(authorization.confirmationEventId)
    || fact.participant?.buyerId !== authorization.actorUserId) {
    throw new Error(`Candidate replay group-deal participation rejects unbound buyer or pending-action authority for decision ${production.decisionId}.`);
  }
  requireBuyerActionReplayBinding(production, authorization.actorUserId as string, actionBindingVerificationKey);
  if (!fact.deal?.dealId || !fact.deal?.productId || !fact.deal?.variantId || (fact.deal.status !== "active" && fact.deal.status !== "successful")) {
    throw new Error(`Candidate replay group-deal participation rejects incomplete deal evidence for decision ${production.decisionId}.`);
  }
  if (fact.conversion?.state === "order_committed") {
    if (!fact.conversion.orderId || !fact.conversion.orderNumber || !fact.conversion.orderStatus) {
      throw new Error(`Candidate replay group-deal participation rejects an order claim without committed order evidence for decision ${production.decisionId}.`);
    }
  } else if (fact.conversion?.state !== "threshold_not_met" || fact.conversion.orderId || fact.conversion.orderNumber) {
    throw new Error(`Candidate replay group-deal participation rejects unsupported or contradictory conversion evidence for decision ${production.decisionId}.`);
  }
  const composition = structuredClone(record(production.response.composition, "group-deal participation composition")) as GroundedBuyerDiscoveryResponse;
  const boundFact = array(composition.groundedFacts).some((value) => {
    const grounded = record(value, "group-deal participation grounded fact");
    return grounded.source === "tool"
      && grounded.sourceId === "join_group_deal"
      && JSON.stringify(grounded.value) === JSON.stringify(fact);
  });
  if (!boundFact || composition.surface !== "text") {
    throw new Error(`Candidate replay group-deal participation requires a text response bound to the exact frozen action fact for decision ${production.decisionId}.`);
  }
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: production.decision,
      tools: { compiledPlan: structuredClone(production.tools.compiledPlan), trace: structuredClone(production.tools.trace) },
      response: { state: production.response.state, composition, message: structuredClone(production.response.message) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: 1,
  };
}

function reexecuteBuyerCheckoutActionTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  actionBindingVerificationKey?: string,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.effectiveOutput,
    candidateOutput ? "candidate planner output" : "effective checkout action output",
  ));
  const plan = normalizeConversationPlan(proposedOutput);
  const executions = toolExecutions(production);
  const actionExecutions = executions.filter((execution) => execution.status === "executed" && ["update_buyer_cart", "accept_checkout_quote", "create_order", "initiate_payment"].includes(execution.tool));
  const actionTools = actionExecutions.map((execution) => execution.tool);
  const phase = sameStrings(actionTools, ["update_buyer_cart"])
    ? "cart"
    : sameStrings(actionTools, ["accept_checkout_quote"])
      ? "quote"
      : sameStrings(actionTools, ["create_order", "initiate_payment"])
        ? "confirm"
        : undefined;
  if (!phase) throw new Error(`Candidate replay checkout rejects unsupported action evidence for decision ${production.decisionId}.`);
  const expectedTools: ConversationToolName[] = phase === "cart" ? ["update_buyer_cart"] : phase === "quote" ? ["accept_checkout_quote"] : ["create_order", "initiate_payment"];
  const expectedGoal = phase === "cart" ? "buyer_cart_mutation" : phase === "quote" ? "buyer_checkout_staging" : "buyer_confirmed_checkout";
  const expectedIntent = phase === "cart" ? "modify_cart" : "start_checkout";
  if (plan.action !== "none"
    || plan.requiresConfirmation !== (phase === "confirm")
    || !sameStrings(plan.requiredTools ?? [], expectedTools)
    || plan.semanticDelta?.goal.type !== expectedGoal
    || !plan.intents?.some((intent) => intent.type === expectedIntent)) {
    throw new Error(`Candidate replay checkout requires the exact ${phase} semantic action contract for decision ${production.decisionId}.`);
  }
  const compiled = array(production.tools.compiledPlan).map((value) => record(value, "compiled checkout step"));
  for (const tool of expectedTools) {
    const step = compiled.find((candidate) => candidate.tool === tool);
    const definition = CONVERSATION_TOOL_REGISTRY[tool];
    if (!step || step.kind !== "action" || step.authorization !== definition.authorization || step.idempotency !== definition.idempotency) {
      throw new Error(`Candidate replay checkout rejects the frozen ${tool} contract for decision ${production.decisionId}.`);
    }
  }
  const facts = new Map(actionExecutions.map((execution) => [execution.tool, structuredClone(record(execution.result, `${execution.tool} result`))]));
  const actorIds = new Set<string>();
  for (const [tool, fact] of facts) {
    const authorization = record(fact.authorization, `${tool} authorization`);
    const actorUserId = string(authorization.actorUserId);
    if (!actorUserId
      || actorUserId !== authorization.subjectBuyerId
      || authorization.chatSessionId !== production.chatSessionId) {
      throw new Error(`Candidate replay checkout rejects unbound buyer authority for decision ${production.decisionId}.`);
    }
    actorIds.add(actorUserId);
    if ((tool === "update_buyer_cart" || tool === "accept_checkout_quote")
      && (authorization.kind !== "verified_buyer" || !string(authorization.idempotencyKey))) {
      throw new Error(`Candidate replay checkout rejects missing verified-buyer idempotency for decision ${production.decisionId}.`);
    }
    if ((tool === "create_order" || tool === "initiate_payment")
      && (authorization.kind !== "pending_action" || !string(authorization.actionId) || !string(authorization.confirmationEventId))) {
      throw new Error(`Candidate replay checkout rejects missing pending-action authority for decision ${production.decisionId}.`);
    }
  }
  if (actorIds.size !== 1) throw new Error(`Candidate replay checkout rejects buyer authority drift for decision ${production.decisionId}.`);
  requireBuyerActionReplayBinding(production, [...actorIds][0]!, actionBindingVerificationKey);
  if (phase === "cart") {
    const fact = facts.get("update_buyer_cart") as unknown as BuyerCartMutationToolFact;
    if (!fact.cartId || fact.cartVersion < 1 || fact.status !== "active" || fact.items.length < 1 || fact.itemCount < fact.productCount) {
      throw new Error(`Candidate replay checkout rejects incomplete cart mutation evidence for decision ${production.decisionId}.`);
    }
  } else if (phase === "quote") {
    const fact = facts.get("accept_checkout_quote") as unknown as BuyerCheckoutQuoteAcceptanceToolFact;
    if (!fact.actionId || !/^[0-9a-f]{64}$/i.test(fact.payloadDigest) || !fact.addressPresent || !fact.quote?.provider || !fact.readyForConfirmation) {
      throw new Error(`Candidate replay checkout rejects incomplete quote-acceptance evidence for decision ${production.decisionId}.`);
    }
  } else {
    const order = facts.get("create_order") as unknown as BuyerCheckoutOrderToolFact;
    const payment = facts.get("initiate_payment") as unknown as BuyerCheckoutPaymentToolFact;
    if (!order.orderId || !order.orderNumber || !order.addressId || order.itemCount < 1 || payment.orderId !== order.orderId || !payment.paymentId) {
      throw new Error(`Candidate replay checkout rejects incomplete order/payment evidence for decision ${production.decisionId}.`);
    }
    if (order.authorization.actionId !== payment.authorization.actionId
      || order.authorization.confirmationEventId !== payment.authorization.confirmationEventId) {
      throw new Error(`Candidate replay checkout rejects pending-action drift between order and payment evidence for decision ${production.decisionId}.`);
    }
  }
  const composition = structuredClone(record(production.response.composition, "checkout action composition")) as GroundedBuyerDiscoveryResponse;
  const groundedFacts = array(composition.groundedFacts).map((value) => record(value, "checkout grounded fact"));
  for (const [tool, fact] of facts) {
    const bound = groundedFacts.some((grounded) => grounded.source === "tool" && grounded.sourceId === tool && JSON.stringify(grounded.value) === JSON.stringify(fact));
    if (!bound) throw new Error(`Candidate replay checkout requires the response to bind exact frozen ${tool} evidence for decision ${production.decisionId}.`);
  }
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: production.decision,
      tools: { compiledPlan: structuredClone(production.tools.compiledPlan), trace: structuredClone(production.tools.trace) },
      response: { state: production.response.state, composition, message: structuredClone(production.response.message) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: facts.size,
  };
}

function reexecuteBuyerPostPurchaseActionTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  actionBindingVerificationKey?: string,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.effectiveOutput,
    candidateOutput ? "candidate planner output" : "effective post-purchase action output",
  ));
  const plan = normalizeConversationPlan(proposedOutput);
  const goal = plan.semanticDelta?.goal.type;
  const action = goal === "buyer_order_cancellation"
    ? "cancel_order"
    : goal === "buyer_refund_request"
      ? "request_refund"
      : goal === "buyer_order_review"
        ? "create_review"
        : undefined;
  if (!action) throw new Error(`Candidate replay post-purchase action requires an exact supported semantic goal for decision ${production.decisionId}.`);
  const requiresConfirmation = action !== "create_review";
  const expectedTools: ConversationToolName[] = ["get_order_status", action];
  if (plan.intent !== "order_tracking"
    || plan.action !== "none"
    || plan.requiresConfirmation !== requiresConfirmation
    || !sameStrings(plan.requiredTools ?? [], expectedTools)
    || !plan.intents?.some((intent) => intent.type === action)) {
    throw new Error(`Candidate replay post-purchase action requires the exact ${action} semantic contract for decision ${production.decisionId}.`);
  }
  const compiled = array(production.tools.compiledPlan).map((value) => record(value, "compiled post-purchase step"));
  for (const tool of expectedTools) {
    const step = compiled.find((candidate) => candidate.tool === tool);
    const definition = CONVERSATION_TOOL_REGISTRY[tool];
    if (!step || step.kind !== definition.kind || step.authorization !== definition.authorization || step.idempotency !== definition.idempotency) {
      throw new Error(`Candidate replay post-purchase action rejects the frozen ${tool} contract for decision ${production.decisionId}.`);
    }
  }
  const executions = toolExecutions(production).filter((execution) => expectedTools.includes(execution.tool));
  const executedFacts = new Map(executions
    .filter((execution) => execution.status === "executed" && execution.result)
    .map((execution) => [execution.tool, structuredClone(record(execution.result, `${execution.tool} result`))]));
  const status = executedFacts.get("get_order_status") as unknown as OrderStatusToolFact | undefined;
  if (status) {
    if (status.authorization.kind !== "verified_buyer"
      || !status.authorization.actorUserId
      || status.authorization.actorUserId !== status.authorization.subjectBuyerId
      || !status.orderId
      || !status.orderNumber) {
      throw new Error(`Candidate replay post-purchase action rejects unbound order-read authority for decision ${production.decisionId}.`);
    }
  }
  const actionFact = executedFacts.get(action);
  if (actionFact) {
    const authorization = record(actionFact.authorization, `${action} authorization`);
    const actorUserId = string(authorization.actorUserId);
    if (!actorUserId
      || actorUserId !== authorization.subjectBuyerId
      || authorization.chatSessionId !== production.chatSessionId
      || (status && actorUserId !== status.authorization.actorUserId)) {
      throw new Error(`Candidate replay post-purchase action rejects unbound buyer authority for decision ${production.decisionId}.`);
    }
    if (action === "create_review") {
      const fact = actionFact as unknown as BuyerOrderReviewActionToolFact;
      if (authorization.kind !== "verified_buyer"
        || authorization.idempotencyKey !== `order-review:${fact.orderId}`
        || !fact.reviewId
        || !fact.orderId
        || !fact.productId
        || !fact.merchantId
        || fact.rating < 1
        || fact.rating > 5
        || fact.status !== "published") {
        throw new Error(`Candidate replay post-purchase action rejects incomplete review evidence for decision ${production.decisionId}.`);
      }
    } else {
      const fact = actionFact as unknown as BuyerOrderRemedyActionToolFact;
      if (authorization.kind !== "pending_action"
        || !string(authorization.actionId)
        || !string(authorization.confirmationEventId)
        || fact.action !== action
        || !fact.orderId
        || !fact.orderNumber
        || (action === "cancel_order" && fact.orderStatus !== "cancelled")
        || (action === "request_refund" && (fact.orderStatus !== "refund_requested" || fact.providerRefund !== "not_initiated" || !fact.payment))) {
        throw new Error(`Candidate replay post-purchase action rejects incomplete ${action} evidence for decision ${production.decisionId}.`);
      }
    }
    requireBuyerActionReplayBinding(production, actorUserId, actionBindingVerificationKey);
  }
  const composition = structuredClone(record(production.response.composition, "post-purchase action composition")) as GroundedBuyerDiscoveryResponse;
  const purpose = string(composition.purpose);
  const allowedPurposes = new Set([
    "order_remedy_reference_required", "order_remedy_access_denied", "order_remedy_ineligible", "order_remedy_invalid",
    "order_cancellation_confirmation", "order_cancellation_result", "refund_request_confirmation", "refund_request_result",
    "order_review_result", "order_review_ineligible", "order_review_access_denied",
  ]);
  if (!purpose || !allowedPurposes.has(purpose)) {
    throw new Error(`Candidate replay post-purchase action rejects an unsupported response purpose for decision ${production.decisionId}.`);
  }
  const groundedFacts = array(composition.groundedFacts).map((value) => record(value, "post-purchase grounded fact"));
  for (const [tool, fact] of executedFacts) {
    const grounded = groundedFacts.filter((candidate) => candidate.source === "tool" && candidate.sourceId === tool);
    if (grounded.length > 0 && !grounded.some((candidate) => JSON.stringify(candidate.value) === JSON.stringify(fact))) {
      throw new Error(`Candidate replay post-purchase action rejects changed frozen ${tool} evidence for decision ${production.decisionId}.`);
    }
  }
  if (actionFact) {
    const bound = groundedFacts.some((candidate) => candidate.source === "tool" && candidate.sourceId === action && JSON.stringify(candidate.value) === JSON.stringify(actionFact));
    if (!bound) throw new Error(`Candidate replay post-purchase action requires exact frozen ${action} response evidence for decision ${production.decisionId}.`);
  } else if (groundedFacts.some((candidate) => candidate.source === "tool" && candidate.sourceId === action)) {
    throw new Error(`Candidate replay post-purchase action rejects unfounded ${action} execution evidence for decision ${production.decisionId}.`);
  }
  for (const pending of groundedFacts.filter((candidate) => candidate.kind === "pending_order_remedy")) {
    const value = record(pending.value, "pending order remedy fact");
    if (!string(value.actionId)
      || value.actionType !== action
      || !string(value.payloadDigest)
      || !string(value.subjectBuyerId)
      || (status && value.subjectBuyerId !== status.authorization.actorUserId)) {
      throw new Error(`Candidate replay post-purchase action rejects unbound pending authority for decision ${production.decisionId}.`);
    }
  }
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: production.decision,
      tools: { compiledPlan: structuredClone(production.tools.compiledPlan), trace: structuredClone(production.tools.trace) },
      response: { state: production.response.state, composition, message: structuredClone(production.response.message) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: executedFacts.size,
  };
}

function reexecuteHumanSupportEscalationTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  actionBindingVerificationKey?: string,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  if (production.context.message.messageType !== "text"
    || production.context.message.hasMedia
    || production.context.message.referredProduct
    || production.context.message.catalogueCart
    || production.context.message.flowType
    || (purpose !== "human_support_opened" && purpose !== "human_support_already_open")) {
    throw new Error(`Candidate replay human support requires a grounded text-only requester turn for decision ${production.decisionId}.`);
  }
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || recordedPlan.requiresConfirmation
    || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "request_human_support")) {
    throw new Error(`Candidate replay human support rejects assignment, resume, commerce, or other action authority beyond the frozen support request for decision ${production.decisionId}.`);
  }
  const plan = groundHumanSupportEscalationPlan(recordedPlan, purpose === "human_support_already_open");
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, production.context.message.body ?? "", production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: production.context.message.body ?? "",
    currentState: previousState,
    trace: decisionTrace,
    semanticDelta: plan.semanticDelta,
    action: plan.action,
  });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "human_support_escalation") {
    throw new Error(`Candidate replay human support requires an accepted semantic policy for decision ${production.decisionId}.`);
  }
  const steps = array(production.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || steps[0]?.tool !== "request_human_support" || steps[0]?.kind !== "action"
    || steps[0]?.authorization !== "verified_requester" || steps[0]?.idempotency !== "unique_session_requester") {
    throw new Error(`Candidate replay human support requires the frozen verified-requester action contract for decision ${production.decisionId}.`);
  }
  const productionToolTrace = record(production.tools.trace, "tool trace");
  const execution = array(productionToolTrace.results)
    .map((value) => record(value, "tool execution") as unknown as ConversationToolExecution)
    .find((result) => result.tool === "request_human_support");
  const fact = humanSupportActionResult(execution);
  if (!fact
    || fact.authorization.chatSessionId !== production.chatSessionId
    || fact.authorization.actorUserId !== fact.authorization.sessionUserId
    || fact.authorization.actorUserId !== fact.authorization.requesterUserId) {
    throw new Error(`Candidate replay found invalid or unbound support authorization evidence for decision ${production.decisionId}.`);
  }
  const actionBinding = production.tools.actionBinding;
  if (!actionBindingVerificationKey || !actionBinding
    || !verifyConversationActionReplayBinding(actionBinding, fact, actionBindingVerificationKey)
    || actionBinding.tool !== "request_human_support"
    || actionBinding.decisionId !== production.decisionId
    || actionBinding.messageEventId !== production.messageEventId
    || actionBinding.chatSessionId !== production.chatSessionId
    || actionBinding.sessionUserId !== fact.authorization.sessionUserId
    || actionBinding.actorUserId !== fact.authorization.actorUserId
    || actionBinding.subjectType !== "support_case"
    || actionBinding.subjectId !== fact.supportCaseId
    || actionBinding.idempotencyKey !== `support-request:${production.chatSessionId}:${fact.authorization.requesterUserId}`
    || actionBinding.resultIdentity !== fact.supportCaseId
    || actionBinding.resultStatus !== fact.status
    || actionBinding.resultReference !== fact.supportReference) {
    throw new Error(`Candidate replay human support requires an independently attested action binding for decision ${production.decisionId}.`);
  }
  if (!groundedActionResultMatches(production, "request_human_support", "authorized_human_support_case", fact)) {
    throw new Error(`Candidate replay human support requires response evidence bound to the exact frozen action result for decision ${production.decisionId}.`);
  }
  if ((purpose === "human_support_already_open") !== fact.duplicate) {
    throw new Error(`Candidate replay human support found stale or mismatched frozen case state for decision ${production.decisionId}.`);
  }
  const response = composeGroundedHumanSupportResponse({ fact });
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const compiledPlan = compileConversationToolPlan(["request_human_support"]);
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: production.decision.primaryIntent, confidence: 1, trace: decisionTrace, previousState, nextState, failures: production.decision.failures },
      tools: {
        compiledPlan,
        trace: { required: ["request_human_support"], executed: ["request_human_support"], missing: [], plan: compiledPlan, results: [structuredClone(execution)], recommendationCount: 0 },
        actionBinding: structuredClone(actionBinding),
      },
      response: { state: production.response.state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: 1,
  };
}

function humanSupportActionResult(execution: ConversationToolExecution | undefined): HumanSupportActionFact | undefined {
  if (execution?.status !== "executed" || execution.tool !== "request_human_support" || !execution.result || typeof execution.result !== "object") return undefined;
  const fact = execution.result as Partial<HumanSupportActionFact>;
  const authorization = fact.authorization;
  const transcript = fact.transcriptCheckpoint;
  const resume = fact.resumeState;
  if (!authorization || authorization.kind !== "verified_requester"
    || typeof authorization.chatSessionId !== "string"
    || typeof authorization.sessionUserId !== "string"
    || typeof authorization.actorUserId !== "string"
    || typeof authorization.requesterUserId !== "string"
    || typeof fact.supportCaseId !== "string"
    || typeof fact.supportReference !== "string"
    || (fact.status !== "open" && fact.status !== "assigned")
    || typeof fact.duplicate !== "boolean"
    || !["low", "normal", "high", "urgent"].includes(fact.severity ?? "")
    || typeof fact.slaDueAt !== "string"
    || (fact.slaStatus !== "within_sla" && fact.slaStatus !== "overdue")
    || !transcript || typeof transcript.messageCount !== "number" || typeof transcript.capturedAt !== "string"
    || !resume || typeof resume.roleContext !== "string" || typeof resume.state !== "string" || typeof resume.stateVersion !== "number"
    || !["none", "subject", "conversation"].includes(fact.automationScope ?? "")
    || !["active", "paused"].includes(fact.automationStatus ?? "")
    || !["support_review_in_parallel", "subject_review_required", "assigned_admin_resume_required"].includes(fact.expectedHandling ?? "")
    || (fact.automationScope === "conversation" && (fact.automationStatus !== "paused" || fact.expectedHandling !== "assigned_admin_resume_required"))
    || (fact.automationScope === "subject" && (fact.automationStatus !== "active" || fact.expectedHandling !== "subject_review_required"))
    || (fact.automationScope === "none" && (fact.automationStatus !== "active" || fact.expectedHandling !== "support_review_in_parallel"))) return undefined;
  return fact as HumanSupportActionFact;
}

function reexecutePrivacyDeletionIntakeTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  actionBindingVerificationKey?: string,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  const tapped = production.context.message.messageType === "interactive";
  if ((production.context.message.messageType !== "text" && !tapped)
    || production.context.message.hasMedia
    || production.context.message.referredProduct
    || production.context.message.catalogueCart
    || production.context.message.flowType
    || production.decision.primaryIntent !== "privacy_request"
    || (purpose !== "privacy_deletion_intake_recorded" && purpose !== "privacy_deletion_intake_duplicate")) {
    throw new Error(`Candidate replay privacy intake requires a typed or tapped deletion request for decision ${production.decisionId}.`);
  }
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || recordedPlan.requiresConfirmation
    || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "record_privacy_request")) {
    throw new Error(`Candidate replay privacy intake rejects action-bearing authority beyond the frozen intake result for decision ${production.decisionId}.`);
  }
  const plan = groundPrivacyDeletionIntakePlan(recordedPlan);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, production.context.message.body ?? "", production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: production.context.message.body ?? "",
    currentState: previousState,
    trace: decisionTrace,
    semanticDelta: plan.semanticDelta,
    action: plan.action,
  });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "privacy_deletion_intake") {
    throw new Error(`Candidate replay privacy intake requires an accepted semantic policy for decision ${production.decisionId}.`);
  }
  const steps = array(production.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || steps[0]?.tool !== "record_privacy_request" || steps[0]?.kind !== "action"
    || steps[0]?.authorization !== "verified_identity" || steps[0]?.idempotency !== "unique_subject") {
    throw new Error(`Candidate replay privacy intake requires the frozen verified-subject action contract for decision ${production.decisionId}.`);
  }
  const productionTrace = record(production.tools.trace, "tool trace");
  const execution = array(productionTrace.results)
    .map((value) => record(value, "tool execution") as unknown as ConversationToolExecution)
    .find((result) => result.tool === "record_privacy_request");
  const fact = privacyDeletionActionResult(execution);
  if (!fact
    || fact.authorization.chatSessionId !== production.chatSessionId
    || fact.authorization.actorUserId !== fact.authorization.sessionUserId
    || fact.authorization.actorUserId !== fact.authorization.subjectUserId) {
    throw new Error(`Candidate replay found invalid or unbound privacy authorization evidence for decision ${production.decisionId}.`);
  }
  const actionBinding = production.tools.actionBinding;
  if (!actionBindingVerificationKey || !actionBinding
    || !verifyConversationActionReplayBinding(actionBinding, fact, actionBindingVerificationKey)
    || actionBinding.tool !== "record_privacy_request"
    || actionBinding.decisionId !== production.decisionId
    || actionBinding.messageEventId !== production.messageEventId
    || actionBinding.chatSessionId !== production.chatSessionId
    || actionBinding.sessionUserId !== fact.authorization.sessionUserId
    || actionBinding.actorUserId !== fact.authorization.actorUserId
    || actionBinding.subjectType !== "user"
    || actionBinding.subjectId !== fact.authorization.subjectUserId
    || actionBinding.idempotencyKey !== `privacy-deletion:${fact.authorization.subjectUserId}`
    || actionBinding.resultIdentity !== fact.privacyRequestId
    || actionBinding.resultStatus !== fact.status
    || actionBinding.resultReference !== fact.confirmationReference) {
    throw new Error(`Candidate replay privacy intake requires an independently attested action binding for decision ${production.decisionId}.`);
  }
  // The signed binding names the button the live turn accepted from this person. The recorded message may have digits hidden.
  const ownButton = actionBinding.confirmationId && record(redactConversationReplayEvidence({ body: actionBinding.confirmationId }), "recorded confirmation").body;
  if (tapped && (!ownButton || production.context.message.body !== ownButton)) {
    throw new Error(`Candidate replay privacy intake requires the tapped button to be this person's own confirmation for decision ${production.decisionId}.`);
  }
  if (!groundedActionResultMatches(production, "record_privacy_request", "authorized_privacy_deletion_intake", fact)) {
    throw new Error(`Candidate replay privacy intake requires response evidence bound to the exact frozen action result for decision ${production.decisionId}.`);
  }
  if ((purpose === "privacy_deletion_intake_duplicate") !== fact.duplicate) {
    throw new Error(`Candidate replay privacy intake found stale or mismatched frozen request state for decision ${production.decisionId}.`);
  }
  const response = composeGroundedPrivacyDeletionResponse({ fact });
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "privacy_request", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures: production.decision.failures },
      tools: {
        compiledPlan: compileConversationToolPlan(["record_privacy_request"]),
        trace: { required: ["record_privacy_request"], executed: ["record_privacy_request"], missing: [], plan: compileConversationToolPlan(["record_privacy_request"]), results: [structuredClone(execution)], recommendationCount: 0 },
        actionBinding: structuredClone(actionBinding),
      },
      response: { state: "privacy_request_recorded", composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: 1,
  };
}

function privacyDeletionActionResult(execution: ConversationToolExecution | undefined): PrivacyDeletionActionFact | undefined {
  if (execution?.status !== "executed" || execution.tool !== "record_privacy_request" || !execution.result || typeof execution.result !== "object") return undefined;
  const fact = execution.result as Partial<PrivacyDeletionActionFact>;
  const authorization = fact.authorization;
  if (!authorization || authorization.kind !== "verified_identity"
    || typeof authorization.chatSessionId !== "string"
    || typeof authorization.sessionUserId !== "string"
    || typeof authorization.actorUserId !== "string"
    || typeof authorization.subjectUserId !== "string"
    || typeof fact.privacyRequestId !== "string"
    || typeof fact.confirmationReference !== "string"
    || (fact.status !== "pending" && fact.status !== "in_review")
    || typeof fact.duplicate !== "boolean"
    || fact.expectedHandling !== "admin_review_required"
    || typeof fact.retentionDisclosure !== "string") return undefined;
  return fact as PrivacyDeletionActionFact;
}

function groundedActionResultMatches(
  production: ConversationReplayEnvelope,
  sourceId: ConversationToolName,
  kind: string,
  result: ConversationToolResult,
): boolean {
  const composition = record(production.response.composition, "grounded action response composition");
  return array(composition.groundedFacts)
    .map((value) => record(value, "grounded action response fact"))
    .some((fact) => fact.source === "tool"
      && fact.sourceId === sourceId
      && fact.kind === kind
      && JSON.stringify(fact.value) === JSON.stringify(result));
}

function reexecuteSellerCustomerReadTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  assertSupportedSellerCustomerReadTurn(production, purpose);
  const listRead = purpose === "seller_customer_list" || purpose === "seller_customers_empty";
  const requiredTool = listRead ? "list_seller_customers" as const : "get_seller_customer" as const;
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || recordedPlan.requiresConfirmation
    || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "list_seller_customers" && tool !== "get_seller_customer")) {
    throw new Error(`Candidate replay seller customer reads reject action-bearing or non-customer candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerCustomerReadPlan(recordedPlan, {
    mode: listRead ? "list" : "detail",
    resume: recordedPlan.semanticDelta?.dialogueActs.includes("resume_goal"),
  });
  if (!sameStrings(plan.requiredTools ?? [], [requiredTool])) {
    throw new Error(`Candidate replay seller customer reads require only ${requiredTool} for decision ${production.decisionId}.`);
  }
  assertFrozenPlanIsVerifiedSellerCustomerRead(production, requiredTool);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({ enabled: true, message: body, currentState: previousState, trace: decisionTrace, semanticDelta: plan.semanticDelta, action: plan.action });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_customer_reads") {
    throw new Error(`Candidate replay seller customer reads require an accepted semantic policy for decision ${production.decisionId}.`);
  }
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const frozen = executeFrozenReadPlan(production, [requiredTool], undefined);
  const execution = frozen.results[0];
  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  if (listRead) {
    const fact = sellerCustomerListResult(execution);
    if (!fact) throw new Error(`Candidate replay seller customer list requires an exact frozen authorized fact for decision ${production.decisionId}.`);
    const empty = fact.customers.length === 0;
    if ((purpose === "seller_customers_empty") !== empty) throw new Error(`Candidate replay seller customer list outcome mismatch for decision ${production.decisionId}.`);
    response = composeGroundedSellerCustomerResponse({
      purpose: empty ? "seller_customers_empty" : "seller_customer_list",
      fact,
      body: empty ? "You have no customers yet. Customer reads will appear after buyers place orders." : "These customers are from your merchant-scoped order history. Choose one to review.",
    });
    state = empty ? "seller_customers_empty" : "seller_customers_list";
  } else {
    const fact = sellerCustomerDetailResult(execution);
    if (fact) {
      if (purpose !== "seller_customer_detail") throw new Error(`Candidate replay seller customer detail found mismatched frozen outcome for decision ${production.decisionId}.`);
      response = composeGroundedSellerCustomerResponse({ purpose, fact, body: sellerCustomerReplayDetailBody(fact) });
      state = "seller_customers_selected";
    } else {
      const blocker = execution?.blocker ?? "frozen_tool_fact_unavailable";
      const recoveryPurpose = purpose === "seller_customer_stale"
        ? "seller_customer_stale"
        : purpose === "seller_customer_selection_required"
          ? "seller_customer_selection_required"
          : "seller_customer_access_denied";
      response = composeGroundedSellerCustomerResponse({
        purpose: recoveryPurpose,
        blocker,
        body: recoveryPurpose === "seller_customer_selection_required"
          ? "Choose a customer from the current merchant-scoped list, or send “customers” to refresh it."
          : recoveryPurpose === "seller_customer_stale"
            ? "That seller customer checkpoint is stale. Send “customers” to refresh your merchant-scoped list."
            : "I could not open that customer. Start again with “customers” from the verified shop-owner WhatsApp number.",
      });
      state = recoveryPurpose === "seller_customer_stale" ? "seller_customers_reference_expired" : recoveryPurpose === "seller_customer_selection_required" ? "seller_customers_selection_required" : "seller_customers_access_denied";
    }
  }
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const validation = validateRequiredTools([requiredTool], frozen.executed);
  const failures = detectConversationFailures({ body, confidence: plan.confidence, previousState, nextState, requiresConfirmation: false, confirmationProvided: false, missingTools: validation.missing });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "seller_customers", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan: frozen.plan, trace: { ...validation, plan: frozen.plan, results: frozen.results, recommendationCount: 0 } },
      response: { state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

function reexecuteSellerProtectedHandoffActionTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  trustedReceipt?: ConversationReplayActionReceiptEvidence,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const tool = "open_seller_protected_handoff" as const;
  if (production.context.message.messageType !== "text" || production.context.message.hasMedia || replayPurpose(production) !== "seller_protected_handoff_ready" || production.decision.primaryIntent !== "seller_registration") {
    throw new Error(`Candidate replay does not support protected handoff decision ${production.decisionId}.`);
  }
  const steps = array(production.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== tool || steps[0]?.kind !== "action" || steps[0]?.authorization !== "verified_seller" || steps[0]?.idempotency !== "unique_subject") {
    throw new Error(`Candidate replay protected handoff requires one owner-bound action for decision ${production.decisionId}.`);
  }
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const recordedPlan = candidateOutput ? normalizeConversationPlan(proposedOutput) : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || (recordedPlan.requiredTools ?? []).some((candidateTool) => candidateTool !== tool)) throw new Error(`Candidate replay protected handoff rejects unrelated authority for decision ${production.decisionId}.`);
  let plan = groundSellerProtectedHandoffActionPlan(recordedPlan);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({ enabled: true, message: body, currentState: previousState, trace: decisionTrace, semanticDelta: plan.semanticDelta, action: plan.action });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_protected_handoff_action") throw new Error(`Candidate replay protected handoff requires accepted explicit authority for decision ${production.decisionId}.`);
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const productionResult = array(record(production.tools.trace, "tool trace").results).map((value) => record(value, "tool execution") as unknown as ConversationToolExecution).find((execution) => execution.tool === tool && execution.status === "executed");
  if (!productionResult?.result) throw new Error(`Candidate replay protected handoff requires a frozen action result for decision ${production.decisionId}.`);
  const fact = structuredClone(productionResult.result) as SellerProtectedHandoffActionFact;
  const authorization = fact.authorization;
  const idempotencyKey = fact.actionKey;
  const authorityBinding = sellerReplayAuthorityForTurn(production, authorization, "merchant", authorization.merchantId);
  const groundedResult = groundedSellerActionResult(production, tool);
  if (!trustedReceipt) throw new Error(`Candidate replay requires trusted persisted receipt evidence for decision ${production.decisionId}.`);
  const replayed = replayFrozenSellerAction({ production: { version: SELLER_ACTION_REPLAY_VERSION, tool, idempotencyKey, authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult, groundedResultDigest: sellerActionResultDigest(groundedResult), trustedReceipt }, candidate: { tool, idempotencyKey, authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding) } });
  const response = composeGroundedSellerActionResponse({ purpose: "seller_protected_handoff_ready", tool, fact: replayed.result as SellerProtectedHandoffActionFact, body: string(record(production.response.composition, "grounded response composition").body) ?? "Continue in the protected flow." });
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), { activeGoals: commerceState(production.decision.nextState, "next state").activeGoals, now: production.createdAt });
  const compiledPlan = compileConversationToolPlan([tool]);
  const results: ConversationToolExecution[] = [{ tool, status: "executed", result: replayed.result, evidence: { receiptId: trustedReceipt.receiptId } }];
  const validation = validateRequiredTools([tool], [tool]);
  const failures = detectConversationFailures({ body, confidence: plan.confidence, previousState, nextState, requiresConfirmation: false, confirmationProvided: true, missingTools: [] });
  return { turn: createConversationReplayEnvelope({ decisionId: production.decisionId, chatSessionId: production.chatSessionId, messageEventId: production.messageEventId, createdAt: production.createdAt, versions: { ...production.versions, applicationRelease, runtime: CONVERSATION_RUNTIME_VERSION, plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider, plannerModel: candidatePlanner?.model ?? production.versions.plannerModel, plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt, plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema, semanticSchema: decisionTrace.semanticDelta?.schemaVersion, dialoguePolicy: decisionTrace.dialoguePolicyVersion, toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION, responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION, candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION }, context: production.context, planner: { proposedOutput, effectiveOutput: plan }, decision: { primaryIntent: "seller_registration", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures }, tools: { compiledPlan, trace: { ...validation, plan: compiledPlan, results, recommendationCount: 0 } }, response: { state: production.response.state, composition: response, message: deliveryMessage(response) }, metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) } }), frozenToolFactsReused: 1 };
}

function reexecuteSellerCustomerFollowUpActionTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  trustedReceipt?: ConversationReplayActionReceiptEvidence,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const tool = "queue_seller_customer_follow_up" as const;
  if (!["text", "interactive"].includes(production.context.message.messageType) || production.context.message.hasMedia
    || !replayPurpose(production)?.startsWith("seller_customer_follow_up_") || production.decision.primaryIntent !== "seller_customers") {
    throw new Error(`Candidate replay does not support seller follow-up decision ${production.decisionId}.`);
  }
  const steps = array(production.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== tool || steps[0]?.kind !== "action"
    || steps[0]?.authorization !== "verified_seller" || steps[0]?.idempotency !== "unique_subject") {
    throw new Error(`Candidate replay seller follow-up requires one owner-bound queued action for decision ${production.decisionId}.`);
  }
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const normalized = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalized : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || (recordedPlan.requiredTools ?? []).some((candidateTool) => candidateTool !== tool)) {
    throw new Error(`Candidate replay seller follow-up rejects unrelated candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerCustomerFollowUpActionPlan(recordedPlan);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({ enabled: true, message: body, currentState: previousState, trace: decisionTrace, semanticDelta: plan.semanticDelta, action: plan.action });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_customer_follow_up_action") {
    throw new Error(`Candidate replay seller follow-up requires an accepted semantic action policy for decision ${production.decisionId}.`);
  }
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const productionResult = array(record(production.tools.trace, "tool trace").results)
    .map((value) => record(value, "tool execution") as unknown as ConversationToolExecution)
    .find((execution) => execution.tool === tool && execution.status === "executed");
  if (!productionResult?.result) throw new Error(`Candidate replay seller follow-up requires a completed frozen action result for decision ${production.decisionId}.`);
  const fact = structuredClone(productionResult.result) as SellerCustomerFollowUpActionFact;
  const authorization = fact.authorization;
  const idempotencyKey = fact.actionKey;
  const authorityBinding = sellerReplayAuthorityForTurn(production, authorization, "buyer", fact.buyerId);
  const groundedResult = groundedSellerActionResult(production, tool);
  if (!trustedReceipt) throw new Error(`Candidate replay requires trusted persisted receipt evidence for decision ${production.decisionId}.`);
  const replayed = replayFrozenSellerAction({
    production: { version: SELLER_ACTION_REPLAY_VERSION, tool, idempotencyKey, authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult, groundedResultDigest: sellerActionResultDigest(groundedResult), trustedReceipt },
    candidate: { tool, idempotencyKey, authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding) },
  });
  const response = composeGroundedSellerActionResponse({
    purpose: replayPurpose(production) as "seller_customer_follow_up_queued" | "seller_customer_follow_up_reconciling" | "seller_customer_follow_up_failed" | "seller_customer_follow_up_delivered", tool, fact: replayed.result as SellerCustomerFollowUpActionFact,
    body: string(record(production.response.composition, "grounded response composition").body) ?? "Customer follow-up queued. Delivery is not confirmed yet.",
  });
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), { activeGoals: commerceState(production.decision.nextState, "next state").activeGoals, now: production.createdAt });
  const compiledPlan = compileConversationToolPlan([tool]);
  const results: ConversationToolExecution[] = [{ tool, status: "executed", result: replayed.result, evidence: { receiptId: trustedReceipt.receiptId } }];
  const validation = validateRequiredTools([tool], [tool]);
  const failures = detectConversationFailures({ body, confidence: plan.confidence, previousState, nextState, requiresConfirmation: false, confirmationProvided: true, missingTools: [] });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId, chatSessionId: production.chatSessionId, messageEventId: production.messageEventId, createdAt: production.createdAt,
      versions: { ...production.versions, applicationRelease, runtime: CONVERSATION_RUNTIME_VERSION, plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider, plannerModel: candidatePlanner?.model ?? production.versions.plannerModel, plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt, plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema, semanticSchema: decisionTrace.semanticDelta?.schemaVersion, dialoguePolicy: decisionTrace.dialoguePolicyVersion, toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION, responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION, candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION },
      context: production.context, planner: { proposedOutput, effectiveOutput: plan }, decision: { primaryIntent: "seller_customers", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan, trace: { ...validation, plan: compiledPlan, results, recommendationCount: 0 } },
      response: { state: production.response.state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: 1,
  };
}

function reexecuteSellerOrderFulfilmentActionTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  trustedReceipt?: ConversationReplayActionReceiptEvidence,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  if (!["text", "interactive"].includes(production.context.message.messageType) || production.context.message.hasMedia
    || replayPurpose(production) !== "seller_order_action_completed" || production.decision.primaryIntent !== "seller_orders") {
    throw new Error(`Candidate replay does not support seller fulfilment decision ${production.decisionId}.`);
  }
  const steps = array(production.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  const tool = string(steps[0]?.tool);
  if (steps.length !== 1 || !tool?.startsWith("seller_order_") || steps[0]?.kind !== "action"
    || steps[0]?.authorization !== "verified_seller" || steps[0]?.idempotency !== "unique_subject") {
    throw new Error(`Candidate replay seller fulfilment requires one owner-bound order action for decision ${production.decisionId}.`);
  }
  const action = tool.slice("seller_order_".length) as SellerOrderActionIntent;
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const normalized = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalized : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || (recordedPlan.requiredTools ?? []).some((candidateTool) => candidateTool !== tool)) {
    throw new Error(`Candidate replay seller fulfilment rejects unrelated candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerOrderFulfilmentActionPlan(recordedPlan, action);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({ enabled: true, message: body, currentState: previousState, trace: decisionTrace, semanticDelta: plan.semanticDelta, action: plan.action });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_order_fulfilment_action") throw new Error(`Candidate replay seller fulfilment requires an accepted semantic action policy for decision ${production.decisionId}.`);
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const productionResult = array(record(production.tools.trace, "tool trace").results).map((value) => record(value, "tool execution") as unknown as ConversationToolExecution).find((execution) => execution.tool === tool && execution.status === "executed");
  if (!productionResult?.result) throw new Error(`Candidate replay seller fulfilment requires a completed frozen action result for decision ${production.decisionId}.`);
  const fact = structuredClone(productionResult.result) as SellerOrderFulfilmentActionFact;
  const authorization = fact.authorization;
  const idempotencyKey = trustedReceipt?.idempotencyKey ?? `${fact.orderId}:${fact.action}:${fact.beforeStatus}:${fact.quoteId ?? "none"}`;
  const authorityBinding = sellerReplayAuthorityForTurn(production, authorization, "order", fact.orderId);
  const fulfilmentBinding: SellerFulfilmentReplayBinding = { orderId: fact.orderId, action: fact.action, ...(fact.quoteId ? { quoteId: fact.quoteId } : {}), ...(fact.shipmentId ? { shipmentId: fact.shipmentId } : {}), providerOutcome: fact.providerOutcome, ...(fact.providerCommandId ? { providerCommandId: fact.providerCommandId } : {}) };
  const groundedResult = groundedSellerActionResult(production, tool);
  if (!trustedReceipt) throw new Error(`Candidate replay requires trusted persisted receipt evidence for decision ${production.decisionId}.`);
  const replayed = replayFrozenSellerAction({ production: { version: SELLER_ACTION_REPLAY_VERSION, tool, idempotencyKey, authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), fulfilmentBinding, fulfilmentDigest: sellerFulfilmentReplayDigest(fulfilmentBinding), result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult, groundedResultDigest: sellerActionResultDigest(groundedResult), trustedReceipt }, candidate: { tool, idempotencyKey, authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding), fulfilmentBinding: structuredClone(fulfilmentBinding), fulfilmentDigest: sellerFulfilmentReplayDigest(fulfilmentBinding) } });
  const response = composeGroundedSellerActionResponse({ purpose: "seller_order_action_completed", tool: tool as `seller_order_${SellerOrderActionIntent}`, fact: replayed.result as SellerOrderFulfilmentActionFact, body: string(record(production.response.composition, "grounded response composition").body) ?? "Seller order action completed." });
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), { activeGoals: commerceState(production.decision.nextState, "next state").activeGoals, now: production.createdAt });
  const compiledPlan = compileConversationToolPlan([tool as NonNullable<ConversationPlan["requiredTools"]>[number]]);
  const results: ConversationToolExecution[] = [{ tool: tool as NonNullable<ConversationPlan["requiredTools"]>[number], status: "executed", result: replayed.result, evidence: { receiptId: trustedReceipt.receiptId } }];
  const validation = validateRequiredTools([tool as NonNullable<ConversationPlan["requiredTools"]>[number]], [tool as NonNullable<ConversationPlan["requiredTools"]>[number]]);
  const failures = detectConversationFailures({ body, confidence: plan.confidence, previousState, nextState, requiresConfirmation: false, confirmationProvided: true, missingTools: [] });
  return { turn: createConversationReplayEnvelope({ decisionId: production.decisionId, chatSessionId: production.chatSessionId, messageEventId: production.messageEventId, createdAt: production.createdAt, versions: { ...production.versions, applicationRelease, runtime: CONVERSATION_RUNTIME_VERSION, plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider, plannerModel: candidatePlanner?.model ?? production.versions.plannerModel, plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt, plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema, semanticSchema: decisionTrace.semanticDelta?.schemaVersion, dialoguePolicy: decisionTrace.dialoguePolicyVersion, toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION, responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION, candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION }, context: production.context, planner: { proposedOutput, effectiveOutput: plan }, decision: { primaryIntent: "seller_orders", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures }, tools: { compiledPlan, trace: { ...validation, plan: compiledPlan, results, recommendationCount: 0 } }, response: { state: production.response.state, composition: response, message: deliveryMessage(response) }, metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) } }), frozenToolFactsReused: 1 };
}

function reexecuteSellerProductPublicationActionTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  trustedReceipt?: ConversationReplayActionReceiptEvidence,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  if (!["text", "interactive"].includes(production.context.message.messageType) || production.context.message.hasMedia
    || replayPurpose(production) !== "seller_product_published" || production.decision.primaryIntent !== "product_creation") {
    throw new Error(`Candidate replay does not support seller product publication decision ${production.decisionId}.`);
  }
  const steps = array(production.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== "publish_seller_product" || steps[0]?.kind !== "action"
    || steps[0]?.authorization !== "verified_seller" || steps[0]?.idempotency !== "unique_subject") {
    throw new Error(`Candidate replay seller product publication requires one owner-bound action for decision ${production.decisionId}.`);
  }
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const normalized = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalized : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "publish_seller_product")) {
    throw new Error(`Candidate replay seller product publication rejects unrelated candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerProductPublicationActionPlan(recordedPlan);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({ enabled: true, message: body, currentState: previousState, trace: decisionTrace, semanticDelta: plan.semanticDelta, action: plan.action });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_product_publication_action") {
    throw new Error(`Candidate replay seller product publication requires an accepted semantic action policy for decision ${production.decisionId}.`);
  }
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const productionResult = array(record(production.tools.trace, "tool trace").results)
    .map((value) => record(value, "tool execution") as unknown as ConversationToolExecution)
    .find((execution) => execution.tool === "publish_seller_product" && execution.status === "executed");
  if (!productionResult?.result) throw new Error(`Candidate replay seller product publication requires a completed frozen action result for decision ${production.decisionId}.`);
  const fact = structuredClone(productionResult.result) as SellerProductPublicationActionFact;
  const authorization = fact.authorization;
  const authorityBinding = sellerReplayAuthorityForTurn(production, authorization, "merchant", authorization?.merchantId ?? "");
  const checkpointBinding = { id: fact.draftCheckpointId, version: fact.draftCheckpointVersion, digest: fact.draftCheckpointDigest };
  const groundedResult = groundedSellerActionResult(production, "publish_seller_product");
  if (!trustedReceipt) throw new Error(`Candidate replay requires trusted persisted receipt evidence for decision ${production.decisionId}.`);
  const replayed = replayFrozenSellerAction({
    production: { version: SELLER_ACTION_REPLAY_VERSION, tool: "publish_seller_product", idempotencyKey: `seller-product:${fact.draftCheckpointId}`, authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), checkpointBinding, result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult, groundedResultDigest: sellerActionResultDigest(groundedResult), trustedReceipt },
    candidate: { tool: "publish_seller_product", idempotencyKey: `seller-product:${fact.draftCheckpointId}`, authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding), checkpointBinding: structuredClone(checkpointBinding) },
  });
  const response = composeGroundedSellerActionResponse({
    purpose: "seller_product_published", tool: "publish_seller_product", fact: replayed.result as SellerProductPublicationActionFact,
    body: string(record(production.response.composition, "grounded response composition").body) ?? "Product published.",
  });
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), { activeGoals: commerceState(production.decision.nextState, "next state").activeGoals, now: production.createdAt });
  const compiledPlan = compileConversationToolPlan(["publish_seller_product"]);
  const results: ConversationToolExecution[] = [{ tool: "publish_seller_product", status: "executed", result: replayed.result, evidence: { receiptId: trustedReceipt.receiptId } }];
  const validation = validateRequiredTools(["publish_seller_product"], ["publish_seller_product"]);
  const failures = detectConversationFailures({ body, confidence: plan.confidence, previousState, nextState, requiresConfirmation: false, confirmationProvided: true, missingTools: [] });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId, chatSessionId: production.chatSessionId, messageEventId: production.messageEventId, createdAt: production.createdAt,
      versions: { ...production.versions, applicationRelease, runtime: CONVERSATION_RUNTIME_VERSION, plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider, plannerModel: candidatePlanner?.model ?? production.versions.plannerModel, plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt, plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema, semanticSchema: decisionTrace.semanticDelta?.schemaVersion, dialoguePolicy: decisionTrace.dialoguePolicyVersion, toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION, responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION, candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION },
      context: production.context, planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "product_creation", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan, trace: { ...validation, plan: compiledPlan, results, recommendationCount: 0 } },
      response: { state: "product_creation_published", composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }), frozenToolFactsReused: 1,
  };
}

function reexecuteSellerRegistrationActionTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
  trustedReceipt?: ConversationReplayActionReceiptEvidence,
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  if (production.context.message.messageType !== "text"
    || production.context.message.hasMedia
    || replayPurpose(production) !== "seller_registration_completed"
    || production.decision.primaryIntent !== "seller_registration") {
    throw new Error(`Candidate replay does not support seller registration decision ${production.decisionId}.`);
  }
  const steps = array(production.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== "create_seller_workspace"
    || steps[0]?.kind !== "action" || steps[0]?.authorization !== "verified_identity" || steps[0]?.idempotency !== "unique_subject") {
    throw new Error(`Candidate replay seller registration requires one identity-bound unique-subject action for decision ${production.decisionId}.`);
  }
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const normalized = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalized : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "create_seller_workspace")) {
    throw new Error(`Candidate replay seller registration rejects unrelated candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerRegistrationActionPlan(recordedPlan);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({ enabled: true, message: body, currentState: previousState, trace: decisionTrace, semanticDelta: plan.semanticDelta, action: plan.action });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_registration_action") {
    throw new Error(`Candidate replay seller registration requires an accepted semantic action policy for decision ${production.decisionId}.`);
  }
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const productionResult = array(record(production.tools.trace, "tool trace").results)
    .map((value) => record(value, "tool execution") as unknown as ConversationToolExecution)
    .find((execution) => execution.tool === "create_seller_workspace" && execution.status === "executed");
  if (!productionResult?.result) throw new Error(`Candidate replay seller registration requires one completed frozen action result for decision ${production.decisionId}.`);
  const fact = structuredClone(productionResult.result) as SellerRegistrationActionFact;
  const authorization = fact.authorization;
  const authorityBinding = sellerReplayAuthorityForTurn(production, authorization, "user", authorization?.subjectUserId ?? "");
  const groundedResult = groundedSellerActionResult(production, "create_seller_workspace");
  if (!trustedReceipt) throw new Error(`Candidate replay requires trusted persisted receipt evidence for decision ${production.decisionId}.`);
  const replayed = replayFrozenSellerAction({
    production: {
      version: SELLER_ACTION_REPLAY_VERSION,
      tool: "create_seller_workspace",
      idempotencyKey: `seller-workspace:${authorization?.actorUserId ?? ""}`,
      authorization,
      authorityBinding,
      authorityDigest: sellerReplayAuthorityDigest(authorityBinding),
      result: fact,
      resultDigest: sellerActionResultDigest(fact),
      groundedResult,
      groundedResultDigest: sellerActionResultDigest(groundedResult),
      trustedReceipt,
    },
    candidate: {
      tool: "create_seller_workspace",
      idempotencyKey: `seller-workspace:${authorization?.actorUserId ?? ""}`,
      authorityBinding: structuredClone(authorityBinding),
      authorityDigest: sellerReplayAuthorityDigest(authorityBinding),
    },
  });
  const composition = record(production.response.composition, "grounded response composition");
  const response = composeGroundedSellerActionResponse({
    purpose: "seller_registration_completed",
    tool: "create_seller_workspace",
    fact: replayed.result as SellerRegistrationActionFact,
    body: string(composition.body) ?? "Your shop workspace is ready.",
  });
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const results: ConversationToolExecution[] = [{ tool: "create_seller_workspace", status: "executed", result: replayed.result, evidence: { receiptId: trustedReceipt.receiptId } }];
  const compiledPlan = compileConversationToolPlan(["create_seller_workspace"]);
  const validation = validateRequiredTools(["create_seller_workspace"], ["create_seller_workspace"]);
  const failures = detectConversationFailures({ body, confidence: plan.confidence, previousState, nextState, requiresConfirmation: false, confirmationProvided: true, missingTools: [] });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "seller_registration", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan, trace: { ...validation, plan: compiledPlan, results, recommendationCount: 0 } },
      response: { state: "seller_workspace_ready", composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: 1,
  };
}

function reexecuteSellerWorkspaceStatusReadTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  assertSupportedSellerWorkspaceStatusReadTurn(production, purpose);
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || recordedPlan.requiresConfirmation
    || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "get_seller_workspace_status")) {
    throw new Error(`Candidate replay seller workspace status rejects action-bearing or non-status candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerWorkspaceStatusReadPlan(recordedPlan, { resume: recordedPlan.semanticDelta?.dialogueActs.includes("resume_goal") });
  assertFrozenPlanIsVerifiedSellerWorkspaceStatusRead(production);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({ enabled: true, message: body, currentState: previousState, trace: decisionTrace, semanticDelta: plan.semanticDelta, action: plan.action });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_workspace_status_reads") {
    throw new Error(`Candidate replay seller workspace status requires an accepted semantic policy for decision ${production.decisionId}.`);
  }
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const frozen = executeFrozenReadPlan(production, ["get_seller_workspace_status"], undefined);
  const execution = frozen.results[0];
  const fact = sellerWorkspaceStatusResult(execution);
  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  if (fact) {
    if (purpose !== "seller_workspace_status") throw new Error(`Candidate replay seller workspace status outcome mismatch for decision ${production.decisionId}.`);
    response = composeGroundedSellerWorkspaceStatusResponse({
      purpose: "seller_workspace_status",
      fact,
      body: string(record(production.response.composition, "grounded response composition").body) ?? "Seller workspace status.",
    });
    state = `seller_workspace_status_${fact.verificationStatus}`;
  } else {
    const blocker = execution?.blocker ?? "frozen_tool_fact_unavailable";
    const recoveryPurpose = purpose === "seller_workspace_stale" ? "seller_workspace_stale" : "seller_workspace_access_denied";
    response = composeGroundedSellerWorkspaceStatusResponse({
      purpose: recoveryPurpose,
      blocker,
      body: string(record(production.response.composition, "grounded response composition").body) ?? "I could not disclose a seller workspace status from this verified merchant context.",
    });
    state = recoveryPurpose === "seller_workspace_stale" ? "seller_registration_reference_expired" : "seller_workspace_access_denied";
  }
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const validation = validateRequiredTools(["get_seller_workspace_status"], frozen.executed);
  const failures = detectConversationFailures({ body, confidence: plan.confidence, previousState, nextState, requiresConfirmation: false, confirmationProvided: false, missingTools: validation.missing });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "seller_registration", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan: frozen.plan, trace: { ...validation, plan: frozen.plan, results: frozen.results, recommendationCount: 0 } },
      response: { state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

function reexecuteSellerProductReadTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  assertSupportedSellerProductReadTurn(production, purpose);
  const frozenSteps = array(production.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  const frozenTool = string(frozenSteps[0]?.tool);
  if (frozenTool !== "list_seller_catalogue" && frozenTool !== "get_seller_product_draft") {
    throw new Error(`Candidate replay seller product reads found an unsupported frozen tool for decision ${production.decisionId}.`);
  }
  const mode = frozenTool === "list_seller_catalogue" ? "catalogue" as const : "draft" as const;
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(candidateOutput?.plan ?? production.planner.proposedOutput, candidateOutput ? "candidate planner output" : "planner proposed output"));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || recordedPlan.requiresConfirmation
    || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "list_seller_catalogue" && tool !== "get_seller_product_draft")) {
    throw new Error(`Candidate replay seller product reads reject action-bearing or non-product candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerProductReadPlan(recordedPlan, { mode, resume: mode === "draft" });
  assertFrozenPlanIsVerifiedSellerProductRead(production, frozenTool);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({ enabled: true, message: body, currentState: previousState, trace: decisionTrace, semanticDelta: plan.semanticDelta, action: plan.action });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_product_reads") {
    throw new Error(`Candidate replay seller product reads require an accepted semantic policy for decision ${production.decisionId}.`);
  }
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const frozen = executeFrozenReadPlan(production, [frozenTool], undefined);
  const execution = frozen.results[0];
  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  if (mode === "catalogue") {
    const fact = sellerCatalogueResult(execution);
    if (fact) {
      const empty = fact.items.length === 0;
      if ((purpose === "seller_catalogue_empty") !== empty || (purpose !== "seller_catalogue_empty" && purpose !== "seller_catalogue_list")) {
        throw new Error(`Candidate replay seller catalogue outcome mismatch for decision ${production.decisionId}.`);
      }
      response = composeGroundedSellerProductResponse({
        purpose: empty ? "seller_catalogue_empty" : "seller_catalogue_list",
        fact,
        body: string(record(production.response.composition, "grounded response composition").body) ?? "Seller catalogue.",
      });
      state = empty ? "seller_catalogue_empty" : "seller_catalogue_list";
    } else {
      const blocker = execution?.blocker ?? "frozen_tool_fact_unavailable";
      response = composeGroundedSellerProductResponse({ purpose: "seller_product_access_denied", tool: frozenTool, blocker, body: string(record(production.response.composition, "grounded response composition").body) ?? "I could not disclose this seller catalogue." });
      state = "seller_product_access_denied";
    }
  } else {
    const fact = sellerProductDraftResult(execution);
    if (fact) {
      if (purpose !== "seller_product_draft") throw new Error(`Candidate replay seller product draft outcome mismatch for decision ${production.decisionId}.`);
      response = composeGroundedSellerProductResponse({ purpose: "seller_product_draft", fact, body: string(record(production.response.composition, "grounded response composition").body) ?? "Seller product draft." });
      state = fact.listingState === "ready_for_confirmation" ? "product_creation_confirm" : "product_creation_collect_details";
    } else {
      const blocker = execution?.blocker ?? "frozen_tool_fact_unavailable";
      const recoveryPurpose = purpose === "seller_product_stale" ? "seller_product_stale" : "seller_product_access_denied";
      response = composeGroundedSellerProductResponse({ purpose: recoveryPurpose, tool: frozenTool, blocker, body: string(record(production.response.composition, "grounded response composition").body) ?? "I could not disclose this seller product draft." });
      state = recoveryPurpose === "seller_product_stale" ? "product_creation_reference_expired" : "seller_product_access_denied";
    }
  }
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const validation = validateRequiredTools([frozenTool], frozen.executed);
  const failures = detectConversationFailures({ body, confidence: plan.confidence, previousState, nextState, requiresConfirmation: false, confirmationProvided: false, missingTools: validation.missing });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: { ...production.versions, applicationRelease, runtime: CONVERSATION_RUNTIME_VERSION, plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider, plannerModel: candidatePlanner?.model ?? production.versions.plannerModel, plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt, plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema, semanticSchema: decisionTrace.semanticDelta?.schemaVersion, dialoguePolicy: decisionTrace.dialoguePolicyVersion, toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION, responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION, candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "product_creation", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan: frozen.plan, trace: { ...validation, plan: frozen.plan, results: frozen.results, recommendationCount: 0 } },
      response: { state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

function reexecuteSellerPayoutReadTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  assertSupportedSellerPayoutReadTurn(production, purpose);
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || recordedPlan.requiresConfirmation
    || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "get_seller_payout_summary")) {
    throw new Error(`Candidate replay seller payout reads reject action-bearing or non-payout candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerPayoutReadPlan(recordedPlan, {
    resume: recordedPlan.semanticDelta?.dialogueActs.includes("resume_goal"),
  });
  assertFrozenPlanIsVerifiedSellerPayoutRead(production);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: body,
    currentState: previousState,
    trace: decisionTrace,
    semanticDelta: plan.semanticDelta,
    action: plan.action,
  });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_payout_reads") {
    throw new Error(`Candidate replay seller payout reads require an accepted semantic policy for decision ${production.decisionId}.`);
  }
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const frozen = executeFrozenReadPlan(production, ["get_seller_payout_summary"], undefined);
  const execution = frozen.results[0];
  const fact = sellerPayoutSummaryResult(execution);
  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  if (fact) {
    const empty = fact.itemCount === 0 && fact.heldBalance === 0 && fact.availableBalance === 0;
    if ((purpose === "seller_payouts_empty") !== empty || (purpose !== "seller_payouts_empty" && purpose !== "seller_payout_summary")) {
      throw new Error(`Candidate replay seller payout outcome mismatch for decision ${production.decisionId}.`);
    }
    response = composeGroundedSellerPayoutResponse({
      purpose: empty ? "seller_payouts_empty" : "seller_payout_summary",
      fact,
      body: string(record(production.response.composition, "grounded response composition").body) ?? "Payout ledger summary.",
    });
    state = empty ? "seller_payouts_empty" : "seller_payouts_summary";
  } else {
    const blocker = execution?.blocker ?? "frozen_tool_fact_unavailable";
    const recoveryPurpose = purpose === "seller_payout_stale" ? "seller_payout_stale" : "seller_payout_access_denied";
    response = composeGroundedSellerPayoutResponse({
      purpose: recoveryPurpose,
      blocker,
      body: string(record(production.response.composition, "grounded response composition").body)
        ?? "I could not disclose a seller payout summary from this verified merchant context.",
    });
    state = recoveryPurpose === "seller_payout_stale" ? "seller_payouts_reference_expired" : "seller_payouts_access_denied";
  }
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const validation = validateRequiredTools(["get_seller_payout_summary"], frozen.executed);
  const failures = detectConversationFailures({
    body,
    confidence: plan.confidence,
    previousState,
    nextState,
    requiresConfirmation: false,
    confirmationProvided: false,
    missingTools: validation.missing,
  });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "seller_payouts", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan: frozen.plan, trace: { ...validation, plan: frozen.plan, results: frozen.results, recommendationCount: 0 } },
      response: { state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

function reexecuteSellerOrderReadTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  assertSupportedSellerOrderReadTurn(production, purpose);
  const listRead = purpose === "seller_order_list" || purpose === "seller_orders_empty";
  const requiredTool = listRead ? "list_seller_orders" as const : "get_seller_order" as const;
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || recordedPlan.requiresConfirmation
    || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "list_seller_orders" && tool !== "get_seller_order")) {
    throw new Error(`Candidate replay seller order reads reject action-bearing or non-order candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundSellerOrderReadPlan(recordedPlan, {
    mode: listRead ? "list" : "detail",
    resume: recordedPlan.semanticDelta?.dialogueActs.includes("resume_goal"),
  });
  if (!sameStrings(plan.requiredTools ?? [], [requiredTool])) {
    throw new Error(`Candidate replay seller order reads require only ${requiredTool} for decision ${production.decisionId}.`);
  }
  assertFrozenPlanIsVerifiedSellerOrderRead(production, requiredTool);
  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: body,
    currentState: previousState,
    trace: decisionTrace,
    semanticDelta: plan.semanticDelta,
    action: plan.action,
  });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "seller_order_reads") {
    throw new Error(`Candidate replay seller order reads require an accepted semantic policy for decision ${production.decisionId}.`);
  }
  plan = { ...plan, requiredTools: decisionTrace.requiredTools, missingInformation: decisionTrace.missingInformation };
  const frozen = executeFrozenReadPlan(production, [requiredTool], undefined);
  const execution = frozen.results[0];
  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  if (listRead) {
    const fact = sellerOrderListResult(execution);
    if (!fact) throw new Error(`Candidate replay seller order list requires an exact frozen authorized fact for decision ${production.decisionId}.`);
    const empty = fact.orders.length === 0;
    if ((purpose === "seller_orders_empty") !== empty) throw new Error(`Candidate replay seller order list outcome mismatch for decision ${production.decisionId}.`);
    response = composeGroundedSellerOrderResponse({
      purpose: empty ? "seller_orders_empty" : "seller_order_list",
      fact,
      body: empty ? "You have no orders waiting for seller action right now." : "These orders need your action. Choose one to review.",
    });
    state = empty ? "seller_orders_empty" : "seller_orders_list";
  } else {
    const fact = sellerOrderDetailResult(execution);
    if (fact) {
      if (purpose !== "seller_order_detail") throw new Error(`Candidate replay seller order detail found mismatched frozen outcome for decision ${production.decisionId}.`);
      response = composeGroundedSellerOrderResponse({ purpose, fact, body: sellerOrderReplayDetailBody(fact) });
      state = "seller_orders_selected";
    } else {
      const blocker = execution?.blocker ?? "frozen_tool_fact_unavailable";
      const recoveryPurpose = purpose === "seller_order_stale"
        ? "seller_order_stale"
        : purpose === "seller_order_selection_required"
          ? "seller_order_selection_required"
          : "seller_order_access_denied";
      response = composeGroundedSellerOrderResponse({
        purpose: recoveryPurpose,
        blocker,
        body: recoveryPurpose === "seller_order_selection_required"
          ? "Choose an order from the current seller work list, or send “orders” to refresh it."
          : recoveryPurpose === "seller_order_stale"
            ? "That seller order checkpoint is stale. Send “orders” to refresh your merchant-scoped work list."
            : "I could not open that seller order. Start again with “orders” from the verified shop-owner WhatsApp number.",
      });
      state = recoveryPurpose === "seller_order_stale" ? "seller_orders_reference_expired" : recoveryPurpose === "seller_order_selection_required" ? "seller_orders_selection_required" : "seller_orders_access_denied";
    }
  }
  const nextState = syncCommerceSessionState(applyConversationDecision(previousState, decisionTrace, production.createdAt), {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const validation = validateRequiredTools([requiredTool], frozen.executed);
  const failures = detectConversationFailures({
    body,
    confidence: plan.confidence,
    previousState,
    nextState,
    requiresConfirmation: false,
    confirmationProvided: false,
    missingTools: validation.missing,
  });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "seller_orders", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan: frozen.plan, trace: { ...validation, plan: frozen.plan, results: frozen.results, recommendationCount: 0 } },
      response: { state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

function reexecuteBuyerOrderTrackingTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  assertSupportedBuyerOrderTrackingTurn(production, purpose);
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (recordedPlan.action !== "none" || recordedPlan.requiresConfirmation
    || (recordedPlan.requiredTools ?? []).some((tool) => tool !== "get_order_status")) {
    throw new Error(`Candidate replay buyer order tracking rejects action-bearing or non-tracking candidate authority for decision ${production.decisionId}.`);
  }
  let plan = groundConcreteBuyerDiscoveryPlan(recordedPlan, body);
  if (plan.intent !== "order_tracking" || plan.action !== "none" || plan.requiresConfirmation) {
    throw new Error(`Candidate replay buyer order tracking requires a read-only order_tracking plan for decision ${production.decisionId}.`);
  }
  if (!sameStrings(plan.requiredTools ?? [], ["get_order_status"])) {
    throw new Error(`Candidate replay buyer order tracking requires only get_order_status for decision ${production.decisionId}.`);
  }
  const toolDefinition = CONVERSATION_TOOL_REGISTRY.get_order_status;
  if (toolDefinition.kind !== "read" || toolDefinition.authorization !== "verified_buyer") {
    throw new Error("Candidate replay buyer order tracking requires the verified-buyer read contract.");
  }
  assertFrozenPlanIsVerifiedBuyerOrderRead(production);

  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: body,
    currentState: previousState,
    trace: decisionTrace,
    semanticDelta: plan.semanticDelta,
    action: plan.action,
  });
  decisionTrace = policy.trace;
  if (!policy.applied || policy.acceptedDelta?.goal.type !== "buyer_order_tracking") {
    throw new Error(`Candidate replay buyer order tracking requires an accepted semantic policy for decision ${production.decisionId}.`);
  }
  plan = {
    ...plan,
    needsClarification: policy.needsClarification ?? plan.needsClarification,
    clarificationQuestion: policy.clarificationQuestion ?? plan.clarificationQuestion,
    missingInformation: decisionTrace.missingInformation,
    requiredTools: decisionTrace.requiredTools,
    responsePlan: decisionTrace.responsePlan,
  };

  const frozen = executeFrozenReadPlan(production, ["get_order_status"], undefined);
  const execution = frozen.results[0];
  const fact = orderStatusResult(execution);
  if (fact && plan.extractedEntities?.orderReference
    && normalizeReplayReference(plan.extractedEntities.orderReference) !== normalizeReplayReference(fact.orderNumber)) {
    throw new Error(`Candidate replay buyer order tracking found an order-reference mismatch for decision ${production.decisionId}.`);
  }

  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  if (fact) {
    response = composeGroundedOrderTrackingResponse({
      purpose: "order_tracking_result",
      fact,
      body: orderTrackingReplayBody(fact),
      surface: replaySurface(production) === "cta_url" ? "cta_url" : "buttons",
    });
    state = "order_tracking_shared";
  } else {
    const blocker = execution?.blocker ?? "frozen_tool_fact_unavailable";
    if (purpose === "order_tracking_reference_required" && blocker !== "order_reference_required") {
      throw new Error(`Candidate replay buyer order tracking reference recovery found mismatched frozen authorization evidence for decision ${production.decisionId}.`);
    }
    if (purpose === "order_tracking_selection_required" && blocker !== "order_item_ambiguous" && blocker !== "order_item_not_found" && blocker !== "buyer_has_no_orders") {
      throw new Error(`Candidate replay buyer order tracking selection recovery found mismatched frozen authorization evidence for decision ${production.decisionId}.`);
    }
    if (purpose === "order_tracking_access_denied" && blocker === "order_reference_required") {
      throw new Error(`Candidate replay buyer order tracking access recovery found mismatched frozen authorization evidence for decision ${production.decisionId}.`);
    }
    const recoveryBody = string(record(production.response.composition, "grounded response composition").body)
      ?? "Tell me the item you bought, or ask to see your purchases.";
    response = purpose === "order_tracking_reference_required"
      ? composeGroundedOrderTrackingResponse({
          purpose,
          blocker: "order_reference_required",
          body: recoveryBody,
        })
      : purpose === "order_tracking_selection_required"
        ? composeGroundedOrderTrackingResponse({
            purpose,
            blocker: blocker as "order_item_ambiguous" | "order_item_not_found" | "buyer_has_no_orders",
            body: recoveryBody,
          })
      : composeGroundedOrderTrackingResponse({
          purpose: "order_tracking_access_denied",
          blocker,
          body: "I could not open that order from this WhatsApp number. Check the reference and try again from the buyer WhatsApp number.",
        });
    state = purpose === "order_tracking_selection_required"
      ? blocker === "buyer_has_no_orders" ? "order_tracking_empty" : "order_tracking_choose_purchase"
      : "order_tracking_needs_reference";
  }

  let nextState = applyConversationDecision(previousState, decisionTrace, production.createdAt);
  nextState = syncCommerceSessionState(nextState, {
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    confirmedAction: fact?.paymentId ? `order_created:${fact.orderNumber}` : undefined,
    now: production.createdAt,
  });
  const validation = validateRequiredTools(["get_order_status"], frozen.executed);
  const failures = detectConversationFailures({
    body,
    confidence: plan.confidence,
    previousState,
    nextState,
    requiresConfirmation: false,
    confirmationProvided: false,
    missingTools: validation.missing,
  });
  const toolTrace = {
    ...validation,
    plan: frozen.plan,
    results: frozen.results,
    recommendationCount: 0,
    orderId: fact?.orderId,
    paymentId: fact?.paymentId,
  };

  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: {
        primaryIntent: "order_tracking",
        confidence: plan.confidence,
        trace: decisionTrace,
        previousState,
        nextState,
        failures,
      },
      tools: { compiledPlan: frozen.plan, trace: toolTrace },
      response: { state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

function reexecuteBuyerPreActionReadTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  if (production.context.message.messageType !== "text"
    || production.context.message.hasMedia
    || production.context.message.referredProduct
    || production.context.message.catalogueCart
    || production.context.message.flowType
    || production.decision.primaryIntent !== "buyer_discovery"
    || (purpose !== "checkout_address_required" && purpose !== "checkout_confirmation" && purpose !== "checkout_recovery")) {
    throw new Error(`Candidate replay buyer pre-action recovery requires a grounded text-only verified-buyer read for decision ${production.decisionId}.`);
  }
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  let plan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  if (plan.action !== "none" || plan.requiresConfirmation) {
    throw new Error(`Candidate replay buyer pre-action recovery rejects action-bearing candidate authority for decision ${production.decisionId}.`);
  }
  const frozenSteps = array(production.tools.compiledPlan).map((value) => record(value, "compiled buyer pre-action step"));
  const requiredTools = frozenSteps.filter((step) => step.requested === true).map((step) => requiredString(step.tool, "buyer pre-action tool"));
  if (requiredTools.length < 1
    || requiredTools.some((tool) => tool !== "get_buyer_saved_cart" && tool !== "get_buyer_pending_checkout")
    || !requiredTools.includes("get_buyer_pending_checkout")) {
    throw new Error(`Candidate replay buyer pre-action recovery requires only the verified buyer saved-cart and pending-checkout reads for decision ${production.decisionId}.`);
  }
  plan = groundBuyerPreActionReadPlan(plan, { includeSavedCart: requiredTools.includes("get_buyer_saved_cart") });
  for (const step of frozenSteps) {
    if (step.kind !== "read" || step.authorization !== "verified_buyer" || step.idempotency !== "read_only") {
      throw new Error(`Candidate replay buyer pre-action recovery rejects a frozen tool contract without verified-buyer read authorization for decision ${production.decisionId}.`);
    }
  }
  const frozen = executeFrozenReadPlan(production, requiredTools as NonNullable<ConversationPlan["requiredTools"]>, undefined);
  const facts = new Map<string, BuyerSavedCartToolFact | BuyerPendingCheckoutToolFact>();
  for (const execution of frozen.results) {
    if (execution.status !== "executed") continue;
    const result = record(execution.result, `${execution.tool} result`);
    const authorization = record(result.authorization, `${execution.tool} authorization`);
    if (authorization.kind !== "verified_buyer"
      || authorization.chatSessionId !== production.chatSessionId
      || !string(authorization.actorUserId)
      || authorization.actorUserId !== authorization.subjectBuyerId) {
      throw new Error(`Candidate replay buyer pre-action recovery rejects invalid or unbound authorization evidence for decision ${production.decisionId}.`);
    }
    if (execution.tool === "get_buyer_pending_checkout") {
      const state = requiredString(result.state, "pending checkout state");
      if (state !== "not_started" && state !== "pending") throw new Error("Candidate replay buyer pre-action recovery rejects invalid checkout state evidence.");
    }
    facts.set(execution.tool, structuredClone(execution.result) as BuyerSavedCartToolFact | BuyerPendingCheckoutToolFact);
  }
  const cartFact = facts.get("get_buyer_saved_cart") as BuyerSavedCartToolFact | undefined;
  const checkoutFact = facts.get("get_buyer_pending_checkout") as BuyerPendingCheckoutToolFact | undefined;
  if (purpose === "checkout_address_required" && (!cartFact || !cartFact.readyForAddress || checkoutFact?.state !== "not_started")) {
    throw new Error(`Candidate replay buyer pre-action address recovery requires an exact ready saved cart with no staged checkout for decision ${production.decisionId}.`);
  }
  if (purpose === "checkout_confirmation" && (!checkoutFact || checkoutFact.state !== "pending" || !checkoutFact.readyForConfirmation)) {
    throw new Error(`Candidate replay buyer pre-action confirmation recovery requires an exact current pending checkout for decision ${production.decisionId}.`);
  }
  if (purpose === "checkout_recovery"
    && !((cartFact && !cartFact.readyForAddress) || (checkoutFact?.state === "pending" && !checkoutFact.readyForConfirmation))) {
    throw new Error(`Candidate replay buyer pre-action stale recovery requires exact non-current cart or checkout evidence for decision ${production.decisionId}.`);
  }
  if (cartFact && checkoutFact?.state === "pending" && checkoutFact.cartId && (checkoutFact.cartId !== cartFact.cartId || checkoutFact.cartVersion !== cartFact.cartVersion)) {
    throw new Error(`Candidate replay buyer pre-action recovery rejects mismatched cart and checkout facts for decision ${production.decisionId}.`);
  }
  const response = structuredClone(record(production.response.composition, "buyer pre-action response composition")) as GroundedBuyerDiscoveryResponse;
  const groundedFacts = array(response.groundedFacts).map((value) => record(value, "buyer pre-action grounded fact"));
  const responseBoundToFrozenFact = groundedFacts.some((fact) => {
    const sourceId = string(fact.sourceId);
    const frozenFact = sourceId ? facts.get(sourceId) : undefined;
    return fact.source === "tool" && frozenFact !== undefined && JSON.stringify(fact.value) === JSON.stringify(frozenFact);
  });
  if (!responseBoundToFrozenFact) {
    throw new Error(`Candidate replay buyer pre-action recovery requires response evidence bound to an exact frozen tool fact for decision ${production.decisionId}.`);
  }
  const validation = validateRequiredTools(requiredTools as NonNullable<ConversationPlan["requiredTools"]>, frozen.executed);
  if (validation.missing.length > 0) {
    throw new Error(`Candidate replay buyer pre-action recovery is missing frozen read facts for decision ${production.decisionId}.`);
  }
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: production.decision,
      tools: { compiledPlan: frozen.plan, trace: structuredClone(production.tools.trace) },
      response: { state: production.response.state, composition: response, message: structuredClone(production.response.message) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

function reexecutePublicGroupDealTurn(
  production: ConversationReplayEnvelope,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  assertSupportedPublicGroupDealTurn(production);
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  let plan = groundConcreteBuyerDiscoveryPlan(recordedPlan, body);
  if (plan.intent !== "buyer_discovery") {
    throw new Error(`Candidate replay public group-deal lookup requires buyer_discovery for decision ${production.decisionId}.`);
  }
  if (plan.action !== "none" || plan.requiresConfirmation) {
    throw new Error(`Candidate replay public group-deal lookup does not execute action ${plan.action} for decision ${production.decisionId}.`);
  }
  assertPublicReadOnlyTools(plan.requiredTools ?? [], production.decisionId, "public group-deal lookup");
  assertFrozenPlanIsPublicReadOnly(production, "public group-deal lookup");

  const previousState = commerceState(production.decision.previousState, "previous state");
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: body,
    currentState: previousState,
    trace: decisionTrace,
    semanticDelta: plan.semanticDelta,
    action: plan.action,
  });
  decisionTrace = policy.trace;
  if (policy.applied) {
    plan = {
      ...plan,
      needsClarification: policy.needsClarification ?? plan.needsClarification,
      clarificationQuestion: policy.clarificationQuestion ?? plan.clarificationQuestion,
      missingInformation: decisionTrace.missingInformation,
      requiredTools: decisionTrace.requiredTools,
      responsePlan: decisionTrace.responsePlan,
    };
  }
  decisionTrace = {
    ...decisionTrace,
    requiredTools: ["search_active_group_deals" as const],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Search the public active group-deal read model and report only the exact grounded outcome.",
  };
  let nextState = applyConversationDecision(previousState, decisionTrace, production.createdAt);
  const query = buyerSearchQuery(body, nextState);
  const frozen = executeFrozenReadPlan(production, decisionTrace.requiredTools, undefined, query);
  const execution = frozen.results.find((result) => result.tool === "search_active_group_deals");
  const search = groupDealResult(execution);
  if (!search) {
    throw new Error(`Candidate replay public group-deal lookup requires an exact frozen read result for decision ${production.decisionId}.`);
  }
  const deal = /\bverified\b/i.test(body)
    ? search.deals.find((candidate) => candidate.merchantVerificationStatus === "verified")
    : search.deals[0];
  const productionSurface = replaySurface(production);
  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  if (deal) {
    if (productionSurface !== "cta_url" && productionSurface !== "buttons") {
      throw new Error(`Candidate replay public group-deal result does not support ${productionSurface ?? "missing"} delivery for decision ${production.decisionId}.`);
    }
    response = composeGroundedWorkflowResponse({
      purpose: "group_deal_result",
      groundedFacts: [{ source: "tool", sourceId: "search_active_group_deals", kind: "active_group_deal", value: { query: search.query, ...deal } }],
      recovery: "none",
      nextStep: "continue_checkout",
      surface: productionSurface,
      body: groupDealReplayBody(deal),
    });
    state = "buyer_discovery_group_deal";
  } else {
    response = composeGroundedWorkflowResponse({
      purpose: "group_deal_no_results",
      groundedFacts: [{ source: "tool", sourceId: "search_active_group_deals", kind: "group_deal_no_results", value: { query: search.query, resultCount: 0 } }],
      recovery: "change_search_or_browse",
      nextStep: "change_search_or_browse",
      surface: "text",
      body: "I couldn't find an active group deal for that yet. Try another product or type “browse categories”.",
    });
    state = "buyer_discovery_no_results";
  }
  nextState = syncCommerceSessionState(nextState, {
    recommendations: [],
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const validation = validateRequiredTools(decisionTrace.requiredTools, frozen.executed);
  const failures = detectConversationFailures({
    body,
    confidence: plan.confidence,
    previousState,
    nextState,
    requiresConfirmation: false,
    confirmationProvided: false,
    missingTools: validation.missing,
  });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: { primaryIntent: "buyer_discovery", confidence: plan.confidence, trace: decisionTrace, previousState, nextState, failures },
      tools: { compiledPlan: frozen.plan, trace: { ...validation, plan: frozen.plan, results: frozen.results, recommendationCount: 0 } },
      response: { state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

function reexecuteBuyerBoundedContextTurn(
  production: ConversationReplayEnvelope,
  previousCandidate: ConversationReplayEnvelope | undefined,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  const purpose = replayPurpose(production);
  assertSupportedBoundedContextTurn(production, purpose);
  if (!previousCandidate) {
    throw new Error(`Candidate replay requires immediately preceding bounded product facts for decision ${production.decisionId}.`);
  }

  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  const plan = groundConcreteBuyerDiscoveryPlan(recordedPlan, body);
  if (plan.action !== "none" || plan.requiresConfirmation) {
    throw new Error(`Candidate replay bounded product context does not execute action ${plan.action} for decision ${production.decisionId}.`);
  }
  assertPublicReadOnlyTools(plan.requiredTools ?? [], production.decisionId, "bounded product context");
  assertFrozenPlanIsPublicReadOnly(production, "bounded product context");

  const previousState = commerceState(previousCandidate.decision.nextState, "previous candidate state");
  const recordedPreviousState = commerceState(production.decision.previousState, "recorded previous state");
  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  let nextState: CommerceSessionState;

  const decisionTrace = {
    ...createConversationDecisionTrace(plan, body, production.decisionId),
    intents: [{ type: "ask_product_question" as const, confidence: 1 }],
    entities: {},
    proposedStateChanges: [],
    requiredTools: [],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: purpose === "selection_required"
      ? "Require an exact choice from the immediately preceding bounded result set."
      : "Answer only from the immediately preceding selected-product fact.",
  };
  nextState = applyConversationDecision(previousState, decisionTrace, production.createdAt);

  if (purpose === "selection_required") {
    const previousSearch = searchResult(toolExecutions(previousCandidate).find((result) => result.tool === "search_products"));
    if (!previousSearch?.matches.length) {
      throw new Error(`Candidate replay selection-required context needs immediately preceding catalogue facts for decision ${production.decisionId}.`);
    }
    const productIds = unique(previousSearch.matches.map((match) => match.productId));
    if (!sameStrings(previousState.buyer.activeProductIds ?? [], productIds)
      || !sameStrings(recordedPreviousState.buyer.activeProductIds ?? [], productIds)
      || previousState.buyer.selectedVariantId
      || recordedPreviousState.buyer.selectedVariantId) {
      throw new Error(`Candidate replay selection-required state is stale or mismatched for decision ${production.decisionId}.`);
    }
    const productionComposition = record(production.response.composition, "selection-required composition");
    const surface = string(productionComposition.surface);
    if (surface !== "text" && surface !== "option_list") {
      throw new Error(`Candidate replay selection-required context does not support ${surface ?? "missing"} delivery for decision ${production.decisionId}.`);
    }
    const nativeCatalogue = surface === "text";
    const bodyText = nativeCatalogue
      ? "Please open View items and select the exact product you mean. To order, add it to your cart and send the cart here."
      : "Please choose one of the listed options, or send another search.";
    response = composeGroundedWorkflowResponse({
      purpose: "selection_required",
      groundedFacts: [{
        source: "session",
        sourceId: "current_recommendations",
        kind: "selection_required",
        value: { recommendationCount: previousSearch.matches.length, nativeCatalogue },
      }],
      recovery: "choose_exact_product",
      nextStep: "choose_exact_product",
      surface,
      body: bodyText,
    });
    state = "buyer_selection_required";
    nextState = syncCommerceSessionState(nextState, {
      recommendations: previousSearch.matches,
      activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
      now: production.createdAt,
    });
  } else {
    if (replayPurpose(previousCandidate) !== "product_selected") {
      throw new Error(`Candidate replay product context needs an immediately preceding selected-product outcome for decision ${production.decisionId}.`);
    }
    const selected = selectedProductReplayFact(previousCandidate);
    if (!selected
      || previousState.buyer.selectedVariantId !== selected.variantId
      || recordedPreviousState.buyer.selectedVariantId !== selected.variantId) {
      throw new Error(`Candidate replay selected-product state is stale or mismatched for decision ${production.decisionId}.`);
    }
    response = composeGroundedWorkflowResponse({
      purpose: "product_context",
      groundedFacts: [{ source: "session", sourceId: "selected_product", kind: "selected_product", value: selected }],
      recovery: "none",
      nextStep: "add_to_cart",
      surface: "text",
      body: `You selected ${selected.title}. Open its product card, choose an available option and quantity, add it to your cart, then send the cart here. Neo will collect delivery details after the cart arrives.`,
    });
    state = "buyer_product_selected";
    nextState = syncCommerceSessionState(nextState, {
      selected: { variantId: selected.variantId },
      activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
      now: production.createdAt,
    });
  }

  const validation = validateRequiredTools([], []);
  const failures = detectConversationFailures({
    body,
    confidence: plan.confidence,
    previousState,
    nextState,
    requiresConfirmation: false,
    confirmationProvided: false,
    missingTools: [],
  });
  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: { proposedOutput, effectiveOutput: plan },
      decision: {
        primaryIntent: "buyer_discovery",
        confidence: plan.confidence,
        trace: decisionTrace,
        previousState,
        nextState,
        failures,
      },
      tools: { compiledPlan: [], trace: { ...validation, plan: [], results: [], recommendationCount: purpose === "selection_required" ? previousState.buyer.activeProductIds.length : 0, ...(purpose === "product_context" ? { selectedVariantId: previousState.buyer.selectedVariantId } : {}) } },
      response: { state, composition: response, message: deliveryMessage(response) },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0, ...plannerUsage(proposedOutput.providerUsage) },
    }),
    frozenToolFactsReused: 1,
  };
}

function reexecuteBuyerResultSelectionTurn(
  production: ConversationReplayEnvelope,
  previousCandidate: ConversationReplayEnvelope | undefined,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  assertSupportedDirectSelectionTurn(production);
  if (!previousCandidate) {
    throw new Error(`Candidate replay requires an immediately preceding grounded catalogue result for decision ${production.decisionId}.`);
  }
  const previousSearch = searchResult(toolExecutions(previousCandidate).find((result) => result.tool === "search_products"));
  if (!previousSearch || previousSearch.matches.length === 0) {
    throw new Error(`Candidate replay requires reusable frozen catalogue matches for decision ${production.decisionId}.`);
  }
  const previousState = commerceState(previousCandidate.decision.nextState, "previous candidate state");
  const matchProductIds = unique(previousSearch.matches.map((match) => match.productId));
  if (!sameStrings(previousState.buyer.activeProductIds ?? [], matchProductIds)) {
    throw new Error(`Candidate replay catalogue state does not match the reusable frozen result for decision ${production.decisionId}.`);
  }

  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  let plan = groundConcreteBuyerDiscoveryPlan(recordedPlan, body);
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  if (plan.intent !== "buyer_discovery") {
    throw new Error(`Candidate replay direct selection requires buyer_discovery for decision ${production.decisionId}.`);
  }
  if (plan.action !== "none" || decisionTrace.requiresConfirmation) {
    throw new Error(`Candidate replay direct selection does not execute action ${plan.action} for decision ${production.decisionId}.`);
  }
  if ((decisionTrace.requiredTools ?? []).length > 0) {
    throw new Error(`Candidate replay direct selection does not execute tool ${decisionTrace.requiredTools?.[0]} for decision ${production.decisionId}.`);
  }
  const policy = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: body,
    currentState: previousState,
    trace: decisionTrace,
    semanticDelta: plan.semanticDelta,
    previousOutcome: previousBuyerDiscoveryOutcome(previousCandidate, plan),
    action: plan.action,
  });
  decisionTrace = policy.trace;
  if (policy.applied) {
    plan = {
      ...plan,
      needsClarification: policy.needsClarification ?? plan.needsClarification,
      clarificationQuestion: policy.clarificationQuestion ?? plan.clarificationQuestion,
      missingInformation: decisionTrace.missingInformation,
      requiredTools: decisionTrace.requiredTools,
      responsePlan: decisionTrace.responsePlan,
    };
  }
  decisionTrace = {
    ...decisionTrace,
    intents: [{ type: "select_product", confidence: 1 }],
    entities: {},
    proposedStateChanges: [],
    requiredTools: [],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Resolve the selected product only from the latest bounded result outcome.",
  };
  const selectionReference = parseBuyerProductReference(body);
  if (selectionReference?.kind !== "ordinal") {
    throw new Error(`Candidate replay direct selection requires an explicit bounded selection for decision ${production.decisionId}.`);
  }
  const selectionIndex = selectionReference.index;

  const selected = previousSearch.matches[selectionIndex - 1];
  let response: GroundedBuyerDiscoveryResponse;
  let state: string;
  let nextState = applyConversationDecision(previousState, decisionTrace, production.createdAt);
  if (selected) {
    const productionSurface = replaySurface(production);
    if (productionSurface !== "cta_url" && productionSurface !== "text") {
      throw new Error(`Candidate replay direct selection does not support ${productionSurface} delivery for decision ${production.decisionId}.`);
    }
    response = composeGroundedWorkflowResponse({
      purpose: "product_selected",
      groundedFacts: [selectedProductFact(selected)],
      recovery: "resume_checkout",
      nextStep: "continue_checkout",
      surface: productionSurface,
      body: productionSurface === "cta_url"
        ? `You selected ${selected.title} at ${formatNaira(selected.price)} each. Choose the quantity and add the delivery address before Neo creates the order or asks for payment.`
        : `You selected ${selected.title}. Open its product card, choose an available option and quantity, add it to your cart, then send the cart here. Neo will collect delivery details after the cart arrives.`,
    });
    state = "buyer_checkout_details_pending";
    nextState = syncCommerceSessionState(nextState, {
      recommendations: previousSearch.matches,
      selected: { variantId: selected.variantId },
      activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
      now: production.createdAt,
    });
  } else {
    response = composeGroundedBuyerDiscoveryResponse({
      purpose: "selection_unavailable",
      requestedSelection: selectionIndex,
      availableSelectionCount: previousSearch.matches.length,
    });
    state = "buyer_discovery_results";
    nextState = syncCommerceSessionState(nextState, {
      recommendations: previousSearch.matches,
      activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
      now: production.createdAt,
    });
  }

  const validation = validateRequiredTools([], []);
  const toolTrace = {
    ...validation,
    plan: [],
    results: [],
    recommendationCount: previousSearch.matches.length,
    ...(selected ? { selectedVariantId: selected.variantId } : {}),
  };
  const failures = detectConversationFailures({
    body,
    confidence: plan.confidence,
    previousState,
    nextState,
    requiresConfirmation: decisionTrace.requiresConfirmation,
    confirmationProvided: decisionTrace.confirmationProvided,
    missingTools: validation.missing,
  });

  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: {
        proposedOutput,
        effectiveOutput: plan,
        ...(string(proposedOutput.providerResponseId) ? { providerResponseId: string(proposedOutput.providerResponseId) } : {}),
      },
      decision: {
        primaryIntent: plan.intent,
        confidence: plan.confidence,
        trace: decisionTrace,
        previousState,
        nextState,
        failures,
      },
      tools: { compiledPlan: [], trace: toolTrace },
      response: {
        state,
        composition: response,
        message: deliveryMessage(response),
      },
      metrics: {
        plannerLatencyMs: 0,
        totalLatencyMs: 0,
        ...plannerUsage(proposedOutput.providerUsage),
      },
    }),
    frozenToolFactsReused: 1,
  };
}

export function parseConversationCandidatePlanBundle(
  value: ConversationCandidatePlanBundle,
  productionTrace: ConversationReplayTrace,
): ConversationCandidatePlanBundle {
  const production = replayConversationTrace(productionTrace);
  const parsed = validateCandidatePlanBundle(value, production);
  return {
    schemaVersion: CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION,
    applicationRelease: parsed.applicationRelease,
    planner: parsed.planner,
    outputs: production.turns.map((turn) => structuredClone(parsed.outputs.get(turn.decisionId)!)),
  };
}

function reexecuteBuyerDiscoveryTurn(
  production: ConversationReplayEnvelope,
  previousProduction: ConversationReplayEnvelope | undefined,
  applicationRelease: string,
  candidateOutput?: CandidatePlanOutput,
  candidatePlanner?: ConversationCandidatePlanBundle["planner"],
): { turn: ConversationReplayEnvelope; frozenToolFactsReused: number } {
  assertSupportedTurn(production);
  const body = production.context.message.body ?? "";
  const proposedOutput = structuredClone(record(
    candidateOutput?.plan ?? production.planner.proposedOutput,
    candidateOutput ? "candidate planner output" : "planner proposed output",
  ));
  const normalizedPlan = normalizeConversationPlan(proposedOutput);
  const recordedPlan = candidateOutput ? normalizedPlan : proposedOutput as unknown as ConversationPlan;
  let plan = groundConcreteBuyerDiscoveryPlan(recordedPlan, body);
  let decisionTrace = createConversationDecisionTrace(plan, body, production.decisionId);
  const policy = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: body,
    currentState: commerceState(production.decision.previousState, "previous state"),
    trace: decisionTrace,
    semanticDelta: plan.semanticDelta,
    previousOutcome: previousBuyerDiscoveryOutcome(previousProduction, plan),
    action: plan.action,
  });
  decisionTrace = policy.trace;
  if (policy.applied) {
    plan = {
      ...plan,
      needsClarification: policy.needsClarification ?? plan.needsClarification,
      clarificationQuestion: policy.clarificationQuestion ?? plan.clarificationQuestion,
      missingInformation: decisionTrace.missingInformation,
      requiredTools: decisionTrace.requiredTools,
      responsePlan: decisionTrace.responsePlan,
    };
  }
  if ((decisionTrace.requiredTools ?? []).some((tool) => tool !== "search_products")) {
    throw new Error(`Candidate replay does not support non-search tool ${decisionTrace.requiredTools?.find((tool) => tool !== "search_products")} for decision ${production.decisionId}.`);
  }

  const previousState = commerceState(production.decision.previousState, "previous state");
  let nextState = applyConversationDecision(previousState, decisionTrace, production.createdAt);
  const searchQuery = buyerSearchQuery(body, nextState);
  const frozen = executeFrozenReadPlan(production, decisionTrace.requiredTools ?? [], searchQuery);
  const search = searchResult(frozen.results.find((result) => result.tool === "search_products"));
  nextState = syncCommerceSessionState(nextState, {
    recommendations: search?.matches,
    activeGoals: commerceState(production.decision.nextState, "next state").activeGoals,
    now: production.createdAt,
  });
  const validation = validateRequiredTools(decisionTrace.requiredTools ?? [], frozen.executed);
  const failures = detectConversationFailures({
    body,
    confidence: plan.confidence,
    previousState,
    nextState,
    requiresConfirmation: decisionTrace.requiresConfirmation,
    confirmationProvided: decisionTrace.confirmationProvided,
    missingTools: validation.missing,
  });
  const composed = composeCandidateResponse({
    production,
    plan,
    policyNotice: policy.notice,
    acceptedSemanticDelta: policy.acceptedDelta,
    searchQuery,
    executions: frozen.results,
  });
  // The grounding verdict on a planner-written question, and the checked answer to a question asked beside the search,
  // are frozen model outcomes, like the planner's own output.
  const { clarificationCheck, conversationalReply } = record(production.tools.trace, "tool trace");
  // A side answer belongs to the candidate only while its plan still marks the question, as the live turn requires.
  const sideAnswerKept = (conversationalReply as { alongsideTask?: boolean } | undefined)?.alongsideTask === true
    && (plan.conversationalAct === "about_neo" || plan.conversationalAct === "chat")
    && plan.action === "none" && plan.selectionIndex === 0;
  const toolTrace = {
    ...validation,
    plan: frozen.plan,
    results: frozen.results,
    recommendationCount: search?.matches.length ?? 0,
    ...(clarificationCheck === undefined ? {} : { clarificationCheck: structuredClone(clarificationCheck) }),
    ...(sideAnswerKept ? { conversationalReply: structuredClone(conversationalReply) } : {}),
  };

  return {
    turn: createConversationReplayEnvelope({
      decisionId: production.decisionId,
      chatSessionId: production.chatSessionId,
      messageEventId: production.messageEventId,
      createdAt: production.createdAt,
      versions: {
        ...production.versions,
        applicationRelease,
        runtime: CONVERSATION_RUNTIME_VERSION,
        plannerProvider: candidatePlanner?.provider ?? production.versions.plannerProvider,
        plannerModel: candidatePlanner?.model ?? production.versions.plannerModel,
        plannerPrompt: candidatePlanner?.promptVersion ?? production.versions.plannerPrompt,
        plannerSchema: candidatePlanner?.schemaVersion ?? production.versions.plannerSchema,
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion ?? DIALOGUE_POLICY_VERSION,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
        candidateAdapter: CONVERSATION_CANDIDATE_ADAPTER_VERSION,
      },
      context: production.context,
      planner: {
        proposedOutput,
        effectiveOutput: plan,
        ...(string(proposedOutput.providerResponseId) ? { providerResponseId: string(proposedOutput.providerResponseId) } : {}),
      },
      decision: {
        primaryIntent: plan.intent,
        confidence: plan.confidence,
        trace: decisionTrace,
        previousState,
        nextState,
        failures,
      },
      tools: {
        compiledPlan: frozen.plan,
        trace: toolTrace,
      },
      response: {
        state: composed.state,
        composition: composed.response,
        message: deliveryMessage(composed.response),
      },
      metrics: {
        plannerLatencyMs: 0,
        totalLatencyMs: 0,
        ...plannerUsage(proposedOutput.providerUsage),
      },
    }),
    frozenToolFactsReused: frozen.reused,
  };
}

type CandidatePlanOutput = ConversationCandidatePlanBundle["outputs"][number];

function validateCandidatePlanBundle(
  value: ConversationCandidatePlanBundle,
  production: ConversationReplayTrace,
): {
  applicationRelease: string;
  planner: ConversationCandidatePlanBundle["planner"];
  outputs: Map<string, CandidatePlanOutput>;
} {
  const bundle = record(value, "candidate-plan bundle");
  assertExactKeys(bundle, ["schemaVersion", "applicationRelease", "planner", "outputs"], "candidate-plan bundle");
  if (bundle.schemaVersion !== CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION) {
    throw new Error(`Candidate-plan bundle requires schema version ${CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION}.`);
  }
  const applicationRelease = candidateRelease(requiredString(bundle.applicationRelease, "candidate-plan application release"));
  const plannerValue = record(bundle.planner, "candidate-plan planner metadata");
  assertExactKeys(plannerValue, ["provider", "model", "promptVersion", "schemaVersion"], "candidate-plan planner metadata");
  const planner = {
    provider: candidateLabel(plannerValue.provider, "provider"),
    model: candidateLabel(plannerValue.model, "model"),
    promptVersion: candidateLabel(plannerValue.promptVersion, "prompt version"),
    schemaVersion: candidateLabel(plannerValue.schemaVersion, "schema version"),
  };
  const rawOutputs = bundle.outputs;
  if (!Array.isArray(rawOutputs)) throw new Error("Candidate-plan bundle requires an outputs array.");
  const productionByDecision = new Map(production.turns.map((turn) => [turn.decisionId, turn]));
  const outputs = new Map<string, CandidatePlanOutput>();
  for (const rawOutput of rawOutputs) {
    const output = record(rawOutput, "candidate-plan output");
    assertExactKeys(output, ["decisionId", "messageEventId", "plan"], "candidate-plan output");
    const decisionId = requiredString(output.decisionId, "candidate-plan decision ID");
    const messageEventId = requiredString(output.messageEventId, "candidate-plan message event ID");
    if (outputs.has(decisionId)) throw new Error(`Candidate-plan bundle has duplicate decision ID ${decisionId}.`);
    const productionTurn = productionByDecision.get(decisionId);
    if (!productionTurn) throw new Error(`Candidate-plan bundle has unknown decision ID ${decisionId}.`);
    if (productionTurn.messageEventId !== messageEventId) {
      throw new Error(`Candidate-plan message event does not match decision ${decisionId}.`);
    }
    const plan = structuredClone(record(output.plan, `candidate plan for decision ${decisionId}`));
    normalizeConversationPlan(plan);
    if (plan.providerResponseId !== undefined && !string(plan.providerResponseId)) {
      throw new Error(`Candidate planner response ID must be a non-empty string for decision ${decisionId}.`);
    }
    plannerUsage(plan.providerUsage);
    outputs.set(decisionId, { decisionId, messageEventId, plan });
  }
  const missing = production.turns.find((turn) => !outputs.has(turn.decisionId));
  if (missing) throw new Error(`Candidate-plan bundle is missing decision ID ${missing.decisionId}.`);
  if (outputs.size !== production.turns.length) throw new Error("Candidate-plan bundle must contain exactly one output per production turn.");
  return { applicationRelease, planner, outputs };
}

function assertSupportedTurn(turn: ConversationReplayEnvelope): void {
  const composition = record(turn.response.composition, "grounded response composition");
  const purpose = string(composition.purpose);
  const supportedPurposes = new Set(["clarification", "catalogue_results", "catalogue_no_results", "tool_unavailable"]);
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "buyer_discovery"
    || !purpose
    || !supportedPurposes.has(purpose)) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; current scope is grounded public-read catalogue, selection, product-context, and group-deal turns.`);
  }
}

function assertSupportedDirectSelectionTurn(turn: ConversationReplayEnvelope): void {
  const purpose = replayPurpose(turn);
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "buyer_discovery"
    || (purpose !== "product_selected" && purpose !== "selection_unavailable")) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; direct selection requires a grounded text-only buyer result choice.`);
  }
}

function assertSupportedBoundedContextTurn(turn: ConversationReplayEnvelope, purpose: string | undefined): void {
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "buyer_discovery"
    || (purpose !== "selection_required" && purpose !== "product_context")
    || (purpose === "product_context" && (replaySurface(turn) !== "text" || turn.response.message?.hasMedia))) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; bounded product context requires a grounded text-only buyer follow-up.`);
  }
}

function assertSupportedPublicGroupDealTurn(turn: ConversationReplayEnvelope): void {
  const purpose = replayPurpose(turn);
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "buyer_discovery"
    || (purpose !== "group_deal_result" && purpose !== "group_deal_no_results")) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; public group-deal replay requires a text-only unauthenticated read.`);
  }
}

function assertSupportedBuyerOrderTrackingTurn(turn: ConversationReplayEnvelope, purpose: string | undefined): void {
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "order_tracking"
    || (purpose !== "order_tracking_result"
      && purpose !== "order_tracking_reference_required"
      && purpose !== "order_tracking_selection_required"
      && purpose !== "order_tracking_access_denied")) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; buyer order tracking requires a grounded text-only verified-buyer read.`);
  }
}

function assertSupportedSellerOrderReadTurn(turn: ConversationReplayEnvelope, purpose: string | undefined): void {
  const supported = new Set([
    "seller_order_list",
    "seller_order_detail",
    "seller_orders_empty",
    "seller_order_selection_required",
    "seller_order_stale",
    "seller_order_access_denied",
  ]);
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "seller_orders"
    || !purpose
    || !supported.has(purpose)) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; seller order reads require a grounded text-only verified-seller read.`);
  }
}

function assertSupportedSellerPayoutReadTurn(turn: ConversationReplayEnvelope, purpose: string | undefined): void {
  const supported = new Set(["seller_payout_summary", "seller_payouts_empty", "seller_payout_stale", "seller_payout_access_denied"]);
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "seller_payouts"
    || !purpose
    || !supported.has(purpose)) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; seller payout reads require a grounded text-only verified-seller read.`);
  }
}

function assertSupportedSellerCustomerReadTurn(turn: ConversationReplayEnvelope, purpose: string | undefined): void {
  const supported = new Set([
    "seller_customer_list",
    "seller_customer_detail",
    "seller_customers_empty",
    "seller_customer_selection_required",
    "seller_customer_stale",
    "seller_customer_access_denied",
  ]);
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "seller_customers"
    || !purpose
    || !supported.has(purpose)) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; seller customer reads require a grounded text-only verified-seller read.`);
  }
}

function assertSupportedSellerWorkspaceStatusReadTurn(turn: ConversationReplayEnvelope, purpose: string | undefined): void {
  const supported = new Set(["seller_workspace_status", "seller_workspace_stale", "seller_workspace_access_denied"]);
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "seller_registration"
    || !purpose
    || !supported.has(purpose)) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; seller workspace status requires a grounded text-only verified-seller read.`);
  }
}

function assertSupportedSellerProductReadTurn(turn: ConversationReplayEnvelope, purpose: string | undefined): void {
  const supported = new Set(["seller_catalogue_list", "seller_catalogue_empty", "seller_product_draft", "seller_product_stale", "seller_product_access_denied"]);
  if (turn.context.message.messageType !== "text"
    || turn.context.message.hasMedia
    || turn.context.message.referredProduct
    || turn.context.message.catalogueCart
    || turn.context.message.flowType
    || turn.decision.primaryIntent !== "product_creation"
    || !purpose
    || !supported.has(purpose)) {
    throw new Error(`Candidate replay does not support decision ${turn.decisionId}; seller product reads require a grounded text-only verified-seller read.`);
  }
}

function assertFrozenPlanIsVerifiedBuyerOrderRead(turn: ConversationReplayEnvelope): void {
  const steps = array(turn.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== "get_order_status") {
    throw new Error(`Candidate replay buyer order tracking requires exactly one frozen get_order_status step for decision ${turn.decisionId}.`);
  }
  const step = steps[0]!;
  if (step.kind !== "read" || step.authorization !== "verified_buyer" || step.idempotency !== "read_only") {
    throw new Error(`Candidate replay buyer order tracking rejects a frozen tool contract without verified-buyer read authorization for decision ${turn.decisionId}.`);
  }
}

function assertFrozenPlanIsVerifiedSellerOrderRead(
  turn: ConversationReplayEnvelope,
  requiredTool: "list_seller_orders" | "get_seller_order",
): void {
  const steps = array(turn.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== requiredTool) {
    throw new Error(`Candidate replay seller order reads require exactly one frozen ${requiredTool} step for decision ${turn.decisionId}.`);
  }
  const step = steps[0]!;
  if (step.kind !== "read" || step.authorization !== "verified_seller" || step.idempotency !== "read_only") {
    throw new Error(`Candidate replay seller order reads reject a frozen tool contract without verified-seller read authorization for decision ${turn.decisionId}.`);
  }
}

function assertFrozenPlanIsVerifiedSellerPayoutRead(turn: ConversationReplayEnvelope): void {
  const steps = array(turn.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== "get_seller_payout_summary") {
    throw new Error(`Candidate replay seller payout reads require exactly one frozen get_seller_payout_summary step for decision ${turn.decisionId}.`);
  }
  const step = steps[0]!;
  if (step.kind !== "read" || step.authorization !== "verified_seller" || step.idempotency !== "read_only") {
    throw new Error(`Candidate replay seller payout reads reject a frozen tool contract without verified-seller read authorization for decision ${turn.decisionId}.`);
  }
}

function assertFrozenPlanIsVerifiedSellerCustomerRead(
  turn: ConversationReplayEnvelope,
  requiredTool: "list_seller_customers" | "get_seller_customer",
): void {
  const steps = array(turn.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== requiredTool) {
    throw new Error(`Candidate replay seller customer reads require exactly one frozen ${requiredTool} step for decision ${turn.decisionId}.`);
  }
  const step = steps[0]!;
  if (step.kind !== "read" || step.authorization !== "verified_seller" || step.idempotency !== "read_only") {
    throw new Error(`Candidate replay seller customer reads reject a frozen tool contract without verified-seller read authorization for decision ${turn.decisionId}.`);
  }
}

function assertFrozenPlanIsVerifiedSellerWorkspaceStatusRead(turn: ConversationReplayEnvelope): void {
  const steps = array(turn.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== "get_seller_workspace_status") {
    throw new Error(`Candidate replay seller workspace status requires exactly one frozen get_seller_workspace_status step for decision ${turn.decisionId}.`);
  }
  const step = steps[0]!;
  if (step.kind !== "read" || step.authorization !== "verified_seller" || step.idempotency !== "read_only") {
    throw new Error(`Candidate replay seller workspace status rejects a frozen tool contract without verified-seller read authorization for decision ${turn.decisionId}.`);
  }
}

function assertFrozenPlanIsVerifiedSellerProductRead(turn: ConversationReplayEnvelope, requiredTool: "list_seller_catalogue" | "get_seller_product_draft"): void {
  const steps = array(turn.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  if (steps.length !== 1 || string(steps[0]?.tool) !== requiredTool) {
    throw new Error(`Candidate replay seller product reads require exactly one frozen ${requiredTool} step for decision ${turn.decisionId}.`);
  }
  const step = steps[0]!;
  if (step.kind !== "read" || step.authorization !== "verified_seller" || step.idempotency !== "read_only") {
    throw new Error(`Candidate replay seller product reads reject a frozen tool contract without verified-seller read authorization for decision ${turn.decisionId}.`);
  }
}

function assertPublicReadOnlyTools(tools: NonNullable<ConversationPlan["requiredTools"]>, decisionId: string, scope: string): void {
  for (const tool of tools) {
    const definition = CONVERSATION_TOOL_REGISTRY[tool];
    if (definition.kind !== "read" || definition.authorization !== "public") {
      throw new Error(`Candidate replay ${scope} does not execute ${definition.authorization} ${definition.kind} tool ${tool} for decision ${decisionId}.`);
    }
  }
}

function assertFrozenPlanIsPublicReadOnly(turn: ConversationReplayEnvelope, scope: string): void {
  const steps = array(turn.tools.compiledPlan).map((value) => record(value, "compiled tool step"));
  for (const step of steps) {
    const tool = string(step.tool);
    if (!tool || !(tool in CONVERSATION_TOOL_REGISTRY)) {
      throw new Error(`Candidate replay ${scope} found an unknown frozen tool for decision ${turn.decisionId}.`);
    }
    const definition = CONVERSATION_TOOL_REGISTRY[tool as keyof typeof CONVERSATION_TOOL_REGISTRY];
    if (definition.kind !== "read" || definition.authorization !== "public") {
      throw new Error(`Candidate replay ${scope} rejects authenticated or action-bearing trace ${tool} for decision ${turn.decisionId}.`);
    }
  }
}

function replayPurpose(turn: ConversationReplayEnvelope): string | undefined {
  return string(record(turn.response.composition, "grounded response composition").purpose);
}

function replaySurface(turn: ConversationReplayEnvelope): string | undefined {
  return string(record(turn.response.composition, "grounded response composition").surface);
}

function executeFrozenReadPlan(
  production: ConversationReplayEnvelope,
  requiredTools: NonNullable<ConversationPlan["requiredTools"]>,
  searchQuery: string | undefined,
  groupDealQuery?: string,
): {
  plan: ReturnType<typeof compileConversationToolPlan>;
  results: ConversationToolExecution[];
  executed: NonNullable<ConversationPlan["requiredTools"]>;
  reused: number;
} {
  const plan = compileConversationToolPlan(requiredTools);
  if (plan.some((step) => step.kind !== "read")) {
    throw new Error(`Candidate replay does not execute action tools for decision ${production.decisionId}.`);
  }
  const productionTrace = record(production.tools.trace, "tool trace");
  const productionResults = array(productionTrace.results)
    .map((value) => record(value, "tool execution") as unknown as ConversationToolExecution);
  const results: ConversationToolExecution[] = [];
  let reused = 0;

  for (const step of plan) {
    const failedDependency = step.dependencies.find((dependency) => results.find((result) => result.tool === dependency)?.status === "blocked");
    if (failedDependency) {
      results.push({ tool: step.tool, status: "blocked", blocker: `dependency_failed:${failedDependency}` });
      continue;
    }
    const frozen = productionResults.find((result) => result.tool === step.tool);
    if (!frozen) {
      results.push({ tool: step.tool, status: "blocked", blocker: "frozen_tool_fact_unavailable" });
      continue;
    }
    if (step.tool === "search_products" && frozen.status === "executed") {
      const captured = searchResult(frozen);
      if (!captured || captured.query !== searchQuery) {
        results.push({ tool: step.tool, status: "blocked", blocker: "frozen_tool_input_mismatch" });
        continue;
      }
    }
    if (step.tool === "search_active_group_deals" && frozen.status === "executed") {
      const captured = groupDealResult(frozen);
      if (!captured || captured.query !== groupDealQuery) {
        results.push({ tool: step.tool, status: "blocked", blocker: "frozen_tool_input_mismatch" });
        continue;
      }
    }
    results.push(structuredClone(frozen));
    reused += 1;
  }
  return {
    plan,
    results,
    executed: results.filter((result) => result.status === "executed").map((result) => result.tool),
    reused,
  };
}

function composeCandidateResponse(input: {
  production: ConversationReplayEnvelope;
  plan: ConversationPlan;
  policyNotice?: string;
  acceptedSemanticDelta?: ConversationPlan["semanticDelta"];
  searchQuery?: string;
  executions: ConversationToolExecution[];
}): { state: string; response: GroundedBuyerDiscoveryResponse } {
  if (conversationPlanNeedsClarification(input.plan)) {
    const productionComposition = record(input.production.response.composition, "grounded response composition");
    const plannedQuestion = input.plan.clarificationQuestion.trim().replace(/\s+/g, " ");
    // Replay cannot call the grounding check, so a candidate's question is asked only when it is the question
    // production asked, or the exact question production's frozen check approved. Any other question has no verdict
    // here and fails closed to Neo's own fallback, as an unavailable check does live: the recorded one, or for turns
    // with no recorded check (Neo's own question, or recordings made before the check) the default question.
    const frozenCheck = record(input.production.tools.trace, "tool trace").clarificationCheck as { approved?: unknown; question?: unknown; fallback?: unknown } | undefined;
    const approvedOffline = plannedQuestion === productionComposition.body
      || (frozenCheck?.approved === true && typeof frozenCheck.question === "string" && plannedQuestion === frozenCheck.question.trim().replace(/\s+/g, " "));
    const question = plannedQuestion && approvedOffline
      ? plannedQuestion
      : typeof frozenCheck?.fallback === "string" ? frozenCheck.fallback : "What would you like to buy? Choose a category or type a product.";
    return {
      state: "buyer_discovery_search",
      response: composeGroundedBuyerDiscoveryResponse({
        purpose: "clarification",
        question,
        offersCategoryChoices: productionComposition.surface === "category_list",
      }),
    };
  }

  const execution = input.executions.find((result) => result.tool === "search_products");
  const search = searchResult(execution);
  if (!search) {
    return {
      state: "buyer_discovery_tool_unavailable",
      response: composeGroundedBuyerDiscoveryResponse({
        purpose: "tool_unavailable",
        tool: "search_products",
        blocker: execution?.blocker ?? (execution?.status === "executed" ? "search_tool_result_invalid" : "search_tool_not_executed"),
        query: input.searchQuery,
      }),
    };
  }
  const productionComposition = record(input.production.response.composition, "grounded response composition");
  const matches = search.matches.map((match) => ({
    productId: match.productId,
    variantId: match.variantId,
    title: match.title,
    price: match.price,
    availableForSale: match.availableForSale,
  }));
  return {
    state: matches.length > 0 ? "buyer_discovery_results" : "buyer_discovery_no_results",
    response: composeGroundedBuyerDiscoveryResponse({
      purpose: matches.length > 0 ? "catalogue_results" : "catalogue_no_results",
      query: search.query,
      matches,
      semanticDelta: input.acceptedSemanticDelta,
      policyNotice: input.policyNotice,
      nativeCatalogue: productionComposition.surface === "product_list",
      // Whether anything was listed to browse is read live, not frozen; the recorded surface carries it.
      browseAvailable: productionComposition.surface !== "text",
      deliveryQuoteBlocked: input.executions.some((result) => result.tool === "get_delivery_options" && result.status === "blocked"),
    }),
  };
}

function previousBuyerDiscoveryOutcome(
  previous: ConversationReplayEnvelope | undefined,
  currentPlan: ConversationPlan,
): BuyerDiscoveryOutcomeContext | undefined {
  if (!previous) return undefined;
  const search = searchResult(toolExecutions(previous).find((result) => result.tool === "search_products"));
  if (!search) return undefined;
  const state = commerceState(previous.decision.nextState, "previous outcome state");
  return {
    id: currentPlan.semanticDelta?.reference?.outcomeId ?? previous.messageEventId,
    type: search.matches.length > 0 ? "results" : "no_results",
    canonicalQuery: search.query,
    messageEventId: previous.messageEventId,
    constraints: {
      ...(state.buyer.productQuery === undefined ? {} : { product: state.buyer.productQuery }),
      ...(state.buyer.size === undefined ? {} : { size: state.buyer.size }),
      ...(state.buyer.colour === undefined ? {} : { colour: state.buyer.colour }),
      ...(state.buyer.quantity === undefined ? {} : { quantity: state.buyer.quantity }),
      ...(state.buyer.minimumPriceNaira === undefined ? {} : { minimum_price_naira: state.buyer.minimumPriceNaira }),
      ...(state.buyer.maximumPriceNaira === undefined ? {} : { maximum_price_naira: state.buyer.maximumPriceNaira }),
      ...(state.buyer.location === undefined ? {} : { location: state.buyer.location }),
      ...(state.buyer.deliveryTiming === undefined ? {} : { delivery_timing: state.buyer.deliveryTiming }),
    },
  };
}

function toolExecutions(turn: ConversationReplayEnvelope): ConversationToolExecution[] {
  const trace = record(turn.tools.trace, "tool trace");
  return array(trace.results).map((value) => record(value, "tool execution") as unknown as ConversationToolExecution);
}

function requireBuyerActionReplayBinding(
  production: ConversationReplayEnvelope,
  actorUserId: string,
  actionBindingVerificationKey?: string,
): void {
  const evidence = conversationBuyerActionReplayEvidence(toolExecutions(production));
  const actionBinding = production.tools.actionBinding;
  const actionTools = evidence.map((execution) => execution.tool).join(",");
  if (!actionBindingVerificationKey || evidence.length === 0 || !actionBinding
    || !verifyConversationActionReplayBinding(actionBinding, evidence, actionBindingVerificationKey)
    || actionBinding.tool !== "buyer_action_set"
    || actionBinding.decisionId !== production.decisionId
    || actionBinding.messageEventId !== production.messageEventId
    || actionBinding.chatSessionId !== production.chatSessionId
    || actionBinding.sessionUserId !== actorUserId
    || actionBinding.actorUserId !== actorUserId
    || actionBinding.subjectType !== "user"
    || actionBinding.subjectId !== actorUserId
    || actionBinding.idempotencyKey !== `buyer-action-set:${production.decisionId}`
    || actionBinding.resultIdentity !== production.decisionId
    || actionBinding.resultStatus !== "completed"
    || actionBinding.resultReference !== actionTools) {
    throw new Error(`Candidate replay requires independently attested buyer action evidence for decision ${production.decisionId}.`);
  }
}

function searchResult(execution: ConversationToolExecution | undefined): { query: string; matches: CatalogueToolFact[] } | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "search result");
  const query = string(result.query);
  if (!query) return undefined;
  const matches = array(result.matches).map((value) => record(value, "catalogue match"));
  if (matches.some((match) => !string(match.productId)
    || !string(match.variantId)
    || !string(match.title)
    || typeof match.price !== "number"
    || typeof match.availableForSale !== "number")) return undefined;
  return { query, matches: matches as unknown as CatalogueToolFact[] };
}

function groupDealResult(execution: ConversationToolExecution | undefined): { query: string; deals: GroupDealToolFact[] } | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "group-deal search result");
  const query = string(result.query);
  if (!query) return undefined;
  const deals = array(result.deals).map((value) => record(value, "group-deal match"));
  if (deals.some((deal) => !string(deal.dealId)
    || !string(deal.code)
    || !string(deal.title)
    || typeof deal.regularPrice !== "number"
    || typeof deal.discountedPrice !== "number"
    || !string(deal.currency)
    || typeof deal.remainingToSuccess !== "number"
    || !string(deal.deadlineAt)
    || !string(deal.status)
    || !string(deal.productId)
    || !string(deal.variantId)
    || typeof deal.availableForSale !== "number"
    || !string(deal.storeId)
    || !string(deal.storeName)
    || !string(deal.merchantId)
    || !string(deal.merchantName)
    || !string(deal.merchantVerificationStatus))) return undefined;
  return { query, deals: deals as unknown as GroupDealToolFact[] };
}

function orderStatusResult(execution: ConversationToolExecution | undefined): OrderStatusToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "order status result");
  const authorization = record(result.authorization, "order status authorization");
  const trackingEvents = Array.isArray(result.trackingEvents)
    ? result.trackingEvents.map((value) => record(value, "order tracking event")).map((event) => ({
        status: string(event.status) ?? "",
        description: string(event.description) ?? "",
        location: string(event.location),
        occurredAt: string(event.occurredAt) ?? "",
      })).filter((event) => event.status && event.description && event.occurredAt)
    : [];
  const parsed: OrderStatusToolFact = {
    authorization: {
      kind: authorization.kind as "verified_buyer",
      actorUserId: string(authorization.actorUserId) ?? "",
      subjectBuyerId: string(authorization.subjectBuyerId) ?? "",
    },
    orderId: string(result.orderId) ?? "",
    orderNumber: string(result.orderNumber) ?? "",
    itemTitle: string(result.itemTitle) ?? "",
    total: result.total as number,
    currency: string(result.currency) ?? "",
    orderStatus: string(result.orderStatus) ?? "",
    paymentId: string(result.paymentId),
    paymentStatus: string(result.paymentStatus),
    shipmentId: string(result.shipmentId),
    shipmentStatus: string(result.shipmentStatus),
    shipmentTrackingNumber: string(result.shipmentTrackingNumber),
    trackingEvents,
  };
  if (parsed.authorization.kind !== "verified_buyer"
    || !parsed.authorization.actorUserId
    || parsed.authorization.actorUserId !== parsed.authorization.subjectBuyerId
    || !parsed.orderId
    || !parsed.orderNumber
    || !parsed.itemTitle
    || typeof parsed.total !== "number"
    || !Number.isSafeInteger(parsed.total)
    || parsed.total < 0
    || !parsed.currency
    || !parsed.orderStatus) {
    throw new Error("Candidate replay buyer order tracking rejects invalid or unbound authorization evidence.");
  }
  return parsed;
}

function sellerWorkspaceStatusResult(execution: ConversationToolExecution | undefined): SellerWorkspaceStatusToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "seller workspace status result");
  const authorization = sellerOrderAuthorization(result.authorization);
  const merchantStatuses = ["draft", "active", "paused", "suspended"] as const;
  const storeStatuses = ["draft", "active", "paused", "suspended"] as const;
  const verificationStatuses = ["unverified", "pending", "verified", "rejected", "suspended"] as const;
  const reasons = ["verification_available", "verification_pending", "already_verified", "workspace_inactive", "verification_suspended"] as const;
  const merchantStatus = requiredString(result.merchantStatus, "seller workspace merchant status");
  const storeStatus = requiredString(result.storeStatus, "seller workspace store status");
  const verificationStatus = requiredString(result.verificationStatus, "seller workspace verification status");
  const protectedValue = record(result.protectedNextStep, "seller workspace protected next step");
  const available = protectedValue.available;
  const destination = string(protectedValue.destination);
  const reason = requiredString(protectedValue.reason, "seller workspace protected next-step reason");
  if (!merchantStatuses.includes(merchantStatus as typeof merchantStatuses[number])
    || !storeStatuses.includes(storeStatus as typeof storeStatuses[number])
    || !verificationStatuses.includes(verificationStatus as typeof verificationStatuses[number])
    || typeof available !== "boolean"
    || !reasons.includes(reason as typeof reasons[number])
    || (destination !== undefined && destination !== "/seller/payout-verification")) {
    throw new Error("Candidate replay seller workspace status rejects invalid persisted status evidence.");
  }
  const fact: SellerWorkspaceStatusToolFact = {
    authorization,
    merchantId: requiredString(result.merchantId, "seller workspace merchant id"),
    merchantName: requiredString(result.merchantName, "seller workspace merchant name"),
    merchantStatus: merchantStatus as SellerWorkspaceStatusToolFact["merchantStatus"],
    verificationStatus: verificationStatus as SellerWorkspaceStatusToolFact["verificationStatus"],
    storeId: requiredString(result.storeId, "seller workspace store id"),
    storeName: requiredString(result.storeName, "seller workspace store name"),
    storeStatus: storeStatus as SellerWorkspaceStatusToolFact["storeStatus"],
    protectedNextStep: {
      available,
      ...(destination ? { destination } : {}),
      reason: reason as SellerWorkspaceStatusToolFact["protectedNextStep"]["reason"],
    },
  };
  if (fact.authorization.merchantId !== fact.merchantId) {
    throw new Error("Candidate replay seller workspace status rejects merchant authorization mismatch.");
  }
  return fact;
}

function sellerCatalogueResult(execution: ConversationToolExecution | undefined): SellerCatalogueListToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "seller catalogue result");
  const authorization = sellerOrderAuthorization(result.authorization);
  const merchantId = requiredString(result.merchantId, "seller catalogue merchant id");
  const storeValue = record(result.store, "seller catalogue store");
  const storeStatus = requiredString(storeValue.status, "seller catalogue store status");
  if (!["draft", "active", "paused", "suspended"].includes(storeStatus)) throw new Error("Candidate replay seller catalogue rejects an invalid store status.");
  const summaryValue = record(result.summary, "seller catalogue summary");
  const items = array(result.items).map((value) => sellerCatalogueItem(record(value, "seller catalogue item")));
  const fact: SellerCatalogueListToolFact = {
    authorization,
    merchantId,
    store: { id: requiredString(storeValue.id, "seller catalogue store id"), name: requiredString(storeValue.name, "seller catalogue store name"), status: storeStatus as SellerCatalogueListToolFact["store"]["status"] },
    summary: {
      totalProducts: safeNonNegativeInteger(summaryValue.totalProducts, "seller catalogue total products"),
      publishedProducts: safeNonNegativeInteger(summaryValue.publishedProducts, "seller catalogue published products"),
      activeVariants: safeNonNegativeInteger(summaryValue.activeVariants, "seller catalogue active variants"),
      availableForSale: safeNonNegativeInteger(summaryValue.availableForSale, "seller catalogue available for sale"),
    },
    items,
  };
  if (authorization.merchantId !== merchantId || fact.summary.totalProducts !== items.length) {
    throw new Error("Candidate replay seller catalogue rejects merchant or summary mismatch.");
  }
  return fact;
}

function sellerCatalogueItem(value: Record<string, unknown>): SellerCatalogueItemToolFact {
  const productStatus = requiredString(value.status, "seller catalogue product status");
  if (!["draft", "published", "hidden", "out_of_stock"].includes(productStatus)) throw new Error("Candidate replay seller catalogue rejects an invalid product status.");
  const variants = array(value.variants).map((variantValue) => {
    const variant = record(variantValue, "seller catalogue variant");
    const status = requiredString(variant.status, "seller catalogue variant status");
    if (!["active", "inactive", "out_of_stock"].includes(status)) throw new Error("Candidate replay seller catalogue rejects an invalid variant status.");
    return {
      variantId: requiredString(variant.variantId, "seller catalogue variant id"),
      name: requiredString(variant.name, "seller catalogue variant name"),
      sku: requiredString(variant.sku, "seller catalogue variant sku"),
      price: safeNonNegativeInteger(variant.price, "seller catalogue variant price"),
      status: status as SellerCatalogueItemToolFact["variants"][number]["status"],
      quantityAvailable: safeNonNegativeInteger(variant.quantityAvailable, "seller catalogue quantity available"),
      reservedQuantity: safeNonNegativeInteger(variant.reservedQuantity, "seller catalogue reserved quantity"),
      availableForSale: safeNonNegativeInteger(variant.availableForSale, "seller catalogue variant available for sale"),
    };
  });
  const item: SellerCatalogueItemToolFact = {
    productId: requiredString(value.productId, "seller catalogue product id"),
    title: requiredString(value.title, "seller catalogue product title"),
    status: productStatus as SellerCatalogueItemToolFact["status"],
    basePrice: safeNonNegativeInteger(value.basePrice, "seller catalogue base price"),
    currency: requiredString(value.currency, "seller catalogue currency"),
    availableForSale: safeNonNegativeInteger(value.availableForSale, "seller catalogue product available for sale"),
    variants,
  };
  if (item.availableForSale !== variants.reduce((sum, variant) => sum + variant.availableForSale, 0)) throw new Error("Candidate replay seller catalogue rejects inconsistent availability.");
  return item;
}

function sellerProductDraftResult(execution: ConversationToolExecution | undefined): SellerProductDraftToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "seller product draft result");
  const authorization = sellerOrderAuthorization(result.authorization);
  const merchantId = requiredString(result.merchantId, "seller product draft merchant id");
  const storeValue = record(result.store, "seller product draft store");
  const storeStatus = requiredString(storeValue.status, "seller product draft store status");
  const listingState = requiredString(result.listingState, "seller product draft listing state");
  const draftValue = record(result.draft, "seller product draft checkpoint");
  const step = requiredString(draftValue.step, "seller product draft step");
  if (!["draft", "active", "paused", "suspended"].includes(storeStatus)
    || (listingState !== "collecting_details" && listingState !== "ready_for_confirmation")
    || (step !== "details" && step !== "confirm")
    || (listingState === "ready_for_confirmation" && step !== "confirm")
    || (listingState === "collecting_details" && step !== "details")) {
    throw new Error("Candidate replay seller product draft rejects invalid checkpoint state.");
  }
  const draft: SellerProductDraftToolFact["draft"] = {
    step,
    ...(string(draftValue.checkpointId) ? { checkpointId: string(draftValue.checkpointId) } : {}),
    ...(string(draftValue.publishConfirmationFor) ? { publishConfirmationFor: string(draftValue.publishConfirmationFor) } : {}),
    ...(string(draftValue.title) ? { title: string(draftValue.title) } : {}),
    ...(string(draftValue.category) ? { category: string(draftValue.category) } : {}),
    ...(string(draftValue.description) ? { description: string(draftValue.description) } : {}),
    ...(draftValue.price !== undefined ? { price: safeNonNegativeInteger(draftValue.price, "seller product draft price") } : {}),
    ...(draftValue.stock !== undefined ? { stock: safeNonNegativeInteger(draftValue.stock, "seller product draft stock") } : {}),
    ...(string(draftValue.imageUrl) ? { imageUrl: string(draftValue.imageUrl) } : {}),
    ...(string(draftValue.pendingImageUrl) ? { pendingImageUrl: string(draftValue.pendingImageUrl) } : {}),
  };
  const fact: SellerProductDraftToolFact = {
    authorization,
    merchantId,
    store: { id: requiredString(storeValue.id, "seller product draft store id"), name: requiredString(storeValue.name, "seller product draft store name"), status: storeStatus as SellerProductDraftToolFact["store"]["status"] },
    listingState: listingState as SellerProductDraftToolFact["listingState"],
    ...(string(result.persistedProductId) ? { persistedProductId: string(result.persistedProductId) } : {}),
    ...(string(result.persistedVariantId) ? { persistedVariantId: string(result.persistedVariantId) } : {}),
    draft,
  };
  if (authorization.merchantId !== merchantId
    || (listingState === "ready_for_confirmation" && (!draft.title?.trim() || !draft.category?.trim() || !draft.description?.trim() || draft.price === undefined || draft.stock === undefined))
    || (draft.publishConfirmationFor !== undefined && !draft.publishConfirmationFor.trim())) {
    throw new Error("Candidate replay seller product draft rejects incomplete owner-bound checkpoint evidence.");
  }
  return fact;
}

function sellerPayoutSummaryResult(execution: ConversationToolExecution | undefined): SellerPayoutSummaryToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "seller payout summary result");
  const authorizationValue = record(result.authorization, "seller payout authorization");
  const authorization = {
    kind: authorizationValue.kind as "verified_seller",
    actorUserId: string(authorizationValue.actorUserId) ?? "",
    merchantOwnerUserId: string(authorizationValue.merchantOwnerUserId) ?? "",
    merchantId: string(authorizationValue.merchantId) ?? "",
  };
  if (authorization.kind !== "verified_seller"
    || !authorization.actorUserId
    || authorization.actorUserId !== authorization.merchantOwnerUserId
    || !authorization.merchantId) {
    throw new Error("Candidate replay seller payout reads reject invalid or unbound authorization evidence.");
  }
  const allowedStatuses = ["pending", "eligible", "held", "processing", "paid", "failed"] as const;
  const totalsValue = record(result.totals, "seller payout totals");
  const totals: SellerPayoutSummaryToolFact["totals"] = {};
  for (const status of allowedStatuses) {
    const amount = totalsValue[status];
    if (amount === undefined) continue;
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) {
      throw new Error("Candidate replay seller payout reads reject invalid ledger totals.");
    }
    totals[status] = amount;
  }
  if (Object.keys(totalsValue).some((status) => !allowedStatuses.includes(status as typeof allowedStatuses[number]))) {
    throw new Error("Candidate replay seller payout reads reject unknown ledger statuses.");
  }
  const eligibilityStatus = string(result.eligibilityStatus);
  const readiness = string(result.readiness);
  const protectedDestination = string(result.protectedDestination);
  const fact: SellerPayoutSummaryToolFact = {
    authorization,
    currency: result.currency as "NGN",
    itemCount: result.itemCount as number,
    totals,
    heldBalance: result.heldBalance as number,
    availableBalance: result.availableBalance as number,
    eligibilityStatus: eligibilityStatus as SellerPayoutSummaryToolFact["eligibilityStatus"],
    eligibilityReason: string(result.eligibilityReason) ?? "",
    ...(string(result.coolingUntil) ? { coolingUntil: string(result.coolingUntil) } : {}),
    ...(result.latestTransfer ? {
      latestTransfer: (() => {
        const latest = record(result.latestTransfer, "seller latest payout transfer");
        const status = requiredString(latest.status, "seller latest payout transfer status");
        if (!["submitted", "checking", "paid", "failed", "reversed"].includes(status)) throw new Error("Candidate replay seller payout reads reject an invalid latest transfer status.");
        return {
          attemptId: requiredString(latest.attemptId, "seller latest payout transfer attempt id"),
          amount: safeNonNegativeInteger(latest.amount, "seller latest payout transfer amount"),
          status: status as NonNullable<SellerPayoutSummaryToolFact["latestTransfer"]>["status"],
          updatedAt: requiredString(latest.updatedAt, "seller latest payout transfer updated at"),
        };
      })(),
    } : {}),
    readiness: readiness as SellerPayoutSummaryToolFact["readiness"],
    protectedDestination: protectedDestination as SellerPayoutSummaryToolFact["protectedDestination"],
  };
  const amounts = [fact.itemCount, fact.heldBalance, fact.availableBalance, ...(fact.latestTransfer ? [fact.latestTransfer.amount] : [])];
  const eligibilityStatuses = ["not_started", "ineligible", "pending_review", "cooling", "eligible", "rejected", "revoked"];
  const readinessValues = ["verification_required", "no_released_balance", "protected_review_required"];
  if (fact.currency !== "NGN"
    || amounts.some((amount) => typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0)
    || !eligibilityStatuses.includes(fact.eligibilityStatus)
    || !fact.eligibilityReason
    || !readinessValues.includes(fact.readiness)
    || (fact.protectedDestination !== "/seller/payout-verification" && fact.protectedDestination !== "/seller/payouts")) {
    throw new Error("Candidate replay seller payout reads reject invalid persisted payout evidence.");
  }
  return fact;
}

function sellerOrderListResult(execution: ConversationToolExecution | undefined): SellerOrderListToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "seller order list result");
  const authorization = sellerOrderAuthorization(result.authorization);
  const orders = array(result.orders).map((value) => sellerOrderSummary(record(value, "seller order summary")));
  return { authorization, orders };
}

function sellerCustomerListResult(execution: ConversationToolExecution | undefined): SellerCustomerListToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "seller customer list result");
  const authorization = sellerOrderAuthorization(result.authorization);
  const customers = array(result.customers).map((value) => sellerCustomerSummary(record(value, "seller customer summary")));
  return { authorization, customers };
}

function sellerCustomerDetailResult(execution: ConversationToolExecution | undefined): SellerCustomerDetailToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "seller customer detail result");
  const authorization = sellerOrderAuthorization(result.authorization);
  const summary = sellerCustomerSummary(result);
  const buyerPhoneNumber = requiredString(result.buyerPhoneNumber, "seller customer buyer phone");
  const confirmedOrders = safeNonNegativeInteger(result.confirmedOrders, "seller customer confirmed orders");
  const latestOrderValue = result.latestOrder === undefined ? undefined : record(result.latestOrder, "seller customer latest order");
  return {
    authorization,
    ...summary,
    buyerPhoneNumber,
    confirmedOrders,
    ...(latestOrderValue ? { latestOrder: {
      orderId: requiredString(latestOrderValue.orderId, "seller customer latest order id"),
      orderNumber: requiredString(latestOrderValue.orderNumber, "seller customer latest order number"),
      orderStatus: requiredString(latestOrderValue.orderStatus, "seller customer latest order status"),
    } } : {}),
  };
}

function sellerCustomerSummary(value: Record<string, unknown>): SellerCustomerSummaryToolFact {
  const allowedSegments = ["unpaid", "repeat", "inactive"] as const;
  const segments = array(value.segments).map((segment) => requiredString(segment, "seller customer segment"));
  if (segments.some((segment) => !allowedSegments.includes(segment as typeof allowedSegments[number])) || new Set(segments).size !== segments.length) {
    throw new Error("Candidate replay seller customer reads reject invalid customer segments.");
  }
  const lastOrderAt = requiredString(value.lastOrderAt, "seller customer last order timestamp");
  if (!Number.isFinite(Date.parse(lastOrderAt))) throw new Error("Candidate replay seller customer reads reject an invalid last-order timestamp.");
  return {
    buyerId: requiredString(value.buyerId, "seller customer buyer id"),
    displayName: requiredString(value.displayName, "seller customer display name"),
    totalOrders: safeNonNegativeInteger(value.totalOrders, "seller customer total orders"),
    totalSpent: safeNonNegativeInteger(value.totalSpent, "seller customer total spent"),
    unpaidOrders: safeNonNegativeInteger(value.unpaidOrders, "seller customer unpaid orders"),
    segments: segments as SellerCustomerSummaryToolFact["segments"],
    lastOrderAt,
  };
}

function sellerOrderDetailResult(execution: ConversationToolExecution | undefined): SellerOrderDetailToolFact | undefined {
  if (execution?.status !== "executed") return undefined;
  const result = record(execution.result, "seller order detail result");
  const authorization = sellerOrderAuthorization(result.authorization);
  const summary = sellerOrderSummary(result);
  const buyerPhoneNumber = requiredString(result.buyerPhoneNumber, "seller order buyer phone");
  const quoteValue = result.deliveryQuote === undefined ? undefined : record(result.deliveryQuote, "seller order delivery quote");
  const deliveryQuote = quoteValue ? {
    fee: quoteValue.fee as number,
    currency: requiredString(quoteValue.currency, "seller order quote currency"),
    promisedDeliveryWindow: requiredString(quoteValue.promisedDeliveryWindow, "seller order quote window"),
    expiresAt: requiredString(quoteValue.expiresAt, "seller order quote expiry"),
  } : undefined;
  if (deliveryQuote && (typeof deliveryQuote.fee !== "number" || !Number.isSafeInteger(deliveryQuote.fee) || deliveryQuote.fee < 0)) {
    throw new Error("Candidate replay seller order detail rejects an invalid delivery quote.");
  }
  return {
    ...summary,
    authorization,
    buyerPhoneNumber,
    paymentStatus: string(result.paymentStatus),
    shipmentId: string(result.shipmentId),
    shipmentStatus: string(result.shipmentStatus),
    shipmentTrackingNumber: string(result.shipmentTrackingNumber),
    deliveryQuote,
  };
}

function sellerOrderAuthorization(value: unknown): SellerOrderListToolFact["authorization"] {
  const authorization = record(value, "seller order authorization");
  const parsed = {
    kind: authorization.kind as "verified_seller",
    actorUserId: string(authorization.actorUserId) ?? "",
    merchantOwnerUserId: string(authorization.merchantOwnerUserId) ?? "",
    merchantId: string(authorization.merchantId) ?? "",
  };
  if (parsed.kind !== "verified_seller" || !parsed.actorUserId
    || parsed.actorUserId !== parsed.merchantOwnerUserId || !parsed.merchantId) {
    throw new Error("Candidate replay seller order reads reject invalid or unbound authorization evidence.");
  }
  return parsed;
}

function sellerOrderSummary(value: Record<string, unknown>): SellerOrderListToolFact["orders"][number] {
  const parsed = {
    orderId: string(value.orderId) ?? "",
    orderNumber: string(value.orderNumber) ?? "",
    itemTitle: string(value.itemTitle) ?? "",
    total: value.total as number,
    currency: string(value.currency) ?? "",
    orderStatus: string(value.orderStatus) ?? "",
    nextAction: string(value.nextAction),
    nextActionLabel: string(value.nextActionLabel),
  };
  if (!parsed.orderId || !parsed.orderNumber || !parsed.itemTitle
    || typeof parsed.total !== "number" || !Number.isSafeInteger(parsed.total) || parsed.total < 0
    || !parsed.currency || !parsed.orderStatus) {
    throw new Error("Candidate replay seller order reads reject an invalid frozen order fact.");
  }
  return parsed;
}

function sellerOrderReplayDetailBody(fact: SellerOrderDetailToolFact): string {
  return [
    `${fact.orderNumber}: ${fact.itemTitle} · ${formatNaira(fact.total)}.`,
    `Buyer: ${fact.buyerPhoneNumber}. Status: ${statusLabel(fact.orderStatus)}.`,
    `Payment: ${fact.paymentStatus ? statusLabel(fact.paymentStatus) : "No payment yet"}. Shipment: ${fact.shipmentTrackingNumber ?? (fact.shipmentStatus ? statusLabel(fact.shipmentStatus) : "Not requested")}.`,
    fact.deliveryQuote ? `Delivery quote: ${formatNaira(fact.deliveryQuote.fee)} · ${fact.deliveryQuote.promisedDeliveryWindow}.` : undefined,
    fact.nextActionLabel ? `Next action: ${fact.nextActionLabel}.` : "No seller action is available for this order right now.",
  ].filter(Boolean).join("\n");
}

function sellerCustomerReplayDetailBody(fact: SellerCustomerDetailToolFact): string {
  return [
    `${fact.displayName}: ${fact.totalOrders} ${fact.totalOrders === 1 ? "order" : "orders"} · ${formatNaira(fact.totalSpent)}.`,
    `Buyer: ${fact.buyerPhoneNumber}. Segments: ${fact.segments.length ? fact.segments.map(statusLabel).join(", ") : "Recent"}. Unpaid: ${fact.unpaidOrders}.`,
    fact.latestOrder ? `Latest order: ${fact.latestOrder.orderNumber} · ${statusLabel(fact.latestOrder.orderStatus)}.` : undefined,
    "This read did not create a buyer chat session or send a follow-up message.",
  ].filter(Boolean).join("\n");
}

function orderTrackingReplayBody(fact: OrderStatusToolFact): string {
  const milestones = fact.trackingEvents.slice(-3).reverse().map((event) => {
    const occurredAt = new Date(event.occurredAt);
    const when = Number.isNaN(occurredAt.valueOf())
      ? ""
      : occurredAt.toLocaleString("en-NG", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Africa/Lagos" });
    const description = event.description.length > 100 ? `${event.description.slice(0, 99)}…` : event.description;
    const location = event.location && event.location.length > 40 ? `${event.location.slice(0, 39)}…` : event.location;
    return `• ${description || statusLabel(event.status)}${location ? ` · ${location}` : ""}${when ? ` · ${when}` : ""}`;
  });
  return [
    `${fact.itemTitle} · ${fact.orderNumber}`,
    `Order: ${statusLabel(fact.orderStatus)}. Payment: ${statusLabel(fact.paymentStatus ?? "not_started")}.`,
    fact.shipmentStatus ? `Delivery: ${statusLabel(fact.shipmentStatus)}${fact.shipmentTrackingNumber ? ` · ${fact.shipmentTrackingNumber}` : ""}.` : "Delivery: not booked yet.",
    milestones.length ? "Recent delivery updates:" : undefined,
    ...milestones,
  ].filter(Boolean).join("\n");
}

function statusLabel(value: string): string {
  if (value === "awaiting_payment" || value === "payment_pending") return "Awaiting payment";
  const normalized = value.replaceAll("_", " ");
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function normalizeReplayReference(value: string): string {
  return value.trim().toUpperCase();
}

function groupDealReplayBody(deal: GroupDealToolFact): string {
  const storeName = /^WhatsApp Shop \d{4}$/i.test(deal.storeName) ? "Seller on Neo" : deal.storeName;
  const shop = deal.merchantVerificationStatus === "verified" ? `✓ ${storeName}` : storeName;
  const remaining = `${deal.remainingToSuccess} more ${deal.remainingToSuccess === 1 ? "buyer is" : "buyers are"} needed.`;
  const deadline = new Date(deal.deadlineAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" });
  return `${deal.title} from ${shop}: group price ${formatNaira(deal.discountedPrice)} (regular ${formatNaira(deal.regularPrice)}). ${remaining} Ends ${deadline}.`;
}

function deliveryMessage(response: GroundedBuyerDiscoveryResponse): NonNullable<ConversationReplayEnvelope["response"]["message"]> {
  return {
    messageType: response.surface === "text" ? "text" : response.surface === "image" ? "image" : response.surface === "flow" ? "flow" : "interactive",
    body: response.body,
    hasMedia: response.surface === "image",
  };
}

function selectedProductFact(selected: CatalogueToolFact): GroundedResponseFact {
  if (!selected.storeId) throw new Error("Candidate replay direct selection requires a frozen store ID.");
  return {
    source: "session",
    sourceId: "result_selection",
    kind: "selected_product",
    value: {
      productId: selected.productId,
      variantId: selected.variantId,
      title: selected.title,
      price: selected.price,
      availableForSale: selected.availableForSale,
      merchantId: selected.merchantId,
      storeId: selected.storeId,
    },
  };
}

type SelectedProductReplayFact = {
  productId: string;
  variantId: string;
  title: string;
  price: number;
  availableForSale: number;
  merchantId: string;
  storeId: string;
};

function selectedProductReplayFact(turn: ConversationReplayEnvelope): SelectedProductReplayFact | undefined {
  const composition = record(turn.response.composition, "selected-product composition");
  const facts = array(composition.groundedFacts).map((value) => record(value, "grounded response fact"));
  const fact = facts.find((candidate) => candidate.kind === "selected_product");
  if (!fact || fact.source !== "session") return undefined;
  const value = record(fact.value, "selected-product fact");
  const parsed = {
    productId: string(value.productId),
    variantId: string(value.variantId),
    title: string(value.title),
    price: value.price,
    availableForSale: value.availableForSale,
    merchantId: string(value.merchantId),
    storeId: string(value.storeId),
  };
  if (!parsed.productId || !parsed.variantId || !parsed.title || !parsed.merchantId || !parsed.storeId
    || typeof parsed.price !== "number" || typeof parsed.availableForSale !== "number") return undefined;
  return parsed as SelectedProductReplayFact;
}

function formatNaira(amountMinor: number): string {
  return `NGN ${(amountMinor / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function commerceState(value: unknown, label: string): CommerceSessionState {
  const state = record(value, label);
  record(state.buyer, `${label} buyer`);
  if (!Array.isArray(state.activeGoals) || !Array.isArray(state.unresolvedQuestions)) {
    throw new Error(`Candidate replay requires a valid ${label}.`);
  }
  return structuredClone(state) as unknown as CommerceSessionState;
}

function candidateRelease(value: string): string {
  const release = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._@+:/-]{0,127}$/.test(release)) throw new Error("Candidate application release must be an immutable non-secret label.");
  return release;
}

function candidateLabel(value: unknown, label: string): string {
  const normalized = requiredString(value, `candidate-plan ${label}`).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._@+:/-]{0,127}$/.test(normalized)) {
    throw new Error(`Candidate-plan ${label} must be a versioned non-secret label.`);
  }
  return normalized;
}

function plannerUsage(value: unknown): Pick<ConversationReplayEnvelope["metrics"], "inputTokens" | "outputTokens" | "totalTokens"> {
  if (value === undefined) return {};
  const usage = record(value, "candidate planner usage");
  const result: Pick<ConversationReplayEnvelope["metrics"], "inputTokens" | "outputTokens" | "totalTokens"> = {};
  for (const [source, target] of [
    ["inputTokens", "inputTokens"],
    ["outputTokens", "outputTokens"],
    ["totalTokens", "totalTokens"],
  ] as const) {
    const tokenCount = usage[source];
    if (tokenCount === undefined) continue;
    if (typeof tokenCount !== "number" || !Number.isSafeInteger(tokenCount) || tokenCount < 0) {
      throw new Error(`Candidate planner usage ${source} must be a non-negative integer.`);
    }
    result[target] = tokenCount;
  }
  return result;
}

function assertExactKeys(value: Record<string, unknown>, expected: string[], label: string): void {
  const expectedKeys = new Set(expected);
  const unexpected = Object.keys(value).find((key) => !expectedKeys.has(key));
  if (unexpected) throw new Error(`Candidate replay ${label} has unsupported field ${unexpected}.`);
  const missing = expected.find((key) => !(key in value));
  if (missing) throw new Error(`Candidate replay ${label} is missing field ${missing}.`);
}

function requiredString(value: unknown, label: string): string {
  const normalized = string(value);
  if (!normalized) throw new Error(`Candidate replay requires a valid ${label}.`);
  return normalized;
}

function safeNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Candidate replay requires a valid ${label}.`);
  }
  return value;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`Candidate replay requires a valid ${label}.`);
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
