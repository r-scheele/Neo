// A model gets the whole chat of the person it answers, and nobody else's.
import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, mock, test } from "node:test";
import { createOpenAiConversationPlanner, ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { HISTORY_TOKEN_CEILING, latestHistory, messageTokens, readConversationHistory, searchOlderHistory, withShorterTry, type FoundMessage } from "../../../whatsapp/neo-commerce/src/conversation-history";
import { createOpenAiAssistant, type AssistantTurnInput } from "../src/shared/assistant-turn";
import type { ConversationPlan, ConversationPlanner, ConversationPlannerInput } from "../src/shared/commerce-conversation-contracts";
import { checkClarificationQuestion, cleanPastMessage, createOpenAiConversationalReplyChecker, createOpenAiConversationalReplyWriter, openAiConversationalReplyCheckPayload, openAiConversationalReplyPayload, PLANNER_HISTORY_INSTRUCTION, type ConversationHistory, type ConversationalReplyContext } from "../src/shared/conversation-about-neo";
import { SEMANTIC_TURN_DELTA_VERSION } from "../src/shared/conversation-policy";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { modelTokens, overRequestCeiling } from "../src/shared/model-tokens";
import { WITHHELD_IDENTITY_MESSAGE, WITHHELD_MESSAGE } from "../src/shared/secret-redaction";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });
let phones = 0;
const person = () => "+23480111197" + String(phones++).padStart(2, "0");

/** One turn of ordinary talk. `assistant` and `writer` stand in for the two models that can answer it. */
async function say(phone: string, body: string, options: { assistant?: (turn: AssistantTurnInput) => void | "fails" | Promise<void>; writer?: (input: ConversationalReplyContext, signal?: AbortSignal) => void | Promise<string>; planner?: (input: ConversationPlannerInput) => void | Partial<ConversationPlan>; check?: (input: Parameters<NonNullable<ConversationPlanner["checkReply"]>>[0]) => void; greeter?: () => void; planMs?: number; never?: boolean; unwritten?: boolean } = {}) {
  const eventId = randomUUID();
  const planner: ConversationPlanner = { ...mockConversationPlanner,
    plan: async input => {
      const chosen = options.planner?.(input);
      if (options.planMs) await new Promise(done => setTimeout(done, options.planMs).unref());
      return { ...(mockConversationPlanner.plan(input) as ConversationPlan), intent: "unknown", conversationalAct: "chat", needsClarification: false, ...chosen };
    },
    greet: options.greeter && (async () => { options.greeter!(); return "Hello! Wetin you need today?"; }),
    assist: options.writer && !options.assistant ? undefined : async turn => {
      if (options.never) return new Promise(() => {});
      if (await options.assistant?.(turn) === "fails") return undefined;
      return { reply: "Alright.", toolsUsed: [], sourceUrls: [], latencyMs: 1 };
    },
    converse: options.unwritten ? undefined : async (input, signal) => { if (options.never) return new Promise(() => {}); return await options.writer?.(input, signal) ?? "I hear you."; }, checkReply: async input => { options.check?.(input); return { grounded: true, violations: [] }; },
  };
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: alertRoute, body, rawPayload: {}, messageType: "text" },
    conversationPlanner: planner, assistantToolsEnabled: true, identityHashSecret: "test-only-replay-key-of-enough-length",
  });
  const [decision] = await db.query<{ trace: string }>("SELECT tool_results_json AS trace FROM conversation_decisions WHERE message_event_id = $1", [result.message.id]);
  return { session: result.session.id, message: result.message.id, text: result.outboundMessage?.body ?? "", trace: JSON.parse(decision.trace) as { history?: Record<string, unknown>; assistant?: { failed?: boolean }; conversationalReply?: { firstTry?: { failure?: string } } } };
}
/** Fills a chat without running turns: one message from the person and one from Neo for each pair. */
const fill = (session: string, pairs: number, words: (index: number) => string, at: (index: number) => string) => db.execute(
  `INSERT INTO message_events (id, chat_session_id, provider, direction, provider_message_id, message_type, body, created_at)
   SELECT r.id, $1, 'mock', r.direction, r.id, 'text', r.body, r.at FROM json_to_recordset($2::json) AS r(id text, direction text, body text, at text)`,
  [session, JSON.stringify(Array.from({ length: pairs * 2 }, (_, index) => ({ id: randomUUID(), direction: index % 2 ? "outbound" : "inbound", body: words(index), at: at(index) })))]);
/** Moves a chat and its owner's account back in time, so later messages can be filled in after it. */
const backdate = async (phone: string, session: string) => {
  const earlier = (column: string) => `to_char((${column}::timestamptz - interval '10 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  await db.execute(`UPDATE message_events SET created_at = ${earlier("created_at")} WHERE chat_session_id = $1`, [session]);
  await db.execute(`UPDATE users SET created_at = ${earlier("created_at::text")} WHERE phone_number = $1`, [phone]);
  await db.execute(`UPDATE chat_sessions SET started_at = ${earlier("started_at")} WHERE id = $1`, [session]);
};
const daysAgo = (days: number, step = 0) => new Date(Date.now() - days * 86_400_000 + step * 1_000).toISOString();

test("a detail said once, in any wording, still reaches the model after many other messages", async () => {
  const phone = person(), other = person();
  await say(other, "I am Bolanle, I stay for Ibadan");
  const said = ["I am Ahmad by the way", "I am looking for a laptop", "my pikin dey wear size 32 o", `the sofa must fit a wall of 212cm ${"and it should be easy to clean ".repeat(14)}and never leather`];
  let session = "";
  for (const words of said) session = (await say(phone, words)).session;
  await backdate(phone, session);
  await fill(session, 200, index => `Something else ${index}`, index => daysAgo(0, -1000 + index));
  let given: AssistantTurnInput | undefined;
  const turn = await say(phone, "What's my name?", { assistant: seen => { given = seen; } });
  const texts = given!.history!.recent.map(({ text }) => text);
  for (const words of said) assert.ok(texts.includes(words.trim()), words.slice(0, 40));
  assert.equal(texts.length, said.length * 2 + 400);
  assert.ok(texts.indexOf("Something else 0") < texts.indexOf("Something else 399"), "oldest first");
  assert.ok(!texts.some(text => text.includes("Bolanle")), "another person's words");
  // The record keeps the size and the reading time, never the words.
  assert.deepEqual(Object.keys(turn.trace.history!).sort(), ["messages", "readMs", "tokens"]);
  assert.equal(turn.trace.history!.messages, 408);
  assert.doesNotMatch(JSON.stringify(turn.trace), /Ahmad|pikin/);
});

test("age does not hide what was said, and an earlier account's messages on the same number stay hidden", async () => {
  const phone = person();
  const { session } = await say(phone, "Hello");
  await db.execute("UPDATE users SET created_at = $2 WHERE phone_number = $1", [phone, daysAgo(400)]);
  await fill(session, 1, () => "We dey save for a wedding in Jos", () => daysAgo(300));
  await fill(session, 1, () => "Words of whoever had this number before", () => daysAgo(500));
  const texts = (await readConversationHistory(db, session, phone))!.recent.map(({ text }) => text);
  assert.ok(texts.includes("We dey save for a wedding in Jos"));
  assert.ok(!texts.some(text => text.includes("had this number before")));
  // The chat is read only for the person it belongs to, and only while their account is active.
  assert.equal(await readConversationHistory(db, session, person()), undefined);
  await db.execute("UPDATE users SET identity_state = 'erased' WHERE phone_number = $1", [phone]);
  assert.equal(await readConversationHistory(db, session, phone), undefined);
});

test("a chat larger than one model call keeps its newest part, and says that older messages were left out", async () => {
  const phone = person();
  const { session } = await say(phone, "Hello");
  await db.execute("UPDATE users SET created_at = $2 WHERE phone_number = $1", [phone, daysAgo(30)]);
  await fill(session, 650, index => `Line ${index}`, index => daysAgo(20, index));
  const warn = mock.method(console, "warn", () => {});
  const whole = (await readConversationHistory(db, session, phone))!;
  assert.equal(whole.recent.length, 1_302);
  assert.equal(whole.olderLeftOut, undefined);
  assert.equal(new Set(whole.recent.map(({ text }) => text)).size, 1_302, "nothing twice where two pages meet");
  assert.equal(warn.mock.callCount(), 0);
  const part = (await readConversationHistory(db, session, phone, 1_000))!;
  assert.equal(part.olderLeftOut, true);
  assert.deepEqual(part.recent, whole.recent.slice(-part.recent.length));
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /1000-token ceiling; \d+ newest/);
  assert.doesNotMatch(String(warn.mock.calls[0]!.arguments[0]), /Line/);
  warn.mock.restore();
});

test("a model that fails on a long chat is followed by a shorter try, so the person still gets an answer", async () => {
  const phone = person();
  const { session } = await say(phone, "Hello");
  await backdate(phone, session);
  await fill(session, 60, index => `Line ${index}`, index => daysAgo(0, -1000 + index));
  const given: number[] = [];
  const late = await say(phone, "How you see am?", { assistant: () => "fails", writer: input => { given.push(input.history!.recent.length); assert.equal(input.history!.olderLeftOut, true); } });
  assert.equal(late.text, "I hear you.");
  assert.deepEqual(given, [30]);
  // The record shows what was read, what the second try got, and what the first one cost.
  assert.equal(late.trace.history!.messages, 122);
  assert.equal((late.trace.history!.retry as { messages: number }).messages, 30);
  assert.equal(late.trace.assistant?.failed, true);
  // Without the assistant the writer gets the whole chat first.
  const tries: number[] = [];
  const again = await say(phone, "And now?", { writer: input => { tries.push(input.history!.recent.length); if (tries.length === 1) throw new Error("too slow"); } });
  assert.equal(again.text, "I hear you.");
  assert.ok(tries[0]! > 100, String(tries[0]));
  assert.equal(tries[1], 30);
  assert.ok((again.trace.history!.messages as number) > 100);
  assert.equal((again.trace.history!.retry as { messages: number }).messages, 30);
  assert.equal(again.trace.conversationalReply?.firstTry?.failure, "provider_error");
});

/** Stores messages at chosen moments with chosen ids, as two workers could. */
const store = (session: string, rows: { id?: string; from: "inbound" | "outbound"; body: string; at: string }[]) => Promise.all(rows.map(row => { const id = row.id ?? randomUUID(); return db.execute(
  `INSERT INTO message_events (id, chat_session_id, provider, direction, provider_message_id, message_type, body, created_at) VALUES ($1, $2, 'mock', $3, $1, 'text', $4, $5)`,
  [id, session, row.from, row.body, row.at]); }));
const textsOf = async (session: string, phone: string) => (await readConversationHistory(db, session, phone))!.recent.map(({ text }) => text);

test("words left seconds before this account was made stay hidden, and the first message of a new chat is kept", async () => {
  const phone = person();
  const { session } = await say(phone, "I am Ahmad by the way");
  assert.ok((await textsOf(session, phone)).includes("I am Ahmad by the way"), "the first message is stamped before the account row");
  const made = Date.now() - 86_400_000;
  await db.execute("UPDATE users SET created_at = $2 WHERE phone_number = $1", [phone, new Date(made).toISOString()]);
  await store(session, [{ from: "inbound", body: "Words of whoever had this number before", at: new Date(made - 30_000).toISOString() }, { from: "inbound", body: "My own words", at: new Date(made + 1_000).toISOString() }]);
  for (const started of [made - 90_000, made - 45_000, made - 30_000]) {
    await db.execute("UPDATE chat_sessions SET started_at = $2 WHERE id = $1", [session, new Date(started).toISOString()]);
    const texts = await textsOf(session, phone);
    assert.ok(!texts.some(text => text.includes("had this number before")));
    assert.ok(texts.includes("My own words"));
  }
});

for (const withheld of [WITHHELD_MESSAGE, WITHHELD_IDENTITY_MESSAGE]) test(`no reply of the same moment as “${withheld.slice(0, 40)}…” is read, whatever the ids`, async () => {
  const phone = person();
  const { session } = await say(phone, "Hello");
  await db.execute("UPDATE users SET created_at = $2 WHERE phone_number = $1", [phone, daysAgo(2)]);
  const at = daysAgo(1), key = randomUUID().slice(0, 30);
  await store(session, [{ id: `${key}-2`, from: "inbound", body: "An ordinary question", at }, { id: `${key}-5`, from: "inbound", body: withheld, at },
    { id: `${key}-4`, from: "outbound", body: "Reply to the withheld message", at }]);
  const texts = await textsOf(session, phone);
  assert.ok(texts.includes("An ordinary question"));
  assert.ok(!texts.some(text => text === withheld || text.includes("withheld message")));
});

test("a saved-preference command never comes back from the chat, and the rest of its message does", async () => {
  const phone = person();
  const { session } = await say(phone, "Hello");
  await db.execute("UPDATE users SET created_at = $2 WHERE phone_number = $1", [phone, daysAgo(2)]);
  await store(session, [{ from: "inbound", body: "Remember my reply length: brief", at: daysAgo(1) }, { from: "outbound", body: "I’ll keep replies brief for 90 days.", at: daysAgo(1) },
    { from: "inbound", body: "Forget my reply length", at: daysAgo(1, 9) },
    { from: "inbound", body: "Remember my reply language: Pidgin, and I wear size 43", at: daysAgo(1, 10) }]);
  await fill(session, 20, index => `Something else ${index}`, index => daysAgo(0, -1000 + index));
  const texts = await textsOf(session, phone);
  assert.ok(texts.includes("I wear size 43"), texts.slice(0, 5).join(" | "));
  assert.ok(!texts.some(text => /reply l|brief/i.test(text)), texts.slice(0, 5).join(" | "));
});

test("a second try is short even when its messages are long", () => {
  const long = latestHistory({ recent: Array.from({ length: 30 }, () => ({ from: "person" as const, text: "word ".repeat(800) })) })!;
  assert.equal(long.recent.length, 12);
  assert.equal(long.olderLeftOut, true);
  assert.equal(latestHistory({ recent: [{ from: "person", text: "Hi" }] }), undefined);
});

test("links, keys and long numbers late in an old message reach no model, and no provider is asked to keep the chat", async () => {
  const start = "I need a sofa for the sitting room, it should be easy to clean. ".repeat(6);
  const hidden = ["sk-test-abcdefghijkl", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123", "npm_abcdefghijklmnopqrstuvwxyzabcdefghij", "b7Qk29ZtLw81XcVn03RmPs", "3f2b8c1e-9a4d-4e7f-8b21-5c6d7e8f9a0b", "ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEFAB", "https://neo.example/pay/secret-page", "shop.example/reset?code=abc", "shop.example#reset-token=example", "shop.example:8443/reset-page", "shop.example:9443", "0803-111-2233"];
  const history = { recent: [{ from: "person" as const, text: `${start}${hidden.join(" , ")} and I like jumia.com and risk-taking-adventures and SK-II-facial-oil and come by saturday.2:30pm for the samsung-galaxy-s23-ultra-256gb` }] };
  let sent: any;
  await createOpenAiAssistant({ apiKey: "test", model: "m", baseUrl: "https://model.example", fetch: (async (_url: unknown, init: RequestInit) => { sent = JSON.parse(String(init.body)); return new Response("{}", { status: 500 }); }) as typeof fetch })({ message: "And now?", history, tools: [], now: new Date().toISOString() });
  const input = { kind: "chat" as const, body: "And now?", capabilities: [], history };
  for (const payload of [sent, openAiConversationalReplyPayload("m", input), openAiConversationalReplyCheckPayload("m", { ...input, reply: "Alright." })]) {
    const text = JSON.stringify(payload);
    for (const value of hidden) assert.ok(!text.includes(value), value);
    for (const value of ["jumia.com", "risk-taking-adventures", "SK-II-facial-oil", "saturday.2:30pm", "samsung-galaxy-s23-ultra-256gb", "easy to clean"]) assert.ok(text.includes(value), value);
    assert.equal(payload.store, false);
  }
});

test("whatever is slow, the message ends inside the 30 seconds before another worker may take it, and the person gets an answer", async () => {
  const timed = async (options: Parameters<typeof say>[2]) => {
    const phone = person();
    const { session } = await say(phone, "Hello");
    await backdate(phone, session);
    await fill(session, 60, index => `Line ${index}`, index => daysAgo(0, -1000 + index));
    const startedAt = Date.now();
    const turn = await say(phone, "How you see am?", options);
    return { ...turn, ms: Date.now() - startedAt };
  };
  let tries = 0;
  const [nothingAnswers, planHangs, writerHangs] = await Promise.all([
    timed({ planMs: 9_000, never: true }),
    timed({ planMs: 60_000, assistant: () => {} }),
    // Without the assistant, the first try with the whole chat leaves time for the shorter one.
    timed({ planMs: 9_500, writer: () => { tries += 1; return tries === 1 ? new Promise(() => {}) : Promise.resolve("I hear you."); } }),
  ]);
  for (const turn of [nothingAnswers, planHangs, writerHangs]) { assert.ok(turn.text); assert.ok(turn.ms < 28_000, `${turn.ms} ms`); }
  assert.equal(nothingAnswers.trace.assistant?.failed, true);
  assert.equal(planHangs.text, "Alright.");
  assert.equal(writerHangs.text, "I hear you.");
  assert.equal(tries, 2);
});

test("a plan that has run out of time is not retried", async (t) => {
  let calls = 0;
  const stop = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => { init.signal?.throwIfAborted(); calls += 1; stop.abort(); return new Response("{}", { status: 503, headers: { "retry-after": "0" } }); });
  const planner = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid" });
  await assert.rejects(async () => planner.plan({ body: "Any trainers?", messageType: "text" }, stop.signal));
  assert.equal(calls, 1);
});

test("a call nobody waits for any more is stopped", async (t) => {
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => { signals.push(init.signal!); return new Promise(() => {}); });
  const config = { apiKey: "test", model: "m", baseUrl: "https://model.invalid" };
  const checked = await checkClarificationQuestion(createOpenAiConversationalReplyChecker(config), { body: "Find me shoes", question: "What size do you wear?", capabilities: [] }, 50);
  assert.equal(checked.failure, "check_error");
  assert.deepEqual(signals.map(({ aborted }) => aborted), [true]);
});

test("the shorter try can be stopped like the first one", async () => {
  const phone = person();
  const { session } = await say(phone, "Hello");
  await backdate(phone, session);
  await fill(session, 60, index => `Line ${index}`, index => daysAgo(0, -1000 + index));
  const signals: (AbortSignal | undefined)[] = [];
  await say(phone, "How you see am?", { writer: (_input, signal) => { signals.push(signal); return signals.length === 1 ? Promise.reject(new Error("down")) : Promise.resolve("I hear you."); } });
  assert.deepEqual(signals.map((signal) => signal?.aborted), [true, true]);
});

test("the record claims a second try only when a model was asked", async () => {
  const phone = person();
  const { session } = await say(phone, "Hello");
  await backdate(phone, session);
  await fill(session, 60, index => `Line ${index}`, index => daysAgo(0, -1000 + index));
  const turn = await say(phone, "How you see am?", { assistant: () => "fails", unwritten: true });
  assert.equal(turn.trace.history!.messages, 122);
  assert.equal(turn.trace.history!.retry, undefined);
});

test("with the fullest chat that is read, every finished request stays under 200,000 tokens, and a larger one is not sent", async (t) => {
  let seed = 1098;
  const letter = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return "ZQJXVKWYzqjxvkwy"[(seed >>> 16) % 16]; };
  const chats = { gibberish: Array.from({ length: 2_048 }, letter).join(""), ordinary: "I dey find two bedroom flat for Lekki, e go better if e get parking and light no dey too bad.", short: "ok" };
  const sent: { input: unknown[] }[] = [];
  const capture = (async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    // Every step of the assistant asks for the largest tool result, so its last request is the largest one a turn can make.
    return Response.json({ output: [{ type: "function_call", name: "web_search", call_id: String(sent.length), arguments: '{"query":"sofa"}' }] });
  }) as typeof fetch;
  t.mock.method(globalThis, "fetch", capture);
  // Counted from the words themselves, as a model gets them, not from the request's own encoding.
  const words = (value: unknown): string[] => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.entries(value).flatMap(([key, inner]) => [key, ...words(inner)]) : [String(value)];
  const size = (payload: unknown) => words(payload).reduce((sum, text) => sum + modelTokens(text), 0);
  const config = { apiKey: "test", model: "m", baseUrl: "https://model.example" };
  const assistant = createOpenAiAssistant({ ...config, fetch: capture });
  const tools: AssistantTurnInput["tools"] = [{ name: "web_search", web: true, description: "Search", argument: { name: "query", description: "q" }, run: async () => ({ output: { results: Array.from({ length: 3 }, () => ({ extract: "word ".repeat(400) })) } }) }];
  const now = new Date().toISOString(), message = "word ".repeat(800);
  for (const [name, text] of Object.entries(chats)) {
    const recent = Array.from({ length: Math.floor(HISTORY_TOKEN_CEILING / messageTokens(text)) }, () => ({ from: "person" as const, text }));
    const input = { kind: "chat" as const, body: message, capabilities: [], history: { recent } };
    const ask = async (history: typeof recent) => {
      await assistant({ message, history: { recent: history }, tools, now });
      await createOpenAiConversationalReplyWriter(config)({ ...input, history: { recent: history } }).catch(() => {});
      await createOpenAiConversationalReplyChecker(config)({ ...input, history: { recent: history }, reply: "word ".repeat(300) }).catch(() => {});
      await Promise.resolve(createOpenAiConversationPlanner({ ...config, maximumAttempts: 1 }).plan({ body: message, messageType: "text", history: { recent: history } })).catch(() => {});
    };
    await ask(recent);
    assert.equal(sent.length, 7, name);
    for (const payload of sent.splice(0)) assert.ok(size(payload) > 120_000 && size(payload) < 200_000, `${name} ${size(payload)}`);
    await ask([...recent, ...recent]);
    assert.equal(sent.length, 0, name);
  }
  // Counted as the model reads it, not as it is written inside a request, and with room for a photo.
  assert.equal(modelTokens("<|endoftext|>") > 1, true, "a control token typed by a person is ordinary text");
  const request = (content: string) => JSON.stringify({ model: "m", input: [{ role: "user", content }] });
  assert.equal(overRequestCeiling(request("\rr ".repeat(70_000))), true);
  assert.equal(overRequestCeiling(request("word ".repeat(195_000))), false);
  assert.equal(overRequestCeiling(request("word ".repeat(195_000)), 10_000), true);
});

test("when earlier work has used up the time, no model is asked to plan or write, and the person still gets an answer", async (t) => {
  const phone = person();
  await say(phone, "Hello");
  const now = performance.now.bind(performance);
  // The turn reads the clock once as it starts.
  const mock = t.mock.method(performance, "now", now);
  mock.mock.mockImplementationOnce(() => now() - 30_000);
  let asked = 0;
  const turn = await say(phone, "How you see am?", { planner: () => { asked += 1; }, assistant: () => { asked += 1; }, writer: () => { asked += 1; } });
  assert.equal(asked, 0);
  assert.ok(turn.text);
  mock.mock.mockImplementationOnce(() => now() - 30_000);
  const greeted = await say(phone, "Hello", { greeter: () => { asked += 1; } });
  assert.equal(asked, 0);
  assert.ok(greeted.text);
  await say(phone, "Hello", { greeter: () => { asked += 1; } });
  assert.equal(asked, 1, "with time left, the greeting is written by the model");
});

test("the planner gets the same chat, a shorter one when it fails, and the chat is not copied into the record", async () => {
  const phone = person();
  const { session } = await say(phone, "my pikin dey wear size 32 o");
  await backdate(phone, session);
  await fill(session, 60, index => `Line ${index}`, index => daysAgo(0, -1000 + index));
  const given: (ConversationHistory | undefined)[] = [];
  const turn = await say(phone, "Any trainers wey go fit am?", { planner: input => { given.push(input.history); if (given.length === 1) throw new Error("too slow"); } });
  assert.equal(given[0]!.recent[0]!.text, "my pikin dey wear size 32 o");
  assert.equal(given[0]!.recent.length, 122);
  assert.deepEqual([given[1]!.recent.length, given[1]!.olderLeftOut], [30, true]);
  assert.equal(given.length, 2);
  assert.equal(turn.trace.history!.messages, 122);
  assert.equal(turn.trace.history!.shorterPlan, true);
  const [stored] = await db.query<{ copies: string }>("SELECT count(*) AS copies FROM conversation_replay_envelopes e WHERE e.message_event_id = $1 AND e::text LIKE '%Line 5%'", [turn.message]);
  assert.equal(Number(stored!.copies), 0);
  // A chat short enough to be whole gets no second try, and a first message has no history.
  const newcomer = person(); let calls = 0;
  await say(newcomer, "Hello there my friend", { planner: input => { calls += 1; assert.equal(input.history, undefined); throw new Error("down"); } });
  assert.equal(calls, 1);
});

test("a planner question is checked against the same chat, and never repeats a number, price or offer from it", async () => {
  const phone = person();
  const { session } = await say(phone, "I dey find shoe for my brother Tunde");
  await backdate(phone, session);
  await fill(session, 60, index => `Line ${index}`, index => daysAgo(0, -1000 + index));
  const checked: (ConversationHistory | undefined)[] = [];
  const turn = await say(phone, "Find am now", { writer: () => {}, check: input => { if (input.kind === "clarification") checked.push(input.history); },
    planner: () => ({ intent: "buyer_discovery", roleContext: "buyer", confidence: 0.5, conversationalAct: "none", needsClarification: true, clarificationQuestion: "Which type of shoe does Tunde like?", missingInformation: ["type"] }) });
  assert.match(turn.text, /Which type of shoe does Tunde like\?/);
  assert.equal(checked[0]!.recent[0]!.text, "I dey find shoe for my brother Tunde");
  // An old number, a corrected one and a refused offer are not what the person means now, even when the check would let them pass.
  const history = { recent: ["My child wears size 32", "My old budget was ₦5000", "Correction, size 34", "I do not need free delivery"].map(text => ({ from: "person" as const, text })) };
  for (const question of ["Is your budget ₦32?", "Still size 32?", "Do you want free delivery?"])
    assert.equal((await checkClarificationQuestion(async () => ({ grounded: true, violations: [] }), { body: "Which shoes fit my child?", history, question, capabilities: [] })).approved, false, question);
});

test("an older or quoted request for a person opens no staff case, and the same words sent now do", async () => {
  const words = "Could this be taken over from here?";
  const escalation: Partial<ConversationPlan> = { conversationalAct: "none", action: "none", requiresConfirmation: false, intents: [{ type: "human_support_request", confidence: 1 }], requiredTools: ["request_human_support"],
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["request_support"], goal: { operation: "start", type: "human_support_escalation" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" } };
  const phone = person();
  const { session } = await say(phone, `My friend wrote "${words}"`);
  const cases = async () => (await db.query("SELECT 1 FROM support_cases WHERE chat_session_id = $1", [session])).length;
  // A planner that mistakes words from the chat for a request.
  const planner = (input: ConversationPlannerInput) => `${input.body} ${input.history?.recent.map(({ text }) => text).join(" ")}`.includes(words) ? escalation : undefined;
  const turn = await say(phone, "Have any trainers?", { planner });
  assert.equal(await cases(), 0);
  assert.equal(turn.text, "Alright.");
  await say(phone, words, { planner });
  assert.equal(await cases(), 1);
});

test("time spent reading the chat counts, so no plan starts after the turn's time", async (t) => {
  const phone = person();
  await say(phone, "Hello");
  const now = performance.now.bind(performance); let late = 0, asked = 0;
  t.mock.method(performance, "now", () => now() + late);
  const query = db.query.bind(db);
  t.mock.method(db, "query", (async (sql: string, values?: unknown[]) => { const rows = await query(sql, values as never); if (sql.includes("body IS NOT NULL AND (created_at, id) <")) late = 30_000; return rows; }) as never);
  const turn = await say(phone, "How you see am?", { planner: () => { asked += 1; }, assistant: () => { asked += 1; }, writer: () => { asked += 1; } });
  assert.equal(late, 30_000);
  assert.equal(asked, 0);
  assert.ok(turn.text);
});

test("the planner request puts the chat first, masks it, and says it is not what to act on", async (t) => {
  const sent: { store: boolean; input: { role: string; content: string }[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response("{}", { status: 400 }); });
  const planner = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const recent = [{ from: "person" as const, text: "call me on 08012345678, size 32" }, { from: "neo" as const, text: "Alright." }];
  await assert.rejects(async () => planner.plan({ body: "Any trainers?", messageType: "text", history: { recent } }));
  await assert.rejects(async () => planner.plan({ body: "Any trainers?", messageType: "text" }));
  const [withChat, without] = sent.map(({ input }) => ({ system: input[0]!.content, user: input[1]!.content }));
  assert.ok(withChat!.user.startsWith('{"history":[{"from":"person","text":"call me on [number], size 32"}'));
  assert.ok(withChat!.system.startsWith(without!.system) && withChat!.system.endsWith(PLANNER_HISTORY_INSTRUCTION));
  assert.equal("history" in JSON.parse(without!.user), false);
  assert.ok(sent.every(({ store }) => store === false));
});

test("a slow whole-chat plan is joined by a shorter one, and both end in the time one plan has", async () => {
  const recent = Array.from({ length: 40 }, () => ({ from: "person" as const, text: "x" }));
  const wait = (ms: number, value: string) => new Promise<string>((resolve) => { setTimeout(() => resolve(value), ms).unref(); });
  const sizes: number[] = [];
  const by = (whole: () => Promise<string>, short: () => Promise<string>) => async (history?: ConversationHistory) => { sizes.push(history!.recent.length); return history!.recent.length === 40 ? whole() : short(); };
  assert.equal(await withShorterTry({ recent }, by(() => wait(1, "whole"), () => wait(1, "short")), 400, 200), "whole");
  assert.deepEqual(sizes.splice(0), [40]);
  assert.equal(await withShorterTry({ recent }, by(() => wait(5_000, "whole"), () => wait(1, "short")), 400, 20), "short");
  assert.equal(await withShorterTry({ recent }, by(() => wait(60, "whole"), () => Promise.reject(new Error("down"))), 400, 20), "whole");
  await assert.rejects(withShorterTry({ recent }, by(() => Promise.reject(new Error("down")), () => Promise.reject(new Error("down"))), 400, 20));
  const startedAt = performance.now();
  await assert.rejects(withShorterTry({ recent }, by(() => wait(5_000, "whole"), () => wait(5_000, "short")), 60, 20), /deadline/);
  assert.ok(performance.now() - startedAt < 2_000);
  // A chat sent whole is held to the same time, and a call nobody waits for any more is stopped.
  const signals: AbortSignal[] = [];
  await assert.rejects(withShorterTry({ recent: recent.slice(0, 3) }, async (_chat, signal) => { signals.push(signal); return wait(5_000, "late"); }, 20), /deadline/);
  assert.equal(await withShorterTry({ recent }, async (chat, signal) => { signals.push(signal); return wait(chat!.recent.length === 40 ? 5_000 : 1, "done"); }, 400, 20), "done");
  assert.deepEqual(signals.map(({ aborted }) => aborted), [true, true, true]);
});

test("a detail from before the part that fits, corrected later, can still be searched for, and only by its owner", async (t) => {
  const phone = person(), other = person();
  const { session } = await say(phone, "Hello");
  const { session: otherSession } = await say(other, "my pikin dey wear size 45");
  await backdate(phone, session);
  const old = (minute: number) => daysAgo(9, minute * 60);
  await store(session, [
    { from: "inbound", body: "my pikin dey wear size 32 o", at: old(1) },
    { from: "inbound", body: "How much be rice?", at: old(2) },
    { from: "inbound", body: "sorry o, im leg don grow, na size 34 now", at: old(3) },
    { from: "inbound", body: "my guy for Ibadan na Tunde", at: old(4) },
    { from: "inbound", body: "I mean Sunday, no be Tunde", at: old(5) },
    { from: "inbound", body: WITHHELD_MESSAGE, at: old(6) }, { from: "outbound", body: "I hid that message about size 99", at: old(6) },
    { from: "inbound", body: "Remember my reply length: brief", at: old(7) }, { from: "outbound", body: "Saved: brief size", at: old(7) },
    { from: "inbound", body: "my size 08031112233 for call", at: old(8) },
  ]);
  // About 250,000 tokens of later talk, so none of that fits in one model call.
  await fill(session, 50, index => `Other talk ${index} ${"long story ".repeat(1_250)}`, index => daysAgo(0, -1000 + index));
  t.mock.method(console, "warn", () => {});
  const ask = async (who: string, query: string) => {
    let found: FoundMessage[] | undefined, seen: AssistantTurnInput | undefined;
    await say(who, "Which size my pikin dey wear sef?", { assistant: async turn => { seen = turn; found = ((await turn.tools.find(({ name }) => name === "search_older_messages")?.run(query))?.output as { messages: FoundMessage[] } | undefined)?.messages; } });
    return { found, seen: seen! };
  };
  const { found, seen } = await ask(phone, "size leg shoe pikin 08031112233 brief");
  assert.equal(seen.history!.olderLeftOut, true);
  assert.doesNotMatch(JSON.stringify(seen.history!.recent), /size 3[24]/, "it is really beyond the part that was sent");
  const at = (text: string) => found!.find(message => message.text.includes(text))!.at;
  assert.ok(at("size 34") > at("size 32"), "the correction can be told from the first answer by its time");
  assert.doesNotMatch(JSON.stringify(found), /size 99|size 45|brief|0803|REDACTED/, "hidden messages, their replies, masked numbers and other people's words stay out");
  assert.ok(found!.some(({ text }) => text === "my size [number] for call"));
  // A correction that repeats none of the words asked for comes along, because it was said right after.
  const friend = (await ask(phone, "guy Ibadan friend")).found!;
  assert.deepEqual(friend[0]!.next!.map(({ text }) => text)[0], "I mean Sunday, no be Tunde");
  // Words that are in no message, and characters that mean something to a search, find nothing and break nothing.
  assert.deepEqual((await ask(phone, "%_'\\ | & .*")).found, []);
  // A chat that was sent whole needs no search, so the other person is not offered one.
  const control = await ask(other, "size");
  assert.equal(control.found, undefined);
  assert.doesNotMatch(JSON.stringify(control.seen.history), /size 3[24]/);
  // Asking for this chat with someone else's number, for their chat with this one, or after the account is closed, returns nothing.
  const when = seen.history!.olderThan!, search = (chat: string, who: string) => searchOlderHistory(db, chat, who, when, "size", cleanPastMessage);
  assert.ok((await search(session, phone)).length > 0);
  assert.deepEqual(await search(session, other), []);
  assert.deepEqual(await search(otherSession, phone), []);
  await db.execute("UPDATE users SET identity_state = 'erased' WHERE phone_number = $1", [phone]);
  assert.deepEqual(await search(session, phone), []);
});

test("what a search returns is small, rare words first, and where the search starts never reaches the model", async () => {
  const phone = person();
  const { session } = await say(phone, "Hello");
  await backdate(phone, session);
  await store(session, [{ from: "inbound", body: "The groundnut one dey worry my mama", at: daysAgo(9) }]);
  await fill(session, 300, index => `price of rice ${index} ${"and more ".repeat(100)}`, index => daysAgo(5, index));
  const found = await searchOlderHistory(db, session, phone, daysAgo(1), "price rice groundnut", cleanPastMessage);
  assert.match(found[0]!.text, /groundnut/);
  assert.ok(found.length > 1 && found.length <= 20);
  assert.ok(modelTokens(JSON.stringify(found)) < 6_000, String(modelTokens(JSON.stringify(found))));
  const payload = openAiConversationalReplyPayload("m", { kind: "chat", body: "And now?", capabilities: [], history: { recent: [{ from: "person", text: "Hi" }], olderLeftOut: true, olderThan: "2026-01-02T03:04:05.678Z" } });
  assert.doesNotMatch(JSON.stringify(payload), /2026-01-02T03/);
});
