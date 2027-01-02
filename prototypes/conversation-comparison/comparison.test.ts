import assert from "node:assert/strict";
import { test } from "node:test";
import { conversations } from "./conversations";
import { judge } from "./rules";
import { toPlan, toolset, turn, type ToolName } from "./shared";
const saved = [{ kind: "home_search", state: "active", label: "1 bedroom in Karsana" }, { kind: "reminder", state: "scheduled", label: "Reminder" }];
const at = (offered: string[], savedActivities = saved) => turn({ body: "x", messageType: "text", offered: offered as never, savedActivities }, "1");

test("there are 111 valid conversations, 109 of them with more than one message, and 95 were not used for tuning", () => {
  const all = conversations();
  assert.deepEqual([all.length, all.filter((c) => c.turns.length > 1).length, all.filter((c) => c.split === "untuned").length, all.flatMap((c) => c.turns).length], [111, 109, 95, 230]);
});
test("the model is offered only what this turn allows, and only this person's records", () => {
  assert.deepEqual(at(["activities"], []).offered.sort(), ["ask_which", "delete_my_data", "talk"]);
  assert.ok(!at(["homes"]).offered.includes("find_products" as ToolName));
  const pick = toolset(at(["activities"])).find((t) => t.name === "use_saved_record")!.input;
  assert.ok(pick.safeParse({ operation: "pause", record: "home search: 1 bedroom in Karsana", words: "flat" }).success);
  assert.ok(!pick.safeParse({ operation: "pause", record: "home search: 2 bedroom in Jabi", words: "flat" }).success);
});
test("a choice becomes a plan Neo already understands, without an id", () => {
  const activity = (record: string, words = "") => toPlan({ tool: "use_saved_record", args: { operation: "cancel", record, words } }) as unknown as { activity: Record<string, unknown> };
  const has = (plan: { activity: Record<string, unknown> }) => [plan.activity.reference, plan.activity.kind, plan.activity.name];
  assert.deepEqual(has(activity("home search: 1 bedroom in Karsana")), ["named", "home_search", "1 bedroom in Karsana"]);
  assert.deepEqual(has(activity("a reminder", "the dentist reminder")), ["named", "reminder", "dentist"]);
  assert.deepEqual(has(activity("a reminder", "my reminder")), ["none", "reminder", ""]);
  assert.deepEqual(has(activity("the one just discussed")), ["focus", "any", ""]);
  assert.deepEqual(has(activity("something else")), ["none", "any", ""]);
});
test("a wrong operation on the right record is a wrong change, and opening a paused search does not resume it", () => {
  assert.deepEqual(judge("pause 1 bedroom in Karsana", ["revise Karsana"]), { pass: false, capability: true, reference: true, shopping: false, wrongChange: true });
  assert.equal(judge("show 1 bedroom in Karsana", ["resume Karsana"]).pass, false);
  assert.equal(judge("continue 1 bedroom in Karsana", ["show Karsana"]).pass, true);
  assert.equal(judge("shop", ["talk"]).shopping, true);
});
