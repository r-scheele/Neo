import assert from "node:assert/strict";
import test from "node:test";

import { staffPaths, staffQuery, STAFF_API_BASE } from "../src/features/homes/staff-operations/paths.ts";

// The mobile staff client and the backend lane must agree on every path.
// A wrong path here would silently turn a staff tool into an empty screen.
test("the staff client only calls paths the backend lane publishes", () => {
  assert.equal(STAFF_API_BASE, "/api/homes/staff-operations");
  assert.equal(staffPaths.overview(), "/api/homes/staff-operations/overview");
  assert.equal(staffPaths.card(), "/api/homes/staff-operations/card");
  assert.equal(staffPaths.moderation(), "/api/homes/staff-operations/moderation");
  assert.equal(staffPaths.reports(), "/api/homes/staff-operations/reports");
  assert.equal(staffPaths.passes(), "/api/homes/staff-operations/passes");
  assert.equal(staffPaths.activity(), "/api/homes/staff-operations/activity");
  assert.equal(staffPaths.dashboard(), "/api/homes/staff-operations/dashboard");
  assert.equal(staffPaths.launch(), "/api/homes/staff-operations/launch");
  assert.equal(staffPaths.approvedTesters(), "/api/homes/staff-operations/launch/testers");
  assert.equal(staffPaths.accessProducts(), "/api/homes/staff-operations/passes/products");
});

test("query parameters are sent only when they carry a value", () => {
  assert.equal(staffQuery({}), "");
  assert.equal(staffQuery({ status: undefined, area: "" }), "");
  assert.equal(staffQuery({ limit: 25, offset: 50 }), "?limit=25&offset=50");
  assert.equal(staffQuery({ category: "staff", subjectId: "abc" }), "?category=staff&subjectId=abc");
  assert.equal(staffPaths.activity({ category: "staff", limit: 10 }), "/api/homes/staff-operations/activity?category=staff&limit=10");
  assert.equal(staffPaths.participant("+2348000000901"), "/api/homes/staff-operations/passes/participant?phone=%2B2348000000901");
  assert.equal(staffPaths.dashboard({ from: "2026-10-01T00:00:00.000Z" }), "/api/homes/staff-operations/dashboard?from=2026-10-01T00%3A00%3A00.000Z");
});

test("subject identifiers are escaped inside the path", () => {
  assert.equal(staffPaths.reviewReport("report/../secret"), "/api/homes/staff-operations/reports/report%2F..%2Fsecret/review");
  assert.equal(staffPaths.moderationListing("listing 1"), "/api/homes/staff-operations/moderation/listing%201");
});

test("consequential actions always go through the stage and confirm pair", () => {
  assert.equal(staffPaths.stageAction("reject_listing"), "/api/homes/staff-operations/actions/reject_listing/stage");
  assert.equal(staffPaths.confirmAction("reject_listing"), "/api/homes/staff-operations/actions/reject_listing/confirm");
  assert.equal(staffPaths.stageAction("update_launch_flags"), "/api/homes/staff-operations/actions/update_launch_flags/stage");
  assert.equal(staffPaths.confirmAction("update_launch_flags"), "/api/homes/staff-operations/actions/update_launch_flags/confirm");
});
