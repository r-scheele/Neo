import assert from "node:assert/strict";
import { test } from "node:test";
import { redactSensitiveIdentityEvent } from "../src/shared/whatsapp-provider";

const hex = "0123456789abcdef0123456789abcdef";
const event = (messageType: "text" | "interactive", body: string) => redactSensitiveIdentityEvent({
  eventId: "e", providerMessageId: "e", fromPhoneNumber: "+2348000000000", messageType, body, rawPayload: { interactive: { button_reply: { id: body } } },
} as Parameters<typeof redactSensitiveIdentityEvent>[0]);

for (const kind of ["", "rent:", "replace:", "activity:", "allow:"]) test(`a tapped pw:${kind} id is kept`, () => {
  const result = event("interactive", `pw:${kind}${hex}`);
  assert.equal(result.body, `pw:${kind}${hex}`);
  assert.ok(JSON.stringify(result.rawPayload).includes(`pw:${kind}${hex}`));
});
for (const [type, body] of [["text", `pw:rent:${hex}`], ["text", "PW: canaryPw1"], ["interactive", "pw: canaryPw1"],
  ["interactive", `pw:rent:${hex} canaryPw1`], ["interactive", "pw:rent:canaryPw1"], ["interactive", `PW:rent:${hex}`]] as const) {
  test(`${type} "${body.slice(0, 14)}" is still withheld`, () => {
    const result = event(type, body);
    assert.ok(result.body?.startsWith("[REDACTED SECRET"));
    assert.ok(!JSON.stringify(result.rawPayload).includes(body));
  });
}

test("only the tapped id field is kept, never notes or flow answers", () => {
  const tapped = `pw:rent:${hex}`, other = `pw:allow:${hex}`;
  const result = redactSensitiveIdentityEvent({
    eventId: "e", providerMessageId: "e", fromPhoneNumber: "+2348000000000", messageType: "interactive", body: tapped,
    flowResponse: { notes: tapped, memo: "my password canaryPw2" },
    rawPayload: { interactive: { button_reply: { id: tapped, title: "Rent" }, notes: tapped }, list_reply: { id: other }, button: { payload: tapped }, notes: { id: tapped } },
  } as Parameters<typeof redactSensitiveIdentityEvent>[0]);
  assert.equal(result.body, tapped);
  assert.ok(!JSON.stringify(result.flowResponse).includes(tapped) && !JSON.stringify(result.flowResponse).includes("canaryPw2"));
  const raw = result.rawPayload as { interactive: { button_reply: { id: string }; notes: string }; list_reply: { id: string }; button: { payload: string }; notes: { id: string } };
  assert.equal(raw.interactive.button_reply.id, tapped);
  assert.equal(raw.button.payload, tapped);
  for (const value of [raw.interactive.notes, raw.list_reply.id, raw.notes.id]) assert.ok(value.startsWith("[REDACTED SECRET"));
});

test("a checkout tap survives card-shaped digits inside its action id, but typed digits stay hidden", () => {
  const id = "abcd1234-5678-4321-9876-fbcecdefabcd";
  const confirmation = `confirm_order:${id}:${hex}${hex}`;
  for (const choice of [confirmation, `dismiss_checkout:${id}`]) {
    const tapped = event("interactive", choice);
    assert.equal(tapped.body, choice);
    assert.ok(JSON.stringify(tapped.rawPayload).includes(choice));
    for (const other of [event("text", choice), event("interactive", choice + " extra"), event("interactive", "1234-5678-4321-9876")]) {
      assert.ok(!JSON.stringify(other).includes("1234-5678-4321-9876"));
    }
  }
});
