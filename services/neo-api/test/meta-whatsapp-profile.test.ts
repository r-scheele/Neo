import assert from "node:assert/strict";
import test from "node:test";

import { whatsappBusinessProfile } from "../src/shared/meta-whatsapp-profile";

test("Meta WhatsApp profile parser reads the current direct Graph response", () => {
  assert.deepEqual(whatsappBusinessProfile({
    data: [{ messaging_product: "whatsapp", profile_picture_url: "https://cdn.example/profile.png", websites: ["https://shop.withneo.app"] }],
  }), {
    messaging_product: "whatsapp",
    profile_picture_url: "https://cdn.example/profile.png",
    websites: ["https://shop.withneo.app"],
  });
});

test("Meta WhatsApp profile parser retains compatibility with the older nested response", () => {
  assert.deepEqual(whatsappBusinessProfile({ data: [{ business_profile: { websites: ["https://shop.withneo.app"] } }] }), {
    websites: ["https://shop.withneo.app"],
  });
});

test("Meta WhatsApp profile parser fails closed for malformed responses", () => {
  assert.equal(whatsappBusinessProfile({ data: [] }), undefined);
  assert.equal(whatsappBusinessProfile({ data: [null] }), undefined);
  assert.equal(whatsappBusinessProfile(undefined), undefined);
});
