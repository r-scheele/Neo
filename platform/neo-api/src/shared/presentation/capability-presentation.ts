import type { CapabilityEffect, ProviderCapabilityContract } from "../platform/domain-capability-contract";
import { assertValidInteraction, isCapabilityEffect, PresentationValidationError } from "./interaction";
import type { Interaction, InteractionChoice, InteractionScope } from "./interaction";

/**
 * Declarative presentation metadata for a capability operation: its required inputs, where
 * each input's options come from, and the trusted follow-up actions that may be offered next.
 * The operation's effect and id come from a real `ProviderCapabilityContract`; follow-up
 * action ids are server-owned. A raw provider response can never create an action.
 */

export type PresentationOptionValue = Readonly<{ value: string; label: string }>;
export type PresentationOptionSource = Readonly<{ options: readonly PresentationOptionValue[] }>;

/** Convenience for a static list of options whose value equals its label. */
export function literalOptions(...values: string[]): PresentationOptionSource {
  return { options: values.map((value) => ({ value, label: value })) };
}

export type PresentationField = Readonly<{
  key: string;
  label: string;
  required: boolean;
  description?: string;
  optionSource?: PresentationOptionSource;
}>;

export type PresentationFollowUp = Readonly<{
  /** Trusted action id, drawn from the capability contract. */
  key: string;
  label: string;
  description?: string;
  effect: CapabilityEffect;
}>;

export type CapabilityPresentationMetadata = Readonly<{
  /** The real capability contract; the operation id and effect come from it. */
  contract: ProviderCapabilityContract<unknown, unknown>;
  title: string;
  body: string;
  fields: readonly PresentationField[];
  followUps: readonly PresentationFollowUp[];
}>;

function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new PresentationValidationError("invalid_metadata", `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

export function assertValidPresentationMetadata(metadata: CapabilityPresentationMetadata): void {
  if (metadata.contract === undefined || metadata.contract === null) {
    throw new PresentationValidationError("invalid_metadata", "metadata.contract is required.");
  }
  nonEmpty(metadata.contract.id, "metadata.contract.id");
  if (!isCapabilityEffect(metadata.contract.effect)) {
    throw new PresentationValidationError("invalid_metadata", "metadata.contract.effect is not a CapabilityEffect.");
  }
  nonEmpty(metadata.title, "metadata.title");
  nonEmpty(metadata.body, "metadata.body");
  if (!Array.isArray(metadata.fields) || !Array.isArray(metadata.followUps)) {
    throw new PresentationValidationError("invalid_metadata", "metadata.fields and metadata.followUps must be arrays.");
  }

  const fieldKeys = new Set<string>();
  for (const field of metadata.fields) {
    nonEmpty(field.key, "field.key");
    nonEmpty(field.label, "field.label");
    if (fieldKeys.has(field.key)) throw new PresentationValidationError("invalid_metadata", `duplicate field key: ${field.key}`);
    fieldKeys.add(field.key);
    if (field.optionSource !== undefined) {
      if (!Array.isArray(field.optionSource.options) || field.optionSource.options.length === 0) {
        throw new PresentationValidationError("invalid_metadata", `field ${field.key} optionSource must have options.`);
      }
      const seen = new Set<string>();
      for (const option of field.optionSource.options) {
        nonEmpty(option.value, `field ${field.key} option value`);
        nonEmpty(option.label, `field ${field.key} option label`);
        if (seen.has(option.value)) throw new PresentationValidationError("invalid_metadata", `field ${field.key} optionSource has duplicate value: ${option.value}`);
        seen.add(option.value);
      }
    }
  }

  const followUpKeys = new Set<string>();
  for (const followUp of metadata.followUps) {
    nonEmpty(followUp.key, "followUp.key");
    nonEmpty(followUp.label, "followUp.label");
    if (followUpKeys.has(followUp.key)) throw new PresentationValidationError("invalid_metadata", `duplicate followUp key: ${followUp.key}`);
    followUpKeys.add(followUp.key);
    if (!isCapabilityEffect(followUp.effect)) {
      throw new PresentationValidationError("invalid_metadata", `followUp ${followUp.key} effect is not a CapabilityEffect: ${String(followUp.effect)}`);
    }
  }
}

export type DeriveInteractionOptions = Readonly<{
  version: string;
  scope: InteractionScope;
  purpose?: string;
  headerText?: string;
  footer?: string;
  expiresAt?: string;
}>;

/**
 * Derives the next Interaction (the follow-up/confirmation offer) from normalised values.
 * Only declared field keys are accepted, values must be scalars, and a value for a field
 * with an option source must be a member of its options. Required fields must be present.
 * A raw provider response with undeclared keys, non-scalars, or unknown option values is
 * rejected before any action id is minted; provider data can only ever reach `args`.
 */
export function deriveNextInteraction(
  metadata: CapabilityPresentationMetadata,
  normalizedValues: Readonly<Record<string, unknown>>,
  options: DeriveInteractionOptions,
): Interaction {
  assertValidPresentationMetadata(metadata);

  const declared = new Set(metadata.fields.map((field) => field.key));
  for (const key of Object.keys(normalizedValues)) {
    if (!declared.has(key)) {
      throw new PresentationValidationError("unknown_input", `Normalised value key "${key}" is not declared by the operation metadata.`);
    }
  }

  for (const field of metadata.fields) {
    const value = normalizedValues[field.key];
    if (field.required && (value === undefined || value === null || (typeof value === "string" && value.trim() === ""))) {
      throw new PresentationValidationError("missing_required", `Required field "${field.key}" is missing.`);
    }
    if (value !== undefined && value !== null) {
      if (!isScalar(value)) {
        throw new PresentationValidationError("non_scalar", `Field "${field.key}" must be a scalar value.`);
      }
      if (field.optionSource !== undefined && (typeof value !== "string" || !field.optionSource.options.some((option) => option.value === value))) {
        throw new PresentationValidationError("not_an_option", `Field "${field.key}" value is not one of the offered options.`);
      }
    }
  }

  const args: Readonly<Record<string, unknown>> = { ...normalizedValues };
  const choices: InteractionChoice[] = metadata.followUps.map((followUp) => ({
    label: followUp.label,
    ...(followUp.description !== undefined && followUp.description !== "" ? { description: followUp.description } : {}),
    action: { id: followUp.key, args },
    effect: followUp.effect,
  }));

  const interaction: Interaction = {
    version: options.version,
    purpose: options.purpose ?? metadata.contract.id,
    body: metadata.body,
    ...(options.headerText !== undefined && options.headerText !== "" ? { headerText: options.headerText } : {}),
    ...(options.footer !== undefined && options.footer !== "" ? { footer: options.footer } : {}),
    choices,
    scope: options.scope,
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
  };
  assertValidInteraction(interaction);
  return interaction;
}

/** The first required field whose value is absent, in declared field order. */
export function nextRequiredField(
  metadata: CapabilityPresentationMetadata,
  normalizedValues: Readonly<Record<string, unknown>>,
): string | undefined {
  assertValidPresentationMetadata(metadata);
  for (const field of metadata.fields) {
    if (!field.required) continue;
    const value = normalizedValues[field.key];
    if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return field.key;
  }
  return undefined;
}

/**
 * Derives the Interaction that collects one declared input from its option source. Selecting
 * an option stages a value (`effect: "prepare"`): it never authorises an action, and the
 * staged value is carried only in `args`, never in the action id.
 */
export function deriveFieldInteraction(
  metadata: CapabilityPresentationMetadata,
  fieldKey: string,
  options: DeriveInteractionOptions,
): Interaction {
  assertValidPresentationMetadata(metadata);

  const field = metadata.fields.find((candidate) => candidate.key === fieldKey);
  if (field === undefined) {
    throw new PresentationValidationError("unknown_field", `No field declared for key "${fieldKey}".`);
  }
  if (field.optionSource === undefined) {
    throw new PresentationValidationError("no_option_source", `Field "${fieldKey}" has no option source and cannot be presented as choices.`);
  }

  const choices: InteractionChoice[] = field.optionSource.options.map((option) => ({
    label: option.label,
    action: { id: `${metadata.contract.id}.select.${field.key}`, args: { [field.key]: option.value } },
    effect: "prepare",
  }));

  const interaction: Interaction = {
    version: options.version,
    purpose: options.purpose ?? `${metadata.contract.id}.select.${field.key}`,
    body: field.label,
    ...(field.description !== undefined && field.description !== "" ? { footer: field.description } : {}),
    choices,
    scope: options.scope,
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
  };
  assertValidInteraction(interaction);
  return interaction;
}

/**
 * Derives a free-text prompt (no choices) for one declared input that has no option source.
 * The participant's typed value is captured by the caller and fed back as a normalised value.
 */
export function deriveFreeTextPrompt(
  metadata: CapabilityPresentationMetadata,
  fieldKey: string,
  options: DeriveInteractionOptions,
): Interaction {
  assertValidPresentationMetadata(metadata);

  const field = metadata.fields.find((candidate) => candidate.key === fieldKey);
  if (field === undefined) {
    throw new PresentationValidationError("unknown_field", `No field declared for key "${fieldKey}".`);
  }

  const interaction: Interaction = {
    version: options.version,
    purpose: options.purpose ?? `${metadata.contract.id}.prompt.${field.key}`,
    body: field.label,
    ...(field.description !== undefined && field.description !== "" ? { footer: field.description } : {}),
    choices: [],
    scope: options.scope,
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
  };
  assertValidInteraction(interaction);
  return interaction;
}
