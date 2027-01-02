import type { CatalogueSearchResult } from "./catalog";
import type { MerchantRecord } from "./commerce";
import type { AppDatabase } from "../shared/db";
import { CONTEXT_COMPACTION_VERSION } from "../shared/context/compaction";
import { consolidateConversationContext, replayConversationContext } from "../shared/context/journal";
import type { GroupDealPage } from "./group-deals";
import type { OrderRecord } from "./orders";
import type { ConversationToolName } from "../shared/conversation-state";
import {
  COMMERCE_CONVERSATION_STATE_CONTRACT,
  COMMERCE_SESSION_STATE_SCHEMA_VERSION,
} from "../shared/conversation-state";
import { COMMERCE_DIALOGUE_POLICY_REGISTRATION } from "../shared/conversation-policy";
import { COMMERCE_GROUNDED_RESPONSE_REGISTRATION } from "../shared/conversation-response";
import { COMMERCE_CONVERSATION_PERSISTENCE } from "./commerce-conversation-persistence";
import { COMMERCE_CONVERSATION_REPLAY_REGISTRATION } from "../shared/conversation-replay";
import { COMMERCE_CONVERSATION_EVALUATION, COMMERCE_CONVERSATION_TELEMETRY } from "./commerce-conversation-observability";
import {
  COMMERCE_CONVERSATION_ACTION_RUNTIME,
  type RegisteredConversationActionAuthorization,
} from "./commerce-conversation-action-runtime";
import {
  COMMERCE_BUYER_READ_RUNTIME,
  hasCommerceBuyerReadHandler,
  type CommerceBuyerReadContext,
} from "./commerce-conversation-buyer-reads";
import {
  COMMERCE_PUBLIC_READ_RUNTIME,
  hasCommercePublicReadHandler,
  type CommercePublicReadContext,
} from "./commerce-conversation-public-reads";
import {
  COMMERCE_SELLER_READ_RUNTIME,
  hasCommerceSellerReadHandler,
  type CommerceSellerReadContext,
} from "./commerce-conversation-seller-reads";
import type {
  SellerCatalogueListToolFact,
  SellerCustomerDetailToolFact,
  SellerCustomerSummaryToolFact,
  SellerOrderDetailToolFact,
  SellerOrderListToolFact,
  SellerOrderSummaryToolFact,
  SellerPayoutSummaryToolFact,
  SellerProductDraftCheckpointInput,
} from "./commerce-conversation-seller-facts";
import type { SellerAttentionToolFact } from "./commerce-conversation-retention-facts";
import { COMMERCE_CONVERSATION_WORKFLOW } from "./commerce-conversation-workflow";
import {
  COMMERCE_CONVERSATION_DOMAIN_ADAPTER_VERSION,
  COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  type ConversationToolAuthorization,
  type ConversationToolConfirmation,
  type ConversationToolIdempotency,
} from "./commerce-conversation-tools";
import { executeDomainAction } from "../shared/platform/domain-actions";
import { executeDomainReadStep } from "../shared/platform/domain-reads";
import { defineDomainRuntimeRegistration } from "../shared/platform/domain-runtime";
import { compileDomainToolPlan } from "../shared/platform/domain-tools";
import type {
  CompiledConversationToolStep,
  ConversationReadPlanResult,
  ConversationToolExecution,
  ConversationToolResult,
} from "../shared/conversation-plan";

export const COMMERCE_DOMAIN_RUNTIME_VERSION = "neo-commerce-domain-runtime-v1" as const;

export type CommerceConversationReadInput = {
  requiredTools: ConversationToolName[];
  searchQuery?: string;
  groupDealQuery?: string;
  now?: Date;
  selectedVariantId?: string;
  orderReference?: string;
  orderLookupText?: string;
  actorPhoneNumber?: string;
  actorUserId?: string;
  buyerCartId?: string;
  buyerCartReferenceStatus?: "resolved" | "missing" | "stale";
  buyerCheckoutChatSessionId?: string;
  buyerOrderId?: string;
  sellerOrderId?: string;
  sellerOrderReference?: string;
  sellerOrderReferenceStatus?: "resolved" | "missing" | "stale" | "ambiguous";
  sellerOrderReadDetails?: (merchant: MerchantRecord, order: OrderRecord) => Promise<Omit<SellerOrderDetailToolFact, "authorization">>;
  sellerOrderListItems?: (merchant: MerchantRecord) => Promise<SellerOrderSummaryToolFact[]>;
  sellerOrderListRead?: (merchant: MerchantRecord) => Promise<Omit<SellerOrderListToolFact, "authorization">>;
  sellerPayoutReferenceStatus?: "resolved" | "missing" | "stale";
  sellerPayoutReadSummary?: (merchant: MerchantRecord) => Promise<Omit<SellerPayoutSummaryToolFact, "authorization">>;
  sellerCustomerId?: string;
  sellerCustomerReferenceStatus?: "resolved" | "missing" | "stale" | "ambiguous";
  sellerCustomerListItems?: (merchant: MerchantRecord) => Promise<SellerCustomerSummaryToolFact[]>;
  sellerCustomerReadDetails?: (merchant: MerchantRecord, buyerId: string) => Promise<Omit<SellerCustomerDetailToolFact, "authorization"> | undefined>;
  sellerWorkspaceReferenceStatus?: "resolved" | "missing" | "stale";
  sellerProductReferenceStatus?: "resolved" | "missing" | "stale";
  sellerProductCheckpoint?: SellerProductDraftCheckpointInput;
  sellerCatalogueRead?: (merchant: MerchantRecord) => Promise<Omit<SellerCatalogueListToolFact, "authorization">>;
  sellerAttentionRead?: (merchant: MerchantRecord) => Promise<Omit<SellerAttentionToolFact, "authorization">>;
};

export type CommerceDomainReadRequest = {
  db: AppDatabase;
  input: CommerceConversationReadInput;
};

export type CommerceDomainActionTool = Extract<
  ConversationToolName,
  "join_group_deal" | "update_buyer_cart" | "accept_checkout_quote" | "create_order" | "initiate_payment"
  | "cancel_order" | "request_refund" | "create_review" | "record_privacy_request" | "request_human_support"
  | "create_reorder_cart" | "save_buyer_intent" | "remove_buyer_saved_intent" | "set_buyer_notification_consent"
>;

export type CommerceDomainActionRequest = {
  tool: CommerceDomainActionTool;
  authorization: RegisteredConversationActionAuthorization;
  execute: () => Promise<ConversationToolResult>;
};

type CommerceDomainCapabilityContracts = {
  planner: { decision: "commerce_conversation_plan"; authority: "proposal_only"; conversation: typeof COMMERCE_CONVERSATION_STATE_CONTRACT };
  goals: { state: "versioned_commerce_goal"; lifecycle: "durable_pause_resume_terminal"; workflow: typeof COMMERCE_CONVERSATION_WORKFLOW };
  context: {
    state: "commerce_session_state";
    references: "bounded_and_owned";
    conversation: typeof COMMERCE_CONVERSATION_STATE_CONTRACT;
    compaction: {
      version: typeof CONTEXT_COMPACTION_VERSION;
      consolidate: typeof consolidateConversationContext;
      replay: typeof replayConversationContext;
    };
  };
  workflow: { state: "commerce_workflow_checkpoint"; transitions: "deterministic"; registration: typeof COMMERCE_CONVERSATION_WORKFLOW };
  policy: { decision: "commerce_policy_result"; authority: "runtime_authoritative"; registration: typeof COMMERCE_DIALOGUE_POLICY_REGISTRATION };
  responses: { input: "grounded_tool_facts"; output: "commerce_response_purpose"; registration: typeof COMMERCE_GROUNDED_RESPONSE_REGISTRATION };
  replay: { input: "frozen_commerce_envelope"; effects: "forbidden"; registration: typeof COMMERCE_CONVERSATION_REPLAY_REGISTRATION };
  persistence: { execution: "postgres_conversation_records"; business: "commerce_records"; registration: typeof COMMERCE_CONVERSATION_PERSISTENCE };
  telemetry: { lifecycle: "conversation_trace"; business: "commerce_metrics"; registration: typeof COMMERCE_CONVERSATION_TELEMETRY };
  evaluation: { fixtures: "commerce_regression_cases"; writes: "forbidden"; registration: typeof COMMERCE_CONVERSATION_EVALUATION };
};

export const COMMERCE_CONVERSATION_DOMAIN_REGISTRATION = defineDomainRuntimeRegistration<
  "commerce",
  ConversationToolName,
  ConversationToolAuthorization,
  ConversationToolConfirmation,
  ConversationToolIdempotency,
  CommerceDomainCapabilityContracts,
  CommerceDomainReadRequest,
  ConversationReadPlanResult,
  CommerceDomainActionRequest,
  ConversationToolExecution
>({
  schemaVersion: "neo-domain-runtime-registration-v1",
  domain: "commerce",
  adapterVersion: COMMERCE_CONVERSATION_DOMAIN_ADAPTER_VERSION,
  tools: COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  capabilities: {
    planner: {
      version: COMMERCE_CONVERSATION_STATE_CONTRACT.plannerContractVersion,
      contract: {
        decision: "commerce_conversation_plan",
        authority: "proposal_only",
        conversation: COMMERCE_CONVERSATION_STATE_CONTRACT,
      },
    },
    goals: {
      version: "neo-goal-v1",
      contract: {
        state: "versioned_commerce_goal",
        lifecycle: "durable_pause_resume_terminal",
        workflow: COMMERCE_CONVERSATION_WORKFLOW,
      },
    },
    context: {
      version: COMMERCE_SESSION_STATE_SCHEMA_VERSION,
      contract: {
        state: "commerce_session_state",
        references: "bounded_and_owned",
        conversation: COMMERCE_CONVERSATION_STATE_CONTRACT,
        compaction: {
          version: CONTEXT_COMPACTION_VERSION,
          consolidate: consolidateConversationContext,
          replay: replayConversationContext,
        },
      },
    },
    workflow: {
      version: "neo-commerce-workflow-v1",
      contract: {
        state: "commerce_workflow_checkpoint",
        transitions: "deterministic",
        registration: COMMERCE_CONVERSATION_WORKFLOW,
      },
    },
    policy: {
      version: "neo-dialogue-policy-v2",
      contract: {
        decision: "commerce_policy_result",
        authority: "runtime_authoritative",
        registration: COMMERCE_DIALOGUE_POLICY_REGISTRATION,
      },
    },
    responses: {
      version: "neo-grounded-response-v5",
      contract: {
        input: "grounded_tool_facts",
        output: "commerce_response_purpose",
        registration: COMMERCE_GROUNDED_RESPONSE_REGISTRATION,
      },
    },
    replay: {
      version: "neo-conversation-replay-v1",
      contract: {
        input: "frozen_commerce_envelope",
        effects: "forbidden",
        registration: COMMERCE_CONVERSATION_REPLAY_REGISTRATION,
      },
    },
    persistence: {
      version: "neo-commerce-persistence-v1",
      contract: {
        execution: "postgres_conversation_records",
        business: "commerce_records",
        registration: COMMERCE_CONVERSATION_PERSISTENCE,
      },
    },
    telemetry: {
      version: "neo-commerce-telemetry-v1",
      contract: { lifecycle: "conversation_trace", business: "commerce_metrics", registration: COMMERCE_CONVERSATION_TELEMETRY },
    },
    evaluation: {
      version: "neo-assistant-benchmark-v1",
      contract: { fixtures: "commerce_regression_cases", writes: "forbidden", registration: COMMERCE_CONVERSATION_EVALUATION },
    },
  },
  reads: { execute: executeCommerceConversationReadPlan },
  actions: {
    execute: async (input) => {
      const completed = await executeDomainAction(COMMERCE_CONVERSATION_ACTION_RUNTIME, {
        tool: input.tool,
        evidence: input.authorization,
        execute: input.execute,
        captureFact: (fact) => fact,
      });
      return { tool: input.tool, status: "executed", result: completed.fact };
    },
  },
});

async function executeCommerceConversationReadPlan(
  request: CommerceDomainReadRequest,
): Promise<ConversationReadPlanResult> {
  const { db, input } = request;
  const registeredPlan = compileDomainToolPlan(COMMERCE_CONVERSATION_TOOL_REGISTRATION, input.requiredTools);
  const plan: CompiledConversationToolStep[] = registeredPlan.map(({
    confirmation: _confirmation,
    resultSchemaVersion: _resultSchemaVersion,
    ...legacyStep
  }) => legacyStep);
  const results: ConversationToolExecution[] = [];
  const publicReadContext: CommercePublicReadContext = {
    db,
    searchQuery: input.searchQuery,
    groupDealQuery: input.groupDealQuery,
    now: input.now,
    selectedVariantId: input.selectedVariantId,
  };
  const buyerReadContext: CommerceBuyerReadContext = {
    db,
    now: input.now,
    actorPhoneNumber: input.actorPhoneNumber,
    actorUserId: input.actorUserId,
    buyerCartId: input.buyerCartId,
    buyerCartReferenceStatus: input.buyerCartReferenceStatus,
    buyerCheckoutChatSessionId: input.buyerCheckoutChatSessionId,
    buyerOrderId: input.buyerOrderId,
    orderReference: input.orderReference,
    orderLookupText: input.orderLookupText,
    buyerPendingCheckoutChecked: false,
  };
  const sellerReadContext: CommerceSellerReadContext = {
    db,
    actorUserId: input.actorUserId,
    sellerOrderId: input.sellerOrderId,
    sellerOrderReference: input.sellerOrderReference,
    sellerOrderReferenceStatus: input.sellerOrderReferenceStatus,
    sellerOrderReadDetails: input.sellerOrderReadDetails,
    sellerOrderListItems: input.sellerOrderListItems,
    sellerOrderListRead: input.sellerOrderListRead,
    sellerPayoutReferenceStatus: input.sellerPayoutReferenceStatus,
    sellerPayoutReadSummary: input.sellerPayoutReadSummary,
    sellerCustomerId: input.sellerCustomerId,
    sellerCustomerReferenceStatus: input.sellerCustomerReferenceStatus,
    sellerCustomerListItems: input.sellerCustomerListItems,
    sellerCustomerReadDetails: input.sellerCustomerReadDetails,
    sellerWorkspaceReferenceStatus: input.sellerWorkspaceReferenceStatus,
    sellerProductReferenceStatus: input.sellerProductReferenceStatus,
    sellerProductCheckpoint: input.sellerProductCheckpoint,
    sellerCatalogueRead: input.sellerCatalogueRead,
    sellerAttentionRead: input.sellerAttentionRead,
  };

  for (const [index, step] of plan.entries()) {
    const executionInput = {
      step: registeredPlan[index]!,
      previousExecutions: results.map((result) => ({
        tool: result.tool,
        status: result.status,
        ...(result.blocker ? { blocker: result.blocker } : {}),
      })),
    };
    if (hasCommercePublicReadHandler(step.tool)) {
      const execution = await executeDomainReadStep(COMMERCE_PUBLIC_READ_RUNTIME, {
        ...executionInput,
        context: publicReadContext,
      });
      results.push(execution.status === "executed"
        ? { tool: execution.tool, status: "executed", result: execution.fact }
        : { tool: execution.tool, status: execution.status, blocker: execution.blocker });
      continue;
    }
    if (hasCommerceBuyerReadHandler(step.tool)) {
      const execution = await executeDomainReadStep(COMMERCE_BUYER_READ_RUNTIME, {
        ...executionInput,
        context: buyerReadContext,
      });
      results.push(execution.status === "executed"
        ? { tool: execution.tool, status: "executed", result: execution.fact }
        : { tool: execution.tool, status: execution.status, blocker: execution.blocker });
      continue;
    }
    if (hasCommerceSellerReadHandler(step.tool)) {
      const execution = await executeDomainReadStep(COMMERCE_SELLER_READ_RUNTIME, {
        ...executionInput,
        context: sellerReadContext,
      });
      results.push(execution.status === "executed"
        ? { tool: execution.tool, status: "executed", result: execution.fact }
        : { tool: execution.tool, status: execution.status, blocker: execution.blocker });
      continue;
    }
    const execution = await executeDomainReadStep(COMMERCE_PUBLIC_READ_RUNTIME, {
      ...executionInput,
      context: publicReadContext,
    });
    results.push(execution.status === "executed"
      ? { tool: execution.tool, status: "executed", result: execution.fact }
      : { tool: execution.tool, status: execution.status, blocker: execution.blocker });
  }

  const executed = results.filter((result) => result.status === "executed").map((result) => result.tool);
  return {
    plan,
    results,
    executed,
    missing: [...new Set(input.requiredTools)].filter((tool) => !executed.includes(tool)),
    catalogueResults: publicReadContext.catalogueResults as CatalogueSearchResult[] | undefined,
    groupDealResults: publicReadContext.groupDealResults as GroupDealPage[] | undefined,
    orderStatusContext: buyerReadContext.orderStatusContext,
    buyerSavedCartContext: buyerReadContext.buyerSavedCartContext,
    buyerPendingCheckoutContext: buyerReadContext.buyerPendingCheckoutContext,
    buyerPendingCheckoutChecked: buyerReadContext.buyerPendingCheckoutChecked,
    sellerOrderContext: sellerReadContext.sellerOrderContext,
    sellerPayoutContext: sellerReadContext.sellerPayoutContext,
    sellerCustomerContext: sellerReadContext.sellerCustomerContext,
    sellerWorkspaceStatusContext: sellerReadContext.sellerWorkspaceStatusContext,
    sellerProductContext: sellerReadContext.sellerProductContext,
    sellerAttentionContext: sellerReadContext.sellerAttentionContext,
    buyerOrderHistoryContext: buyerReadContext.buyerOrderHistoryContext,
    buyerReorderCandidateContext: buyerReadContext.buyerReorderCandidateContext,
    buyerSavedIntentContext: buyerReadContext.buyerSavedIntentContext,
  };
}
