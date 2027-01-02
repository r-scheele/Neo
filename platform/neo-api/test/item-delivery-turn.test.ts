import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { itemDeliveryIntent, itemDeliveryReply, itemDeliveryTurn } from "../../../whatsapp/neo-commerce/src/item-delivery-turn";
import { createUser } from "../src/commerce/commerce";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import type { WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";

const schema = "neo_test_" + randomUUID().replaceAll("-", "");
const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
const phones = { buyer: "+2348095967201", other: "+2348095967202" };
let buyer: string, other: string;
const reference = randomUUID();
const now = new Date().toISOString();

before(async () => {
  await runMigrations(db);
  buyer = (await createUser(db, { phoneNumber: phones.buyer, roles: ["buyer"] })).id;
  other = (await createUser(db, { phoneNumber: phones.other, roles: ["buyer"] })).id;
  await db.execute(`INSERT INTO personal_delivery_attempts(reference,tenant_id,arrangement_id,arrangement_revision,exchange_id,
    buyer_id,owner_id,item_reference,quantity,quote_id,courier,fee_kobo,payer,state,tracking_status,courier_reference)
    VALUES ($1,'neo','a',1,'e',$2,'someone','item',1,'q','sandbox',250000,'buyer','booked','booked','TEST-1')`, [reference, buyer]);
});
after(() => db.close());

const event = (body: string, patch: Partial<WhatsAppInboundWebhookEvent> = {}, from = phones.buyer): WhatsAppInboundWebhookEvent =>
  ({ eventId: randomUUID(), providerMessageId: randomUUID(), fromPhoneNumber: from, messageType: "text", body, rawPayload: {}, ...patch });
const tapped = (body: string, from = phones.buyer) => event(body, { messageType: "interactive" }, from);
const controls = async (input: WhatsAppInboundWebhookEvent, userId: string) =>
  (await itemDeliveryTurn(db, input, userId, now)).controls.map((control) => control.id);
const state = async () => (await db.queryOne<{ state: string }>("SELECT state FROM personal_delivery_attempts WHERE reference=$1", [reference]))!.state;

test("only delivery questions about an item and real taps are claimed", () => {
  for (const body of ["Can you deliver it to me?", "can you deliver it to my hostel", "test delivery status", "Cancel test delivery"]) {
    assert.ok(itemDeliveryIntent(event(body)), body);
  }
  for (const body of ["delivery status", "cancel delivery", "where is my order", `delivery:cancel:${reference}`]) {
    assert.equal(itemDeliveryIntent(event(body)), false, body);
  }
  assert.ok(itemDeliveryIntent(tapped(`delivery:cancel:${reference}`)));
  assert.equal(itemDeliveryIntent(event("Can you deliver it?", { forwarded: true })), false);
});

test("typed words never cancel, and a tap from anyone else changes nothing", async () => {
  assert.match(await itemDeliveryReply(db, event("cancel test delivery"), buyer, now), /Tap Cancel test delivery/);
  assert.match(await itemDeliveryReply(db, event(`delivery:cancel:${reference}`), buyer, now), /not available/);
  assert.match(await itemDeliveryReply(db, tapped(`delivery:cancel:${reference}`, phones.other), other, now), /not available/);
  // A user ID that does not match the sending number is refused.
  assert.match(await itemDeliveryReply(db, tapped(`delivery:cancel:${reference}`, phones.other), buyer, now), /not available/);
  assert.equal(await state(), "booked");
  assert.deepEqual(await controls(event("test delivery status", {}, phones.other), other), []);
  assert.deepEqual(await controls(tapped(`delivery:status:${reference}`, phones.other), other), []);
  assert.deepEqual(await controls(event("Can you deliver it to me?"), buyer), []);
});

test("a party's tap records a cancellation request and says it is not confirmed", async () => {
  // A newer, finished booking must not lend its buttons to the older one, or take the older one's.
  const newer = randomUUID();
  await db.execute(`INSERT INTO personal_delivery_attempts(reference,tenant_id,arrangement_id,arrangement_revision,exchange_id,
    buyer_id,owner_id,item_reference,quantity,quote_id,courier,fee_kobo,payer,state,created_at)
    VALUES ($1,'neo','b',1,'e2',$2,'someone','item2',1,'q2','sandbox',250000,'buyer','cancelled',clock_timestamp()+interval '1 minute')`,
  [newer, buyer]);
  assert.deepEqual(await controls(event("test delivery status"), buyer), [`delivery:status:${newer}`]);
  assert.deepEqual(await controls(tapped(`delivery:status:${reference}`), buyer),
    [`delivery:status:${reference}`, `delivery:cancel:${reference}`]);
  const reply = await db.transaction((tx) => itemDeliveryReply(tx, tapped(`delivery:cancel:${reference}`), buyer, now));
  assert.match(reply, /requested but not yet confirmed/);
  assert.match(reply, /Test only/);
  assert.equal(await state(), "cancel_requested");
});
