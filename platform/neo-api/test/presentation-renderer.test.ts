import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import type { WhatsAppInteractiveMessage } from "../src/shared/whatsapp-contracts";
import { requireMessageContent } from "../src/shared/whatsapp-provider";
import { renderPresentation } from "../src/shared/presentation/renderer";
import type { RenderPresentationResult } from "../src/shared/presentation/renderer";
import { choice, interaction, NOW, WINDOW_CLOSED, WINDOW_OPEN } from "./presentation-test-helpers";

type Rendered = Extract<RenderPresentationResult, { status: "rendered" }>;

function rendered(result: RenderPresentationResult): Rendered {
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  return result;
}

function listInteractive(result: Rendered): Extract<WhatsAppInteractiveMessage, { type: "list" }> {
  const interactive = result.payload.interactive;
  assert.equal(interactive?.type, "list");
  if (interactive?.type !== "list") throw new Error("unreachable");
  return interactive;
}

const opts = { ...WINDOW_OPEN, offerId: "offer-1", now: NOW };

test("renders reply buttons with an opaque control id per choice", () => {
  const result = rendered(renderPresentation(interaction({ choices: [choice("Yes"), choice("No")] }), undefined, opts));
  assert.equal(result.payload.messageType, "interactive");
  assert.equal(result.payload.interactive?.type, "button");
  assert.equal(result.payload.interactive?.buttons.length, 2);
  assert.equal(result.payload.interactive?.buttons[0]?.title, "Yes");
  assert.equal(result.offer.controls.length, 2);
  assert.match(result.offer.controls[0]!.controlId, /^offer-1\.0\.[0-9a-f]{12}$/);
});

test("renders a list with a single section and descriptions", () => {
  const result = rendered(renderPresentation(interaction({ choices: [choice("A", { description: "first" }), choice("B"), choice("C"), choice("D")] }), undefined, opts));
  const list = listInteractive(result);
  const rows = list.sections[0]?.rows;
  assert.equal(rows?.length, 4);
  assert.equal(rows?.[0]?.description, "first");
  assert.equal(list.buttonText, "Choose");
});

test("paginated list: 10 rows total, last row is See more", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const result = rendered(renderPresentation(interaction({ choices }), undefined, opts));
  const rows = listInteractive(result).sections[0]!.rows;
  assert.equal(rows.length, 10);
  assert.equal(rows[9]?.title, "See more");
  assert.equal(result.offer.controls[9]?.kind, "see_more");
  assert.deepEqual(result.offer.pagination, { offset: 0, pageSize: 9, total: 11 });
});

test("paginated list second page has no See more", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const result = rendered(renderPresentation(interaction({ choices }), undefined, { ...opts, offerId: "offer-2", offset: 9 }));
  const rows = listInteractive(result).sections[0]!.rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.title, "Option 10");
  assert.equal(rows[1]?.title, "Option 11");
  assert.equal(result.offer.controls.every((c) => c.kind === "choice"), true);
});

test("a paginated list with a trusted link renders a single summary message", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const result = rendered(renderPresentation(
    interaction({ choices, trustedLink: { url: "https://example.com/all", buttonText: "See all", showsFullResults: true } }),
    undefined,
    opts,
  ));
  assert.equal(result.payload.messageType, "text");
  assert.equal(result.continuationPayloads.length, 0);
  assert.match(result.payload.body ?? "", /https:\/\/example.com\/all/);
  assert.doesNotMatch(result.payload.body ?? "", /Option 11/);
  assert.deepEqual(result.offer.resolvableChoices, []);
});

test("one interaction renders at most one message", () => {
  const cases = [
    interaction({ choices: Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`)), trustedLink: { url: "https://example.com/all", buttonText: "See all", showsFullResults: true } }),
    interaction({ choices: Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`)) }),
    interaction({ choices: [choice("A"), choice("B")] }),
    interaction({ trustedLink: { url: "https://example.com/pay", buttonText: "Pay" } }),
  ];
  for (const source of cases) {
    const result = rendered(renderPresentation(source, undefined, { ...opts, flowToken: "tok", flowFailureText: "Reply to continue." }));
    assert.equal(result.continuationPayloads.length, 0, `expected a single message for ${result.payload.messageType}`);
  }
});

test("renders a numbered text fallback body with full labels", () => {
  const result = rendered(renderPresentation(interaction({ choices: [choice("a".repeat(25))] }), undefined, opts));
  assert.equal(result.payload.messageType, "text");
  assert.match(result.payload.body!, /1\. a{25}/);
  assert.deepEqual(result.continuationPayloads, []);
});

test("CTA link renders no resolvable control (tap sends no callback)", () => {
  const result = rendered(renderPresentation(interaction({ trustedLink: { url: "https://example.com/pay", buttonText: "Pay now" } }), undefined, opts));
  assert.equal(result.payload.interactive?.type, "cta_url");
  assert.equal(result.offer.controls.length, 0);
});

test("flow renders with the token and a 'how to continue' failure fallback", () => {
  const result = rendered(renderPresentation(
    interaction({ publishedFlowReference: { flowId: "flow-1", screen: "SCREEN", buttonText: "Open" } }),
    undefined,
    { ...opts, flowToken: "token-1", flowFailureText: "Reply 'menu' to start again." },
  ));
  assert.equal(result.payload.interactive?.type, "flow");
  assert.equal(result.deliveryFailureFallback?.messageType, "text");
  assert.match(result.deliveryFailureFallback?.body ?? "", /menu/);
  assert.equal(result.offer.controls.length, 0);
});

test("flow without a how-to-continue fallback is rejected", () => {
  assert.throws(
    () => renderPresentation(interaction({ publishedFlowReference: { flowId: "f", screen: "S", buttonText: "Open" } }), undefined, { ...opts, flowToken: "t" }),
    /flowFailureText/,
  );
});

test("blocked delivery renders nothing and returns the reason", () => {
  const result = renderPresentation(interaction({ choices: [choice("A")] }), undefined, { ...WINDOW_CLOSED, offerId: "offer-1", now: NOW });
  assert.equal(result.status, "blocked");
  if (result.status === "blocked") assert.equal(result.reasonCode, "window_closed");
});

test("buttons render no deliveryFailureFallback", () => {
  const result = rendered(renderPresentation(interaction({ choices: [choice("A"), choice("B")] }), undefined, opts));
  assert.equal(result.deliveryFailureFallback, undefined);
});

test("an empty listButtonText defaults to Choose", () => {
  const result = rendered(renderPresentation(interaction({ choices: [choice("A"), choice("B"), choice("C"), choice("D")] }), undefined, { ...opts, listButtonText: "   " }));
  assert.equal(listInteractive(result).buttonText, "Choose");
});

test("a long text body paginates at the 4096 limit", () => {
  const longBody = "x".repeat(8000);
  const result = rendered(renderPresentation(interaction({ body: longBody }), undefined, opts));
  assert.equal(result.payload.messageType, "text");
  assert.ok((result.payload.body ?? "").length <= 4096);
  assert.ok(result.continuationPayloads.length >= 1);
  assert.ok(result.continuationPayloads.every((p) => (p.body ?? "").length <= 4096));
});

test("control ids carry no private data", () => {
  const phone = "+2348012345678";
  const result = rendered(renderPresentation(interaction({ choices: [choice("Yes"), choice("No")], scope: { participant: phone, workspace: "ws", goal: "g" } }), undefined, opts));
  for (const control of result.offer.controls) {
    assert.ok(!control.controlId.includes("23480"));
    assert.match(control.controlId, /^[A-Za-z0-9._-]+$/);
    assert.ok(control.controlId.length <= 200);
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
    const result = rendered(renderPresentation(source, undefined, { ...opts, flowToken: "tok", flowFailureText: "Reply to continue." }));
    if (result.payload.interactive) {
      assert.doesNotThrow(() => requireMessageContent(undefined, undefined, result.payload.interactive));
    } else {
      assert.doesNotThrow(() => requireMessageContent(result.payload.body, undefined));
    }
  }
});

test("B2: a body plus a trusted link over the button limit falls back to text, keeping both whole", () => {
  const body = "x".repeat(1000);
  const result = rendered(renderPresentation(
    interaction({ choices: [choice("Yes")], body, trustedLink: { url: "https://example.com/all", buttonText: "See all" } }),
    undefined,
    opts,
  ));
  assert.equal(result.decision.reason, "body_too_long");
  assert.equal(result.payload.messageType, "text");
  assert.ok((result.payload.body ?? "").includes("https://example.com/all"), "the URL stays whole");
  assert.ok((result.payload.body ?? "").startsWith(body), "the body is never truncated");
});

test("B2: a URL over the button limit is kept whole in a text fallback", () => {
  const url = `https://example.com/${"a".repeat(1100)}`;
  const result = renderPresentation(
    interaction({ choices: [choice("Yes")], trustedLink: { url, buttonText: "See all" } }),
    undefined,
    opts,
  );
  assert.equal(result.status, "rendered");
  assert.equal(result.decision.reason, "body_too_long");
  assert.equal(result.payload.messageType, "text");
  assert.ok((result.payload.body ?? "").includes(url), "the URL is preserved whole, never truncated or dropped");
});

test("a body over the native limit renders as full text and is split, never truncated", () => {
  const longBody = `Here is the question. ${"detail ".repeat(300)}`; // > 1024
  assert.ok(longBody.length > 1024);
  const result = rendered(renderPresentation(interaction({ body: longBody, choices: [choice("Immediately"), choice("This month"), choice("Just looking")] }), undefined, opts));
  assert.equal(result.decision.reason, "body_too_long");
  assert.equal(result.payload.messageType, "text");
  assert.ok((result.payload.body ?? "").includes("Here is the question."), "the question is preserved whole");
  assert.ok((result.payload.body ?? "").includes("1. Immediately"), "the typing instructions are preserved");
  // No single page may exceed the text body limit.
  const pages = [result.payload.body ?? "", ...result.continuationPayloads.map((page) => page.body ?? "")];
  assert.ok(pages.every((page) => page.length <= 4096), "pages stay within the text limit");
});

test("a body over the Flow limit returns an explicit failed decision", () => {
  const longBody = "Q".repeat(1025);
  const result = renderPresentation(
    interaction({ body: longBody, publishedFlowReference: { flowId: "flow-1", screen: "SCREEN", buttonText: "Open" } }),
    undefined,
    { ...opts, flowToken: "token-1", flowFailureText: "Reply to continue." },
  );
  assert.equal(result.status, "failed");
  assert.equal(result.decision.reason, "body_too_long");
});
