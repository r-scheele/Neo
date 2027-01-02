import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../shared/db";
import { canonicalParticipantPhoneKeyOf, isCanonicalParticipantTenant, withCanonicalParticipantLock } from "../shared/identity";
import { insertAuditLogAsync } from "../shared/audit";
import { isRetryablePostgresError } from "../shared/durable-queue";
import {
  claimDomainConfirmation,
  completeDomainConfirmation,
  createDomainConfirmation,
  defineDomainConfirmationRegistration,
  DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  PlatformDomainConfirmationError,
  readBoundDomainConfirmation,
} from "../shared/platform/domain-confirmation";
import { eligibleOwner, lockCurrentPersonalItem } from "./personal-items";
import type { OwnerRoute } from "./owner-session";

type Session = { route: OwnerRoute; token: string };
type Exchange = {
  id: string;
  tenant_id: string;
  buyer_id: string;
  owner_id: string;
  reference: string;
  listing_version: number;
  revision: number;
  state: "pending" | "accepted" | "closed";
  live: boolean;
  recipient_id: string;
  amount_kobo: string | null;
};
type Target = { tenantId: string; exchangeId: string; actorUserId: string };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const actions = [
  "create",
  "accept",
  "counter",
  "decline",
  "end",
  "block",
  "unblock",
  "report",
  "outcome",
  "share",
  "revoke",
] as const;
type Action = typeof actions[number];
export type InterestChoice =
  | { action: "create"; reference: string; version: number; amountKobo?: number }
  | { action: Exclude<Action, "create">; exchangeId: string; amountKobo?: number; reason?: string; outcome?: string };
type Binding = { revision: number; version: number; recipient: string; digest: string };
const codec = {
  payloadSchemaVersion: "item-interest-v1" as const,
  validate(p: Binding) {
    if (!Number.isInteger(p.revision) || !Number.isInteger(p.version) || !p.recipient || !/^[a-f0-9]{64}$/.test(p.digest)) deny();
  },
};
const registry = defineDomainConfirmationRegistration<"item-interest", Action, Binding>({
  schemaVersion: DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  domain: "item-interest",
  actionContractVersion: "item-interest-v1",
  codecs: Object.fromEntries(actions.map((a) => [a, codec])) as Record<Action, typeof codec>,
});

class Unavailable extends Error {}
function deny(): never {
  throw new Unavailable("Unavailable");
}
async function privateOperation<T>(
  db: AppDatabase,
  session: Session,
  run: (tx: AppDatabase, actor: string, sessionId: string) => Promise<T>,
): Promise<T | undefined> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const { tenantId, routeId } = session.route;
        if (!session.token || !await isCanonicalParticipantTenant(tx, tenantId)) deny();
        // A shared session lock serializes sign-out. Never lock the owner account ahead of the buyer.
        const row = await tx.queryOne<{ id: string; user_id: string }>(
          `SELECT s.id,s.user_id FROM item_interest_sessions s
          JOIN users u ON u.id=s.user_id WHERE s.tenant_id=$1 AND s.route_id=$2 AND s.token_digest=$3
          AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.phone_number=s.canonical_phone
          AND ${eligibleOwner} FOR SHARE OF s NOWAIT`,
          [tenantId, routeId, hash(session.token)],
        );
        if (!row) deny();
        const result = await run(tx, row.user_id, row.id);
        if (!await tx.queryOne("SELECT 1 FROM item_interest_sessions WHERE id=$1 AND expires_at>clock_timestamp()", [row.id])) {
          deny();
        }
        return result;
      });
    } catch (e) {
      if (e instanceof Unavailable || e instanceof PlatformDomainConfirmationError) return;
      if (!isRetryablePostgresError(e)) throw e;
    }
  }
  throw new Error("Please retry.");
}

async function conversation(tx: AppDatabase, target: Target, lock = false) {
  return tx.queryOne<Exchange>(
    `SELECT i.*, i.expires_at>clock_timestamp() AS live,p.recipient_id,p.amount_kobo
    FROM item_interests i JOIN item_proposals p ON p.exchange_id=i.id AND p.revision=i.revision
    WHERE i.id=$1 AND i.tenant_id=$2 AND $3 IN (i.buyer_id,i.owner_id) ${lock ? "FOR UPDATE OF i,p NOWAIT" : ""}`,
    [target.exchangeId, target.tenantId, target.actorUserId],
  );
}

async function lockBuyer(tx: AppDatabase, buyer: string, historical: boolean) {
  const user = await tx.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE id=$1", [buyer]);
  if (!user) return false;
  const lock = async () =>
    Boolean(
      await tx.queryOne(
        `SELECT id FROM users u WHERE id=$1
    AND ($2 OR (phone_number=$3 AND ${eligibleOwner})) FOR UPDATE NOWAIT`,
        [buyer, historical, user.phone_number],
      ),
    );
  if (!canonicalParticipantPhoneKeyOf(user.phone_number)) return historical && lock();
  return withCanonicalParticipantLock(tx, user.phone_number, lock);
}

/** Buyer-only actions such as starting a fresh search. Never infer a buyer from a shared item URL. */
export async function withInterestBuyer<T>(
  db: AppDatabase,
  session: Session,
  action: (tx: AppDatabase, buyerUserId: string) => Promise<T>,
) {
  return privateOperation(db, session, async (tx, actor) => {
    if (!await lockBuyer(tx, actor, false)) deny();
    return action(tx, actor);
  });
}

async function listing(tx: AppDatabase, tenant: string, buyer: string, reference: string, version: number) {
  const item = await lockCurrentPersonalItem(tx, reference, version, buyer);
  if (!item) return;
  const owner = await tx.queryOne<{ user_id: string }>(
    `SELECT s.user_id FROM personal_web_submissions s
    JOIN neo_personal_items i ON i.reference=s.reference AND i.participant_id=s.user_id
    WHERE s.reference=$1 AND s.tenant_id=$2 AND i.version=$3 AND NOT EXISTS
    (SELECT 1 FROM item_blocks WHERE tenant_id=$2 AND ((blocker_id=$4 AND blocked_id=s.user_id)
      OR (blocker_id=s.user_id AND blocked_id=$4))) FOR SHARE OF s NOWAIT`,
    [reference, tenant, version, buyer],
  );
  return owner && { item, owner: owner.user_id };
}

export type InterestLink = {
  alias: string;
  lookupPublicReference(tx: AppDatabase, tenant: string, alias: string): Promise<string | undefined>;
  resolvePublicItem(tx: AppDatabase, tenant: string, alias: string, version: number): Promise<{ reference: string; version: number } | undefined>;
};

export function readInterestListing(db: AppDatabase, session: Session, link: InterestLink, version: number) {
  return withInterestBuyer(db, session, async (tx, buyer) => {
    const tenant = session.route.tenantId;
    const reference = await link.lookupPublicReference(tx, tenant, link.alias);
    if (!reference) return;
    const active = await listing(tx, tenant, buyer, reference, version);
    if (!active) return;
    const resolved = await link.resolvePublicItem(tx, tenant, link.alias, version);
    if (resolved?.reference === reference && resolved.version === version) return active.item;
  });
}

async function locked(tx: AppDatabase, target: Target, historical = false) {
  const first = await conversation(tx, target);
  if (!first || !await lockBuyer(tx, first.buyer_id, historical)) return;
  if (historical) {
    await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT", [first.owner_id]);
    if (!await tx.queryOne(`SELECT id FROM users u WHERE id=$1 AND ${eligibleOwner}`, [target.actorUserId])) return;
  }
  const live = historical
    ? undefined
    : await listing(tx, target.tenantId, first.buyer_id, first.reference, first.listing_version);
  const row = await conversation(tx, target, true);
  if (!row || (!historical && (!row.live || row.state === "closed" || live?.owner !== row.owner_id))) return;
  return { row, item: live?.item };
}

// Internal only. Delivery authenticates the actor and keeps this same transaction through its decision.
export async function readDeliveryExchange(tx: AppDatabase, target: Target) {
  const current = await locked(tx, target);
  if (!current || current.row.state !== "accepted") return;
  const r = current.row;
  return {
    buyerUserId: r.buyer_id,
    ownerUserId: r.owner_id,
    itemReference: r.reference,
    listingVersion: r.listing_version,
    conversationRevision: r.revision,
  };
}

async function proofs(tx: AppDatabase, r: Exchange, actor: string) {
  const rows = await tx.query<{ id: string; actor_id: string; contact: string; peer_proof_id: string | null }>(
    `
    SELECT p.id,p.actor_id,p.contact,a.peer_proof_id FROM item_contact_proofs p
    LEFT JOIN item_contact_permissions a ON a.proof_id=p.id
    WHERE p.exchange_id=$1 AND p.revision=$2 AND p.expires_at>clock_timestamp() FOR UPDATE OF p NOWAIT`,
    [r.id, r.revision],
  );
  return {
    mine: rows.find((p) => p.actor_id === actor),
    peer: rows.find((p) => p.actor_id === (actor === r.buyer_id ? r.owner_id : r.buyer_id)),
  };
}

export type MockContactVerifier = { verify(contact: string, code: string): Promise<boolean> };

export async function verifyItemContact(
  db: AppDatabase,
  session: Session,
  exchangeId: string,
  contact: string,
  code: string,
  mock: MockContactVerifier | undefined,
) {
  if (!mock || !/^\+[1-9]\d{7,14}$/.test(contact)) return;
  const check = (tx: AppDatabase, actor: string) =>
    locked(tx, { tenantId: session.route.tenantId, exchangeId, actorUserId: actor });
  const before = await privateOperation(db, session, async (tx, actor) => {
    const current = await check(tx, actor);
    if (!current) return;
    return { row: current.row, proof: (await proofs(tx, current.row, actor)).mine?.id };
  });
  if (before?.row.state !== "accepted" || !await mock.verify(contact, code)) return;
  return privateOperation(db, session, async (tx, actor) => {
    const current = await check(tx, actor);
    if (
      current?.row.state !== "accepted" || current.row.revision !== before.row.revision ||
      (await proofs(tx, current.row, actor)).mine?.id !== before.proof
    ) deny();
    await tx.execute("DELETE FROM item_contact_proofs WHERE exchange_id=$1 AND actor_id=$2", [exchangeId, actor]);
    await tx.execute(
      `INSERT INTO item_contact_proofs(id,exchange_id,revision,actor_id,contact,expires_at)
      SELECT $1,id,revision,$3,$4,least(expires_at,clock_timestamp()+interval '15 minutes') FROM item_interests WHERE id=$2`,
      [randomUUID(), exchangeId, actor, contact],
    );
    return true;
  });
}

// Never hold locks for separate buyers at the same time. Recheck each candidate individually.
export async function interestInbox(db: AppDatabase, session: Session, after?: string) {
  const candidates = await privateOperation(db, session, (tx, actor) =>
    tx.query<{ id: string }>(
      `
    SELECT id FROM item_interests WHERE tenant_id=$1 AND $2 IN (buyer_id,owner_id)
      AND state<>'closed' AND expires_at>clock_timestamp()
      AND ($3::text IS NULL OR (created_at,id) < (
        SELECT created_at,id FROM item_interests WHERE id=$3 AND tenant_id=$1 AND $2 IN (buyer_id,owner_id)
      ))
    ORDER BY created_at DESC,id DESC LIMIT 21`,
      [session.route.tenantId, actor, after ?? null],
    ));
  if (!candidates) return;
  const inbox = [];
  for (const { id } of candidates.slice(0, 20)) {
    const entry = await readItemInterest(db, session, id);
    if (entry) inbox.push(entry);
  }
  // Advance by the last candidate even when every entry on this page is unavailable.
  return { entries: inbox, nextCursor: candidates.length > 20 ? candidates[19].id : undefined };
}

// Keep safety controls available without returning the other person, listing or proposal.
export function interestSafety(db: AppDatabase, session: Session, exchangeId: string) {
  return privateOperation(db, session, async (tx, actor) => {
    const tenantId = session.route.tenantId;
    const current = await locked(tx, { tenantId, exchangeId, actorUserId: actor }, true);
    if (!current) return;
    const { row } = current;
    const other = actor === row.owner_id ? row.buyer_id : row.owner_id;
    const blocked = await tx.queryOne("SELECT 1 FROM item_blocks WHERE tenant_id=$1 AND blocker_id=$2 AND blocked_id=$3",
      [tenantId, actor, other]);
    return { canUnblock: Boolean(blocked), canRevoke: Boolean((await proofs(tx, row, actor)).mine) };
  });
}

export async function readItemInterest(db: AppDatabase, session: Session, exchangeId: string, mock?: MockContactVerifier) {
  return privateOperation(db, session, async (tx, actor) => {
    const current = await locked(tx, { tenantId: session.route.tenantId, exchangeId, actorUserId: actor });
    if (!current) return;
    const { row: r, item } = current;
    const { mine, peer } = await proofs(tx, r, actor);
    return {
      exchangeId,
      item,
      revision: r.revision,
      state: r.state,
      recipient: r.recipient_id === actor,
      owner: r.owner_id === actor,
      verified: Boolean(mine),
      readyToShare: Boolean(mine && peer && !mine.peer_proof_id),
      amountKobo: r.amount_kobo === null ? undefined : Number(r.amount_kobo),
      contact: mock && r.state === "accepted" && mine && peer && mine.peer_proof_id === peer.id && peer.peer_proof_id === mine.id
        ? peer.contact
        : undefined,
    };
  });
}

function validChoice(c: InterestChoice) {
  if (!actions.includes(c.action)) return false;
  const fields = c.action === "create" ? ["reference", "version", "amountKobo"] : ["exchangeId"];
  if (c.action === "counter") fields.push("amountKobo");
  if (c.action === "report") fields.push("reason");
  if (c.action === "outcome") fields.push("outcome");
  if (Object.keys(c).some((k) => k !== "action" && !fields.includes(k))) return false;
  if (c.action === "create" && (!c.reference || !Number.isSafeInteger(c.version))) return false;
  if (c.action !== "create" && !c.exchangeId) return false;
  if (c.action === "report") return ["fraud", "abuse", "misleading", "unsafe"].includes(c.reason ?? "");
  if (c.action === "outcome") return ["bought", "sold", "no_deal"].includes(c.outcome ?? "");
  return c.amountKobo === undefined ? c.action !== "counter" : Number.isSafeInteger(c.amountKobo) && c.amountKobo > 0;
}

export async function itemDecision(
  db: AppDatabase,
  session: Session,
  c: InterestChoice,
  token?: string,
  mock?: MockContactVerifier,
  link?: InterestLink,
) {
  if (!validChoice(c) || (token !== undefined && !token)) return;
  return privateOperation(db, session, async (tx, actor, sessionId) => {
    const tenantId = session.route.tenantId;
    const subjectId = c.action === "create" ? c.reference : c.exchangeId;
    const scope = { tenantId, actorId: actor, subjectId, sessionId };
    // Concurrent retries of one confirmation must also see its committed status.
    if (token) await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["interest:" + hash(token)]);
    const receipt = token && await readBoundDomainConfirmation(tx, registry, { ...scope, token });
    if (receipt && receipt.actionType !== c.action) deny();
    if (receipt && receipt.status === "completed") return { status: "recorded" as const };
    let r: Exchange | undefined;
    let itemName: string | undefined;
    let recipient: string;
    let version: number;
    let contact: string | undefined;
    let proofIds: string[] = [];
    let expiresAt: string | undefined;
    let outcomeRevision = 0;
    let blockId: string | undefined;
    if (c.action === "create") {
      if (!await lockBuyer(tx, actor, false)) deny();
      const active = await listing(tx, tenantId, actor, c.reference, c.version);
      if (!active || (c.amountKobo !== undefined && !active.item.acceptsOffers)) deny();
      if (link) {
        const resolved = await link.resolvePublicItem(tx, tenantId, link.alias, c.version);
        if (resolved?.reference !== c.reference || resolved.version !== c.version) deny();
      }
      itemName = active.item.name;
      recipient = active.owner;
      version = c.version;
      expiresAt = active.item.expiresAt;
      const previous = await tx.queryOne<{ id: string; live: boolean }>(
        `SELECT id,state<>'closed' AND expires_at>clock_timestamp() AS live
        FROM item_interests WHERE tenant_id=$1 AND buyer_id=$2 AND reference=$3 AND listing_version=$4`,
        [tenantId, actor, c.reference, version],
      );
      if (previous) {
        if (previous.live && !token) return { status: "existing" as const, exchangeId: previous.id };
        deny();
      }
      if (
        await tx.queryOne(
          `SELECT 1 FROM item_interests WHERE buyer_id=$1 AND created_at>clock_timestamp()-interval '1 day'
        OFFSET 19 LIMIT 1`,
          [actor],
        )
      ) deny();
    } else {
      const historical = ["block", "unblock", "report", "revoke", "end", "outcome"].includes(c.action);
      const current = await locked(tx, { tenantId, exchangeId: c.exchangeId, actorUserId: actor }, historical);
      if (!current) deny();
      itemName = current.item?.name;
      r = current.row;
      version = r.listing_version;
      recipient = actor === r.owner_id ? r.buyer_id : r.owner_id;
      if (["accept", "counter", "decline"].includes(c.action) && (r.state !== "pending" || r.recipient_id !== actor)) deny();
      if (c.action === "counter" && (!current.item?.acceptsOffers || r.revision >= 5)) deny();
      if (c.action === "share") {
        if (!mock || r.state !== "accepted") deny();
        const { mine, peer } = await proofs(tx, r, actor);
        if (!mine || !peer || mine.peer_proof_id) deny();
        proofIds = [mine.id, peer.id];
        contact = mine.contact;
      }
      if (c.action === "unblock" || c.action === "block") {
        const block = await tx.queryOne<{ id: string }>(
          "SELECT id FROM item_blocks WHERE tenant_id=$1 AND blocker_id=$2 AND blocked_id=$3",
          [tenantId, actor, recipient],
        );
        if (Boolean(block) !== (c.action === "unblock")) deny();
        blockId = block?.id;
      }
      if (c.action === "revoke") {
        const { mine } = await proofs(tx, r, actor);
        if (!mine) deny();
        proofIds = [mine.id];
      }
      if (c.action === "outcome") {
        if (c.outcome !== "no_deal" && c.outcome !== (actor === r.owner_id ? "sold" : "bought")) deny();
        outcomeRevision =
          (await tx.queryOne<{ revision: number }>("SELECT revision FROM item_outcomes WHERE exchange_id=$1 AND actor_id=$2", [
            r.id,
            actor,
          ]))?.revision ?? 0;
      }
    }
    const revision = r?.revision ?? 0;
    const digest = hash(
      JSON.stringify([
        tenantId,
        subjectId,
        version,
        revision,
        recipient,
        c.action,
        c.amountKobo,
        c.action === "report" ? c.reason : null,
        c.action === "outcome" ? c.outcome : null,
        outcomeRevision,
        blockId,
        proofIds,
        r?.state,
        r?.amount_kobo,
      ]),
    );
    const now = (await tx.queryOne<{ at: Date }>("SELECT clock_timestamp() AS at"))!.at;
    if (token === undefined) {
      // The shared confirmation table allows one pending review per action and session.
      const review = await createDomainConfirmation(tx, registry, {
        ...scope,
        actionType: c.action,
        subjectType: "item_interest",
        payload: { revision, version, recipient, digest },
        displayedSummary: "Review private item decision",
        idempotencyKey: randomUUID(),
        now: now.toISOString(),
        expiresAt: new Date(now.getTime() + 900000).toISOString(),
      });
      return {
        status: "review" as const,
        token: review.token,
        itemName,
        contact,
        amountKobo: c.amountKobo ?? (c.action === "accept" && r?.amount_kobo ? Number(r.amount_kobo) : undefined),
      };
    }
    if (!receipt || receipt.payload.digest !== digest) deny();
    await claimDomainConfirmation(tx, registry, { ...scope, token, confirmationEventId: randomUUID(), now: now.toISOString() });
    const id = r?.id ?? randomUUID();
    if (c.action === "create") {
      await tx.execute(
        `UPDATE item_interests SET state='closed',closed_at=clock_timestamp()
        WHERE tenant_id=$1 AND buyer_id=$2 AND reference=$3 AND state<>'closed'`,
        [tenantId, actor, c.reference],
      );
      await tx.execute(
        `INSERT INTO item_interests(id,tenant_id,buyer_id,owner_id,reference,listing_version,revision,state,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,1,'pending',least($7::timestamptz,clock_timestamp()+interval '7 days'))`,
        [id, tenantId, actor, recipient, c.reference, version, expiresAt],
      );
    }
    if (c.action === "counter" || c.action === "accept" || c.action === "decline") {
      await tx.execute(
        `UPDATE item_proposals SET decision=$3,decided_at=clock_timestamp() WHERE exchange_id=$1 AND revision=$2`,
        [id, revision, c.action === "counter" ? "superseded" : c.action === "accept" ? "accepted" : "declined"],
      );
      if (c.action === "counter") await tx.execute("UPDATE item_interests SET revision=revision+1 WHERE id=$1", [id]);
      if (c.action === "accept") await tx.execute("UPDATE item_interests SET state='accepted' WHERE id=$1", [id]);
    }
    if (c.action === "create" || c.action === "counter") {
      await tx.execute(
        `INSERT INTO item_proposals(exchange_id,revision,sender_id,recipient_id,amount_kobo) VALUES($1,$2,$3,$4,$5)`,
        [id, revision + 1, actor, recipient, c.amountKobo ?? null],
      );
    }
    if (c.action === "end" || c.action === "decline") {
      await tx.execute("UPDATE item_interests SET state='closed',closed_at=clock_timestamp() WHERE id=$1 AND state<>'closed'", [
        id,
      ]);
    }
    if (c.action === "block") {
      await tx.execute("INSERT INTO item_blocks(tenant_id,blocker_id,blocked_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [
        tenantId,
        actor,
        recipient,
      ]);
      await tx.execute(
        `UPDATE item_interests SET state='closed',closed_at=clock_timestamp() WHERE tenant_id=$1 AND state<>'closed'
        AND ((buyer_id=$2 AND owner_id=$3) OR (owner_id=$2 AND buyer_id=$3))`,
        [tenantId, actor, recipient],
      );
    }
    if (c.action === "unblock") {
      await tx.execute("DELETE FROM item_blocks WHERE tenant_id=$1 AND blocker_id=$2 AND blocked_id=$3", [
        tenantId,
        actor,
        recipient,
      ]);
    }
    if (c.action === "report") {
      await tx.execute(
        `INSERT INTO item_reports(id,tenant_id,reporter_id,subject_id,exchange_id,reason,evidence_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [randomUUID(), tenantId, actor, recipient, id, c.reason, receipt.id],
      );
    }
    if (c.action === "outcome") {
      await tx.execute(
        `INSERT INTO item_outcomes VALUES($1,$2,1,$3)
      ON CONFLICT(exchange_id,actor_id) DO UPDATE SET revision=item_outcomes.revision+1,outcome=excluded.outcome`,
        [id, actor, c.outcome],
      );
    }
    if (c.action === "share") {
      await tx.execute("INSERT INTO item_contact_permissions(proof_id,peer_proof_id) VALUES($1,$2)", proofIds);
    }
    if (c.action === "revoke") {
      await tx.execute("DELETE FROM item_contact_proofs WHERE exchange_id=$1 AND actor_id=$2", [id, actor]);
    }
    await insertAuditLogAsync(tx, {
      actor: { actorType: "user", actorId: actor },
      action: "item_interest." + c.action,
      entityType: "item_interest",
      entityId: id,
      before: null,
      after: { revision: c.action === "counter" ? revision + 1 : revision || 1 },
    });
    await completeDomainConfirmation(tx, registry, { tenantId, id: receipt.id, result: { status: "recorded" } });
    return { status: "recorded" as const };
  });
}

export async function purgeItemInterests(db: AppDatabase) {
  await db.transaction(async (tx) => {
    await tx.execute("DELETE FROM item_contact_proofs WHERE expires_at<=clock_timestamp()");
    await tx.execute(`UPDATE item_interests i SET state='closed',closed_at=clock_timestamp() WHERE state<>'closed'
      AND (expires_at<=clock_timestamp() OR NOT EXISTS (SELECT 1 FROM neo_personal_items p
        WHERE p.reference=i.reference AND p.version=i.listing_version AND p.state='published'))`);
    await tx.execute("DELETE FROM item_interests WHERE least(closed_at,expires_at)<=clock_timestamp()-interval '30 days'");
    await tx.execute("DELETE FROM item_reports WHERE NOT legal_hold AND resolved_at<=clock_timestamp()-interval '30 days'");
    await tx.execute(`UPDATE platform_pending_confirmations SET status='expired' WHERE domain='item-interest'
      AND status='awaiting_confirmation' AND expires_at::timestamptz<=clock_timestamp()`);
    await tx.execute(`DELETE FROM platform_pending_confirmations WHERE domain='item-interest'
      AND expires_at::timestamptz<=clock_timestamp()-interval '30 days'`);
  });
}
