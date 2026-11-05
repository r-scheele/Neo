import type { AppDatabase } from "./db";

export const BOUNDED_REFERENCE_RESOLVER_VERSION = "neo-bounded-reference-v5";

export type BuyerProductReferenceRequest =
  | { kind: "ordinal"; index: number }
  | { kind: "demonstrative" };

export type BoundedProductReference = {
  variantId: string;
  index: number;
  label?: string;
};

export type BoundedProductReferenceResolution = {
  status: "resolved" | "ambiguous" | "missing" | "expired";
  request: BuyerProductReferenceRequest;
  outcomeId?: string;
  goalId?: string;
  canonicalQuery?: string;
  options: BoundedProductReference[];
  target?: BoundedProductReference;
  resolverVersion: typeof BOUNDED_REFERENCE_RESOLVER_VERSION;
};

export type BuyerWorkflowReferenceRequest = { kind: "cart" } | { kind: "order" };

export type BoundedWorkflowReferenceResolution = {
  status: "resolved" | "missing" | "expired";
  request: BuyerWorkflowReferenceRequest;
  targetId?: string;
  label?: string;
  goalId?: string;
  resolverVersion: typeof BOUNDED_REFERENCE_RESOLVER_VERSION;
};

export type BuyerGoalTerminalOperation = "complete" | "abandon";

export type BuyerGoalTerminalRequest = {
  operation: BuyerGoalTerminalOperation;
};

export type BoundedBuyerGoalTerminalResolution = {
  status: "resolved" | "missing" | "expired";
  request: BuyerGoalTerminalRequest;
  goalId?: string;
  checkpoint?: string;
  resolverVersion: typeof BOUNDED_REFERENCE_RESOLVER_VERSION;
};

export type SellerWorkflow = "seller_registration" | "product_creation" | "seller_payouts" | "seller_orders" | "seller_customers";
export type SellerWorkflowOperation = "resume" | "complete" | "abandon";

export type SellerWorkflowReferenceRequest = {
  workflow: SellerWorkflow;
  operation: SellerWorkflowOperation;
};

export type BoundedSellerWorkflowReferenceResolution = {
  status: "resolved" | "missing" | "expired";
  request: SellerWorkflowReferenceRequest;
  goalId?: string;
  checkpoint?: string;
  checkpointData?: Record<string, unknown>;
  targetType?: "seller_merchant" | "seller_order" | "seller_customer";
  targetId?: string;
  label?: string;
  resolverVersion: typeof BOUNDED_REFERENCE_RESOLVER_VERSION;
};

type OutcomeRow = {
  id: string;
  shadow_goal_id: string | null;
  canonical_query: string | null;
  goal_status: "active" | "suspended" | "completed" | "abandoned" | "escalated" | null;
  goal_expires_at: string | null;
};

type ReferenceRow = {
  target_id: string;
  target_index: number | null;
  label: string | null;
  status: "active" | "expired" | "rejected";
  expires_at: string | null;
};

type WorkflowReferenceRow = ReferenceRow & {
  shadow_goal_id: string | null;
  goal_status: "active" | "suspended" | "completed" | "abandoned" | "escalated" | null;
  goal_expires_at: string | null;
};

type ShadowGoalReferenceRow = {
  id: string;
  goal_type?: SellerWorkflow;
  status: "active" | "suspended" | "completed" | "abandoned" | "escalated";
  checkpoint: string;
  checkpoint_data_json: string;
  expires_at: string | null;
};

type SellerWorkflowReferenceRow = ReferenceRow & {
  target_type: "seller_merchant" | "seller_order" | "seller_customer";
};

export function parseBuyerProductReference(message: string | undefined): BuyerProductReferenceRequest | undefined {
  const normalized = message?.trim().toLowerCase().replaceAll(/[’']/g, "'").replaceAll(/\s+/g, " ");
  if (!normalized) return undefined;

  const ordinalWords: Record<string, number> = {
    first: 1,
    second: 2,
    third: 3,
    fourth: 4,
    fifth: 5,
    sixth: 6,
    seventh: 7,
    eighth: 8,
    ninth: 9,
    tenth: 10,
  };
  const ordinal = normalized.match(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(?:\s+(?:one|option|product))\b/);
  if (ordinal?.[1]) return { kind: "ordinal", index: ordinalWords[ordinal[1]]! };

  const numeric = normalized.match(/^(?:(?:option|number|no\.?|pick|choose)\s*)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+(?:one|option|product))?(?:\s+please)?[.!?]*$/);
  if (numeric?.[1]) return { kind: "ordinal", index: Number(numeric[1]) };

  if (/\b(?:this|that|selected)\s+(?:one|option|product)\b/.test(normalized)) return { kind: "demonstrative" };
  return undefined;
}

export function parseBuyerWorkflowReference(message: string | undefined): BuyerWorkflowReferenceRequest | undefined {
  const normalized = message?.trim().toLowerCase().replaceAll(/[’']/g, "'").replaceAll(/[^a-z0-9'-]+/g, " ").replaceAll(/\s+/g, " ").trim();
  if (!normalized) return undefined;

  if (/^(?:(?:please )?(?:continue|resume|return|go back|take me back|check out|checkout|proceed)(?: with| to)?|(?:please )?use) (?:that|the|my|previous|earlier|saved|current) cart$/.test(normalized)) {
    return { kind: "cart" };
  }
  if (/^(?:(?:please )?(?:track|check|show|view)(?: the)?(?: status of)?|(?:please )?(?:where is|what(?:'s| is) the status of)) (?:that|the|my|previous|last|recent) order$/.test(normalized)) {
    return { kind: "order" };
  }
  return undefined;
}

export function parseBuyerGoalTerminalRequest(message: string | undefined): BuyerGoalTerminalRequest | undefined {
  const normalized = message?.trim().toLowerCase().replaceAll(/[’']/g, "'").replaceAll(/[^a-z0-9'-]+/g, " ").replaceAll(/\s+/g, " ").trim();
  if (!normalized) return undefined;

  if (/^(?:i(?:'m| am) )?done (?:with )?(?:(?:this|my) shopping (?:search|goal)|shopping for now)$/.test(normalized)
    || /^(?:please )?mark (?:this|my) shopping (?:search|goal) complete$/.test(normalized)) {
    return { operation: "complete" };
  }
  if (normalized === "cancel this task"
    || /^(?:please )?(?:stop|abandon|clear) (?:this|my) shopping (?:search|goal)$/.test(normalized)) {
    return { operation: "abandon" };
  }
  return undefined;
}

export async function resolveBoundedBuyerGoalTerminalRequest(
  db: AppDatabase,
  input: { chatSessionId: string; message: string | undefined; now?: string },
): Promise<BoundedBuyerGoalTerminalResolution | undefined> {
  const request = parseBuyerGoalTerminalRequest(input.message);
  if (!request) return undefined;
  const now = input.now ?? new Date().toISOString();
  const base: BoundedBuyerGoalTerminalResolution = {
    status: "missing",
    request,
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const goal = await db.queryOne<ShadowGoalReferenceRow>(
    `SELECT id, status, checkpoint, expires_at
     FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND goal_type = 'buyer_commerce'
     ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'suspended' THEN 1 ELSE 2 END,
       updated_at DESC, id DESC LIMIT 1`,
    [input.chatSessionId],
  );
  if (!goal) return base;
  const context: Omit<BoundedBuyerGoalTerminalResolution, "status"> = {
    request,
    goalId: goal.id,
    checkpoint: goal.checkpoint,
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const expired = (goal.expires_at !== null && goal.expires_at <= now)
    || !["active", "suspended"].includes(goal.status);
  return { ...context, status: expired ? "expired" : "resolved" };
}

export function parseSellerWorkflowReference(message: string | undefined): SellerWorkflowReferenceRequest | undefined {
  const normalized = message?.trim().toLowerCase().replaceAll(/[’']/g, "'").replaceAll(/[^a-z0-9'-]+/g, " ").replaceAll(/\s+/g, " ").trim();
  if (!normalized) return undefined;

  const orders = "(?:seller orders|seller order work|seller order workflow|order work|order workflow|orders workflow)";
  const customers = "(?:customer follow-up|customer follow ups|customer follow-ups|customer workflow|customers workflow)";
  const registration = "(?:seller setup|shop setup|store setup|seller registration|shop registration|store registration|seller verification|verification setup)";
  const product = "(?:product listing|product draft|product creation|listing draft)";
  const payouts = "(?:seller payout|seller payouts|payout setup|payout verification|payout workflow)";
  const operation = (target: string, allowCancel = false): SellerWorkflowOperation | undefined => {
    if (new RegExp(`^(?:please )?(?:continue|resume|return to|go back to)(?: with)? (?:my |the |that |previous )?${target}$`).test(normalized)) return "resume";
    if (new RegExp(`^(?:i(?:'m| am) )?(?:done|finished|complete)(?: with)? (?:my |the |that )?${target}$`).test(normalized)) return "complete";
    const abandonVerb = allowCancel ? "(?:stop|cancel|abandon)" : "(?:stop|abandon)";
    if (new RegExp(`^(?:please )?${abandonVerb} (?:my |the |this |that )?${target}$`).test(normalized)) return "abandon";
    return undefined;
  };
  const registrationOperation = operation(registration);
  if (registrationOperation) return { workflow: "seller_registration", operation: registrationOperation };
  const productOperation = operation(product);
  if (productOperation) return { workflow: "product_creation", operation: productOperation };
  const payoutOperation = operation(payouts);
  if (payoutOperation) return { workflow: "seller_payouts", operation: payoutOperation };
  const orderOperation = operation(orders, true);
  if (orderOperation) return { workflow: "seller_orders", operation: orderOperation };
  const customerOperation = operation(customers, true);
  return customerOperation ? { workflow: "seller_customers", operation: customerOperation } : undefined;
}

export async function resolveBoundedSellerWorkflowReference(
  db: AppDatabase,
  input: { chatSessionId: string; message: string | undefined; now?: string },
): Promise<BoundedSellerWorkflowReferenceResolution | undefined> {
  const request = parseSellerWorkflowReference(input.message);
  if (!request) return undefined;
  const now = input.now ?? new Date().toISOString();
  const base: BoundedSellerWorkflowReferenceResolution = {
    status: "missing",
    request,
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const goal = await db.queryOne<ShadowGoalReferenceRow>(
    `SELECT id, status, checkpoint, checkpoint_data_json, expires_at
     FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND goal_type = $2
     ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'suspended' THEN 1 ELSE 2 END,
       updated_at DESC, id DESC LIMIT 1`,
    [input.chatSessionId, request.workflow],
  );
  if (!goal) return base;

  const reference = await db.queryOne<SellerWorkflowReferenceRow>(
    `SELECT target_id, target_type, target_index, label, status, expires_at
     FROM conversation_references
     WHERE chat_session_id = $1 AND shadow_goal_id = $2 AND reference_type = 'previous_response'
       AND target_type IN ('seller_merchant', 'seller_order', 'seller_customer')
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,
       CASE target_type WHEN 'seller_order' THEN 0 WHEN 'seller_customer' THEN 0 ELSE 1 END,
       updated_at DESC, id DESC LIMIT 1`,
    [input.chatSessionId, goal.id],
  );
  const context: Omit<BoundedSellerWorkflowReferenceResolution, "status"> = {
    request,
    goalId: goal.id,
    checkpoint: goal.checkpoint,
    checkpointData: parseCheckpointData(goal.checkpoint_data_json),
    targetType: reference?.target_type,
    targetId: reference?.target_id,
    label: reference?.label ?? undefined,
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const expired = !reference
    || reference.status !== "active"
    || (reference.expires_at !== null && reference.expires_at <= now)
    || (goal.expires_at !== null && goal.expires_at <= now)
    || !["active", "suspended"].includes(goal.status);
  return { ...context, status: expired ? "expired" : "resolved" };
}

export async function resolveLatestSellerWorkflowReference(
  db: AppDatabase,
  input: { chatSessionId: string; operation: SellerWorkflowOperation; now?: string },
): Promise<BoundedSellerWorkflowReferenceResolution | undefined> {
  const now = input.now ?? new Date().toISOString();
  const goal = await db.queryOne<ShadowGoalReferenceRow>(
    `SELECT id, goal_type, status, checkpoint, checkpoint_data_json, expires_at
     FROM conversation_shadow_goals
     WHERE chat_session_id = $1
       AND goal_type IN ('seller_registration', 'product_creation', 'seller_payouts', 'seller_orders', 'seller_customers')
       AND status IN ('active', 'suspended')
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, id DESC LIMIT 1`,
    [input.chatSessionId],
  );
  if (!goal?.goal_type) return undefined;
  const request: SellerWorkflowReferenceRequest = { workflow: goal.goal_type, operation: input.operation };
  const reference = await db.queryOne<SellerWorkflowReferenceRow>(
    `SELECT target_id, target_type, target_index, label, status, expires_at
     FROM conversation_references
     WHERE chat_session_id = $1 AND shadow_goal_id = $2 AND reference_type = 'previous_response'
       AND target_type IN ('seller_merchant', 'seller_order', 'seller_customer')
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,
       CASE target_type WHEN 'seller_order' THEN 0 WHEN 'seller_customer' THEN 0 ELSE 1 END,
       updated_at DESC, id DESC LIMIT 1`,
    [input.chatSessionId, goal.id],
  );
  const context: Omit<BoundedSellerWorkflowReferenceResolution, "status"> = {
    request,
    goalId: goal.id,
    checkpoint: goal.checkpoint,
    checkpointData: parseCheckpointData(goal.checkpoint_data_json),
    targetType: reference?.target_type,
    targetId: reference?.target_id,
    label: reference?.label ?? undefined,
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const expired = !reference
    || reference.status !== "active"
    || (reference.expires_at !== null && reference.expires_at <= now)
    || (goal.expires_at !== null && goal.expires_at <= now);
  return { ...context, status: expired ? "expired" : "resolved" };
}

function parseCheckpointData(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export async function resolveBoundedBuyerWorkflowReference(
  db: AppDatabase,
  input: { chatSessionId: string; message: string | undefined; now?: string },
): Promise<BoundedWorkflowReferenceResolution | undefined> {
  const request = parseBuyerWorkflowReference(input.message);
  if (!request) return undefined;
  const now = input.now ?? new Date().toISOString();
  const base: BoundedWorkflowReferenceResolution = {
    status: "missing",
    request,
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const reference = await db.queryOne<WorkflowReferenceRow>(
    `SELECT r.target_id, r.target_index, r.label, r.status, r.expires_at, r.shadow_goal_id,
       g.status AS goal_status, g.expires_at AS goal_expires_at
     FROM conversation_references r
     LEFT JOIN conversation_shadow_goals g ON g.id = r.shadow_goal_id
     WHERE r.chat_session_id = $1 AND r.reference_type = 'previous_response' AND r.target_type = $2
     ORDER BY r.updated_at DESC, r.id DESC LIMIT 1`,
    [input.chatSessionId, request.kind],
  );
  if (!reference) return base;

  const context: Omit<BoundedWorkflowReferenceResolution, "status"> = {
    request,
    targetId: reference.target_id,
    label: reference.label ?? undefined,
    goalId: reference.shadow_goal_id ?? undefined,
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const expired = reference.status !== "active"
    || (reference.expires_at !== null && reference.expires_at <= now)
    || (reference.goal_expires_at !== null && reference.goal_expires_at <= now)
    || !reference.goal_status
    || ["completed", "abandoned", "escalated"].includes(reference.goal_status);
  return { ...context, status: expired ? "expired" : "resolved" };
}

export async function resolveBoundedBuyerProductReference(
  db: AppDatabase,
  input: { chatSessionId: string; message: string | undefined; now?: string },
): Promise<BoundedProductReferenceResolution | undefined> {
  const request = parseBuyerProductReference(input.message);
  if (!request) return undefined;
  const now = input.now ?? new Date().toISOString();
  const base: BoundedProductReferenceResolution = {
    status: "missing",
    request,
    options: [],
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const outcome = await db.queryOne<OutcomeRow>(
    `SELECT o.id, o.shadow_goal_id, o.canonical_query,
       g.status AS goal_status, g.expires_at AS goal_expires_at
     FROM conversation_outcomes o
     LEFT JOIN conversation_shadow_goals g ON g.id = o.shadow_goal_id
     WHERE o.chat_session_id = $1 AND o.outcome_type = 'results'
     ORDER BY o.created_at DESC, o.id DESC LIMIT 1`,
    [input.chatSessionId],
  );
  if (!outcome) return base;

  const references = await db.query<ReferenceRow>(
    `SELECT target_id, target_index, label, status, expires_at
     FROM conversation_references
     WHERE chat_session_id = $1 AND outcome_id = $2 AND reference_type = 'product'
       AND target_index IS NOT NULL
     ORDER BY target_index ASC, created_at ASC, id ASC`,
    [input.chatSessionId, outcome.id],
  );
  const options = references
    .filter((reference) => reference.target_index !== null)
    .map((reference) => ({ variantId: reference.target_id, index: Number(reference.target_index), label: reference.label ?? undefined }));
  const context: Omit<BoundedProductReferenceResolution, "status" | "target"> = {
    request,
    outcomeId: outcome.id,
    goalId: outcome.shadow_goal_id ?? undefined,
    canonicalQuery: outcome.canonical_query ?? undefined,
    options,
    resolverVersion: BOUNDED_REFERENCE_RESOLVER_VERSION,
  };
  const goalExpired = outcome.goal_expires_at !== null && outcome.goal_expires_at <= now;
  const contextUnavailable = !outcome.goal_status || ["completed", "abandoned", "escalated"].includes(outcome.goal_status);
  const activeReferences = references.filter((reference) => reference.status === "active" && (!reference.expires_at || reference.expires_at > now));
  if (goalExpired || contextUnavailable || activeReferences.length !== references.length) {
    return { ...context, status: "expired" };
  }

  if (request.kind === "ordinal") {
    const target = options.find((option) => option.index === request.index);
    return target ? { ...context, status: "resolved", target } : { ...context, status: "missing" };
  }

  const selected = await db.queryOne<ReferenceRow>(
    `SELECT target_id, target_index, label, status, expires_at
     FROM conversation_references
     WHERE chat_session_id = $1 AND shadow_goal_id = $2 AND reference_type = 'product'
       AND target_index IS NULL
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [input.chatSessionId, outcome.shadow_goal_id],
  );
  if (selected?.status === "active" && (!selected.expires_at || selected.expires_at > now)) {
    const target = options.find((option) => option.variantId === selected.target_id);
    if (target) return { ...context, status: "resolved", target };
  }
  if (options.length === 1) return { ...context, status: "resolved", target: options[0] };
  return { ...context, status: options.length > 1 ? "ambiguous" : "missing" };
}
