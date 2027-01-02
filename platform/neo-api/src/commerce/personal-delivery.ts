// ENG-PLAN-0967 Phase A: agree delivery terms for a personal item and compare test quotes.
// Nothing here books, pays or messages. No route calls it yet; couriers and the #960 exchange
// reader are injected, and every action is unavailable without them.
import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { eligibleOwner, lockCurrentPersonalItem } from "./personal-items";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation,
  defineDomainConfirmationRegistration, readBoundDomainConfirmation,
} from "../shared/platform/domain-confirmation";
import { validateLogisticsQuote } from "../shared/shipments";

// Provided by #960 (commerce/item-interest.ts). It takes the buyer and owner locks inside `tx`, so it
// is always the first thing a transaction does here, and returns undefined for anything no longer open.
// #960 records no agreed quantity: both people approving the same delivery terms is that agreement.
export type ReadDeliveryExchange = (tx: AppDatabase,
  input: { tenantId: string; exchangeId: string; actorUserId: string }) => Promise<{
    buyerUserId: string;
    ownerUserId: string;
    itemReference: string;
    listingVersion: number;
    conversationRevision: number;
  } | undefined>;

export type DeliveryPackage = { lengthCm: number; widthCm: number; heightCm: number; weightGrams: number };
export type DeliveryTerms = {
  quantity: number;
  itemSubtotalKobo: number;
  payer: "buyer" | "owner";
  package: DeliveryPackage;
  collectAfter: string;
  collectBefore: string;
  couriers: string[];
};
export type DeliveryPoint = { area: string; contact: string; address: string; directions: string };
type Side = "pickup" | "destination";

export type TestCourier = {
  id: string;
  quote(input: {
    kind: "personal_simulation";
    reference: string;
    quantity: number;
    package: DeliveryPackage;
    collectAfter: string;
    collectBefore: string;
    pickup: DeliveryPoint;
    destination: DeliveryPoint;
  }): Promise<{
    quoteReference: string;
    currency: string;
    // Every mandatory charge. A charge with no amount makes the total unknown.
    charges: { label: string; amountKobo: number | null }[];
    window: string;
    validUntil: string;
    guaranteedArrival?: { latestAt: string; proof: string };
  }>;
};

export type DeliveryDeps = { readExchange?: ReadDeliveryExchange; couriers?: TestCourier[]; quoteTimeoutMs?: number };
export type DeliveryActor = { tenantId: string; userId: string };

export class DeliveryUnavailableError extends Error {
  constructor() {
    // One reply for missing, foreign, closed, stale and unapproved.
    super("Delivery is not available for this conversation.");
    this.name = "DeliveryUnavailableError";
  }
}

export const unavailable = () => new DeliveryUnavailableError();

// Stable over key order at every depth: stored JSONB does not keep the order it was written in.
export const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_key, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item)).digest("hex");
export const CONFIRMATION_MS = 15 * 60_000;
const QUOTE_TIMEOUT_MS = 10_000;

type QuotePayload = { arrangementId: string; revision: number; digest: string };
export type BookingPayload = QuotePayload & { quoteId: string; reference: string };
const bookingPayload = (payload: BookingPayload) => {
  if (!payload?.arrangementId || !Number.isSafeInteger(payload.revision) || !payload.digest || !payload.quoteId || !payload.reference) {
    throw unavailable();
  }
};
export const confirmations = defineDomainConfirmationRegistration<"personal-delivery", "quote" | "booking" | "dispatch", QuotePayload | BookingPayload>({
  schemaVersion: "neo-domain-confirmation-registration-v1",
  domain: "personal-delivery",
  actionContractVersion: "neo-personal-delivery-actions-v1",
  codecs: {
    booking: { payloadSchemaVersion: "neo-personal-delivery-booking-v1", validate: (payload) => bookingPayload(payload as BookingPayload) },
    dispatch: { payloadSchemaVersion: "neo-personal-delivery-dispatch-v1", validate: (payload) => bookingPayload(payload as BookingPayload) },
    quote: {
      payloadSchemaVersion: "neo-personal-delivery-quote-v1",
      validate(payload) {
        if (!payload?.arrangementId || !Number.isSafeInteger(payload.revision) || !payload.digest) throw unavailable();
      },
    },
  },
});

export type Arrangement = {
  id: string; tenant_id: string; exchange_id: string; buyer_id: string; owner_id: string; item_reference: string;
  listing_version: number; conversation_revision: number; terms: DeliveryTerms | null; revision: number;
};
export type Point = DeliveryPoint & { side: Side; actor_id: string; revision: number };
export type QuoteRow = {
  id: string; revision: number; pickup_revision: number; destination_revision: number; courier: string;
  fee_kobo: string | number; currency: string; charges: { label: string; amountKobo: number }[];
  delivery_window: string; latest_arrival: Date | null; valid_until: Date;
};

// The #960 reader and the item lock use NOWAIT, so a busy row retries the whole transaction.
export async function locked<T>(db: AppDatabase, work: (tx: AppDatabase) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.transaction(work);
    } catch (error) {
      if ((error as { code?: string }).code !== "55P03") throw error;
      // Nothing was committed, so say so and let the person press again.
      if (attempt === 3) throw new Error("Please retry.", { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}

export async function eligibility(tx: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor, exchangeId: string) {
  if (!deps.readExchange || !actor.tenantId || !actor.userId) throw unavailable();
  const exchange = await deps.readExchange(tx, { tenantId: actor.tenantId, exchangeId, actorUserId: actor.userId });
  if (!exchange || (actor.userId !== exchange.buyerUserId && actor.userId !== exchange.ownerUserId)) throw unavailable();
  // Both people, not only the caller: nothing new starts for an account awaiting deletion.
  const people = [exchange.buyerUserId, exchange.ownerUserId];
  if ((await tx.query(`SELECT 1 FROM users u WHERE u.id IN ($1,$2) AND ${eligibleOwner}`, people)).length !== 2) throw unavailable();
  if (!await tx.queryOne("SELECT 1 FROM personal_web_submissions WHERE reference=$1 AND tenant_id=$2",
    [exchange.itemReference, actor.tenantId])) throw unavailable();
  const item = await lockCurrentPersonalItem(tx, exchange.itemReference, exchange.listingVersion, exchange.buyerUserId);
  if (!item || item.fulfilment === "pickup") throw unavailable();
  return { exchange, item };
}

// Everything about an existing arrangement goes through here, so each call rechecks the exchange.
export async function withArrangement<T>(
  db: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor, id: string,
  work: (tx: AppDatabase, state: Awaited<ReturnType<typeof eligibility>> & { arrangement: Arrangement; side: Side }) => Promise<T>,
): Promise<T> {
  return locked(db, async (tx) => {
    // exchange_id never changes, so it is safe to read before any lock.
    const found = await tx.queryOne<{ exchange_id: string }>(
      `SELECT exchange_id FROM personal_delivery_arrangements
       WHERE id=$1 AND tenant_id=$2 AND $3 IN (buyer_id, owner_id) AND state='open'`, [id, actor.tenantId, actor.userId]);
    if (!found) throw unavailable();
    const current = await eligibility(tx, deps, actor, found.exchange_id);
    const arrangement = await tx.queryOne<Arrangement>(
      "SELECT * FROM personal_delivery_arrangements WHERE id=$1 AND state='open' FOR UPDATE", [id]);
    const { exchange } = current;
    if (!arrangement || arrangement.buyer_id !== exchange.buyerUserId || arrangement.owner_id !== exchange.ownerUserId
      || arrangement.item_reference !== exchange.itemReference || arrangement.listing_version !== exchange.listingVersion
      || arrangement.conversation_revision !== exchange.conversationRevision) throw unavailable();
    return work(tx, { ...current, arrangement, side: actor.userId === arrangement.owner_id ? "pickup" : "destination" });
  });
}

export function points(tx: AppDatabase, arrangementId: string) {
  return tx.query<Point>(
    "SELECT side, actor_id, revision, area, contact, address, directions FROM personal_delivery_points WHERE arrangement_id=$1 ORDER BY side",
    [arrangementId]);
}

async function changed(tx: AppDatabase, arrangement: Arrangement, actorId: string, action: string): Promise<number> {
  const revision = arrangement.revision + 1;
  await tx.execute("UPDATE personal_delivery_arrangements SET revision=$2, updated_at=clock_timestamp() WHERE id=$1",
    [arrangement.id, revision]);
  await audit(tx, actorId, action, arrangement.id, revision);
  return revision;
}

export async function audit(tx: AppDatabase, actorId: string, action: string, id: string, revision: number) {
  // Opaque references only: never a price, address or contact.
  await insertAuditLogAsync(tx, { actor: { actorType: "user", actorId }, action: "personal_delivery." + action,
    entityType: "personal_delivery", entityId: id, before: null, after: { revision } });
}

export async function openDelivery(db: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor, exchangeId: string) {
  return locked(db, async (tx) => {
    const { exchange } = await eligibility(tx, deps, actor, exchangeId);
    const existing = await tx.queryOne<Arrangement>(
      "SELECT * FROM personal_delivery_arrangements WHERE tenant_id=$1 AND exchange_id=$2 AND state='open' FOR UPDATE",
      [actor.tenantId, exchangeId]);
    if (existing) {
      if (existing.listing_version === exchange.listingVersion && existing.conversation_revision === exchange.conversationRevision
        && existing.buyer_id === exchange.buyerUserId) return { id: existing.id, revision: existing.revision };
      // The listing or the conversation moved on: the old terms, addresses and quotes go with it.
      await discard(tx, existing.id);
    }
    const id = randomUUID();
    await tx.execute(`INSERT INTO personal_delivery_arrangements
      (id,tenant_id,exchange_id,buyer_id,owner_id,item_reference,listing_version,conversation_revision)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, actor.tenantId, exchangeId, exchange.buyerUserId, exchange.ownerUserId, exchange.itemReference,
      exchange.listingVersion, exchange.conversationRevision]);
    await audit(tx, actor.userId, "open", id, 1);
    return { id, revision: 1 };
  });
}

async function discard(tx: AppDatabase, arrangementId: string) {
  for (const table of ["personal_delivery_points", "personal_delivery_decisions", "personal_delivery_quotes"]) {
    await tx.execute(`DELETE FROM ${table} WHERE arrangement_id=$1`, [arrangementId]);
  }
  await tx.execute("UPDATE personal_delivery_arrangements SET state='closed', terms=NULL, updated_at=clock_timestamp() WHERE id=$1",
    [arrangementId]);
}

// Either person can stop. It needs no eligible item or open conversation.
export async function closeDelivery(db: AppDatabase, actor: DeliveryActor, arrangementId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const row = await tx.queryOne<{ revision: number }>(
      `SELECT revision FROM personal_delivery_arrangements
       WHERE id=$1 AND tenant_id=$2 AND $3 IN (buyer_id, owner_id) AND state='open' FOR UPDATE`,
      [arrangementId, actor.tenantId, actor.userId]);
    if (!row) return false;
    await discard(tx, arrangementId);
    await audit(tx, actor.userId, "close", arrangementId, row.revision);
    return true;
  });
}

function onlyKeys(value: object, keys: string[]) {
  if (!value || typeof value !== "object" || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error("Unexpected delivery field.");
  }
}

function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function text(value: unknown, max: number, label: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > max) throw new Error(`Enter the ${label}.`);
  return trimmed;
}

export async function proposeDeliveryTerms(db: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor, arrangementId: string,
  input: DeliveryTerms) {
  onlyKeys(input, ["quantity", "itemSubtotalKobo", "payer", "package", "collectAfter", "collectBefore", "couriers"]);
  onlyKeys(input.package, ["lengthCm", "widthCm", "heightCm", "weightGrams"]);
  const { lengthCm, widthCm, heightCm, weightGrams } = input.package;
  const after = Date.parse(input.collectAfter), before = Date.parse(input.collectBefore);
  if (!positive(input.quantity) || !positive(input.itemSubtotalKobo) || (input.payer !== "buyer" && input.payer !== "owner")) {
    throw new Error("Enter the quantity, item total and who pays for delivery.");
  }
  if (![lengthCm, widthCm, heightCm, weightGrams].every(positive)) throw new Error("Enter the package size and weight.");
  if (!(after < before) || before <= Date.now()) throw new Error("Enter a future collection window.");
  const known = new Set((deps.couriers ?? []).map((courier) => courier.id));
  const couriers = Array.isArray(input.couriers) ? [...new Set(input.couriers)].sort() : [];
  if (!couriers.length || !couriers.every((id) => known.has(id))) throw new Error("Choose an available courier.");
  return withArrangement(db, deps, actor, arrangementId, async (tx, { arrangement, item }) => {
    if (input.quantity > item.quantity) throw new Error("That quantity is not available.");
    const terms: DeliveryTerms = { quantity: input.quantity, itemSubtotalKobo: input.itemSubtotalKobo, payer: input.payer,
      package: { lengthCm, widthCm, heightCm, weightGrams }, collectAfter: new Date(after).toISOString(),
      collectBefore: new Date(before).toISOString(), couriers };
    if (arrangement.terms && digestOf(arrangement.terms) === digestOf(terms)) return { revision: arrangement.revision };
    await tx.execute("UPDATE personal_delivery_arrangements SET terms=$2 WHERE id=$1", [arrangementId, JSON.stringify(terms)]);
    return { revision: await changed(tx, arrangement, actor.userId, "terms") };
  });
}

// The owner writes the pickup and the buyer writes the destination. The side is never an input.
export async function saveDeliveryPoint(db: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor, arrangementId: string,
  input: DeliveryPoint) {
  onlyKeys(input, ["area", "contact", "address", "directions"]);
  const point: DeliveryPoint = {
    area: text(input.area, 80, "area"),
    contact: text(input.contact, 80, "contact for the courier"),
    address: text(input.address, 300, "address"),
    directions: text(input.directions, 300, "directions"),
  };
  return withArrangement(db, deps, actor, arrangementId, async (tx, { arrangement, side }) => {
    const saved = (await points(tx, arrangementId)).find((row) => row.side === side);
    if (saved && saved.area === point.area && saved.contact === point.contact && saved.address === point.address
      && saved.directions === point.directions) return { revision: arrangement.revision };
    const revision = await changed(tx, arrangement, actor.userId, "point");
    await tx.execute(`INSERT INTO personal_delivery_points(arrangement_id,side,actor_id,revision,area,contact,address,directions)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (arrangement_id,side) DO UPDATE SET revision=EXCLUDED.revision,
      area=EXCLUDED.area, contact=EXCLUDED.contact, address=EXCLUDED.address, directions=EXCLUDED.directions,
      updated_at=clock_timestamp()`,
    [arrangementId, side, actor.userId, revision, point.area, point.contact, point.address, point.directions]);
    return { revision };
  });
}

// What both people approve. It covers the address revisions without containing an address.
export function termsDigest(arrangement: Arrangement, rows: Point[]): string {
  return digestOf({ terms: arrangement.terms, listingVersion: arrangement.listing_version,
    conversationRevision: arrangement.conversation_revision, points: rows.map((row) => [row.side, row.revision]) });
}

const pickupClosed = (terms: DeliveryTerms) => !(Date.parse(terms.collectBefore) > Date.now());

export async function currentQuotes(tx: AppDatabase, arrangement: Arrangement): Promise<QuoteRow[]> {
  // A price for a collection that can no longer happen counts for nothing.
  if (!arrangement.terms || pickupClosed(arrangement.terms)) return [];
  return tx.query<QuoteRow>(`SELECT * FROM personal_delivery_quotes
    WHERE arrangement_id=$1 AND revision=$2 AND valid_until > clock_timestamp() ORDER BY fee_kobo, courier`,
  [arrangement.id, arrangement.revision]);
}

export async function approvals(tx: AppDatabase, arrangement: Arrangement, digest: string,
  action: "quote" | "booking" = "quote"): Promise<Set<string>> {
  const rows = await tx.query<{ actor_id: string }>(`SELECT actor_id FROM personal_delivery_decisions
    WHERE arrangement_id=$1 AND action=$4 AND revision=$2 AND terms_digest=$3`,
  [arrangement.id, arrangement.revision, digest, action]);
  return new Set(rows.map((row) => row.actor_id));
}

export function totals(terms: DeliveryTerms, feeKobo: number) {
  const buyerKobo = terms.itemSubtotalKobo + (terms.payer === "buyer" ? feeKobo : 0);
  const ownerKobo = terms.payer === "owner" ? feeKobo : 0;
  return { buyerKobo, ownerKobo };
}

// A viewer sees their own point, the other person's area, and the shared terms and prices.
export async function viewDelivery(db: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor, arrangementId: string) {
  return withArrangement(db, deps, actor, arrangementId, async (tx, { arrangement, side }) => {
    const rows = await points(tx, arrangementId);
    const mine = rows.find((row) => row.side === side);
    const approved = await approvals(tx, arrangement, termsDigest(arrangement, rows));
    const terms = arrangement.terms;
    return {
      id: arrangement.id,
      revision: arrangement.revision,
      role: side === "pickup" ? "owner" as const : "buyer" as const,
      terms,
      myPoint: mine && { area: mine.area, contact: mine.contact, address: mine.address, directions: mine.directions },
      areas: Object.fromEntries(rows.map((row) => [row.side, row.area])) as Partial<Record<Side, string>>,
      approvedByMe: approved.has(actor.userId),
      approvedByBoth: approved.has(arrangement.buyer_id) && approved.has(arrangement.owner_id),
      quotes: terms ? (await currentQuotes(tx, arrangement)).map((quote) => ({
        id: quote.id,
        courier: quote.courier,
        feeKobo: Number(quote.fee_kobo),
        currency: quote.currency,
        charges: quote.charges,
        window: quote.delivery_window,
        guaranteedLatestArrival: quote.latest_arrival?.toISOString() ?? null,
        validUntil: quote.valid_until.toISOString(),
        destinationRevision: quote.destination_revision,
        ...totals(terms, Number(quote.fee_kobo)),
      })) : [],
    };
  });
}

// Shows one person exactly what they are about to approve and returns the form proof for it.
export async function reviewDeliveryQuoteTerms(db: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor,
  arrangementId: string, sessionId: string) {
  return withArrangement(db, deps, actor, arrangementId, async (tx, { arrangement }) => {
    const rows = await points(tx, arrangementId);
    if (!arrangement.terms || rows.length !== 2) throw new Error("Both addresses and the delivery terms are needed first.");
    const { token } = await createDomainConfirmation(tx, confirmations, {
      tenantId: actor.tenantId, actionType: "quote", actorId: actor.userId, subjectId: arrangementId, sessionId,
      payload: { arrangementId, revision: arrangement.revision, digest: termsDigest(arrangement, rows) },
      displayedSummary: "Use both addresses to get test delivery prices", idempotencyKey: randomUUID(),
      expiresAt: new Date(Date.now() + CONFIRMATION_MS).toISOString(),
    });
    return { token, revision: arrangement.revision, terms: arrangement.terms,
      areas: Object.fromEntries(rows.map((row) => [row.side, row.area])) as Record<Side, string> };
  });
}

export async function confirmDeliveryQuoteTerms(db: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor,
  arrangementId: string, sessionId: string, token: string, eventId: string): Promise<{ status: "approved"; revision: number }> {
  const binding = { tenantId: actor.tenantId, actorId: actor.userId, subjectId: arrangementId, sessionId, token };
  // A repeated press answers what was recorded, even after the terms or the item changed.
  const earlier = await readBoundDomainConfirmation(db, confirmations, binding);
  if (earlier.status === "completed") return { status: "approved", revision: earlier.payload.revision };
  return withArrangement(db, deps, actor, arrangementId, async (tx, { arrangement }) => {
    const current = await readBoundDomainConfirmation(tx, confirmations, binding);
    if (current.status === "completed") return { status: "approved" as const, revision: current.payload.revision };
    const claimed = await claimDomainConfirmation(tx, confirmations, { ...binding, confirmationEventId: eventId });
    const { revision, digest } = claimed.payload;
    if (revision !== arrangement.revision || digest !== termsDigest(arrangement, await points(tx, arrangementId))) {
      throw new Error("These delivery terms changed. Review them again.");
    }
    await tx.execute(`INSERT INTO personal_delivery_decisions
      (arrangement_id,actor_id,action,revision,terms_digest,receipt_reference,review_deadline)
      VALUES ($1,$2,'quote',$3,$4,$5,$6) ON CONFLICT (arrangement_id,actor_id,action,revision) DO NOTHING`,
    [arrangementId, actor.userId, revision, digest, claimed.id, claimed.expiresAt]);
    await audit(tx, actor.userId, "approve_quote", arrangementId, revision);
    await completeDomainConfirmation(tx, confirmations, { tenantId: actor.tenantId, id: claimed.id, result: { revision } });
    return { status: "approved" as const, revision };
  });
}

type CourierAnswer = Awaited<ReturnType<TestCourier["quote"]>>;

// One silent courier must not hold back the others. It is not retried and a late answer is ignored.
async function within(answer: Promise<CourierAnswer>, ms: number): Promise<CourierAnswer> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([answer, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Courier did not answer.")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// Undefined when the answer is incomplete, stale or not money we can add up.
function acceptQuote(answer: CourierAnswer, terms: DeliveryTerms) {
  try {
    if (answer.currency !== "NGN" || !answer.charges.length) return;
    let feeKobo = 0;
    for (const charge of answer.charges) {
      if (!charge.label?.trim() || !Number.isSafeInteger(charge.amountKobo) || charge.amountKobo! < 0) return;
      feeKobo += charge.amountKobo!;
    }
    if (!Number.isSafeInteger(feeKobo + terms.itemSubtotalKobo)) return;
    validateLogisticsQuote({ providerReference: answer.quoteReference, fee: feeKobo, currency: "NGN",
      promisedDeliveryWindow: answer.window });
    if (!(Date.parse(answer.validUntil) > Date.now())) return;
    const arrival = answer.guaranteedArrival;
    // A guarantee needs a time with a zone and its own proof, later than now and than the first pickup.
    // The window text is only displayed.
    const guaranteed = arrival && arrival.proof?.trim() && /(Z|[+-]\d\d:\d\d)$/.test(arrival.latestAt)
      && Date.parse(arrival.latestAt) > Math.max(Date.now(), Date.parse(terms.collectAfter)) ? arrival : undefined;
    return { feeKobo, answer, guaranteed };
  } catch {
    return;
  }
}

export async function requestDeliveryQuotes(db: AppDatabase, deps: DeliveryDeps, actor: DeliveryActor, arrangementId: string) {
  const prepared = await withArrangement(db, deps, actor, arrangementId, async (tx, { arrangement }) => {
    const rows = await points(tx, arrangementId);
    const approved = await approvals(tx, arrangement, termsDigest(arrangement, rows));
    if (!arrangement.terms || rows.length !== 2 || !approved.has(arrangement.buyer_id) || !approved.has(arrangement.owner_id)) {
      throw new Error("Both of you need to approve these delivery terms first.");
    }
    return { revision: arrangement.revision, terms: arrangement.terms, rows,
      have: new Set((await currentQuotes(tx, arrangement)).map((quote) => quote.courier)) };
  });
  const { terms, rows } = prepared;
  const place = (side: Side): DeliveryPoint => {
    const { area, contact, address, directions } = rows.find((row) => row.side === side)!;
    return { area, contact, address, directions };
  };
  const wanted = pickupClosed(terms) ? []
    : (deps.couriers ?? []).filter((courier) => terms.couriers.includes(courier.id) && !prepared.have.has(courier.id));
  // Couriers are called with no transaction or lock held.
  const answers = await Promise.all(wanted.map(async (courier) => {
    try {
      const answer = await within(courier.quote({ kind: "personal_simulation", reference: `${arrangementId}:${prepared.revision}`,
        quantity: terms.quantity, package: terms.package, collectAfter: terms.collectAfter, collectBefore: terms.collectBefore,
        pickup: place("pickup"), destination: place("destination") }), deps.quoteTimeoutMs ?? QUOTE_TIMEOUT_MS);
      return { courier: courier.id, accepted: acceptQuote(answer, terms) };
    } catch {
      return { courier: courier.id, accepted: undefined };
    }
  }));
  await withArrangement(db, deps, actor, arrangementId, async (tx, { arrangement }) => {
    // Terms or an address changed while the couriers answered: those prices are for something else.
    if (arrangement.revision !== prepared.revision || pickupClosed(terms)) return;
    for (const { courier, accepted } of answers) {
      if (!accepted) continue;
      const { feeKobo, answer, guaranteed } = accepted;
      await tx.execute(`INSERT INTO personal_delivery_quotes
        (id,arrangement_id,revision,pickup_revision,destination_revision,courier,quote_reference,fee_kobo,currency,charges,
         delivery_window,latest_arrival,arrival_proof,valid_until)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'NGN',$9,$10,$11,$12,$13)
        ON CONFLICT (arrangement_id,revision,courier,quote_reference) DO NOTHING`,
      [randomUUID(), arrangementId, prepared.revision, rows.find((row) => row.side === "pickup")!.revision,
        rows.find((row) => row.side === "destination")!.revision, courier, answer.quoteReference, feeKobo,
        JSON.stringify(answer.charges.map(({ label, amountKobo }) => ({ label, amountKobo }))), answer.window,
        guaranteed?.latestAt ?? null, guaranteed?.proof ?? null, answer.validUntil]);
    }
  });
  const view = await viewDelivery(db, deps, actor, arrangementId);
  // With no price the two people still have to arrange delivery themselves. It is never free or booked.
  return { ...view, outcome: view.quotes.length ? "quoted" as const : "manual_handoff" as const };
}

// #976: can this saved request count this delivery? The caller holds the transaction, takes no user
// lock before calling, and acts for the buyer. Returns no address. Fails closed.
export async function checkDeliveryQuote(tx: AppDatabase, deps: DeliveryDeps, input: {
  tenantId: string; buyerUserId: string; exchangeId: string; itemReference: string; listingVersion: number;
  quoteId: string; destinationRevision: number; quantity: number; itemSubtotalKobo: number; payer: "buyer" | "owner";
  arriveBy?: string;
}): Promise<{ eligible: true; buyerTotalKobo: number } | { eligible: false }> {
  const no = { eligible: false as const };
  try {
    const actor = { tenantId: input.tenantId, userId: input.buyerUserId };
    const { exchange } = await eligibility(tx, deps, actor, input.exchangeId);
    const arrangement = await tx.queryOne<Arrangement>(`SELECT * FROM personal_delivery_arrangements
      WHERE tenant_id=$1 AND exchange_id=$2 AND state='open' FOR SHARE`, [input.tenantId, input.exchangeId]);
    const terms = arrangement?.terms;
    if (!arrangement || !terms || exchange.buyerUserId !== input.buyerUserId || arrangement.buyer_id !== input.buyerUserId
      || arrangement.owner_id !== exchange.ownerUserId
      || exchange.itemReference !== input.itemReference || arrangement.item_reference !== input.itemReference
      || exchange.listingVersion !== input.listingVersion || arrangement.listing_version !== input.listingVersion
      || arrangement.conversation_revision !== exchange.conversationRevision || terms.quantity !== input.quantity
      || terms.itemSubtotalKobo !== input.itemSubtotalKobo || terms.payer !== input.payer) return no;
    const approved = await approvals(tx, arrangement, termsDigest(arrangement, await points(tx, arrangement.id)));
    if (!approved.has(arrangement.buyer_id) || !approved.has(arrangement.owner_id)) return no;
    const quote = (await currentQuotes(tx, arrangement)).find((row) => row.id === input.quoteId);
    if (!quote || quote.destination_revision !== input.destinationRevision) return no;
    // A guaranteed time that has passed no longer proves anything.
    const arrival = quote.latest_arrival?.getTime();
    if (input.arriveBy !== undefined && !(arrival && arrival > Date.now() && arrival <= Date.parse(input.arriveBy))) return no;
    return { eligible: true, buyerTotalKobo: totals(terms, Number(quote.fee_kobo)).buyerKobo };
  } catch (error) {
    if (error instanceof DeliveryUnavailableError) return no;
    throw error;
  }
}

// Local pilot retention: addresses and quotes of an arrangement left alone for 24 hours are removed.
// Nothing is booked in Phase A, so there is no booking evidence to keep.
export async function purgeAbandonedDeliveries(db: AppDatabase): Promise<number> {
  return db.transaction(async (tx) => {
    const stale = await tx.query<{ id: string }>(`SELECT id FROM personal_delivery_arrangements
      WHERE state='open' AND updated_at < clock_timestamp() - interval '24 hours' FOR UPDATE SKIP LOCKED LIMIT 100`);
    for (const row of stale) await discard(tx, row.id);
    await tx.execute("DELETE FROM personal_delivery_quotes WHERE valid_until <= clock_timestamp()");
    return stale.length;
  });
}

export async function eraseParticipantDeliveries(tx: AppDatabase, userId: string): Promise<void> {
  // A booking the courier may hold is the only record of it, so it stays (opaque ids and amounts) until resolved.
  await tx.execute(`DELETE FROM personal_delivery_attempts WHERE (buyer_id=$1 OR owner_id=$1)
    AND state NOT IN ('started','unknown','cancel_requested')
    AND NOT (state='booked' AND tracking_status NOT IN ('delivered','failed','returned'))`, [userId]);
  // Cascades to both people's points, decisions and quotes.
  await tx.execute("DELETE FROM personal_delivery_arrangements WHERE buyer_id=$1 OR owner_id=$1", [userId]);
  await tx.execute("DELETE FROM platform_pending_confirmations WHERE domain='personal-delivery' AND actor_id=$1", [userId]);
}
