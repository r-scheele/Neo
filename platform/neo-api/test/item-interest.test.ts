import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import type { UploadStorage } from "../src/shared/uploads";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import {
  issueInterestChallenge,
  issueOwnerChallenge,
  verifyInterestChallenge,
  verifyOwnerChallenge,
  withCommerceOwner,
} from "../src/commerce/owner-session";
import {
  type InterestChoice,
  interestInbox,
  withInterestBuyer,
  itemDecision,
  purgeItemInterests,
  readDeliveryExchange,
  readItemInterest,
  verifyItemContact,
} from "../src/commerce/item-interest";
import { approvePersonalItem } from "./personal-approval-fixture";
import { insertFixtureUser } from "./canonical-participant-fixture";

const route = { tenantId: "neo", routeId: "shop" };
const mock = { verify: async (_contact: string, code: string) => code === "123456" };
async function setup(t: test.TestContext) {
  const schema = "neo_test_" + randomUUID().replaceAll("-", "");
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let peer: typeof db | undefined;
  t.after(async () => {
    // The owner drops the test database. Even an unused peer may still be connecting.
    try { await peer?.close(); } finally { await db.close(); }
  });
  await runMigrations(db);
  peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  async function login(id: string, phoneNumber: string) {
    await insertFixtureUser(db, id, phoneNumber);
    let code = "";
    const options = {
      route,
      phoneNumber,
      secret: "test-key",
      delivery: {
        deliver: async (m: { code: string }) => {
          code = m.code;
        },
      },
    };
    const { challengeId } = await issueInterestChallenge(db, options);
    await assert.rejects(issueOwnerChallenge(db, options), /challenge_rate_limited/);
    assert.equal(await verifyOwnerChallenge(db, { ...options, challengeId, code }), undefined);
    const auth = await verifyInterestChallenge(db, { ...options, challengeId, code });
    assert.ok(auth);
    const session = { route, token: auth.token };
    assert.equal(await withCommerceOwner(db, session, async () => true), undefined);
    return session;
  }
  const buyer = await login("buyer", "+2348000000301");
  const owner = await login("owner", "+2348000000302");
  const stranger = await login("other", "+2348000000303");
  const facts = {
    name: "iPhone 13",
    priceKobo: 35000000,
    quantity: 1,
    condition: "used",
    area: "Tanke",
    faults: [],
    acceptsOffers: true,
    fulfilment: "pickup",
    durationDays: 7,
  };
  const reference = "listing";
  await db.execute(
    `INSERT INTO neo_personal_items(reference,participant_id,state,facts,web_facts,expires_at)
    VALUES ($1,'owner','published',$2,$2,clock_timestamp()+interval '1 day')`,
    [reference, JSON.stringify(facts)],
  );
  await approvePersonalItem(db, reference, facts, "neo", 1);
  async function decide(session: typeof buyer, choice: InterestChoice) {
    const review = await itemDecision(db, session, choice, undefined, mock);
    assert.equal(review?.status, "review");
    assert.deepEqual(await itemDecision(db, session, choice, review.token, mock), { status: "recorded" });
    return review.token;
  }
  const create = { action: "create", reference, version: 1, amountKobo: 32000000 } as const;
  assert.equal(await itemDecision(db, owner, create), undefined);
  assert.equal(await itemDecision(db, buyer, { ...create, amountKobo: 0 }), undefined);
  assert.equal(await itemDecision(db, buyer, { ...create, recipient: "other" } as InterestChoice), undefined);
  const token = await decide(buyer, create);
  assert.deepEqual(await itemDecision(db, buyer, create, token), { status: "recorded" });
  const duplicate = await itemDecision(db, buyer, create);
  assert.equal(duplicate?.status, "existing");
  const exchangeId = duplicate.exchangeId;
  return { db, peer, buyer, owner, stranger, exchangeId, decide };
}

test("only the current recipient can respond and blocks end access even after unblock", async (t) => {
  const { db, buyer, owner, stranger, exchangeId, decide } = await setup(t);
  const accept = { action: "accept", exchangeId } as const;
  assert.equal((await interestInbox(db, owner))?.entries.length, 1);
  assert.deepEqual((await interestInbox(db, stranger))?.entries, []);
  assert.equal(await withInterestBuyer(db, buyer, async (_, id) => id), "buyer");
  assert.equal(await withInterestBuyer(db, { ...buyer, token: "invalid" }, async () => assert.fail()), undefined);
  assert.equal(await itemDecision(db, buyer, accept), undefined);
  assert.equal(await readItemInterest(db, stranger, exchangeId), undefined);
  assert.equal(await readItemInterest(db, { ...buyer, route: { ...route, tenantId: "other" } }, exchangeId), undefined);
  const old = await itemDecision(db, owner, accept);
  assert.equal(old?.status, "review");
  await decide(owner, { action: "counter", exchangeId, amountKobo: 34000000 });
  assert.equal(await itemDecision(db, owner, accept, old.token), undefined);
  assert.equal((await readItemInterest(db, buyer, exchangeId))?.amountKobo, 34000000);
  await decide(buyer, accept);
  const delivery = () => db.transaction((tx) => readDeliveryExchange(tx, { tenantId: "neo", exchangeId, actorUserId: "buyer" }));
  assert.equal((await delivery())?.conversationRevision, 2);
  await decide(buyer, { action: "outcome", exchangeId, outcome: "bought" });
  await decide(owner, { action: "outcome", exchangeId, outcome: "no_deal" });
  assert.equal((await db.query("SELECT * FROM item_outcomes")).length, 2);
  await decide(owner, { action: "block", exchangeId });
  assert.equal(await delivery(), undefined);
  assert.equal(await readItemInterest(db, buyer, exchangeId), undefined);
  await decide(owner, { action: "unblock", exchangeId });
  assert.equal(await delivery(), undefined);
  await decide(buyer, { action: "report", exchangeId, reason: "fraud" });
  assert.equal((await db.query("SELECT * FROM item_reports")).length, 1);
});

test("mutual approvals bind both verified contacts and never disclose through a receipt", async (t) => {
  const { db, buyer, owner, stranger, exchangeId, decide } = await setup(t);
  const share = { action: "share", exchangeId } as const;
  const read = () => readItemInterest(db, buyer, exchangeId, mock);
  await decide(owner, { action: "accept", exchangeId });
  const verify = (session: typeof buyer, phone: string) => verifyItemContact(db, session, exchangeId, phone, "123456", mock);
  assert.equal(await verify(stranger, "+2348090000000"), undefined);
  assert.ok(await verify(buyer, "+2348090000001"));
  assert.ok(await verify(owner, "+2348090000002"));
  const receipt = await decide(buyer, share);
  assert.equal((await read())?.contact, undefined);
  const stale = await itemDecision(db, owner, share, undefined, mock);
  assert.equal(stale?.status, "review");
  assert.ok(await verify(buyer, "+2348090000001"));
  assert.equal(await itemDecision(db, owner, share, stale.token, mock), undefined);
  await decide(buyer, share);
  await decide(owner, share);
  assert.equal((await read())?.contact, "+2348090000002");
  assert.equal((await readItemInterest(db, owner, exchangeId, mock))?.contact, "+2348090000001");
  assert.equal((await readItemInterest(db, buyer, exchangeId))?.contact, undefined);
  assert.deepEqual(await itemDecision(db, buyer, share, receipt, mock), { status: "recorded" });
  assert.doesNotMatch(JSON.stringify(await db.query("SELECT * FROM platform_pending_confirmations")), /2348090000|32000000/);
  assert.ok(await verify(owner, "+2348090000003"));
  assert.equal((await read())?.contact, undefined);
  await decide(owner, share);
  await decide(buyer, share);
  await decide(buyer, { action: "revoke", exchangeId });
  assert.equal((await read())?.contact, undefined);
  await db.execute("UPDATE neo_personal_items SET state='sold', version=version+1");
  assert.equal(await read(), undefined);
  await decide(buyer, { action: "block", exchangeId });
  await purgeItemInterests(db);
  assert.equal((await db.query("SELECT * FROM item_contact_proofs")).length, 0);
});

test("sale between review and acceptance stops the reply and pending deletion denies both sides", async (t) => {
  const { db, peer, buyer, owner, exchangeId, decide } = await setup(t);
  const choice = { action: "accept", exchangeId } as const;
  const review = await itemDecision(db, owner, choice);
  assert.equal(review?.status, "review");
  await peer.execute("UPDATE neo_personal_items SET state='sold', version=version+1");
  assert.equal(await itemDecision(db, owner, choice, review.token), undefined);
  await decide(buyer, { action: "report", exchangeId, reason: "unsafe" });
  const opened = await createPrivacyDeletionRequest(db, { userId: "buyer", phoneNumber: "+2348000000301" });
  assert.equal(await itemDecision(db, buyer, { action: "block", exchangeId }), undefined);
  const result = await reviewPrivacyRequest(db, {
    actor: { actorType: "admin", actorId: "other" },
    requestId: opened.request.id,
    status: "completed",
    notes: "Synthetic erasure.",
    executionEnabled: true,
    uploadStorage: {
      put: async () => undefined,
      get: async () => Buffer.alloc(0),
      delete: async () => undefined,
    } as unknown as UploadStorage,
  });
  assert.equal(result.status, "completed");
  for (const table of ["item_interests", "item_proposals", "item_reports", "item_contact_proofs", "item_contact_permissions"]) {
    assert.deepEqual(await db.query("SELECT * FROM " + table), []);
  }
  assert.deepEqual(await db.query("SELECT * FROM platform_pending_confirmations WHERE domain='item-interest'"), []);
  assert.deepEqual((await interestInbox(db, owner))?.entries, []);
});

test("a second connection cannot accept an outdated counter or reuse another session's proof", async (t) => {
  const { db, peer, owner, buyer, exchangeId } = await setup(t);
  const counter = { action: "counter", exchangeId, amountKobo: 33500000 } as const;
  const review = await itemDecision(db, owner, counter);
  assert.equal(review?.status, "review");
  assert.equal(await itemDecision(peer, buyer, counter, review.token), undefined);
  assert.equal(await itemDecision(peer, owner, { ...counter, amountKobo: 34000000 }, review.token), undefined);
  const replies = await Promise.all([db, peer].map((connection) => itemDecision(connection, owner, counter, review.token)));
  assert.deepEqual(replies, [{ status: "recorded" }, { status: "recorded" }]);
  assert.equal((await readItemInterest(peer, buyer, exchangeId))?.revision, 2);
  assert.equal((await db.query("SELECT * FROM item_proposals")).length, 2);
  assert.deepEqual(await db.query("SELECT * FROM outbox_commands"), []);
  assert.deepEqual(await db.query("SELECT * FROM orders"), []);
});

test("revocation and sale defeat an earlier contact review even across connections", async (t) => {
  const { db, peer, buyer, owner, exchangeId, decide } = await setup(t);
  await decide(owner, { action: "accept", exchangeId });
  const share = { action: "share", exchangeId } as const;
  const prepare = async () => {
    assert.ok(await verifyItemContact(db, buyer, exchangeId, "+2348090000001", "123456", mock));
    assert.ok(await verifyItemContact(db, owner, exchangeId, "+2348090000002", "123456", mock));
    await decide(owner, share);
    const pending = await itemDecision(db, buyer, share, undefined, mock);
    assert.equal(pending?.status, "review");
    return pending.token;
  };
  const first = await prepare();
  const revoke = { action: "revoke", exchangeId } as const;
  const review = await itemDecision(peer, owner, revoke);
  assert.equal(review?.status, "review");
  assert.equal((await itemDecision(peer, owner, revoke, review.token))?.status, "recorded");
  assert.equal(await itemDecision(db, buyer, share, first, mock), undefined);
  const second = await prepare();
  await peer.execute("UPDATE neo_personal_items SET state='sold',version=version+1");
  assert.equal(await itemDecision(db, buyer, share, second, mock), undefined);
  for (const session of [owner, buyer]) assert.equal(await readItemInterest(db, session, exchangeId, mock), undefined);
  assert.deepEqual(await db.query("SELECT * FROM item_contact_proofs"), []);
});

test("an owner can reach the 21st conversation even after an entirely unavailable page", async (t) => {
  const { db, owner, buyer, stranger, exchangeId } = await setup(t);
  for (let i = 0; i < 20; i++) {
    const id = randomUUID();
    const actor = "visitor-" + i;
    await insertFixtureUser(db, actor, "+23480000004" + String(i).padStart(2, "0"));
    await db.execute(
      `INSERT INTO item_interests(id,tenant_id,buyer_id,owner_id,reference,listing_version,revision,state,created_at,expires_at)
       SELECT $1,tenant_id,$2,owner_id,reference,1,1,'pending',created_at+interval '1 microsecond',expires_at
       FROM item_interests WHERE id=$3`,
      [id, actor, exchangeId],
    );
    await db.execute("INSERT INTO item_proposals(exchange_id,revision,sender_id,recipient_id) VALUES ($1,1,$2,'owner')", [id, actor]);
  }
  const first = await interestInbox(db, owner);
  assert.equal(first?.entries.length, 20);
  assert.ok(first.nextCursor);
  const last = await interestInbox(db, owner, first.nextCursor);
  assert.deepEqual(last?.entries.map((e) => e.exchangeId), [exchangeId]);
  assert.equal(last?.nextCursor, undefined);
  for (const other of [buyer, stranger]) {
    assert.deepEqual(await interestInbox(db, other, first.nextCursor), { entries: [], nextCursor: undefined });
  }
  assert.equal(await interestInbox(db, { ...owner, route: { ...route, tenantId: "other" } }, first.nextCursor), undefined);
  await db.execute("UPDATE item_interests SET listing_version=2 WHERE id<>$1", [exchangeId]);
  const filtered = await interestInbox(db, owner);
  assert.deepEqual(filtered, { entries: [], nextCursor: first.nextCursor });
  assert.deepEqual(await interestInbox(db, owner, filtered.nextCursor), last);
});

test("empty, malformed and missing receipts cannot replace an open review", async (t) => {
  const { db, owner, exchangeId } = await setup(t);
  const choice = { action: "accept", exchangeId } as const;
  const review = await itemDecision(db, owner, choice);
  assert.equal(review?.status, "review");
  const missing = review.token.split(":");
  missing[3] = randomUUID();
  for (const token of ["", "invalid", missing.join(":")]) {
    assert.equal(await itemDecision(db, owner, choice, token), undefined);
  }
  assert.deepEqual(await itemDecision(db, owner, choice, review.token), { status: "recorded" });
});
