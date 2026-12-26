import assert from "node:assert/strict";
import test from "node:test";

import { PresentationValidationError } from "../src/shared/presentation/interaction";
import { renderPresentation } from "../src/shared/presentation/renderer";
import type { PresentationOffer, RenderPresentationResult } from "../src/shared/presentation/renderer";
import { resolveOfferReply } from "../src/shared/presentation/resolver";
import type { PresentationReplyContext } from "../src/shared/presentation/resolver";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES } from "../src/shared/presentation/selector";
import { choice, interaction, NOW, SCOPE, WINDOW_OPEN } from "./presentation-test-helpers";

const caps = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES;
const opts = { ...WINDOW_OPEN, offerId: "offer-1", now: NOW };

function ctx(overrides: Partial<PresentationReplyContext> = {}): PresentationReplyContext {
  return { participant: SCOPE.participant, workspace: SCOPE.workspace, goal: SCOPE.goal, subjectVersion: "v1", currentOfferId: "offer-1", now: NOW, ...overrides };
}

function offerFor(source: ReturnType<typeof interaction>, renderOpts: Partial<{ offerId: string; offset: number }> = {}): PresentationOffer {
  const result = renderPresentation(source, undefined, { ...opts, ...renderOpts });
  assert.equal(result.status, "rendered");
  return (result as Extract<RenderPresentationResult, { status: "rendered" }>).offer;
}

test("repair: an exact numeric label wins over its position", () => {
  const offer = offerFor(interaction({ choices: [choice("2"), choice("3"), choice("4")] }));
  const result = resolveOfferReply(offer, { text: "2" }, ctx());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") assert.equal(result.choice.label, "2");
});

test("repair: numbers resolve against the current page, not hidden choices", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Item ${String.fromCharCode(65 + i)}`));
  const offer = offerFor(interaction({ choices }), { offerId: "offer-2", offset: 9 });
  const result = resolveOfferReply(offer, { text: "1" }, ctx({ currentOfferId: "offer-2" }));
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") assert.equal(result.choice.label, "Item J");
});

test("repair: 'See more' resolves to pagination", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const offer = offerFor(interaction({ choices }));
  const result = resolveOfferReply(offer, { text: "See more" }, ctx());
  assert.deepEqual(result, { status: "paginate", nextOffset: 9 });
});

test("repair: external_communication is restricted (no number/ordinal)", () => {
  const offer = offerFor(interaction({ choices: [choice("Send", { effect: "external_communication" })], expiresAt: "2026-12-25T00:00:00.000Z" }));
  assert.deepEqual(resolveOfferReply(offer, { text: "1" }, ctx()), { status: "rejected", reason: "restricted_requires_exact", label: "Send" });
});

test("repair: generic label on a restricted choice is rejected at validation", () => {
  assert.throws(() => offerFor(interaction({ choices: [choice("yes", { effect: "financial" })], expiresAt: "2026-12-25T00:00:00.000Z" })), PresentationValidationError);
});

test("repair: duplicate labels are rejected at validation", () => {
  assert.throws(() => offerFor(interaction({ choices: [choice("Yes"), choice("Yes")] })), PresentationValidationError);
});

test("repair: a restricted choice requires an expiry", () => {
  assert.throws(() => offerFor(interaction({ choices: [choice("Pay now", { effect: "financial" })] })), PresentationValidationError);
});

test("repair: unparsable now fails closed as expired", () => {
  const offer = offerFor(interaction({ choices: [choice("A")], expiresAt: "2026-12-25T00:00:00.000Z" }));
  assert.deepEqual(resolveOfferReply(offer, { text: "1" }, ctx({ now: "not-a-date" })), { status: "rejected", reason: "expired" });
});

test("repair: restricted resolution asks the caller to clear the offer", () => {
  const offer = offerFor(interaction({ choices: [choice("Pay now", { effect: "financial" })], expiresAt: "2026-12-25T00:00:00.000Z" }));
  const result = resolveOfferReply(offer, { text: "pay now" }, ctx());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") assert.equal((result as { clearOffer?: boolean }).clearOffer, true);
});

test("repair: buttons render without a deliveryFailureFallback", () => {
  const result = renderPresentation(interaction({ choices: [choice("A"), choice("B")] }), undefined, opts);
  assert.equal(result.status, "rendered");
  if (result.status === "rendered") assert.equal(result.deliveryFailureFallback, undefined);
});

test("repair: numbered text keeps descriptions and the trusted link", () => {
  const noNative = { ...caps, supportsLists: false, supportsButtons: false };
  const result = renderPresentation(interaction({
    choices: [choice("Big", { description: "₦5,000" })],
    trustedLink: { url: "https://example.com/pay", buttonText: "Pay" },
    footer: "Ends soon",
  }), noNative, opts);
  assert.equal(result.status, "rendered");
  if (result.status === "rendered") {
    assert.match(result.payload.body ?? "", /₦5,000/);
    assert.match(result.payload.body ?? "", /https:\/\/example.com\/pay/);
    assert.match(result.payload.body ?? "", /Ends soon/);
  }
});

test("repair: non-https trusted link is rejected", () => {
  assert.throws(() => renderPresentation(interaction({ trustedLink: { url: "http://example.com", buttonText: "Open" } }), undefined, opts), PresentationValidationError);
});

test("repair: newlines in a choice label are rejected", () => {
  assert.throws(() => offerFor(interaction({ choices: [choice("a\nb")] })), PresentationValidationError);
});
