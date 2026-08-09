import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import { loadConversationReplayTrace, replayConversationTrace, type ConversationReplayLayer } from "./conversation-replay";
import { CONVERSATION_CANDIDATE_ADAPTER_VERSION, reexecuteConversationReplayTrace } from "./conversation-replay-runtime";

export const CONVERSATION_REPLAY_AUDIT_VERSION = "neo-conversation-replay-audit-v1" as const;

export type ConversationReplayAuditStatus = "passed" | "diverged" | "coverage_gap" | "invalid_evidence" | "failed";

export type ConversationReplayAuditResult = {
  auditId: string;
  status: ConversationReplayAuditStatus;
  turnCount: number;
  firstDifference?: { turn: number; layer: ConversationReplayLayer };
  safeErrorCode?: "candidate_coverage_gap" | "replay_integrity_failed" | "candidate_replay_failed";
};

export type ConversationReplayAuditRun = {
  version: typeof CONVERSATION_REPLAY_AUDIT_VERSION;
  candidateRelease: string;
  checked: number;
  remaining: number;
  turns: number;
  counts: Record<ConversationReplayAuditStatus, number>;
  findings: ConversationReplayAuditResult[];
  providerCalls: 0;
  commerceWrites: 0;
};

type PendingReplaySession = {
  chat_session_id: string;
  latest_envelope_id: string;
  turn_count: number;
};

export async function auditPendingConversationReplays(
  db: AppDatabase,
  input: { candidateRelease: string; limit?: number; actionBindingVerificationKey?: string; now?: Date },
): Promise<ConversationReplayAuditRun> {
  const candidateRelease = safeRelease(input.candidateRelease);
  const limit = boundedLimit(input.limit ?? 100);
  const pending = await pendingReplaySessions(db, candidateRelease, limit);
  const findings: ConversationReplayAuditResult[] = [];
  let turns = 0;

  for (const row of pending) {
    const checkedAt = (input.now ?? new Date()).toISOString();
    const auditId = randomUUID();
    let result: ConversationReplayAuditResult;
    try {
      const trace = replayConversationTrace(await loadConversationReplayTrace(db, row.chat_session_id));
      turns += trace.turns.length;
      try {
        const candidate = reexecuteConversationReplayTrace(trace, {
          applicationRelease: candidateRelease,
          actionBindingVerificationKey: input.actionBindingVerificationKey,
        });
        const behavioralDifferences = candidate.diff.differences.filter((difference) => difference.layer !== "versions");
        result = behavioralDifferences.length > 0
          ? { auditId, status: "diverged", turnCount: trace.turns.length, firstDifference: behavioralDifferences[0] }
          : { auditId, status: "passed", turnCount: trace.turns.length };
      } catch (error) {
        result = replayCoverageGap(error)
          ? { auditId, status: "coverage_gap", turnCount: trace.turns.length, safeErrorCode: "candidate_coverage_gap" }
          : { auditId, status: "failed", turnCount: trace.turns.length, safeErrorCode: "candidate_replay_failed" };
      }
    } catch {
      turns += Number(row.turn_count);
      result = { auditId, status: "invalid_evidence", turnCount: Number(row.turn_count), safeErrorCode: "replay_integrity_failed" };
    }

    await db.execute(
      `INSERT INTO conversation_replay_audits (
         id, chat_session_id, latest_envelope_id, candidate_release, adapter_version, turn_count,
         status, first_difference_turn, first_difference_layer, safe_error_code, summary_json, checked_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT(chat_session_id, latest_envelope_id, candidate_release) DO NOTHING`,
      [
        auditId,
        row.chat_session_id,
        row.latest_envelope_id,
        candidateRelease,
        CONVERSATION_CANDIDATE_ADAPTER_VERSION,
        result.turnCount,
        result.status,
        result.firstDifference?.turn ?? null,
        result.firstDifference?.layer ?? null,
        result.safeErrorCode ?? null,
        JSON.stringify({
          version: CONVERSATION_REPLAY_AUDIT_VERSION,
          status: result.status,
          turnCount: result.turnCount,
          firstDifference: result.firstDifference,
          safeErrorCode: result.safeErrorCode,
          providerCalls: 0,
          commerceWrites: 0,
        }),
        checkedAt,
      ],
    );
    findings.push(result);
  }

  const remaining = await pendingReplaySessionCount(db, candidateRelease);
  const counts: Record<ConversationReplayAuditStatus, number> = { passed: 0, diverged: 0, coverage_gap: 0, invalid_evidence: 0, failed: 0 };
  for (const finding of findings) counts[finding.status] += 1;
  return {
    version: CONVERSATION_REPLAY_AUDIT_VERSION,
    candidateRelease,
    checked: findings.length,
    remaining,
    turns,
    counts,
    findings: findings.filter((finding) => finding.status !== "passed"),
    providerCalls: 0,
    commerceWrites: 0,
  };
}

async function pendingReplaySessions(db: AppDatabase, candidateRelease: string, limit: number): Promise<PendingReplaySession[]> {
  return await db.query<PendingReplaySession>(
    `SELECT envelopes.chat_session_id, envelopes.id AS latest_envelope_id,
            (SELECT COUNT(*) FROM conversation_replay_envelopes turns WHERE turns.chat_session_id = envelopes.chat_session_id) AS turn_count
       FROM conversation_replay_envelopes envelopes
      WHERE NOT EXISTS (
              SELECT 1 FROM conversation_replay_envelopes newer
               WHERE newer.chat_session_id = envelopes.chat_session_id
                 AND (newer.created_at > envelopes.created_at OR (newer.created_at = envelopes.created_at AND newer.id > envelopes.id))
            )
        AND NOT EXISTS (
              SELECT 1 FROM conversation_replay_audits audits
               WHERE audits.chat_session_id = envelopes.chat_session_id
                 AND audits.latest_envelope_id = envelopes.id
                 AND audits.candidate_release = $1
            )
      ORDER BY envelopes.created_at ASC, envelopes.id ASC
      LIMIT $2`,
    [candidateRelease, limit],
  );
}

async function pendingReplaySessionCount(db: AppDatabase, candidateRelease: string): Promise<number> {
  const row = await db.queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count
       FROM conversation_replay_envelopes envelopes
      WHERE NOT EXISTS (
              SELECT 1 FROM conversation_replay_envelopes newer
               WHERE newer.chat_session_id = envelopes.chat_session_id
                 AND (newer.created_at > envelopes.created_at OR (newer.created_at = envelopes.created_at AND newer.id > envelopes.id))
            )
        AND NOT EXISTS (
              SELECT 1 FROM conversation_replay_audits audits
               WHERE audits.chat_session_id = envelopes.chat_session_id
                 AND audits.latest_envelope_id = envelopes.id
                 AND audits.candidate_release = $1
            )`,
    [candidateRelease],
  );
  return Number(row?.count ?? 0);
}

function replayCoverageGap(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /current scope is|unsupported replay (?:purpose|turn)|does not support this replay/i.test(message);
}

function safeRelease(value: string): string {
  const release = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._@+:/-]{0,127}$/.test(release)) throw new Error("Candidate application release must be an immutable non-secret label.");
  return release;
}

function boundedLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 5_000) throw new Error("Replay audit limit must be an integer from 1 to 5000.");
  return value;
}
