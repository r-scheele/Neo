import assert from "node:assert/strict";
import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import https from "node:https";
import type { ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import test, { type TestContext } from "node:test";
import tls from "node:tls";
import { gzipSync } from "node:zlib";

import { createMcpWire } from "../src/neo-core/mcp-transport";
import { createGuardedFetch, GuardedHttpsError } from "../src/shared/guarded-https";
import { buyerCheckoutFlowImage } from "../../../whatsapp/neo-commerce/src/buyer-checkout-flow-image";
import { createBuyerCheckoutFlowSession, processBuyerCheckoutFlowRequest } from "../../../whatsapp/neo-commerce/src/buyer-checkout-flow";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";

const HOST = "image.neo.test";
const URL_BASE = `https://${HOST}`;
const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:4700::1111";
const cert = readFileSync(new URL("./fixtures/guarded-https/synthetic-cert.pem", import.meta.url));
const key = readFileSync(new URL("./fixtures/guarded-https/synthetic-key.pem", import.meta.url));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ZkAAAAASUVORK5CYII=", "base64");

function guarded(overrides: Partial<Parameters<typeof createGuardedFetch>[0]> = {}) {
  return createGuardedFetch({
    allowedHosts: [HOST],
    idleTimeoutMs: 1_000,
    totalTimeoutMs: 2_000,
    maxResponseBytes: 128,
    ...overrides,
  });
}

function stubDns(t: TestContext, answer: (hostname: string) => LookupAddress[] | Promise<LookupAddress[]>) {
  const lookup = t.mock.method(dns, "lookup", async (hostname: string, options: { all?: boolean }) => {
    assert.equal(options.all, true);
    return answer(hostname);
  });
  // The old checkout implementation imports the named built-in binding.
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  });
  return lookup;
}

async function localServer(t: TestContext, listener: Parameters<typeof https.createServer>[1]) {
  const server = https.createServer({ cert, key }, listener);
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    server,
    async assertClosed() {
      const signal = AbortSignal.timeout(2_000);
      await Promise.all([...sockets].map((socket) => once(socket, "close", { signal })));
      assert.equal(sockets.size, 0, "local server still has open sockets");
    },
  };
}

function localDial(t: TestContext, port: number, { trust = true, expected = PUBLIC_V4 } = {}) {
  const connect = tls.connect;
  const lookupForms: boolean[] = [];
  const socketErrors: string[] = [];
  const dial = t.mock.method(tls, "connect", (options: tls.ConnectionOptions & { lookup: net.LookupFunction }) => {
    assert.equal(options.host, HOST);
    assert.equal(options.servername, HOST);
    const pinned = options.lookup;
    assert.equal(typeof pinned, "function");
    // Keep Node's real lookup contract and TLS. Only map the checked test address to loopback.
    const socket = connect({
      ...options, port, ...(trust ? { ca: cert } : {}),
      lookup: (hostname, lookupOptions, callback) => {
        const all = typeof lookupOptions === "object" && lookupOptions.all === true;
        lookupForms.push(all);
        pinned(hostname, lookupOptions, (error, address, family) => {
          if (error) return callback(error, "", 0);
          if (all && Array.isArray(address) && address.length === 1 && address[0]?.address === expected) {
            callback(null, [{ address: "127.0.0.1", family: 4 }]);
          } else if (!all && address === expected) {
            callback(null, "127.0.0.1", 4);
          } else if (all && typeof address === "string" && address === expected) {
            // Preserve the legacy invalid result to reproduce Node 24's error locally.
            callback(null, address, family);
          } else {
            callback(new Error("Unexpected pinned address in local fixture."), "", 0);
          }
        });
      },
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code) socketErrors.push(error.code);
    });
    return socket;
  });
  return { dial, lookupForms, socketErrors };
}

function stubPublicDns(t: TestContext) {
  return stubDns(t, (hostname) => {
    assert.equal(hostname, HOST);
    return [{ address: PUBLIC_V4, family: 4 }];
  });
}

function rejectsAs(code: GuardedHttpsError["code"], sendState: GuardedHttpsError["sendState"]) {
  return (error: unknown) => {
    assert.ok(error instanceof GuardedHttpsError);
    assert.equal(error.code, code);
    assert.equal(error.sendState, sendState);
    assert.equal(error.message, `Guarded HTTPS request failed (${code}).`);
    assert.equal(error.cause, undefined);
    return true;
  };
}

test("policy refuses invalid destinations and transport headers before DNS", async (t) => {
  const lookup = stubPublicDns(t);
  const approved = [HOST, "127.0.0.1", "[::1]"];
  const fetch = guarded({ allowedHosts: approved });
  approved.push("other.neo.test");
  for (const url of [
    `http://${HOST}`, `${URL_BASE}:8443`, `https://user:synthetic-secret@${HOST}`,
    "https://other.neo.test", "https://127.0.0.1", "https://[::1]", "https://2130706433",
  ]) await assert.rejects(fetch(url), rejectsAs("policy", "not_sent"));
  for (const name of ["Host", "Connection", "Transfer-Encoding", "Content-Length", "Proxy-Authorization", "Upgrade"]) {
    await assert.rejects(fetch(URL_BASE, { headers: { [name]: "synthetic" } }), rejectsAs("policy", "not_sent"));
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test("refuses every special range, invalid addresses and mixed DNS answers", async (t) => {
  let answers: LookupAddress[] = [];
  stubDns(t, () => answers);
  const dial = t.mock.method(tls, "connect", () => { throw new Error("No TLS dial expected"); });
  const fetch = guarded();
  await assert.rejects(fetch(URL_BASE), rejectsAs("dns", "not_sent"));
  for (const [family, addresses] of [
    [4, [
      "0.0.0.0", "0.8.0.1", "10.0.0.1", "100.127.255.254", "127.0.0.1",
      "168.63.129.16", "169.254.169.254", "172.31.255.254", "192.0.0.1", "192.0.0.8",
      "192.0.0.9", "192.0.0.10", "192.0.0.170", "192.0.0.171", "192.0.2.1",
      "192.31.196.1", "192.52.193.1", "192.88.99.1", "192.88.99.2", "192.168.0.1",
      "192.175.48.1", "198.19.255.254", "198.51.100.1", "203.0.113.1", "239.255.255.254",
      "240.0.0.1", "255.255.255.255", "999.0.0.1",
    ]],
    [6, [
      "::", "::1", "::ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1", "::7f00:1",
      "64:ff9b::7f00:1", "64:ff9b:1::7f00:1", "100::1", "100:0:0:1::1", "2001::1",
      "2001:1::1", "2001:1::2", "2001:1::3", "2001:2::1", "2001:3::1", "2001:4:112::1",
      "2001:10::1", "2001:20::1", "2001:30::1", "2001:db8::1", "2002:7f00:1::1",
      "2620:4f:8000::1", "3fff:fff::1", "5f00::1", "fc00::1", "fdff::1",
      "fe80::1%lo0", "febf::1", "fec0::1", "ff00::1", PUBLIC_V4,
    ]],
  ] as const) {
    for (const address of addresses) {
      answers = [{ address: PUBLIC_V4, family: 4 }, { address, family }];
      await assert.rejects(fetch(URL_BASE), rejectsAs("dns", "not_sent"), address);
    }
  }
  assert.equal(dial.mock.callCount(), 0);
});

test("Node 24 verifies TLS and pins one checked IPv4 across a changing dual-stack answer", async (t) => {
  const received: Array<{ host?: string; encoding?: string; body: string }> = [];
  const local = await localServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ host: request.headers.host, encoding: request.headers["accept-encoding"], body: Buffer.concat(chunks).toString() });
    response.end("ok");
  });
  let calls = 0;
  const lookup = stubDns(t, () => ++calls === 1
    ? [{ address: PUBLIC_V6, family: 6 }, { address: PUBLIC_V4, family: 4 }]
    : [{ address: "127.0.0.1", family: 4 }]);
  const { lookupForms, dial } = localDial(t, local.port);
  const globalAgent = t.mock.method(https.globalAgent, "createConnection", () => assert.fail("Global agent must stay unused"));
  const previousProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://127.0.0.1:1";
  t.after(() => {
    if (previousProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = previousProxy;
  });
  const originalFamilySelection = net.getDefaultAutoSelectFamily();
  t.after(() => net.setDefaultAutoSelectFamily(originalFamilySelection));
  net.setDefaultAutoSelectFamily(true);
  const fetch = guarded();
  const reply = await fetch(new Request(URL_BASE, { method: "POST", body: new URLSearchParams({ code: "synthetic" }) }));
  assert.equal(reply.url, `${URL_BASE}/`);
  assert.equal(await reply.text(), "ok");
  assert.deepEqual(received, [{ host: HOST, encoding: "identity", body: "code=synthetic" }]);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(dial.mock.callCount(), 1);
  await assert.rejects(fetch(URL_BASE), rejectsAs("dns", "not_sent"));
  assert.equal(dial.mock.callCount(), 1);
  net.setDefaultAutoSelectFamily(false);
  lookup.mock.mockImplementation(async () => [{ address: PUBLIC_V4, family: 4 }]);
  assert.equal(await (await fetch(URL_BASE)).text(), "ok");
  assert.deepEqual(lookupForms, [true, false]);
  assert.equal(globalAgent.mock.callCount(), 0);
  await local.assertClosed();
});

test("no HTTP request arrives on certificate refusal, and a reset after TLS is uncertain", async (t) => {
  const unseen = await localServer(t, () => assert.fail("Untrusted TLS received HTTP bytes"));
  stubPublicDns(t);
  const rejected = localDial(t, unseen.port, { trust: false });
  await assert.rejects(guarded()(URL_BASE, { method: "POST", body: "synthetic" }), rejectsAs("transport", "not_sent"));
  assert.equal(rejected.dial.mock.callCount(), 1);
  await unseen.assertClosed();
  rejected.dial.mock.restore();

  await new Promise<void>((resolve) => unseen.server.close(() => resolve()));
  const refused = localDial(t, unseen.port);
  await assert.rejects(guarded()(URL_BASE), rejectsAs("transport", "not_sent"));
  refused.dial.mock.restore();

  let handshakes = 0;
  const reset = await localServer(t, () => {});
  reset.server.on("secureConnection", (socket) => {
    handshakes++;
    socket.destroy();
  });
  const connected = localDial(t, reset.port);
  await assert.rejects(guarded()(URL_BASE, { method: "POST", body: "synthetic" }), rejectsAs("transport", "may_have_been_sent"));
  assert.equal(handshakes, 1);
  assert.equal(connected.dial.mock.callCount(), 1);
  await reset.assertClosed();
});

test("redirects are refused without forwarding headers or making a second request", async (t) => {
  const paths: string[] = [];
  const local = await localServer(t, (request, response) => {
    paths.push(request.url!);
    if (request.url === "/same") response.writeHead(302, { location: "/destination" }).end();
    else response.writeHead(307, { location: "https://other.neo.test/destination" }).end();
  });
  stubPublicDns(t);
  localDial(t, local.port);
  const fetch = guarded({ allowedHosts: [HOST, "other.neo.test"] });
  for (const path of ["/same", "/other"]) {
    await assert.rejects(fetch(URL_BASE + path, {
      redirect: "follow", headers: { authorization: "Bearer synthetic-token" },
    }), rejectsAs("redirect", "may_have_been_sent"));
  }
  assert.deepEqual(paths, ["/same", "/other"]);
  await local.assertClosed();
});

test("response size, headers and compressed bodies are bounded and close the socket", async (t) => {
  const local = await localServer(t, (request, response) => {
    switch (request.url) {
      case "/declared": response.writeHead(200, { "content-length": 129 }).flushHeaders(); break;
      case "/chunked": response.write(Buffer.alloc(64)); response.write(Buffer.alloc(65)); break;
      case "/compressed": response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(Buffer.alloc(8_192))); break;
      case "/stacked": response.writeHead(200, { "content-encoding": "identity, gzip" }).end(); break;
      case "/invalid-encoding": response.writeHead(200, { "content-encoding": "invalid coding" }).end(); break;
      case "/headers": response.setHeader("x-synthetic-padding", "a".repeat(512)).end(); break;
      default: response.end(Buffer.alloc(128));
    }
  });
  stubPublicDns(t);
  localDial(t, local.port);
  const fetch = guarded({ maxHeaderBytes: 256 });
  await assert.rejects(fetch(URL_BASE + "/declared"), rejectsAs("response_size", "may_have_been_sent"));
  await assert.rejects(async () => (await fetch(URL_BASE + "/chunked")).arrayBuffer(), rejectsAs("response_size", "may_have_been_sent"));
  for (const path of ["/compressed", "/stacked", "/invalid-encoding"]) {
    await assert.rejects(fetch(URL_BASE + path), rejectsAs("encoding", "may_have_been_sent"));
  }
  await assert.rejects(fetch(URL_BASE + "/headers"), rejectsAs("transport", "may_have_been_sent"));
  assert.equal((await (await fetch(URL_BASE)).arrayBuffer()).byteLength, 128);
  await assert.rejects(guarded({ maxRequestBytes: 3 })(URL_BASE, { method: "POST", body: "1234" }), rejectsAs("request_size", "not_sent"));
  await local.assertClosed();
});

test("response construction failures are uncertain and checkout falls back without losing the process", async (t) => {
  const local = await localServer(t, (request, response) => {
    switch (request.url) {
      case "/bad-status": response.writeHead(600).end(); break;
      case "/no-content": response.writeHead(204).end(); break;
      case "/reset-content": response.writeHead(205).end(); break;
      case "/headers-refused": response.setHeader("x-synthetic-rejected", "fixture").end(); break;
      case "/response-refused": response.writeHead(200, "Synthetic rejection", { "content-type": "image/png" }).end(png); break;
      default: response.end("ok");
    }
  });
  stubPublicDns(t);
  localDial(t, local.port);
  const append = Headers.prototype.append;
  t.mock.method(Headers.prototype, "append", function (this: Headers, name: string, value: string) {
    if (name === "x-synthetic-rejected") throw new TypeError("synthetic header conversion error");
    append.call(this, name, value);
  });
  const NativeResponse = Response;
  const constructor = t.mock.method(globalThis, "Response", class extends NativeResponse {
    constructor(body?: ConstructorParameters<typeof NativeResponse>[0], init?: ResponseInit) {
      if (init?.statusText === "Synthetic rejection") throw new TypeError("synthetic response conversion error");
      super(body, init);
    }
  });
  const fetch = guarded();
  for (const path of ["/response-refused", "/headers-refused", "/bad-status"]) {
    await assert.rejects(fetch(URL_BASE + path), rejectsAs("transport", "may_have_been_sent"));
  }
  const placeholder = await buyerCheckoutFlowImage(undefined);
  assert.equal(await buyerCheckoutFlowImage(URL_BASE + "/response-refused", [HOST]), placeholder);
  assert.equal(constructor.mock.callCount(), 2);
  for (const [path, status] of [["/no-content", 204], ["/reset-content", 205]] as const) {
    const response = await fetch(URL_BASE + path);
    assert.equal(response.status, status);
    assert.equal(response.body, null);
  }
  assert.equal((await fetch(URL_BASE, { method: "HEAD" })).body, null);
  assert.equal(await (await fetch(URL_BASE)).text(), "ok");
  await local.assertClosed();
});

test("controlled clock verifies idle, total, abort and body cancellation with real TLS", { timeout: 15_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let activeResponse: ServerResponse;
  const local = await localServer(t, (request, response) => {
    if (request.url === "/slow-headers") return;
    activeResponse = response;
    response.write("x");
  });
  const lookup = stubPublicDns(t);
  const { dial } = localDial(t, local.port);
  const preAbort = new AbortController();
  preAbort.abort("synthetic secret");
  await assert.rejects(guarded()(URL_BASE, { signal: preAbort.signal }), rejectsAs("cancelled", "not_sent"));
  assert.equal(lookup.mock.callCount(), 0);

  let returnDns!: (addresses: LookupAddress[]) => void;
  const pendingDns = new Promise<LookupAddress[]>((resolve) => { returnDns = resolve; });
  lookup.mock.mockImplementationOnce(() => pendingDns);
  const dnsTimeout = assert.rejects(guarded({ idleTimeoutMs: 125 })(URL_BASE), rejectsAs("idle_timeout", "not_sent"));
  t.mock.timers.tick(125);
  await dnsTimeout;
  returnDns([{ address: PUBLIC_V4, family: 4 }]);
  await pendingDns;
  assert.equal(dial.mock.callCount(), 0);

  const streamFetch = guarded({ idleTimeoutMs: 125, totalTimeoutMs: null });
  const requestReceived = once(local.server, "request");
  const headerTimeout = assert.rejects(streamFetch(URL_BASE + "/slow-headers"), rejectsAs("idle_timeout", "may_have_been_sent"));
  await requestReceived;
  t.mock.timers.tick(125);
  await headerTimeout;

  const idleReader = (await streamFetch(URL_BASE)).body!.getReader();
  assert.equal((await idleReader.read()).done, false);
  const bodyTimeout = assert.rejects(idleReader.read(), rejectsAs("idle_timeout", "may_have_been_sent"));
  t.mock.timers.tick(125);
  await bodyTimeout;

  const finiteFetch = guarded({ idleTimeoutMs: 125, totalTimeoutMs: 220 });
  const finiteReader = (await finiteFetch(URL_BASE)).body!.getReader();
  assert.equal((await finiteReader.read()).done, false);
  t.mock.timers.tick(100);
  activeResponse!.write("x");
  assert.equal((await finiteReader.read()).done, false);
  const totalTimeout = assert.rejects(finiteReader.read(), rejectsAs("total_timeout", "may_have_been_sent"));
  t.mock.timers.tick(120);
  await totalTimeout;

  const abort = new AbortController();
  const reader = (await streamFetch(URL_BASE, { signal: abort.signal })).body!.getReader();
  assert.equal((await reader.read()).done, false);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(100);
    activeResponse!.write("x");
    assert.equal((await reader.read()).done, false);
  }
  abort.abort("synthetic secret");
  await assert.rejects(reader.read(), rejectsAs("cancelled", "may_have_been_sent"));
  await (await streamFetch(URL_BASE)).body!.cancel();
  t.mock.timers.reset();
  await local.assertClosed();
});

test("checkout Flow returns a pinned remote image and keeps approval separate from the cache", async (t) => {
  const seen: string[] = [];
  const local = await localServer(t, (request, response) => {
    seen.push(request.url!);
    assert.equal(request.headers.accept, "image/png,image/jpeg");
    assert.equal(request.headers["user-agent"], "Neo-WhatsApp-Flow/1");
    response.setHeader("content-type", "image/png").end(png);
  });
  const lookup = stubPublicDns(t);
  const { lookupForms, socketErrors } = localDial(t, local.port);
  const previous = net.getDefaultAutoSelectFamily();
  net.setDefaultAutoSelectFamily(true);
  t.after(() => net.setDefaultAutoSelectFamily(previous));
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const seller = await createUser(db, { phoneNumber: "+12025550100", roles: ["merchant_owner"] });
  const buyer = await createUser(db, { phoneNumber: "+12025550101" });
  const merchant = await createMerchant(db, {
    ownerUserId: seller.id, businessName: "Synthetic seller", category: "fashion",
    whatsappNumber: seller.phoneNumber, status: "active",
  });
  const store = await createStore(db, { merchantId: merchant.id, name: "Synthetic shop", slug: "synthetic-shop", status: "active" });
  const product = await createProduct(db, {
    storeId: store.id, title: "Canvas tote", category: "fashion", basePrice: 250_000,
    images: [URL_BASE + "/checkout.png"],
  });
  const variant = await createProductVariant(db, {
    productId: product.id, sku: "SYNTHETIC-TOTE", name: "Canvas", price: 250_000, initialStock: 2,
  });
  await publishProduct(db, product.id);
  const now = new Date().toISOString();
  const chatSessionId = "synthetic-image-checkout";
  await db.execute(
    `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, state, started_at, last_message_at)
     VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery', $4, $4)`,
    [chatSessionId, buyer.id, buyer.phoneNumber, now],
  );
  const tokenSecret = "synthetic-checkout-image-token";
  const launch = await createBuyerCheckoutFlowSession(db, {
    actorUserId: buyer.id, chatSessionId, query: product.title, tokenSecret, now,
  });
  assert.equal(launch.startScreen, "FILTERS");
  const send = (request: Parameters<typeof processBuyerCheckoutFlowRequest>[1]["request"], imageAllowedHosts = [HOST]) =>
    processBuyerCheckoutFlowRequest(db, {
      request: { ...request, version: "3.0", flow_token: launch.flowToken }, tokenSecret, imageAllowedHosts, now,
    });
  assert.equal((await send({ action: "data_exchange", screen: "FILTERS", data: {} })).screen, "OFFERS");
  const detail = await send({ action: "data_exchange", screen: "OFFERS", data: { offer_ids: [variant.id] } });
  assert.equal(detail.screen, "DETAIL");
  assert.deepEqual(lookupForms, [true]);
  assert.ok(
    detail.data.product_image === png.toString("base64"),
    `approved remote image must replace the placeholder (TLS socket errors: ${socketErrors.join(", ") || "none"})`,
  );
  assert.equal((await send({ action: "INIT" })).data.product_image, png.toString("base64"));
  assert.equal((await send({ action: "INIT" }, [])).data.product_image, await buyerCheckoutFlowImage(undefined));
  assert.deepEqual(seen, ["/checkout.png"]);
  assert.equal(lookup.mock.callCount(), 1);
  await local.assertClosed();
});

test("checkout image preserves remote and data URI size and type checks", async (t) => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const oversized = Buffer.concat([png, Buffer.alloc(300_001 - png.length)]);
  const local = await localServer(t, (request, response) => {
    switch (request.url) {
      case "/jpeg": response.setHeader("content-type", "IMAGE/JPEG; fixture=synthetic").end(jpeg); break;
      case "/wrong-mime": response.setHeader("content-type", "image/webp").end(png); break;
      case "/wrong-magic": response.setHeader("content-type", "image/jpeg").end(png); break;
      case "/location": response.writeHead(200, { location: "/jpeg", "content-type": "image/jpeg" }).end(jpeg); break;
      case "/wrong-status": response.writeHead(206, { "content-type": "image/png" }).end(png); break;
      default: response.setHeader("content-type", "image/png").end(oversized);
    }
  });
  const lookup = stubPublicDns(t);
  localDial(t, local.port);
  const placeholder = await buyerCheckoutFlowImage(undefined);
  const image = (path: string) => buyerCheckoutFlowImage(URL_BASE + path, [HOST]);
  assert.equal(await image("/jpeg"), jpeg.toString("base64"));
  for (const path of ["/wrong-mime", "/wrong-magic", "/location", "/wrong-status", "/too-big"]) {
    assert.equal(await image(path), placeholder, path);
  }
  assert.equal(await image("/wrong-magic"), placeholder, "rejected images are not cached");
  const dataImage = (type: string, bytes: Buffer) => buyerCheckoutFlowImage(`data:image/${type};base64,${bytes.toString("base64")}`);
  assert.equal(await dataImage("png", png), png.toString("base64"));
  assert.equal(await dataImage("jpeg", jpeg), jpeg.toString("base64"));
  assert.equal(await dataImage("png", jpeg), placeholder);
  assert.equal(await dataImage("webp", png), placeholder);
  assert.equal(await dataImage("png", oversized), placeholder);
  assert.equal(lookup.mock.callCount(), 7);
  await local.assertClosed();
});

test("MCP negotiation uses guarded DNS, verified TLS and one POST", async (t) => {
  const lookups = stubDns(t, () => [{ address: PUBLIC_V4, family: 4 }]);
  let posts = 0;
  const local = await localServer(t, async (req, res) => {
    posts++;
    assert.equal(req.method, "POST");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(message.method, "server/discover");
    assert.deepEqual(message.params._meta["io.modelcontextprotocol/clientCapabilities"], {});
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id: message.id, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
    }));
  });
  const { dial } = localDial(t, local.port);
  const revision = await createMcpWire({
    key: "synthetic", revision: 1, deployment: "synthetic", environment: "test", mode: "sandbox",
    provider: "synthetic", targetRef: "synthetic", endpoint: URL_BASE + "/mcp", resource: URL_BASE + "/mcp",
    metadataOrigins: [URL_BASE], issuerOrigins: [URL_BASE], clientId: "synthetic", profile: "modern",
    allowedRevisions: ["2026-07-28"], toolPolicyRef: "synthetic", timeoutMs: 1000, maxBytes: 1024, enabled: true,
  }).negotiate();
  assert.equal(revision, "2026-07-28");
  assert.equal(posts, 1);
  assert.equal(lookups.mock.callCount(), 1);
  assert.equal(dial.mock.callCount(), 1);
  await local.assertClosed();
});

test("outbound address resolution and classification have one source owner", () => {
  const markers = /["'](?:node:)?dns(?:\/promises)?["']|\bBlockList\b|\bis(?:Private|Public|Special)(?:Ip|IP|Address)\b/;
  const roots = [new URL("../src/", import.meta.url), new URL("../../../whatsapp/", import.meta.url)];
  const owners: string[] = [];
  for (const root of roots) {
    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
      if (!path.endsWith(".ts") || /(?:^|\/)(?:test|node_modules)\//.test(path)) continue;
      if (markers.test(readFileSync(new URL(path, root), "utf8"))) owners.push(path);
    }
  }
  assert.deepEqual(owners, ["shared/guarded-https.ts"]);
});
