import assert from "node:assert/strict";
import test from "node:test";
import { startStaffTestRuntime } from "./homes-mobile-staff-operations-runtime";

test("canonical HTTP sign-in enforces staff permissions, audit persistence, input bounds, revocation and tenant isolation", async () => {
  const runtime = await startStaffTestRuntime();
  try {
    const request = async (path: string, token?: string, body?: unknown) => {
      const response = await fetch(`${runtime.url}/api/homes/${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const signIn = async (phone: string) => {
      const challenge = await request("auth/challenge", undefined, { phone });
      assert.equal(challenge.status, 200); assert.ok(challenge.body.verificationCodePreview);
      const verified = await request("auth/verify", undefined, { challengeId: challenge.body.challengeId, code: challenge.body.verificationCodePreview });
      assert.equal(verified.status, 200); return verified.body.token as string;
    };
    assert.equal((await request("staff-operations/overview")).status, 401);
    const ordinary = await signIn("+2348000000904");
    for (const path of ["overview", "moderation", "reports", "passes", "activity", "dashboard", "launch", "card"]) assert.equal((await request(`staff-operations/${path}`, ordinary)).status, 403);
    const support = await signIn("+2348000000902");
    assert.equal((await request("staff-operations/overview", support)).status, 200);
    assert.equal((await request("staff-operations/passes", support)).status, 403);
    const staff = await signIn("+2348000000901");
    const overview = await request("staff-operations/overview", staff);
    assert.equal(overview.status, 200); assert.equal(overview.body.capability.tenantId, "neo-homes"); assert.equal(overview.body.listings.length, 1);
    assert.equal((await request("staff-operations/actions/reject_listing/stage", ordinary, { subjectId: runtime.draft.listing.id, reason: "Escalate", staffRole: "super_admin" })).status, 403);
    assert.equal((await request("staff-operations/actions/reject_listing/stage", staff, { subjectId: runtime.draft.listing.id, reason: { injected: true } })).status, 400);
    assert.equal((await request("staff-operations/activity?limit=-1", staff)).status, 400);
    assert.equal((await request("staff-operations/moderation?limit=1&offset=1", staff)).body.listings.length, 0);
    assert.equal((await request("staff-operations/reports?limit=1&offset=1", staff)).body.reports.length, 0);
    const foreign = await request("staff-operations/actions/update_launch_flags/stage", staff, { subjectId: "other-tenant", reason: "Cross tenant", options: { flags: "{}" } });
    assert.equal(foreign.status, 403);
    const stage = await request("staff-operations/actions/reject_listing/stage", staff, { subjectId: runtime.draft.listing.id, reason: "Local QA unsuitable listing" });
    assert.equal(stage.status, 200);
    const confirmBody = { subjectId: runtime.draft.listing.id, token: stage.body.token };
    assert.equal((await request("staff-operations/actions/reject_listing/confirm", staff, confirmBody)).status, 200);
    assert.equal((await request("staff-operations/actions/reject_listing/confirm", staff, confirmBody)).status, 400);
    const refreshed = await request("staff-operations/moderation", staff); assert.equal(refreshed.body.listings[0].status, "rejected");
    const history = await request("staff-operations/activity?category=staff", staff); assert.ok(history.body.entries.some((entry: { summary: string }) => entry.summary.includes("Local QA unsuitable listing")));
    await runtime.db.execute("UPDATE users SET roles_json = '[]' WHERE id = $1", [runtime.staff.id]);
    assert.equal((await request("staff-operations/overview", staff)).status, 403);
    await request("auth/sign-out", ordinary, {});
    assert.equal((await request("staff-operations/overview", ordinary)).status, 401);
  } finally { await runtime.close(); }
});
