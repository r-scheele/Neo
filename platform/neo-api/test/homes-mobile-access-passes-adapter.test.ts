import assert from "node:assert/strict";
import test from "node:test";

import type { HomesMobileRouteContext } from "../src/homes/homes-mobile-router";
import { handleHomesMobileAccessPassRoute } from "../src/homes/mobile-access-passes/access-pass-http";

function context(pathname: string) {
  const queries: unknown[][] = [];
  const responses: { status: number; body: unknown }[] = [];
  const ctx = {
    pathname,
    method: "GET",
    env: { HOMES_URGENCY_ACCESS_ENABLED: true },
    requireSession: async () => ({ tenantId: "session-tenant", participantId: "session-owner" }),
    readJsonBody: async () => { throw new Error("Unexpected body read"); },
    db: {
      query: async (_sql: string, params: unknown[]) => { queries.push(params); return []; },
    },
    sendJson: (status: number, body: unknown) => responses.push({ status, body }),
  } as unknown as HomesMobileRouteContext;
  return { ctx, queries, responses };
}

test("canonical adapter scopes history to the shared session", async () => {
  const { ctx, queries, responses } = context("/api/homes/access-passes/history");
  assert.equal(await handleHomesMobileAccessPassRoute(ctx), true);
  assert.deepEqual(queries, [["session-tenant", "session-owner", 50]]);
  assert.deepEqual(responses, [{ status: 200, body: { checkouts: [] } }]);
});

test("canonical adapter respects the feature flag and rejects signed-out access", async () => {
  const { ctx, queries, responses } = context("/api/homes/access-passes");
  ctx.env.HOMES_URGENCY_ACCESS_ENABLED = false;
  assert.equal(await handleHomesMobileAccessPassRoute(ctx), true);
  assert.equal(responses[0]?.status, 503);
  assert.deepEqual(queries, []);
  ctx.requireSession = async () => { throw new Error("Signed out"); };
  await assert.rejects(() => handleHomesMobileAccessPassRoute(ctx), /Signed out/);
});

test("canonical adapter leaves other routes alone and never invents a payment callback", async () => {
  const { ctx, queries, responses } = context("/api/homes/access-passes-other/history");
  ctx.requireSession = async () => { throw new Error("Unexpected session read"); };
  assert.equal(await handleHomesMobileAccessPassRoute(ctx), false);
  ctx.pathname = "/api/homes/access-passes/webhook";
  ctx.method = "POST";
  assert.equal(await handleHomesMobileAccessPassRoute(ctx), true);
  assert.deepEqual(responses, [{ status: 503, body: { error: "No payment provider callback is configured." } }]);
  assert.deepEqual(queries, []);
});
