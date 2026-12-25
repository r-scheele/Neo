import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { advanceJourney, beginJourney, interactionForJourney, journeyReviewVersion } from "../src/shared/presentation/journey";
import type { Journey } from "../src/shared/presentation/journey";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { PresentationValidationError } from "../src/shared/presentation/interaction";
import type { InteractionScope } from "../src/shared/presentation/interaction";
import { renderPresentation } from "../src/shared/presentation/renderer";
import { resolveOfferReply } from "../src/shared/presentation/resolver";
import type { PresentationReplyContext } from "../src/shared/presentation/resolver";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES } from "../src/shared/presentation/selector";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";
import { appointmentCancelMetadata, appointmentMetadata, appointmentRescheduleMetadata, createSandboxAppointmentExecutor } from "./presentation-appointment-fixture";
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

async function withExecutor(action: (executor: ReturnType<typeof createSandboxAppointmentExecutor>) => Promise<void>) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await action(createSandboxAppointmentExecutor(db));
  } finally {
    await db.close();
  }
}

/** Presents the review of a finished journey and resolves its single follow-up by exact label. */
function approveReview(metadata: CapabilityPresentationMetadata, journey: Journey, offerId: string) {
  const review = interactionForJourney(metadata, journey, { version, scope: SCOPE, expiresAt });
  const rendered = renderPresentation(review, caps, { deliveryEligibility: { mode: "in_session" }, offerId, now });
  assert.equal(rendered.status, "rendered");
  if (rendered.status !== "rendered") throw new Error("unreachable");
  const replyContext = { ...context(SCOPE, offerId), subjectVersion: journeyReviewVersion(version, journey.values) };
  const label = metadata.followUps[0]!.label;
  assert.deepEqual(resolveOfferReply(rendered.offer, { text: "1" }, replyContext), { status: "rejected", reason: "restricted_requires_exact", label });
  const resolution = resolveOfferReply(rendered.offer, { text: label }, replyContext);
  assert.equal(resolution.status, "resolved");
  if (resolution.status !== "resolved") throw new Error("unreachable");
  return { offer: rendered.offer, choice: resolution.choice };
}

const owner = { actorId: SCOPE.participant, sessionId: SCOPE.workspace, now };

async function approveAndExecute(
  executor: ReturnType<typeof createSandboxAppointmentExecutor>,
  metadata: CapabilityPresentationMetadata,
  journey: Journey,
  offerId: string,
  subjectId: string,
) {
  const { choice } = approveReview(metadata, journey, offerId);
  const scope = { ...owner, subjectId };
  const token = await executor.requestApproval({ ...scope, action: choice.action, expiresAt, offerId });
  const input = { ...scope, token, eventId: `event-${offerId}`, action: choice.action, effect: choice.effect };
  return { input, appointment: await executor.execute(input) };
}

function bookingJourney() {
  return driveJourney(appointmentMetadata, SCOPE, { date: "2026-12-30" }).journey;
}

test("one approval books exactly once; replay and hand-built actions write nothing", async () => {
  await withExecutor(async (executor) => {
    const { input, appointment } = await approveAndExecute(executor, appointmentMetadata, bookingJourney(), "offer-book", SCOPE.goal);
    assert.equal(appointment.state, "booked");
    assert.deepEqual(executor.get(appointment.id), appointment);

    await assert.rejects(() => executor.execute(input), /no longer open/);
    await assert.rejects(() => executor.execute({ ...input, eventId: "event-again" }), /no longer open/);
    // A hand-built action has no approval of its own.
    await assert.rejects(() => executor.execute({ ...input, token: "confirm:appointments:book:x" }), /token is invalid/);
    assert.equal(executor.writeCount(), 1);
  });
});

test("an approval is bound to the actor, session, subject and exact reviewed values", async () => {
  await withExecutor(async (executor) => {
    const { choice } = approveReview(appointmentMetadata, bookingJourney(), "offer-bind");
    const scope = { ...owner, subjectId: SCOPE.goal };
    const token = await executor.requestApproval({ ...scope, action: choice.action, expiresAt, offerId: "offer-bind" });
    const input = { ...scope, token, eventId: "event-bind", action: choice.action, effect: choice.effect };
    await assert.rejects(() => executor.execute({ ...input, actorId: "participant-2" }), /exact actor/);
    await assert.rejects(() => executor.execute({ ...input, sessionId: "workspace-2" }), /exact actor/);
    await assert.rejects(() => executor.execute({ ...input, subjectId: "goal-2" }), /exact actor/);
    await assert.rejects(() => executor.execute({ ...input, action: { ...choice.action, args: { ...choice.action.args, time: "10:30" } } }), /unapproved_action/);
    await assert.rejects(() => executor.execute({ ...input, effect: "prepare" }), /unapproved_action/);
    assert.equal(executor.writeCount(), 0);
  });
});

test("a review offer stops resolving once the collected values change", () => {
  const journey = bookingJourney();
  const { offer } = approveReview(appointmentMetadata, journey, "offer-old");
  const changed = { ...journey.values, time: "10:30" };
  assert.notEqual(journeyReviewVersion(version, changed), offer.version);
  assert.deepEqual(
    resolveOfferReply(offer, { text: "Confirm appointment" }, { ...context(SCOPE, "offer-old"), subjectVersion: journeyReviewVersion(version, changed) }),
    { status: "rejected", reason: "subject_version_changed" },
  );
});

test("reschedule and cancel are separate journeys on an existing booking id and version", async () => {
  await withExecutor(async (executor) => {
    const booked = (await approveAndExecute(executor, appointmentMetadata, bookingJourney(), "offer-b", SCOPE.goal)).appointment;

    let journey = beginJourney(appointmentRescheduleMetadata, { bookingId: booked.id, bookingVersion: booked.version });
    assert.equal(journey.field, "date");
    journey = advanceJourney(appointmentRescheduleMetadata, journey, "2027-01-05");
    journey = advanceJourney(appointmentRescheduleMetadata, journey, "10:30");
    const moved = (await approveAndExecute(executor, appointmentRescheduleMetadata, journey, "offer-r", booked.id)).appointment;
    assert.deepEqual([moved.id, moved.date, moved.time, moved.version], [booked.id, "2027-01-05", "10:30", "2"]);

    // The old version and a foreign participant get no approval and write nothing.
    const stale = beginJourney(appointmentCancelMetadata, { bookingId: booked.id, bookingVersion: booked.version });
    const staleChoice = approveReview(appointmentCancelMetadata, stale, "offer-stale").choice;
    await assert.rejects(() => executor.requestApproval({ ...owner, subjectId: booked.id, action: staleChoice.action, expiresAt, offerId: "offer-stale" }), /booking_stale/);
    const current = beginJourney(appointmentCancelMetadata, { bookingId: moved.id, bookingVersion: moved.version });
    const choice = approveReview(appointmentCancelMetadata, current, "offer-c").choice;
    await assert.rejects(() => executor.requestApproval({ ...owner, actorId: "participant-2", subjectId: moved.id, action: choice.action, expiresAt, offerId: "offer-f" }), /booking_not_found/);
    assert.equal(executor.writeCount(), 2);

    // Two approvals of the same version: the second is stale by the time it executes.
    const first = { ...owner, subjectId: moved.id, action: choice.action, effect: choice.effect, eventId: "event-c1" };
    const tokenOne = await executor.requestApproval({ ...first, expiresAt, offerId: "offer-c1" });
    const tokenTwo = await executor.requestApproval({ ...first, sessionId: "workspace-2", expiresAt, offerId: "offer-c2" });
    assert.equal((await executor.execute({ ...first, token: tokenOne })).state, "cancelled");
    await assert.rejects(() => executor.execute({ ...first, sessionId: "workspace-2", token: tokenTwo, eventId: "event-c2" }), /booking_stale/);
    assert.equal(executor.writeCount(), 3);
  });
});

test("collected values and final arguments are validated", () => {
  const invalid = (run: () => unknown) => assert.throws(run, (error: unknown) => error instanceof PresentationValidationError && error.code === "invalid_value");
  let journey = beginJourney(appointmentMetadata, { service: "Consultation", location: "clinic-downtown" });
  assert.equal(journey.field, "date");
  for (const value of ["banana", true, 20261230, "2026-02-31", "  "]) invalid(() => advanceJourney(appointmentMetadata, journey, value));
  journey = advanceJourney(appointmentMetadata, journey, "2026-12-30");
  assert.equal(journey.field, "time");
  invalid(() => beginJourney(appointmentMetadata, { date: "banana" }));
  // The contract's input() runs on the finished values, including a hand-built journey.
  const values = { bookingId: "appt-1", bookingVersion: "1" };
  const strict: CapabilityPresentationMetadata = {
    ...appointmentCancelMetadata,
    contract: { ...appointmentCancelMetadata.contract, input: () => { throw new Error("rejected"); } },
  };
  invalid(() => beginJourney(strict, values));
  invalid(() => interactionForJourney(strict, { phase: "review", values }, { version, scope: SCOPE, expiresAt }));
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
