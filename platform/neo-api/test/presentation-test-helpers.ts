import type { CapabilityEffect } from "../src/shared/platform/domain-capability-contract";
import type { Interaction, InteractionChoice, InteractionScope } from "../src/shared/presentation/interaction";

export const SCOPE: InteractionScope = Object.freeze({
  participant: "participant-1",
  workspace: "workspace-1",
  goal: "goal-1",
});

export const NOW = "2026-12-24T12:00:00.000Z";

export const WINDOW_OPEN = { deliveryEligibility: { mode: "in_session" } as const } as const;
export const WINDOW_CLOSED = { deliveryEligibility: { mode: "blocked", reasonCode: "window_closed" } as const } as const;

export function choice(
  label: string,
  options: { description?: string; effect?: CapabilityEffect; id?: string; key?: string; args?: Record<string, unknown> } = {},
): InteractionChoice {
  const actionId = options.id ?? `action.${label}`;
  return {
    key: options.key ?? actionId,
    label,
    ...(options.description !== undefined ? { description: options.description } : {}),
    action: { id: actionId, args: options.args ?? {} },
    effect: options.effect ?? "read",
  };
}

export function interaction(overrides: Partial<Interaction> = {}): Interaction {
  return {
    version: "v1",
    purpose: "test",
    body: "Choose an option.",
    choices: [],
    scope: SCOPE,
    ...overrides,
  };
}
