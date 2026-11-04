import type {
  HomesConnectionCard,
  HomesConnectionContact,
  HomesConnectionListingSummary,
  HomesConnectionRequestStatus,
  HomesGenerativeActionEnvelope,
  HomesInterestConfirmCard,
  HomesMutualConsentCard,
  HomesConnectionStatusCard,
} from "./types";

/**
 * Typed cards for the generative UI host.
 *
 * The host renders these; this lane only supplies the payload and the action
 * envelopes. Every action carries an idempotency key, so a card that is
 * tapped twice performs the action once.
 */

export const HOMES_INTEREST_ACTION = {
  confirm: "homes.interest.confirm",
  withdraw: "homes.interest.withdraw",
  approve: "homes.consent.approve",
  decline: "homes.consent.decline",
} as const;

export function interestConfirmCard(input: {
  interestId: string;
  matchId: string;
  listing: HomesConnectionListingSummary;
  status: HomesConnectionRequestStatus;
  reviewExpiresAt: string;
  token: string;
  idempotencyKey: string;
}): HomesInterestConfirmCard {
  return {
    id: `interest-confirm:${input.interestId}`,
    type: "interest_confirm_card",
    title: "Send your interest",
    subtitle: "The person who listed this apartment has to agree before contact details are shared.",
    version: 1,
    requiresExplicitConfirmation: true,
    data: {
      interestId: input.interestId,
      matchId: input.matchId,
      listing: input.listing,
      status: input.status,
      reviewExpiresAt: input.reviewExpiresAt,
      consentNote: "Sending interest shares your contact details only if the person who listed this apartment agrees in return.",
    },
    actions: [
      {
        id: "confirm",
        label: "Send interest",
        action: {
          actionType: HOMES_INTEREST_ACTION.confirm,
          subjectId: input.interestId,
          version: 1,
          confirmationId: input.token,
          idempotencyKey: input.idempotencyKey,
          payload: { token: input.token, interestId: input.interestId },
        },
      },
      {
        id: "withdraw",
        label: "Not now",
        tone: "secondary",
        action: {
          actionType: HOMES_INTEREST_ACTION.withdraw,
          subjectId: input.interestId,
          version: 1,
          idempotencyKey: `${input.idempotencyKey}:withdraw`,
          payload: { interestId: input.interestId },
        },
      },
    ],
  };
}

export function mutualConsentCard(input: {
  interestId: string;
  matchId: string;
  listing: HomesConnectionListingSummary;
  seekerLabel: string;
  status: HomesConnectionRequestStatus;
  reviewExpiresAt: string | null;
  token: string | null;
  idempotencyKey: string;
}): HomesMutualConsentCard {
  const actions: HomesMutualConsentCard["actions"] = [];
  if (input.token) {
    actions.push({
      id: "approve",
      label: "Share contact details",
      action: {
        actionType: HOMES_INTEREST_ACTION.approve,
        subjectId: input.interestId,
        version: 1,
        confirmationId: input.token,
        idempotencyKey: input.idempotencyKey,
        payload: { token: input.token, interestId: input.interestId },
      },
    });
  }
  if (input.status === "awaiting_approval") actions.push({
    id: "decline",
    label: "Decline",
    tone: "danger",
    action: {
      actionType: HOMES_INTEREST_ACTION.decline,
      subjectId: input.interestId,
      version: 1,
      idempotencyKey: `${input.idempotencyKey}:decline`,
      payload: { interestId: input.interestId },
    },
  });
  return {
    id: `mutual-consent:${input.interestId}`,
    type: "mutual_consent_card",
    title: "Someone is interested in your listing",
    subtitle: `${input.seekerLabel} asked to be connected.`,
    version: 1,
    requiresExplicitConfirmation: true,
    data: {
      interestId: input.interestId,
      matchId: input.matchId,
      listing: input.listing,
      seeker: { label: input.seekerLabel },
      status: input.status,
      reviewExpiresAt: input.reviewExpiresAt,
      consentNote: "Both people have to agree before contact details are shared. Nothing else is created.",
    },
    actions,
  };
}

export function connectionStatusCard(input: {
  interestId: string;
  matchId: string;
  listing: HomesConnectionListingSummary;
  status: HomesConnectionRequestStatus;
  listerConsent: "pending" | "consented" | "declined";
  otherParty: HomesConnectionContact | null;
  nextStep: string;
  updatedAt: string;
  idempotencyKey: string;
}): HomesConnectionStatusCard {
  const actions: HomesConnectionStatusCard["actions"] = [];
  if (["awaiting_confirmation", "awaiting_approval"].includes(input.status)) {
    actions.push({
      id: "withdraw",
      label: "Withdraw interest",
      tone: "danger",
      action: {
        actionType: HOMES_INTEREST_ACTION.withdraw,
        subjectId: input.interestId,
        version: 1,
        idempotencyKey: `${input.idempotencyKey}:withdraw`,
        payload: { interestId: input.interestId },
      },
    });
  }
  return {
    id: `connection-status:${input.interestId}`,
    type: "connection_status_card",
    title: "Request status",
    version: 1,
    data: {
      interestId: input.interestId,
      matchId: input.matchId,
      listing: input.listing,
      status: input.status,
      listerConsent: input.listerConsent,
      otherParty: input.otherParty,
      nextStep: input.nextStep,
      updatedAt: input.updatedAt,
    },
    actions,
  };
}

/** Every card type this lane supplies, for the generative host registry. */
export const HOMES_CONNECTION_CARD_TYPES = ["interest_confirm_card", "mutual_consent_card", "connection_status_card"] as const;

export type HomesConnectionCardType = (typeof HOMES_CONNECTION_CARD_TYPES)[number];

/** A narrow check the host can use before it renders a card. */
export function isHomesConnectionCard(value: unknown): value is HomesConnectionCard {
  if (!value || typeof value !== "object") return false;
  const card = value as { type?: unknown; data?: unknown; actions?: unknown };
  return (
    typeof card.type === "string" &&
    (HOMES_CONNECTION_CARD_TYPES as readonly string[]).includes(card.type) &&
    typeof card.data === "object" &&
    card.data !== null &&
    Array.isArray(card.actions)
  );
}
