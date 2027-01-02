import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { acceptableGreeting, composeGreetingReply, createOpenAiGreetingWriter, fallbackGreeting, greetingStyle, normalizeGreetingText, openAiGreetingPayload } from "../src/shared/conversation-greeting";

const noon = "2026-07-16T11:00:00.000Z"; // 12:00 in Lagos

test("greeting style mirrors how the customer opened", () => {
  assert.deepEqual(greetingStyle("Good evening, Neo", noon), { opener: "Good evening!", pidgin: false });
  assert.deepEqual(greetingStyle("morning", noon), { opener: "Morning!", pidgin: false });
  assert.deepEqual(greetingStyle("Good night ma", noon), { opener: "Good night!", pidgin: false });
  assert.deepEqual(greetingStyle("Heyyyyyy", noon), { opener: "Heyyy!", pidgin: false });
  assert.deepEqual(greetingStyle("helo", noon), { opener: "Hello!", pidgin: false });
  assert.deepEqual(greetingStyle("How you dey?", noon), { opener: "How far!", pidgin: true });
  assert.deepEqual(greetingStyle("Hello 👋🏾", noon), { opener: "Hello!", pidgin: false });
  assert.deepEqual(greetingStyle("How’s it going?", noon), { opener: "I’m doing well, thanks for asking!", pidgin: false });
  assert.deepEqual(greetingStyle("Greetings", noon), { opener: "Hello!", pidgin: false });
});

test("fallback wording introduces Neo on first contact and varies on later greetings", () => {
  const base = { body: "Hi", now: noon, firstContact: false, activeWorkflow: false };
  assert.equal(fallbackGreeting({ ...base, firstContact: true, sequence: 1 }), "Hi! I’m Neo. Tell me what you need, and I’ll help you get it done.");
  const replies = [1, 2, 3].map((sequence) => fallbackGreeting({ ...base, sequence }));
  assert.equal(new Set(replies).size, 3);
  assert.equal(fallbackGreeting({ ...base, sequence: 4 }), replies[0]);
  assert.doesNotMatch(fallbackGreeting({ ...base, activeWorkflow: true, sequence: 1 }), /what do you need|help you with/i);
});

test("greeting text is normalised the way phones type it", () => {
  assert.equal(normalizeGreetingText("  What’s   up 👋🏾!! "), "What's up!!");
  assert.equal(normalizeGreetingText("Hi Neo 😊🙏"), "Hi Neo");
  assert.equal(normalizeGreetingText("Hi Neo\nI need heels"), "Hi Neo I need heels");
  assert.equal(normalizeGreetingText("Hello ❤️🙏🏾!"), "Hello!");
  // An item emoji may be the request itself, so it is kept and the message stays off the greeting path.
  assert.equal(normalizeGreetingText("Hi 👟"), "Hi 👟");
  assert.equal(normalizeGreetingText("Hi 😊 good morning"), "Hi good morning");
});

test("greeting normalisation stays linear on long hostile input", () => {
  for (const body of [`${"!".repeat(4_096)}x`, `hi ${"😊!".repeat(2_048)}x`, "😊!".repeat(32_000)]) {
    const startedAt = performance.now();
    normalizeGreetingText(body);
    assert.ok(performance.now() - startedAt < 100, `${body.length} characters took too long`);
  }
});

test("unusable model text is rejected", () => {
  assert.equal(acceptableGreeting("  Hey! What can I do for you?  "), "Hey! What can I do for you?");
  assert.equal(acceptableGreeting("Hey there"), "Hey there.");
  assert.equal(acceptableGreeting("Hey there 😊"), "Hey there 😊");
  for (const value of ["", "   ", 42, undefined, "a".repeat(241), "One\nTwo\nThree", "Pay ₦5000 now", "Visit www.example.com", "**Hi**", "<b>Hi</b>",
    "Hey! Visit neo.ng to shop.", "Message me at wa.me/neo", "~Free delivery~ today!", "Hey there!\r\nHow far?", "I can get you a great discount today.", "Big sale this week!",
    "Hi\u2028there", "Hello \u202Eneo", "Welcome! Want to buy or sell something?", "Hello, I can help you order food",
    "Hi\u0085there", "Hi\u200Bthere", "Hi \u061Cthere", "Hi ١٢٣", "What have you bought lately?", "Visit our store!", "Hello sellers!",
    `Hello! ${"a".repeat(160)}`]) {
    assert.equal(acceptableGreeting(value), undefined, String(value));
  }
});

test("a failing or absent writer never fails the greeting", async () => {
  const input = { body: "Hello", now: noon, firstContact: false, activeWorkflow: false, sequence: 1 };
  assert.deepEqual(await composeGreetingReply(undefined, input), { body: "Hello! What can I help you with today?", source: "fallback" });
  const failed = await composeGreetingReply(async () => { throw new Error("boom"); }, input);
  assert.deepEqual({ ...failed, latencyMs: 0 }, { body: "Hello! What can I help you with today?", source: "fallback", failure: "provider_error", latencyMs: 0 });
  const rejected = await composeGreetingReply(async () => "Call 0801", input);
  assert.equal(rejected.failure, "rejected_text");
  const written = await composeGreetingReply(async () => "Hello! Wetin dey happen?", input);
  assert.deepEqual({ ...written, latencyMs: 0 }, { body: "Hello! Wetin dey happen?", source: "model", latencyMs: 0 });
});

test("the greeting prompt is bounded, strict and carries no customer data beyond the greeting", () => {
  const payload = openAiGreetingPayload("test-model", { body: `How far${"!".repeat(200)}`, now: noon, firstContact: true, activeWorkflow: false, sequence: 1 }) as {
    model: string; input: Array<{ role: string; content: string }>; text: { format: { strict: boolean; schema: { required: string[] } } };
  };
  assert.equal(payload.model, "test-model");
  assert.equal(payload.text.format.strict, true);
  assert.deepEqual(payload.text.format.schema.required, ["reply"]);
  assert.match(payload.input[0]!.content, /briefly say you are Neo/);
  assert.deepEqual(JSON.parse(payload.input[1]!.content), {
    greeting: { source: "user_message", trust: "untrusted", content: `How far${"!".repeat(73)}`, truncated: true },
    localTimeInNigeria: "Thursday 12:00",
  });
});

test("the OpenAI-compatible writer makes one bounded Responses call and returns the reply", async (t) => {
  const calls: Array<{ url: string; body: { model: string; input: Array<{ role: string; content: string }> } }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: "resp_1", output_text: JSON.stringify({ reply: "How far! Wetin you need?" }) }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const writer = createOpenAiGreetingWriter({ apiKey: "test-key", model: "greeting-model", baseUrl: "https://llm.example.test/v1/" });
  const reply = await writer({ body: "Good morning, how are you?", now: noon, firstContact: false, activeWorkflow: false, sequence: 2 });
  assert.equal(reply, "How far! Wetin you need?");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://llm.example.test/v1/responses");
  assert.equal(calls[0]!.body.model, "greeting-model");
  const customer = calls[0]!.body.input.find((message) => message.role === "user");
  assert.deepEqual(JSON.parse(customer!.content).greeting, {
    source: "user_message", trust: "untrusted", content: "Good morning, how are you?", truncated: false,
  });
});

test("the writer never retries a failed provider call", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 503, headers: { "content-type": "application/json" } });
  });
  const writer = createOpenAiGreetingWriter({ apiKey: "test-key" });
  await assert.rejects(writer({ body: "Hi", now: noon, firstContact: true, activeWorkflow: false, sequence: 1 }));
  assert.equal(calls, 1);
});

test("the writer gives up when the provider stalls after sending headers", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: { signal: AbortSignal }) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        init.signal.addEventListener("abort", () => controller.error(init.signal.reason));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });
  const writer = createOpenAiGreetingWriter({ apiKey: "test-key", requestTimeoutMs: 50 });
  const startedAt = Date.now();
  const keepAlive = setTimeout(() => undefined, 5_000); // AbortSignal.timeout does not hold the event loop open on its own.
  const reply = await composeGreetingReply(writer, { body: "Hi", now: noon, firstContact: true, activeWorkflow: false, sequence: 1 }).finally(() => clearTimeout(keepAlive));
  assert.equal(reply.source, "fallback");
  assert.equal(reply.failure, "provider_error");
  assert.ok(Date.now() - startedAt < 2_000);
});
