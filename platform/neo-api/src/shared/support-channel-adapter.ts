import type { SupportCaseSubjectType } from "../commerce/buyer-retention";
import {
  defineChannelOutcome,
  type ChannelOutcome,
  validateChannelOutcome,
} from "./channel-outcome";
import { confirmedChoices } from "./confirmed-features";
import type { SupportCaseRecord } from "./support";

export const SUPPORT_CHANNEL_ADAPTER_VERSION = "neo-support-channel-adapter-v1" as const;
export const SUPPORT_CHANNEL_LEGACY_ADAPTER_VERSION = "neo-support-channel-adapter-legacy-v1" as const;

export type SupportChannelRoute = "opened" | "continued";
export type SupportChannelOutcome = ChannelOutcome<
  SupportChannelRoute,
  "support_case",
  "continue_parallel_work" | "await_subject_review" | "await_admin_resume" | "resume_current_work"
>;

export type SupportChannelAdapter = {
  version: typeof SUPPORT_CHANNEL_ADAPTER_VERSION | typeof SUPPORT_CHANNEL_LEGACY_ADAPTER_VERSION;
  opened(input: {
    supportCase: SupportCaseRecord;
    state: string;
    roleContext: string;
    duplicate: boolean;
    orderNumber?: string;
    subjectType?: SupportCaseSubjectType;
    composedBody?: string;
  }): SupportChannelOutcome;
  continued(supportCase: SupportCaseRecord, state: string): SupportChannelOutcome;
};

export const supportChannelAdapter: SupportChannelAdapter = createAdapter(SUPPORT_CHANNEL_ADAPTER_VERSION);
export const legacySupportChannelAdapter: SupportChannelAdapter = createAdapter(SUPPORT_CHANNEL_LEGACY_ADAPTER_VERSION);

export function validateSupportChannelOutcome(outcome: SupportChannelOutcome): void {
  validateChannelOutcome(outcome);
  if (outcome.route === "opened" && (outcome.maximumWrites !== 1 || !outcome.allowedEffects.includes("support_case"))) {
    throw new Error("Support opened outcome must bind exactly one idempotent support case.");
  }
  if (outcome.route === "continued" && (outcome.maximumWrites !== 0 || outcome.allowedEffects.length !== 0)) {
    throw new Error("Support continuation must be a zero-write outcome.");
  }
}

export function supportChannelOutcomeParity(
  current: SupportChannelAdapter,
  fallback: SupportChannelAdapter,
  fixture: {
    supportCase: SupportCaseRecord;
    state: string;
    roleContext: string;
    orderNumber?: string;
    subjectType?: SupportCaseSubjectType;
  },
): Array<{ route: SupportChannelRoute; parity: boolean }> {
  const cases: Array<[SupportChannelRoute, () => SupportChannelOutcome, () => SupportChannelOutcome]> = [
    [
      "opened",
      () => current.opened({ ...fixture, duplicate: false }),
      () => fallback.opened({ ...fixture, duplicate: false }),
    ],
    [
      "continued",
      () => current.continued(fixture.supportCase, fixture.state),
      () => fallback.continued(fixture.supportCase, fixture.state),
    ],
  ];
  return cases.map(([route, currentOutcome, fallbackOutcome]) => {
    const left = currentOutcome();
    const right = fallbackOutcome();
    validateSupportChannelOutcome(left);
    validateSupportChannelOutcome(right);
    return {
      route,
      parity: JSON.stringify(left) === JSON.stringify(right),
    };
  });
}

function createAdapter(version: SupportChannelAdapter["version"]): SupportChannelAdapter {
  return {
    version,
    opened(input) {
      const body = input.composedBody ?? defaultOpenedBody(input);
      const conversationHold = input.supportCase.automationScope === "conversation";
      const actions = conversationHold
        ? []
        : input.roleContext === "seller"
          ? [
              { id: "Continue current task", title: "Continue task" },
              { id: "Support status", title: "Support status" },
            ]
          : [
              // The requester's own order stays reachable; general features only once confirmed.
              ...(input.orderNumber ? [{ id: `Track order ${input.orderNumber}`, title: "Track order" }] : []),
              ...confirmedChoices([
                ...(input.orderNumber ? [] : [{ feature: "order_tracking" as const, id: "Track order", title: "Track order" }]),
                { feature: "shopping", id: "Shop products", title: "Shop products" },
              ]),
              { id: "Support status", title: "Support status" },
            ];
      const outcome = defineChannelOutcome({
        route: "opened" as const,
        state: input.state,
        body,
        actions,
        inputExpected: conversationHold,
        allowedEffects: ["support_case"] as const,
        maximumWrites: 1,
        recovery: conversationHold
          ? "await_admin_resume" as const
          : input.supportCase.automationScope === "subject"
            ? "await_subject_review" as const
            : "continue_parallel_work" as const,
      });
      validateSupportChannelOutcome(outcome);
      return outcome;
    },
    continued(supportCase, state) {
      const outcome = defineChannelOutcome({
        route: "continued" as const,
        state,
        body: `Support case ${supportCase.reference} stays open for the support team. You can continue using Neo now.`,
        actions: [],
        inputExpected: false,
        allowedEffects: [],
        maximumWrites: 0,
        recovery: "resume_current_work" as const,
      });
      validateSupportChannelOutcome(outcome);
      return outcome;
    },
  };
}

function defaultOpenedBody(input: Parameters<SupportChannelAdapter["opened"]>[0]): string {
  if (input.subjectType && input.orderNumber) {
    return `Your ${subjectLabel(input.subjectType)} request for ${input.orderNumber} is recorded under support case ${input.supportCase.reference}. That request is paused for human review, but your other Neo activity remains available. Neo did not change the delivery address, shipment, or courier booking.`;
  }
  if (input.supportCase.automationScope === "conversation") {
    return `Your support case ${input.supportCase.reference} requires review before automated commerce can resume. Only an assigned Neo support person can release this conversation hold.`;
  }
  if (input.duplicate) {
    return `Your support case ${input.supportCase.reference} is still open. I added this message for the support person. Support is reviewing it in parallel, and you can keep using Neo.`;
  }
  return `I opened support case ${input.supportCase.reference}. Support is reviewing it in parallel, and you can keep using Neo.`;
}

function subjectLabel(subjectType: SupportCaseSubjectType): string {
  return {
    change_address: "address change",
    reschedule_delivery: "delivery rescheduling",
    report_delay: "delivery delay",
    return_help: "return or refund help",
  }[subjectType];
}
