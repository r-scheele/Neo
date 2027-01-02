import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "./db";
import { redactConversationText } from "./conversation-shadow";
import { parsePendingPrivacyDeletionConfirmation } from "./pending-actions";
import { defineDomainReplayRegistration, replayDomainArtifact } from "./platform/domain-replay";

export const CONVERSATION_REPLAY_SCHEMA_VERSION = "neo-conversation-replay-v1" as const;
export const CONVERSATION_CONTEXT_SCHEMA_VERSION = "neo-conversation-context-v1" as const;
export const CONVERSATION_RUNTIME_VERSION = "neo-conversation-runtime-v1" as const;
export const CONVERSATION_ACTION_REPLAY_BINDING_VERSION = "neo-conversation-action-binding-v1" as const;
export const DEFAULT_APPLICATION_RELEASE = "neo-app@0.1.0" as const;

export type ConversationActionReplayBinding = {
  version: typeof CONVERSATION_ACTION_REPLAY_BINDING_VERSION;
  tool: string;
  decisionId: string;
  messageEventId: string;
  chatSessionId: string;
  sessionUserId: string;
  actorUserId: string;
  subjectType: "user" | "support_case";
  subjectId: string;
  idempotencyKey: string;
  resultIdentity: string;
  resultStatus: string;
  resultReference: string;
  /** The button that confirmed the action, recorded only after the live turn checked it was this person's own. */
  confirmationId?: string;
  resultDigestSha256: string;
  attestationHmacSha256: string;
};

const BUYER_ACTION_REPLAY_TOOLS = new Set([
  "join_group_deal",
  "update_buyer_cart",
  "accept_checkout_quote",
  "create_order",
  "initiate_payment",
  "cancel_order",
  "request_refund",
  "create_review",
  "create_reorder_cart",
  "save_buyer_intent",
  "remove_buyer_saved_intent",
  "set_buyer_notification_consent",
]);

export function conversationBuyerActionReplayEvidence(
  executions: Array<{ tool: string; status: string; result?: unknown }>,
): Array<{ tool: string; result: unknown }> {
  return executions
    .filter((execution) => execution.status === "executed" && BUYER_ACTION_REPLAY_TOOLS.has(execution.tool) && execution.result !== undefined)
    .map((execution) => ({ tool: execution.tool, result: structuredClone(execution.result) }));
}

export type ConversationReplayEnvelope = {
  schemaVersion: typeof CONVERSATION_REPLAY_SCHEMA_VERSION;
  decisionId: string;
  chatSessionId: string;
  messageEventId: string;
  createdAt: string;
  versions: {
    applicationRelease: string;
    runtime: typeof CONVERSATION_RUNTIME_VERSION;
    context: typeof CONVERSATION_CONTEXT_SCHEMA_VERSION;
    stateSchema: number;
    plannerProvider: string;
    plannerModel: string;
    plannerPrompt: string;
    plannerSchema: string;
    semanticSchema?: string;
    dialoguePolicy?: string;
    toolRegistry: string;
    responseComposer?: string;
    candidateAdapter?: string;
  };
  context: {
    message: {
      body?: string;
      messageType: string;
      hasMedia: boolean;
      referredProduct: boolean;
      catalogueCart: boolean;
      flowType?: string;
    };
    plannerInput: unknown;
  };
  planner: {
    proposedOutput: unknown;
    effectiveOutput: unknown;
    providerResponseId?: string;
  };
  decision: {
    primaryIntent: string;
    confidence: number;
    trace: unknown;
    previousState: unknown;
    nextState: unknown;
    failures: string[];
  };
  tools: {
    compiledPlan: unknown;
    trace: unknown;
    actionBinding?: ConversationActionReplayBinding;
  };
  response: {
    state: string;
    composition?: unknown;
    message?: {
      messageType: string;
      body?: string;
      hasMedia: boolean;
    };
  };
  metrics: {
    plannerLatencyMs: number;
    totalLatencyMs: number;
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    costUsd?: number;
  };
  integritySha256: string;
};

export type ConversationReplayTrace = {
  schemaVersion: typeof CONVERSATION_REPLAY_SCHEMA_VERSION;
  chatSessionId: string;
  turns: ConversationReplayEnvelope[];
  actionReceipts?: Record<string, ConversationReplayActionReceiptEvidence>;
};

export type ConversationReplayActionReceiptEvidence = {
  receiptId: string;
  actionType: string;
  idempotencyKey: string;
  actorUserId: string;
  subjectType: string;
  subjectId: string;
  payloadHash: string;
  authorization: unknown;
  result: unknown;
  status: string;
};

export type ConversationReplayLayer =
  | "context"
  | "interpretation"
  | "policy"
  | "tool_plan"
  | "tool"
  | "composition"
  | "delivery"
  | "versions";

export type ConversationReplayDiff = {
  equal: boolean;
  productionTurns: number;
  candidateTurns: number;
  firstDifference?: { turn: number; layer: ConversationReplayLayer };
  differences: Array<{ turn: number; layer: ConversationReplayLayer }>;
};

type RecordReplayEnvelopeInput = Omit<ConversationReplayEnvelope, "schemaVersion" | "integritySha256">;

export async function recordConversationReplayEnvelope(
  db: AppDatabase,
  input: RecordReplayEnvelopeInput,
): Promise<ConversationReplayEnvelope> {
  const envelope = createConversationReplayEnvelope(input);
  try {
    await db.execute(
      `INSERT INTO conversation_replay_envelopes (
         id, decision_id, chat_session_id, message_event_id, schema_version, application_release,
         planner_model, dialogue_policy_version, tool_registry_version, response_composer_version,
         envelope_json, integrity_sha256, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [randomUUID(), envelope.decisionId, envelope.chatSessionId, envelope.messageEventId,
      envelope.schemaVersion, envelope.versions.applicationRelease, envelope.versions.plannerModel,
      envelope.versions.dialoguePolicy ?? null, envelope.versions.toolRegistry,
      envelope.versions.responseComposer ?? null, JSON.stringify(envelope), envelope.integritySha256,
      envelope.createdAt],
    );
  } catch (error) {
    const references = await db.queryOne<{ decision_id: string | null; session_id: string | null; message_id: string | null }>(
      `SELECT decisions.id AS decision_id, sessions.id AS session_id, messages.id AS message_id
       FROM conversation_decisions decisions
       LEFT JOIN chat_sessions sessions ON sessions.id = $2
       LEFT JOIN message_events messages ON messages.id = $3
       WHERE decisions.id = $1`,
      [envelope.decisionId, envelope.chatSessionId, envelope.messageEventId],
    );
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Conversation replay envelope insert failed (${message}); references=${JSON.stringify(references ?? {})}.`, { cause: error });
  }
  return envelope;
}

export function createConversationReplayEnvelope(
  input: RecordReplayEnvelopeInput,
): ConversationReplayEnvelope {
  const redacted = redactConversationReplayEvidence({
    ...input,
    schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION,
  }) as Omit<ConversationReplayEnvelope, "integritySha256">;
  // Hiding digits could make two buttons look the same, so a tapped confirmation is kept whole when it is the signed one.
  const { body, messageType } = input.context.message;
  if (messageType === "interactive" && body === input.tools.actionBinding?.confirmationId && parsePendingPrivacyDeletionConfirmation(body)) {
    redacted.context.message.body = body;
  }
  const integritySha256 = sha256(stableJson(redacted));
  return { ...redacted, integritySha256 };
}

export function createConversationActionReplayBinding(
  input: Omit<ConversationActionReplayBinding, "version" | "resultDigestSha256" | "attestationHmacSha256"> & { result: unknown },
  attestationKey: string,
): ConversationActionReplayBinding {
  const { result, ...fields } = input;
  const binding = {
    version: CONVERSATION_ACTION_REPLAY_BINDING_VERSION,
    ...fields,
    resultDigestSha256: conversationActionReplayResultDigest(result),
  };
  return { ...binding, attestationHmacSha256: actionBindingAttestation(binding, attestationKey) };
}

export function conversationActionReplayResultDigest(result: unknown): string {
  return sha256(stableJson(redactConversationReplayEvidence(result)));
}

export function verifyConversationActionReplayBinding(binding: ConversationActionReplayBinding, result: unknown, attestationKey: string): boolean {
  if (binding.version !== CONVERSATION_ACTION_REPLAY_BINDING_VERSION
    || binding.resultDigestSha256 !== conversationActionReplayResultDigest(result)
    || !/^[0-9a-f]{64}$/i.test(binding.attestationHmacSha256)) return false;
  const { attestationHmacSha256, ...attested } = binding;
  const expected = actionBindingAttestation(attested, attestationKey);
  return timingSafeEqual(Buffer.from(attestationHmacSha256, "hex"), Buffer.from(expected, "hex"));
}

function actionBindingAttestation(binding: Omit<ConversationActionReplayBinding, "attestationHmacSha256">, attestationKey: string): string {
  if (!attestationKey.trim()) throw new Error("Conversation action replay attestation key is required.");
  return createHmac("sha256", attestationKey).update(stableJson(binding)).digest("hex");
}

export function redactConversationReplayEvidence(value: unknown): unknown {
  return redactReplayValue(value);
}

export async function loadConversationReplayTrace(
  db: AppDatabase,
  chatSessionId: string,
): Promise<ConversationReplayTrace> {
  const rows = await db.query<{ envelope_json: string }>(
    `SELECT envelope_json FROM conversation_replay_envelopes
     WHERE chat_session_id = $1 ORDER BY created_at ASC, id ASC`,
    [chatSessionId],
  );
  const turns = rows.map((row) => parseConversationReplayEnvelope(row.envelope_json));
  if (turns.some((turn) => turn.chatSessionId !== chatSessionId)) {
    throw new Error("Conversation replay trace contains a cross-session envelope.");
  }
  const receiptIds = [...new Set(turns.flatMap((turn) => {
    const trace = turn.tools.trace as { results?: Array<{ evidence?: { receiptId?: string } }> };
    return (trace.results ?? []).map((result) => result.evidence?.receiptId).filter((id): id is string => Boolean(id));
  }))];
  const actionReceipts: Record<string, ConversationReplayActionReceiptEvidence> = {};
  if (receiptIds.length > 0) {
    const rows = await db.query<{
      id: string; action_type: string; idempotency_key: string; actor_user_id: string; subject_type: string; subject_id: string;
      payload_hash: string; authority_json: string; result_json: string | null; status: string;
    }>(`SELECT id, action_type, idempotency_key, actor_user_id, subject_type, subject_id, payload_hash, authority_json, result_json, status
        FROM conversation_action_receipts WHERE id IN (${receiptIds.map((_, index) => `$${index + 1}`).join(", ")})`, receiptIds);
    for (const row of rows) {
      actionReceipts[row.id] = {
        receiptId: row.id,
        actionType: row.action_type,
        idempotencyKey: row.idempotency_key,
        actorUserId: row.actor_user_id,
        subjectType: row.subject_type,
        subjectId: row.subject_id,
        payloadHash: row.payload_hash,
        authorization: JSON.parse(row.authority_json),
        result: row.result_json ? JSON.parse(row.result_json) : undefined,
        status: row.status,
      };
    }
  }
  return { schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION, chatSessionId, turns, ...(receiptIds.length ? { actionReceipts } : {}) };
}

function replayConversationTraceImpl(trace: ConversationReplayTrace): ConversationReplayTrace {
  if (trace.schemaVersion !== CONVERSATION_REPLAY_SCHEMA_VERSION) {
    throw new Error(`Unsupported conversation replay schema: ${String(trace.schemaVersion)}`);
  }
  const turns = trace.turns.map((turn) => parseConversationReplayEnvelope(JSON.stringify(turn)));
  if (turns.some((turn) => turn.chatSessionId !== trace.chatSessionId)) {
    throw new Error("Conversation replay trace contains a cross-session envelope.");
  }
  return { schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION, chatSessionId: trace.chatSessionId, turns, ...(trace.actionReceipts ? { actionReceipts: structuredClone(trace.actionReceipts) } : {}) };
}

export const COMMERCE_CONVERSATION_REPLAY_REGISTRATION = defineDomainReplayRegistration<
  "commerce",
  typeof CONVERSATION_REPLAY_SCHEMA_VERSION,
  ConversationReplayTrace,
  ConversationReplayTrace
>({
  schemaVersion: "neo-domain-replay-registration-v1",
  domain: "commerce",
  adapterVersion: "neo-conversation-tools-v23",
  codecs: {
    [CONVERSATION_REPLAY_SCHEMA_VERSION]: {
      validate: (trace) => {
        if (trace.schemaVersion !== CONVERSATION_REPLAY_SCHEMA_VERSION
          || !trace.chatSessionId.trim()
          || trace.turns.some((turn) => turn.chatSessionId !== trace.chatSessionId)) {
          throw new Error("Conversation replay trace has an invalid schema or cross-session binding.");
        }
      },
      replay: replayConversationTraceImpl,
    },
  },
});

export function replayConversationTrace(trace: ConversationReplayTrace): ConversationReplayTrace {
  const historicalActor = `commerce-session:${trace.chatSessionId}`;
  return replayDomainArtifact(COMMERCE_CONVERSATION_REPLAY_REGISTRATION, {
    version: "neo-platform-replay-artifact-v1",
    tenantId: "neo",
    domain: "commerce",
    adapterVersion: "neo-conversation-tools-v23",
    actorId: historicalActor,
    subjectId: historicalActor,
    sessionId: trace.chatSessionId,
    schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION,
    payload: trace,
  });
}

export function diffConversationReplayTraces(
  production: ConversationReplayTrace,
  candidate: ConversationReplayTrace,
): ConversationReplayDiff {
  const left = replayConversationTrace(production);
  const right = replayConversationTrace(candidate);
  const differences: ConversationReplayDiff["differences"] = [];
  const turnCount = Math.max(left.turns.length, right.turns.length);

  for (let index = 0; index < turnCount; index += 1) {
    const productionTurn = left.turns[index];
    const candidateTurn = right.turns[index];
    if (!productionTurn || !candidateTurn) {
      differences.push({ turn: index + 1, layer: "context" });
      continue;
    }
    for (const layer of changedLayers(productionTurn, candidateTurn)) {
      differences.push({ turn: index + 1, layer });
    }
  }

  return {
    equal: differences.length === 0,
    productionTurns: left.turns.length,
    candidateTurns: right.turns.length,
    firstDifference: differences[0],
    differences,
  };
}

/** Compare captured outputs only. This neither executes a candidate nor establishes delivery. */
export function compareRecordedReplies(baseline: ConversationReplayTrace, candidate: ConversationReplayTrace) {
  const diff = diffConversationReplayTraces(baseline, candidate);
  if (!baseline.chatSessionId || !candidate.chatSessionId || baseline.chatSessionId === candidate.chatSessionId) {
    throw new Error("Recorded comparison requires independent sessions.");
  }
  if (!diff.productionTurns || diff.productionTurns !== diff.candidateTurns) {
    throw new Error("Recorded traces must have the same nonzero length.");
  }
  const maskedOrLinked = /\[redacted(?:-|\])|https?:\/\//i;
  const replies = baseline.turns.map((turn, index) => {
    const other = candidate.turns[index]!;
    if (turn.versions.candidateAdapter || other.versions.candidateAdapter) {
      throw new Error("Expected recorded sessions, not generated candidate traces.");
    }
    const input = turn.context.message;
    // The recording strips URL secrets and masks personal data. Equal placeholders cannot prove alignment.
    if (input.messageType !== "text" || !input.body?.trim() || maskedOrLinked.test(input.body)
      || input.hasMedia || input.referredProduct || input.catalogueCart || input.flowType
      || !same(input, other.context.message)) {
      throw new Error(`Unmatched or unsupported recorded input at turn ${index + 1}.`);
    }
    const before = turn.response.message;
    const after = other.response.message;
    if (!before) return after ? "missing_baseline" : "missing_both";
    if (!after) return "missing_candidate";
    if (maskedOrLinked.test(before.body ?? "") || maskedOrLinked.test(after.body ?? "")) return "unverifiable";
    return same(before, after) ? "same" : "changed";
  });
  return { mode: "recorded_comparison" as const, replies, diff };
}

export function parseConversationReplayEnvelope(value: string): ConversationReplayEnvelope {
  const parsed = JSON.parse(value) as ConversationReplayEnvelope;
  if (parsed.schemaVersion !== CONVERSATION_REPLAY_SCHEMA_VERSION) {
    throw new Error(`Unsupported conversation replay envelope schema: ${String(parsed.schemaVersion)}`);
  }
  const { integritySha256, ...unsigned } = parsed;
  if (!integritySha256 || sha256(stableJson(unsigned)) !== integritySha256) {
    throw new Error(`Conversation replay envelope ${parsed.decisionId ?? "<unknown>"} failed its integrity check.`);
  }
  return parsed;
}

function changedLayers(
  production: ConversationReplayEnvelope,
  candidate: ConversationReplayEnvelope,
): ConversationReplayLayer[] {
  const changes: ConversationReplayLayer[] = [];
  if (!same(production.context, candidate.context)) changes.push("context");
  if (!same(
    { planner: plannerBehavior(production.planner), intent: production.decision.primaryIntent, confidence: production.decision.confidence },
    { planner: plannerBehavior(candidate.planner), intent: candidate.decision.primaryIntent, confidence: candidate.decision.confidence },
  )) changes.push("interpretation");
  if (!same(
    { trace: decisionBehavior(production.decision.trace), previousState: production.decision.previousState, nextState: production.decision.nextState, failures: production.decision.failures },
    { trace: decisionBehavior(candidate.decision.trace), previousState: candidate.decision.previousState, nextState: candidate.decision.nextState, failures: candidate.decision.failures },
  )) changes.push("policy");
  if (!same(production.tools.compiledPlan, candidate.tools.compiledPlan)) changes.push("tool_plan");
  if (!same(production.tools.trace, candidate.tools.trace)) changes.push("tool");
  if (!same(production.response.composition, candidate.response.composition)) changes.push("composition");
  if (!same(
    { state: production.response.state, message: production.response.message },
    { state: candidate.response.state, message: candidate.response.message },
  )) changes.push("delivery");
  if (!same(production.versions, candidate.versions)) changes.push("versions");
  return changes;
}

function plannerBehavior(planner: ConversationReplayEnvelope["planner"]): unknown {
  return {
    proposedOutput: omitTopLevelKeys(planner.proposedOutput, ["providerResponseId", "providerUsage"]),
    effectiveOutput: omitTopLevelKeys(planner.effectiveOutput, ["providerResponseId", "providerUsage"]),
  };
}

function decisionBehavior(trace: unknown): unknown {
  return omitTopLevelKeys(trace, ["id", "providerResponseId"]);
}

function omitTopLevelKeys(value: unknown, keys: string[]): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const omitted = new Set(keys);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !omitted.has(key)));
}

/** The code Neo gives a product published in chat. */
export function chatProductCode(merchantId: string, draftCheckpointId: string): string {
  return `WA-${sha256(`${merchantId}:${draftCheckpointId}`).slice(0, 16).toUpperCase()}`;
}

function redactReplayValue(value: unknown, key = ""): unknown {
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (isFullyRedactedKey(key)) return `[redacted-${redactionLabel(key)}]`;
    if (isStructuralReplayString(key, value)) return value;
    return redactConversationText(redactUrlSecrets(value));
  }
  if (Array.isArray(value)) return value.map((item) => redactReplayValue(item, key));
  if (typeof value === "object") {
    const { merchantId, draftCheckpointId } = value as Record<string, unknown>;
    // A seller can type a code of any shape, so a product code is kept only when it is the one Neo makes from these IDs.
    const ownCode = typeof merchantId === "string" && typeof draftCheckpointId === "string" ? chatProductCode(merchantId, draftCheckpointId) : undefined;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [
      childKey,
      childKey === "sku" && childValue === ownCode ? childValue : redactReplayValue(childValue, childKey),
    ]));
  }
  return String(value);
}

function isStructuralReplayString(key: string, value: string): boolean {
  const normalized = key.replaceAll(/[^a-z]/gi, "").toLowerCase();
  return normalized === "id"
    || normalized.endsWith("id")
    || normalized.endsWith("ids")
    || normalized === "ordernumber"
    || normalized === "orderreference"
    || ((normalized === "supportreference" || normalized === "resultreference") && /^NEO-SUP-[A-F0-9]{10}$/.test(value))
    || ((normalized === "confirmationreference" || normalized === "resultreference") && /^NEO-PRIV-[A-F0-9]{16}$/.test(value))
    || normalized === "actionkey"
    || normalized === "commandkey"
    || normalized === "idempotencykey"
    || normalized.endsWith("version")
    || normalized.endsWith("schema")
    || normalized.endsWith("release")
    || normalized.endsWith("createdat")
    || normalized.endsWith("updatedat")
    || normalized.endsWith("completedat")
    || normalized.endsWith("expiresat")
    || normalized.endsWith("digest")
    || normalized.endsWith("sha")
    || normalized.endsWith("sha256")
    || /^[0-9a-f]{64}$/i.test(value)
    || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(value)
    || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value);
}

function isFullyRedactedKey(key: string): boolean {
  return /(?:phone|email|password|secret|token|otp|accountnumber|nin|bvn|mediaurl|recipientname|addressline)/i.test(key.replaceAll(/[^a-z]/gi, ""));
}

function redactionLabel(key: string): string {
  const normalized = key.replaceAll(/[^a-z]/gi, "").toLowerCase();
  if (normalized.includes("phone")) return "phone";
  if (normalized.includes("email")) return "email";
  if (normalized.includes("media")) return "media";
  if (normalized.includes("account")) return "account";
  if (normalized.includes("address") || normalized.includes("recipient")) return "address";
  return "secret";
}

function redactUrlSecrets(value: string): string {
  return value.replace(/https?:\/\/[^\s]+/gi, (candidate) => {
    try {
      const url = new URL(candidate);
      url.search = "";
      url.hash = "";
      return url.toString();
    } catch {
      return "[redacted-url]";
    }
  });
}

function same(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortValue(item)]));
  }
  return value;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
