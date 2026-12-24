import assert from "node:assert/strict";
import test from "node:test";

import { defineProviderCapability } from "../src/shared/platform/domain-capability-contract";
import {
  assertValidPresentationMetadata,
  deriveFieldInteraction,
  deriveFreeTextPrompt,
  deriveNextInteraction,
  literalOptions,
  nextRequiredField,
} from "../src/shared/presentation/capability-presentation";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";
import { PresentationValidationError } from "../src/shared/presentation/interaction";
import { SCOPE } from "./presentation-test-helpers";

const capability = (id: `${string}.${string}`, effect: "consequential" | "read" = "consequential") => defineProviderCapability<Record<string, unknown>, Record<string, unknown>>({
  id,
  version: `${id}-v1`,
  ownerDomain: "appointments",
  effect,
  permissions: [id],
  policyVersion: `${id}-policy-v1`,
  resultSchemaVersion: `${id}-result-v1`,
  input: (value) => value as Record<string, unknown>,
  output: (value) => value as Record<string, unknown>,
});

const metadata: CapabilityPresentationMetadata = {
  contract: capability("appointments.book"),
  title: "Book appointment",
  body: "Review and confirm.",
  fields: [
    { key: "service", label: "Which service?", required: true, optionSource: literalOptions("Consultation", "Follow-up") },
    { key: "date", label: "Which date?", required: true },
  ],
  followUps: [
    { label: "Confirm appointment", contract: capability("appointments.confirm") },
    { label: "Cancel appointment", contract: capability("appointments.cancel") },
  ],
};

const options = { version: "v1", scope: SCOPE, expiresAt: "2026-12-25T00:00:00.000Z" };

test("deriveNextInteraction builds follow-up choices with the contract effect and ids", () => {
  const derived = deriveNextInteraction(metadata, { service: "Consultation", date: "2026-12-30" }, options);
  assert.equal(derived.purpose, "appointments.book");
  assert.equal(derived.choices.length, 2);
  assert.equal(derived.choices[0]!.action.id, "appointments.confirm");
  assert.equal(derived.choices[0]!.key, "appointments.confirm");
  assert.deepEqual(derived.choices[0]!.action.args, { service: "Consultation", date: "2026-12-30" });
  assert.equal(derived.choices[0]!.effect, "consequential");
});

test("a raw provider response with undeclared keys never creates an action", () => {
  assert.throws(
    () => deriveNextInteraction(metadata, { service: "Consultation", raw_slot: "extra", provider_token: "secret", date: "2026-12-30" }, options),
    (error: unknown) => error instanceof PresentationValidationError && error.code === "unknown_input",
  );
});

test("a missing required value prevents a follow-up", () => {
  assert.throws(
    () => deriveNextInteraction(metadata, { service: "Consultation" }, options),
    (error: unknown) => error instanceof PresentationValidationError && error.code === "missing_required",
  );
});

test("a value not among the offered options prevents a follow-up", () => {
  assert.throws(
    () => deriveNextInteraction(metadata, { service: "Surgery", date: "2026-12-30" }, options),
    (error: unknown) => error instanceof PresentationValidationError && error.code === "not_an_option",
  );
});

test("only scalar values reach args", () => {
  assert.throws(
    () => deriveNextInteraction(metadata, { service: "Consultation", date: { day: 30 } as unknown as string }, options),
    (error: unknown) => error instanceof PresentationValidationError && error.code === "non_scalar",
  );
});

test("NaN values are rejected", () => {
  assert.throws(
    () => deriveNextInteraction(metadata, { service: "Consultation", date: Number.NaN }, options),
    (error: unknown) => error instanceof PresentationValidationError && error.code === "non_scalar",
  );
});

test("nextRequiredField returns the first missing required field in declared order", () => {
  assert.equal(nextRequiredField(metadata, {}), "service");
  assert.equal(nextRequiredField(metadata, { service: "Consultation" }), "date");
  assert.equal(nextRequiredField(metadata, { service: "Consultation", date: "2026-12-30" }), undefined);
});

test("invalid metadata is rejected (duplicate field keys)", () => {
  const bad: CapabilityPresentationMetadata = { ...metadata, fields: [metadata.fields[0]!, metadata.fields[0]!] };
  assert.throws(() => assertValidPresentationMetadata(bad), PresentationValidationError);
});

test("invalid metadata is rejected (empty options)", () => {
  const bad: CapabilityPresentationMetadata = { ...metadata, fields: [{ key: "x", label: "X", required: true, optionSource: { options: [] } }] };
  assert.throws(() => assertValidPresentationMetadata(bad), PresentationValidationError);
});

test("deriveFieldInteraction derives option choices with a prepare effect, trusted ids, and unique keys", () => {
  const derived = deriveFieldInteraction(metadata, "service", options);
  assert.equal(derived.choices.length, 2);
  assert.equal(derived.choices[0]!.label, "Consultation");
  assert.equal(derived.choices[0]!.effect, "prepare");
  assert.equal(derived.choices[0]!.action.id, "appointments.book.select.service");
  assert.equal(derived.choices[0]!.key, "appointments.book.select.service.Consultation");
  assert.deepEqual(derived.choices[0]!.action.args, { service: "Consultation" });
});

test("deriveFieldInteraction rejects a field without an option source", () => {
  assert.throws(() => deriveFieldInteraction(metadata, "date", options), (error: unknown) => error instanceof PresentationValidationError && error.code === "no_option_source");
});

test("deriveFreeTextPrompt derives a no-choice prompt for a free-text field", () => {
  const derived = deriveFreeTextPrompt(metadata, "date", options);
  assert.equal(derived.choices.length, 0);
  assert.equal(derived.body, "Which date?");
});
