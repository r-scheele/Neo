import assert from "node:assert/strict";
import test from "node:test";
import { acceptableGreeting, composeGreetingReply, createOpenAiGreetingWriter, fallbackGreeting, greetingStyle, openAiGreetingPayload } from "../src/shared/conversation-greeting";

const noon = "2026-07-16T11:00:00.000Z"; // 12:00 in Lagos

test("greeting style mirrors how the customer opened", () => {
  assert.deepEqual(greetingStyle("Good evening, Neo", noon), { opener: "Good evening!", pidgin: false });
  assert.deepEqual(greetingStyle("morning", noon), { opener: "Morning!", pidgin: false });
  assert.deepEqual(greetingStyle("Heyyyyyy", noon), { opener: "Heyyy!", pidgin: false });
  assert.deepEqual(greetingStyle("helo", noon), { opener: "Hello!", pidgin: false });
  assert.deepEqual(greetingStyle("How you dey?", noon), { opener: "How far!", pidgin: true });
  assert.deepEqual(greetingStyle("Greetings", noon), { opener: "Hello!", pidgin: false });
  assert.deepEqual(greetingStyle("👋", noon), { opener: "Good afternoon!", pidgin: false });
});

test("fallback wording introduces Neo on first contact and varies on later greetings", () => {
  const base = { body: "Hi", now: noon, firstContact: false, activeWorkflow: false };
  assert.equal(fallbackGreeting({ ...base, firstContact: true, sequence: 1 }), "Hi! I’m Neo. Tell me what you need, and I’ll help you get it done.");
  const replies = [1, 2, 3].map((sequence) => fallbackGreeting({ ...base, sequence }));
  assert.equal(new Set(replies).size, 3);
  assert.equal(fallbackGreeting({ ...base, sequence: 4 }), replies[0]);
  assert.doesNotMatch(fallbackGreeting({ ...base, activeWorkflow: true, sequence: 1 }), /what do you need|help you with/i);
});

test("unusable model text is rejected", () => {
  assert.equal(acceptableGreeting("  Hey! What can I do for you?  "), "Hey! What can I do for you?");
  for (const value of ["", "   ", 42, undefined, "a".repeat(241), "One\nTwo\nThree", "Pay ₦5000 now", "Visit www.example.com", "**Hi**", "<b>Hi</b>"]) {
    assert.equal(acceptableGreeting(value), undefined, String(value));
  }
});

test("a failing or absent writer never fails the greeting", async () => {
  const input = { body: "Hello", now: noon, firstContact: false, activeWorkflow: false, sequence: 1 };
  assert.deepEqual(await composeGreetingReply(undefined, input), { body: "Hello! What can I help you with today?", source: "fallback" });
  assert.deepEqual(await composeGreetingReply(async () => { throw new Error("boom"); }, input), { body: "Hello! What can I help you with today?", source: "fallback" });
  assert.deepEqual(await composeGreetingReply(async () => "Hello! Wetin dey happen?", input), { body: "Hello! Wetin dey happen?", source: "model" });
});

test("the greeting prompt is bounded, strict and carries no customer data beyond the greeting", () => {
  const payload = openAiGreetingPayload("test-model", { body: `How far${"!".repeat(200)}`, now: noon, firstContact: true, activeWorkflow: false, sequence: 1 }) as {
    model: string; input: Array<{ role: string; content: string }>; text: { format: { strict: boolean; schema: { required: string[] } } };
  };
  assert.equal(payload.model, "test-model");
  assert.equal(payload.text.format.strict, true);
  assert.deepEqual(payload.text.format.schema.required, ["reply"]);
  assert.match(payload.input[0]!.content, /briefly say you are Neo/);
  const user = JSON.parse(payload.input[1]!.content) as { greeting: string; localTimeInNigeria: string };
  assert.equal(user.greeting.length, 80);
  assert.deepEqual(Object.keys(user), ["greeting", "localTimeInNigeria"]);
});

test("the OpenAI-compatible writer makes one bounded Responses call and returns the reply", async (t) => {
  const calls: Array<{ url: string; body: { model: string } }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: "resp_1", output_text: JSON.stringify({ reply: "How far! Wetin you need?" }) }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const writer = createOpenAiGreetingWriter({ apiKey: "test-key", model: "greeting-model", baseUrl: "https://llm.example.test/v1/" });
  const reply = await writer({ body: "How far", now: noon, firstContact: false, activeWorkflow: false, sequence: 2 });
  assert.equal(reply, "How far! Wetin you need?");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://llm.example.test/v1/responses");
  assert.equal(calls[0]!.body.model, "greeting-model");
});
