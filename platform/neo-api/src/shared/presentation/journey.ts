import { createHash } from "node:crypto";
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

// A free-text value is one line of the approval review; short enough never to be split mid-value.
const MAX_FREE_TEXT = 3_000;

function assertValidValue(
  metadata: CapabilityPresentationMetadata,
  fieldKey: string,
  value: unknown,
): void {
  const field = metadata.fields.find((candidate) => candidate.key === fieldKey);
  if (field === undefined) {
    throw new PresentationValidationError("unknown_field", `No field declared for key "${fieldKey}".`);
  }
  if (typeof value === "object" || value === undefined) {
    throw new PresentationValidationError("non_scalar", `Field "${fieldKey}" must be a finite scalar value.`);
  }
  if (field.optionSource !== undefined) {
    if (!field.optionSource.options.some((option) => option.value === value)) {
      throw new PresentationValidationError("not_an_option", `Field "${fieldKey}" value is not one of the offered options.`);
    }
  } else if (typeof value !== "string" || value.trim() === "" || value.length > MAX_FREE_TEXT || field.validate?.(value) === false) {
    throw new PresentationValidationError("invalid_value", `Field "${fieldKey}" value is not valid.`);
  }
}

/** The finished values are the final arguments: every contract that will receive them must accept them. */
function assertContractInput(metadata: CapabilityPresentationMetadata, values: Readonly<Record<string, unknown>>): void {
  for (const contract of [metadata.contract, ...metadata.followUps.map((followUp) => followUp.contract)]) {
    try {
      contract.input({ ...values });
    } catch {
      throw new PresentationValidationError("invalid_value", `The collected values are not valid for ${contract.id}.`);
    }
  }
}

function journeyAt(metadata: CapabilityPresentationMetadata, values: Readonly<Record<string, unknown>>): Journey {
  const field = nextRequiredField(metadata, values);
  if (field !== undefined) return { phase: "collect", field, values: Object.freeze({ ...values }) };
  assertContractInput(metadata, values);
  return { phase: "review", values: Object.freeze({ ...values }) };
}

/**
 * The subject version of a review offer. It changes whenever a collected value changes, so pass
 * it as the reply context's `subjectVersion` to reject approvals of superseded values.
 */
export function journeyReviewVersion(version: string, values: Readonly<Record<string, unknown>>): string {
  const canonical = JSON.stringify(Object.keys(values).sort().map((key) => [key, values[key]]));
  return `${version}:${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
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
  return journeyAt(metadata, initialValues);
}

/** Derives the `Interaction` to present for the current journey phase. */
export function interactionForJourney(
  metadata: CapabilityPresentationMetadata,
  journey: Journey,
  options: DeriveInteractionOptions,
): Interaction {
  assertValidPresentationMetadata(metadata);
  if (journey.phase === "review") {
    // A Journey is plain data, so its values are checked again before an offer is built from them.
    assertDeclaredValues(metadata, journey.values);
    assertContractInput(metadata, journey.values);
    return deriveNextInteraction(metadata, journey.values, { ...options, version: journeyReviewVersion(options.version, journey.values) });
  }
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
  return journeyAt(metadata, { ...journey.values, [field]: value });
}
