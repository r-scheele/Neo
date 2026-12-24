import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { deriveFieldInteraction, deriveFreeTextPrompt, deriveNextInteraction } from "../src/shared/presentation/capability-presentation";
import { renderPresentation } from "../src/shared/presentation/renderer";
import { resolveOfferReply } from "../src/shared/presentation/resolver";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES } from "../src/shared/presentation/selector";
import type { InteractionScope } from "../src/shared/presentation/interaction";
import type { PresentationReplyContext } from "../src/shared/presentation/resolver";
import { appointmentMetadata } from "./presentation-appointment-fixture";

const version = "v1";
const scope: InteractionScope = { participant: "+2348012345678", workspace: "ws-1", goal: "appt-1" };
const now = "2026-12-24T12:00:00.000Z";
const caps = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES;

function context(offerId: string): PresentationReplyContext {
  return { participant: scope.participant, workspace: scope.workspace, goal: scope.goal, subjectVersion: version, currentOfferId: offerId, now };
}

function selectValue(fieldKey: "service" | "location" | "time", label: string, offerId: string): unknown {
  const interaction = deriveFieldInteraction(appointmentMetadata, fieldKey, { version, scope });
  const result = renderPresentation(interaction, caps, { serviceWindowOpen: true, offerId, now });
  assert.equal(result.status, "rendered");
  if (result.status !== "rendered") throw new Error("unreachable");
  const offer = result.offer;
  const binding = offer.controls.find((control) => control.kind === "choice" && offer.interaction.choices[control.choiceIndex]!.label === label);
  assert.ok(binding, `no control for ${label}`);
  const resolution = resolveOfferReply(offer, { tappedId: binding!.controlId }, context(offerId));
  assert.equal(resolution.status, "resolved");
  if (resolution.status !== "resolved") throw new Error("unreachable");
  return resolution.choice.action.args[fieldKey];
}

test("appointment booking runs end-to-end through metadata and engine only", () => {
  const service = selectValue("service", "Consultation", "offer-service");
  const location = selectValue("location", "Downtown Clinic", "offer-location");
  const time = selectValue("time", "9:00 AM", "offer-time");
  assert.equal(service, "Consultation");
  assert.equal(location, "clinic-downtown");
  assert.equal(time, "09:00");

  // Free-text date: the engine presents a text prompt; the caller captures the typed value.
  const datePrompt = renderPresentation(deriveFreeTextPrompt(appointmentMetadata, "date", { version, scope }), caps, {
    serviceWindowOpen: true, offerId: "offer-date", now,
  });
  assert.equal(datePrompt.status, "rendered");
  if (datePrompt.status === "rendered") assert.equal(datePrompt.payload.messageType, "text");
  const date = "2026-12-30"; // captured typed reply, then normalised by the caller

  // Review: derive the follow-up interaction from normalised values.
  const review = deriveNextInteraction(
    appointmentMetadata,
    { service, location, date, time },
    { version, scope, footer: "Review carefully." },
  );
  const reviewResult = renderPresentation(review, caps, { serviceWindowOpen: true, offerId: "offer-review", now });
  assert.equal(reviewResult.status, "rendered");
  if (reviewResult.status !== "rendered") throw new Error("unreachable");
  const reviewOffer = reviewResult.offer;

  // Confirm is consequential: a tap (control id) resolves, but a typed number does not.
  const confirmBinding = reviewOffer.controls.find((control) => control.kind === "choice" && reviewOffer.interaction.choices[control.choiceIndex]!.label === "Confirm appointment");
  assert.ok(confirmBinding);
  const confirmed = resolveOfferReply(reviewOffer, { tappedId: confirmBinding!.controlId }, context("offer-review"));
  assert.equal(confirmed.status, "resolved");
  if (confirmed.status === "resolved") {
    assert.equal(confirmed.choice.action.id, "appointments.confirm");
    assert.equal(confirmed.choice.effect, "consequential");
    assert.deepEqual(confirmed.choice.action.args, { service, location, date, time });
  }

  assert.deepEqual(resolveOfferReply(reviewOffer, { text: "1" }, context("offer-review")), { status: "rejected", reason: "restricted_requires_exact" });
  const confirmedByLabel = resolveOfferReply(reviewOffer, { text: "confirm appointment" }, context("offer-review"));
  assert.equal(confirmedByLabel.status, "resolved");
});

test("the appointment fixture contains no appointment-specific WhatsApp code", () => {
  const path = fileURLToPath(new URL("./presentation-appointment-fixture.ts", import.meta.url));
  const source = readFileSync(path, "utf8");
  assert.ok(!source.includes("whatsapp-contracts"), "fixture must not import WhatsApp contracts");
  assert.ok(!source.includes("whatsapp-provider"), "fixture must not import the WhatsApp provider");
  assert.ok(source.includes("capability-presentation"), "fixture must be driven only through the engine metadata");
});
