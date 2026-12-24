import assert from "node:assert/strict";
import test from "node:test";

import { renderPresentation } from "../src/shared/presentation/renderer";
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
    assert.equal(result.choice.action.id, "action.Yes");
  }
});

test("tapping See more returns paginate with the next offset", () => {
  const offer = offerFor(interaction({ choices: Array.from({ length: 11 }, (_, i) => choice(`Option ${i + 1}`)) }));
  const seeMore = offer.controls.find((control) => control.kind === "see_more");
  assert.ok(seeMore);
  const result = resolveOfferReply(offer, { tappedId: seeMore!.controlId }, context());
  assert.deepEqual(result, { status: "paginate", nextOffset: 9 });
});

test("unknown control id is rejected", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes")] }));
  const result = resolveOfferReply(offer, { tappedId: "nope" }, context());
  assert.deepEqual(result, { status: "rejected", reason: "unknown_id" });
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

test("duplicate labels are ambiguous by text but resolvable by control id", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes"), choice("Yes"), choice("No")] }));
  assert.deepEqual(resolveOfferReply(offer, { text: "yes" }, context()), { status: "rejected", reason: "ambiguous" });
  const tapped = resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Yes") }, context());
  assert.equal(tapped.status, "resolved");
});

test("consequential/financial choices never resolve by number or ordinal", () => {
  const offer = offerFor(interaction({ choices: [choice("Pay now", { effect: "financial" }), choice("Cancel", { effect: "consequential" })] }));
  assert.deepEqual(resolveOfferReply(offer, { text: "1" }, context()), { status: "rejected", reason: "restricted_requires_exact" });
  assert.deepEqual(resolveOfferReply(offer, { text: "the first one" }, context()), { status: "rejected", reason: "restricted_requires_exact" });
});

test("consequential/financial choices resolve by exact label and by control id", () => {
  const offer = offerFor(interaction({ choices: [choice("Pay now", { effect: "financial" })] }));
  const byLabel = resolveOfferReply(offer, { text: "pay now" }, context());
  assert.equal(byLabel.status, "resolved");
  if (byLabel.status === "resolved") assert.equal(byLabel.by, "label");

  const byControl = resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Pay now") }, context());
  assert.equal(byControl.status, "resolved");
  if (byControl.status === "resolved") assert.equal(byControl.by, "control_id");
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

test("superseded offer is rejected", () => {
  const offer = offerFor(interaction({ choices: [choice("Yes")] }));
  assert.deepEqual(resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Yes") }, context({ currentOfferId: "newer-offer" })), { status: "rejected", reason: "superseded" });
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
  const offer = offerFor(interaction({ choices: [choice("Pay now", { effect: "financial", args: { amount: 100 } })] }));
  const result = resolveOfferReply(offer, { tappedId: controlIdForLabel(offer, "Pay now") }, context());
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    // The resolver only surfaces the trusted action; nothing is executed here.
    assert.equal(result.choice.action.id, "action.Pay now");
    assert.deepEqual(result.choice.action.args, { amount: 100 });
    assert.equal(result.choice.effect, "financial");
  }
});
