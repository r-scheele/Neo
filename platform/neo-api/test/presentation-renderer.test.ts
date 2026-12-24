import assert from "node:assert/strict";
import test from "node:test";

import { requireMessageContent } from "../src/shared/whatsapp-provider";
import { renderPresentation } from "../src/shared/presentation/renderer";
import type { RenderPresentationResult } from "../src/shared/presentation/renderer";
import { choice, interaction, NOW, WINDOW_CLOSED, WINDOW_OPEN } from "./presentation-test-helpers";

function rendered(result: RenderPresentationResult): Extract<RenderPresentationResult, { status: "rendered" }> {
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  return result;
}

const opts = { ...WINDOW_OPEN, offerId: "offer-1", now: NOW };

test("renders reply buttons with an opaque control id per choice", () => {
  const result = rendered(renderPresentation(interaction({ choices: [choice("Yes"), choice("No")] }), undefined, opts));
  assert.equal(result.payload.messageType, "interactive");
  assert.equal(result.payload.interactive?.type, "button");
  assert.equal(result.payload.interactive?.buttons.length, 2);
  assert.equal(result.payload.interactive?.buttons[0]?.title, "Yes");
  assert.equal(result.offer.controls.length, 2);
  assert.equal(result.offer.controls[0]?.controlId, "offer-1.choice.0");
});

test("renders a list with a single section and descriptions", () => {
  const result = rendered(renderPresentation(
    interaction({ choices: [choice("A", { description: "first" }), choice("B"), choice("C"), choice("D")] }),
    undefined,
    opts,
  ));
  assert.equal(result.payload.interactive?.type, "list");
  const rows = result.payload.interactive?.sections[0]?.rows;
  assert.equal(rows?.length, 4);
  assert.equal(rows?.[0]?.description, "first");
  assert.equal(result.payload.interactive?.buttonText, "Choose");
});

test("paginated list: 10 rows total, last row is See more", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const result = rendered(renderPresentation(interaction({ choices }), undefined, opts));
  assert.equal(result.payload.interactive?.type, "list");
  const rows = result.payload.interactive?.sections[0]?.rows!;
  assert.equal(rows.length, 10);
  assert.equal(rows[9]?.title, "See more");
  assert.equal(result.offer.controls.length, 10);
  assert.equal(result.offer.controls[9]?.kind, "see_more");
  assert.deepEqual(result.offer.pagination, { offset: 0, pageSize: 9, total: 11 });
});

test("paginated list second page has no See more", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const result = rendered(renderPresentation(interaction({ choices }), undefined, { ...opts, offerId: "offer-2", offset: 9 }));
  assert.equal(result.payload.interactive?.type, "list");
  const rows = result.payload.interactive?.sections[0]?.rows!;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.title, "Option 10");
  assert.equal(rows[1]?.title, "Option 11");
  assert.equal(result.offer.controls.every((c) => c.kind === "choice"), true);
});

test("renders a numbered text fallback body with full labels", () => {
  const result = rendered(renderPresentation(interaction({ choices: [choice("a".repeat(25), { effect: "prepare" })] }), undefined, opts));
  assert.equal(result.payload.messageType, "text");
  assert.match(result.payload.body!, /1\. a{25}/);
});

test("CTA link renders no resolvable control (tap sends no callback)", () => {
  const result = rendered(renderPresentation(
    interaction({ trustedLink: { url: "https://example.com/pay", buttonText: "Pay now" } }),
    undefined,
    opts,
  ));
  assert.equal(result.payload.interactive?.type, "cta_url");
  assert.equal(result.payload.interactive?.url, "https://example.com/pay");
  assert.equal(result.offer.controls.length, 0);
});

test("flow renders with the caller-minted token", () => {
  const result = rendered(renderPresentation(
    interaction({ publishedFlowReference: { flowId: "flow-1", screen: "SCREEN", buttonText: "Open" } }),
    undefined,
    { ...opts, flowToken: "token-1" },
  ));
  assert.equal(result.payload.interactive?.type, "flow");
  assert.equal(result.payload.interactive?.flowId, "flow-1");
  assert.equal(result.payload.interactive?.flowToken, "token-1");
  assert.equal(result.offer.controls.length, 0);
});

test("closed window renders nothing (deferred)", () => {
  const result = renderPresentation(interaction({ choices: [choice("A")] }), undefined, { ...WINDOW_CLOSED, offerId: "offer-1", now: NOW });
  assert.equal(result.status, "deferred");
  assert.equal(result.decision.component, "deferred");
});

test("delivery failure fallback is always text", () => {
  const result = rendered(renderPresentation(interaction({ choices: [choice("Yes"), choice("No")] }), undefined, opts));
  assert.equal(result.deliveryFailureFallback?.messageType, "text");
});

test("control ids carry no private data", () => {
  const phone = "+2348012345678";
  const result = rendered(renderPresentation(
    interaction({ choices: [choice("Yes"), choice("No")], scope: { participant: phone, workspace: "ws", goal: "g" } }),
    undefined,
    opts,
  ));
  for (const control of result.offer.controls) {
    assert.ok(!control.controlId.includes("23480"), "control id must not embed the participant phone");
    assert.ok(!control.controlId.includes("8012"), "control id must not embed the participant phone");
    assert.match(control.controlId, /^[A-Za-z0-9._-]+$/);
  }
});

test("every rendered interactive payload passes the real provider validation", () => {
  const cases = [
    interaction({ choices: [choice("Yes"), choice("No")] }),
    interaction({ choices: Array.from({ length: 6 }, (_, i) => choice(`Option ${i}`)) }),
    interaction({ choices: Array.from({ length: 11 }, (_, i) => choice(`Option ${i}`)) }),
    interaction({ trustedLink: { url: "https://example.com", buttonText: "Open" } }),
    interaction({ publishedFlowReference: { flowId: "f", screen: "S", buttonText: "Open" } }),
  ];
  for (const source of cases) {
    const result = rendered(renderPresentation(source, undefined, { ...opts, flowToken: "tok" }));
    if (result.payload.interactive) {
      assert.doesNotThrow(() => requireMessageContent(undefined, undefined, result.payload.interactive));
    } else {
      assert.doesNotThrow(() => requireMessageContent(result.payload.body, undefined));
    }
  }
});
