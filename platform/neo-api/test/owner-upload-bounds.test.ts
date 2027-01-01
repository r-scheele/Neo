import "./support/block-network";
import assert from "node:assert/strict";
import { connect } from "node:net";
import type { Server } from "node:http";
import test, { type TestContext } from "node:test";
import sharp from "sharp";

import { createPersonalImageProcessor } from "../src/commerce/personal-image-processor";
import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { consumeRateLimit } from "../src/shared/rate-limit";

const OWNERS = ["+2348019800001", "+2348019800002"];

async function compose(t: TestContext) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  for (const phoneNumber of OWNERS) await createUser(db, { phoneNumber, roles: ["buyer"] });
  const objects = new Map<string, Buffer>();
  const storage = {
    put: async (input: { key: string; body: Buffer }) => { objects.set(input.key, input.body); },
    get: async (key: string) => objects.get(key)!, delete: async (key: string) => { objects.delete(key); },
  } as never;
  const codes: string[] = [];
  const env: RuntimeEnv = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5549/neo_test",
    PROCESS_ROLE: "web", RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    AUTH_SESSION_SECRET: "s".repeat(48),
  };
  const server: Server = createAppServer({ db, env, uploadStorage: storage, ownerBodyTimeoutsMs: { photo: 700, form: 700 },
    ownerSession: {
      delivery: { deliver: async (message: { code: string }) => { codes.push(message.code); } },
      routes: [{ routeId: "commerce-primary", tenantId: "neo", domain: "commerce", channel: "whatsapp", environment: "test", enabled: true }] as ChannelRoute[],
      images: { processor: createPersonalImageProcessor(), storage },
    } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  env.APP_URL = `http://127.0.0.1:${port}`;
  return { db, port, base: env.APP_URL, codes, objects };
}

/** Signs an owner in and opens a new draft. Returns what an upload needs. */
async function owner(world: Awaited<ReturnType<typeof compose>>, phoneNumber: string) {
  const jar = new Map<string, string>();
  const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  const send = async (path: string, body?: URLSearchParams) => {
    const response = await fetch(world.base + path, { redirect: "manual", method: body ? "POST" : "GET", body, headers: { cookie: cookie() } });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";"); const at = pair!.indexOf("=");
      jar.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return { location: response.headers.get("location"), body: await response.text() };
  };
  const value = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1]!;
  const post = (page: string, action: string, fields: Record<string, string>, keep: string[] = []) => {
    const form = new RegExp(`action="${action}">[\\s\\S]*?</form>`).exec(page)![0];
    return send(action, new URLSearchParams({ csrf: value(form, "csrf"), ...Object.fromEntries(keep.map(name => [name, value(form, name)])), ...fields }));
  };
  const start = await post((await send("/sell")).body, "/sell/start", { phoneNumber });
  await post(start.body, "/sell/verify", { code: world.codes.at(-1)! }, ["challengeId"]);
  const created = await post((await send("/sell")).body, "/sell/items", { name: "Trainers", condition: "used", area: "Tanke",
    price: "25000", quantity: "1", offers: "no", fulfilment: "pickup", days: "30" }, ["creationKey"]);
  const item = created.location!;
  const proof = /"x-neo-form-proof": "([^"]+)"/.exec((await send(item)).body)![1]!;
  const userId = (await world.db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1", [phoneNumber]))!.id;
  return { path: `${item}/media`, proof, cookie: cookie(), userId };
}

/** Sends the headers and only `sent` of the declared bytes, then reports the status line that comes back. */
function partial(port: number, path: string, headers: Record<string, string>, declared = 2000, sent = 10) {
  const socket = connect(port, "127.0.0.1");
  const status = new Promise<number>(resolve => {
    socket.once("data", chunk => resolve(Number(chunk.toString().split(" ")[1])));
    socket.once("close", () => resolve(0));
  });
  const lines = Object.entries({ Host: `127.0.0.1:${port}`, "Content-Length": String(declared), ...headers }).map(([k, v]) => `${k}: ${v}`);
  socket.write(`POST ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n${"x".repeat(sent)}`);
  return { status, end: () => socket.destroy() };
}

test("an owner photo is read only after its proof, within a time limit, and can be retried", async (t) => {
  const world = await compose(t);
  const first = await owner(world, OWNERS[0]!);
  const headers = { "content-type": "image/png", cookie: first.cookie, "x-neo-form-proof": first.proof };
  const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#336699" } }).png().toBuffer();

  // Refused at once: the missing body is never waited for.
  for (const refused of [{ "content-type": "image/png" }, { ...headers, "x-neo-form-proof": "wrong" }, { ...headers, cookie: "" }]) {
    const request = partial(world.port, first.path, refused);
    assert.equal(await request.status, 403);
    request.end();
  }
  const stalled = partial(world.port, first.path, headers);
  assert.equal(await stalled.status, 408);
  stalled.end();
  assert.equal(world.objects.size, 0);
  const retried = await fetch(world.base + first.path, { method: "POST", headers, body: png });
  assert.equal(retried.status, 204, "the same proof still works after a timeout");
  assert.ok(world.objects.size > 0);
});

test("one owner's uploads and limit do not hold back another owner", async (t) => {
  const world = await compose(t);
  const first = await owner(world, OWNERS[0]!);
  const second = await owner(world, OWNERS[1]!);
  const headers = (who: typeof first) => ({ "content-type": "image/png", cookie: who.cookie, "x-neo-form-proof": who.proof });
  const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#336699" } }).png().toBuffer();
  const upload = (who: typeof first) => fetch(world.base + who.path, { method: "POST", headers: headers(who), body: png });

  const held = [partial(world.port, first.path, headers(first)), partial(world.port, first.path, headers(first))];
  await new Promise(resolve => setTimeout(resolve, 250));
  const third = await upload(first);
  assert.deepEqual([third.status, third.headers.get("retry-after")], [429, "5"]);
  assert.deepEqual(await Promise.all(held.map(request => request.status)), [408, 408]);
  held.forEach(request => request.end());

  // The minute's allowance belongs to the owner, not the shared address.
  const rule = { max: 45, name: "neo-document-upload", windowMs: 60_000 };
  for (let count = 0; count < 45; count += 1) await consumeRateLimit(world.db, `${rule.name}:owner-photo:${first.userId}`, rule);
  assert.equal((await upload(first)).status, 429);
  assert.equal((await upload(second)).status, 204);
});

test("owner forms are bounded in size and time", async (t) => {
  const world = await compose(t);
  const type = { "content-type": "application/x-www-form-urlencoded" };
  const large = await fetch(`${world.base}/sell/start`, { method: "POST", headers: type, body: `phoneNumber=${"1".repeat(70_000)}` });
  assert.equal(large.status, 413);
  const slow = partial(world.port, "/sell/start", type);
  assert.equal(await slow.status, 408);
  slow.end();
});
