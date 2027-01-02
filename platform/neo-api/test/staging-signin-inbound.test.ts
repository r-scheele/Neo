import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { isWhatsAppSignInText } from "../src/commerce/whatsapp-sign-in";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

const secret = "signed-staging-test";
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-primary", channel: "whatsapp", provider: "meta",
  accountId: "10001", addressId: "20001", tenantId: "neo", domain: "commerce", environment: "staging",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const provider = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "fake", phoneNumberId: route.addressId });
const phone = "2348019000012";
const text = (body: string) => ({ type: "text", from: phone, id: "wamid." + randomUUID(), text: { body } });

function signed(messages: unknown[], addressId = route.addressId) {
  const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: route.accountId,
    changes: [{ field: "messages", value: { metadata: { phone_number_id: addressId }, messages } }] }] });
  return { rawBody, signature: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex") };
}

test("signed sign-in attempts bypass chat storage and only direct commerce text reaches the service", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const homes = defineChannelRoute({ ...route, domain: "homes", addressId: "20002", routeId: "homes-primary",
      eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1",
      operationalProfile: { ...route.operationalProfile, displayAddress: "+2348019000013" } });
    const calls: string[] = [];
    const proof = "Sign in to Neo: " + randomUUID();
    const input = {
      provider, environment: "staging" as const, channelRoutes: createChannelRouteDirectory(route, homes),
      receiveApplicationStatuses: async () => false,
      signIn: {
        matches: isWhatsAppSignInText,
        async receive(event: { channelRoute: typeof route; fromPhoneNumber: string; body?: string }) {
          assert.deepEqual(event.channelRoute, route);
          assert.equal(event.fromPhoneNumber, "+" + phone);
          calls.push(event.body!);
        },
      },
    };
    const receive = (messages: unknown[], address?: string) => receiveWhatsAppCallback(db, { ...input, ...signed(messages, address) });
    await assert.rejects(receiveWhatsAppCallback(db, { ...input, ...signed([text(proof)]), signature: "invalid" }), { status: 401 });
    await assert.rejects(receive([text(proof)], "unknown"), { status: 400 });
    assert.equal(await receive([text(proof)], homes.addressId), undefined);
    assert.equal(await receive([
      { ...text(proof), context: { forwarded: true } },
      { ...text(proof), context: { frequently_forwarded: true } },
      { ...text(proof), from: "bad" + phone },
      { ...text(proof), type: "image", image: { id: "123", caption: proof } },
      { ...text(proof), type: "button", button: { payload: "other", text: proof } },
    ]), undefined);
    assert.deepEqual(calls, []);
    assert.equal(await receive([text("Sign in to Neo: malformed")]), undefined);
    const chat = text("hello");
    const result = await receive([text(proof), chat]);
    assert.deepEqual(calls, ["Sign in to Neo: malformed", proof]);
    assert.equal(result?.event.providerEventId, route.routeId + ":" + chat.id);
    assert.equal(result?.event.status, "pending");
    const rows = await db.query("SELECT payload_json FROM inbox_events WHERE conversation_key=$1", [route.routeId + ":+" + phone]);
    assert.equal(rows.length, 1);
    assert.doesNotMatch(JSON.stringify(rows), /sign in to neo/i);
    await assert.rejects(receiveWhatsAppCallback(db, { ...input, ...signed([text(proof)]),
      signIn: { ...input.signIn, async receive() { throw new Error(proof); } },
    }), { status: 503, message: "WhatsApp sign-in could not be processed." });
  } finally {
    await db.close();
  }
});
