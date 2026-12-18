import { createHash } from "node:crypto";

import { resolveNeoCoreTenantContext } from "../../neo-core/tenant-isolation";
import { ASSISTANT_CONSTRAINT_KINDS, type AssistantConstraintKind } from "../conversation-policy";
import { CONVERSATION_INTENT_TYPES, type ConversationIntentType } from "../conversation-state";
import type { AppDatabase } from "../db";
import {
  defineDomainReplayRegistration, PLATFORM_REPLAY_ARTIFACT_VERSION, replayDomainArtifact,
  type PlatformReplayBinding,
} from "../platform/domain-replay";
import {
  compactFrozenContext, contextBudget, ContextCompactionError, CONTEXT_COMPACTION_VERSION,
  DEFAULT_CONTEXT_BUDGET, MAX_CONTEXT_HISTORY, MAX_CONTEXT_REQUIRED,
  type ContextBudget, type ContextCompaction, type ContextEntry, type FrozenContext,
} from "./compaction";

type Scope = {
  workspaceId: string;
  actorUserId: string;
  chatSessionId: string;
  throughMessageId: string;
};

type BoundContext = {
  binding: PlatformReplayBinding;
  // Tenant, owner, session, message. The owner is the authorized actor.
  key: [string, string, string, string];
};

type JournalRow = {
  schema_version: typeof CONTEXT_COMPACTION_VERSION;
  snapshot_json: string;
  snapshot_sha256: string;
  result_json: string;
};

const replayRegistration = defineDomainReplayRegistration({
  schemaVersion: "neo-domain-replay-registration-v1",
  domain: "commerce",
  adapterVersion: CONTEXT_COMPACTION_VERSION,
  codecs: {
    [CONTEXT_COMPACTION_VERSION]: {
      validate: ({ budget }: FrozenContext) => { contextBudget(budget); },
      replay: compactFrozenContext,
    },
  },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function consolidateConversationContext(
  db: AppDatabase, scope: Scope, requestedBudget: ContextBudget = DEFAULT_CONTEXT_BUDGET,
): Promise<ContextCompaction> {
  const budget = contextBudget(requestedBudget);
  return db.transaction(async (tx) => {
    const bound = await bindContext(tx, scope, true);
    const existing = await loadJournal(tx, bound);
    if (existing) {
      const replayed = replayJournal(bound, existing);
      const snapshot = JSON.parse(existing.snapshot_json) as FrozenContext;
      if (snapshot.budget.maxBytes !== budget.maxBytes || snapshot.budget.maxTokens !== budget.maxTokens) {
        throw new ContextCompactionError("conflict");
      }
      return replayed;
    }

    const frozen = await captureContext(tx, bound, budget);
    const result = compactFrozenContext(frozen);
    const snapshotJson = JSON.stringify(frozen);
    const resultJson = JSON.stringify(result);
    await tx.execute(
      `INSERT INTO neo_context_compactions (tenant_id, owner_user_id, chat_session_id, through_message_id,
        schema_version, snapshot_json, snapshot_sha256, result_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [...bound.key, CONTEXT_COMPACTION_VERSION, snapshotJson, snapshotDigest(bound, CONTEXT_COMPACTION_VERSION, snapshotJson), resultJson],
    );
    return result;
  });
}

export async function replayConversationContext(db: AppDatabase, scope: Scope): Promise<ContextCompaction | undefined> {
  const bound = await bindContext(db, scope);
  const journal = await loadJournal(db, bound);
  return journal ? replayJournal(bound, journal) : undefined;
}

async function bindContext(db: AppDatabase, scope: Scope, lock = false): Promise<BoundContext> {
  if (![scope.chatSessionId, scope.throughMessageId].every((value) => typeof value === "string" && UUID.test(value))) {
    throw new ContextCompactionError("invalid_input");
  }
  const context = await resolveNeoCoreTenantContext(db, {
    workspaceId: scope.workspaceId, actorUserId: scope.actorUserId, permission: "workspace.read",
  });
  const key: BoundContext["key"] = [context.tenantId, context.actorUserId, scope.chatSessionId, scope.throughMessageId];
  const source = await db.queryOne(
    `SELECT s.id FROM chat_sessions s
     JOIN message_events m ON m.chat_session_id = s.id
     WHERE s.tenant_id = $1 AND s.user_id = $2 AND s.id = $3 AND s.domain = 'commerce' AND m.id = $4
     ${lock ? "FOR UPDATE OF s" : ""}`,
    key,
  );
  if (!source) throw new ContextCompactionError("missing_source");
  return { key, binding: {
    tenantId: context.tenantId, actorId: context.actorUserId, sessionId: scope.chatSessionId,
    subjectId: scope.throughMessageId, domain: "commerce", adapterVersion: CONTEXT_COMPACTION_VERSION,
  } };
}

async function loadJournal(db: AppDatabase, { key }: BoundContext) {
  return db.queryOne<JournalRow>(
    `SELECT schema_version, snapshot_json, snapshot_sha256, result_json FROM neo_context_compactions
     WHERE tenant_id = $1 AND owner_user_id = $2 AND chat_session_id = $3 AND through_message_id = $4`,
    key,
  );
}

function replayJournal(bound: BoundContext, journal: JournalRow): ContextCompaction {
  if (snapshotDigest(bound, journal.schema_version, journal.snapshot_json) !== journal.snapshot_sha256) {
    throw new ContextCompactionError("invalid_journal");
  }
  const result = replayDomainArtifact(replayRegistration, {
    ...bound.binding,
    version: PLATFORM_REPLAY_ARTIFACT_VERSION,
    schemaVersion: journal.schema_version,
    payload: JSON.parse(journal.snapshot_json) as FrozenContext,
  }, bound.binding);
  if (JSON.stringify(result) !== journal.result_json) throw new ContextCompactionError("invalid_journal");
  return result;
}

function snapshotDigest(bound: BoundContext, version: string, snapshotJson: string): string {
  return createHash("sha256").update(JSON.stringify([bound.key, version, snapshotJson])).digest("hex");
}

type Goal = { id: string; goal_type: string; status: string; blocked: boolean; source: "goal" | "shadow_goal" };
type Confirmation = { id: string; status: string; source: "pending_action" | "confirmation" };
type History = { id: string; direction: string };
type Constraint = { id: string; constraint_kind: string; numeric_value: unknown };
type Reference = { id: string; reference_type: string };
type CaptureRow = {
  goals: Goal[]; constraints: Constraint[]; references: Reference[];
  confirmations: Confirmation[]; history: History[]; state: unknown; oversized_state: boolean;
};

async function captureContext(db: AppDatabase, { key }: BoundContext, budget: ContextBudget): Promise<FrozenContext> {
  const snapshot = await db.queryOne<CaptureRow>(
    `WITH active_shadow AS (
       SELECT id, goal_type, status, blocker IS NOT NULL AS blocked
       FROM conversation_shadow_goals
       WHERE chat_session_id = $3 AND actor_user_id = $2 AND status IN ('active', 'suspended', 'escalated')
         AND (expires_at IS NULL OR expires_at::timestamptz > CURRENT_TIMESTAMP)
       ORDER BY id LIMIT $5
     )
     SELECT
      CASE WHEN octet_length(s.metadata_json) <= 262144 THEN s.metadata_json::jsonb -> 'commerceState' END AS state,
      COALESCE(octet_length(s.metadata_json) > 262144, false) AS oversized_state,
      ARRAY(SELECT row_to_json(g) FROM (
        (SELECT id, goal_type, status, blocker IS NOT NULL AS blocked, 'goal' AS source FROM conversation_goals
         WHERE tenant_id = $1 AND domain = s.domain AND actor_user_id = $2 AND chat_session_id = s.id
           AND status IN ('pending', 'suspended') ORDER BY id LIMIT $5)
        UNION ALL
        SELECT id, goal_type, status, blocked, 'shadow_goal' AS source FROM active_shadow
        ORDER BY source, id LIMIT $5
      ) g) AS goals,
      ARRAY(SELECT row_to_json(c) FROM (
        SELECT c.id, c.constraint_kind,
          CASE WHEN c.constraint_kind IN ('quantity', 'minimum_price_naira', 'maximum_price_naira')
            AND octet_length(c.normalized_value_json) <= 32 THEN
              CASE WHEN jsonb_typeof(c.normalized_value_json::jsonb) = 'number' THEN c.normalized_value_json::jsonb END
            END AS numeric_value
        FROM conversation_goal_constraints c JOIN active_shadow g ON g.id = c.shadow_goal_id
        WHERE c.chat_session_id = s.id AND c.lifecycle = 'active' ORDER BY c.id LIMIT $5
      ) c) AS constraints,
      ARRAY(SELECT row_to_json(r) FROM (
        SELECT r.id, r.reference_type FROM conversation_references r
        WHERE r.chat_session_id = s.id AND r.status = 'active'
          AND (r.expires_at IS NULL OR r.expires_at::timestamptz > CURRENT_TIMESTAMP)
          AND (r.shadow_goal_id IS NULL OR r.shadow_goal_id IN (SELECT id FROM active_shadow))
        ORDER BY r.id LIMIT $5
      ) r) AS references,
      ARRAY(SELECT row_to_json(c) FROM (
        (SELECT id, status, 'pending_action' AS source FROM pending_actions
         WHERE tenant_id = $1 AND domain = s.domain AND actor_user_id = $2 AND chat_session_id = s.id
           AND (status IN ('confirmed', 'executing')
             OR (status = 'awaiting_confirmation' AND expires_at::timestamptz > CURRENT_TIMESTAMP))
         ORDER BY id LIMIT $5)
        UNION ALL
        (SELECT id, status, 'confirmation' AS source FROM platform_pending_confirmations
         WHERE tenant_id = $1 AND domain = s.domain AND actor_id = $2 AND session_id IN (s.id, s.platform_conversation_id)
           AND (status = 'executing' OR (status = 'awaiting_confirmation' AND expires_at::timestamptz > CURRENT_TIMESTAMP))
         ORDER BY id LIMIT $5)
        ORDER BY source, id LIMIT $5
      ) c) AS confirmations,
      ARRAY(SELECT row_to_json(h) FROM (
        SELECT id, direction FROM message_events
        WHERE chat_session_id = s.id AND (created_at, id) <= (anchor.created_at, anchor.id)
        ORDER BY created_at DESC, id DESC LIMIT $6
      ) h) AS history
     FROM chat_sessions s JOIN message_events anchor ON anchor.chat_session_id = s.id
     WHERE s.tenant_id = $1 AND s.user_id = $2 AND s.id = $3 AND anchor.id = $4`,
    [...key, MAX_CONTEXT_REQUIRED + 1, MAX_CONTEXT_HISTORY + 1],
  );
  if (!snapshot) throw new ContextCompactionError("missing_source");
  if (snapshot.oversized_state
      || snapshot.goals.length + snapshot.confirmations.length + snapshot.constraints.length + snapshot.references.length > MAX_CONTEXT_REQUIRED) {
    throw new ContextCompactionError("required_overflow");
  }

  const required = projectSessionState(key[2], snapshot.state);
  for (const goal of snapshot.goals) {
    const type = CONVERSATION_INTENT_TYPES.includes(goal.goal_type as ConversationIntentType) ? goal.goal_type : "goal";
    required.push({ source: goal.source, sourceId: sourceId(goal.id), kind: "goal", code: `${type}:${goal.status}`, redacted: true });
    if (goal.blocked) required.push({ source: goal.source, sourceId: sourceId(goal.id), kind: "blocker", code: "unresolved", redacted: true });
  }
  for (const item of snapshot.constraints) {
    const kind = item.constraint_kind === "product_query" ? "product" : item.constraint_kind;
    const code = ASSISTANT_CONSTRAINT_KINDS.includes(kind as AssistantConstraintKind) ? kind : "constraint";
    const value = item.numeric_value;
    required.push({
      source: "goal_constraint", sourceId: sourceId(item.id), kind: "constraint", code,
      ...(typeof value === "number" && Number.isFinite(value) && value >= 0 ? { value } : { redacted: true }),
    });
  }
  for (const item of snapshot.references) {
    required.push({ source: "reference", sourceId: sourceId(item.id), kind: "evidence", code: item.reference_type, redacted: true });
  }
  for (const item of snapshot.confirmations) {
    required.push({ source: item.source, sourceId: sourceId(item.id), kind: "confirmation", code: item.status, redacted: true });
  }
  const history = snapshot.history.slice(0, MAX_CONTEXT_HISTORY).map((item): ContextEntry => ({
    source: "message", sourceId: sourceId(item.id), kind: "history",
    code: item.direction === "inbound" || item.direction === "outbound" ? item.direction : "message",
    redacted: true,
  }));
  return { budget, required, history, olderHistoryOmitted: snapshot.history.length > MAX_CONTEXT_HISTORY };
}

function projectSessionState(id: string, state: unknown): ContextEntry[] {
  const current = record(state);
  const buyer = record(current?.buyer);
  const required: ContextEntry[] = [];
  for (const code of ["quantity", "minimumPriceNaira", "maximumPriceNaira"]) {
    const value = buyer?.[code];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new ContextCompactionError("invalid_input");
    }
    required.push({ source: "session", sourceId: id, kind: "constraint", code, value });
  }
  for (const code of ["productQuery", "colour", "size", "location", "deliveryTiming", "requestedVariants"]) {
    const value = buyer?.[code];
    if (value && (!Array.isArray(value) || value.length)) {
      required.push({ source: "session", sourceId: id, kind: "constraint", code, redacted: true });
    }
  }
  if (Array.isArray(current?.unresolvedQuestions) && current.unresolvedQuestions.length) {
    required.push({ source: "session", sourceId: id, kind: "blocker", code: "unresolvedQuestions",
      value: current.unresolvedQuestions.length, redacted: true });
  }
  return required;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function sourceId(id: string): string {
  if (!UUID.test(id)) throw new ContextCompactionError("invalid_input");
  return id;
}
