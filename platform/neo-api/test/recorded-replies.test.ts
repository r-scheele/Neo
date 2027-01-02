import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import * as replay from "../src/shared/conversation-replay";
import { reexecuteConversationReplayTrace } from "../src/shared/conversation-replay-runtime";

function run(session: string, ...pairs: [string, string?][]): replay.ConversationReplayTrace {
  return {
    schemaVersion: replay.CONVERSATION_REPLAY_SCHEMA_VERSION, chatSessionId: session,
    turns: pairs.map(([body, reply], i) => replay.createConversationReplayEnvelope({
      decisionId: session + i, chatSessionId: session, messageEventId: session + "-event-" + i,
      createdAt: new Date(i).toISOString(),
      versions: {
        applicationRelease: session, runtime: replay.CONVERSATION_RUNTIME_VERSION,
        context: replay.CONVERSATION_CONTEXT_SCHEMA_VERSION, stateSchema: 1, plannerProvider: "mock",
        plannerModel: "mock", plannerPrompt: "fixture", plannerSchema: "fixture", toolRegistry: "fixture",
      },
      context: { message: { body, messageType: "text", hasMedia: false, referredProduct: false, catalogueCart: false }, plannerInput: null },
      planner: { proposedOutput: null, effectiveOutput: null },
      decision: { primaryIntent: "unknown", confidence: 0, trace: null, previousState: null, nextState: null, failures: [] },
      tools: { compiledPlan: null, trace: { results: [] } },
      response: { state: "identified", message: reply ? { body: reply, messageType: "text", hasMedia: false } : undefined },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0 },
    })),
  };
}

test("a direct reply cannot earn candidate execution credit", () => {
  const trace = run("before", ["My reminders", "None"]);
  assert.throws(() => reexecuteConversationReplayTrace(trace, { applicationRelease: "release-b" }), /Unsupported replay turn.*composition/);
  trace.turns[0]!.response.message!.body = "tampered";
  assert.throws(() => reexecuteConversationReplayTrace(trace, { applicationRelease: "release-b" }), /integrity/);
});

test("recorded comparison distinguishes changed replies from one-sided and shared silence", () => {
  const a = run("before", ["Hello", "Hi"], ["My listings", "Private draft"], ["Next"], ["Back", "Menu"], ["Help"]);
  const b = run("after", ["Hello", "Hi"], ["My listings", "No items"], ["Next", "More"], ["Back"], ["Help"]);
  const result = replay.compareRecordedReplies(a, b);
  assert.deepEqual(result.replies, ["same", "changed", "missing_baseline", "missing_candidate", "missing_both"]);
  assert.ok(result.diff.differences.some(d => d.turn === 2 && d.layer === "delivery"));
  assert.doesNotMatch(JSON.stringify(result), /Hello|Private draft|My listings|No items/);
});

test("comparison rejects incompatible evidence before reporting results", () => {
  const a = run("before", ["Hello"], ["Next"]);
  assert.throws(() => replay.compareRecordedReplies(a, a), /independent/);
  assert.throws(() => replay.compareRecordedReplies(a, run("after", ["Hello"])), /length/);
  assert.throws(() => replay.compareRecordedReplies(a, run("after", ["Next"], ["Hello"])), /turn 1/);
  assert.throws(() => replay.compareRecordedReplies(run("a", ["08012345678"]), run("b", ["08098765432"])), /turn 1/);
  assert.throws(() => replay.compareRecordedReplies(run("a", ["https://example.org/?a"]), run("b", ["https://example.org/?b"])), /turn 1/);
  const b = run("after", ["Hello"], ["Next"]);
  const { integritySha256, schemaVersion, ...first } = b.turns[0]!;
  const generated = replay.createConversationReplayEnvelope({ ...first, versions: { ...first.versions, candidateAdapter: "synthetic" } });
  assert.throws(() => replay.compareRecordedReplies(a, { ...b, turns: [generated, b.turns[1]!] }), /generated/);
  const media = replay.createConversationReplayEnvelope({ ...first, context: {
    ...first.context, message: { ...first.context.message, messageType: "image", hasMedia: true },
  } });
  assert.throws(() => replay.compareRecordedReplies(a, { ...b, turns: [media, b.turns[1]!] }), /turn 1/);
  b.turns[1]!.context.message.body = "tampered";
  assert.throws(() => replay.compareRecordedReplies(a, b), /integrity/);
});

test("masked replies and links on either side cannot establish equality or change", () => {
  const a = run("before", ["Call", "08012345678"], ["Open", "https://example.org/?a"],
    ["Contact", "Email a@example.org"], ["Page", "Ready"]);
  const b = run("after", ["Call", "08098765432"], ["Open", "https://example.org/?b"],
    ["Contact", "Ready"], ["Page", "Open HTTPS://example.org/page"]);
  assert.deepEqual(a.turns[0]!.response.message, b.turns[0]!.response.message);
  assert.deepEqual(a.turns[1]!.response.message, b.turns[1]!.response.message);
  assert.deepEqual(replay.compareRecordedReplies(a, b).replies, Array(4).fill("unverifiable"));
});
