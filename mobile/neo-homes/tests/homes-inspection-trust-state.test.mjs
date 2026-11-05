import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cancellationOutcome,
  canCancel,
  canDispute,
  canReschedule,
  formatNaira,
  formatSlotTime,
  inspectionDisputeReviewAlert,
  requestStatusCopy,
  sortAgents,
  trustSummaryLines,
  verificationCopy,
} from "../src/features/homes/inspection-trust/state.ts";
import { createInspectionTrustClient, InspectionTrustError, inspectionTrustErrorMessage } from "../src/features/homes/inspection-trust/client.ts";

const NOW = Date.parse("2026-10-21T09:00:00.000Z");

test("staff escalation reaches the participant as open follow-up, retaining the report and recorded reason", () => {
  const alert = inspectionDisputeReviewAlert({ status: "disputed", disputeReview: { status: "reviewing",
    reason: "Water reliability needs clarification.", escalatedAt: "2026-11-04T19:00:00Z", updatedAt: "2026-11-04T19:00:00Z" } });
  assert.equal(alert.title, "Further review requested");
  assert.match(alert.detail, /Water reliability needs clarification/);
  assert.match(alert.detail, /remains open/);
  assert.match(alert.detail, /report stays on file/);
});

test("a final dispute decision takes precedence over past escalation and never claims property approval", () => {
  const alert = inspectionDisputeReviewAlert({ status: "disputed", disputeReview: { status: "resolved",
    reason: "Private staff note.", escalatedAt: "2026-11-04T19:00:00Z", updatedAt: "2026-11-04T20:00:00Z" } });
  assert.equal(alert.title, "Dispute resolved");
  assert.doesNotMatch(alert.detail, /Private staff note/);
  assert.match(alert.detail, /not a property approval/);
  assert.equal(inspectionDisputeReviewAlert({ status: "confirmed" }), null);
});

test("Nigerian visit times do not change when the device uses another timezone", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "America/Toronto";
    assert.match(formatSlotTime("2026-11-04T16:15:00.000Z"), /17:15.*WAT|05:15.*WAT/);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

const agent = (overrides = {}) => ({
  id: "agent-1",
  displayName: "Amina Bello",
  city: "Lekki",
  serviceArea: "Lekki",
  services: ["listing_inspection"],
  languages: ["en"],
  inspectionFeeMinorUnits: 4_500_000,
  currency: "NGN",
  feeCadence: "per_inspection",
  cancellationWindowHours: 48,
  cancellationFeeMinorUnits: 1_500_000,
  scopeSummary: "Room by room check",
  approvalExpiresAt: "2027-01-01T00:00:00.000Z",
  rating: { average: 4.5, count: 4 },
  openSlotCount: 2,
  ...overrides,
});

const booking = (overrides = {}) => ({
  id: "booking-1",
  tenantId: "neo",
  requestId: "request-1",
  agentId: "agent-1",
  slotId: "slot-1",
  listingId: "listing-1",
  requesterParticipantId: "guest-1",
  status: "confirmed",
  startsAt: "2026-10-23T09:00:00.000Z",
  endsAt: "2026-10-23T11:00:00.000Z",
  feeMinorUnits: 4_500_000,
  currency: "NGN",
  cancellationWindowHours: 48,
  cancellationFeeMinorUnits: 1_500_000,
  scope: "Room by room check",
  confirmedAt: "2026-10-20T09:00:00.000Z",
  version: 1,
  createdAt: "2026-10-20T09:00:00.000Z",
  updatedAt: "2026-10-20T09:00:00.000Z",
  ...overrides,
});

test("naira amounts read from the minor units the records hold", () => {
  assert.equal(formatNaira(4_500_000), "₦45,000");
  assert.equal(formatNaira(0), "₦0");
  assert.equal(formatNaira(150_000), "₦1,500");
});

test("every request status has its own words", () => {
  const statuses = ["pending_assignment", "awaiting_confirmation", "confirmed", "in_progress", "completed", "cancelled", "expired", "disputed"];
  const labels = new Set();
  for (const status of statuses) {
    const copy = requestStatusCopy(status);
    assert.ok(copy.label.length > 0, `${status} needs a label`);
    assert.ok(copy.detail.length > 0, `${status} needs a detail`);
    labels.add(copy.label);
  }
  assert.equal(labels.size, statuses.length, "no two statuses share a label");
  assert.match(requestStatusCopy("pending_assignment").label, /pending/i);
  assert.match(requestStatusCopy("awaiting_confirmation").label, /quote/i);
});

test("a verification is only good while it is live", () => {
  assert.equal(verificationCopy("verified").tone, "good");
  assert.equal(verificationCopy("pending_review").tone, "progress");
  assert.equal(verificationCopy("expired").tone, "bad");
  assert.equal(verificationCopy("revoked").tone, "bad");
  assert.equal(verificationCopy("unverified").tone, "neutral");
});

test("the cancellation rule comes from the quote the guest confirmed", () => {
  const soon = booking({ startsAt: "2026-10-22T09:00:00.000Z" });
  const later = booking({ startsAt: "2026-10-30T09:00:00.000Z" });
  const inside = cancellationOutcome(soon, NOW);
  const outside = cancellationOutcome(later, NOW);
  assert.equal(inside.insideWindow, false);
  assert.equal(inside.feeMinorUnits, 1_500_000, "late cancellation uses the quoted fee");
  assert.equal(outside.insideWindow, true);
  assert.equal(outside.feeMinorUnits, 0, "cancelling before the deadline is free");
  assert.equal(cancellationOutcome(booking(), NOW).feeMinorUnits, 0, "the exact deadline is free");
  assert.equal(canCancel(soon, NOW), true);
  assert.equal(canCancel(booking({ status: "cancelled" }), NOW), false);
  assert.equal(canReschedule(soon, NOW), true);
  assert.equal(canReschedule(booking({ startsAt: "2026-10-20T09:00:00.000Z" }), NOW), false);
  assert.equal(canDispute(booking({ status: "completed" })), true);
  assert.equal(canDispute(soon), false);
});

test("agents with open times come first, then the cheaper one", () => {
  const sorted = sortAgents([
    agent({ id: "a", openSlotCount: 0, inspectionFeeMinorUnits: 1_000_000 }),
    agent({ id: "b", openSlotCount: 2, inspectionFeeMinorUnits: 4_000_000 }),
    agent({ id: "c", openSlotCount: 2, inspectionFeeMinorUnits: 2_000_000 }),
  ]);
  assert.deepEqual(sorted.map((item) => item.id), ["c", "b", "a"]);
});

test("an open inspection changes cancellation cost when its deadline passes", () => {
  const current = booking();
  const deadline = Date.parse(current.startsAt) - current.cancellationWindowHours * 3_600_000;
  assert.equal(cancellationOutcome(current, deadline - 1).feeMinorUnits, 0);
  assert.equal(cancellationOutcome(current, deadline).feeMinorUnits, 0);
  assert.equal(cancellationOutcome(current, deadline + 1).feeMinorUnits, current.cancellationFeeMinorUnits);
  assert.equal(canCancel(current, Date.parse(current.startsAt)), false);
  assert.equal(canReschedule(current, Date.parse(current.startsAt)), false);
});

test("the trust card shows what was checked and never accuses anybody", () => {
  const lines = trustSummaryLines({
    listingId: "listing-1",
    verification: { state: "pending_review", evidenceVersion: 2 },
    inspections: { total: 1, completed: 1, reportAvailable: true },
    identity: { level: "none", status: "none" },
    reputation: { publishedListings: 1, completedInspections: 1 },
  });
  const text = lines.map((line) => `${line.label} ${line.value}`).join(" ");
  assert.match(text, /Under review/);
  assert.match(text, /Not checked yet/);
  assert.doesNotMatch(text, /fraud|duplicate|scam|liar/i, "the public trust card never names a signal");
});

test("the client speaks the paths the backend route manifest declares", async () => {
  const calls = [];
  const client = createInspectionTrustClient({
    async request(input) {
      calls.push(input);
      if (input.path.endsWith("/agents")) return { agents: [], supplyAvailable: false };
      if (input.path.endsWith("/confirm")) return { request: {}, booking: {} };
      return {};
    },
  });

  await client.listAgents("listing 1");
  assert.equal(calls[0].path, "/api/homes/inspection-trust/listings/listing%201/agents");
  assert.equal(calls[0].method, "GET");

  await client.confirm({ requestId: "request-1", slotId: "slot-1", expectedQuoteVersion: 3 });
  assert.equal(calls[1].path, "/api/homes/inspection-trust/requests/request-1/confirm");
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].body.expectedQuoteVersion, 3);
  assert.ok(calls[1].body.sourceEventId, "a confirm always carries a source event id");
});

test("a stale quote reads as a quote that changed", () => {
  assert.match(inspectionTrustErrorMessage("stale_quote", "fallback"), /quote changed/i);
  assert.match(inspectionTrustErrorMessage("slot_taken", "fallback"), /taken/i);
  assert.equal(inspectionTrustErrorMessage("unknown_code", "fallback"), "fallback");
  const error = new InspectionTrustError("stale_quote", "changed", 409);
  assert.equal(error.status, 409);
  assert.equal(error.name, "InspectionTrustError");
});

test("an uncertain client retry reuses its action key", async () => {
  const calls = [];
  const client = createInspectionTrustClient({ async request(input) {
    calls.push(input);
    if (calls.length === 1) throw new InspectionTrustError("not_connected", "Lost response");
    return { request: { id: "stored-request" } };
  } });
  const input = { listingId: "listing-1", scope: "Check condition" };
  await assert.rejects(() => client.createRequest(input));
  await client.createRequest(input);
  assert.equal(calls[0].body.sourceEventId, calls[1].body.sourceEventId);
  await client.createRequest(input);
  assert.notEqual(calls[1].body.sourceEventId, calls[2].body.sourceEventId, "a new intentional request after success gets a new key");
});

test("private inspector photo upload and report use the canonical feature client with stable retry keys", async () => {
  const calls = [];
  let failed = false;
  const client = createInspectionTrustClient({ async request(input) {
    calls.push(input);
    if (input.path.endsWith("/evidence/photo") && !failed) { failed = true; throw new Error("uncertain connection"); }
    return input.path.endsWith("/report") ? { report: { id: "report-test" } } : { evidence: { id: "photo-test" } };
  } });
  const photo = { requestId: "request/1", bookingId: "book-1", base64: "test-bytes", contentType: "image/jpeg", notes: "Test only", sourceEventId: "photo-selection-1" };
  await assert.rejects(() => client.uploadPhoto(photo), /uncertain/);
  assert.deepEqual(await client.uploadPhoto(photo), { id: "photo-test" });
  assert.equal(calls[0].path, "/api/homes/inspection-trust/requests/request%2F1/evidence/photo");
  assert.equal(calls[0].body.sourceEventId, calls[1].body.sourceEventId);
  assert.equal(calls[1].body.bookingId, "book-1");
  assert.equal("participantId" in calls[1].body, false);
  assert.equal("ownerParticipantId" in calls[1].body, false);
  assert.deepEqual(await client.submitReport({ requestId: "request/1", bookingId: "book-1", summary: "Observed", findings: "Test", checklist: { condition: "Observed" } }), { id: "report-test" });
  assert.equal(calls[2].path, "/api/homes/inspection-trust/requests/request%2F1/report");
});

test("cancellation sends the reviewed fee and photo replacements keep explicit distinct retry identities", async () => {
  const calls = [];
  const client = createInspectionTrustClient({ async request(input) { calls.push(input); if (input.path.endsWith("/evidence/photo")) throw new Error("offline"); return { booking: { id: "cancelled" } }; } });
  await client.cancel({ requestId: "r1", bookingId: "b1", expectedCancellationFeeMinorUnits: 500000 });
  assert.equal(calls[0].body.expectedCancellationFeeMinorUnits, 500000);
  for (let index = 0; index < 40; index++) {
    await assert.rejects(() => client.uploadPhoto({ requestId: "r1", bookingId: "b1", base64: `fixture-${index}`, contentType: "image/jpeg", sourceEventId: `selected-${index}` }), /offline/);
  }
  assert.equal(new Set(calls.slice(1).map(call => call.body.sourceEventId)).size, 40);
  assert.equal(calls.at(-1).body.sourceEventId, "selected-39");
});

test("feature transport preserves the server fee message through the shared authenticated fetch", async () => {
  const { readFileSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const vm = await import("node:vm");
  const ts = createRequire(import.meta.url)("typescript");
  const code = ts.transpileModule(readFileSync(new URL("../src/features/homes/inspection-trust/transport.ts", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  const calls = [];
  vm.runInNewContext(code, { exports, require: (name) => {
    if (name === "./client") return { InspectionTrustError };
    if (name === "@/lib/local-api") return { apiFetch: async (path, init) => { calls.push({ path, init }); return { ok: false, status: 409, json: async () => ({ error: "stale_cancellation_fee", message: "The fee changed to NGN 5000.00. Refresh and review it." }) }; } };
    throw new Error(`Unexpected import: ${name}`);
  } });
  const transport = exports.createAppInspectionTrustTransport();
  await assert.rejects(() => transport.request({ method: "POST", path: "/api/homes/inspection-trust/requests/test/cancel", body: { expectedCancellationFeeMinorUnits: 0 } }), error => error.code === "stale_cancellation_fee" && error.status === 409 && error.message.includes("5000.00"));
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].init.body).expectedCancellationFeeMinorUnits, 0);
});
