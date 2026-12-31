import assert from "node:assert/strict";
import test from "node:test";

import { declareFlow, isDeclaredFlow } from "../src/shared/presentation/flow-selection";
import { renderPresentation } from "../src/shared/presentation/renderer";
import { selectPresentation } from "../src/shared/presentation/selector";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES } from "../src/shared/presentation/selector";
import { interaction, NOW, WINDOW_OPEN } from "./presentation-test-helpers";

const caps = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES;

function flowInteraction() {
  return interaction({
    purpose: "appointments.book",
    body: "Open the booking form to choose a slot.",
    publishedFlowReference: { flowId: "flow-appt-1", screen: "APPOINTMENT", buttonText: "Open" },
  });
}

const eligibility = (declared = [declareFlow("flow-appt-1", "whatsapp.homes", "production", "appointments.book")]) => ({
  route: "whatsapp.homes",
  environment: "production",
  declared,
});

function renderOpts(over: Record<string, unknown> = {}) {
  return {
    deliveryEligibility: { mode: "in_session" } as const,
    offerId: "offer-1",
    now: NOW,
    flowToken: "token-1",
    flowFailureText: "Reply to continue.",
    ...over,
  };
}

test("a declared Flow for the route+environment+purpose renders a flow component", () => {
  const result = renderPresentation(flowInteraction(), caps, { ...renderOpts(), flowEligibility: eligibility() });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  assert.equal(result.payload.interactive?.type, "flow");
  assert.equal(result.decision.reason, "flow_supplied");
});

test("an undeclared Flow falls back to text, never emitting a Flow", () => {
  const result = renderPresentation(flowInteraction(), caps, { ...renderOpts(), flowEligibility: eligibility([]) });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  assert.equal(result.payload.messageType, "text");
  assert.equal(result.payload.interactive, undefined);
  assert.equal(result.decision.reason, "flow_text_fallback");
  assert.equal(result.decision.fallbackReason, "flow_not_declared");
});

test("a Flow declared for a different environment or purpose falls back to text", () => {
  const wrongEnvironment = renderPresentation(flowInteraction(), caps, {
    ...renderOpts(),
    flowEligibility: { route: "whatsapp.homes", environment: "staging", declared: [declareFlow("flow-appt-1", "whatsapp.homes", "production", "appointments.book")] },
  });
  assert.equal(wrongEnvironment.status, "rendered");
  if (wrongEnvironment.status !== "rendered") throw new Error("unreachable");
  assert.equal(wrongEnvironment.decision.reason, "flow_text_fallback");
  assert.equal(wrongEnvironment.decision.fallbackReason, "flow_not_declared");
});

test("a declared Flow with no token falls back to text without duplicating the offer", () => {
  const flow = renderPresentation(flowInteraction(), caps, { ...renderOpts(), flowEligibility: eligibility() });
  assert.equal(flow.status, "rendered");
  if (flow.status !== "rendered") throw new Error("unreachable");
  assert.equal(flow.payload.interactive?.type, "flow");

  const fallback = renderPresentation(flowInteraction(), caps, { ...renderOpts(), flowToken: undefined, flowEligibility: eligibility() });
  assert.equal(fallback.status, "rendered");
  if (fallback.status !== "rendered") throw new Error("unreachable");
  assert.equal(fallback.payload.messageType, "text");
  assert.equal(fallback.decision.reason, "flow_text_fallback");
  assert.equal(fallback.decision.fallbackReason, "flow_unavailable");
  // Same offer id and no resolvable controls -> no duplicated operation.
  assert.equal(fallback.offer.offerId, flow.offer.offerId);
  assert.equal(fallback.offer.controls.length, 0);
});

test("a declared Flow whose body is over the limit falls back to text", () => {
  const long = interaction({
    purpose: "appointments.book",
    body: "Q".repeat(1025),
    publishedFlowReference: { flowId: "flow-appt-1", screen: "APPOINTMENT", buttonText: "Open" },
  });
  const result = renderPresentation(long, caps, { ...renderOpts(), flowEligibility: eligibility() });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  assert.equal(result.payload.messageType, "text");
  assert.equal(result.decision.reason, "body_too_long");
});

test("every Flow fallback states how to continue, or fails", () => {
  const long = { ...flowInteraction(), body: "Q".repeat(1025) };
  const cases = [
    [flowInteraction(), { flowEligibility: eligibility([]) }],
    [flowInteraction(), { flowEligibility: eligibility(), flowToken: undefined }],
    [long, { flowEligibility: eligibility() }],
  ] as const;
  for (const [source, over] of cases) {
    const result = renderPresentation(source, caps, { ...renderOpts(), ...over });
    assert.equal(result.status, "rendered");
    if (result.status !== "rendered") throw new Error("unreachable");
    const text = [result.payload, ...result.continuationPayloads].map((payload) => payload.body).join("\n");
    assert.ok(text.endsWith("Reply to continue."), text);
    for (const flowFailureText of [undefined, "  "]) {
      assert.equal(renderPresentation(source, caps, { ...renderOpts(), ...over, flowFailureText }).status, "failed");
    }
  }
});

test("a Flow fallback with a trusted link continues through the link", () => {
  const linked = { ...flowInteraction(), trustedLink: { url: "https://example.com/book", buttonText: "Book online" } };
  const result = renderPresentation(linked, caps, { ...renderOpts(), flowFailureText: undefined, flowEligibility: eligibility([]) });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  assert.equal(result.payload.interactive?.type, "cta_url");
});

test("legacy flow behaviour is unchanged when no flow eligibility is declared", () => {
  const flow = selectPresentation(flowInteraction(), caps, { deliveryEligibility: { mode: "in_session" }, flowToken: "token-1" });
  assert.equal(flow.component, "flow");

  const noToken = selectPresentation(flowInteraction(), caps, WINDOW_OPEN);
  assert.equal(noToken.component, "failed");
  assert.equal(noToken.reason, "no_way_forward");

  const long = interaction({ purpose: "appointments.book", body: "Q".repeat(1025), publishedFlowReference: { flowId: "f", screen: "S", buttonText: "Open" } });
  const tooLong = selectPresentation(long, caps, { deliveryEligibility: { mode: "in_session" }, flowToken: "token-1" });
  assert.equal(tooLong.component, "failed");
  assert.equal(tooLong.reason, "body_too_long");
});

test("a rendered Flow uses the caller-supplied token and reference flow id verbatim", () => {
  const result = renderPresentation(flowInteraction(), caps, { ...renderOpts(), flowEligibility: eligibility() });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  assert.equal(result.payload.interactive?.type, "flow");
  if (result.payload.interactive?.type !== "flow") throw new Error("unreachable");
  assert.equal(result.payload.interactive.flowToken, "token-1");
  assert.equal(result.payload.interactive.flowId, "flow-appt-1");
});

test("isDeclaredFlow matches the exact id, route, environment and purpose", () => {
  const declared = [declareFlow("f1", "r", "prod", "p1")];
  assert.equal(isDeclaredFlow("f1", declared, { route: "r", environment: "prod", purpose: "p1" }), true);
  assert.equal(isDeclaredFlow("f1", declared, { route: "r2", environment: "prod", purpose: "p1" }), false);
  assert.equal(isDeclaredFlow("f1", declared, { route: "r", environment: "staging", purpose: "p1" }), false);
  assert.equal(isDeclaredFlow("f1", declared, { route: "r", environment: "prod", purpose: "p2" }), false);
  assert.equal(isDeclaredFlow("f2", declared, { route: "r", environment: "prod", purpose: "p1" }), false);
});
