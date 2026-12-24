/**
 * Authoritative delivery eligibility, supplied by the programme that owns scheduling,
 * consent, preferences, the template registry and the 24-hour window (#515). This layer
 * renders what it is told; it never decides eligibility itself.
 */

export type DeliveryTemplate = Readonly<{
  name: string;
  languageCode: string;
  bodyParameters: readonly string[];
  /** Template quick-reply buttons are fixed at approval; each maps to one choice by key. */
  quickReplies: readonly Readonly<{ index: number; choiceKey: string }>[];
}>;

export type DeliveryEligibility =
  | { mode: "in_session" }
  | { mode: "template"; template: DeliveryTemplate }
  | { mode: "blocked"; reasonCode: string };
