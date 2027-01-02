import assert from "node:assert/strict";
import test from "node:test";
import { recordFocus, resolveFocus } from "../src/shared/conversation-focus";
import { emptyCommerceSessionState, syncCommerceSessionState } from "../src/shared/conversation-state";
import type { ConversationGoalRecord } from "../src/shared/conversation-goals";

const now = "2027-01-01T10:00:00Z";
const expiresAt = "2027-01-01T11:00:00Z";
const scope = { actorUserId: "a", chatSessionId: "c", tenantId: "t", routeId: "r" };
const home = { kind: "home", id: "h", version: 2 };
const focus = recordFocus(scope, home, expiresAt);
const input = { now, scope, focus, references: [home] };

test("old state never infers focus, and a saved pointer survives JSON and sync", () => {
  const state = emptyCommerceSessionState(now);
  assert.equal(resolveFocus({ ...input, focus: state.focus }).status, "none");
  state.focus = focus;
  const saved = syncCommerceSessionState(JSON.parse(JSON.stringify(state)), { now });
  assert.deepEqual(saved.focus, focus);
  assert.deepEqual(resolveFocus({ ...input, focus: saved.focus }), { status: "current", reference: home });
  for (const key of Object.keys(scope)) {
    assert.equal(resolveFocus({ ...input, focus: saved.focus, scope: { ...scope, [key]: "other" } }).status, "stale");
  }
});

test("invalid, expired or superseded pointers never select a replacement", () => {
  for (const invalid of [null, {}, { ...focus, expiresAt: "bad" }, { ...focus, reference: { ...home, id: "" } }, { ...focus, expiresAt: now }]) {
    const state = syncCommerceSessionState({ ...emptyCommerceSessionState(now), focus: JSON.parse(JSON.stringify(invalid)) }, { now });
    assert.equal(state.focus, undefined);
  }
  for (const references of [[], [{ ...home, version: 3 }], [{ ...home, kind: "order" }], [{ ...home, id: "other" }]]) {
    assert.equal(resolveFocus({ ...input, references }).status, "stale");
  }
  assert.equal(resolveFocus({ ...input, now: expiresAt }).status, "stale");
  assert.equal(resolveFocus({ ...input, now: "invalid" }).status, "stale");
  assert.equal(resolveFocus({ ...input, references: [home, { ...home, id: "other" }] }).status, "ambiguous");
});

test("a switch never resumes work and previous goals require explicit, unique ownership", () => {
  const goal: ConversationGoalRecord = { id: "g", actorUserId: "a", chatSessionId: "c", type: "search_products",
    status: "suspended", checkpoint: "search", requiredTools: [], completedTools: [], context: {},
    lastMessageEventId: "e", createdAt: now, updatedAt: now };
  const goals = [goal, { ...goal, actorUserId: "b" }, { ...goal, chatSessionId: "d" },
    { ...goal, status: "completed" as const }, { ...goal, status: "pending" as const }];
  const before = structuredClone(goals);
  assert.equal(resolveFocus({ ...input, mode: "switch", goals }).status, "switch");
  assert.equal(resolveFocus({ ...input, goals }).status, "current");
  const previous = { ...input, mode: "previous" as const, goals };
  assert.equal(resolveFocus({ ...previous, scope: { ...scope, routeId: "other" } }).status, "stale");
  assert.deepEqual(resolveFocus(previous), { status: "previous", goal });
  assert.equal(resolveFocus({ ...previous, goals: goals.slice(1) }).status, "none");
  assert.equal(resolveFocus({ ...previous, goals: [...goals, { ...goal, id: "second" }] }).status, "ambiguous");
  assert.deepEqual(goals, before);
});
