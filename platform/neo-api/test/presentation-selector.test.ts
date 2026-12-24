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
  assert.equal(decision.reason, "short_buttons");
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
  assert.equal(decision.reason, "list_choices");
  assert.deepEqual(decision.candidates, [0, 1, 2, 3]);
  assert.equal(decision.paginated, false);
});

test("a descriptive choice forces a list even with <= 3 choices", () => {
  const decision = selectPresentation(
    interaction({ choices: [choice("Yes", { description: "Proceed now" }), choice("No")] }),
    caps,
    WINDOW_OPEN,
  );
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

test("over-long non-protected label -> numbered text fallback", () => {
  const decision = selectPresentation(interaction({ choices: [choice("a".repeat(25), { effect: "prepare" })] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.reason, "numbered_text_fallback");
  assert.equal(decision.fallbackReason, "overlong_label");
});

test("over-long consequential label -> numbered text fallback with protected reason", () => {
  const decision = selectPresentation(interaction({ choices: [choice("a".repeat(25), { effect: "financial" })] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.fallbackReason, "protected_label_too_long");
});

test("duplicate labels fall back from buttons to a list", () => {
  const decision = selectPresentation(interaction({ choices: [choice("Yes"), choice("Yes"), choice("No")] }), caps, WINDOW_OPEN);
  assert.equal(decision.component, "list");
});

test("duplicate labels with no list support -> numbered text fallback", () => {
  const noLists = { ...caps, supportsLists: false };
  const decision = selectPresentation(interaction({ choices: [choice("Yes"), choice("Yes")] }), noLists, WINDOW_OPEN);
  assert.equal(decision.component, "text");
  assert.equal(decision.fallbackReason, "duplicate_labels");
});

test("closed service window -> deferred: needs approved template", () => {
  const decision = selectPresentation(interaction({ choices: [choice("A"), choice("B")] }), caps, WINDOW_CLOSED);
  assert.equal(decision.component, "deferred");
  assert.equal(decision.reason, "needs_approved_template");
  assert.deepEqual(decision.candidates, []);
});

test("closed service window defers even a plain text prompt", () => {
  const decision = selectPresentation(interaction(), caps, WINDOW_CLOSED);
  assert.equal(decision.component, "deferred");
  assert.equal(decision.reason, "needs_approved_template");
});

test("trusted link with no choices and CTA support -> cta_url", () => {
  const decision = selectPresentation(
    interaction({ trustedLink: { url: "https://example.com/pay", buttonText: "Pay now" } }),
    caps,
    WINDOW_OPEN,
  );
  assert.equal(decision.component, "cta_url");
  assert.equal(decision.reason, "cta_link_supplied");
});

test("published flow with a token and flow support -> flow", () => {
  const decision = selectPresentation(
    interaction({ publishedFlowReference: { flowId: "flow-1", screen: "SCREEN", buttonText: "Open" } }),
    caps,
    { serviceWindowOpen: true, flowToken: "token-1" },
  );
  assert.equal(decision.component, "flow");
  assert.equal(decision.reason, "flow_supplied");
});

test("published flow without a token -> plain text (no flow emitted)", () => {
  const decision = selectPresentation(
    interaction({ publishedFlowReference: { flowId: "flow-1", screen: "SCREEN", buttonText: "Open" } }),
    caps,
    WINDOW_OPEN,
  );
  assert.equal(decision.component, "text");
});

test("invalid interaction throws", () => {
  assert.throws(() => selectPresentation(interaction({ body: "   " }), caps, WINDOW_OPEN), PresentationValidationError);
});
