import assert from "node:assert/strict";
import test from "node:test";

import { PresentationValidationError } from "../src/shared/presentation/interaction";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES, selectPresentation } from "../src/shared/presentation/selector";
import { choice, interaction, WINDOW_CLOSED, WINDOW_OPEN } from "./presentation-test-helpers";

const caps = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES;

test("0 choices -> plain text", () => {
  const decision = selectPresentation(interaction(), caps, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.reason, "no_choices");
  assert.deepEqual(decision.candidates, []);
});

test("1 short choice -> reply buttons", () => {
  const decision = selectPresentation(interaction({ choices: [choice("Yes")] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "buttons");
  assert.deepEqual(decision.candidates, [0]);
});

test("3 short choices -> reply buttons", () => {
  const decision = selectPresentation(interaction({ choices: [choice("A"), choice("B"), choice("C")] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "buttons");
  assert.deepEqual(decision.candidates, [0, 1, 2]);
});

test("4 short choices -> list", () => {
  const decision = selectPresentation(interaction({ choices: [choice("A"), choice("B"), choice("C"), choice("D")] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "list");
  assert.deepEqual(decision.candidates, [0, 1, 2, 3]);
  assert.equal(decision.paginated, false);
});

test("a descriptive choice forces a list even with <= 3 choices", () => {
  const decision = selectPresentation(interaction({ choices: [choice("Yes", { description: "Proceed now" }), choice("No")] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "list");
});

test("10 list-eligible choices -> list, not paginated", () => {
  const choices = Array.from({ length: 10 }, (_, i) => choice(`Option ${i + 1}`));
  const decision = selectPresentation(interaction({ choices }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "list");
  assert.equal(decision.paginated, false);
  assert.equal(decision.candidates.length, 10);
});

test("11+ choices -> paginated list with 9 candidates on the first page", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const decision = selectPresentation(interaction({ choices }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "list");
  assert.equal(decision.paginated, true);
  assert.equal(decision.total, 11);
  assert.equal(decision.candidates.length, 9);
});

test("11+ choices with a trusted link -> single summary text, not pagination", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const decision = selectPresentation(
    interaction({ choices, trustedLink: { url: "https://example.com/all", buttonText: "See all", showsFullResults: true } }),
    caps,
    WINDOW_OPEN,
  );
  assert.equal(decision.component, "text");
  assert.equal(decision.reason, "summary_with_link");
  assert.equal(decision.paginated, false);
  assert.deepEqual(decision.candidates, []);
});

test("over-long non-restricted label -> numbered text fallback", () => {
  const decision = selectPresentation(interaction({ choices: [choice("a".repeat(25))] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.reason, "numbered_text_fallback");
  assert.equal(decision.fallbackReason, "overlong_label");
});

test("over-long restricted label -> numbered text fallback with protected reason", () => {
  const decision = selectPresentation(
    interaction({ choices: [choice("a".repeat(25), { effect: "financial" })], expiresAt: "2026-12-25T00:00:00.000Z" }),
    caps,
    WINDOW_OPEN,
  );
  assert.equal(decision.component, "text");
  assert.equal(decision.fallbackReason, "protected_label_too_long");
});

test("duplicate labels are rejected at validation", () => {
  assert.throws(() => selectPresentation(interaction({ choices: [choice("Yes"), choice("Yes")] }), caps, WINDOW_OPEN), PresentationValidationError);
});

test("generic labels like 'yes please', 'okay', and 'y' are rejected on restricted choices", () => {
  for (const label of ["yes please", "okay", "y", "Yes, please"]) {
    assert.throws(
      () => selectPresentation(interaction({ choices: [choice(label, { effect: "financial" })], expiresAt: "2026-12-25T00:00:00.000Z" }), caps, WINDOW_OPEN),
      PresentationValidationError,
      `label "${label}" should be rejected`,
    );
  }
});

test("blocked delivery -> blocked with the reason code", () => {
  const decision = selectPresentation(interaction({ choices: [choice("A"), choice("B")] }), caps, WINDOW_CLOSED);
  assert.equal(decision.component, "blocked");
  assert.equal(decision.reason, "blocked");
  assert.equal(decision.blockedReasonCode, "window_closed");
});

test("blocked delivery blocks even a plain text prompt", () => {
  assert.equal(selectPresentation(interaction(), caps, WINDOW_CLOSED).component, "blocked");
});

test("trusted link with no choices and CTA support -> cta_url", () => {
  const decision = selectPresentation(interaction({ trustedLink: { url: "https://example.com/pay", buttonText: "Pay now" } }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "cta_url");
  assert.equal(decision.reason, "cta_link_supplied");
});

test("published flow with a token and flow support -> flow", () => {
  const decision = selectPresentation(
    interaction({ publishedFlowReference: { flowId: "flow-1", screen: "SCREEN", buttonText: "Open" } }),
    caps,
    { deliveryEligibility: { mode: "in_session" }, flowToken: "token-1" },
  );
  assert.equal(decision.component, "flow");
});

test("published flow without a token and no other way forward -> explicit failure", () => {
  const decision = selectPresentation(
    interaction({ publishedFlowReference: { flowId: "flow-1", screen: "SCREEN", buttonText: "Open" } }),
    caps,
    WINDOW_OPEN,
  );
  assert.equal(decision.component, "failed");
  assert.equal(decision.reason, "no_way_forward");
});

test("unsupported CTA is preserved in text rather than silently dropped", () => {
  const noCta = { ...caps, supportsCtaUrl: false };
  const decision = selectPresentation(interaction({ trustedLink: { url: "https://example.com/pay", buttonText: "Pay" } }), noCta, WINDOW_OPEN);
  assert.equal(decision.component, "text");
});

test("invalid interaction throws", () => {
  assert.throws(() => selectPresentation(interaction({ body: "   " }), caps, WINDOW_OPEN), PresentationValidationError);
});

test("a body over the button limit falls back to full text instead of truncating", () => {
  const longBody = "Q".repeat(1025);
  const decision = selectPresentation(interaction({ body: longBody, choices: [choice("A"), choice("B")] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.reason, "body_too_long");
});

test("a body over the list limit falls back to full text instead of truncating", () => {
  const longBody = "Q".repeat(4097);
  const decision = selectPresentation(interaction({ body: longBody, choices: [choice("A"), choice("B"), choice("C"), choice("D")] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.reason, "body_too_long");
});

test("a body over the Flow limit fails explicitly instead of truncating", () => {
  const longBody = "Q".repeat(1025);
  const decision = selectPresentation(
    interaction({ body: longBody, publishedFlowReference: { flowId: "flow-1", screen: "SCREEN", buttonText: "Open" } }),
    caps,
    { deliveryEligibility: { mode: "in_session" }, flowToken: "token-1" },
  );
  assert.equal(decision.component, "failed");
  assert.equal(decision.reason, "body_too_long");
});

test("a body over the CTA limit falls back to full text instead of truncating", () => {
  const longBody = "Q".repeat(1025);
  const decision = selectPresentation(interaction({ body: longBody, trustedLink: { url: "https://example.com/pay", buttonText: "Pay" } }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.reason, "body_too_long");
});

test("a body plus a whole link over the button limit falls back to text", () => {
  const body = "Q".repeat(1020);
  const link = { url: "https://example.com/very-long-link", buttonText: "Open it" };
  const decision = selectPresentation(interaction({ body, choices: [choice("A"), choice("B")], trustedLink: link }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.reason, "body_too_long");
});
