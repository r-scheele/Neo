import { isCapabilityAction } from "../platform/domain-capability-contract";
import type { CapabilityEffect } from "../platform/domain-capability-contract";

/**
 * Semantic interaction: a channel-neutral description of what to present and the trusted
 * actions a participant may choose. Pure data — no I/O, no model, no rendering.
 */

export type InteractionScope = Readonly<{
  participant: string;
  workspace: string;
  goal: string;
}>;

export type InteractionAction = Readonly<{
  /** Trusted, server-owned action id. Never derived from provider data. */
  id: string;
  args: Readonly<Record<string, unknown>>;
}>;

export type InteractionChoice = Readonly<{
  /**
   * Unique key within this interaction. This is what a template quick reply's `choiceKey`
   * matches on (not `action.id`, which may repeat for a field with several options).
   */
  key: string;
  label: string;
  description?: string;
  action: InteractionAction;
  /** Reuses `CapabilityEffect` from `domain-capability-contract`. */
  effect: CapabilityEffect;
}>;

export type InteractionTrustedLink = Readonly<{
  url: string;
  buttonText: string;
  /** When true, the link itself shows the full result set, so over-long lists collapse to it. */
  showsFullResults?: boolean;
}>;

/** A reference to an existing published Flow (the caller mints the per-send token). */
export type PublishedFlowReference = Readonly<{
  flowId: string;
  screen: string;
  buttonText: string;
  flowAction?: "navigate" | "data_exchange";
}>;

export type Interaction = Readonly<{
  /** Version of the subject this interaction is bound to; changes invalidate the offer. */
  version: string;
  purpose: string;
  body: string;
  /** The body lists what an action approves, so the action is never offered without it. */
  bodyStatesApproval?: boolean;
  headerText?: string;
  footer?: string;
  choices: readonly InteractionChoice[];
  trustedLink?: InteractionTrustedLink;
  publishedFlowReference?: PublishedFlowReference;
  scope: InteractionScope;
  /** Required whenever any choice has an effect other than "read"; optional otherwise. */
  expiresAt?: string;
}>;

const CAPABILITY_EFFECTS: readonly CapabilityEffect[] = [
  "read",
  "prepare",
  "external_communication",
  "consequential",
  "financial",
];

/** Labels that always route to pagination; a choice may never use one. */
export const RESERVED_PAGINATION_LABELS: readonly string[] = ["see more", "more", "next"];

/** Generic confirmations that a restricted action must never expose as its bare label. */
export const GENERIC_ACTION_LABELS: readonly string[] = [
  "yes", "no", "ok", "okay", "sure", "confirm", "cancel", "y", "n", "yeah", "yep", "yes please",
];

export class PresentationValidationError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "PresentationValidationError";
  }
}

export function isCapabilityEffect(value: unknown): value is CapabilityEffect {
  return typeof value === "string" && (CAPABILITY_EFFECTS as readonly string[]).includes(value);
}

/** Restricted resolution set == every capability action (external_communication, consequential, financial). */
export const isRestrictedResolutionEffect = isCapabilityAction;

/** NFC + trim + lowercase + collapse whitespace. Used for label and reply matching. */
export function normalizeLabel(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function normalizeReplyText(value: string): string {
  return normalizeLabel(value);
}

/** True when a normalised label is a bare affirmation/negation ("yes please", "okay", "y", …). */
export function isGenericActionLabel(normalized: string): boolean {
  const stripped = normalized.replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
  return GENERIC_ACTION_LABELS.includes(stripped);
}

function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new PresentationValidationError("invalid_interaction", `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function jsonSafe(value: unknown, label: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PresentationValidationError("invalid_interaction", `${label} must be a plain object.`);
  }
  try {
    JSON.stringify(value);
  } catch {
    throw new PresentationValidationError("invalid_interaction", `${label} must be JSON-serializable.`);
  }
}

function validInstant(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(Date.parse(value))) {
    throw new PresentationValidationError("invalid_interaction", "expiresAt must be a parseable ISO instant.");
  }
  return value;
}

function noNewlines(value: string, label: string): void {
  if (/[\r\n]/.test(value)) {
    throw new PresentationValidationError("invalid_interaction", `${label} must not contain newlines.`);
  }
}

function httpsUrl(value: string, label: string): string {
  nonEmpty(value, label);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PresentationValidationError("invalid_interaction", `${label} must be an absolute https URL.`);
  }
  if (url.protocol !== "https:") {
    throw new PresentationValidationError("invalid_interaction", `${label} must be an https URL.`);
  }
  return value;
}

/** Throws `PresentationValidationError` when an interaction is structurally invalid. */
export function assertValidInteraction(interaction: Interaction): void {
  nonEmpty(interaction.version, "interaction.version");
  nonEmpty(interaction.purpose, "interaction.purpose");
  nonEmpty(interaction.body, "interaction.body");
  nonEmpty(interaction.scope.participant, "interaction.scope.participant");
  nonEmpty(interaction.scope.workspace, "interaction.scope.workspace");
  nonEmpty(interaction.scope.goal, "interaction.scope.goal");
  validInstant(interaction.expiresAt);
  if (interaction.headerText !== undefined && interaction.headerText !== "") {
    noNewlines(interaction.headerText, "interaction.headerText");
  }
  if (!Array.isArray(interaction.choices)) {
    throw new PresentationValidationError("invalid_interaction", "interaction.choices must be an array.");
  }

  const labels = new Set<string>();
  const keys = new Set<string>();
  let hasNonReadChoice = false;
  for (const choice of interaction.choices) {
    const label = nonEmpty(choice.label, "choice.label");
    noNewlines(label, "choice.label");
    nonEmpty(choice.key, "choice.key");
    nonEmpty(choice.action.id, "choice.action.id");
    jsonSafe(choice.action.args, "choice.action.args");
    if (!isCapabilityEffect(choice.effect)) {
      throw new PresentationValidationError("invalid_interaction", `choice.effect is not a CapabilityEffect: ${String(choice.effect)}`);
    }
    if (choice.effect !== "read") hasNonReadChoice = true;

    if (keys.has(choice.key)) {
      throw new PresentationValidationError("invalid_interaction", `Duplicate choice key: ${choice.key}`);
    }
    keys.add(choice.key);

    const normalized = normalizeLabel(label);
    if (labels.has(normalized)) {
      throw new PresentationValidationError("invalid_interaction", `Duplicate choice label: ${label}`);
    }
    labels.add(normalized);
    if (RESERVED_PAGINATION_LABELS.includes(normalized)) {
      throw new PresentationValidationError("invalid_interaction", `Choice label is reserved for pagination: ${label}`);
    }
    if (isCapabilityAction(choice.effect) && isGenericActionLabel(normalized)) {
      throw new PresentationValidationError("invalid_interaction", `A restricted choice must use a specific label, not "${label}".`);
    }
  }

  if (hasNonReadChoice && interaction.expiresAt === undefined) {
    throw new PresentationValidationError("invalid_interaction", "An interaction with any non-read choice requires an expiry.");
  }

  if (interaction.trustedLink !== undefined) {
    httpsUrl(interaction.trustedLink.url, "interaction.trustedLink.url");
    nonEmpty(interaction.trustedLink.buttonText, "interaction.trustedLink.buttonText");
  }
  if (interaction.publishedFlowReference !== undefined) {
    nonEmpty(interaction.publishedFlowReference.flowId, "interaction.publishedFlowReference.flowId");
    nonEmpty(interaction.publishedFlowReference.screen, "interaction.publishedFlowReference.screen");
    nonEmpty(interaction.publishedFlowReference.buttonText, "interaction.publishedFlowReference.buttonText");
  }
}
