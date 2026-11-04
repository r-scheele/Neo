import { randomUUID } from "node:crypto";

import {
  COMMERCE_BUYER_GOAL_TYPES,
  commerceGoalRequiredTools,
  deriveCommerceGoalProgress,
  type CommerceDurableGoalType,
} from "../commerce/commerce-conversation-workflow";
import { compileConversationToolPlan, type ConversationToolExecution } from "./conversation-plan";
import type { AppDatabase } from "./db";
import type { ConversationDecisionTrace, ConversationIntentType, ConversationToolName } from "./conversation-state";

export type ConversationGoalStatus = "pending" | "suspended" | "completed" | "cancelled";

type ConversationGoalRow = {
  id: string;
  chat_session_id: string;
  actor_user_id: string;
  goal_type: ConversationIntentType;
  status: ConversationGoalStatus;
  checkpoint: string;
  required_tools_json: string;
  completed_tools_json: string;
  blocker: string | null;
  context_json: string;
  last_message_event_id: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export type ConversationGoalRecord = {
  id: string;
  chatSessionId: string;
  actorUserId: string;
  type: ConversationIntentType;
  status: ConversationGoalStatus;
  checkpoint: string;
  requiredTools: ConversationToolName[];
  completedTools: ConversationToolName[];
  blocker?: string;
  context: CommerceGoalContext;
  lastMessageEventId: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type CommerceGoalContext = {
  cartId?: string;
  orderId?: string;
  paymentId?: string;
};

export async function closeBuyerCommerceConversationGoals(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    messageEventId: string;
    operation: "complete" | "abandon";
    now: string;
  },
): Promise<void> {
  const status: ConversationGoalStatus = input.operation === "complete" ? "completed" : "cancelled";
  const placeholders = COMMERCE_BUYER_GOAL_TYPES.map((_, index) => `$${index + 6}`).join(", ");
  await db.execute(
    `UPDATE conversation_goals
     SET status = $1, checkpoint = $2, last_message_event_id = $3, updated_at = $4, completed_at = $4
     WHERE chat_session_id = $5 AND status IN ('pending', 'suspended')
       AND goal_type IN (${placeholders})`,
    [status, input.operation === "complete" ? "completed_by_buyer" : "abandoned_by_buyer",
    input.messageEventId, input.now, input.chatSessionId, ...COMMERCE_BUYER_GOAL_TYPES],
  );
}

export async function openConversationGoals(db: AppDatabase, chatSessionId: string): Promise<ConversationGoalRecord[]> {
  const rows = await db.query<ConversationGoalRow>(
    `SELECT * FROM conversation_goals
     WHERE chat_session_id = $1 AND status IN ('pending', 'suspended')
     ORDER BY updated_at ASC, id ASC`,
    [chatSessionId],
  );
  return rows.map(mapConversationGoal);
}

export async function syncConversationGoals(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    actorUserId: string;
    messageEventId: string;
    trace: ConversationDecisionTrace;
    toolExecutions: ConversationToolExecution[];
    context?: CommerceGoalContext;
    now: string;
  },
): Promise<ConversationGoalRecord[]> {
  const goalTypes = unique(input.trace.intents.map((intent) => intent.type))
    .filter((type): type is CommerceDurableGoalType => type !== "general_conversation" && type !== "unknown");
  for (const type of goalTypes) {
    const cartCompleted = (type === "modify_cart" || type === "select_product") && typeof input.context?.cartId === "string";
    const progress = deriveCommerceGoalProgress({
      goalType: type,
      requestedTools: input.trace.requiredTools,
      outcomes: input.toolExecutions.map((execution) => ({
        tool: execution.tool,
        status: execution.status,
        ...(execution.result !== undefined ? { fact: execution.result } : {}),
        ...(execution.blocker ? { blocker: execution.blocker } : {}),
      })),
      completedWithoutTools: cartCompleted,
    });
    const { status, checkpoint, requiredTools, completedTools, blocker } = progress;
    const existing = await db.queryOne<ConversationGoalRow>(
      `SELECT * FROM conversation_goals
       WHERE chat_session_id = $1 AND goal_type = $2 AND status IN ('pending', 'suspended')
       ORDER BY updated_at DESC, id DESC LIMIT 1`,
      [input.chatSessionId, type],
    );
    const id = existing?.id ?? randomUUID();
    if (existing) {
      await db.execute(
        `UPDATE conversation_goals
         SET status = $1, checkpoint = $2, required_tools_json = $3, completed_tools_json = $4,
           blocker = $5, context_json = $6, last_message_event_id = $7, updated_at = $8, completed_at = $9
         WHERE id = $10`,
        [status, checkpoint, JSON.stringify(requiredTools), JSON.stringify(completedTools), blocker ?? null,
        JSON.stringify(input.context ?? {}), input.messageEventId, input.now, status === "completed" ? input.now : null, id],
      );
    } else {
      await db.execute(
        `INSERT INTO conversation_goals (
          id, chat_session_id, actor_user_id, goal_type, status, checkpoint, required_tools_json,
          completed_tools_json, blocker, context_json, last_message_event_id, created_at, updated_at, completed_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [id, input.chatSessionId, input.actorUserId, type, status, checkpoint, JSON.stringify(requiredTools),
        JSON.stringify(completedTools), blocker ?? null, JSON.stringify(input.context ?? {}), input.messageEventId,
        input.now, input.now, status === "completed" ? input.now : null],
      );
    }
  }
  return await openConversationGoals(db, input.chatSessionId);
}

export async function recordConversationToolRuns(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    decisionId: string;
    messageEventId: string;
    intents: ConversationIntentType[];
    toolExecutions: ConversationToolExecution[];
    now: string;
  },
): Promise<void> {
  const goals = await db.query<ConversationGoalRow>(
    `SELECT * FROM conversation_goals
     WHERE chat_session_id = $1 AND goal_type IN (${input.intents.map((_, index) => `$${index + 2}`).join(", ") || "NULL"})
     ORDER BY updated_at DESC, id DESC`,
    [input.chatSessionId, ...input.intents],
  );
  for (const execution of input.toolExecutions) {
    const goal = goals.find((candidate) => candidate.goal_type !== "general_conversation"
      && candidate.goal_type !== "unknown"
      && commerceGoalRequiredTools(candidate.goal_type).includes(execution.tool));
    const dependencies = compileConversationToolPlan([execution.tool]).find((step) => step.tool === execution.tool)?.dependencies ?? [];
    await db.execute(
      `INSERT INTO conversation_tool_runs (
        id, conversation_goal_id, chat_session_id, decision_id, message_event_id, tool_name, status,
        dependencies_json, idempotency_key, result_json, blocker, created_at, completed_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT(decision_id, tool_name) DO NOTHING`,
      [randomUUID(), goal?.id ?? null, input.chatSessionId, input.decisionId, input.messageEventId, execution.tool,
      execution.status, JSON.stringify(dependencies), `${input.decisionId}:${execution.tool}`,
      execution.result === undefined ? null : JSON.stringify(execution.result), execution.blocker ?? null,
      input.now, execution.status === "executed" ? input.now : null],
    );
  }
}

function mapConversationGoal(row: ConversationGoalRow): ConversationGoalRecord {
  return {
    id: row.id,
    chatSessionId: row.chat_session_id,
    actorUserId: row.actor_user_id,
    type: row.goal_type,
    status: row.status,
    checkpoint: row.checkpoint,
    requiredTools: JSON.parse(row.required_tools_json) as ConversationToolName[],
    completedTools: JSON.parse(row.completed_tools_json) as ConversationToolName[],
    blocker: row.blocker ?? undefined,
    context: JSON.parse(row.context_json) as CommerceGoalContext,
    lastMessageEventId: row.last_message_event_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? undefined,
  };
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
