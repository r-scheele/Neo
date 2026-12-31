import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { declineMatch, itemMatchingQueue, readCurrentMatch } from "../src/commerce/item-matching";
import { isApprovedPublication, PUBLICATION_POLICY, publicationDigest } from "../src/commerce/publication-approval";
import { listItemCandidates, confirmPersonalItem, personalItemSubmissionDigest, reviewPersonalItem, savePersonalItemDraft,
  type PersonalItemFacts } from "../src/commerce/personal-items";
import { listDemandCandidates, changeDemandRequest, createDemandRequest, editDemandRequest, type DemandRequirements } from "../src/neo-core/demand-requests";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, enqueueOutboxCommand, replayOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import { confirmationWebHandoffStore } from "../src/shared/platform/web-handoff-store";
import { issueScopedWebHandoff } from "../src/shared/presentation/web-handoff";
import { approvePersonalItem } from "./personal-approval-fixture";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";

const schema = "neo_test_" + randomUUID().replaceAll("-", "");
const connect = (dropSchemaOnClose = false) => openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose });
const db = connect(true);
let peer: AppDatabase;
const seller = canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "shop" }, "+2348095900001")!;
const want: DemandRequirements = { product: "iPhone 13", storageGb: 128, condition: "used",
  location: { area: "Tanke", flexibility: "this_area" }, priceCeiling: { boundary: "below", currency: "NGN", amountMinor: 37000000 } };
const facts: PersonalItemFacts = { name: "iPhone 13", storageGB: 128, condition: "used", area: "Tanke",
  priceKobo: 35000000, acceptsOffers: true, quantity: 1, fulfilment: "pickup", durationDays: 7, faults: [] };
let buyer: string, owner: string;
const approve = async () => true;
before(async () => {
  await runMigrations(db);
  peer = connect();
  owner = (await resolveCanonicalParticipant(db, seller))!.userId;
  buyer = (await createUser(db, { phoneNumber: "+2348095900002", roles: ["buyer"] })).id;
});
after(async () => { await peer?.close(); await db.close(); });
async function clear() {
  await db.execute("DELETE FROM outbox_commands");
  await db.execute("DELETE FROM neo_demand_requests");
  await db.execute("DELETE FROM neo_personal_items");
}
beforeEach(clear);

async function request(requirements = want, user = buyer) {
  const { request } = await createDemandRequest(db, user, { requirements, sourceKey: randomUUID() });
  return changeDemandRequest(db, user, request.id, "confirm", request.version);
}

async function publish(fields = facts, draft?: { reference: string; version: number }, action: "publish" | "price" = "publish",
  publisher = { seller, owner }) {
  const item = draft ?? await savePersonalItemDraft(peer, publisher.seller, { name: "Private chat" });
  await approvePersonalItem(peer, item.reference, fields);
  const receipt = await issueScopedWebHandoff({
    store: confirmationWebHandoffStore(peer, publisher.seller.tenantId),
    claims: { route: "web.personal_item", purpose: "commerce.personal_item." + action, actorId: publisher.owner,
      subjectId: item.reference, subjectVersion: String(item.version), goalId: personalItemSubmissionDigest(fields),
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString() },
  });
  const { review } = await reviewPersonalItem(peer, publisher.seller, item.reference, action, { receipt, facts: fields });
  return confirmPersonalItem(peer, publisher.seller, item.reference, review.token);
}

async function tick(connection = db, queue = itemMatchingQueue(approve), now = new Date().toISOString()) {
  const directory = createDomainQueueDirectory(queue);
  const result = await runDurableWorkerOnce(connection, {
    inbox: () => assert.fail("unexpected inbox"),
    outbox: async command => { await dispatchDomainOutbox(connection, directory, command); },
  }, { workerId: randomUUID(), now });
  return result.outbox;
}
async function run(count: number, queue = itemMatchingQueue(approve)) {
  for (let i = 0; i < count; i++) {
    const job = await tick(db, queue);
    assert.equal(job?.status, "completed", job?.errorMessage ?? "unexpected job status");
  }
}
const matches = () => db.query<{ id: string; reasons: string[]; request_version: number; item_version: number }>("SELECT * FROM neo_item_matches");

test("both arrival orders, duplicate jobs and simultaneous workers store one pair", async () => {
  for (const first of [request, publish]) {
    await clear();
    await first();
    await run(1);
    assert.equal((await matches()).length, 0);
    if (first === request) await publish();
    else await request();
    await run(1);
    const [pair] = await matches();
    assert.ok(pair.reasons.includes("area_same") && pair.reasons.includes("price_within_ceiling"));
    assert.equal((await matches()).length, 1);
  }
  for (let i = 0; i < 10; i++) {
    await clear();
    await Promise.all([request(), publish()]);
    const jobs = await Promise.all([tick(), tick(peer)]);
    assert.deepEqual(jobs.map(j => j?.status), ["completed", "completed"]);
    const original = await matches();
    assert.equal(original.length, 1);
    await db.execute("UPDATE outbox_commands SET status='pending'");
    await run(2);
    assert.deepEqual(await matches(), original);
  }
});

test("missing, refused and revoked approvals fail closed, even with a link", async () => {
  const item = await publish();
  const link = new URL(item.reference, "https://example.test/");
  await request();
  await run(1, itemMatchingQueue());
  await run(1, itemMatchingQueue(async () => false));
  assert.equal((await matches()).length, 0);
  await db.execute("UPDATE outbox_commands SET status='pending'");
  await run(2, itemMatchingQueue(async (_tx, ref, version) => link.pathname === "/" + ref && version === item.version));
  const [pair] = await matches();
  assert.ok(await readCurrentMatch(db, buyer, pair.id, approve));
  assert.equal(await readCurrentMatch(db, buyer, pair.id), undefined);
  assert.equal(await readCurrentMatch(db, buyer, pair.id, async () => false), undefined);
  assert.equal(await readCurrentMatch(db, owner, pair.id, approve), undefined);
});

test("the live staff approval gates matching and reads; withdrawn, expired and held approvals do not pass", async () => {
  const live = itemMatchingQueue(isApprovedPublication);
  await request();
  await publish();
  await peer.transaction(async tx => {
    await tx.queryOne("SELECT id FROM personal_web_reviews FOR UPDATE");
    const job = await tick(db, live);
    assert.equal(job?.status, "retry", job?.errorMessage ?? "unexpected job status");
  });
  await db.execute("UPDATE outbox_commands SET status='pending', next_attempt_at='1970-01-01T00:00:00.000Z'");
  await run(2, live);
  const [pair] = await matches();
  assert.ok(await readCurrentMatch(db, buyer, pair.id, isApprovedPublication));
  for (const change of ["approved_until=now()-interval '1 second'", "decision='revoked', approved_until=now()+interval '1 day'"]) {
    await db.execute(`UPDATE personal_web_reviews SET ${change}`);
    assert.equal(await readCurrentMatch(db, buyer, pair.id, isApprovedPublication), undefined);
  }
  await db.execute("DELETE FROM neo_item_matches");
  await db.execute("UPDATE outbox_commands SET status='pending', next_attempt_at='1970-01-01T00:00:00.000Z'");
  await run(2, live);
  assert.equal((await matches()).length, 0);
});

test("a held seller retries, succeeds after release, or dead-letters at six and replays", async t => {
  for (const scenario of ["release", "replay", "edit"]) {
    const attempts = scenario === "release" ? 1 : 6;
    await clear();
    await publish();
    await run(1);
    const original = await request();
    let id = "";
    let now = Date.now();
    await peer.transaction(async tx => {
      await tx.queryOne("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
      for (let i = 1; i <= attempts; i++) {
        const start = performance.now();
        const job = await tick(db, itemMatchingQueue(approve), new Date(now).toISOString());
        t.diagnostic(`Locked seller, worker attempt ${i}: ${Math.round(performance.now() - start)}ms`);
        assert.ok(job);
        id = job.id;
        assert.equal(job.status, i === 6 ? "dead_letter" : "retry", job.errorMessage ?? "unexpected job status");
        assert.equal(job.attempts, i);
        assert.equal((await matches()).length, 0);
        now += 3600000;
      }
    });
    if (scenario === "edit") {
      const edited = await editDemandRequest(db, buyer, original.id, {
        expectedVersion: original.version, requirements: { ...want, priceCeiling: null },
      });
      await run(1);
      const current = await matches();
      assert.equal(current.length, 1);
      assert.equal(current[0].request_version, edited.version);
      await replayOutboxCommand(db, id, { actorType: "admin", actorId: "ops" });
      await run(1);
      assert.deepEqual(await matches(), current);
      continue;
    }
    if (attempts === 6) await replayOutboxCommand(db, id, { actorType: "admin", actorId: "ops" });
    assert.equal((await tick(db, itemMatchingQueue(approve), new Date(now).toISOString()))?.status, "completed");
    assert.equal((await matches()).length, 1);
  }
});

test("a newer customer reply is claimed before background matching", async () => {
  await request();
  const reply = await enqueueOutboxCommand(db, { commandType: "whatsapp_send", aggregateType: "conversation",
    aggregateId: buyer, payload: {}, idempotencyKey: randomUUID(), orderingSequence: 1, provider: "mock" });
  assert.equal((await claimNextOutboxCommand(db, "priority-test"))?.id, reply.command.id);
});

test("plus distinguishes models and sizes after Unicode normalization", async () => {
  await request({ ...want, product: "Galaxy S23+" });
  await publish({ ...facts, name: "Galaxy S23" });
  await run(2);
  assert.equal((await matches()).length, 0);
  await request({ ...want, product: "Galaxy-S23" });
  await run(1);
  assert.equal((await matches()).length, 1);
  await clear();
  await request({ ...want, size: "M＋" });
  await publish({ ...facts, size: "M" });
  await run(2);
  assert.equal((await matches()).length, 0);
  // Seller validation currently excludes '+'. Check the positive equivalence at the SQL boundary.
  assert.deepEqual(await db.queryOne(`SELECT neo_match_key('Galaxy-S23 ＋') AS model,
    neo_match_key('M+') AS size, neo_match_key('M＋') AS wide`), { model: "galaxy s23 +", size: "m +", wide: "m +" });
});

test("a suspended buyer and an outdated publication complete without pairs", async () => {
  await request();
  const item = await publish();
  await db.execute("UPDATE users SET identity_state='suspended' WHERE id=$1", [buyer]);
  try {
    await run(2);
    assert.equal((await matches()).length, 0);
  } finally {
    await db.execute("UPDATE users SET identity_state='active' WHERE id=$1", [buyer]);
  }
  await publish({ ...facts, priceKobo: 34000000 }, item, "price");
  const { review } = await reviewPersonalItem(db, seller, item.reference, "sold");
  await confirmPersonalItem(db, seller, item.reference, review.token);
  await run(1);
  assert.equal((await matches()).length, 0);
  assert.equal(await tick(), undefined);
});

test("exact criteria, missing facts, owner exclusion and no inferred distance", async () => {
  const cases: [Partial<DemandRequirements>, Partial<PersonalItemFacts>, boolean?][] = [
    [{}, { storageGB: 64 }], [{}, { storageGB: undefined }], [{ size: "L" }, {}],
    [{ size: "L" }, { size: "M" }], [{ variant: "Blue" }, {}], [{}, { condition: "new" }],
    [{}, { area: "Fate" }], [{}, { name: "iPhone 13 Pro" }], [{}, { name: "iPhone13" }],
    [{}, { priceKobo: 37000000 }], [{ priceCeiling: null }, { priceKobo: 50000000 }, true],
    [{ location: { area: "Tanke", flexibility: "within_radius", radiusKm: 2 } }, {}],
    [{ location: { area: "Fate", flexibility: "within_radius", radiusKm: 2 } }, {}],
    [{ location: { area: "Fate", flexibility: "anywhere" }, condition: "any", size: "L", variant: "Blue" },
      { name: "Phone", model: "ＩPHONE-13", variant: "blue", size: "l", condition: "new" }, true],
  ];
  for (const [requirements, fields, pass = false] of cases) {
    await clear();
    await request({ ...want, ...requirements });
    await publish({ ...facts, ...fields });
    await run(2);
    assert.equal((await matches()).length, Number(pass), JSON.stringify([requirements, fields]));
  }
  await clear();
  await request(want, owner);
  await publish();
  await run(2);
  assert.equal((await matches()).length, 0);
});

test("draft media and chat facts never drive a candidate or escape into a job or match", async () => {
  const image = randomUUID();
  await db.execute(`INSERT INTO private_uploads(id,owner_user_id,purpose,original_name,content_type,byte_size,storage_key,created_at)
    VALUES($1,$2,'seller_product_image','private.png','image/png',100,'secret-key',$3)`, [image, owner, new Date().toISOString()]);
  const draft = await savePersonalItemDraft(db, seller, { name: "Private chat", imageIds: [image] });
  assert.equal(await db.queryOne("SELECT 1 FROM outbox_commands"), undefined);
  await request({ ...want, product: "Private chat" });
  await run(1);
  await publish(facts, draft);
  await run(1);
  assert.equal((await matches()).length, 0);
  await request();
  await run(1);
  const rows = await matches();
  assert.equal(rows.length, 1);
  const jobs = await db.query<{ canonical_payload_json: string }>("SELECT canonical_payload_json FROM outbox_commands");
  for (const job of jobs) {
    const payload = JSON.parse(job.canonical_payload_json);
    assert.deepEqual(Object.keys(payload).sort(), ["after", payload.reference ? "reference" : "requestId", "version"]);
  }
  assert.doesNotMatch(JSON.stringify([rows, jobs]), new RegExp(image + "|Private chat|secret-key|37000000|Tanke"));
});

test("stale jobs and reads, price edits, resume and a buyer-wide decline", async () => {
  const original = await request();
  const item = await publish();
  const edited = await editDemandRequest(db, buyer, original.id, { expectedVersion: original.version, requirements: { ...want, priceCeiling: null } });
  await run(3);
  const [pair] = await matches();
  assert.equal(pair.request_version, edited.version);
  await declineMatch(db, owner, pair.id);
  assert.ok(await readCurrentMatch(db, buyer, pair.id, approve));
  await declineMatch(db, buyer, pair.id);
  const repriced = await publish({ ...facts, priceKobo: 34000000 }, item, "price");
  await request({ ...want, condition: "any" });
  await run(2);
  const paused = await changeDemandRequest(db, buyer, original.id, "pause", edited.version);
  const resumed = await changeDemandRequest(db, buyer, original.id, "resume", paused.version);
  for (const action of ["pause", "resume"] as const) {
    const { review } = await reviewPersonalItem(db, seller, item.reference, action);
    await confirmPersonalItem(db, seller, item.reference, review.token);
  }
  await run(2);
  const rows = await matches();
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.id === pair.id)?.request_version, resumed.version);
  for (const row of rows) {
    assert.equal(row.item_version, repriced.version + 2);
    assert.equal(await readCurrentMatch(db, buyer, row.id, approve), undefined);
  }
  assert.equal(await tick(), undefined);
});

// One statement per table: the same rows approvePersonalItem writes, for the seeded listings.
async function approveSeeded() {
  await db.execute(`INSERT INTO personal_web_submissions(id,tenant_id,user_id,creation_key,input_digest,reference,draft_until)
    SELECT 's-'||reference,'neo',participant_id,reference,'fixture',reference,now()+interval '1 day' FROM neo_personal_items`);
  await db.execute(`INSERT INTO personal_web_reviews(id,submission_id,revision,digest,media_ids,policy_version,decision,
      publication_version,decided_at,approved_until)
    SELECT 'v-'||reference,'s-'||reference,1,$1,'[]'::jsonb,$2,'approved',version,now(),now()+interval '1 day'
    FROM neo_personal_items`, [publicationDigest(facts), PUBLICATION_POLICY]);
}

// Seed directly to exercise the real pages without creating 900 unrelated outbox jobs.
test("450 candidates in either direction survive worker restarts in pages of 200, 200, 50", async () => {
  for (const byItem of [true, false]) {
    await clear();
    if (byItem) {
      await db.execute(`INSERT INTO neo_demand_requests
        SELECT 'r-'||n,$1,lpad(n::text,64,'0'),'active',$2::jsonb,1,now()+interval '1 day',now(),now(),now()
        FROM generate_series(1,450) n`, [buyer, JSON.stringify(want)]);
      await publish({ ...facts, model: facts.name });
    } else {
      await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,expires_at,web_facts)
        SELECT 'i-'||n,$1,'published','{}',now()+interval '1 day',$2::jsonb FROM generate_series(1,450) n`,
      [owner, JSON.stringify(facts)]);
      await approveSeeded();
      await request();
    }
    for (const total of [200, 400, 450]) {
      const worker = connect();
      try {
        const result = await tick(worker);
        assert.equal(result?.status, "completed", result?.errorMessage ?? "unexpected job status");
        assert.equal((await matches()).length, total);
      } finally { await worker.close(); }
    }
    assert.equal(await tick(), undefined);
  }
});

test("product-key indexes serve selective candidate lookups among unrelated records", async t => {
  await db.execute(`INSERT INTO neo_demand_requests
    SELECT 'r-'||n,$1,lpad(n::text,64,'0'),'active',jsonb_build_object('product','phone '||n),1,
      now()+interval '1 day',now(),now(),now() FROM generate_series(1,5000) n`, [buyer]);
  await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,expires_at,web_facts)
    SELECT 'i-'||n,$1,'published','{}',now()+interval '1 day',jsonb_build_object('name','phone '||n,'model','model '||n)
    FROM generate_series(1,5000) n`, [owner]);
  await db.execute("ANALYZE neo_personal_items");
  await db.execute("ANALYZE neo_demand_requests");
  // Explain the exact production statements and bound parameters, including both owner checks.
  const query = db.query.bind(db);
  t.mock.method(db, "query", (sql: string, params: unknown[]) => query("EXPLAIN " + sql, params));
  const requests = await listDemandCandidates(db, ["phone 1", "model 1"], "", 200);
  const items = await listItemCandidates(db, "phone 1", "", 200);
  assert.match(JSON.stringify(requests), /neo_demand_product_key/);
  assert.match(JSON.stringify(items), /neo_item_name_key/);
  assert.match(JSON.stringify(items), /neo_item_model_key/);
});

test("erasing either side cascades without deleting the other side", async () => {
  const admin = await createUser(db, { phoneNumber: "+2348095900003", roles: ["ops_admin"] });
  const erasureSeller = canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "shop" }, "+2348095900005")!;
  const erasureOwner = (await resolveCanonicalParticipant(db, erasureSeller))!.userId;
  for (const eraseBuyer of [true, false]) {
    await clear();
    const buyerPhone = eraseBuyer ? "+2348095900004" : "+2348095900006";
    const erasureBuyer = (await createUser(db, { phoneNumber: buyerPhone, roles: ["buyer"] })).id;
    await request(want, erasureBuyer);
    await publish(facts, undefined, "publish", { seller: erasureSeller, owner: erasureOwner });
    await run(2);
    assert.equal((await matches()).length, 1);
    const userId = eraseBuyer ? erasureBuyer : erasureOwner;
    const phoneNumber = eraseBuyer ? buyerPhone : erasureSeller.phoneNumber;
    const opened = await createPrivacyDeletionRequest(db, { userId, phoneNumber });
    const result = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id, status: "completed", notes: "Match erasure test", executionEnabled: true,
      uploadStorage: { async remove() {}, async put() {}, async get() { return Buffer.alloc(0); } } });
    assert.equal(result.status, "completed");
    assert.equal((await matches()).length, 0);
    assert.ok(await db.queryOne(eraseBuyer ? "SELECT 1 FROM neo_personal_items" : "SELECT 1 FROM neo_demand_requests"));
  }
});

test("an interest block suppresses only the blocked pair in both directions", async () => {
  const other = (await createUser(db, { phoneNumber: "+2348095900098", roles: ["buyer"] })).id;
  await request();
  await request(want, other);
  await publish();
  await run(3);
  const pairs = await db.query<{ id: string; participant_id: string }>("SELECT id, participant_id FROM neo_item_matches");
  assert.equal(pairs.length, 2);
  for (const [from, to] of [[buyer, owner], [owner, buyer]]) {
    await db.execute("INSERT INTO item_blocks(tenant_id,blocker_id,blocked_id) VALUES ('neo',$1,$2)", [from, to]);
    for (const pair of pairs) {
      assert.equal(Boolean(await readCurrentMatch(db, pair.participant_id, pair.id, isApprovedPublication)), pair.participant_id === other);
    }
    await db.execute("DELETE FROM item_blocks WHERE blocker_id=$1 AND blocked_id=$2", [from, to]);
  }
});
