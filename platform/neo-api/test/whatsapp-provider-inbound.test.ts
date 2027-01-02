import "./support/block-network";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

function metaSignature(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function metaEnvelope(messages: unknown[]): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "acct", changes: [{ field: "messages", value: { metadata: { phone_number_id: "p" }, messages } }] }],
  });
}

test("button quick-reply webhooks are accepted with payload as body and quoted id exposed", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "acct", changes: [{ field: "messages", value: { metadata: { phone_number_id: "p" }, messages: [{
      id: "wamid.btn-1", from: "2348012345678", type: "button",
      context: { id: "wamid.quoted-1" },
      button: { payload: "offer-1.0.abcdef123456", text: "Confirm appointment" },
    }] } }] }],
  });
  const event = provider.parseInboundWebhook(rawBody);
  assert.equal(event.messageType, "interactive");
  assert.equal(event.body, "offer-1.0.abcdef123456");
  assert.equal(event.buttonText, "Confirm appointment");
  assert.equal(event.quotedMessageId, "wamid.quoted-1");
  assert.equal(provider.verifyWebhookSignature(rawBody, metaSignature("s", rawBody)), true);
});

test("button webhooks fall back to text when there is no payload", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { messages: [{ id: "wamid.btn-2", from: "2348012345678", type: "button", button: { text: "Open menu" } }] } }] }],
  });
  const event = provider.parseInboundWebhook(rawBody);
  assert.equal(event.messageType, "interactive");
  assert.equal(event.body, "Open menu");
});

test("a signed fake webhook with Hello then STOP in one delivery parses both messages in order", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = metaEnvelope([
    { id: "wamid.batch-hello", from: "2348012345678", type: "text", text: { body: "Hello" } },
    { id: "wamid.batch-stop", from: "2348012345678", type: "text", text: { body: "STOP" } },
  ]);
  assert.equal(provider.verifyWebhookSignature(rawBody, metaSignature("s", rawBody)), true);
  const events = provider.parseInboundWebhookBatch!(rawBody);
  assert.deepEqual(events.map((event) => event.body), ["Hello", "STOP"]);
  assert.deepEqual(events.map((event) => event.eventId), ["wamid.batch-hello", "wamid.batch-stop"]);
  assert.deepEqual(events.map((event) => event.fromPhoneNumber), ["+2348012345678", "+2348012345678"]);
});

test("batch parsing skips unsupported and malformed messages without dropping the valid ones", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = metaEnvelope([
    { id: "wamid.keep", from: "2348012345678", type: "text", text: { body: "keep me" } },
    { id: "wamid.unsupported", from: "2348012345678", type: "carrier_pigeon", text: { body: "not a real type" } },
    { from: "2348012345678", type: "text", text: { body: "missing id" } },
    { id: "wamid.also-keep", from: "2348012345678", type: "text", text: { body: "still here" } },
  ]);
  const events = provider.parseInboundWebhookBatch!(rawBody);
  assert.deepEqual(events.map((event) => event.body), ["keep me", "still here"]);
});

test("batch parsing preserves order across multiple entries and changes", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const text = (id: string, body: string) => ({ id, from: "2348012345678", type: "text", text: { body } });
  const rawBody = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      { id: "acct", changes: [{ field: "messages", value: { metadata: { phone_number_id: "p" }, messages: [text("wamid.a", "one")] } }] },
      { id: "acct", changes: [
        { field: "messages", value: { metadata: { phone_number_id: "p" }, messages: [text("wamid.b", "two"), text("wamid.c", "three")] } },
        { field: "messages", value: { metadata: { phone_number_id: "p" }, messages: [text("wamid.d", "four")] } },
      ] },
    ],
  });
  const events = provider.parseInboundWebhookBatch!(rawBody);
  assert.deepEqual(events.map((event) => event.body), ["one", "two", "three", "four"]);
});

test("batch parsing does not redact; the caller redacts after its hook", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = metaEnvelope([
    { id: "wamid.otp", from: "2348012345678", type: "text", text: { body: "Your OTP is 123456" } },
  ]);
  const [event] = provider.parseInboundWebhookBatch!(rawBody);
  assert.equal(event?.body, "Your OTP is 123456");
});

test("each batch event scopes its rawPayload to only its own message", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = metaEnvelope([
    { id: "wamid.scope-a", from: "2348012345678", type: "text", text: { body: "a" } },
    { id: "wamid.scope-b", from: "2348012345678", type: "text", text: { body: "b" } },
  ]);
  const events = provider.parseInboundWebhookBatch!(rawBody);
  assert.match(JSON.stringify(events[0]?.rawPayload), /wamid.scope-a/);
  assert.doesNotMatch(JSON.stringify(events[0]?.rawPayload), /wamid.scope-b/);
  assert.match(JSON.stringify(events[1]?.rawPayload), /wamid.scope-b/);
  assert.doesNotMatch(JSON.stringify(events[1]?.rawPayload), /wamid.scope-a/);
});

test("parseInboundWebhook still returns only the first message of a delivery", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = metaEnvelope([
    { id: "wamid.first", from: "2348012345678", type: "text", text: { body: "Hello" } },
    { id: "wamid.second", from: "2348012345678", type: "text", text: { body: "STOP" } },
  ]);
  const event = provider.parseInboundWebhook(rawBody);
  assert.equal(event.eventId, "wamid.first");
  assert.equal(event.body, "Hello");
});

test("mock WhatsApp provider parses a batch of inbound events", () => {
  const rawBody = JSON.stringify([
    { eventId: "e1", providerMessageId: "m1", fromPhoneNumber: "+2348011111111", messageType: "text", body: "Hello" },
    { eventId: "e2", providerMessageId: "m2", fromPhoneNumber: "+2348011111111", messageType: "text", body: "STOP" },
  ]);
  const events = mockWhatsAppProvider.parseInboundWebhookBatch!(rawBody);
  assert.deepEqual(events.map((event) => event.body), ["Hello", "STOP"]);
});

test("mock WhatsApp provider batch accepts a single event object", () => {
  const rawBody = JSON.stringify({ eventId: "e1", providerMessageId: "m1", fromPhoneNumber: "+2348011111111", messageType: "text", body: "Only me" });
  const events = mockWhatsAppProvider.parseInboundWebhookBatch!(rawBody);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.body, "Only me");
});

test("batch parsing reports skips without logging private content", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = metaEnvelope([
    { id: "wamid.ok", from: "2348012345678", type: "text", text: { body: "keep" } },
    { id: "wamid.bad", from: "2348012345678", type: "carrier_pigeon", text: { body: "NIN 12345678901" } },
  ]);
  const warnings: unknown[] = [];
  const originalWarn = console.warn;
  console.warn = ((...args: unknown[]) => { warnings.push(args[0]); }) as typeof console.warn;
  try {
    const events = provider.parseInboundWebhookBatch!(rawBody);
    assert.equal(events.length, 1);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]), /skipped 1/);
  assert.doesNotMatch(String(warnings[0]), /NIN|12345678901|carrier_pigeon|2348012345678/);
});

test("Meta batch parse deep-equals single parse, including an identity-verification message", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
  const rawBody = metaEnvelope([
    { id: "wamid.identity", from: "2348012345678", type: "text", text: { body: "My NIN is 12345678901" } },
  ]);
  const single = provider.parseInboundWebhook(rawBody);
  const batch = provider.parseInboundWebhookBatch!(rawBody);
  assert.deepEqual(batch[0], single);
});

test("mock batch parse deep-equals mock single parse", () => {
  const event = { eventId: "e1", providerMessageId: "m1", fromPhoneNumber: "+2348011111111", messageType: "text", body: "My NIN is 12345678901" };
  const single = mockWhatsAppProvider.parseInboundWebhook(JSON.stringify(event));
  const batch = mockWhatsAppProvider.parseInboundWebhookBatch!(JSON.stringify([event]));
  assert.deepEqual(batch[0], single);
});
