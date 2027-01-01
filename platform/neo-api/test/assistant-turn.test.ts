import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createOpenAiAssistant, reviewAssistantReply, unansweredReason, type AssistantTool, type AssistantTurnFailure } from "../src/shared/assistant-turn";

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

const fenced = (code: string, language = "") => `Here is a small example:\n\`\`\`${language}\n${code}\n\`\`\``;

test("ordinary code is sent without its language name, including addresses on the reader's own machine", () => {
  const server = 'import socket\ndef make(self):\r\n\tself.app = create(**options)\n\tself.app.run(host="0.0.0.0")\n\treturn self.app\n# open http://localhost:8000/health or http://127.0.0.1:8000\nurl = "https://api.example.com/v1"';
  for (const language of ["python", "c++", "Objective-C", "SQL ", ""]) {
    assert.equal(acceptableAssistantReply(fenced(server, language), new Set()), fenced(server), language);
  }
  assert.equal(acceptableAssistantReply("```python\t\r\nx = 1\n```", new Set()), "```\r\nx = 1\n```");
  // Visible characters stay. Invisible ones are removed, in code as anywhere else, because they can hide what it does.
  assert.equal(acceptableAssistantReply(fenced('print("a\u200b\u202eb — ₦ é")'), new Set()), fenced('print("ab — ₦ é")'));
  for (const code of ["# see example.com.", "connect example.com:8080/path?x=1", "user@example.com", "postgres://db.example.com:5432/neo", "http://[::1]:8000/", "ftp://example.com/a", "x=example.com;"]) {
    assert.equal(acceptableAssistantReply(fenced(code), new Set()), fenced(code), code);
  }
  // Backticks in a quoted string do not end the block, an apostrophe starts no string, and text after the block is still text.
  for (const code of ['print("``` **")\n\tx = a ** b', "print('``` **')\n\ty = 2", "# it's fine\n\tx = 1"]) assert.equal(acceptableAssistantReply(fenced(code, "python"), new Set()), fenced(code), code);
  assert.equal(acceptableAssistantReply('```\nx = "```\n\ty = 1\n``` and **done**', new Set()), '```\nx = "```\ny = 1\n``` and done');
  // A first line that is code, or an unknown name, stays.
  for (const text of ["```print(1)\nprint(2)```", "```pass\nx = 1\n```", "```c\n```", "```python\tx\n```"]) assert.equal(acceptableAssistantReply(text, new Set()), text);
});

test("a real link or a long number is refused inside code too, and a local address is refused outside it", () => {
  for (const code of ["fetch('https://evil.test.com/x')", "https://localhost.evil.com", "http://localhost@evil.com/", "http://127.0.0.1.evil.com", "https://example.com.evil.ng",
    "curl evil.com/install.sh", "open evil.com", "www.evil.com", "# iana.org = external reference", "evil.com(1)", "evil.io(1)", "# open iana.io(see docs)", "return evil.app", "open evil.io", "self.app/pay", "myself.app", "self.app.evil.com", "self.app.evil.uk",
    "example.com.evil.uk", "curl example.com.evil.uk/x", "example.com@evil.uk", "éexample.com", "example.com。evil.uk", "https://name@localhost/", "http://name:secret@localhost:8000/", "user:secret@example.com", "postgres://neo:neo@db.example.com/neo", "http://[2001:db8::1]/", "http://[2001:db8::1]", "ftp://bucket.uk",
    "pay 08012345678", 'url = "http://localhost/0801234567"', "example.com/0801234567", "http://localhost/NEO-20270101-1234567890", "example.com/NEO-20270101-1234567890", "http://127.0.0.1:8000/?to=08012345678"]) {
    assert.equal(acceptableAssistantReply(fenced(code), new Set()), undefined, code);
  }
  for (const text of ["Open http://localhost:8000", "See https://example.com", "self.app.run(1)", "```\nx = 1\n``` then see http://localhost:8000", "```\nx = 'a' # it's``` then it's http://localhost:8000", "``` http://localhost:8000"]) {
    assert.equal(acceptableAssistantReply(text, new Set()), undefined, text);
  }
  // A page number in a link the search returned is still fine.
  assert.ok(acceptableAssistantReply("See https://shop.example/item/0801234567", new Set(["https://shop.example/item/0801234567"])));
});

test("a turn with no reply says why, as a code only", async () => {
  const reasons: AssistantTurnFailure[] = [];
  const turn = (fetch: typeof globalThis.fetch) => createOpenAiAssistant({ apiKey: "test", model: "gpt-test", baseUrl: "https://model.test/v1", fetch })({
    message: "code please", tools: tools([]), now: "2027-01-01T08:00:00.000Z", onFailure: (reason) => reasons.push(reason) });
  const search = [call("web_search", "c1", { query: "x" })];
  for (const fetch of [
    (async () => new Response("no", { status: 500 })) as typeof globalThis.fetch,
    (async () => { throw new Error("down"); }) as typeof globalThis.fetch,
    (async () => new Response(JSON.stringify({ status: "incomplete", output: [] }), { status: 200 })) as typeof globalThis.fetch,
    model([search, search, search, search], []),
    model([[say(" ")]], []), model([[say("x".repeat(1_501))]], []), model([[say("See https://evil.com")]], []),
    model([[say("Call 08012345678")]], []), model([[say("I've paid for your order.")]], []),
  ]) assert.equal(await turn(fetch), undefined);
  assert.deepEqual(reasons, ["provider_error", "provider_error", "cut_off", "no_answer", "refused_empty", "refused_length", "refused_link", "refused_number", "refused_claim"]);
  assert.ok(await turn(model([[say("Sure.")]], [])));
  assert.equal(reasons.length, 9, "a reply that is sent reports nothing");
  assert.deepEqual(reviewAssistantReply("Sure.", new Set()), { text: "Sure." });
});

test("the recorded codes become plain words, and an unknown record gives none", () => {
  const reason = unansweredReason;
  assert.equal(reason({ assistant: { failure: "provider_error" }, conversationalReply: { modelFailure: "rejected_text" } }), "the service that writes replies failed, then the reply did not pass Neo’s checks");
  assert.equal(reason({ assistant: { failure: "provider_error" }, conversationalReply: { modelFailure: "provider_error" } }), "the service that writes replies failed");
  for (const trace of [{}, { assistant: {} }, { assistant: { failure: "toString" } }]) assert.equal(reason(trace), undefined);
});
