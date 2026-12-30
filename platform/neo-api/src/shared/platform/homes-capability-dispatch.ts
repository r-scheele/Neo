import { setTimeout as delay } from "node:timers/promises";
import type { AppDatabase } from "../db";

export class HomesCapabilityDispatchGateTimeout extends Error {}

const MAX_ERASURE_WAIT_MS = 5 * 60_000;

/** Wait without a database connection between attempts. Acquire every participant gate in ID order. */
export async function withHomesCapabilityDispatchGate<T>(
  db: AppDatabase, tenantId: string, participantIds: readonly string[], operation: () => Promise<T>,
  remainingMs?: () => number,
): Promise<T> {
  const ids = [...new Set(participantIds)].sort();
  const expires = performance.now() + MAX_ERASURE_WAIT_MS;
  const remaining = () => Math.min(expires - performance.now(), remainingMs?.() ?? Infinity);
  const tryLock = db.tryWithAdvisoryLock?.bind(db);
  if (!tryLock) throw new Error("Homes dispatch requires non-blocking database advisory locks.");

  async function admit(index: number): Promise<{ value: T } | undefined> {
    if (!(remaining() > 0)) return undefined;
    if (index === ids.length) return { value: await operation() };
    return (await tryLock!(`homes-capability-dispatch:${tenantId}:${ids[index]}`, () => admit(index + 1)))?.value;
  }

  while (remaining() > 0) {
    const attempt = await admit(0);
    if (attempt) return attempt.value;
    if (remaining() > 0) await delay(Math.min(50, remaining()));
  }
  throw new HomesCapabilityDispatchGateTimeout("Homes dispatch admission exceeded its deadline.");
}
