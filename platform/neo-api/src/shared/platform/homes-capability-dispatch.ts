import type { AppDatabase } from "../db";

/** Provider-only gate. Erasure waits here before taking database row locks. */
export async function withHomesCapabilityDispatchGate<T>(
  db: AppDatabase, tenantId: string, participantIds: readonly string[], operation: () => Promise<T>,
): Promise<T> {
  let run = operation;
  for (const id of [...new Set(participantIds)].sort().reverse()) {
    const next = run;
    run = () => db.withAdvisoryLock(`homes-capability-dispatch:${tenantId}:${id}`, next);
  }
  return run();
}
