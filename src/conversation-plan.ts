import { publishedCatalogueVariant, searchPublishedProducts, type CatalogueSearchResult } from "./catalog";
import { getUser } from "./commerce";
import type { AppDatabase } from "./db";
import { getOrderByNumber, type OrderRecord } from "./orders";
import { paymentForOrder, type PaymentRecord } from "./payments";
import type { PendingActionRecord } from "./pending-actions";
import { normalizeNigerianWhatsAppPhone } from "./phone";
import { reviewSummaryForMerchant, type ReviewSummary } from "./reviews";
import { shipmentForOrder, type ShipmentRecord } from "./shipments";
import type { ConversationToolName } from "./conversation-state";

export type ConversationToolKind = "read" | "action";
export type ConversationToolAuthorization = "public" | "verified_buyer" | "pending_action" | "verified_identity";
export type ConversationToolIdempotency = "read_only" | "pending_action" | "unique_subject";

export type ConversationToolDefinition = {
  kind: ConversationToolKind;
  dependencies: ConversationToolName[];
  authorization: ConversationToolAuthorization;
  idempotency: ConversationToolIdempotency;
};

export const CONVERSATION_TOOL_REGISTRY: Record<ConversationToolName, ConversationToolDefinition> = {
  search_products: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  get_product_details: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  check_inventory: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  get_delivery_options: { kind: "read", dependencies: ["get_product_details", "check_inventory"], authorization: "public", idempotency: "read_only" },
  get_seller_reputation: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  get_order_status: { kind: "read", dependencies: [], authorization: "verified_buyer", idempotency: "read_only" },
  create_order: { kind: "action", dependencies: ["get_product_details", "check_inventory", "get_delivery_options"], authorization: "pending_action", idempotency: "pending_action" },
  initiate_payment: { kind: "action", dependencies: ["create_order"], authorization: "pending_action", idempotency: "pending_action" },
  cancel_order: { kind: "action", dependencies: ["get_order_status"], authorization: "pending_action", idempotency: "pending_action" },
  request_refund: { kind: "action", dependencies: ["get_order_status"], authorization: "pending_action", idempotency: "pending_action" },
  record_privacy_request: { kind: "action", dependencies: [], authorization: "verified_identity", idempotency: "unique_subject" },
};

export type CompiledConversationToolStep = {
  tool: ConversationToolName;
  kind: ConversationToolKind;
  authorization: ConversationToolDefinition["authorization"];
  idempotency: ConversationToolDefinition["idempotency"];
  requested: boolean;
  dependencies: ConversationToolName[];
};

export type CatalogueToolFact = {
  productId: string;
  variantId: string;
  title: string;
  variantName: string;
  price: number;
  availableForSale: number;
  merchantId: string;
  merchantName: string;
  merchantVerificationStatus: CatalogueSearchResult["merchantVerificationStatus"];
};

export type ConversationToolResult =
  | { query: string; matches: CatalogueToolFact[] }
  | CatalogueToolFact
  | { inventory: Array<Pick<CatalogueToolFact, "productId" | "variantId" | "availableForSale">> }
  | { merchants: Array<{ merchantId: string; merchantName: string; verificationStatus: string; reviews: ReviewSummary }> }
  | { orderId: string; orderNumber: string; orderStatus: string; paymentStatus?: string; shipmentStatus?: string }
  | { provider: string; service: string; fee: number; currency: string; promisedDeliveryWindow: string; expiresAt: string }
  | { orderId: string; orderNumber: string }
  | { paymentId: string; orderId: string; paymentStatus: string; provider: string }
  | { orderId: string; orderNumber: string; orderStatus: string; alreadyApplied: boolean; providerRefund?: "not_initiated" }
  | { privacyRequestId: string; status: string; duplicate: boolean };

export type ConversationToolExecution = {
  tool: ConversationToolName;
  status: "executed" | "blocked" | "deferred_action";
  result?: ConversationToolResult;
  blocker?: string;
};

export type ConversationReadPlanResult = {
  plan: CompiledConversationToolStep[];
  results: ConversationToolExecution[];
  executed: ConversationToolName[];
  missing: ConversationToolName[];
  catalogueResults?: CatalogueSearchResult[];
  orderStatusContext?: ConversationOrderStatusContext;
};

export type ConversationOrderStatusContext = {
  order: OrderRecord;
  payment?: PaymentRecord;
  shipment?: ShipmentRecord;
};

export type RegisteredConversationActionAuthorization =
  | {
      kind: "pending_action";
      actorUserId: string;
      idempotencyKey: string;
      pendingAction: Pick<PendingActionRecord, "id" | "actorUserId" | "status" | "confirmationEventId">;
    }
  | {
      kind: "verified_identity";
      actorUserId: string;
      idempotencyKey: string;
    };

export function mergeRequiredConversationTools(
  plannerTools: ConversationToolName[],
  backendTools: ConversationToolName[],
): ConversationToolName[] {
  return [...new Set([...plannerTools, ...backendTools])];
}

export function compileConversationToolPlan(requiredTools: ConversationToolName[]): CompiledConversationToolStep[] {
  const requested = new Set(requiredTools);
  const included = new Set<ConversationToolName>();
  const visiting = new Set<ConversationToolName>();
  const ordered: ConversationToolName[] = [];

  const visit = (tool: ConversationToolName): void => {
    if (included.has(tool)) return;
    if (visiting.has(tool)) throw new Error(`Conversation tool dependency cycle at ${tool}.`);
    visiting.add(tool);
    for (const dependency of CONVERSATION_TOOL_REGISTRY[tool].dependencies) visit(dependency);
    visiting.delete(tool);
    included.add(tool);
    ordered.push(tool);
  };

  for (const tool of requiredTools) visit(tool);

  return ordered.map((tool) => ({
    tool,
    ...CONVERSATION_TOOL_REGISTRY[tool],
    requested: requested.has(tool),
  }));
}

export async function executeConversationReadPlan(
  db: AppDatabase,
  input: {
    requiredTools: ConversationToolName[];
    searchQuery?: string;
    selectedVariantId?: string;
    orderReference?: string;
    actorPhoneNumber?: string;
  },
): Promise<ConversationReadPlanResult> {
  const plan = compileConversationToolPlan(input.requiredTools);
  const results: ConversationToolExecution[] = [];
  let catalogueResults: CatalogueSearchResult[] | undefined;
  let selectedResult: CatalogueSearchResult | undefined;
  let orderStatusContext: ConversationOrderStatusContext | undefined;

  for (const step of plan) {
    if (step.kind === "action") {
      results.push({ tool: step.tool, status: "deferred_action", blocker: "requires_confirmed_action_path" });
      continue;
    }

    const failedDependency = step.dependencies.find((dependency) => {
      const result = results.find((candidate) => candidate.tool === dependency);
      return result?.status === "blocked";
    });
    if (failedDependency) {
      results.push({ tool: step.tool, status: "blocked", blocker: `dependency_failed:${failedDependency}` });
      continue;
    }

    if (step.tool === "search_products") {
      if (!input.searchQuery?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "product_query_required" });
        continue;
      }
      catalogueResults = await searchPublishedProducts(db, input.searchQuery, 3);
      results.push({
        tool: step.tool,
        status: "executed",
        result: {
          query: input.searchQuery,
          matches: catalogueResults.map(catalogueToolFact),
        },
      });
      continue;
    }

    if (step.tool === "get_product_details") {
      selectedResult = input.selectedVariantId
        ? await publishedCatalogueVariant(db, input.selectedVariantId)
        : catalogueResults?.length === 1
          ? catalogueResults[0]
          : undefined;
      if (!selectedResult) {
        results.push({ tool: step.tool, status: "blocked", blocker: "exact_product_selection_required" });
        continue;
      }
      results.push({ tool: step.tool, status: "executed", result: catalogueToolFact(selectedResult) });
      continue;
    }

    if (step.tool === "check_inventory") {
      const inventory = (selectedResult ? [selectedResult] : catalogueResults ?? []).map((item) => ({
        productId: item.product.id,
        variantId: item.variant.id,
        availableForSale: item.availableForSale,
      }));
      if (inventory.length === 0) {
        results.push({ tool: step.tool, status: "blocked", blocker: "published_in_stock_product_required" });
        continue;
      }
      results.push({ tool: step.tool, status: "executed", result: { inventory } });
      continue;
    }

    if (step.tool === "get_seller_reputation") {
      const candidates = selectedResult ? [selectedResult] : catalogueResults ?? [];
      const merchants = uniqueBy(candidates, (item) => item.merchantId);
      if (merchants.length === 0) {
        results.push({ tool: step.tool, status: "blocked", blocker: "published_seller_required" });
        continue;
      }
      const reputation: Array<{ merchantId: string; merchantName: string; verificationStatus: string; reviews: ReviewSummary }> = [];
      for (const item of merchants) {
        reputation.push({
          merchantId: item.merchantId,
          merchantName: item.merchantName,
          verificationStatus: item.merchantVerificationStatus,
          reviews: await reviewSummaryForMerchant(db, item.merchantId),
        });
      }
      results.push({ tool: step.tool, status: "executed", result: { merchants: reputation } });
      continue;
    }

    if (step.tool === "get_delivery_options") {
      results.push({ tool: step.tool, status: "blocked", blocker: "exact_address_and_current_quote_required" });
      continue;
    }

    if (!input.orderReference?.trim()) {
      results.push({ tool: step.tool, status: "blocked", blocker: "order_reference_required" });
      continue;
    }
    if (!input.actorPhoneNumber?.trim()) {
      results.push({ tool: step.tool, status: "blocked", blocker: "verified_buyer_identity_required" });
      continue;
    }
    const order = await getOrderByNumber(db, input.orderReference.trim().toUpperCase());
    const buyer = order ? await getUser(db, order.buyerId) : undefined;
    if (!order || !buyer || normalizeNigerianWhatsAppPhone(buyer.phoneNumber) !== normalizeNigerianWhatsAppPhone(input.actorPhoneNumber)) {
      results.push({ tool: step.tool, status: "blocked", blocker: "order_not_found_or_not_owned" });
      continue;
    }
    const payment = await paymentForOrder(db, order.id);
    const shipment = await shipmentForOrder(db, order.id);
    orderStatusContext = { order, payment, shipment };
    results.push({
      tool: step.tool,
      status: "executed",
      result: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        orderStatus: order.status,
        paymentStatus: payment?.status,
        shipmentStatus: shipment?.status,
      },
    });
  }

  const executed = results.filter((result) => result.status === "executed").map((result) => result.tool);
  const missing = [...new Set(input.requiredTools)].filter((tool) => !executed.includes(tool));
  return { plan, results, executed, missing, catalogueResults, orderStatusContext };
}

export async function executeRegisteredConversationAction<T>(input: {
  tool: Extract<ConversationToolName, "create_order" | "initiate_payment" | "cancel_order" | "request_refund" | "record_privacy_request">;
  authorization: RegisteredConversationActionAuthorization;
  execute: () => Promise<T>;
  summarize: (value: T) => ConversationToolResult;
}): Promise<{ value: T; execution: ConversationToolExecution }> {
  const definition = CONVERSATION_TOOL_REGISTRY[input.tool];
  if (definition.kind !== "action") throw new Error(`${input.tool} is not a registered conversation action.`);
  if (definition.authorization !== input.authorization.kind) {
    throw new Error(`${input.tool} requires ${definition.authorization} authorization.`);
  }
  if (!input.authorization.actorUserId.trim() || !input.authorization.idempotencyKey.trim()) {
    throw new Error(`${input.tool} requires an actor and idempotency key.`);
  }
  if (definition.idempotency === "pending_action") {
    if (input.authorization.kind !== "pending_action"
      || input.authorization.pendingAction.status !== "executing"
      || input.authorization.pendingAction.actorUserId !== input.authorization.actorUserId
      || input.authorization.idempotencyKey !== input.authorization.pendingAction.id
      || !input.authorization.pendingAction.confirmationEventId?.trim()) {
      throw new Error(`${input.tool} requires a claimed pending action and confirmation event.`);
    }
  }
  const value = await input.execute();
  return { value, execution: { tool: input.tool, status: "executed", result: input.summarize(value) } };
}

export function catalogueToolFact(item: CatalogueSearchResult): CatalogueToolFact {
  return {
    productId: item.product.id,
    variantId: item.variant.id,
    title: item.product.title,
    variantName: item.variant.name,
    price: item.variant.price,
    availableForSale: item.availableForSale,
    merchantId: item.merchantId,
    merchantName: item.merchantName,
    merchantVerificationStatus: item.merchantVerificationStatus,
  };
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}
