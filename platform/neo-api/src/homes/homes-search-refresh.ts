import type { AppDatabase } from "../shared/db";
import type { HomesSearchSubscription } from "./homes-searches";
import { homesRefreshSearchTravelEvidence } from "./mobile-maps-details/distance";
import type { HomesRoutingProviderAdapter } from "./mobile-maps-details/types";

export type HomesSearchRefreshResult = { status: "ready" | "unavailable"; message?: string };

/** How long a person waits for travel times. The rest is measured after the answer. */
export const HOMES_TRAVEL_WAIT_MS = 1_500;

type TravelRun = { finished: Promise<{ unavailable: number }>; answered: boolean };
const running = new Map<string, TravelRun>();

/**
 * Refresh the matches of one active search.
 *
 * A search with a travel-time limit first needs a real travel time for each home
 * that fits. The shared route service allows about one question a second, so this
 * waits until `answerBy`, matches the homes measured so far and goes on measuring
 * after the answer. Whatever comes later is matched then, by the same matcher and
 * with the same alerts. Nothing is lost when the process stops: measured homes are
 * stored, and the next refresh asks only about the others.
 *
 * Two refreshes of the same search at the same time share one run.
 */
export async function refreshHomesSearchMatches(input: {
  db: AppDatabase;
  search: Pick<HomesSearchSubscription, "id" | "tenantId" | "participantId" | "version" | "desiredTravelMinutes">;
  routing?: HomesRoutingProviderAdapter;
  answerBy: number;
  evaluate: () => Promise<unknown>;
}): Promise<HomesSearchRefreshResult> {
  const { db, search, evaluate } = input;
  const measure = () => homesRefreshSearchTravelEvidence(db, { tenantId: search.tenantId, participantId: search.participantId, subscriptionId: search.id }, { routing: input.routing });
  if (search.desiredTravelMinutes === undefined) {
    await measure();
    await evaluate();
    return { status: "ready" };
  }

  const key = JSON.stringify([search.tenantId, search.participantId, search.id, search.version]);
  const run = running.get(key) ?? start(key, measure, evaluate);
  let timer: NodeJS.Timeout | undefined;
  const travel = await Promise.race([
    run.finished,
    new Promise<undefined>((resolve) => { timer = setTimeout(resolve, Math.max(0, input.answerBy - Date.now()), undefined); }),
  ]).finally(() => clearTimeout(timer));
  if (!travel) run.answered = true;
  // A home without a travel time cannot match, so matching what is known so far is safe.
  await evaluate();
  if (!travel) return { status: "unavailable", message: "Neo is still checking travel times. More matches may appear, so refresh again in a moment." };
  return travel.unavailable ? { status: "unavailable", message: "Some travel estimates are unavailable. Your search is saved." } : { status: "ready" };
}

function start(key: string, measure: () => Promise<{ unavailable: number }>, evaluate: () => Promise<unknown>): TravelRun {
  const run: TravelRun = {
    answered: false,
    finished: measure().then(async (travel) => {
      if (run.answered) await evaluate();
      return travel;
    }).finally(() => running.delete(key)),
  };
  running.set(key, run);
  // Nobody is waiting any more after the answer. The error text is left out of the log.
  run.finished.catch(() => { if (run.answered) console.error("homes.search.travel_refresh_stopped"); });
  return run;
}
