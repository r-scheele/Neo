import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { startWhatsAppLab } from "../src/shared/whatsapp-lab";
import { testPostgresDatabaseUrl } from "../src/shared/db";

test("a signed sale prompt links only to the blank owner sign-in when the mock site is present", async t => {
  const url = new URL(testPostgresDatabaseUrl());
  url.pathname = "/neo_lab_owner_handoff";
  const lab = await startWhatsAppLab({
    databaseUrl: url.href, appPort: 19582, port: 19583,
    ownerSession: { delivery: { async deliver() { assert.fail("no code before the owner asks"); } } },
  });
  t.after(() => lab.close());
  const shops = () => lab.db.query("SELECT id FROM merchants ORDER BY id");
  const before = await shops();
  const send = async (text: string, eventId = randomUUID()) => {
    const response = await fetch(lab.url + "/api/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ phoneNumber: "+2348090000102", text, eventId }),
    });
    assert.equal(response.status, 200);
    const snapshot = await (await fetch(lab.url + "/api/snapshot")).json() as { outbound: { body: string }[] };
    return snapshot.outbound.at(-1)!.body;
  };
  const id = randomUUID();
  const sale = "I want to sell my iPhone 13 for ₦350k.";
  const reply = await send(sale, id);
  assert.deepEqual(reply.match(/https?:\/\/\S+/g), [lab.appUrl + "/sell"]);
  assert.doesNotMatch(reply, /iPhone|350|234809/);
  const page = await fetch(lab.appUrl + "/sell");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Sign in to sell/);
  assert.doesNotMatch(html, /iPhone|₦350k|2348090000102/);
  await send(sale, id);
  assert.match(await send("Publish"), /Nothing was listed/);
  assert.doesNotMatch(await send("Cancel"), /https?:/);
  assert.deepEqual(await shops(), before);
  assert.deepEqual(await lab.db.query("SELECT reference FROM neo_personal_items"), []);
});
