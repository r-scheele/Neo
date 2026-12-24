import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { deriveFieldInteraction, deriveFreeTextPrompt, deriveNextInteraction, nextRequiredField } from "../src/shared/presentation/capability-presentation";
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

test("appointment booking runs end-to-end through metadata and engine only", () => {
  const values: Record<string, unknown> = {};
  let step = 0;

  // Derive the next missing field each time; never hand-sequence the steps.
  let field: string | undefined;
  while ((field = nextRequiredField(appointmentMetadata, values)) !== undefined) {
    const definition = appointmentMetadata.fields.find((candidate) => candidate.key === field)!;
    const offerId = `offer-step-${step}`;
    if (definition.optionSource) {
      const interaction = deriveFieldInteraction(appointmentMetadata, field, { version, scope, expiresAt: "2026-12-25T00:00:00.000Z" });
      const result = renderPresentation(interaction, caps, { deliveryEligibility: { mode: "in_session" }, offerId, now });
      assert.equal(result.status, "rendered");
      if (result.status !== "rendered") throw new Error("unreachable");
      const first = result.offer.controls.find((control) => control.kind === "choice");
      assert.ok(first, `no control for field ${field}`);
      const resolution = resolveOfferReply(result.offer, { tappedId: first!.controlId }, context(offerId));
      assert.equal(resolution.status, "resolved");
      if (resolution.status !== "resolved") throw new Error("unreachable");
      values[field] = resolution.choice.action.args[field];
    } else {
      // Free-text field: the engine presents a text prompt; the caller captures the typed value.
      const prompt = renderPresentation(deriveFreeTextPrompt(appointmentMetadata, field, { version, scope }), caps, { deliveryEligibility: { mode: "in_session" }, offerId, now });
      assert.equal(prompt.status, "rendered");
      if (prompt.status === "rendered") assert.equal(prompt.payload.messageType, "text");
      values[field] = "2026-12-30"; // simulated typed reply, then normalised by the caller
    }
    step += 1;
  }

  assert.deepEqual(values, { service: "Consultation", location: "clinic-downtown", time: "09:00", date: "2026-12-30" });

  const review = deriveNextInteraction(appointmentMetadata, values, {
    version,
    scope,
    expiresAt: "2026-12-25T00:00:00.000Z",
    footer: "Review carefully.",
  });
  const reviewResult = renderPresentation(review, caps, { deliveryEligibility: { mode: "in_session" }, offerId: "offer-review", now });
  assert.equal(reviewResult.status, "rendered");
  if (reviewResult.status !== "rendered") throw new Error("unreachable");
  const offer = reviewResult.offer;

  const resolveLabel = (label: string) => resolveOfferReply(offer, { text: label }, context("offer-review"));
  const controlId = (label: string) => {
    const binding = offer.controls.find((control) => control.kind === "choice" && offer.interaction.choices[control.choiceIndex]!.label === label);
    assert.ok(binding, `no control for ${label}`);
    return binding!.controlId;
  };

  // Confirm via tap.
  const confirmed = resolveOfferReply(offer, { tappedId: controlId("Confirm appointment") }, context("offer-review"));
  assert.equal(confirmed.status, "resolved");
  if (confirmed.status === "resolved") assert.equal(confirmed.choice.action.id, "appointments.confirm");

  // Cancel and reschedule resolve by exact label.
  const cancelled = resolveLabel("Cancel appointment");
  assert.equal(cancelled.status, "resolved");
  if (cancelled.status === "resolved") assert.equal(cancelled.choice.action.id, "appointments.cancel");

  const rescheduled = resolveLabel("Reschedule");
  assert.equal(rescheduled.status, "resolved");
  if (rescheduled.status === "resolved") assert.equal(rescheduled.choice.action.id, "appointments.reschedule");

  // Restricted actions never resolve by number, and the rejection names what to type.
  assert.deepEqual(resolveOfferReply(offer, { text: "1" }, context("offer-review")), { status: "rejected", reason: "restricted_requires_exact", label: "Confirm appointment" });
});

test("the appointment fixture contains no appointment-specific WhatsApp code", () => {
  const path = fileURLToPath(new URL("./presentation-appointment-fixture.ts", import.meta.url));
  const source = readFileSync(path, "utf8");
  assert.ok(!source.includes("whatsapp-contracts"), "fixture must not import WhatsApp contracts");
  assert.ok(!source.includes("whatsapp-provider"), "fixture must not import the WhatsApp provider");
  assert.ok(source.includes("capability-presentation"), "fixture must be driven only through the engine metadata");
});
