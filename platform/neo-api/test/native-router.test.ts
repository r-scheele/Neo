import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { createConversationPlannerFromEnv, createNativeConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { hasStagingEnvironmentMarkers, validateEnvironmentIsolation, type RuntimeEnv } from "../src/shared/env";
import { WITHHELD_MESSAGE } from "../src/shared/secret-redaction";
import { capabilitiesForTurn } from "../src/shared/turn-capabilities";

const planner = createNativeConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
const offered = capabilitiesForTurn({ commerceEnabled: true, privateTurns: true, homes: true });
const input = { messageType: "text" as const, body: "Remind me to call mum in two minutes", offered };
/** The first request of a turn is one tool call. */
const called = (name: string, args: unknown = {}) => Response.json({ output: [{ type: "function_call", name, arguments: JSON.stringify(args) }] });
const args = { confidence: 0.95, language: "en-NG", clarificationQuestion: "", purpose: "request_reminder" };
// An answer to Neo's own question takes the full route request.
const answering = { ...input, neoAsked: "Which request did you mean?" };

test("Native selection is limited to opted-in staging with a real planner", () => {
  const env = { APP_ENV: "staging", OPENAI_API_KEY: "test", STAGING_NATIVE_PLANNER_ENABLED: true } as RuntimeEnv;
  assert.equal(createConversationPlannerFromEnv(env)?.promptVersion, "neo-native-router-v3");
  assert.notEqual(createConversationPlannerFromEnv({ ...env, STAGING_NATIVE_PLANNER_ENABLED: false })?.promptVersion, planner.promptVersion);
  assert.equal(createConversationPlannerFromEnv({ ...env, MOCK_AI_PROVIDER: true }), undefined);
  const prod = { ...env, APP_ENV: "production" as const };
  assert.notEqual(createConversationPlannerFromEnv(prod)?.promptVersion, planner.promptVersion);
  assert.ok(validateEnvironmentIsolation(prod).includes("STAGING_NATIVE_PLANNER_ENABLED"));
  assert.ok(hasStagingEnvironmentMarkers({ STAGING_NATIVE_PLANNER_ENABLED: "true" }));
});

test("Native decides with one tool call from what the person was offered", async t => {
  let call = "set_reminder";
  const mock = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    assert.equal(request.tool_choice, "required");
    assert.equal(request.parallel_tool_calls, false);
    const names = request.tools.map((tool: any) => tool.name);
    assert.ok(!names.includes("use_saved_record") && !names.includes("shop_orders"));
    assert.match(request.input[1].content, /^Neo already keeps:\n- nothing\n\nLatest message: /);
    return called(call);
  });
  const plan = await planner.plan(input);
  assert.equal(plan.purpose, "request_reminder");
  assert.equal(plan.confirmationProvided, false);
  assert.equal(plan.plannerTurn?.line, "- Remind me to call mum in two minutes (set_reminder)");
  await planner.plan({ ...input, body: WITHHELD_MESSAGE });
  assert.equal(mock.mock.callCount(), 1);
  call = "shop_orders";
  await assert.rejects(async () => planner.plan(input), /Invalid Native/);
});

test("Native reads a shop settings request as the owner's own shop work", async t => {
  t.mock.method(globalThis, "fetch", async () => called("shop_settings", { about: "payout account" }));
  const plan = await planner.plan({ ...input, body: "check where my shop money goes", offered: [...offered, "shop"] });
  assert.equal(plan.intent, "seller_payouts");
  assert.equal(plan.action, "none");
  await assert.rejects(async () => planner.plan(input), /Invalid Native/);
});

test("Native rejects unoffered, incomplete or altered routes before dispatch", async t => {
  let decision: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ output_text: JSON.stringify({ understood: true, decision }) }));
  for (decision of [
    { name: "shop", args }, { name: "shown_photo", args }, { name: "reminders", args, extra: true },
    { name: "reminders", args: { purpose: "request_reminder" } },
    { name: "reminders", args: { ...args, confirmationProvided: true } },
    { name: "reminders", args: { ...args, confidence: 2 } },
    { name: "reminders", args: { ...args, requiredTools: ["list_seller_customers"] } },
    { name: "homes", args: { ...args, purpose: "change_home", openItem: "saved_home", extractedEntities: {} } },
  ]) await assert.rejects(async () => planner.plan(answering), /Invalid Native/);
});

test("Native asks without acting when it cannot tell, and reads the answer with its question", async t => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (request.tools) return called("ask_which", { question: "Which one do you mean?" });
    assert.equal(JSON.parse(request.input[1].content).neoAsked, answering.neoAsked);
    return Response.json({ output_text: JSON.stringify({ understood: false, decision: { name: "conversation",
      args: { confidence: 0.9, language: "en-NG", clarificationQuestion: answering.neoAsked, purpose: "answer", conversationalAct: "none" } } }) });
  });
  for (const body of [input, answering]) {
    const plan = await planner.plan({ ...body, body: "the second one" });
    assert.equal(plan.unclear, true);
    assert.equal(plan.purpose, undefined);
    assert.equal(plan.action, "none");
    assert.equal(plan.needsClarification, true);
  }
});
