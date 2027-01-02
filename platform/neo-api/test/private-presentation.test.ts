import assert from "node:assert/strict";
import test from "node:test";
import { presentPrivateReply } from "../../../whatsapp/neo-commerce/src/private-presentation";

const body = "Reminder for 10:15 today. What would you like to do?";
const choices = ["Confirm reminder", "Change time", "Cancel"].map((title, i) => ({ title, id: "rt:action:" + i }));

test("short reviews keep the workflow's actual ids and plain facts stay text", () => {
  const result = presentPrivateReply("reminder", { body, choices });
  assert.deepEqual(result.interactive, { type: "button", body, buttons: choices });
  assert.deepEqual(presentPrivateReply("reminder", { body }), { messageType: "text", body });
});

test("longer menus and described rows use a list with intact descriptions", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ title: "Reminder " + i, id: "rt:item:" + i, description: "Today" }));
  for (const size of [1, 4, 10]) {
    const interactive = presentPrivateReply("reminder", { body, choices: rows.slice(0, size) }).interactive;
    assert.ok(interactive?.type === "list");
    assert.deepEqual(interactive.sections[0].rows, rows.slice(0, size));
  }
});

test("ineligible controls fall back without leaking callback IDs or dropping the review", () => {
  for (const invalid of [[choices[0], choices[0]], [{ title: "Cancel", id: "pw:other" }],
    [{ title: "x".repeat(25), id: "rt:long" }], Array.from({ length: 11 }, (_, i) => ({ title: "Task " + i, id: "rt:" + i }))]) {
    const reply = presentPrivateReply("reminder", { body, choices: invalid });
    assert.equal(reply.messageType, "text");
    assert.ok(reply.body?.includes(body));
    assert.doesNotMatch(reply.body!, /rt:|pw:/);
  }
});

test("text fallback gives typed labels without exposing control identifiers", () => {
  const title = "Change the time of this reminder";
  const reply = presentPrivateReply("reminder", { body: "What next?", choices: [{ id: "rt:opaque", title }] });
  assert.equal(reply.body, "What next?\nReply with “" + title + "”.");
  const unsafe = presentPrivateReply("reminder", { body, choices: [{ id: "rt:opaque", title: "rt:opaque\n" }] });
  assert.doesNotMatch(unsafe.body!, /opaque/);
});

test("long activity summaries offer typed labels without exposing button IDs", () => {
  const summary = "x".repeat(1025);
  const result = presentPrivateReply("activity", {
    body: summary, choices: [{ id: "activity:times", title: "Reminder times" }],
  });
  assert.deepEqual(result, { messageType: "text", body: summary + '\nReply with “Reminder times”.' });
});
