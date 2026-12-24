import assert from "node:assert/strict";
import test from "node:test";

import {
  assertValidPresentationMetadata,
  deriveFieldInteraction,
  deriveFreeTextPrompt,
  deriveNextInteraction,
} from "../src/shared/presentation/capability-presentation";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";
import { PresentationValidationError } from "../src/shared/presentation/interaction";
import { SCOPE } from "./presentation-test-helpers";

const metadata: CapabilityPresentationMetadata = {
  operationId: "appointments.book",
  effect: "consequential",
  title: "Book appointment",
  body: "Review and confirm.",
  fields: [
    { key: "service", label: "Which service?", required: true, optionSource: { kind: "literal", options: ["Consultation", "Follow-up"] } },
    { key: "date", label: "Which date?", required: true },
  ],
  followUps: [
    { key: "appointments.confirm", label: "Confirm", effect: "consequential" },
    { key: "appointments.cancel", label: "Cancel", effect: "consequential" },
  ],
};

const options = { version: "v1", scope: SCOPE };

test("deriveNextInteraction builds follow-up choices with trusted action ids and captured args", () => {
  const derived = deriveNextInteraction(metadata, { service: "Consultation", date: "2026-12-30" }, options);
  assert.equal(derived.purpose, "appointments.book");
  assert.equal(derived.choices.length, 2);
  assert.equal(derived.choices[0]!.action.id, "appointments.confirm");
  assert.deepEqual(derived.choices[0]!.action.args, { service: "Consultation", date: "2026-12-30" });
  assert.equal(derived.choices[0]!.effect, "consequential");
});

test("a raw provider response with undeclared keys never creates an action", () => {
  assert.throws(
    () => deriveNextInteraction(metadata, { service: "Consultation", raw_slot: "extra", provider_token: "secret" }, options),
    (error: unknown) => error instanceof PresentationValidationError && error.code === "unknown_input",
  );
});

test("invalid metadata is rejected (duplicate field keys)", () => {
  const bad = { ...metadata, fields: [metadata.fields[0]!, metadata.fields[0]!] };
  assert.throws(() => assertValidPresentationMetadata(bad), PresentationValidationError);
});

test("invalid metadata is rejected (bad effect)", () => {
  const bad = { ...metadata, effect: "not-an-effect" as never };
  assert.throws(() => assertValidPresentationMetadata(bad), PresentationValidationError);
});

test("invalid metadata is rejected (empty literal options)", () => {
  const bad: CapabilityPresentationMetadata = { ...metadata, fields: [{ key: "x", label: "X", required: true, optionSource: { kind: "literal", options: [] } }] };
  assert.throws(() => assertValidPresentationMetadata(bad), PresentationValidationError);
});

test("deriveFieldInteraction derives option choices with a prepare effect and trusted ids", () => {
  const derived = deriveFieldInteraction(metadata, "service", options);
  assert.equal(derived.choices.length, 2);
  assert.equal(derived.choices[0]!.label, "Consultation");
  assert.equal(derived.choices[0]!.effect, "prepare");
  assert.equal(derived.choices[0]!.action.id, "appointments.book.select.service");
  assert.deepEqual(derived.choices[0]!.action.args, { service: "Consultation" });
});

test("deriveFieldInteraction rejects a field without an option source", () => {
  assert.throws(() => deriveFieldInteraction(metadata, "date", options), (error: unknown) => error instanceof PresentationValidationError && error.code === "no_option_source");
});

test("deriveFieldInteraction rejects an unknown field", () => {
  assert.throws(() => deriveFieldInteraction(metadata, "nope", options), (error: unknown) => error instanceof PresentationValidationError && error.code === "unknown_field");
});

test("deriveFreeTextPrompt derives a no-choice prompt for a free-text field", () => {
  const derived = deriveFreeTextPrompt(metadata, "date", options);
  assert.equal(derived.choices.length, 0);
  assert.equal(derived.body, "Which date?");
});
