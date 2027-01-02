import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";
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
  const buttonComponents = components.filter((component) => component.type === "button");
  assert.equal(buttonComponents.length, 2);
  assert.ok(buttonComponents.every((component) => component.sub_type === "quick_reply"));

  const payloads = buttonComponents.map((component) => (component.parameters as { type: string; payload: string }[])[0]!.payload);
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
  const notifResult = renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "in_session" }, origin: "notification", offerId: "offer-notif", now: NOW });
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

test("template quick replies reach Meta as one button component per reply with its own index", async () => {
  const originalFetch = globalThis.fetch;
  let requestInit: RequestInit | undefined;
  globalThis.fetch = (async (_url, init) => {
    requestInit = init;
    return new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const result = renderPresentation(appointmentInteraction(), caps, {
      deliveryEligibility: {
        mode: "template",
        template: {
          name: "appointment_review",
          languageCode: "en",
          bodyParameters: ["12:00", "Downtown Clinic"],
          quickReplies: [
            { index: 1, choiceKey: "appointments.confirm" },
            { index: 3, choiceKey: "appointments.reschedule" },
          ],
        },
      },
      offerId: "offer-ntf",
      now: NOW,
    });
    assert.equal(result.status, "rendered");
    if (result.status !== "rendered") throw new Error("unreachable");

    const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
    await provider.sendMessage({ toPhoneNumber: "+2348012345678", ...result.payload });

    const body = JSON.parse(await new Response(requestInit?.body).text()) as { template: { components: Record<string, unknown>[] } };
    const components = body.template.components;

    const bodyComponent = components.find((component) => component.type === "body");
    assert.deepEqual(bodyComponent, { type: "body", parameters: [{ type: "text", text: "12:00" }, { type: "text", text: "Downtown Clinic" }] });

    const buttons = components.filter((component) => component.type === "button");
    assert.equal(buttons.length, 2);
    const confirmId = result.offer.controls.find((control) => control.kind === "choice" && control.choiceIndex === 0)!.controlId;
    const rescheduleId = result.offer.controls.find((control) => control.kind === "choice" && control.choiceIndex === 1)!.controlId;
    assert.deepEqual(buttons[0], { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: confirmId }] });
    assert.deepEqual(buttons[1], { type: "button", sub_type: "quick_reply", index: "3", parameters: [{ type: "payload", payload: rescheduleId }] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("template quick-reply indexes must be unique non-negative integers", () => {
  const template = (quickReplies: { index: number; choiceKey: string }[]) => ({
    name: "t", languageCode: "en", bodyParameters: [], quickReplies,
  });
  assert.throws(
    () => renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "template", template: template([{ index: 1, choiceKey: "appointments.confirm" }, { index: 1, choiceKey: "appointments.reschedule" }]) }, offerId: "o", now: NOW }),
    PresentationValidationError,
  );
  assert.throws(
    () => renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "template", template: template([{ index: -1, choiceKey: "appointments.confirm" }]) }, offerId: "o", now: NOW }),
    PresentationValidationError,
  );
  assert.throws(
    () => renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "template", template: template([{ index: 1.5, choiceKey: "appointments.confirm" }]) }, offerId: "o", now: NOW }),
    PresentationValidationError,
  );
});

test("B3: template URL button carries a suffix, not a full URL", () => {
  const result = renderPresentation(appointmentInteraction(), caps, {
    deliveryEligibility: { mode: "template", template: { name: "t", languageCode: "en", bodyParameters: [], quickReplies: [{ index: 0, choiceKey: "appointments.confirm" }], urlButton: { index: 1, suffix: "confirm" } } },
    offerId: "o", now: NOW,
  });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  const urlButton = (result.payload.template?.components ?? []).find((component) => component.type === "button" && component.sub_type === "url");
  assert.deepEqual(urlButton?.parameters, [{ type: "text", text: "confirm" }]);
});

test("B3: template URL button rejects a full URL or whitespace suffix", () => {
  const template = (suffix: string) => ({ name: "t", languageCode: "en", bodyParameters: [], quickReplies: [{ index: 0, choiceKey: "appointments.confirm" }], urlButton: { index: 1, suffix } });
  for (const suffix of ["https://example.com/x", "has space", ""]) {
    assert.throws(() => renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "template", template: template(suffix) }, offerId: "o", now: NOW }), PresentationValidationError);
  }
});

test("cheap: template body/header parameters are validated", () => {
  const template = (params: { headerParameters?: string[]; bodyParameters?: string[] }) => ({ name: "t", languageCode: "en", bodyParameters: [] as string[], quickReplies: [{ index: 0, choiceKey: "appointments.confirm" }], ...params });
  assert.throws(() => renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "template", template: template({ bodyParameters: ["bad\nparam"] }) }, offerId: "o", now: NOW }), PresentationValidationError);
  assert.throws(() => renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "template", template: template({ headerParameters: ["bad    spaces"] }) }, offerId: "o", now: NOW }), PresentationValidationError);
  assert.throws(() => renderPresentation(appointmentInteraction(), caps, { deliveryEligibility: { mode: "template", template: template({ bodyParameters: [""] }) }, offerId: "o", now: NOW }), PresentationValidationError);
});

test("cheap: duplicate choiceKey across quick replies is rejected", () => {
  assert.throws(() => renderPresentation(appointmentInteraction(), caps, {
    deliveryEligibility: { mode: "template", template: { name: "t", languageCode: "en", bodyParameters: [], quickReplies: [{ index: 0, choiceKey: "appointments.confirm" }, { index: 1, choiceKey: "appointments.confirm" }] } },
    offerId: "o", now: NOW,
  }), PresentationValidationError);
});

test("cheap: a template with choices but no quick replies returns an explicit decision", () => {
  const result = renderPresentation(appointmentInteraction(), caps, {
    deliveryEligibility: { mode: "template", template: { name: "t", languageCode: "en", bodyParameters: [], quickReplies: [] } },
    offerId: "o", now: NOW,
  });
  assert.equal(result.status, "failed");
});
