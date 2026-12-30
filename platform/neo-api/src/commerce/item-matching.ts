import { randomUUID } from "node:crypto";
import { listDemandCandidates, lockCurrentDemand, withinPriceCeiling, type DemandRequirements } from "../neo-core/demand-requests";
import { enqueueMatch, MATCH_CONTRACT, MATCH_DOMAIN, type MatchJob } from "../neo-core/item-match-jobs";
import type { AppDatabase } from "../shared/db";
import { isRetryablePostgresError, TransientProviderError } from "../shared/durable-queue";
import { notificationParticipant, withNotificationParticipant } from "../shared/notifications/preferences";
import { defineDomainQueueRegistration, DOMAIN_QUEUE_REGISTRATION_VERSION } from "../shared/platform/domain-queue";
import { listItemCandidates, lockCurrentPersonalItem, type PublicPersonalItem } from "./personal-items";

type Approval = (tx: AppDatabase, reference: string, version: number) => Promise<boolean>;
type Pair = { participantId: string; requestId: string; requestVersion: number; reference: string; itemVersion: number };
type Keys = { product: string; name: string; model: string | null; variant: string | null; size: string | null; area: string;
  item_variant: string | null; item_size: string | null; item_area: string };

export function evaluateMatch(want: DemandRequirements, item: PublicPersonalItem, keys: Keys) {
  if (!keys.product || (keys.product !== keys.name && keys.product !== keys.model) || !(item.quantity >= 1)
    || !withinPriceCeiling(want.priceCeiling, item.priceKobo)) return;
  const reasons = ["product_exact", "available", want.priceCeiling ? "price_within_ceiling" : "no_price_limit"];
  if (want.condition !== "any") {
    if (!want.condition || want.condition !== item.condition) return;
    reasons.push("condition_exact");
  }
  if (want.storageGb !== undefined) {
    if (want.storageGb !== item.storageGB) return;
    reasons.push("storage_exact");
  }
  if (want.variant !== undefined) {
    if (!keys.variant || keys.variant !== keys.item_variant) return;
    reasons.push("variant_exact");
  }
  if (want.size !== undefined) {
    if (!keys.size || keys.size !== keys.item_size) return;
    reasons.push("size_exact");
  }
  if (want.location?.flexibility !== "anywhere") {
    if (want.location?.flexibility !== "this_area" || !keys.area || keys.area !== keys.item_area) return;
    reasons.push("area_same");
  }
  return reasons;
}

async function currentReasons(tx: AppDatabase, pair: Pair, approved: Approval) {
  const { participantId, requestId, requestVersion, reference, itemVersion } = pair;
  const demand = await lockCurrentDemand(tx, requestId, requestVersion);
  if (!demand || demand.participantId !== participantId) return;
  const item = await lockCurrentPersonalItem(tx, reference, itemVersion, participantId);
  if (!item || !await approved(tx, reference, itemVersion)) return;
  const want = demand.requirements;
  const keys = await tx.queryOne<Keys>(`SELECT neo_match_key($1) AS product, neo_match_key($2) AS name,
    neo_match_key($3) AS model, neo_match_key($4) AS variant, neo_match_key($5) AS item_variant,
    neo_match_key($6) AS size, neo_match_key($7) AS item_size, neo_match_key($8) AS area, neo_match_key($9) AS item_area`,
  [want.product, item.name, item.model, want.variant, item.variant, want.size, item.size, want.location?.area, item.area]);
  return evaluateMatch(want, item, keys!);
}

// A buyer may disappear between page selection and acquisition of the canonical lock.
// Skip that candidate without losing the rest of the page. Preserve all database failures.
async function withBuyer<T>(db: AppDatabase, participantId: string, action: (tx: AppDatabase) => Promise<T>) {
  try {
    return await withNotificationParticipant(db, participantId, action);
  } catch (error) {
    if (error instanceof Error && error.message === "Notification participant not found."
      && !await notificationParticipant(db, participantId)) return;
    throw error;
  }
}

async function storePair(db: AppDatabase, pair: Pair, approved: Approval) {
  await withBuyer(db, pair.participantId, async tx => {
    const reasons = await currentReasons(tx, pair, approved);
    if (!reasons) return;
    await tx.execute(`INSERT INTO neo_item_matches
      (id, participant_id, request_id, reference, request_version, item_version, rule_version, reasons)
      VALUES ($1,$2,$3,$4,$5,$6,1,$7)
      ON CONFLICT (request_id, reference) DO UPDATE SET request_version=excluded.request_version,
        item_version=excluded.item_version, rule_version=excluded.rule_version, reasons=excluded.reasons, updated_at=clock_timestamp()
      WHERE (neo_item_matches.request_version, neo_item_matches.item_version, neo_item_matches.rule_version)
        IS DISTINCT FROM (excluded.request_version, excluded.item_version, excluded.rule_version)`,
    [randomUUID(), pair.participantId, pair.requestId, pair.reference, pair.requestVersion, pair.itemVersion, JSON.stringify(reasons)]);
  });
}

// A stored row is history, never proof of eligibility. The caller supplies the resolved buyer.
export async function readCurrentMatch(db: AppDatabase, participantId: string, id: string, approved?: Approval) {
  if (!approved) return;
  return withBuyer(db, participantId, async tx => {
    const pair = await tx.queryOne<Pair>(`SELECT participant_id AS "participantId", request_id AS "requestId",
      request_version AS "requestVersion", reference, item_version AS "itemVersion"
      FROM neo_item_matches m WHERE id=$1 AND participant_id=$2 AND NOT EXISTS
        (SELECT 1 FROM neo_item_matches d WHERE d.participant_id=$2 AND d.reference=m.reference AND d.declined_at IS NOT NULL)`,
    [id, participantId]);
    if (!pair) return;
    const reasons = await currentReasons(tx, pair, approved);
    if (reasons) return { id, reference: pair.reference, version: pair.itemVersion, reasons };
  });
}

export function declineMatch(db: AppDatabase, participantId: string, id: string) {
  return withBuyer(db, participantId, async tx => {
    await tx.execute(`UPDATE neo_item_matches SET declined_at=clock_timestamp(), updated_at=clock_timestamp()
      WHERE participant_id=$1 AND declined_at IS NULL AND reference=(
        SELECT reference FROM neo_item_matches WHERE id=$2 AND participant_id=$1)`, [participantId, id]);
  });
}

const PAGE = 200;

async function matchItem(db: AppDatabase, job: MatchJob & { reference: string }, approved: Approval) {
  const subject = await db.queryOne<{ name: string; model: string }>(`SELECT neo_match_key(web_facts->>'name') AS name,
    neo_match_key(web_facts->>'model') AS model FROM neo_personal_items
    WHERE reference=$1 AND version=$2 AND state='published' AND expires_at > now()`, [job.reference, job.version]);
  if (!subject) return;
  const page = await listDemandCandidates(db, [subject.name, subject.model].filter(Boolean), job.after, PAGE);
  for (const row of page) {
    await storePair(db, { participantId: row.participantId, requestId: row.requestId, requestVersion: row.version,
      reference: job.reference, itemVersion: job.version }, approved);
  }
  if (page.length === PAGE) await enqueueMatch(db, { ...job, after: page[PAGE - 1].requestId });
}

async function matchDemand(db: AppDatabase, job: MatchJob & { requestId: string }, approved: Approval) {
  const subject = await db.queryOne<{ product: string; participantId: string }>(`SELECT neo_match_key(requirements->>'product') AS product,
    participant_id AS "participantId" FROM neo_demand_requests
    WHERE id=$1 AND version=$2 AND state='active' AND expires_at > now()`, [job.requestId, job.version]);
  if (!subject?.product) return;
  const page = await listItemCandidates(db, subject.product, job.after, PAGE);
  for (const row of page) {
    await storePair(db, { participantId: subject.participantId, requestId: job.requestId, requestVersion: job.version,
      reference: row.reference, itemVersion: row.version }, approved);
  }
  if (page.length === PAGE) await enqueueMatch(db, { ...job, after: page[PAGE - 1].reference });
}

export function itemMatchingQueue(approved?: Approval) {
  async function handle(db: AppDatabase, command: { payload: unknown }) {
    if (!approved) return;
    const job = command.payload as MatchJob;
    try {
      if ("reference" in job) await matchItem(db, job, approved);
      else await matchDemand(db, job, approved);
    } catch (error) {
      if (isRetryablePostgresError(error)) throw new TransientProviderError("Matching records busy.");
      throw error;
    }
  }
  return defineDomainQueueRegistration({
    schemaVersion: DOMAIN_QUEUE_REGISTRATION_VERSION, domain: MATCH_DOMAIN,
    eventContractVersion: MATCH_CONTRACT, commandContractVersion: MATCH_CONTRACT,
    inbox: {}, outbox: { match_item: handle, match_demand: handle },
  });
}
