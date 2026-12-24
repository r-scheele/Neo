import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

function metaSignature(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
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
  assert.equal(event.messageType, "button");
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
  assert.equal(event.messageType, "button");
  assert.equal(event.body, "Open menu");
});
