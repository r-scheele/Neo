import type { AppDatabase } from "../shared/db";
import { enqueueOutboxCommand } from "../shared/durable-queue";

export const MATCH_DOMAIN = "neo-item-matching";
export const MATCH_CONTRACT = "neo-item-matching-v1";
export type MatchJob = ({ reference: string } | { requestId: string }) & { version: number; after: string };

// Both owners publish from the transaction that changed the subject. Never queue facts.
export function enqueueMatch(db: AppDatabase, payload: MatchJob) {
  const commandType = "reference" in payload ? "match_item" : "match_demand";
  const subjectId = "reference" in payload ? payload.reference : payload.requestId;
  return enqueueOutboxCommand(db, {
    domain: MATCH_DOMAIN, commandContractVersion: MATCH_CONTRACT, commandType, payload,
    // Order pages together without letting a dead letter strand a newer version.
    aggregateType: commandType, aggregateId: JSON.stringify([subjectId, payload.version]), orderingSequence: 1,
    priority: 200, provider: "internal", maxAttempts: 6,
    idempotencyKey: JSON.stringify([commandType, subjectId, payload.version, payload.after]),
  });
}
