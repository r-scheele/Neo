import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { encodeText, isPublicPath, publicReply } from "../src/shared/http-compression";

const env: RuntimeEnv = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test", PROCESS_ROLE: "web",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, AUTH_SESSION_SECRET: "http-compression-secret",
};
const STYLESHEET = "/assets/web/neo-web-system.css";

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };

/** Raw HTTP: fetch would decompress the body and hide what went over the wire. */
function call(port: number, path: string, headers: Record<string, string> = {}, method = "GET", body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method, headers, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function withServer(run: (port: number) => Promise<void>, more: Partial<RuntimeEnv> = {}): Promise<void> {
  const db = openTestDatabase();
  let server: Server | undefined;
  try {
    await runMigrations(db);
    server = createAppServer({ db, env: { ...env, ...more } });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    await run((server.address() as AddressInfo).port);
  } finally {
    if (server?.listening) await new Promise((resolve) => server!.close(resolve));
    await db.close();
  }
}

test("public text is sent compressed once and a returning visitor gets 304", async () => {
  await withServer(async (port) => {
    for (const path of ["/", "/privacy", "/terms", "/data-deletion", "/docs", "/docs/openapi.json", STYLESHEET, "/assets/swagger-ui/swagger-ui-bundle.js", "/assets/landing/city/main.js"]) {
      const plain = await call(port, path);
      assert.equal(plain.status, 200, path);
      assert.equal(plain.headers["content-encoding"], undefined, path);
      assert.equal(plain.headers["content-length"], String(plain.body.length), path);

      const zipped = await call(port, path, { "Accept-Encoding": "gzip, deflate, br" });
      assert.equal(zipped.headers["content-encoding"], "gzip", path);
      assert.equal(zipped.headers["content-length"], String(zipped.body.length), path);
      assert.equal(zipped.headers["content-type"], plain.headers["content-type"], path);
      assert.equal(zipped.headers["cache-control"], plain.headers["cache-control"], path);
      assert.ok(zipped.body.length * 2 < plain.body.length, `${path}: ${zipped.body.length} of ${plain.body.length} bytes`);
      assert.deepEqual(gunzipSync(zipped.body), plain.body, path);

      const etag = zipped.headers.etag;
      assert.match(etag ?? "", /^W\/"[\w-]{43}"$/, path);
      for (const reply of [plain, zipped]) {
        assert.equal(reply.headers.etag, etag, path);
        assert.equal(reply.headers.vary, "Accept-Encoding", path);
      }

      for (const known of [etag!, etag!.slice(2), `"old", ${etag}`]) {
        const unchanged = await call(port, path, { "Accept-Encoding": "gzip", "If-None-Match": known });
        assert.equal(unchanged.status, 304, path);
        assert.equal(unchanged.body.length, 0, path);
        assert.equal(unchanged.headers.etag, etag, path);
        assert.equal(unchanged.headers.vary, "Accept-Encoding", path);
        assert.equal(unchanged.headers["cache-control"], plain.headers["cache-control"], path);
      }
      assert.equal((await call(port, path, { "If-None-Match": 'W/"old"' })).status, 200, path);
    }
    assert.equal((await call(port, STYLESHEET, { "Accept-Encoding": "gzip;q=0, *;q=1" })).headers["content-encoding"], undefined);
    // Uptime checks may use HEAD, so its answer stays what it was.
    for (const path of ["/", "/ready", STYLESHEET]) {
      const head = await call(port, path, {}, "HEAD");
      assert.deepEqual([head.status, head.headers.etag, head.headers["content-encoding"]], [200, undefined, undefined], path);
    }
  });
});

test("the docs host compresses its pages and answers 304, and a missing page stays plain", async () => {
  await withServer(async (port) => {
    const browser = { Host: "docs.neo.test", "Accept-Encoding": "gzip" };
    const page = await call(port, "/", browser);
    assert.deepEqual([page.status, page.headers["content-encoding"]], [200, "gzip"]);
    assert.match(gunzipSync(page.body).toString(), /<html/);
    assert.equal((await call(port, "/", { ...browser, "If-None-Match": page.headers.etag! })).status, 304);
    const missing = await call(port, "/no-such-page", browser);
    assert.deepEqual([missing.status, missing.headers["content-encoding"], missing.headers.etag], [404, undefined, undefined]);
  }, { DOCS_URL: "https://docs.neo.test" });
});

test("images and fonts keep their bytes and gain a validator", async () => {
  await withServer(async (port) => {
    for (const [path, file] of [
      ["/assets/brand/neo/neo-mark.png", "../assets/brand/neo/neo-mark.png"],
      ["/assets/fonts/ojuju/Ojuju.woff2", "../assets/fonts/ojuju/Ojuju.woff2"],
      ["/assets/landing/neo-main-street.avif", "../../../landing/assets/neo-main-street.avif"],
    ]) {
      const image = await call(port, path, { "Accept-Encoding": "gzip" });
      assert.equal(image.headers["content-encoding"], undefined, path);
      assert.equal(image.headers.vary, undefined, path);
      assert.deepEqual(image.body, readFileSync(new URL(file, import.meta.url)), path);
      const again = await call(port, path, { "If-None-Match": image.headers.etag! });
      assert.equal(again.status, 304, path);
      assert.equal(again.body.length, 0, path);
    }
  });
});

test("answers with secrets or private data stay plain", async () => {
  await withServer(async (port) => {
    const json = { "Content-Type": "application/json" };
    const browser = { "Accept-Encoding": "gzip", "Sec-Fetch-Site": "same-origin" };
    const challenge = await call(port, "/api/homes/auth/challenge", { ...json, ...browser }, "POST", JSON.stringify({ phone: "0800 000 0071" }));
    const { challengeId, verificationCodePreview: code } = JSON.parse(challenge.body.toString());
    const verified = await call(port, "/api/homes/auth/verify", { ...json, ...browser, "x-roam-platform": "native" }, "POST", JSON.stringify({ challengeId, code }));
    assert.equal(verified.status, 200);
    const authorization = `Bearer ${JSON.parse(verified.body.toString()).token}`;

    const secret: Reply[] = [challenge, verified];
    for (const path of ["/api/homes/auth/session", "/api/homes/me", "/api/homes/listings", "/api/homes/connections/connections", "/api/homes/search-agent/matches"]) {
      secret.push(await call(port, path, { authorization, ...browser }));
    }
    for (const path of ["/seller/claim", "/admin/claim", "/creator/claim", "/orders/NEO-1", "/waitlist", "/health", "/health/providers", "/webhooks/whatsapp"]) {
      secret.push(await call(port, path, browser));
    }
    for (const path of ["/webhooks/whatsapp", "/webhooks/whatsapp/flows", "/webhooks/paystack"]) {
      secret.push(await call(port, path, { ...json, ...browser }, "POST", "{}"));
    }
    for (const reply of secret) {
      assert.equal(reply.headers["content-encoding"], undefined);
      assert.equal(reply.headers.etag, undefined);
      assert.equal(reply.headers.vary, undefined);
    }
  });
});

test("only pages without a secret are on the public list", () => {
  for (const path of ["/", "/privacy", "/docs", "/docs/api-reference", "/robots.txt", "/sitemap.xml", "/stores/shop", "/stores/shop/products/1", STYLESHEET]) {
    assert.equal(isPublicPath(path), true, path);
  }
  for (const path of ["/stores/shop/products/1/checkout", "/orders/NEO-1", "/orders/NEO-1/verify", "/seller", "/seller/payouts", "/admin", "/admin/verify", "/creator/payouts",
    "/workspace", "/workspace/programmes", "/deals/CODE", "/r/CODE", "/product-images/1", "/homes/photos/1", "/waitlist", "/health", "/webhooks/whatsapp/flows", "/api/homes/me", "/assets", "//docs"]) {
    assert.equal(isPublicPath(path), false, path);
  }
});

test("a server file is compressed once, and small or incompressible text stays as it is", async () => {
  const file = Buffer.from("neo ".repeat(5_000));
  const replies = await Promise.all(Array.from({ length: 50 }, () => publicReply({ acceptEncoding: "gzip" }, "text/css; charset=utf-8", file)));
  assert.equal(new Set(replies.map((reply) => reply.body)).size, 1, "every request must share one compressed copy");
  assert.notEqual(replies[0]!.body, file);

  assert.equal((await encodeText("a".repeat(511), "gzip")).headers["Content-Encoding"], undefined);
  assert.equal((await encodeText("₦".repeat(400), undefined)).headers["Content-Length"], "1200");
  const large = "Neo ₦ ".repeat(4_000_000);
  const encoded = await encodeText(large, "gzip");
  assert.equal(gunzipSync(encoded.body).toString(), large);
});

test("a visitor who leaves during compression does not disturb the next one", async () => {
  await withServer(async (port) => {
    await Promise.all(Array.from({ length: 50 }, () => new Promise<void>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write("GET /docs HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip\r\n\r\n", () => { socket.destroy(); resolve(); });
      });
      socket.on("error", reject);
    })));
    const replies = await Promise.all(Array.from({ length: 50 }, () => call(port, "/docs", { "Accept-Encoding": "gzip" })));
    const page = gunzipSync(replies[0]!.body);
    for (const reply of replies) assert.deepEqual(gunzipSync(reply.body), page);
  });
});
