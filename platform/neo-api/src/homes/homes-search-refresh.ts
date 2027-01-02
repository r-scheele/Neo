import type { AppDatabase } from "../shared/db";
import type { HomesSearchSubscription } from "./homes-searches";
import { homesRefreshSearchTravelEvidence } from "./mobile-maps-details/distance";
import type { HomesRoutingProviderAdapter } from "./mobile-maps-details/types";

export type HomesSearchRefreshResult = { status: "ready" | "unavailable"; message?: string };

/** How long a person waits for travel times. The rest is measured after the answer. */
export const HOMES_TRAVEL_WAIT_MS = 1_500;

/**
 * `planned` settles as soon as `open` is known. `waiting` counts the people who have no answer yet.
 * `newest` is the number of the last refresh that had come in when the run started.
 */
type TravelRun = { newest: number; finished: Promise<{ unavailable: number }>; planned: Promise<void>; open: number; unavailable: number; waiting: number };
const running = new Map<string, TravelRun>();
let refreshes = 0;

/**
 * Refresh the matches of one active search.
 *
 * A search with a travel-time limit first needs a real travel time for each home
 * that fits. The shared route service allows about one question a second, so a run
 * measures the homes one after the other and matches each of them at once. The
 * person gets an answer at `answerBy`; the run goes on after it. Nothing is lost
 * when it stops: the next refresh matches what was measured and asks only about
 * the others.
 *
 * Refreshes of the same search at the same time share one run, and after it one
 * more for all who came in while it was going. `number` is for that second look.
 */
export async function refreshHomesSearchMatches(input: {
  db: AppDatabase;
  search: Pick<HomesSearchSubscription, "id" | "tenantId" | "participantId" | "version" | "desiredTravelMinutes">;
  routing?: HomesRoutingProviderAdapter;
  answerBy: number;
  /** Matches all published homes. Only for a search without a travel-time limit. */
  matchAll: () => Promise<unknown>;
  matchHome: (listingId: string) => Promise<unknown>;
}, number = ++refreshes): Promise<HomesSearchRefreshResult> {
  const { search } = input;
  if (search.desiredTravelMinutes === undefined) {
    await input.matchAll();
    return { status: "ready" };
  }

  const key = JSON.stringify([search.tenantId, search.participantId, search.id, search.version]);
  const run = running.get(key) ?? start(key, input);
  let timer: NodeJS.Timeout | undefined;
  run.waiting += 1;
  try {
    const finished = await Promise.race([
      run.finished,
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, Math.max(0, input.answerBy - Date.now()), undefined); }),
    ]);
    // A run that started before this refresh came in may have missed the newest home, so look once more.
    if (run.newest < number && finished && !finished.unavailable) return await refreshHomesSearchMatches(input, number);
    // Another search may have used up the time. What is left to do here is known after one look at the homes.
    if (!finished) await Promise.race([run.finished, run.planned]);
    // A run that started earlier may only be measuring matched homes again, and says nothing about a home published since.
    if (!finished && (run.open > 0 || run.newest < number)) return { status: "unavailable", message: "Neo is still checking travel times. More matches may appear, so refresh again in a moment." };
    return (finished ?? run).unavailable ? { status: "unavailable", message: "Some travel estimates are unavailable. Your search is saved." } : { status: "ready" };
  } finally {
    clearTimeout(timer);
    run.waiting -= 1;
  }
}

function start(key: string, { db, search, routing, matchHome }: Parameters<typeof refreshHomesSearchMatches>[0]): TravelRun {
  let planned!: () => void;
  const run: TravelRun = { newest: refreshes, open: 0, unavailable: 0, waiting: 0, planned: new Promise((resolve) => { planned = resolve; }), finished: Promise.resolve({ unavailable: 0 }) };
  run.finished = homesRefreshSearchTravelEvidence(db, { tenantId: search.tenantId, participantId: search.participantId, subscriptionId: search.id }, { routing }, {
    // The match, its alert and its message are saved together or not at all, so a stop in between loses no alert.
    matchHome: (listingId) => db.transaction(() => matchHome(listingId)),
    priority: () => run.waiting ? "refresh" : "background",
    onProgress: (progress) => { Object.assign(run, progress); planned(); },
  }).finally(() => running.delete(key));
  running.set(key, run);
  // Nobody is waiting any more after the answer. The error text is left out of the log, because it can hold private facts.
  run.finished.catch(() => { if (!run.waiting) console.error("homes.search.travel_refresh_stopped"); });
  return run;
}
