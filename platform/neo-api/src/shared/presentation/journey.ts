import {
  assertValidPresentationMetadata,
  deriveFieldInteraction,
  deriveFreeTextPrompt,
  deriveNextInteraction,
  nextRequiredField,
} from "./capability-presentation";
import type { CapabilityPresentationMetadata, DeriveInteractionOptions } from "./capability-presentation";
import { PresentationValidationError } from "./interaction";
import type { Interaction } from "./interaction";

/**
 * Generic metadata-driven journey driver.
 *
 * It sequences one capability operation's required inputs into a deterministic
 * `collect -> review` path, derived entirely from `CapabilityPresentationMetadata`. There is
 * no per-provider conversation tree: a provider contributes only metadata (fields, option
 * sources, follow-up capability contracts) and this driver — together with the renderer and
 * resolver — turns it into interactions and reviews.
 *
 * The driver is pure: it returns the next `Journey` state and the `Interaction` to present.
 * Rendering, reply resolution, and consequential execution stay with the existing
 * renderer/resolver/approval boundary.
 */

export type Journey = Readonly<{
  phase: "collect" | "review";
  /** Set only while collecting: the declared field key currently being asked for. */
  field?: string;
  /** Validated, staged values collected so far (only declared, scalar, option-valid values). */
  values: Readonly<Record<string, unknown>>;
}>;

function isScalar(value: unknown): value is string | number | boolean {
  if (typeof value === "number") return Number.isFinite(value);
  return typeof value === "string" || typeof value === "boolean";
}

function assertValidValue(
  metadata: CapabilityPresentationMetadata,
  fieldKey: string,
  value: unknown,
): void {
  const field = metadata.fields.find((candidate) => candidate.key === fieldKey);
  if (field === undefined) {
    throw new PresentationValidationError("unknown_field", `No field declared for key "${fieldKey}".`);
  }
  if (!isScalar(value)) {
    throw new PresentationValidationError("non_scalar", `Field "${fieldKey}" must be a finite scalar value.`);
  }
  if (field.optionSource !== undefined && (typeof value !== "string" || !field.optionSource.options.some((option) => option.value === value))) {
    throw new PresentationValidationError("not_an_option", `Field "${fieldKey}" value is not one of the offered options.`);
  }
}

function assertDeclaredValues(metadata: CapabilityPresentationMetadata, values: Readonly<Record<string, unknown>>): void {
  const declared = new Set(metadata.fields.map((field) => field.key));
  for (const key of Object.keys(values)) {
    if (!declared.has(key)) {
      throw new PresentationValidationError("unknown_input", `Value key "${key}" is not declared by the operation metadata.`);
    }
  }
  for (const field of metadata.fields) {
    const value = values[field.key];
    if (value !== undefined && value !== null) assertValidValue(metadata, field.key, value);
  }
}

/** Starts the journey at the first missing required field, or straight to review. */
export function beginJourney(
  metadata: CapabilityPresentationMetadata,
  initialValues: Readonly<Record<string, unknown>> = {},
): Journey {
  assertValidPresentationMetadata(metadata);
  assertDeclaredValues(metadata, initialValues);
  const field = nextRequiredField(metadata, initialValues);
  return field === undefined
    ? { phase: "review", values: Object.freeze({ ...initialValues }) }
    : { phase: "collect", field, values: Object.freeze({ ...initialValues }) };
}

/** Derives the `Interaction` to present for the current journey phase. */
export function interactionForJourney(
  metadata: CapabilityPresentationMetadata,
  journey: Journey,
  options: DeriveInteractionOptions,
): Interaction {
  assertValidPresentationMetadata(metadata);
  if (journey.phase === "review") return deriveNextInteraction(metadata, journey.values, options);
  const field = journey.field;
  if (field === undefined) {
    throw new PresentationValidationError("invalid_journey", "A collect journey is missing its field.");
  }
  const definition = metadata.fields.find((candidate) => candidate.key === field);
  if (definition === undefined) {
    throw new PresentationValidationError("unknown_field", `No field declared for key "${field}".`);
  }
  return definition.optionSource !== undefined
    ? deriveFieldInteraction(metadata, field, options)
    : deriveFreeTextPrompt(metadata, field, options);
}

/**
 * Validates one resolved value for the current collecting field and advances to the next
 * missing field, or to review once every required field is present.
 */
export function advanceJourney(
  metadata: CapabilityPresentationMetadata,
  journey: Journey,
  value: unknown,
): Journey {
  assertValidPresentationMetadata(metadata);
  if (journey.phase !== "collect" || journey.field === undefined) {
    throw new PresentationValidationError("not_collecting", "Cannot advance a review journey; resolve a follow-up action instead.");
  }
  const field = journey.field;
  assertValidValue(metadata, field, value);
  const values = Object.freeze({ ...journey.values, [field]: value });
  const next = nextRequiredField(metadata, values);
  return next === undefined
    ? { phase: "review", values }
    : { phase: "collect", field: next, values };
}
