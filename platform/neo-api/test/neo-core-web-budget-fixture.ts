import assert from "node:assert/strict";
import { once } from "node:events";
import { get, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync, gunzipSync } from "node:zlib";

export function assertNeoPageBudget(html: string, htmlBytes: number, gzipBytes: number) {
  const size = Buffer.byteLength(html);
  const gzip = gzipSync(html).length;
  assert.ok(size <= htmlBytes, `HTML weighs ${size} bytes (maximum ${htmlBytes})`);
  assert.ok(gzip <= gzipBytes, `Gzip weighs ${gzip} bytes (maximum ${gzipBytes})`);
  assert.doesNotMatch(html, /<(script|img|link|iframe|video|audio|svg)\b/i);
}

export async function assertNeoWireBudget(server: Server, path: string, cookie: string, gzipBytes: number, expectedText: RegExp) {
  server.listen(Number(process.env.NEO_TEST_WEB_BUDGET_PORT ?? 0), "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const site of ["same-origin", "none", undefined, "same-site", "cross-site"]) {
      const { response, body } = await new Promise<{ response: IncomingMessage; body: Buffer }>((resolve, reject) => {
        get(origin + path, { headers: { cookie, "Accept-Encoding": "gzip", ...(site && { "Sec-Fetch-Site": site }) } },
          async (response) => {
            try {
              const chunks: Buffer[] = [];
              for await (const chunk of response) chunks.push(chunk);
              resolve({ response, body: Buffer.concat(chunks) });
            } catch (error) { reject(error); }
          }).on("error", reject);
      });
      assert.equal(response.statusCode, 200, path);
      const compress = site === "same-origin" || site === "none";
      assert.equal(response.headers["content-encoding"], compress ? "gzip" : undefined, `Fetch site: ${site}`);
      assert.equal(response.headers["cache-control"], "private, no-store");
      assert.match(response.headers.vary ?? "", /Sec-Fetch-Site/);
      const html = compress ? gunzipSync(body) : body;
      assert.match(html.toString(), expectedText);
      if (compress) assert.ok(body.length <= gzipBytes && body.length < html.length, `Gzip response weighs ${body.length} bytes`);
      else assert.ok(body.length > gzipBytes, "Budget must exclude the identity response");
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}
