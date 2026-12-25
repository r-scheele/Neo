import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { advanceJourney, beginJourney, interactionForJourney } from "../src/shared/presentation/journey";
import { PresentationValidationError } from "../src/shared/presentation/interaction";
import type { InteractionScope } from "../src/shared/presentation/interaction";
import { renderPresentation } from "../src/shared/presentation/renderer";
import { resolveOfferReply } from "../src/shared/presentation/resolver";
import type { PresentationReplyContext } from "../src/shared/presentation/resolver";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES } from "../src/shared/presentation/selector";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";
import { appointmentMetadata, createSandboxAppointmentExecutor } from "./presentation-appointment-fixture";
import { registrationMetadata } from "./presentation-registration-fixture";
import { SCOPE } from "./presentation-test-helpers";

const version = "v1";
const now = "2026-12-24T12:00:00.000Z";
const expiresAt = "2026-12-25T00:00:00.000Z";
const caps = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES;

function context(scope: InteractionScope, offerId: string): PresentationReplyContext {
  return { participant: scope.participant, workspace: scope.workspace, goal: scope.goal, subjectVersion: version, currentOfferId: offerId, now };
}

/** Drives any metadata through the generic journey driver; free-text fields use `freeText`. */
function driveJourney(metadata: CapabilityPresentationMetadata, scope: InteractionScope, freeText: Record<string, string>) {
  let journey = beginJourney(metadata);
  let step = 0;
  while (journey.phase === "collect") {
    const field = journey.field!;
    const definition = metadata.fields.find((candidate) => candidate.key === field)!;
    const interaction = interactionForJourney(metadata, journey, { version, scope, expiresAt });
    const offerId = `offer-${step}`;
    const rendered = renderPresentation(interaction, caps, { deliveryEligibility: { mode: "in_session" }, offerId, now });
    assert.equal(rendered.status, "rendered");
    if (rendered.status !== "rendered") throw new Error("unreachable");
    let value: unknown;
    if (definition.optionSource !== undefined) {
      const first = rendered.offer.controls.find((control) => control.kind === "choice");
      assert.ok(first, `no control for field ${field}`);
      const resolution = resolveOfferReply(rendered.offer, { tappedId: first!.controlId }, context(scope, offerId));
      assert.equal(resolution.status, "resolved");
      if (resolution.status !== "resolved") throw new Error("unreachable");
      value = resolution.choice.action.args[field];
    } else {
      value = freeText[field];
    }
    journey = advanceJourney(metadata, journey, value);
    step += 1;
  }
  return { journey, step };
}

test("the generic driver collects appointment fields in declared order and reaches review", () => {
  const { journey, step } = driveJourney(appointmentMetadata, SCOPE, { date: "2026-12-30" });
  assert.equal(step, 4);
  assert.equal(journey.phase, "review");
  assert.deepEqual(journey.values, { service: "Consultation", location: "clinic-downtown", date: "2026-12-30", time: "09:00" });
});

test("the registration fixture reuses the exact same driver (provider-independent)", () => {
  const { journey, step } = driveJourney(registrationMetadata, SCOPE, { fullName: "Ada", email: "ada@example.com" });
  assert.equal(step, 3);
  assert.equal(journey.phase, "review");
  assert.deepEqual(journey.values, { fullName: "Ada", email: "ada@example.com", cohort: "Football" });
});

test("review resolves confirm/cancel/reschedule and rejects ordinal approval", () => {
  const { journey } = driveJourney(appointmentMetadata, SCOPE, { date: "2026-12-30" });
  const review = interactionForJourney(appointmentMetadata, journey, { version, scope: SCOPE, expiresAt, footer: "Review carefully." });
  const rendered = renderPresentation(review, caps, { deliveryEligibility: { mode: "in_session" }, offerId: "offer-review", now });
  assert.equal(rendered.status, "rendered");
  if (rendered.status !== "rendered") throw new Error("unreachable");
  const offer = rendered.offer;

  const controlId = (label: string) => {
    const binding = offer.controls.find((control) => control.kind === "choice" && offer.interaction.choices[control.choiceIndex]!.label === label);
    assert.ok(binding, `no control for ${label}`);
    return binding!.controlId;
  };

  const confirmed = resolveOfferReply(offer, { tappedId: controlId("Confirm appointment") }, context(SCOPE, "offer-review"));
  assert.equal(confirmed.status, "resolved");
  if (confirmed.status === "resolved") {
    assert.equal(confirmed.choice.action.id, "appointments.confirm");
    assert.equal(confirmed.choice.effect, "consequential");
    assert.equal(confirmed.clearOffer, true);
  }

  assert.equal(resolveOfferReply(offer, { text: "Cancel appointment" }, context(SCOPE, "offer-review")).status, "resolved");
  assert.equal(resolveOfferReply(offer, { text: "Reschedule" }, context(SCOPE, "offer-review")).status, "resolved");
  assert.deepEqual(resolveOfferReply(offer, { text: "1" }, context(SCOPE, "offer-review")), { status: "rejected", reason: "restricted_requires_exact", label: "Confirm appointment" });
});

test("the sandbox executor books only an exactly-approved consequential action", () => {
  const { journey } = driveJourney(appointmentMetadata, SCOPE, { date: "2026-12-30" });
  const review = interactionForJourney(appointmentMetadata, journey, { version, scope: SCOPE, expiresAt });
  const rendered = renderPresentation(review, caps, { deliveryEligibility: { mode: "in_session" }, offerId: "offer-review", now });
  assert.equal(rendered.status, "rendered");
  if (rendered.status !== "rendered") throw new Error("unreachable");
  const offer = rendered.offer;
  const executor = createSandboxAppointmentExecutor();

  const controlId = (label: string) => {
    const binding = offer.controls.find((control) => control.kind === "choice" && offer.interaction.choices[control.choiceIndex]!.label === label);
    assert.ok(binding, `no control for ${label}`);
    return binding!.controlId;
  };

  const confirmed = resolveOfferReply(offer, { tappedId: controlId("Confirm appointment") }, context(SCOPE, "offer-review"));
  assert.equal(confirmed.status, "resolved");
  if (confirmed.status !== "resolved") throw new Error("unreachable");
  const booked = executor.execute({ action: confirmed.choice.action, effect: confirmed.choice.effect });
  assert.equal(booked.status, "booked");
  if (booked.status === "booked") {
    assert.equal(booked.appointment.service, "Consultation");
    assert.equal(booked.appointment.location, "clinic-downtown");
    assert.equal(booked.appointment.state, "booked");
    assert.deepEqual(executor.get(booked.appointment.id), booked.appointment);
  }

  // Cancel and reschedule resolve and execute through the same boundary.
  const cancelled = resolveOfferReply(offer, { text: "Cancel appointment" }, context(SCOPE, "offer-review"));
  assert.equal(cancelled.status, "resolved");
  if (cancelled.status !== "resolved") throw new Error("unreachable");
  assert.deepEqual(executor.execute({ action: cancelled.choice.action, effect: cancelled.choice.effect }), { status: "cancelled" });

  const rescheduled = resolveOfferReply(offer, { text: "Reschedule" }, context(SCOPE, "offer-review"));
  assert.equal(rescheduled.status, "resolved");
  if (rescheduled.status !== "resolved") throw new Error("unreachable");
  assert.deepEqual(executor.execute({ action: rescheduled.choice.action, effect: rescheduled.choice.effect }), { status: "reschedule", field: "date" });

  // A non-consequential (prepare) effect is refused at the approval boundary.
  assert.throws(() => executor.execute({ action: { id: "anything", args: {} }, effect: "prepare" }), /unapproved_action/);
});

test("advanceJourney rejects non-scalar and non-option values", () => {
  const journey = beginJourney(appointmentMetadata);
  assert.equal(journey.phase, "collect");
  if (journey.phase !== "collect") throw new Error("unreachable");
  assert.equal(journey.field, "service");
  assert.throws(() => advanceJourney(appointmentMetadata, journey, { nested: true }), (error: unknown) => error instanceof PresentationValidationError && error.code === "non_scalar");
  assert.throws(() => advanceJourney(appointmentMetadata, journey, "Surgery"), (error: unknown) => error instanceof PresentationValidationError && error.code === "not_an_option");
  const advanced = advanceJourney(appointmentMetadata, journey, "Consultation");
  assert.equal(advanced.phase, "collect");
  if (advanced.phase !== "collect") throw new Error("unreachable");
  assert.equal(advanced.field, "location");
});

test("beginJourney rejects unknown initial values", () => {
  assert.throws(() => beginJourney(appointmentMetadata, { provider_token: "secret" }), (error: unknown) => error instanceof PresentationValidationError && error.code === "unknown_input");
});

test("both fixtures contain zero WhatsApp-specific presentation code", () => {
  for (const name of ["presentation-appointment-fixture.ts", "presentation-registration-fixture.ts"]) {
    const path = fileURLToPath(new URL(`./${name}`, import.meta.url));
    const source = readFileSync(path, "utf8");
    assert.ok(!source.includes("whatsapp-contracts"), `${name} must not import WhatsApp contracts`);
    assert.ok(!source.includes("whatsapp-provider"), `${name} must not import the WhatsApp provider`);
    assert.ok(!source.includes("whatsapp-flow"), `${name} must not import WhatsApp Flow code`);
  }
});
