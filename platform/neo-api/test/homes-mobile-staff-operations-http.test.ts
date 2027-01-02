import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { findUserByPhoneNumber } from "../src/commerce/commerce";
import { approveHomesStaffHandoff, HOMES_STAFF_PROOF_COOKIE, HOMES_STAFF_PROOF_HEADER } from "../src/homes/homes-staff-authorization";
import { insertAdminSession } from "./homes-erasure-fixture";
import { startStaffTestRuntime } from "./homes-mobile-staff-operations-runtime";

test("canonical HTTP sign-in enforces staff permissions, audit persistence, input bounds, revocation and tenant isolation", async () => {
  const runtime = await startStaffTestRuntime();
  try {
    // A staff proof travels alongside its own Homes Bearer token: native in a header, web in a Homes-scoped cookie.
    const proofs = new Map<string, Record<string, string>>();
    const natives = new Set<string>();
    const request = async (path: string, token?: string, body?: unknown, extra: Record<string, string> = {}) => {
      const response = await fetch(`${runtime.url}/api/homes/${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(token && natives.has(token) ? { "x-roam-platform": "native" } : {}), ...(token ? proofs.get(token) ?? {} : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, any>, cookie: response.headers.get("set-cookie") };
    };
    const signIn = async (phone: string, native = false) => {
      const challenge = await request("auth/challenge", undefined, { phone });
      assert.equal(challenge.status, 200); assert.ok(challenge.body.verificationCodePreview);
      const verified = await request("auth/verify", undefined, { challengeId: challenge.body.challengeId, code: challenge.body.verificationCodePreview }, native ? { "x-roam-platform": "native" } : {});
      assert.equal(verified.status, 200);
      const token = verified.body.token as string;
      if (native) natives.add(token);
      return token;
    };
    // Stage from the Homes session, approve with a live stepped-up admin session of the same user, redeem.
    const elevate = async (token: string, phone: string) => {
      const verifier = randomBytes(32).toString("base64url");
      const staged = await request("staff/handoff", token, { verifierHash: createHash("sha256").update(verifier).digest("hex") });
      assert.equal(staged.status, 200);
      const user = await findUserByPhoneNumber(runtime.db, phone);
      await approveHomesStaffHandoff(runtime.db, { handoffId: staged.body.handoffId, adminSessionId: await insertAdminSession(runtime.db, user!.id) });
      const redeemed = await request(`staff/handoff/${staged.body.handoffId}/redeem`, token, { verifier });
      assert.equal(redeemed.status, 200);
      if (natives.has(token)) {
        assert.ok(redeemed.body.staffProof); assert.equal(redeemed.cookie, null);
        proofs.set(token, { [HOMES_STAFF_PROOF_HEADER]: redeemed.body.staffProof });
      } else {
        assert.equal(redeemed.body.staffProof, undefined);
        assert.match(redeemed.cookie ?? "", new RegExp(`^${HOMES_STAFF_PROOF_COOKIE}=[^;]+; HttpOnly; SameSite=Strict; Path=/api/homes; Max-Age=\\d+`));
        proofs.set(token, { cookie: redeemed.cookie!.split(";")[0] });
      }
    };
    assert.equal((await request("staff-operations/overview")).status, 401);
    const ordinary = await signIn("+2348000000904");
    for (const path of ["overview", "moderation", "reports", "passes", "activity", "dashboard", "launch", "card"]) assert.equal((await request(`staff-operations/${path}`, ordinary)).status, 403);
    assert.equal((await request("staff/handoff", ordinary, { verifierHash: "a".repeat(64) })).status, 403);
    const support = await signIn("+2348000000902");
    assert.equal((await request("staff-operations/overview", support)).status, 403);
    await elevate(support, "+2348000000902");
    assert.equal((await request("staff-operations/overview", support)).status, 200);
    assert.equal((await request("staff-operations/passes", support)).status, 403);
    const staff = await signIn("+2348000000901", true);
    assert.equal((await request("staff-operations/overview", staff)).status, 403);
    assert.equal((await request("auth/session?view=restore", staff)).body.session.isStaff, false);
    await elevate(staff, "+2348000000901");
    const restored = await request("auth/session?view=restore", staff);
    assert.equal(restored.body.session.isStaff, true);
    assert.deepEqual(restored.body.session, (await request("auth/session", staff)).body.session);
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
