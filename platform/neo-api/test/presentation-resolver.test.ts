import assert from "node:assert/strict";
import test from "node:test";

import { offerIdFromControlId, renderPresentation } from "../src/shared/presentation/renderer";
import { resolveOfferReply } from "../src/shared/presentation/resolver";
import type { PresentationOffer, RenderPresentationResult } from "../src/shared/presentation/renderer";
import type { PresentationReplyContext } from "../src/shared/presentation/resolver";
import { choice, interaction, NOW, SCOPE, WINDOW_OPEN } from "./presentation-test-helpers";

const opts = { ...WINDOW_OPEN, offerId: "offer-1", now: NOW };

function offerFor(source: ReturnType<typeof interaction>, overrides: Partial<{ offerId: string }> = {}): PresentationOffer {
  const result = renderPresentation(source, undefined, { ...opts, ...(overrides.offerId ? { offerId: overrides.offerId } : {}) });
  assert.equal(result.status, "rendered");
  return (result as Extract<RenderPresentationResult, { status: "rendered" }>).offer;
}

function context(overrides: Partial<PresentationReplyContext> = {}): PresentationReplyContext {
  return { participant: SCOPE.participant, workspace: SCOPE.workspace, goal: SCOPE.goal, subjectVersion: "v1", currentOfferId: "offer-1", now: NOW, ...overrides };
}

function controlIdForLabel(offer: PresentationOffer, label: string): string {
  const binding = offer.controls.find((control) => control.kind === "choice" && offer.interaction.choices[control.choiceIndex]!.label === label);
  assert.ok(binding, `no control for label ${label}`);
  return binding!.controlId;
}

test("tapped control id resolves the choice by control_id", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes"), choice("No")] }));
  const result = resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Yes") }, context());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.equal(result.by, "control_id");
    assert.equal(result.choice.label, "Yes");
    assert.equal(result.clearOffer, false);
  }
});

test("an exact numeric label always wins over its position", () => {
  const offer = offerFor(interaction({ choices: [choice("2"), choice("3"), choice("4")] }));
  const result = resolveOfferReply(offer, { text: "2" }, context());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.equal(result.by, "label");
    assert.equal(result.choice.label, "2");
  }
});

test("typed number resolves by number", () => {
  const offer = offerFor(interaction({ choices: [choice("Alpha"), choice("Beta")] }));
  const result = resolveOfferReply(offer, { text: "2" }, context());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.equal(result.by, "number");
    assert.equal(result.choice.label, "Beta");
  }
});

test("ordinal resolves the named position", () => {
  const offer = offerFor(interaction({ choices: [choice("Alpha"), choice("Beta")] }));
  const result = resolveOfferReply(offer, { text: "the first one" }, context());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.equal(result.by, "ordinal");
    assert.equal(result.choice.label, "Alpha");
  }
});

test("exact label resolves by label", () => {
  const offer = offerFor(interaction({ choices: [choice("Alpha"), choice("Beta")] }));
  const result = resolveOfferReply(offer, { text: "beta" }, context());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.equal(result.by, "label");
    assert.equal(result.choice.label, "Beta");
  }
});

test("partial text is never guessed", () => {
  const offer = offerFor(interaction({ choices: [choice("Alpha"), choice("Beta")] }));
  assert.deepEqual(resolveOfferReply(offer, { text: "Al" }, context()), { status: "rejected", reason: "unrecognized" });
});

test("restricted choices never resolve by number or ordinal", () => {
  const offer = offerFor(interaction({ choices: [choice("Pay now", { effect: "financial" }), choice("Cancel appointment", { effect: "consequential" })], expiresAt: "2026-12-25T00:00:00.000Z" }));
  assert.deepEqual(resolveOfferReply(offer, { text: "1" }, context()), { status: "rejected", reason: "restricted_requires_exact", label: "Pay now" });
  assert.deepEqual(resolveOfferReply(offer, { text: "the first one" }, context()), { status: "rejected", reason: "restricted_requires_exact", label: "Pay now" });
});

test("restricted choices resolve by exact label and by control id, and ask to clear the offer", () => {
  const offer = offerFor(interaction({ choices: [choice("Pay now", { effect: "financial" })], expiresAt: "2026-12-25T00:00:00.000Z" }));
  const byLabel = resolveOfferReply(offer, { text: "pay now" }, context());
  assert.equal(byLabel.status, "resolved");
  if (byLabel.status === "resolved") {
    assert.equal(byLabel.by, "label");
    assert.equal(byLabel.clearOffer, true);
  }

  const byControl = resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Pay now") }, context());
  assert.equal(byControl.status, "resolved");
  if (byControl.status === "resolved") {
    assert.equal(byControl.by, "control_id");
    assert.equal(byControl.clearOffer, true);
  }
});

test("expired offer is rejected", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes")], expiresAt: "2026-12-24T11:00:00.000Z" }));
  assert.deepEqual(resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Yes") }, context()), { status: "rejected", reason: "expired" });
});

test("foreign participant, workspace, and goal are rejected", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes")] }));
  assert.deepEqual(resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Yes") }, context({ participant: "other" })), { status: "rejected", reason: "foreign_participant" });
  assert.deepEqual(resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Yes") }, context({ workspace: "other" })), { status: "rejected", reason: "foreign_workspace" });
  assert.deepEqual(resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Yes") }, context({ goal: "other" })), { status: "rejected", reason: "foreign_goal" });
});

test("changed subject version is rejected", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes")] }));
  assert.deepEqual(resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Yes") }, context({ subjectVersion: "v2" })), { status: "rejected", reason: "subject_version_changed" });
});

test("a typed reply to a superseded offer is rejected", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes")] }));
  assert.deepEqual(resolveOfferReply(offer, { text: "yes" }, context({ currentOfferId: "newer-offer" })), { status: "rejected", reason: "superseded" });
});

test("empty reply is rejected", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes")] }));
  assert.deepEqual(resolveOfferReply(offer, { text: "   " }, context()), { status: "rejected", reason: "unrecognized" });
});

test("repeated replies resolve identically (pure and stateless)", () => {
  const offer = offerFor(interaction({ choices: [choice("Alpha"), choice("Beta")] }));
  const input = { text: "2" };
  assert.deepEqual(resolveOfferReply(offer, input, context()), resolveOfferReply(offer, input, context()));
});

test("resolving returns a choice but never authorises or executes it", () => {
  const offer = offerFor(interaction({ choices: [choice("Pay now", { effect: "financial", args: { amount: 100 } })], expiresAt: "2026-12-25T00:00:00.000Z" }));
  const result = resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Pay now") }, context());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.equal(result.choice.action.id, "action.Pay now");
    assert.deepEqual(result.choice.action.args, { amount: 100 });
    assert.equal(result.choice.effect, "financial");
  }
});

test("a custom see-more label resolves when typed", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const result = renderPresentation(interaction({ choices }), undefined, { ...opts, seeMoreLabel: "More choices" });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  assert.deepEqual(resolveOfferReply(result.offer, { text: "More choices" }, context()), { status: "paginate", nextOffset: 9 });
});

test("offerIdFromControlId reads both choice and see-more control ids", () => {
  const choices = Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`));
  const result = renderPresentation(interaction({ choices }), undefined, opts);
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  const choiceId = result.offer.controls.find((control) => control.kind === "choice")!.controlId;
  const seeMoreId = result.offer.controls.find((control) => control.kind === "see_more")!.controlId;
  assert.equal(offerIdFromControlId(choiceId), "offer-1");
  assert.equal(offerIdFromControlId(seeMoreId), "offer-1");
  assert.equal(offerIdFromControlId("not-a-control-id"), undefined);
});

test("B1: a bare number appearing in any label makes the position ambiguous", () => {
  const offer = offerFor(interaction({ choices: [choice("Studio"), choice("1 bedroom"), choice("2 bedrooms")] }));
  assert.deepEqual(resolveOfferReply(offer, { text: "2" }, context()), { status: "rejected", reason: "ambiguous" });
});

test("B1: an exact label match still wins over a number-in-label", () => {
  const offer = offerFor(interaction({ choices: [choice("2"), choice("3"), choice("4 bedrooms")] }));
  const result = resolveOfferReply(offer, { text: "2" }, context());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") assert.equal(result.choice.label, "2");
});

test("B1: numeric labels on a later page are ambiguous by position", () => {
  const choices = Array.from({ length: 15 }, (_, i) => choice(String(i + 1)));
  const result = renderPresentation(interaction({ choices }), undefined, { ...opts, offerId: "offer-2", offset: 9 });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  assert.deepEqual(resolveOfferReply(result.offer, { text: "1" }, context({ currentOfferId: "offer-2" })), { status: "rejected", reason: "ambiguous" });
  assert.deepEqual(resolveOfferReply(result.offer, { text: "2" }, context({ currentOfferId: "offer-2" })), { status: "rejected", reason: "ambiguous" });
});

test("a body_too_long fallback resolves a position, a label, and a restricted exact label", () => {
  const longBody = "Q".repeat(1025);
  const offer = offerFor(interaction({ body: longBody, choices: [choice("Immediately"), choice("This month"), choice("Just looking")] }));
  assert.equal(offer.resolvableChoices.length, 3);

  const position = resolveOfferReply(offer, { text: "1" }, context());
  assert.equal(position.status, "resolved");
  if (position.status === "resolved") assert.equal(position.choice.label, "Immediately");

  const label = resolveOfferReply(offer, { text: "This month" }, context());
  assert.equal(label.status, "resolved");
  if (label.status === "resolved") assert.equal(label.choice.label, "This month");

  const restricted = offerFor(interaction({ body: longBody, expiresAt: "2027-01-01T00:00:00.000Z", choices: [choice("Enable match alerts", { effect: "consequential" }), choice("No alerts", { effect: "consequential" })] }));
  assert.equal(restricted.resolvableChoices.length, 2);
  const exact = resolveOfferReply(restricted, { text: "Enable match alerts" }, context());
  assert.equal(exact.status, "resolved");
  if (exact.status === "resolved") assert.equal(exact.choice.label, "Enable match alerts");
});
