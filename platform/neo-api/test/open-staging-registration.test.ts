import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createUser } from "../src/commerce/commerce";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";
import { NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN } from "../../../whatsapp/neo-registration/src/registration";

const PHONE = "+2348100101401";

/** A signed message to the registration number, through the composed server and worker. Returns every Meta send. */
async function registrationTurn(t: TestContext, open: boolean, reminderTo?: string) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014700020", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Test Academy", environment: "staging" });
    const profile = { environment: "staging", enabled: true, displayPhoneNumber: "unconfigured", credentialProfileId: "staging",
      credentialVersion: "meta-staging-fixture", featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test" };
    const env = {
      APP_ENV: "staging", APP_URL: "https://staging.example.test", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL,
      STAGING_OPEN_ACCESS_ENABLED: open, STAGING_REMINDER_SENDS: reminderTo && `1:${reminderTo}`, STAGING_ALLOWED_RECIPIENT_PHONES: [PHONE], CLOSED_BETA_PHONE_NUMBERS: [PHONE],
      CLOSED_BETA_PROVIDER_WRITES_ENABLED: true, AUTOMATED_COMMERCE_WRITES_ENABLED: true,
      AUTH_SESSION_SECRET: "synthetic-auth-secret-for-http-testing", META_APP_SECRET: "synthetic-webhook-secret",
      META_WHATSAPP_ACCESS_TOKEN: "synthetic-meta-token", META_CREDENTIAL_VERSION: "meta-staging-fixture",
      META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10001", META_WHATSAPP_PHONE_NUMBER_ID: "20002",
      META_WHATSAPP_FLOW_PRIVATE_KEY: "synthetic-no-decryption", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-http",
      PRODUCTION_FORBIDDEN_HOSTS: ["production.example.test"], PRODUCTION_FORBIDDEN_DB_HOSTS: ["production-db.example.test"],
      PRODUCTION_FORBIDDEN_WABA_IDS: ["10001"], PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: ["20001"], STAGING_ACKNOWLEDGED_SHARED_WABA_ID: "10001",
      MOCK_WHATSAPP_PROVIDER: false, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true,
      MOCK_LOGISTICS_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, MOCK_NIN_PROVIDER: true, PROCESS_ROLE: "all",
      WHATSAPP_DELIVERY_MODE: "outbox",
      WHATSAPP_ROUTE_ACCESS_TOKENS: JSON.stringify({ staging: "synthetic-route-token" }),
      WHATSAPP_NUMBER_ROUTES: JSON.stringify([
        { ...profile, routeId: "commerce-primary", displayPhoneNumber: "+2348019000021", businessAccountId: "10001", phoneNumberId: "20002", tenantId: "neo", domain: "commerce",
          eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1" },
        { ...profile, routeId: "academy-registration", displayPhoneNumber: "+2348019000022", businessAccountId: "10001", phoneNumberId: "20003", tenantId: workspace.id,
          domain: NEO_REGISTRATION_DOMAIN, eventContractVersion: NEO_REGISTRATION_EVENTS, turnContractVersion: NEO_REGISTRATION_TURN },
      ]),
    } as RuntimeEnv;
    const originalFetch = globalThis.fetch;
    const sends: { url: string; to: string }[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("http://127.0.0.1:")) return await originalFetch(input, init);
      sends.push({ url, to: String((JSON.parse(await new Response(init?.body).text()) as { to?: string }).to).replace(/\D/g, "") });
      return Response.json({ messages: [{ id: "wamid.reg-" + sends.length }] });
    });
    const server = createAppServer({ db, env });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "10001", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "20003" },
        messages: [{ id: "wamid.in-1", timestamp: String(Math.floor(Date.now() / 1000) - 5), from: PHONE.slice(1), type: "text", text: { body: "hello" }, context: { id: "wamid.quoted" } }],
      } }] }] });
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/whatsapp`, { method: "POST", body: raw,
        headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", env.META_APP_SECRET!).update(raw).digest("hex")}` } });
      assert.equal(response.status, 200, await response.text());
      let held: unknown[] = [];
      let command: { status: string; error_message: string | null; key: string } | undefined;
      for (let i = 0; i < 200; i++) {
        command = await db.queryOne(`SELECT status, error_message, idempotency_key AS key FROM outbox_commands WHERE domain=$1`, [NEO_REGISTRATION_DOMAIN]);
        held = await db.query("SELECT 1 FROM audit_logs WHERE action = 'notification.reminder_test_held'");
        if (held.length || command && !["pending", "processing"].includes(command.status)) break;
        await delay(100);
      }
      const quoted = await db.queryOne<{ id: string }>("SELECT payload_json::jsonb ->> 'quotedMessageId' AS id FROM inbox_events WHERE domain = $1", [NEO_REGISTRATION_DOMAIN]);
      return { sends, command, held: held.length, quoted: quoted?.id };
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally { await db.close(); }
}

test("open staging answers a signed message on the registration number", async t => {
  const { sends, command, quoted } = await registrationTurn(t, true);
  assert.equal(quoted, "wamid.quoted", "what it quotes is kept, and its words are not");
  assert.match(command?.key ?? "", /^neo-registration-reply:/);
  assert.equal(command?.status, "completed", command?.error_message ?? "");
  assert.deepEqual(sends.map(send => [send.url.includes("/20003/"), send.to]), [[true, PHONE.slice(1)]]);
});

test("closed staging keeps the registration number behind certification, even for a listed tester", async t => {
  const { sends, command } = await registrationTurn(t, false);
  assert.match(command?.error_message ?? "", /waiting for provider certification/);
  assert.deepEqual(sends, []);
});

// No price is on record here, so anything the test must pay for is refused.
test("the reminder test holds its person's registration replies too, and nobody else's", async t => {
  const person = await registrationTurn(t, true, PHONE);
  assert.deepEqual([person.sends, person.held], [[], 1]);
  const somebodyElse = await registrationTurn(t, true, "+2348100101499");
  assert.deepEqual([somebodyElse.sends.length, somebodyElse.held, somebodyElse.command?.status], [1, 0, "completed"]);
});
