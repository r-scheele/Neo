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
const args = { confidence: 0.95, language: "en-NG", clarificationQuestion: "", purpose: "request_reminder" };

test("Native selection is limited to opted-in staging with a real planner", () => {
  const env = { APP_ENV: "staging", OPENAI_API_KEY: "test", STAGING_NATIVE_PLANNER_ENABLED: true } as RuntimeEnv;
  assert.equal(createConversationPlannerFromEnv(env)?.promptVersion, "neo-native-router-v2");
  assert.notEqual(createConversationPlannerFromEnv({ ...env, STAGING_NATIVE_PLANNER_ENABLED: false })?.promptVersion, planner.promptVersion);
  assert.equal(createConversationPlannerFromEnv({ ...env, MOCK_AI_PROVIDER: true }), undefined);
  const prod = { ...env, APP_ENV: "production" as const };
  assert.notEqual(createConversationPlannerFromEnv(prod)?.promptVersion, planner.promptVersion);
  assert.ok(validateEnvironmentIsolation(prod).includes("STAGING_NATIVE_PLANNER_ENABLED"));
  assert.ok(hasStagingEnvironmentMarkers({ STAGING_NATIVE_PLANNER_ENABLED: "true" }));
});

test("Native offers only permitted routes and matching goals, and cannot confirm a reminder", async t => {
  const mock = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const format = JSON.parse(String(init.body)).text.format;
    assert.equal(format.name, "neo_native_route");
    const branches = format.schema.properties.decision.anyOf;
    const routes = branches.map((branch: any) => branch.properties.name.enum[0]);
    assert.deepEqual(routes, offered);
    assert.ok(!routes.includes("shop") && !routes.includes("shown_photo"));
    const shopping = branches[routes.indexOf("shopping")].properties.args.properties;
    assert.deepEqual(shopping.semanticDelta.properties.goal.properties.type.enum.includes("buyer_order_tracking"), false);
    return Response.json({ output_text: JSON.stringify({ understood: true, decision: { name: "reminders", args } }) });
  });
  const plan = await planner.plan(input);
  assert.equal(plan.purpose, "request_reminder");
  assert.equal(plan.confirmationProvided, false);
  await planner.plan({ ...input, body: WITHHELD_MESSAGE });
  assert.equal(mock.mock.callCount(), 1);
});

test("Native rejects unoffered, incomplete or altered decisions before dispatch", async t => {
  let decision: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ output_text: JSON.stringify({ understood: true, decision }) }));
  for (decision of [
    { name: "shop", args }, { name: "shown_photo", args }, { name: "reminders", args, extra: true },
    { name: "reminders", args: { purpose: "request_reminder" } },
    { name: "reminders", args: { ...args, confirmationProvided: true } },
    { name: "reminders", args: { ...args, confidence: 2 } },
    { name: "reminders", args: { ...args, requiredTools: ["list_seller_customers"] } },
    { name: "homes", args: { ...args, purpose: "change_home", openItem: "saved_home", extractedEntities: {} } },
  ]) await assert.rejects(async () => planner.plan(input), /Invalid Native/);
});

test("Native asks without acting when an unclear reply also names a task", async t => {
  const neoAsked = "Which request did you mean?";
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    assert.equal(JSON.parse(request.input[1].content).neoAsked, neoAsked);
    assert.ok(request.text.format.schema.required.includes("understood"));
    return Response.json({ output_text: JSON.stringify({ understood: false,
      decision: { name: "reminders", args: { ...args, clarificationQuestion: neoAsked } } }) });
  });
  const plan = await planner.plan({ ...input, body: "the second one", neoAsked });
  assert.equal(plan.unclear, true);
  assert.equal(plan.purpose, undefined);
  assert.equal(plan.action, "none");
  assert.deepEqual(plan.requiredTools, []);
  assert.equal(plan.clarificationQuestion, neoAsked);
});
