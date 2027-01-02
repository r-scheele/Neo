import { randomUUID } from "node:crypto";

import { parseNigerianPriceConstraint } from "../commerce/commerce-language";
import { COMMERCE_GOAL_OWNERSHIP } from "../commerce/commerce-conversation-workflow";
import type { SellerWorkflow } from "./conversation-reference";
import type { AppDatabase } from "./db";
import type { ConversationToolExecution } from "./conversation-plan";
import type {
  CommerceSessionState,
  ConversationDecisionTrace,
  ConversationIntentType,
  ConversationStateChange,
} from "./conversation-state";
import type { BuyerDiscoveryOutcomeContext, PolicyConstraintKind } from "./conversation-policy";

export const CONVERSATION_SHADOW_SCHEMA_VERSION = "neo-conversation-shadow-v1" as const;
export const CONVERSATION_SHADOW_ROLE = COMMERCE_GOAL_OWNERSHIP.checkpointMemory;
const SHADOW_GOAL_TTL_MS = 24 * 60 * 60 * 1_000;

export async function completeSupportHandoffShadowGoal(
  db: AppDatabase,
  input: { chatSessionId: string; now: string },
): Promise<void> {
  await db.execute(
    `UPDATE conversation_shadow_goals
     SET status = 'completed', completed_at = $1, updated_at = $1
     WHERE chat_session_id = $2 AND goal_type = 'support_handoff' AND status = 'escalated'`,
    [input.now, input.chatSessionId],
  );
}

export async function recordSellerWorkflowShadowTurn(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    actorUserId: string;
    messageEventId: string;
    workflow?: SellerWorkflow;
    operation?: "resume" | "complete" | "abandon";
    goalId?: string;
    checkpoint: string;
    checkpointData?: Record<string, unknown>;
    merchantId?: string;
    target?: { type: "seller_order" | "seller_customer"; id: string; label?: string };
    completed?: boolean;
    interruptsSellerGoal: boolean;
    now: string;
  },
): Promise<void> {
  await expireShadowGoals(db, input.chatSessionId, input.now);
  if (!input.workflow) {
    if (input.interruptsSellerGoal) await suspendActiveSellerWorkflowGoals(db, input.chatSessionId, input.messageEventId, input.now);
    return;
  }
  await db.execute(
    `UPDATE conversation_shadow_goals
     SET status = 'suspended', last_message_event_id = $1, updated_at = $2
     WHERE chat_session_id = $3 AND goal_type IN ('seller_registration', 'product_creation', 'seller_payouts', 'seller_orders', 'seller_customers')
       AND goal_type <> $4 AND status = 'active'`,
    [input.messageEventId, input.now, input.chatSessionId, input.workflow],
  );

  if (input.operation === "complete" || input.operation === "abandon") {
    if (!input.goalId) return;
    const status = input.operation === "complete" ? "completed" : "abandoned";
    const changed = await db.execute(
      `UPDATE conversation_shadow_goals
       SET status = $1, checkpoint = $2, checkpoint_data_json = '{}', last_message_event_id = $3, updated_at = $4, completed_at = $4
       WHERE id = $5 AND chat_session_id = $6 AND goal_type = $7 AND status IN ('active', 'suspended')`,
      [status, input.checkpoint, input.messageEventId, input.now, input.goalId, input.chatSessionId, input.workflow],
    );
    if (changed.changes === 1) await expireGoalMemory(db, input.goalId, input.now);
    return;
  }

  let goal = await activeSellerWorkflowGoal(db, input.chatSessionId, input.workflow);
  if (!goal && input.operation === "resume") {
    const resumed = await db.execute(
      `UPDATE conversation_shadow_goals
       SET status = 'active', last_message_event_id = $1, updated_at = $2, expires_at = $3
       WHERE id = $4 AND chat_session_id = $5 AND goal_type = $6 AND status = 'suspended'`,
      [input.messageEventId, input.now, shadowGoalExpiresAt(input.now), input.goalId ?? "", input.chatSessionId, input.workflow],
    );
    if (resumed.changes === 1) goal = await activeSellerWorkflowGoal(db, input.chatSessionId, input.workflow);
  }
  if (!goal && input.completed) return;
  if (!goal) {
    const id = randomUUID();
    await db.execute(
      `INSERT INTO conversation_shadow_goals (
        id, chat_session_id, actor_user_id, goal_type, status, schema_version, checkpoint, checkpoint_data_json, blocker,
        resume_policy, parent_goal_id, source_message_event_id, last_message_event_id,
        created_at, updated_at, completed_at, expires_at
      ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, NULL,
        'resume_if_fresh_then_revalidate', NULL, $8, $8, $9, $9, NULL, $10)`,
      [id, input.chatSessionId, input.actorUserId, input.workflow, CONVERSATION_SHADOW_SCHEMA_VERSION,
      input.checkpoint, JSON.stringify(input.checkpointData ?? {}), input.messageEventId, input.now, shadowGoalExpiresAt(input.now)],
    );
    goal = await activeSellerWorkflowGoal(db, input.chatSessionId, input.workflow);
  }
  if (!goal) throw new Error(`Could not create ${input.workflow} shadow goal.`);

  await db.execute(
    `UPDATE conversation_shadow_goals
     SET checkpoint = $1, checkpoint_data_json = $2, last_message_event_id = $3, updated_at = $4, expires_at = $5
     WHERE id = $6 AND status = 'active'`,
    [input.checkpoint, JSON.stringify(input.checkpointData ?? {}), input.messageEventId, input.now, shadowGoalExpiresAt(input.now), goal.id],
  );
  await db.execute(
    `UPDATE conversation_references SET status = 'expired', updated_at = $1
     WHERE shadow_goal_id = $2 AND reference_type = 'previous_response'
       AND target_type IN ('seller_merchant', 'seller_order', 'seller_customer') AND status = 'active'`,
    [input.now, goal.id],
  );
  if (input.merchantId) {
    await upsertReference(db, {
      goalId: goal.id,
      chatSessionId: input.chatSessionId,
      messageEventId: input.messageEventId,
      referenceType: "previous_response",
      targetType: "seller_merchant",
      targetId: input.merchantId,
      label: sellerWorkflowLabel(input.workflow),
      now: input.now,
    });
  }
  if (input.target) {
    await upsertReference(db, {
      goalId: goal.id,
      chatSessionId: input.chatSessionId,
      messageEventId: input.messageEventId,
      referenceType: "previous_response",
      targetType: input.target.type,
      targetId: input.target.id,
      label: input.target.label,
      now: input.now,
    });
  }
  if (input.completed) {
    await db.execute(
      `UPDATE conversation_shadow_goals
       SET status = 'completed', completed_at = $1, updated_at = $1
       WHERE id = $2 AND status = 'active'`,
      [input.now, goal.id],
    );
    await expireGoalMemory(db, goal.id, input.now);
  }
}

export async function latestBuyerDiscoveryOutcome(
  db: AppDatabase,
  chatSessionId: string,
): Promise<BuyerDiscoveryOutcomeContext | undefined> {
  const row = await db.queryOne<{
    id: string;
    outcome_type: "results" | "no_results";
    canonical_query: string | null;
    message_event_id: string;
    constraints_snapshot_json: string;
  }>(
    `SELECT o.id, o.outcome_type, o.canonical_query, o.message_event_id, o.constraints_snapshot_json
     FROM conversation_outcomes o
     JOIN conversation_tool_runs r ON r.id = o.tool_run_id AND r.tool_name = 'search_products'
     WHERE o.chat_session_id = $1 AND o.outcome_type IN ('results', 'no_results')
     ORDER BY o.created_at DESC, o.id DESC LIMIT 1`,
    [chatSessionId],
  );
  return row ? {
    id: row.id,
    type: row.outcome_type,
    canonicalQuery: row.canonical_query ?? undefined,
    messageEventId: row.message_event_id,
    constraints: policyConstraintSnapshot(row.constraints_snapshot_json),
  } : undefined;
}

function policyConstraintSnapshot(value: string): Partial<Record<PolicyConstraintKind, string | number>> {
  const snapshot = JSON.parse(value) as Partial<Record<ConstraintKind, string | number>>;
  return compact({
    product: snapshot.product_query,
    colour: snapshot.colour,
    size: snapshot.size,
    quantity: snapshot.quantity,
    location: snapshot.location,
    delivery_timing: snapshot.delivery_timing,
    minimum_price_naira: snapshot.minimum_price_naira,
    maximum_price_naira: snapshot.maximum_price_naira,
  });
}

type ConstraintKind =
  | "product_query"
  | "colour"
  | "size"
  | "quantity"
  | "location"
  | "delivery_timing"
  | "minimum_price_naira"
  | "maximum_price_naira";

type ConstraintValue = string | number;
type ConstraintProvenance = "explicit_user" | "deterministic_parser" | "model_interpretation";

type ShadowGoalRow = {
  id: string;
  chat_session_id: string;
  actor_user_id: string;
  goal_type: string;
  status: string;
  schema_version: string;
  checkpoint: string;
  checkpoint_data_json: string;
  blocker: string | null;
  resume_policy: string;
  parent_goal_id: string | null;
  source_message_event_id: string;
  last_message_event_id: string;
  created_at: string;
  updated_at: string;
};

type ConstraintRow = {
  id: string;
  shadow_goal_id: string;
  constraint_kind: ConstraintKind;
  normalized_value_json: string;
  provenance: string;
  confidence: number | null;
  lifecycle: string;
  persistence_scope: string;
  source_message_event_id: string;
  last_observed_message_event_id: string;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
};

type OutcomeRow = {
  id: string;
  shadow_goal_id: string | null;
  decision_id: string;
  message_event_id: string;
  tool_run_id: string | null;
  outcome_type: string;
  canonical_query: string | null;
  constraints_snapshot_json: string;
  result_ids_json: string;
  result_count: number;
  blocker: string | null;
  failure_class: string | null;
  next_step: string;
  schema_version: string;
  created_at: string;
};

type ReferenceRow = {
  id: string;
  shadow_goal_id: string | null;
  outcome_id: string | null;
  source_message_event_id: string;
  reference_type: string;
  target_type: string;
  target_id: string;
  target_index: number | null;
  label: string | null;
  status: string;
  schema_version: string;
  created_at: string;
  updated_at: string;
};

const COMMERCE_GOAL_INTENTS = new Set<ConversationIntentType>([
  "search_products",
  "select_product",
  "modify_cart",
  "ask_product_question",
  "ask_delivery_question",
  "ask_trust_question",
  "start_checkout",
]);

export async function recordConversationShadowTurn(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    actorUserId: string;
    messageEventId: string;
    decisionId: string;
    body: string;
    primaryIntent: ConversationIntentType;
    trace: ConversationDecisionTrace;
    previousState: CommerceSessionState;
    nextState: CommerceSessionState;
    toolExecutions: ConversationToolExecution[];
    responseState: string;
    confidence: number;
    workflowIntent: string;
    interruptsBuyerGoal: boolean;
    goalOperation?: "start" | "continue" | "suspend" | "switch" | "resume" | "complete" | "abandon";
    boundedReferenceStatus?: "resolved" | "ambiguous" | "missing" | "expired";
    dependentWorkflow?: "order_tracking" | "support_handoff";
    context?: { cartId?: string; orderId?: string; orderNumber?: string };
    now: string;
  },
): Promise<void> {
  await expireShadowGoals(db, input.chatSessionId, input.now);
  if (input.dependentWorkflow) {
    const parent = await latestResumableBuyerGoal(db, input.chatSessionId, input.now);
    const suspendsParent = input.dependentWorkflow === "order_tracking" || input.interruptsBuyerGoal;
    if (parent?.status === "active" && suspendsParent) {
      await suspendActiveShadowGoal(db, input.chatSessionId, input.messageEventId, input.now);
    }
    await recordDependentWorkflowGoal(db, {
      chatSessionId: input.chatSessionId,
      actorUserId: input.actorUserId,
      messageEventId: input.messageEventId,
      parentGoalId: parent?.id,
      workflow: input.dependentWorkflow,
      checkpoint: input.responseState,
      now: input.now,
    });
    return;
  }
  if (input.goalOperation === "complete" || input.goalOperation === "abandon") {
    await closeBuyerShadowGoal(db, input.chatSessionId, input.messageEventId, input.goalOperation, input.now);
    return;
  }
  if (input.boundedReferenceStatus === "missing" || input.boundedReferenceStatus === "expired") return;
  if (input.workflowIntent !== "buyer_discovery") {
    if (input.interruptsBuyerGoal || input.goalOperation === "suspend") {
      await suspendActiveShadowGoal(db, input.chatSessionId, input.messageEventId, input.now);
    }
    return;
  }
  if (!COMMERCE_GOAL_INTENTS.has(input.primaryIntent) && !input.context?.cartId && !input.context?.orderId) return;

  const searchExecution = input.toolExecutions.find((execution) => execution.tool === "search_products");
  const blockedExecution = input.toolExecutions.find((execution) => execution.status === "blocked");
  const checkpoint = shadowCheckpoint(input.responseState, searchExecution, blockedExecution);
  if (input.goalOperation === "switch") await suspendActiveShadowGoal(db, input.chatSessionId, input.messageEventId, input.now);
  const goal = input.goalOperation === "switch"
    ? await createShadowGoal(db, {
        chatSessionId: input.chatSessionId,
        actorUserId: input.actorUserId,
        messageEventId: input.messageEventId,
        checkpoint,
        now: input.now,
      })
    : await activeShadowGoal(db, input.chatSessionId)
      ?? await resumeShadowGoal(db, input.chatSessionId, input.messageEventId, input.now)
      ?? await createShadowGoal(db, {
        chatSessionId: input.chatSessionId,
        actorUserId: input.actorUserId,
        messageEventId: input.messageEventId,
        checkpoint,
        now: input.now,
      });

  await db.execute(
    `UPDATE conversation_shadow_goals
     SET checkpoint = $1, blocker = $2, last_message_event_id = $3, updated_at = $4, expires_at = $5
     WHERE id = $6`,
    [checkpoint, blockedExecution?.blocker ?? null, input.messageEventId, input.now, shadowGoalExpiresAt(input.now), goal.id],
  );

  await syncShadowConstraints(db, {
    goalId: goal.id,
    chatSessionId: input.chatSessionId,
    messageEventId: input.messageEventId,
    body: input.body,
    trace: input.trace,
    state: input.nextState,
    confidence: input.confidence,
    now: input.now,
  });

  await upsertReference(db, {
    goalId: goal.id,
    chatSessionId: input.chatSessionId,
    messageEventId: input.messageEventId,
    referenceType: "active_goal",
    targetType: "conversation_shadow_goal",
    targetId: goal.id,
    now: input.now,
  });

  if (searchExecution) {
    await recordSearchOutcome(db, {
      goalId: goal.id,
      chatSessionId: input.chatSessionId,
      messageEventId: input.messageEventId,
      decisionId: input.decisionId,
      execution: searchExecution,
      state: input.nextState,
      responseState: input.responseState,
      now: input.now,
    });
  }
  if (blockedExecution && blockedExecution !== searchExecution) {
    await recordBlockedOutcome(db, {
      goalId: goal.id,
      chatSessionId: input.chatSessionId,
      messageEventId: input.messageEventId,
      decisionId: input.decisionId,
      execution: blockedExecution,
      state: input.nextState,
      now: input.now,
    });
  } else if (!searchExecution && (input.trace.missingInformation.length > 0 || input.responseState.includes("clarif"))) {
    await recordClarificationOutcome(db, {
      goalId: goal.id,
      chatSessionId: input.chatSessionId,
      messageEventId: input.messageEventId,
      decisionId: input.decisionId,
      state: input.nextState,
      now: input.now,
    });
  }
  await recordAuthoritativeReferences(db, {
    goalId: goal.id,
    chatSessionId: input.chatSessionId,
    messageEventId: input.messageEventId,
    previousState: input.previousState,
    nextState: input.nextState,
    context: input.context,
    now: input.now,
  });
}

async function recordBlockedOutcome(
  db: AppDatabase,
  input: {
    goalId: string;
    chatSessionId: string;
    messageEventId: string;
    decisionId: string;
    execution: ConversationToolExecution;
    state: CommerceSessionState;
    now: string;
  },
): Promise<void> {
  const toolRun = await db.queryOne<{ id: string }>(
    `SELECT id FROM conversation_tool_runs WHERE decision_id = $1 AND tool_name = $2`,
    [input.decisionId, input.execution.tool],
  );
  await db.execute(
    `INSERT INTO conversation_outcomes (
      id, shadow_goal_id, chat_session_id, decision_id, message_event_id, tool_run_id, outcome_type,
      canonical_query, constraints_snapshot_json, result_ids_json, result_count, blocker, failure_class,
      next_step, schema_version, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, 'blocked', $7, $8, '[]', 0, $9, 'tool_blocked',
      'resolve_blocker', $10, $11)
    ON CONFLICT(decision_id, outcome_type) DO NOTHING`,
    [randomUUID(), input.goalId, input.chatSessionId, input.decisionId, input.messageEventId,
    toolRun?.id ?? null, input.state.buyer.productQuery ?? null, JSON.stringify(constraintValues(input.state)),
    input.execution.blocker ?? null, CONVERSATION_SHADOW_SCHEMA_VERSION, input.now],
  );
}

export type ConversationShadowIntegrityIssue = {
  code: string;
  detail: string;
};

export async function backfillDerivableConversationOutcomes(
  db: AppDatabase,
  options: { apply?: boolean; limit?: number } = {},
): Promise<{ candidates: number; written: number; skipped: number; applied: boolean }> {
  const limit = Math.max(1, Math.min(5_000, Math.trunc(options.limit ?? 500)));
  const rows = await db.query<{
    decision_id: string;
    chat_session_id: string;
    message_event_id: string;
    tool_run_id: string;
    status: ConversationToolExecution["status"];
    result_json: string | null;
    blocker: string | null;
    next_state_json: string;
    created_at: string;
  }>(
    `SELECT d.id AS decision_id, d.chat_session_id, d.message_event_id, r.id AS tool_run_id,
       r.status, r.result_json, r.blocker, d.next_state_json, r.created_at
     FROM conversation_tool_runs r
     JOIN conversation_decisions d ON d.id = r.decision_id
     LEFT JOIN conversation_outcomes o ON o.decision_id = d.id
     WHERE r.tool_name = 'search_products' AND o.id IS NULL
     ORDER BY r.created_at ASC, r.id ASC LIMIT $1`,
    [limit],
  );
  let written = 0;
  let skipped = 0;
  for (const row of rows) {
    try {
      const state = JSON.parse(row.next_state_json) as CommerceSessionState;
      const execution: ConversationToolExecution = {
        tool: "search_products",
        status: row.status,
        result: row.result_json ? JSON.parse(row.result_json) as ConversationToolExecution["result"] : undefined,
        blocker: row.blocker ?? undefined,
      };
      const result = searchResult(execution);
      if (execution.status === "executed" && !result) {
        skipped += 1;
        continue;
      }
      if (!options.apply) continue;
      const resultIds = result?.matches.map((match) => ({ productId: match.productId, variantId: match.variantId })) ?? [];
      const outcomeType = execution.status === "blocked" ? "blocked" : resultIds.length === 0 ? "no_results" : "results";
      await db.execute(
        `INSERT INTO conversation_outcomes (
          id, shadow_goal_id, chat_session_id, decision_id, message_event_id, tool_run_id, outcome_type,
          canonical_query, constraints_snapshot_json, result_ids_json, result_count, blocker, failure_class,
          next_step, schema_version, created_at
        ) VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, $12, $13, $14)
        ON CONFLICT(decision_id, outcome_type) DO NOTHING`,
        [randomUUID(), row.chat_session_id, row.decision_id, row.message_event_id, row.tool_run_id,
        outcomeType, result?.query ?? state.buyer.productQuery ?? null, JSON.stringify(constraintValues(state)),
        JSON.stringify(resultIds), resultIds.length, row.blocker,
        outcomeType === "results" ? "select_product" : outcomeType === "no_results" ? "refine_constraints" : "resolve_blocker",
        CONVERSATION_SHADOW_SCHEMA_VERSION, row.created_at],
      );
      written += 1;
    } catch {
      skipped += 1;
    }
  }
  return { candidates: rows.length, written, skipped, applied: options.apply === true };
}

export async function conversationShadowIntegrity(
  db: AppDatabase,
  chatSessionId: string,
): Promise<ConversationShadowIntegrityIssue[]> {
  const issues: ConversationShadowIntegrityIssue[] = [];
  const activeGoalCount = await db.queryOne<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND status = 'active'`,
    [chatSessionId],
  );
  if (Number(activeGoalCount?.count ?? 0) > 1) {
    issues.push({ code: "multiple_active_goals", detail: "The session has more than one active shadow goal." });
  }

  const mismatchedConstraints = await db.queryOne<{ count: number | string }>(
    `SELECT COUNT(*) AS count
     FROM conversation_goal_constraints c
     JOIN conversation_shadow_goals g ON g.id = c.shadow_goal_id
     WHERE c.chat_session_id = $1 AND g.chat_session_id <> c.chat_session_id`,
    [chatSessionId],
  );
  if (Number(mismatchedConstraints?.count ?? 0) > 0) {
    issues.push({ code: "constraint_session_mismatch", detail: "A constraint points to a goal in another session." });
  }

  const mismatchedOutcomes = await db.queryOne<{ count: number | string }>(
    `SELECT COUNT(*) AS count
     FROM conversation_outcomes o
     JOIN conversation_decisions d ON d.id = o.decision_id
     WHERE o.chat_session_id = $1
       AND (d.chat_session_id <> o.chat_session_id OR d.message_event_id <> o.message_event_id)`,
    [chatSessionId],
  );
  if (Number(mismatchedOutcomes?.count ?? 0) > 0) {
    issues.push({ code: "outcome_provenance_mismatch", detail: "An outcome does not match its decision or source event." });
  }

  const mismatchedReferences = await db.queryOne<{ count: number | string }>(
    `SELECT COUNT(*) AS count
     FROM conversation_references r
     LEFT JOIN conversation_outcomes o ON o.id = r.outcome_id
     WHERE r.chat_session_id = $1
       AND r.outcome_id IS NOT NULL
       AND (o.id IS NULL OR o.chat_session_id <> r.chat_session_id)`,
    [chatSessionId],
  );
  if (Number(mismatchedReferences?.count ?? 0) > 0) {
    issues.push({ code: "reference_outcome_mismatch", detail: "A reference points to an outcome in another session." });
  }
  return issues;
}

export type ConversationShadowTrace = {
  session: { id: string; phoneNumber: string; currentIntent: string; state: string; stateVersion: number };
  messages: Array<{ id: string; direction: string; body: string; createdAt: string }>;
  goals: Array<Record<string, unknown>>;
  constraints: Array<Record<string, unknown>>;
  outcomes: Array<Record<string, unknown>>;
  references: Array<Record<string, unknown>>;
  responseCompositions: Array<Record<string, unknown>>;
  integrityIssues: ConversationShadowIntegrityIssue[];
};

export async function conversationShadowTrace(
  db: AppDatabase,
  chatSessionId: string,
): Promise<ConversationShadowTrace | undefined> {
  const session = await db.queryOne<{
    id: string;
    phone_number: string;
    current_intent: string;
    state: string;
    state_version: number;
  }>(
    `SELECT id, phone_number, current_intent, state, state_version
     FROM chat_sessions WHERE id = $1`,
    [chatSessionId],
  );
  if (!session) return undefined;

  const [messages, goals, constraints, outcomes, references, responseCompositions, integrityIssues] = await Promise.all([
    db.query<{ id: string; direction: string; body: string; created_at: string }>(
      `SELECT id, direction, body, created_at FROM message_events
       WHERE chat_session_id = $1 ORDER BY created_at DESC, id DESC LIMIT 20`,
      [chatSessionId],
    ),
    db.query<ShadowGoalRow>(
      `SELECT * FROM conversation_shadow_goals
       WHERE chat_session_id = $1 ORDER BY updated_at DESC, id DESC LIMIT 20`,
      [chatSessionId],
    ),
    db.query<ConstraintRow>(
      `SELECT * FROM conversation_goal_constraints
       WHERE chat_session_id = $1 ORDER BY updated_at DESC, id DESC LIMIT 100`,
      [chatSessionId],
    ),
    db.query<OutcomeRow>(
      `SELECT * FROM conversation_outcomes
       WHERE chat_session_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100`,
      [chatSessionId],
    ),
    db.query<ReferenceRow>(
      `SELECT * FROM conversation_references
       WHERE chat_session_id = $1 ORDER BY updated_at DESC, id DESC LIMIT 100`,
      [chatSessionId],
    ),
    db.query<{
      id: string;
      message_event_id: string;
      response_composer_version: string;
      response_composition_json: string;
      created_at: string;
    }>(
      `SELECT id, message_event_id, response_composer_version, response_composition_json, created_at
       FROM conversation_decisions
       WHERE chat_session_id = $1 AND response_composition_json IS NOT NULL
       ORDER BY created_at DESC, id DESC LIMIT 20`,
      [chatSessionId],
    ),
    conversationShadowIntegrity(db, chatSessionId),
  ]);

  return {
    session: {
      id: session.id,
      phoneNumber: maskPhoneNumber(session.phone_number),
      currentIntent: session.current_intent,
      state: session.state,
      stateVersion: Number(session.state_version),
    },
    messages: messages.reverse().map((message) => ({
      id: message.id,
      direction: message.direction,
      body: redactConversationText(message.body),
      createdAt: message.created_at,
    })),
    goals: goals.map((goal) => ({
      id: goal.id,
      type: goal.goal_type,
      status: goal.status,
      schemaVersion: goal.schema_version,
      checkpoint: goal.checkpoint,
      checkpointData: redactTraceValue(JSON.parse(goal.checkpoint_data_json) as unknown),
      blocker: goal.blocker,
      resumePolicy: goal.resume_policy,
      parentGoalId: goal.parent_goal_id,
      sourceMessageEventId: goal.source_message_event_id,
      lastMessageEventId: goal.last_message_event_id,
      createdAt: goal.created_at,
      updatedAt: goal.updated_at,
    })),
    constraints: constraints.map((constraint) => ({
      id: constraint.id,
      goalId: constraint.shadow_goal_id,
      kind: constraint.constraint_kind,
      value: JSON.parse(constraint.normalized_value_json) as unknown,
      provenance: constraint.provenance,
      confidence: constraint.confidence,
      lifecycle: constraint.lifecycle,
      persistenceScope: constraint.persistence_scope,
      sourceMessageEventId: constraint.source_message_event_id,
      lastObservedMessageEventId: constraint.last_observed_message_event_id,
      createdAt: constraint.created_at,
      updatedAt: constraint.updated_at,
      endedAt: constraint.ended_at,
    })),
    outcomes: outcomes.map((outcome) => ({
      id: outcome.id,
      goalId: outcome.shadow_goal_id,
      decisionId: outcome.decision_id,
      messageEventId: outcome.message_event_id,
      toolRunId: outcome.tool_run_id,
      type: outcome.outcome_type,
      canonicalQuery: outcome.canonical_query,
      constraints: JSON.parse(outcome.constraints_snapshot_json) as unknown,
      resultIds: JSON.parse(outcome.result_ids_json) as unknown,
      resultCount: Number(outcome.result_count),
      blocker: outcome.blocker,
      failureClass: outcome.failure_class,
      nextStep: outcome.next_step,
      schemaVersion: outcome.schema_version,
      createdAt: outcome.created_at,
    })),
    references: references.map((reference) => ({
      id: reference.id,
      goalId: reference.shadow_goal_id,
      outcomeId: reference.outcome_id,
      sourceMessageEventId: reference.source_message_event_id,
      type: reference.reference_type,
      targetType: reference.target_type,
      targetId: reference.target_id,
      targetIndex: reference.target_index,
      label: reference.label,
      status: reference.status,
      schemaVersion: reference.schema_version,
      createdAt: reference.created_at,
      updatedAt: reference.updated_at,
    })),
    responseCompositions: responseCompositions.map((composition) => ({
      decisionId: composition.id,
      messageEventId: composition.message_event_id,
      composerVersion: composition.response_composer_version,
      composition: redactTraceValue(JSON.parse(composition.response_composition_json) as unknown),
      createdAt: composition.created_at,
    })),
    integrityIssues,
  };
}

function redactTraceValue(value: unknown): unknown {
  return JSON.parse(redactConversationText(JSON.stringify(value))) as unknown;
}

export function redactConversationText(value: string): string {
  return value
    // Takes each run of address characters once. Looking for "@" from every character of a long run froze the server.
    .replace(/[A-Z0-9._%+-]+(@[A-Z0-9.-]+\.[A-Z]{2,})?/gi, (run, domain?: string) => domain ? "[redacted-email]" : run)
    .replace(/(?:\+?234|0)[\s()-]*[789][\d\s()-]{8,12}/g, "[redacted-phone]")
    .replace(/\b\d{10}\b/g, "[redacted-account]")
    .replace(/\b\d{11}\b/g, "[redacted-id]")
    .replace(/\b(?:token|code|otp)\s*(?:[:=]\s*)?[A-Za-z0-9_-]{6,}\b/gi, "[redacted-secret]");
}

function maskPhoneNumber(value: string): string {
  const visible = value.replace(/\D/g, "");
  return visible.length >= 4 ? `***${visible.slice(-4)}` : "***";
}

async function activeSellerWorkflowGoal(
  db: AppDatabase,
  chatSessionId: string,
  workflow: SellerWorkflow,
): Promise<ShadowGoalRow | undefined> {
  return await db.queryOne<ShadowGoalRow>(
    `SELECT * FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND goal_type = $2 AND status = 'active'
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [chatSessionId, workflow],
  );
}

async function suspendActiveSellerWorkflowGoals(
  db: AppDatabase,
  chatSessionId: string,
  messageEventId: string,
  now: string,
): Promise<void> {
  await db.execute(
    `UPDATE conversation_shadow_goals
     SET status = 'suspended', last_message_event_id = $1, updated_at = $2
     WHERE chat_session_id = $3 AND goal_type IN ('seller_registration', 'product_creation', 'seller_payouts', 'seller_orders', 'seller_customers') AND status = 'active'`,
    [messageEventId, now, chatSessionId],
  );
}

function sellerWorkflowLabel(workflow: SellerWorkflow): string {
  return {
    seller_registration: "seller setup",
    product_creation: "product listing",
    seller_payouts: "seller payouts",
    seller_orders: "seller order work",
    seller_customers: "customer follow-up work",
  }[workflow];
}

async function activeShadowGoal(db: AppDatabase, chatSessionId: string): Promise<ShadowGoalRow | undefined> {
  return await db.queryOne<ShadowGoalRow>(
    `SELECT * FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND goal_type = 'buyer_commerce' AND status = 'active'
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [chatSessionId],
  );
}

async function latestResumableBuyerGoal(db: AppDatabase, chatSessionId: string, now: string): Promise<ShadowGoalRow | undefined> {
  return await db.queryOne<ShadowGoalRow>(
    `SELECT * FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND goal_type = 'buyer_commerce' AND status IN ('active', 'suspended')
       AND (expires_at IS NULL OR expires_at > $2)
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, id DESC LIMIT 1`,
    [chatSessionId, now],
  );
}

async function resumeShadowGoal(
  db: AppDatabase,
  chatSessionId: string,
  messageEventId: string,
  now: string,
): Promise<ShadowGoalRow | undefined> {
  const suspended = await db.queryOne<ShadowGoalRow>(
    `SELECT * FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND goal_type = 'buyer_commerce' AND status = 'suspended'
       AND (expires_at IS NULL OR expires_at > $2)
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [chatSessionId, now],
  );
  if (!suspended) return undefined;
  const changed = await db.execute(
    `UPDATE conversation_shadow_goals
     SET status = 'active', last_message_event_id = $1, updated_at = $2, expires_at = $3
     WHERE id = $4 AND status = 'suspended'`,
    [messageEventId, now, shadowGoalExpiresAt(now), suspended.id],
  );
  if (changed.changes !== 1) return undefined;
  return await activeShadowGoal(db, chatSessionId);
}

async function recordDependentWorkflowGoal(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    actorUserId: string;
    messageEventId: string;
    parentGoalId?: string;
    workflow: "order_tracking" | "support_handoff";
    checkpoint: string;
    now: string;
  },
): Promise<void> {
  const goalType = input.workflow === "order_tracking" ? "buyer_order_tracking" : "support_handoff";
  const status = input.workflow === "order_tracking" ? "completed" : "escalated";
  if (status === "escalated") {
    const existing = await db.queryOne<{ id: string }>(
      `SELECT id FROM conversation_shadow_goals
       WHERE chat_session_id = $1 AND goal_type = $2 AND status = 'escalated'
       ORDER BY updated_at DESC, id DESC LIMIT 1`,
      [input.chatSessionId, goalType],
    );
    if (existing) {
      await db.execute(
        `UPDATE conversation_shadow_goals
         SET checkpoint = $1, last_message_event_id = $2, updated_at = $3
         WHERE id = $4 AND status = 'escalated'`,
        [input.checkpoint, input.messageEventId, input.now, existing.id],
      );
      return;
    }
  }

  await db.execute(
    `INSERT INTO conversation_shadow_goals (
      id, chat_session_id, actor_user_id, goal_type, status, schema_version, checkpoint, blocker,
      resume_policy, parent_goal_id, source_message_event_id, last_message_event_id,
      created_at, updated_at, completed_at, expires_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL,
      'return_to_parent_if_fresh', $8, $9, $9, $10, $10, $11, $12)`,
    [randomUUID(), input.chatSessionId, input.actorUserId, goalType, status, CONVERSATION_SHADOW_SCHEMA_VERSION,
    input.checkpoint, input.parentGoalId ?? null, input.messageEventId, input.now,
    status === "completed" ? input.now : null, shadowGoalExpiresAt(input.now)],
  );
}

async function suspendActiveShadowGoal(
  db: AppDatabase,
  chatSessionId: string,
  messageEventId: string,
  now: string,
): Promise<void> {
  await db.execute(
    `UPDATE conversation_shadow_goals
     SET status = 'suspended', last_message_event_id = $1, updated_at = $2
     WHERE chat_session_id = $3 AND goal_type = 'buyer_commerce' AND status = 'active'`,
    [messageEventId, now, chatSessionId],
  );
}

async function closeBuyerShadowGoal(
  db: AppDatabase,
  chatSessionId: string,
  messageEventId: string,
  operation: "complete" | "abandon",
  now: string,
): Promise<void> {
  const goals = await db.query<{ id: string }>(
    `SELECT id FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND goal_type = 'buyer_commerce' AND status IN ('active', 'suspended')`,
    [chatSessionId],
  );
  const status = operation === "complete" ? "completed" : "abandoned";
  for (const goal of goals) {
    await db.execute(
      `UPDATE conversation_shadow_goals
       SET status = $1, checkpoint = $2, last_message_event_id = $3, updated_at = $4, completed_at = $4
       WHERE id = $5 AND status IN ('active', 'suspended')`,
      [status, operation === "complete" ? "completed_by_buyer" : "abandoned_by_buyer", messageEventId, now, goal.id],
    );
    await expireGoalMemory(db, goal.id, now);
  }
}

async function expireShadowGoals(db: AppDatabase, chatSessionId: string, now: string): Promise<void> {
  const expired = await db.query<{ id: string }>(
    `SELECT id FROM conversation_shadow_goals
     WHERE chat_session_id = $1 AND status IN ('active', 'suspended')
       AND expires_at IS NOT NULL AND expires_at <= $2`,
    [chatSessionId, now],
  );
  for (const goal of expired) {
    await db.execute(
      `UPDATE conversation_shadow_goals
       SET status = 'abandoned', updated_at = $1, completed_at = $1
       WHERE id = $2 AND status IN ('active', 'suspended')`,
      [now, goal.id],
    );
    await expireGoalMemory(db, goal.id, now);
  }
}

async function expireGoalMemory(db: AppDatabase, goalId: string, now: string): Promise<void> {
  await db.execute(
    `UPDATE conversation_goal_constraints
     SET lifecycle = 'expired', ended_at = COALESCE(ended_at, $1), updated_at = $1
     WHERE shadow_goal_id = $2 AND lifecycle = 'active'`,
    [now, goalId],
  );
  await db.execute(
    `UPDATE conversation_references SET status = 'expired', updated_at = $1
     WHERE shadow_goal_id = $2 AND status = 'active'`,
    [now, goalId],
  );
}

function shadowGoalExpiresAt(now: string): string {
  return new Date(Date.parse(now) + SHADOW_GOAL_TTL_MS).toISOString();
}

async function createShadowGoal(
  db: AppDatabase,
  input: { chatSessionId: string; actorUserId: string; messageEventId: string; checkpoint: string; now: string },
): Promise<ShadowGoalRow> {
  const id = randomUUID();
  await db.execute(
    `INSERT INTO conversation_shadow_goals (
      id, chat_session_id, actor_user_id, goal_type, status, schema_version, checkpoint, blocker,
      resume_policy, parent_goal_id, source_message_event_id, last_message_event_id,
      created_at, updated_at, completed_at, expires_at
    ) VALUES ($1, $2, $3, 'buyer_commerce', 'active', $4, $5, NULL,
      'resume_if_fresh_then_revalidate', NULL, $6, $6, $7, $7, NULL, $8)`,
    [id, input.chatSessionId, input.actorUserId, CONVERSATION_SHADOW_SCHEMA_VERSION, input.checkpoint,
    input.messageEventId, input.now, shadowGoalExpiresAt(input.now)],
  );
  return (await activeShadowGoal(db, input.chatSessionId))!;
}

async function syncShadowConstraints(
  db: AppDatabase,
  input: {
    goalId: string;
    chatSessionId: string;
    messageEventId: string;
    body: string;
    trace: ConversationDecisionTrace;
    state: CommerceSessionState;
    confidence: number;
    now: string;
  },
): Promise<void> {
  const values = constraintValues(input.state);
  const price = parseNigerianPriceConstraint(input.body);
  const clearPaths = new Set(input.trace.proposedStateChanges.filter((change) => change.operation === "clear").map((change) => change.path));
  for (const kind of CONSTRAINT_KINDS) {
    const value = values[kind];
    const existing = await db.queryOne<ConstraintRow>(
      `SELECT * FROM conversation_goal_constraints
       WHERE shadow_goal_id = $1 AND constraint_kind = $2 AND lifecycle = 'active'
       ORDER BY updated_at DESC, id DESC LIMIT 1`,
      [input.goalId, kind],
    );
    if (value === undefined) {
      if (existing) {
        const lifecycle = clearPaths.has(statePathForConstraint(kind)) ? "relaxed" : "superseded";
        await db.execute(
          `UPDATE conversation_goal_constraints SET lifecycle = $1, ended_at = $2, updated_at = $2,
           last_observed_message_event_id = $3 WHERE id = $4`,
          [lifecycle, input.now, input.messageEventId, existing.id],
        );
      }
      continue;
    }
    if (existing && sameJsonValue(existing.normalized_value_json, value)) {
      await db.execute(
        `UPDATE conversation_goal_constraints
         SET last_observed_message_event_id = $1, updated_at = $2 WHERE id = $3`,
        [input.messageEventId, input.now, existing.id],
      );
      continue;
    }
    if (existing) {
      await db.execute(
        `UPDATE conversation_goal_constraints SET lifecycle = 'superseded', ended_at = $1, updated_at = $1,
         last_observed_message_event_id = $2 WHERE id = $3`,
        [input.now, input.messageEventId, existing.id],
      );
    }
    await db.execute(
      `INSERT INTO conversation_goal_constraints (
        id, shadow_goal_id, chat_session_id, constraint_kind, normalized_value_json, provenance,
        confidence, lifecycle, persistence_scope, schema_version, source_message_event_id,
        last_observed_message_event_id, source_tool_run_id, created_at, updated_at, ended_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9, $10, $10, NULL, $11, $11, NULL)`,
      [randomUUID(), input.goalId, input.chatSessionId, kind, JSON.stringify(value),
      constraintProvenance(kind, value, input.body, price), input.confidence, constraintScope(kind),
      CONVERSATION_SHADOW_SCHEMA_VERSION, input.messageEventId, input.now],
    );
  }
}

async function recordSearchOutcome(
  db: AppDatabase,
  input: {
    goalId: string;
    chatSessionId: string;
    messageEventId: string;
    decisionId: string;
    execution: ConversationToolExecution;
    state: CommerceSessionState;
    responseState: string;
    now: string;
  },
): Promise<void> {
  const toolRun = await db.queryOne<{ id: string }>(
    `SELECT id FROM conversation_tool_runs WHERE decision_id = $1 AND tool_name = 'search_products'`,
    [input.decisionId],
  );
  const result = searchResult(input.execution);
  const resultIds = result?.matches.map((match) => ({ productId: match.productId, variantId: match.variantId })) ?? [];
  const outcomeType = input.execution.status === "blocked" ? "blocked" : resultIds.length === 0 ? "no_results" : "results";
  const outcomeId = randomUUID();
  await db.execute(
    `INSERT INTO conversation_outcomes (
      id, shadow_goal_id, chat_session_id, decision_id, message_event_id, tool_run_id, outcome_type,
      canonical_query, constraints_snapshot_json, result_ids_json, result_count, blocker, failure_class,
      next_step, schema_version, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, $13, $14, $15)
    ON CONFLICT(decision_id, outcome_type) DO NOTHING`,
    [outcomeId, input.goalId, input.chatSessionId, input.decisionId, input.messageEventId, toolRun?.id ?? null,
    outcomeType, result?.query ?? input.state.buyer.productQuery ?? null, JSON.stringify(constraintValues(input.state)),
    JSON.stringify(resultIds), resultIds.length, input.execution.blocker ?? null,
    outcomeType === "results" ? "select_product" : outcomeType === "no_results" ? "refine_constraints" : "resolve_blocker",
    CONVERSATION_SHADOW_SCHEMA_VERSION, input.now],
  );
  const persisted = await db.queryOne<{ id: string }>(
    `SELECT id FROM conversation_outcomes WHERE decision_id = $1 AND outcome_type = $2`,
    [input.decisionId, outcomeType],
  );
  if (!persisted) return;
  await upsertReference(db, {
    goalId: input.goalId,
    chatSessionId: input.chatSessionId,
    outcomeId: persisted.id,
    messageEventId: input.messageEventId,
    referenceType: "result_set",
    targetType: "conversation_outcome",
    targetId: persisted.id,
    now: input.now,
  });
  for (const [index, match] of (result?.matches ?? []).entries()) {
    await upsertReference(db, {
      goalId: input.goalId,
      chatSessionId: input.chatSessionId,
      outcomeId: persisted.id,
      messageEventId: input.messageEventId,
      referenceType: "product",
      targetType: "product_variant",
      targetId: match.variantId,
      targetIndex: index + 1,
      label: match.title,
      now: input.now,
    });
  }
}

async function recordClarificationOutcome(
  db: AppDatabase,
  input: { goalId: string; chatSessionId: string; messageEventId: string; decisionId: string; state: CommerceSessionState; now: string },
): Promise<void> {
  await db.execute(
    `INSERT INTO conversation_outcomes (
      id, shadow_goal_id, chat_session_id, decision_id, message_event_id, tool_run_id, outcome_type,
      canonical_query, constraints_snapshot_json, result_ids_json, result_count, blocker, failure_class,
      next_step, schema_version, created_at
    ) VALUES ($1, $2, $3, $4, $5, NULL, 'clarification', $6, $7, '[]', 0, NULL, NULL,
      'answer_clarification', $8, $9)
    ON CONFLICT(decision_id, outcome_type) DO NOTHING`,
    [randomUUID(), input.goalId, input.chatSessionId, input.decisionId, input.messageEventId,
    input.state.buyer.productQuery ?? null, JSON.stringify(constraintValues(input.state)),
    CONVERSATION_SHADOW_SCHEMA_VERSION, input.now],
  );
}

async function recordAuthoritativeReferences(
  db: AppDatabase,
  input: {
    goalId: string;
    chatSessionId: string;
    messageEventId: string;
    previousState: CommerceSessionState;
    nextState: CommerceSessionState;
    context?: { cartId?: string; orderId?: string; orderNumber?: string };
    now: string;
  },
): Promise<void> {
  const selectedVariantId = input.nextState.buyer.selectedVariantId;
  if (selectedVariantId && selectedVariantId !== input.previousState.buyer.selectedVariantId) {
    const latestOutcome = await db.queryOne<{ id: string }>(
      `SELECT id FROM conversation_outcomes
       WHERE chat_session_id = $1 AND shadow_goal_id = $2 AND outcome_type = 'results'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [input.chatSessionId, input.goalId],
    );
    const source = latestOutcome ? await db.queryOne<{ label: string | null }>(
      `SELECT label FROM conversation_references
       WHERE outcome_id = $1 AND reference_type = 'product' AND target_type = 'product_variant' AND target_id = $2
       ORDER BY target_index ASC, id ASC LIMIT 1`,
      [latestOutcome.id, selectedVariantId],
    ) : undefined;
    await upsertReference(db, {
      goalId: input.goalId,
      chatSessionId: input.chatSessionId,
      outcomeId: latestOutcome?.id,
      messageEventId: input.messageEventId,
      referenceType: "product",
      targetType: "product_variant",
      targetId: selectedVariantId,
      label: source?.label ?? undefined,
      now: input.now,
    });
  }
  const cartId = input.context?.cartId ?? input.nextState.buyer.cartId;
  if (cartId && (cartId !== input.previousState.buyer.cartId || input.context?.cartId)) {
    await upsertReference(db, {
      goalId: input.goalId,
      chatSessionId: input.chatSessionId,
      messageEventId: input.messageEventId,
      referenceType: "previous_response",
      targetType: "cart",
      targetId: cartId,
      label: "current cart",
      now: input.now,
    });
  }
  if (input.context?.orderId) {
    await upsertReference(db, {
      goalId: input.goalId,
      chatSessionId: input.chatSessionId,
      messageEventId: input.messageEventId,
      referenceType: "previous_response",
      targetType: "order",
      targetId: input.context.orderId,
      label: input.context.orderNumber,
      now: input.now,
    });
  }
}

async function upsertReference(
  db: AppDatabase,
  input: {
    goalId: string;
    chatSessionId: string;
    outcomeId?: string;
    messageEventId: string;
    referenceType: "active_goal" | "result_set" | "product" | "previous_response";
    targetType: string;
    targetId: string;
    targetIndex?: number;
    label?: string;
    now: string;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO conversation_references (
      id, shadow_goal_id, chat_session_id, outcome_id, source_message_event_id, reference_type,
      target_type, target_id, target_index, label, status, schema_version, created_at, updated_at, expires_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, $12, $13)
    ON CONFLICT(source_message_event_id, reference_type, target_type, target_id) DO NOTHING`,
    [randomUUID(), input.goalId, input.chatSessionId, input.outcomeId ?? null, input.messageEventId,
    input.referenceType, input.targetType, input.targetId, input.targetIndex ?? null, input.label ?? null,
    CONVERSATION_SHADOW_SCHEMA_VERSION, input.now, shadowGoalExpiresAt(input.now)],
  );
}

const CONSTRAINT_KINDS: ConstraintKind[] = [
  "product_query", "colour", "size", "quantity", "location", "delivery_timing",
  "minimum_price_naira", "maximum_price_naira",
];

function constraintValues(state: CommerceSessionState): Partial<Record<ConstraintKind, ConstraintValue>> {
  return compact({
    product_query: state.buyer.productQuery,
    colour: state.buyer.colour,
    size: state.buyer.size,
    quantity: state.buyer.quantity,
    location: state.buyer.location,
    delivery_timing: state.buyer.deliveryTiming,
    minimum_price_naira: state.buyer.minimumPriceNaira,
    maximum_price_naira: state.buyer.maximumPriceNaira,
  });
}

function constraintProvenance(
  kind: ConstraintKind,
  value: ConstraintValue,
  body: string,
  price: ReturnType<typeof parseNigerianPriceConstraint>,
): ConstraintProvenance {
  if (kind === "minimum_price_naira" && price?.minimumPriceNaira === value) return "deterministic_parser";
  if (kind === "maximum_price_naira" && price?.maximumPriceNaira === value) return "deterministic_parser";
  if (typeof value === "string" && normalize(body).includes(normalize(value))) return "explicit_user";
  return "model_interpretation";
}

function constraintScope(kind: ConstraintKind): "current_search" | "current_goal" | "checkout" {
  if (kind === "minimum_price_naira" || kind === "maximum_price_naira") return "current_search";
  if (kind === "quantity" || kind === "location" || kind === "delivery_timing") return "checkout";
  return "current_goal";
}

function statePathForConstraint(kind: ConstraintKind): ConversationStateChange["path"] {
  const paths: Record<ConstraintKind, ConversationStateChange["path"]> = {
    product_query: "buyer.productQuery",
    colour: "buyer.colour",
    size: "buyer.size",
    quantity: "buyer.quantity",
    location: "buyer.location",
    delivery_timing: "buyer.deliveryTiming",
    minimum_price_naira: "buyer.minimumPriceNaira",
    maximum_price_naira: "buyer.maximumPriceNaira",
  };
  return paths[kind];
}

function searchResult(execution: ConversationToolExecution): { query: string; matches: Array<{ productId: string; variantId: string; title: string }> } | undefined {
  const result = execution.result;
  if (!result || typeof result !== "object" || !("query" in result) || !("matches" in result) || !Array.isArray(result.matches)) return undefined;
  return result as { query: string; matches: Array<{ productId: string; variantId: string; title: string }> };
}

function shadowCheckpoint(
  responseState: string,
  execution: ConversationToolExecution | undefined,
  blockedExecution: ConversationToolExecution | undefined,
): string {
  if (blockedExecution) return `blocked:${blockedExecution.tool}`;
  const result = execution ? searchResult(execution) : undefined;
  if (result && result.matches.length === 0) return "no_results";
  if (result && result.matches.length > 0) return "awaiting_selection";
  if (responseState.includes("clarif")) return "awaiting_clarification";
  return responseState || "active";
}

function sameJsonValue(serialized: string, value: ConstraintValue): boolean {
  return JSON.stringify(JSON.parse(serialized) as unknown) === JSON.stringify(value);
}

function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
