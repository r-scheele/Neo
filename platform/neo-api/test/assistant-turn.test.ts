import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createOpenAiAssistant, reviewAssistantReply, type AssistantTool } from "../src/shared/assistant-turn";

/** The text that is sent, or nothing when it is refused. */
const acceptableAssistantReply = (value: string, sourceUrls: ReadonlySet<string>) => { const review = reviewAssistantReply(value, sourceUrls); return "text" in review ? review.text : undefined; };

type Body = { input: Array<Record<string, unknown>>; tools: Array<{ name: string }>; tool_choice: string; store: boolean };

const call = (name: string, id: string, args: Record<string, string> = {}) => ({ type: "function_call", name, call_id: id, arguments: JSON.stringify(args) });
const say = (text: string) => ({ type: "message", content: [{ type: "output_text", text }] });

function model(steps: unknown[][], seen: Body[]): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)) as Body);
    return new Response(JSON.stringify({ output: steps[seen.length - 1] ?? [] }), { status: 200 });
  }) as typeof fetch;
}

const run = (fetch: typeof globalThis.fetch, tools: AssistantTool[]) => createOpenAiAssistant({ apiKey: "test", model: "gpt-test", baseUrl: "https://model.test/v1", fetch })({
  message: "No, check online instead", tools, now: "2026-12-26T08:00:00.000Z",
  history: { recent: [{ from: "person", text: "Can you help me find a luxury bag online?" }] },
});

function tools(ran: string[]): AssistantTool[] {
  return [
    { name: "web_search", web: true, description: "web", argument: { name: "query", description: "q" },
      run: async (query) => { ran.push(`web:${query}`); return { output: { results: [] }, urls: ["https://shop.example/bags"] }; } },
    { name: "list_my_orders", private: true, description: "orders", run: async () => { ran.push("orders"); return { output: { orders: [] } }; } },
  ];
}

test("the model picks a tool, reads its result and answers with a link the search returned", async () => {
  const seen: Body[] = [];
  const ran: string[] = [];
  const reasoning = { type: "reasoning", id: "r1", encrypted_content: "opaque" };
  const result = await run(model([[reasoning, call("web_search", "c1", { query: "luxury bag price Nigeria" })], [say("Roughly ₦200,000 and up: [shop](https://shop.example/bags).")]], seen), tools(ran));
  assert.equal(result?.reply, "Roughly ₦200,000 and up: shop https://shop.example/bags.");
  assert.deepEqual([result?.toolsUsed, ran], [["web_search"], ["web:luxury bag price Nigeria"]]);
  assert.match(String(seen[0]!.input[0]!.content), /luxury bag online/);
  assert.equal(seen[0]!.store, false);
  // The reasoning item and the call go back with the tool output.
  assert.deepEqual(seen[1]!.input.slice(1).map((item) => item.type), ["reasoning", "function_call", "function_call_output"]);
});

test("web search and the person's own records are never both read in one turn, whichever comes first", async () => {
  for (const order of [["web_search", "list_my_orders"], ["list_my_orders", "web_search"]]) {
    const seen: Body[] = [];
    const ran: string[] = [];
    await run(model([order.map((name, index) => call(name, `c${index}`, name === "web_search" ? { query: "x" } : {})), [say("Done.")]], seen), tools(ran));
    assert.equal(ran.length, 1, order.join());
    assert.match(String(seen[1]!.input.at(-1)!.output), /cannot be used in the same reply/);
  }
});

test("the loop stops: the last request may not call a tool, and tool calls are capped", async () => {
  const seen: Body[] = [];
  const ran: string[] = [];
  const many = [0, 1, 2].map((index) => call("web_search", `c${index}`, { query: "x" }));
  const result = await run(model([many, many, many, many], seen), tools(ran));
  assert.equal(result, undefined);
  assert.deepEqual(seen.map((body) => body.tool_choice), ["auto", "auto", "auto", "none"]);
  assert.equal(ran.length, 2);
});

test("a failing or unsafe turn yields nothing so the ordinary reply is used", async () => {
  assert.equal(await run((async () => new Response("no", { status: 500 })) as typeof fetch, []), undefined);
  assert.equal(await run((async () => { throw new Error("down"); }) as typeof fetch, []), undefined);
  assert.equal(await run(model([[say("I've paid for your order.")]], []), []), undefined);
  const urls = new Set(["https://shop.example/bags"]);
  for (const reply of ["See https://evil.example/?d=secret", "See www.evil.example", "See https://shop.example/bags?d=secret", "x".repeat(1_501), " "]) {
    assert.equal(acceptableAssistantReply(reply, urls), undefined, reply.slice(0, 40));
  }
});

test("bare links, long numbers and secrets in history never pass", async () => {
  const urls = new Set(["https://www.chowdeck.com/about"]);
  for (const reply of ["Pay at neo-pay.com/checkout", "Message wa.me/2348012345678", "Send N20,000 to Opay 8012345678", "Try chowdeck.com/refund"]) {
    assert.equal(acceptableAssistantReply(reply, urls), undefined, reply);
  }
  assert.ok(acceptableAssistantReply("Chowdeck (chowdeck.com) delivers food. Bags start near N200,000 to N450,000.", urls));
  const seen: Body[] = [];
  await createOpenAiAssistant({ apiKey: "test", model: "gpt-test", baseUrl: "https://model.test/v1", fetch: model([[say("Sure.")]], seen) })({
    message: "check online", tools: tools([]), now: "2026-12-26T08:00:00.000Z",
    history: { recent: [{ from: "neo", text: "Your order NEO-20261226-AB12 ships to Ada at 4 Palm Close" }, { from: "person", text: "my account is 0123456789, see https://pay.example/t/secret" }] },
  });
  const content = String(seen[0]!.input[0]!.content);
  assert.doesNotMatch(content, /Palm Close|0123456789|secret/);
});

test("the assistant sees the budget somebody stated earlier, as last corrected", async () => {
  const seen: Body[] = [];
  const turn = await createOpenAiAssistant({ apiKey: "test", model: "gpt-test", baseUrl: "https://model.test/v1", fetch: model([[say("Your current phone budget is ₦250,000.")]], seen) })({
    message: "What is my current budget?", tools: tools([]), now: "2027-01-01T22:43:00.000Z",
    history: { recent: [{ from: "person", text: "My budget for a phone is ₦150,000." }, { from: "person", text: "Actually, increase it to ₦250,000. My number is 08031234567" }] },
  });
  const content = String(seen[0]!.input[0]!.content);
  assert.match(content, /₦150,000.*increase it to ₦250,000\. My number is \[number\]/);
  assert.equal(turn?.reply, "Your current phone budget is ₦250,000.");
});

test("order numbers are ordinary text in a reply, and an order reply is withheld from a turn that can search", async () => {
  assert.ok(acceptableAssistantReply("NEO-20261226-482913 is paid and NEO-20261226-93AF01BC is on its way.", new Set()));
  const seen: Body[] = [];
  await createOpenAiAssistant({ apiKey: "test", model: "gpt-test", baseUrl: "https://model.test/v1", fetch: model([[say("Sure.")]], seen) })({
    message: "check online", tools: tools([]), now: "2026-12-26T08:00:00.000Z",
    history: { recent: [{ from: "neo", text: "NEO-20261220-AB12CD34: blender, paid" }] },
  });
  assert.doesNotMatch(String(seen[0]!.input[0]!.content), /blender/);
});

test("a cut-off model reply is not sent", async () => {
  const cut = (async () => new Response(JSON.stringify({ status: "incomplete", output: [say("Chowdeck is a")] }), { status: 200 })) as typeof fetch;
  assert.equal(await run(cut, []), undefined);
});

test("a photo goes to the model with the caption, and the stated name with the history", async () => {
  const seen: Body[] = [];
  await createOpenAiAssistant({ apiKey: "test", model: "gpt-test", baseUrl: "https://model.test/v1", fetch: model([[say("A blue bag.")]], seen) })({
    message: "", image: { contentType: "image/png", data: Buffer.from("png") }, tools: [], now: "2026-12-28T08:00:00.000Z",
    history: { aboutThemselves: ["My name is Ada"], recent: [] },
  });
  const [text, image] = seen[0]!.input[0]!.content as Array<{ type: string; text?: string; image_url?: string }>;
  assert.match(text!.text!, /My name is Ada/);
  assert.deepEqual(image, { type: "input_image", image_url: `data:image/png;base64,${Buffer.from("png").toString("base64")}` });
});

test("a turn with no reply says why, as a code only", async () => {
  const reasons: string[] = [];
  const turn = (fetch: typeof globalThis.fetch) => createOpenAiAssistant({ apiKey: "test", model: "gpt-test", baseUrl: "https://model.test/v1", fetch })({
    message: "code please", tools: tools([]), now: "2027-01-01T08:00:00.000Z", onFailure: (reason) => reasons.push(reason) });
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof globalThis.fetch;
  const search = [call("web_search", "c1", { query: "x" })];
  for (const fetch of [
    answer(500, {}), (async () => { throw new Error("down"); }) as typeof globalThis.fetch,
    answer(200, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }), answer(200, { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] }),
    model([search, search, search, search], []),
    ...[" ", "x".repeat(1_501), "See https://evil.com", "Call 08012345678", "I've paid for your order.", "I don buy am.", "I've saved your address. Payment is a separate topic.", "Google made me."].map((text) => model([[say(text)]], [])),
  ]) assert.equal(await turn(fetch), undefined);
  assert.deepEqual(reasons, ["provider_error", "provider_error", "cut_off", "stopped", "no_answer", "refused_empty", "refused_length", "refused_link", "refused_number", "refused_purchase", "refused_purchase", "refused_claim", "refused_claim"]);
  assert.ok(await turn(model([[say("Sure.")]], [])));
  assert.equal(reasons.length, 13, "a reply that is sent reports nothing");
});
