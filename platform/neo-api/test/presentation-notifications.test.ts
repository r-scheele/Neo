import assert from "node:assert/strict";
import test from "node:test";

import { PresentationValidationError } from "../src/shared/presentation/interaction";
import { offerIdFromControlId, renderPresentation } from "../src/shared/presentation/renderer";
import { resolveOfferReply } from "../src/shared/presentation/resolver";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES } from "../src/shared/presentation/selector";
import type { Interaction } from "../src/shared/presentation/interaction";
import type { PresentationReplyContext } from "../src/shared/presentation/resolver";
import { choice, NOW, SCOPE } from "./presentation-test-helpers";

const caps = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES;

function context(offerId: string): PresentationReplyContext {
  return { participant: SCOPE.participant, workspace: SCOPE.workspace, goal: SCOPE.goal, subjectVersion: "v1", currentOfferId: offerId, now: NOW };
}

function appointmentInteraction(): Interaction {
  return {
    version: "v1",
    purpose: "appointments.book",
    body: "Review your appointment.",
    choices: [
      choice("Confirm appointment", { id: "appointments.confirm", effect: "consequential" }),
      choice("Reschedule", { id: "appointments.reschedule", effect: "consequential" }),
    ],
    scope: SCOPE,
    expiresAt: "2026-12-25T00:00:00.000Z",
  };
}

test("blocked eligibility renders nothing and returns the reason", () => {
  const result = renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "blocked", reasonCode: "outside_window" }, offerId: "o", now: NOW });
  assert.equal(result.status, "blocked");
  if (result.status === "blocked") assert.equal(result.reasonCode, "outside_window");
});

test("template eligibility renders a template payload whose quick replies carry control ids", () => {
  const result = renderPresentation(appointmentInteraction(), caps, {
    deliveryEligibility: {
      mode: "template",
      template: {
        name: "appointment_review",
        languageCode: "en",
        bodyParameters: ["12:00"],
        quickReplies: [
          { index: 0, choiceKey: "appointments.confirm" },
          { index: 1, choiceKey: "appointments.reschedule" },
        ],
      },
    },
    offerId: "offer-ntf",
    now: NOW,
  });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  assert.equal(result.payload.messageType, "template");
  assert.equal(result.payload.template?.name, "appointment_review");
  const components = result.payload.template?.components ?? [];
  const bodyComponent = components.find((component) => component.type === "body");
  assert.deepEqual(bodyComponent?.parameters, [{ type: "text", text: "12:00" }]);
  const buttonComponent = components.find((component) => component.type === "button");
  assert.equal(buttonComponent?.sub_type, "quick_reply");

  const payloads = (buttonComponent?.parameters as { type: string; payload: string }[]).map((parameter) => parameter.payload);
  assert.equal(payloads.length, 2);
  for (const payload of payloads) assert.equal(offerIdFromControlId(payload), "offer-ntf");

  const confirmed = resolveOfferReply(result.offer, { tappedId: payloads[0]! }, context("offer-ntf"));
  assert.equal(confirmed.status, "resolved");
  if (confirmed.status === "resolved") {
    assert.equal(confirmed.choice.action.id, "appointments.confirm");
    assert.equal(confirmed.clearOffer, true);
  }
});

test("a template quick reply with an unknown choice key is rejected (labels are never guessed)", () => {
  assert.throws(
    () => renderPresentation(appointmentInteraction(), caps, {
      deliveryEligibility: {
        mode: "template",
        template: { name: "t", languageCode: "en", bodyParameters: [], quickReplies: [{ index: 0, choiceKey: "no.such.key" }] },
      },
      offerId: "o", now: NOW,
    }),
    PresentationValidationError,
  );
});

test("a template requires a name and language code", () => {
  assert.throws(
    () => renderPresentation(appointmentInteraction(), caps, {
      deliveryEligibility: { mode: "template", template: { name: " ", languageCode: "en", bodyParameters: [], quickReplies: [] } },
      offerId: "o", now: NOW,
    }),
    PresentationValidationError,
  );
});

test("a tapped control id identifies its own offer and is not superseded by a later offer", () => {
  const notifResult = renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "in_session" }, offerId: "offer-notif", now: NOW });
  assert.equal(notifResult.status, "rendered");
  if (notifResult.status !== "rendered") throw new Error("unreachable");
  const tapId = notifResult.offer.controls[0]!.controlId;
  assert.equal(offerIdFromControlId(tapId), "offer-notif");

  const resolution = resolveOfferReply(notifResult.offer, { tappedId: tapId }, context("offer-later"));
  assert.equal(resolution.status, "resolved");
});

test("typed replies resolve against the current offer and are superseded otherwise", () => {
  const offerResult = renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "in_session" }, offerId: "offer-current", now: NOW });
  assert.equal(offerResult.status, "rendered");
  if (offerResult.status !== "rendered") throw new Error("unreachable");

  const current = resolveOfferReply(offerResult.offer, { text: "confirm appointment" }, context("offer-current"));
  assert.equal(current.status, "resolved");

  const stale = resolveOfferReply(offerResult.offer, { text: "confirm appointment" }, context("offer-other"));
  assert.deepEqual(stale, { status: "rejected", reason: "superseded" });
});

test("unknown payloads and arbitrary bodies never confirm", () => {
  const offerResult = renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "in_session" }, offerId: "offer-1", now: NOW });
  assert.equal(offerResult.status, "rendered");
  if (offerResult.status !== "rendered") throw new Error("unreachable");

  assert.deepEqual(resolveOfferReply(offerResult.offer, { tappedId: "arbitrary-unknown-payload" }, context("offer-1")), { status: "rejected", reason: "unknown_id" });
  assert.deepEqual(resolveOfferReply(offerResult.offer, { text: "any old body" }, context("offer-1")), { status: "rejected", reason: "unrecognized" });
});
