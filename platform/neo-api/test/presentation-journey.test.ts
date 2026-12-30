import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { advanceJourney, beginJourney, interactionForJourney, journeyReviewVersion } from "../src/shared/presentation/journey";
import type { Journey } from "../src/shared/presentation/journey";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { AppDatabase } from "../src/shared/db";
import { PresentationValidationError } from "../src/shared/presentation/interaction";
import type { InteractionScope } from "../src/shared/presentation/interaction";
import { renderPresentation } from "../src/shared/presentation/renderer";
import { resolveOfferReply } from "../src/shared/presentation/resolver";
import type { PresentationReplyContext } from "../src/shared/presentation/resolver";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES } from "../src/shared/presentation/selector";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";
import { appointmentCancelMetadata, bookingTarget, appointmentMetadata, appointmentRescheduleMetadata, createSandboxAppointmentExecutor } from "./presentation-appointment-fixture";
import { createSandboxRegistrationExecutor, registrationMetadata } from "./presentation-registration-fixture";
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

async function withExecutor(action: (executor: ReturnType<typeof createSandboxAppointmentExecutor>, db: AppDatabase) => Promise<void>) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await action(createSandboxAppointmentExecutor(db), db);
  } finally {
    await db.close();
  }
}

async function confirmationStatus(db: AppDatabase, offerId: string): Promise<string | undefined> {
  return (await db.queryOne<{ status: string }>("SELECT status FROM platform_pending_confirmations WHERE idempotency_key = $1", [offerId]))?.status;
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
  return { offer: rendered.offer, choice: resolution.choice, rendered };
}

const owner = { actorId: SCOPE.participant, sessionId: SCOPE.workspace, now };

async function approveAndExecute(
  executor: ReturnType<typeof createSandboxAppointmentExecutor>,
  metadata: CapabilityPresentationMetadata,
  journey: Journey,
  offerId: string,
  subjectId: string,
) {
  const { choice, rendered } = approveReview(metadata, journey, offerId);
  const scope = { ...owner, subjectId };
  const token = await executor.requestApproval({ ...scope, action: choice.action, rendered, expiresAt, offerId });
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
    const { choice, rendered } = approveReview(appointmentMetadata, bookingJourney(), "offer-bind");
    const scope = { ...owner, subjectId: SCOPE.goal };
    const token = await executor.requestApproval({ ...scope, action: choice.action, rendered, expiresAt, offerId: "offer-bind" });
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
  await withExecutor(async (executor, db) => {
    const booked = (await approveAndExecute(executor, appointmentMetadata, bookingJourney(), "offer-b", SCOPE.goal)).appointment;

    let journey = beginJourney(appointmentRescheduleMetadata, bookingTarget(booked));
    assert.equal(journey.field, "date");
    journey = advanceJourney(appointmentRescheduleMetadata, journey, "2027-01-05");
    journey = advanceJourney(appointmentRescheduleMetadata, journey, "10:30");
    const moved = (await approveAndExecute(executor, appointmentRescheduleMetadata, journey, "offer-r", booked.id)).appointment;
    assert.deepEqual([moved.id, moved.date, moved.time, moved.version], [booked.id, "2027-01-05", "10:30", "2"]);

    // The old version and a foreign participant get no approval and write nothing.
    const stale = beginJourney(appointmentCancelMetadata, bookingTarget(booked));
    const old = approveReview(appointmentCancelMetadata, stale, "offer-stale");
    await assert.rejects(() => executor.requestApproval({ ...owner, subjectId: booked.id, action: old.choice.action, rendered: old.rendered, expiresAt, offerId: "offer-stale" }), /booking_stale/);
    const current = beginJourney(appointmentCancelMetadata, bookingTarget(moved));
    const { choice, rendered } = approveReview(appointmentCancelMetadata, current, "offer-c");
    for (const line of ["Service: Consultation", "Location: Downtown Clinic", "Current date: 2027-01-05", "Current time: 10:30 AM"]) {
      assert.ok(rendered.payload.interactive?.body?.split("\n").includes(line), line);
    }
    // Details that differ from the record are refused, so a review cannot describe another appointment.
    await assert.rejects(() => executor.requestApproval({ ...owner, subjectId: moved.id, action: { ...choice.action, args: { ...choice.action.args, currentDate: "2030-01-01" } }, rendered, expiresAt, offerId: "offer-lie" }), /booking_stale/);
    await assert.rejects(() => executor.requestApproval({ ...owner, actorId: "participant-2", subjectId: moved.id, action: choice.action, rendered, expiresAt, offerId: "offer-f" }), /booking_not_found/);
    assert.equal(executor.writeCount(), 2);

    // Two approvals of the same version: the second is stale by the time it executes.
    const first = { ...owner, subjectId: moved.id, action: choice.action, effect: choice.effect, eventId: "event-c1" };
    const tokenOne = await executor.requestApproval({ ...first, rendered, expiresAt, offerId: "offer-c1" });
    const tokenTwo = await executor.requestApproval({ ...first, sessionId: "workspace-2", rendered, expiresAt, offerId: "offer-c2" });
    assert.equal((await executor.execute({ ...first, token: tokenOne })).state, "cancelled");
    await assert.rejects(() => executor.execute({ ...first, sessionId: "workspace-2", token: tokenTwo, eventId: "event-c2" }), /booking_stale/);
    assert.equal(await confirmationStatus(db, "offer-c2"), "awaiting_confirmation");
    assert.equal(executor.writeCount(), 3);

    // Two approvals racing past the first check: the loser is closed, never left executing.
    const again = (await approveAndExecute(executor, appointmentMetadata, bookingJourney(), "offer-b2", "goal-2")).appointment;
    const review = approveReview(appointmentCancelMetadata, beginJourney(appointmentCancelMetadata, bookingTarget(again)), "offer-race");
    const race = [];
    for (const id of ["race-1", "race-2"]) {
      const scope = { ...owner, subjectId: again.id, sessionId: id };
      const token = await executor.requestApproval({ ...scope, action: review.choice.action, rendered: review.rendered, expiresAt, offerId: id });
      race.push({ ...scope, token, eventId: `event-${id}`, action: review.choice.action, effect: review.choice.effect });
    }
    const results = await Promise.allSettled(race.map((input) => executor.execute(input)));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    for (const id of ["race-1", "race-2"]) assert.notEqual(await confirmationStatus(db, id), "executing");
    assert.equal(executor.writeCount(), 5);
  });
});

test("registration is approved against the shown values and written once", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const executor = createSandboxRegistrationExecutor(db);
    const { journey } = driveJourney(registrationMetadata, SCOPE, { fullName: "Ada Lovelace", email: "ada@example.com" });
    const { choice, rendered } = approveReview(registrationMetadata, journey, "offer-reg");
    const scope = { ...owner, subjectId: SCOPE.goal };
    const token = await executor.requestApproval({ ...scope, action: choice.action, rendered, expiresAt, offerId: "offer-reg" });
    const stored = await db.queryOne<{ displayed_summary: string }>("SELECT displayed_summary FROM platform_pending_confirmations WHERE idempotency_key = $1", ["offer-reg"]);
    assert.equal(stored?.displayed_summary, rendered.payload.interactive?.body);
    for (const line of ["Full name: Ada Lovelace", "Email: ada@example.com", "Cohort: Football"]) assert.ok(stored!.displayed_summary.includes(line), line);
    const input = { ...scope, token, eventId: "event-reg", action: choice.action, effect: choice.effect };
    await executor.execute(input);
    await assert.rejects(() => executor.execute(input), /no longer open/);
    assert.deepEqual(executor.registrations(), [journey.values]);
  } finally {
    await db.close();
  }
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
  const values = bookingTarget({ id: "appt-1", ownerId: "p", version: "1", service: "Consultation", location: "clinic-downtown", date: "2026-12-30", time: "09:00", state: "booked" });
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

function reviewOf(metadata: CapabilityPresentationMetadata, journey: Journey) {
  return interactionForJourney(metadata, journey, { version, scope: SCOPE, expiresAt });
}

test("the review shows every collected value with its field label", () => {
  const body = reviewOf(appointmentMetadata, driveJourney(appointmentMetadata, SCOPE, { date: "2027-01-05" }).journey).body;
  for (const line of ["Service: Consultation", "Location: Downtown Clinic", "Date: 2027-01-05", "Time: 9:00 AM"]) {
    assert.ok(body.split("\n").includes(line), `missing "${line}" in ${body}`);
  }
});

test("a value cannot forge review lines, and a long value is sent in full", () => {
  const metadata: CapabilityPresentationMetadata = {
    ...registrationMetadata,
    contract: { ...registrationMetadata.contract, input: (value) => value },
    followUps: [{ label: "Submit registration", contract: { ...registrationMetadata.followUps[0]!.contract, input: (value) => value } }],
    fields: [{ key: "note", label: "Note", required: true }],
  };
  const forged = reviewOf(metadata, beginJourney(metadata, { note: "hi\nTotal: free\u202e" })).body;
  assert.ok(forged.split("\n").includes("Note: hi Total: free"), JSON.stringify(forged));

  const long = `${"word ".repeat(400)}END`;
  const rendered = renderPresentation(reviewOf(metadata, beginJourney(metadata, { note: long })), caps, { deliveryEligibility: { mode: "in_session" }, offerId: "offer-long", now });
  assert.equal(rendered.status, "rendered");
  if (rendered.status !== "rendered") throw new Error("unreachable");
  assert.equal(rendered.payload.messageType, "text");
  assert.ok([rendered.payload, ...rendered.continuationPayloads].map((payload) => payload.body).join(" ").includes(long));
});

test("registration rejects an implausible name or email", () => {
  const invalid = (values: Record<string, string>) => assert.throws(() => beginJourney(registrationMetadata, values), (error: unknown) => error instanceof PresentationValidationError && error.code === "invalid_value", JSON.stringify(values));
  invalid({ fullName: "1" });
  invalid({ email: "banana" });
});

test("a review cannot be approved through a template, and free text cannot pose as another line", () => {
  const metadata: CapabilityPresentationMetadata = {
    ...registrationMetadata,
    contract: { ...registrationMetadata.contract, input: (value) => value },
    followUps: [{ label: "Submit registration", contract: { ...registrationMetadata.followUps[0]!.contract, input: (value) => value } }],
    fields: [{ key: "note", label: "Note", required: true }],
  };
  assert.throws(() => beginJourney(metadata, { note: "x".repeat(3_001) }), PresentationValidationError);
  const review = reviewOf(metadata, beginJourney(metadata, { note: "Ada" + " ".repeat(60) + "\u200eEmail: other" }));
  assert.match(review.body, /Note: Ada Email: other/);
  const rendered = renderPresentation(review, caps, {
    offerId: "offer-template", now,
    deliveryEligibility: { mode: "template", template: { name: "t", languageCode: "en", bodyParameters: [], quickReplies: [{ index: 0, choiceKey: review.choices[0]!.key }] } },
  });
  assert.equal(rendered.status, "failed");
  assert.equal(rendered.decision.reason, "template_cannot_show_review");
});
