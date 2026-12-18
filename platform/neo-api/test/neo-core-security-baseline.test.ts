import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createObservability, type StructuredLogEvent } from "../src/shared/observability";
import { publicProgrammePaymentServer } from "./neo-core-public-payment-fixture";

test("Neo Core routes use shared per-surface buckets and log only bounded request metadata", async () => {
  const db = openTestDatabase();
  const events: StructuredLogEvent[] = [];
  const server = publicProgrammePaymentServer(db, {}, createObservability({ write: (line) => events.push(JSON.parse(line)) }));
  try {
    await runMigrations(db);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const marker = "synthetic-private-marker-167";
    const request = (path: string, method = "GET") => fetch(origin + path, {
      method, redirect: "manual", headers: { "x-request-id": marker, cookie: `test=${marker}` },
    });
    const routes = [
      { path: (id: string) => `/register/${id}/instance/draft/submission/upload`, method: "POST", rule: "neo-document-upload", max: 45, operation: "document_upload" },
      { path: (id: string) => `/workspace/documents/${id}/version`, method: "GET", rule: "neo-document-download", max: 30, operation: "document_download" },
      { path: (id: string) => `/seller/programmes/${id}/instance/review`, method: "GET", rule: "neo-application-review", max: 120, operation: "application_review" },
      { path: (id: string) => `/register/${id}/instance/draft/submission?status=${marker}`, method: "GET", rule: "registration", max: 60, operation: "submission_status" },
    ];
    for (const { path, method, rule, max, operation } of routes) {
      const first = await request(path(marker), method);
      assert.ok(first.status >= 400 && first.status < 429);
      assert.match(first.headers.get("x-request-id")!, /^req_[0-9a-f-]{36}$/);
      await first.arrayBuffer();
      assert.equal((await db.execute(
        "UPDATE rate_limit_buckets SET request_count = $1, reset_at = $2 WHERE split_part(bucket_key, ':', 1) = $3",
        [max, new Date(Date.now() + 60_000).toISOString(), rule],
      )).changes, 1);
      const blocked = await request(path("another-workspace"), method);
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get("retry-after")) > 0);
      assert.equal(blocked.headers.get("cache-control"), "private, no-store");
      await blocked.arrayBuffer();
      assert.deepEqual(events.slice(-2).map(({ operation: value, status }) => [value, status]), [
        [operation, first.status], [operation, 429],
      ]);
    }
    const buckets = await db.query<{ bucket_key: string }>("SELECT bucket_key FROM rate_limit_buckets");
    assert.equal(buckets.length, routes.length);
    for (const { bucket_key } of buckets) assert.match(bucket_key, /^[a-z-]+:[a-f0-9]{64}:(?:GET|POST):\/neo-core$/);
    await db.execute(`
      CREATE FUNCTION reject_baseline_rate_limit() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'synthetic-private-database-marker-167';
      END;
      $$;
      CREATE TRIGGER reject_baseline_rate_limit BEFORE INSERT ON rate_limit_buckets
      FOR EACH ROW EXECUTE FUNCTION reject_baseline_rate_limit();
    `);
    const failed = await request(routes[0]!.path(marker), "POST");
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { ok: false, error: "Request failed." });
    assert.equal(events.length, 9);
    for (const event of events) {
      assert.equal(event.event, "neo_core.operation");
      assert.equal(event.level, event.status === 500 ? "error" : event.status === 429 ? "warn" : "info");
      assert.ok(typeof event.durationMs === "number" && event.durationMs >= 0);
      assert.equal(event.traceId, event.requestId);
      assert.equal("path" in event || "remoteAddress" in event || "error" in event, false);
    }
    assert.equal(events.at(-1)?.outcome, "failed");
    assert.doesNotMatch(JSON.stringify(events), /synthetic-private|another-workspace/);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});
