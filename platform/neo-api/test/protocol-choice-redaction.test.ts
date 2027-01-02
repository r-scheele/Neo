import "./support/block-network";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMetaWhatsAppProvider, mockWhatsAppProvider, redactSensitiveIdentityEvent } from "../src/shared/whatsapp-provider";

const hex = "0123456789abcdef0123456789abcdef";
const event = (messageType: "text" | "interactive", body: string) => redactSensitiveIdentityEvent({
  eventId: "e", providerMessageId: "e", fromPhoneNumber: "+2348000000000", messageType, body, rawPayload: { interactive: { button_reply: { id: body } } },
} as Parameters<typeof redactSensitiveIdentityEvent>[0]);

for (const kind of ["", "rent:", "edit:", "replace:", "activity:", "allow:", "which:", "stop:"]) test(`a tapped pw:${kind} id is kept`, () => {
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
  for (const value of [raw.interactive.notes, raw.list_reply.id, raw.notes.id, raw.button.payload]) assert.ok(value.startsWith("[REDACTED SECRET"));
});

test("a checkout tap survives card-shaped digits inside its action id, but typed digits stay hidden", () => {
  const id = "abcd1234-5678-4321-9876-fbcecdefabcd";
  const confirmation = `confirm_order:${id}:${hex}${hex}`;
  for (const choice of [confirmation, `dismiss_checkout:${id}`, `listing:confirm:${id}`, `listing:keep:${id}`]) {
    const tapped = event("interactive", choice);
    assert.equal(tapped.body, choice);
    assert.ok(JSON.stringify(tapped.rawPayload).includes(choice));
    for (const other of [event("text", choice), event("interactive", choice + " extra"), event("interactive", "1234-5678-4321-9876")]) {
      assert.ok(!JSON.stringify(other).includes("1234-5678-4321-9876"));
    }
  }
});

// The first id's middle groups read as a card number; the second is an ordinary one.
const uuids = { "card-shaped": "d36abe04-0586-4693-9874-5d910b005fb5", ordinary: "3f2b9c1e-7a4d-4e2a-9b1c-8d5e6f7a8b9c" };
const meta = createMetaWhatsAppProvider({ appSecret: "test", accessToken: "test", phoneNumberId: "1" });
const parseMeta = (message: Record<string, unknown>) => meta.parseInboundWebhook(JSON.stringify({
  object: "whatsapp_business_account",
  entry: [{ id: "1", changes: [{ field: "messages", value: { messages: [{ id: "wamid.1", from: "2348000000000", timestamp: "1767225600", ...message }] } }] }],
}));
const fromMeta = (message: Record<string, unknown>) => redactSensitiveIdentityEvent(parseMeta(message));
const replies = (reply: Record<string, string>) => [
  { type: "interactive", interactive: { type: "button_reply", button_reply: reply } },
  { type: "interactive", interactive: { type: "list_reply", list_reply: reply } },
];
const normalized = (messageType: "text" | "interactive", body: string, rawPayload: unknown) => redactSensitiveIdentityEvent({
  eventId: "e", providerMessageId: "e", fromPhoneNumber: "+2348000000000", messageType, body, rawPayload,
} as Parameters<typeof redactSensitiveIdentityEvent>[0]);
const ids = (uuid: string) => [
  `confirm_acceptance:${uuid}`, `cancel_acceptance:${uuid}`, `confirm_dispatch:${uuid}`, `cancel_dispatch:${uuid}`,
  `dismiss_checkout:${uuid}`, `confirm_order:${uuid}:${hex}${hex}`, `rt:${uuid}:0`, `rt:due:done:${uuid}:1`, `neo-notification:${uuid}:1`,
];

for (const [kind, uuid] of Object.entries(uuids)) for (const id of ids(uuid)) {
  const name = `${id.slice(0, id.indexOf(uuid))}<${kind}>`;
  test(`${name}: a genuine tap keeps the id, also on the second redaction`, () => {
    for (const message of [...replies({ id, title: "Confirm" }), { type: "button", button: { payload: id, text: "Confirm" } }]) {
      const first = fromMeta(message), again = redactSensitiveIdentityEvent(first);
      assert.equal(again.body, id);
      assert.ok(JSON.stringify(again.rawPayload).includes(id));
    }
    const mock = redactSensitiveIdentityEvent(mockWhatsAppProvider.parseInboundWebhook(JSON.stringify({
      eventId: "e", providerMessageId: "e", fromPhoneNumber: "+2348000000000", messageType: "interactive", body: id,
    })));
    assert.equal(redactSensitiveIdentityEvent(mock).body, id);
    assert.equal(normalized("interactive", id, {}).body, id);
  });
  test(`${name}: a label without an id never becomes the id`, () => {
    for (const message of [...replies({ title: id }), { type: "button", button: { text: id } }]) {
      assert.equal(parseMeta(message).body, undefined);
      const result = fromMeta(message);
      assert.equal(result.body, undefined);
      assert.ok(!JSON.stringify(result.rawPayload).includes(id));
    }
  });
  test(`${name}: only the current reply's own id counts`, () => {
    const other = { type: "interactive", interactive: { button_reply: { title: "x" }, list_reply: { id } } };
    for (const raw of [other, { interactive: { button_reply: { id: "something-else" } } }, { button: { text: id } }]) {
      const result = normalized("interactive", id, raw);
      assert.notEqual(result.body, id);
      assert.notEqual(redactSensitiveIdentityEvent(result).body, id);
    }
  });
}

for (const uuid of Object.values(uuids)) for (const id of ids(uuid).slice(0, 6)) {
  test(`typed ${id.slice(0, 24)} never acts`, () => {
    for (const body of [id, ` ${id} `, id.toUpperCase()]) {
      const typed = fromMeta({ type: "text", text: { body } });
      assert.notEqual(typed.body?.trim().toLowerCase(), id);
      assert.ok(!JSON.stringify(typed.rawPayload).toLowerCase().includes(id));
    }
  });
}

// Every emitted shape, with the card-shaped UUID in each UUID position.
const u = uuids["card-shaped"], d = `${hex}${hex}`;
const emitted = [
  ...["confirm_cancel_order", "confirm_refund_request", "confirm_group_deal", "confirm_privacy_request"].map(p => `${p}:${u}:${d}`),
  ...["cancel_privacy_request", "edit_checkout", "confirm_shop_name", "continue_shop", "listing", "listing:confirm", "listing:keep", "confirm_publish", "cancel_publish",
    "confirm_follow_up", "edit_follow_up", "cancel_follow_up", "sale:cancel", "delivery:status", "delivery:cancel",
    "saved-request:offer", "saved-request:confirm", "saved-request:discard", "saved-request:allow"].map(p => `${p}:${u}`),
  ...["save", "review", "photo", "discard", "keep", "cancel"].map(a => `sale:${a}:3:${u}`),
  ...["show", "edit", "pause", "resume", "fulfil", "silence", "cancel", "each", "daily", "budget:250000"].map(a => `saved-request:${a}:${u}:2`),
  ...["interest", "decline", "withdraw-interest", "lister-decline", "connection:not-now", "lister-consent", "actions", "costs", "detail",
    "details", "note", "note:menu", "note:view", "save", "remove", "visit", "question", "support", "visitstatus", "media:tour",
    "search:keep"].map(a => `homes:${a}:${u}`),
  `homes:lister-consent:${u}:${u}`, `homes:search:confirm:${u}:${d}`,
  ...["cancel", "reschedule", "outcome"].map(a => `homes:visit:${a}:${u}:2`), `homes:outcome:${u}:2:found_home`,
  `homes:media:photos:${u}:all`, `homes:media:resend:${u}:tour`, `homes:media:replay:${u}:${u}:1`,
  `homes:listing-relationship:${u}:owner`, `homes:listing-relationship:${u}:mover:confirmed`,
  ...["publish_listing", "permit_matched_media", "permit_matched_videos", "accept_self_visit"].map(a => `confirm:homes:${a}:${u}:${d}`),
  `cancel:confirm:homes:publish_listing:${u}:${d}`,
];

test("every emitted shape survives a genuine button or list tap", () => {
  for (const id of emitted) {
    for (const message of replies({ id, title: "Choose" })) {
      const result = redactSensitiveIdentityEvent(fromMeta(message));
      assert.equal(result.body, id);
      assert.ok(JSON.stringify(result.rawPayload).includes(id), id);
    }
    assert.equal(normalized("interactive", id, {}).body, id);
  }
});

test("no emitted shape is read from a label, or exempted when typed", () => {
  for (const id of emitted) {
    for (const message of replies({ title: id })) assert.equal(fromMeta(message).body, undefined, id);
    const typed = fromMeta({ type: "text", text: { body: id } });
    assert.ok(!JSON.stringify(typed.rawPayload).includes(id), id);
    assert.ok(!typed.body?.includes(u), id);
  }
});

// The failing ids reported from CI.
for (const id of ["confirm_acceptance:6c2b2013-3717-4008-8fda-07ea5f4547be", "neo-notification:d36abe04-0586-4693-9874-5d910b005fb5:1",
  "rt:d36abe04-0586-4693-9874-5d910b005fb5:0", "confirm_acceptance:d36abe04-0586-4693-9874-5d910b005fb5"]) {
  test(`reported ${id.slice(0, 30)} survives a tap`, () => assert.equal(normalized("interactive", id, {}).body, id));
}

test("text that merely contains a UUID gets no exemption", () => {
  for (const body of [`order:${uuids["card-shaped"]}`, `confirm_dispatch:${uuids["card-shaped"]} please`, uuids["card-shaped"]]) {
    assert.ok(!normalized("interactive", body, {}).body?.includes("0586-4693-9874-5d91"));
  }
});

test("ordinary typed choices and labels are unchanged", () => {
  for (const body of ["1", "Confirm dispatch", "Not now", "cancel", `please check confirm_dispatch:${uuids.ordinary}`]) {
    assert.equal(fromMeta({ type: "text", text: { body } }).body, body);
  }
  for (const message of replies({ title: "Not now" })) assert.equal(fromMeta(message).body, "Not now");
});

test("an uppercase id shaped label is not a choice", () => {
  for (const id of [`CONFIRM_ORDER:${uuids.ordinary}:${d}`, `DISMISS_CHECKOUT:${uuids.ordinary}`, `Confirm_Dispatch:${uuids.ordinary}`]) {
    for (const message of [...replies({ title: id }), { type: "button", button: { text: id } }]) {
      const twice = redactSensitiveIdentityEvent(fromMeta(message));
      assert.equal(twice.body, undefined);
      assert.ok(!JSON.stringify(twice.rawPayload).includes(id));
    }
    assert.notEqual(normalized("interactive", id, { interactive: { button_reply: { title: id } } }).body, id);
  }
});

test("only the declared reply kind is read, and conflicting replies are neither", () => {
  const id = `confirm_dispatch:${uuids.ordinary}`;
  for (const interactive of [
    { type: "list_reply", list_reply: { title: "x" }, button_reply: { id } },
    { type: "button_reply", button_reply: { title: "x" }, list_reply: { id } },
    { type: "list_reply", button_reply: { id } },
    { button_reply: { id }, list_reply: { id: "other" } },
  ]) {
    const twice = redactSensitiveIdentityEvent(fromMeta({ type: "interactive", interactive }));
    assert.notEqual(twice.body, id);
    assert.ok(!JSON.stringify(twice.rawPayload).includes(id));
    assert.notEqual(normalized("interactive", id, { interactive }).body, id);
  }
});

test("only the field that carried the tap keeps the id", () => {
  const id = `confirm_dispatch:${u}`;
  const twice = redactSensitiveIdentityEvent(fromMeta({ type: "interactive", notes: { button_reply: { id } }, button: { payload: id },
    interactive: { type: "button_reply", button_reply: { id, title: "Confirm" } } }));
  assert.equal(twice.body, id);
  assert.equal(JSON.stringify(twice.rawPayload).split(id).length - 1, 1);
});

test("a different value in a normalized raw body is not restored", () => {
  const result = normalized("interactive", `confirm_dispatch:${u}`, { body: "my password canaryPw3" });
  assert.ok(!JSON.stringify(result.rawPayload).includes("canaryPw3"));
});
