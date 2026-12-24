import type { CapabilityEffect } from "../platform/domain-capability-contract";
import { assertValidInteraction, isCapabilityEffect, PresentationValidationError } from "./interaction";
import type { Interaction, InteractionChoice, InteractionScope } from "./interaction";

/**
 * Declarative presentation metadata for a capability operation: its required inputs, where
 * each input's options come from, and the trusted follow-up actions that may be offered next.
 * Action ids in follow-ups are server-owned; a raw provider response can never create an action.
 */

export type PresentationOptionValue = Readonly<{ value: string; label: string }>;
export type PresentationOptionSource =
  | { kind: "literal"; options: readonly string[] }
  | { kind: "values"; options: readonly PresentationOptionValue[] };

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
  operationId: string;
  effect: CapabilityEffect;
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

export function assertValidPresentationMetadata(metadata: CapabilityPresentationMetadata): void {
  nonEmpty(metadata.operationId, "metadata.operationId");
  nonEmpty(metadata.title, "metadata.title");
  nonEmpty(metadata.body, "metadata.body");
  if (!isCapabilityEffect(metadata.effect)) {
    throw new PresentationValidationError("invalid_metadata", `metadata.effect is not a CapabilityEffect: ${String(metadata.effect)}`);
  }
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
      const source = field.optionSource;
      if (source.kind === "literal") {
        if (!Array.isArray(source.options) || source.options.length === 0) {
          throw new PresentationValidationError("invalid_metadata", `field ${field.key} literal optionSource must have options.`);
        }
        const seen = new Set<string>();
        for (const option of source.options) {
          nonEmpty(option, `field ${field.key} literal option`);
          if (seen.has(option)) throw new PresentationValidationError("invalid_metadata", `field ${field.key} literal optionSource has duplicate option: ${option}`);
          seen.add(option);
        }
      } else {
        if (!Array.isArray(source.options) || source.options.length === 0) {
          throw new PresentationValidationError("invalid_metadata", `field ${field.key} values optionSource must have options.`);
        }
        const seen = new Set<string>();
        for (const option of source.options) {
          nonEmpty(option.value, `field ${field.key} option value`);
          nonEmpty(option.label, `field ${field.key} option label`);
          if (seen.has(option.value)) throw new PresentationValidationError("invalid_metadata", `field ${field.key} values optionSource has duplicate value: ${option.value}`);
          seen.add(option.value);
        }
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
 * Only declared field keys are accepted as inputs, so a raw provider response with
 * undeclared keys is rejected before any action id is minted. Follow-up action ids are the
 * metadata's trusted keys; provider data can only ever reach `args`.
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

  const args: Readonly<Record<string, unknown>> = { ...normalizedValues };
  const choices: InteractionChoice[] = metadata.followUps.map((followUp) => ({
    label: followUp.label,
    ...(followUp.description !== undefined && followUp.description !== "" ? { description: followUp.description } : {}),
    action: { id: followUp.key, args },
    effect: followUp.effect,
  }));

  const interaction: Interaction = {
    version: options.version,
    purpose: options.purpose ?? metadata.operationId,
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

  const optionValues: readonly PresentationOptionValue[] = field.optionSource.kind === "literal"
    ? field.optionSource.options.map((value) => ({ value, label: value }))
    : field.optionSource.options;

  const choices: InteractionChoice[] = optionValues.map((option) => ({
    label: option.label,
    action: { id: `${metadata.operationId}.select.${field.key}`, args: { [field.key]: option.value } },
    effect: "prepare",
  }));

  const interaction: Interaction = {
    version: options.version,
    purpose: options.purpose ?? `${metadata.operationId}.select.${field.key}`,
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
    purpose: options.purpose ?? `${metadata.operationId}.prompt.${field.key}`,
    body: field.label,
    ...(field.description !== undefined && field.description !== "" ? { footer: field.description } : {}),
    choices: [],
    scope: options.scope,
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
  };
  assertValidInteraction(interaction);
  return interaction;
}
