export const CHANNEL_OUTCOME_SCHEMA_VERSION = "neo-channel-outcome-v1" as const;

export type ChannelOutcome<
  TRoute extends string,
  TEffect extends string,
  TRecovery extends string,
> = {
  version: typeof CHANNEL_OUTCOME_SCHEMA_VERSION;
  route: TRoute;
  state: string;
  body: string;
  actions: Array<{ id: string; title: string }>;
  inputExpected: boolean;
  allowedEffects: readonly TEffect[];
  maximumWrites: number;
  recovery: TRecovery;
};

export function defineChannelOutcome<
  TRoute extends string,
  TEffect extends string,
  TRecovery extends string,
>(
  input: Omit<ChannelOutcome<TRoute, TEffect, TRecovery>, "version">,
): ChannelOutcome<TRoute, TEffect, TRecovery> {
  const outcome = { version: CHANNEL_OUTCOME_SCHEMA_VERSION, ...input };
  validateChannelOutcome(outcome);
  return outcome;
}

export function validateChannelOutcome(
  outcome: ChannelOutcome<string, string, string>,
): void {
  if (!outcome.route.trim() || !outcome.state.trim() || !outcome.body.trim()
    || !Number.isInteger(outcome.maximumWrites) || outcome.maximumWrites < 0
    || outcome.actions.length > 3
    || new Set(outcome.actions.map((action) => action.id)).size !== outcome.actions.length
    || outcome.actions.some((action) => !action.id.trim() || !action.title.trim())) {
    throw new Error(`Invalid channel outcome for ${outcome.route || "unknown route"}.`);
  }
  if (outcome.maximumWrites === 0 && outcome.allowedEffects.length > 0) {
    throw new Error(`Zero-write channel outcome ${outcome.route} cannot authorize effects.`);
  }
  if (outcome.inputExpected && outcome.actions.length > 0) {
    throw new Error(`Channel outcome ${outcome.route} cannot request free text and buttons together.`);
  }
}
