import type { AppDatabase } from "../../shared/db";
import { inspectionConflict, inspectionNotSignedIn } from "./authorization";
import { boundedText, sha256 } from "./support";
import type { ResolvedInspectionActor } from "./types";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}

/** Serializes retries and stores the original outcome together with the state change. */
export async function inspectionMutation<T>(db: AppDatabase, actor: ResolvedInspectionActor, operation: string,
  input: { sourceEventId: string; now?: string; traceId?: string }, action: (transaction: AppDatabase) => Promise<T>): Promise<T> {
  const key = boundedText(input.sourceEventId, "Source event", 200);
  const actorId = actor.staffUserId ?? actor.participantId ?? actor.staffRole ?? "";
  const { now, traceId, ...payload } = input;
  const hash = sha256(JSON.stringify(canonical(payload)));
  return await db.transaction(async (transaction) => {
    await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`inspection:${actor.tenantId}:${actorId}:${operation}:${key}`]);
    // The actor was resolved before this transaction. A share lock on the participant waits for an
    // erasure in flight, so a request that raced it writes nothing for the erased participant.
    if (actor.participantId) {
      const participant = await transaction.queryOne<{ erased_at: string | null }>(
        "SELECT erased_at FROM homes_participants WHERE tenant_id = $1 AND id = $2 FOR SHARE", [actor.tenantId, actor.participantId]);
      if (!participant || participant.erased_at) throw inspectionNotSignedIn();
    }
    const existing = await transaction.queryOne<{ payload_hash: string; result_json: string }>(
      "SELECT payload_hash, result_json FROM homes_inspection_mutation_results WHERE tenant_id = $1 AND actor_id = $2 AND operation = $3 AND source_event_id = $4", [actor.tenantId, actorId, operation, key]);
    if (existing) {
      if (existing.payload_hash !== hash) throw inspectionConflict("That action key was already used for different details.", "idempotency_conflict");
      return JSON.parse(existing.result_json) as T;
    }
    const result = await action(transaction);
    await transaction.execute("INSERT INTO homes_inspection_mutation_results (tenant_id, actor_id, operation, source_event_id, payload_hash, result_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [actor.tenantId, actorId, operation, key, hash, JSON.stringify(result ?? null), now ?? new Date().toISOString()]);
    return result;
  });
}
