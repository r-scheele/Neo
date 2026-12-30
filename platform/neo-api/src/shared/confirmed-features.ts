import { neoBrand } from "./brand";

export type NeoFeature = "shopping" | "selling" | "group_deals" | "order_tracking" | "home_search" | "home_listing";

/**
 * Features the owner has confirmed work end to end. When Neo greets someone, or is asked what it
 * can do, it offers only these. Add a feature here only after the owner confirms it. The features
 * themselves stay reachable by asking for them directly, so they can still be tested.
 */
export const CONFIRMED_FEATURES: readonly NeoFeature[] = [];

export type FeatureChoice = { feature: NeoFeature; id: string; title: string };

export function confirmedChoices(
  choices: readonly FeatureChoice[],
  confirmed: readonly NeoFeature[] = CONFIRMED_FEATURES,
): Array<{ id: string; title: string }> {
  return choices.filter((choice) => confirmed.includes(choice.feature)).map(({ id, title }) => ({ id, title }));
}

/** What Neo says about itself. It never names or promises a feature; confirmed ones appear as buttons. */
export function neoIntroduction(hasChoices: boolean): string {
  return hasChoices
    ? `Hi, I’m ${neoBrand("neo").name}. Tell me what you need, or choose an option below.`
    : `Hi, I’m ${neoBrand("neo").name}. I’m still being tested, so I can’t promise what I can do yet. Tell me what you need.`;
}
