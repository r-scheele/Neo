import {
  pendingPrivacyDeletionCancellationId,
  pendingPrivacyDeletionConfirmationId,
  type PendingActionRecord,
  type PendingPrivacyDeletionRequestPayload,
} from "./pending-actions";
import type { PrivacyRequestRecord } from "./privacy";
import {
  CHANNEL_OUTCOME_SCHEMA_VERSION,
  defineChannelOutcome,
  type ChannelOutcome,
  validateChannelOutcome,
} from "./channel-outcome";

export const PRIVACY_CHANNEL_OUTCOME_VERSION = CHANNEL_OUTCOME_SCHEMA_VERSION;
export const PRIVACY_CHANNEL_ADAPTER_VERSION = "neo-privacy-channel-adapter-v1" as const;
export const PRIVACY_CHANNEL_LEGACY_ADAPTER_VERSION = "neo-privacy-channel-adapter-legacy-v1" as const;

export type PrivacyChannelRoute =
  | "review"
  | "recorded"
  | "status"
  | "status_empty"
  | "cancelled"
  | "confirmation_invalid"
  | "review_invalid";

export type PrivacyChannelOutcome = ChannelOutcome<
  PrivacyChannelRoute,
  "pending_action" | "privacy_request",
  "confirm_or_cancel" | "view_status" | "start_request" | "restart_request" | "none"
>;

export type PrivacyDeletionChannelAdapter = {
  version: typeof PRIVACY_CHANNEL_ADAPTER_VERSION | typeof PRIVACY_CHANNEL_LEGACY_ADAPTER_VERSION;
  review(action: PendingActionRecord<PendingPrivacyDeletionRequestPayload>): PrivacyChannelOutcome;
  recorded(request: PrivacyRequestRecord, composedBody?: string): PrivacyChannelOutcome;
  status(request: PrivacyRequestRecord): PrivacyChannelOutcome;
  statusEmpty(): PrivacyChannelOutcome;
  cancelled(): PrivacyChannelOutcome;
  confirmationInvalid(): PrivacyChannelOutcome;
  reviewInvalid(): PrivacyChannelOutcome;
};

export const privacyDeletionChannelAdapter: PrivacyDeletionChannelAdapter = createAdapter(PRIVACY_CHANNEL_ADAPTER_VERSION);

// Kept as a bounded route-switch rollback until parity evidence remains stable.
export const legacyPrivacyDeletionChannelAdapter: PrivacyDeletionChannelAdapter = createAdapter(PRIVACY_CHANNEL_LEGACY_ADAPTER_VERSION);

export function validatePrivacyChannelOutcome(outcome: PrivacyChannelOutcome): void {
  validateChannelOutcome(outcome);
  if (!outcome.state.startsWith("privacy_request_")) {
    throw new Error(`Invalid privacy channel outcome for ${outcome.route}.`);
  }
  if (outcome.route === "review" && (outcome.maximumWrites !== 1 || !outcome.allowedEffects.includes("pending_action"))) {
    throw new Error("Privacy review may create only its bound pending action.");
  }
  if (outcome.route === "recorded" && (outcome.maximumWrites !== 1 || !outcome.allowedEffects.includes("privacy_request"))) {
    throw new Error("Recorded privacy outcome must bind exactly one idempotent privacy request.");
  }
}

export function privacyChannelOutcomeParity(
  current: PrivacyDeletionChannelAdapter,
  fallback: PrivacyDeletionChannelAdapter,
  fixture: { action: PendingActionRecord<PendingPrivacyDeletionRequestPayload>; request: PrivacyRequestRecord },
): Array<{ route: PrivacyChannelRoute; parity: boolean }> {
  const cases: Array<[PrivacyChannelRoute, () => PrivacyChannelOutcome, () => PrivacyChannelOutcome]> = [
    ["review", () => current.review(fixture.action), () => fallback.review(fixture.action)],
    ["recorded", () => current.recorded(fixture.request), () => fallback.recorded(fixture.request)],
    ["status", () => current.status(fixture.request), () => fallback.status(fixture.request)],
    ["status_empty", () => current.statusEmpty(), () => fallback.statusEmpty()],
    ["cancelled", () => current.cancelled(), () => fallback.cancelled()],
    ["confirmation_invalid", () => current.confirmationInvalid(), () => fallback.confirmationInvalid()],
    ["review_invalid", () => current.reviewInvalid(), () => fallback.reviewInvalid()],
  ];
  return cases.map(([route, currentOutcome, fallbackOutcome]) => {
    const left = currentOutcome();
    const right = fallbackOutcome();
    validatePrivacyChannelOutcome(left);
    validatePrivacyChannelOutcome(right);
    return {
      route,
      parity: JSON.stringify({ ...left, version: undefined }) === JSON.stringify({ ...right, version: undefined }),
    };
  });
}

function createAdapter(
  version: PrivacyDeletionChannelAdapter["version"],
): PrivacyDeletionChannelAdapter {
  const outcome = (
    route: PrivacyChannelRoute,
    state: string,
    body: string,
    actions: PrivacyChannelOutcome["actions"],
    effects: PrivacyChannelOutcome["allowedEffects"],
    maximumWrites: number,
    recovery: PrivacyChannelOutcome["recovery"],
  ): PrivacyChannelOutcome => {
    const value: PrivacyChannelOutcome = defineChannelOutcome({
      route,
      state,
      body,
      actions,
      inputExpected: false,
      allowedEffects: effects,
      maximumWrites,
      recovery,
    });
    validatePrivacyChannelOutcome(value);
    return value;
  };
  const status = (request: PrivacyRequestRecord, recordedBody?: string): PrivacyChannelOutcome => {
    const nextUpdate = new Intl.DateTimeFormat("en-NG", {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
      timeZone: "Africa/Lagos",
    }).format(new Date(Date.parse(request.requestedAt) + 30 * 24 * 60 * 60 * 1_000));
    const statusBody = (() => {
      if (request.status === "completed") return `Your deletion request is complete.\nReference: ${request.confirmationCode}\nProgress: Received ✓ · Reviewed ✓ · Complete ✓`;
      if (request.status === "rejected") return `Your deletion request review is closed.\nReference: ${request.confirmationCode}\nProgress: Received ✓ · Reviewed ✓ · Closed`;
      if (request.status === "fulfilment_blocked") return `Your request is still in progress.\nReference: ${request.confirmationCode}\nProgress: Received ✓ · Reviewed ✓ · Fulfilment blocked\nNext update: by ${nextUpdate}`;
      if (request.status === "in_review") return `Your request is still in progress.\nReference: ${request.confirmationCode}\nProgress: Received ✓ · Review in progress · Deletion pending\nNext update: by ${nextUpdate}`;
      return `We’ve received your deletion request.\nReference: ${request.confirmationCode}\nProgress: Received ✓ · Review pending · Deletion pending\nNext update: by ${nextUpdate}`;
    })();
    return outcome(
      recordedBody ? "recorded" : "status",
      recordedBody ? "privacy_request_recorded" : "privacy_request_status",
      recordedBody ? `${recordedBody}\n\n${statusBody}` : statusBody,
      [{ id: "View privacy status", title: "View status" }],
      recordedBody ? ["privacy_request"] : [],
      recordedBody ? 1 : 0,
      "view_status",
    );
  };
  return {
    version,
    review(action) {
      return outcome(
        "review",
        "privacy_request_confirmation_pending",
        privacyDeletionReviewBody(),
        [
          { id: pendingPrivacyDeletionConfirmationId(action), title: "Confirm request" },
          { id: pendingPrivacyDeletionCancellationId(action), title: "Cancel" },
        ],
        ["pending_action"],
        1,
        "confirm_or_cancel",
      );
    },
    recorded(request, composedBody) {
      return status(request, composedBody);
    },
    status(request) {
      return status(request);
    },
    statusEmpty() {
      return outcome(
        "status_empty",
        "privacy_request_status_empty",
        "You do not have a deletion request to track. Nothing was submitted.",
        [{ id: "Delete my Neo data", title: "Start request" }],
        [],
        0,
        "start_request",
      );
    },
    cancelled() {
      return outcome(
        "cancelled",
        "privacy_request_cancelled",
        "Your deletion request was not submitted. No privacy-deletion request was created.",
        [],
        [],
        0,
        "none",
      );
    },
    confirmationInvalid() {
      return outcome(
        "confirmation_invalid",
        "privacy_request_confirmation_invalid",
        "That deletion confirmation is no longer valid. No deletion request was submitted. Send “Delete my Neo data” to review a current request.",
        [],
        [],
        0,
        "restart_request",
      );
    },
    reviewInvalid() {
      return outcome(
        "review_invalid",
        "privacy_request_confirmation_invalid",
        "That deletion review is no longer available. No new deletion request was submitted.",
        [],
        [],
        0,
        "restart_request",
      );
    },
  };
}

export function privacyDeletionReviewBody(): string {
  return "Review your deletion request:\n\n• Neo will assess your account, profile, conversations, private uploads, provider records, and eligible personal data.\n• Some transaction, dispute, fraud-prevention, audit, or legal records may need to be retained.\n\nNothing is submitted until you tap Confirm request.";
}
