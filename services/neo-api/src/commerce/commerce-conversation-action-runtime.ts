import type { PendingActionRecord } from "../shared/pending-actions";
import type { ConversationToolName } from "../shared/conversation-state";
import {
  COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  type ConversationToolAuthorization,
  type ConversationToolConfirmation,
  type ConversationToolIdempotency,
} from "./commerce-conversation-tools";
import {
  defineDomainActionRuntime,
  type PlatformActionPolicyDecision,
} from "../shared/platform/domain-actions";
import {
  PLATFORM_EXECUTION_BINDING_VERSION,
  validatePlatformExecutionBinding,
  type PlatformExecutionBinding,
} from "../shared/platform/domain-policy";

export type RegisteredConversationActionAuthorization =
  | {
      kind: "pending_action";
      actorUserId: string;
      idempotencyKey: string;
      pendingAction: Pick<PendingActionRecord, "id" | "actorUserId" | "status" | "confirmationEventId">;
    }
  | {
      kind: "verified_identity";
      chatSessionId: string;
      sessionUserId: string;
      actorUserId: string;
      subjectUserId: string;
      idempotencyKey: string;
    }
  | {
      kind: "verified_buyer";
      actorUserId: string;
      idempotencyKey: string;
    }
  | {
      kind: "verified_seller";
      actorUserId: string;
      idempotencyKey: string;
    }
  | {
      kind: "verified_requester";
      chatSessionId: string;
      sessionUserId: string;
      actorUserId: string;
      requesterUserId: string;
      idempotencyKey: string;
    }
  | {
      kind: "public";
      actorUserId: string;
      idempotencyKey: string;
    };

const allowed = (): PlatformActionPolicyDecision => ({ allowed: true });
const denied = (code: string, message: string): PlatformActionPolicyDecision => ({ allowed: false, code, message });

const exactAuthorization = (expected: ConversationToolAuthorization) => ({
  evidence,
  tool,
}: {
  evidence: RegisteredConversationActionAuthorization;
  tool: ConversationToolName;
}): PlatformActionPolicyDecision => {
  if (evidence.kind !== expected) {
    return denied("authorization_kind_mismatch", `${tool} requires ${expected} authorization.`);
  }
  const binding = registeredConversationActionBinding(evidence);
  const baseBinding = validatePlatformExecutionBinding(binding, {
    domain: "commerce",
    actorMustMatchSubject: true,
    sessionRequired: expected === "verified_identity" || expected === "verified_requester",
    confirmationRequired: false,
    actionRequired: false,
  });
  if (!baseBinding.allowed && baseBinding.code === "actor_missing") {
    return denied("actor_or_idempotency_key_missing", `${tool} requires an actor and idempotency key.`);
  }
  if (expected === "verified_identity") {
    if (evidence.kind !== "verified_identity"
      || !evidence.chatSessionId.trim()
      || evidence.actorUserId !== evidence.sessionUserId
      || evidence.actorUserId !== evidence.subjectUserId) {
      return denied("verified_identity_subject_mismatch", `${tool} requires the exact verified session subject.`);
    }
  }
  if (expected === "verified_requester") {
    if (evidence.kind !== "verified_requester"
      || !evidence.chatSessionId.trim()
      || evidence.actorUserId !== evidence.sessionUserId
      || evidence.actorUserId !== evidence.requesterUserId) {
      return denied("verified_requester_subject_mismatch", `${tool} requires the exact verified session requester.`);
    }
  }
  return allowed();
};

export const COMMERCE_CONVERSATION_ACTION_RUNTIME = defineDomainActionRuntime<
  "commerce",
  ConversationToolName,
  ConversationToolAuthorization,
  ConversationToolConfirmation,
  ConversationToolIdempotency,
  RegisteredConversationActionAuthorization
>({
  registration: COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  authorizationPolicies: {
    public: exactAuthorization("public"),
    verified_buyer: exactAuthorization("verified_buyer"),
    verified_seller: exactAuthorization("verified_seller"),
    pending_action: exactAuthorization("pending_action"),
    verified_identity: exactAuthorization("verified_identity"),
    verified_requester: exactAuthorization("verified_requester"),
  },
  confirmationPolicies: {
    none: () => allowed(),
    pending_action: ({ evidence, tool }) => {
      if (evidence.kind !== "pending_action" || evidence.pendingAction.status !== "executing") {
        return denied("pending_action_confirmation_missing", `${tool} requires a claimed pending action and confirmation event.`);
      }
      const binding = registeredConversationActionBinding(evidence);
      const decision = validatePlatformExecutionBinding(binding, {
        domain: "commerce",
        actorMustMatchSubject: true,
        sessionRequired: false,
        confirmationRequired: true,
        actionRequired: true,
      });
      return decision.allowed
        ? allowed()
        : denied("pending_action_confirmation_missing", `${tool} requires a claimed pending action and confirmation event.`);
    },
  },
  idempotencyPolicies: {
    read_only: () => allowed(),
    pending_action: ({ evidence, tool }) => evidence.kind === "pending_action"
      && evidence.idempotencyKey === evidence.pendingAction.id
      ? allowed()
      : denied("pending_action_idempotency_mismatch", `${tool} requires a claimed pending action and confirmation event.`),
    unique_subject: ({ evidence, tool }) => {
      if (tool !== "record_privacy_request") return allowed();
      return evidence.kind === "verified_identity"
        && evidence.idempotencyKey === `privacy-deletion:${evidence.subjectUserId}`
        ? allowed()
        : denied("subject_idempotency_key_mismatch", `${tool} requires a stable subject idempotency key.`);
    },
    unique_session_requester: ({ evidence, tool }) => evidence.kind === "verified_requester"
      && evidence.idempotencyKey === `support-request:${evidence.chatSessionId}:${evidence.requesterUserId}`
      ? allowed()
      : denied("session_requester_idempotency_key_mismatch", `${tool} requires a stable session requester idempotency key.`),
  },
});

export function registeredConversationActionBinding(
  evidence: RegisteredConversationActionAuthorization,
): PlatformExecutionBinding {
  if (evidence.kind === "pending_action") {
    return {
      version: PLATFORM_EXECUTION_BINDING_VERSION,
      domain: "commerce",
      actorId: evidence.actorUserId,
      subjectId: evidence.pendingAction.actorUserId,
      actionId: evidence.pendingAction.id,
      confirmationEventId: evidence.pendingAction.confirmationEventId ?? undefined,
      idempotencyKey: evidence.idempotencyKey,
    };
  }
  if (evidence.kind === "verified_identity") {
    return {
      version: PLATFORM_EXECUTION_BINDING_VERSION,
      domain: "commerce",
      actorId: evidence.actorUserId,
      subjectId: evidence.subjectUserId,
      sessionId: evidence.chatSessionId,
      idempotencyKey: evidence.idempotencyKey,
    };
  }
  if (evidence.kind === "verified_requester") {
    return {
      version: PLATFORM_EXECUTION_BINDING_VERSION,
      domain: "commerce",
      actorId: evidence.actorUserId,
      subjectId: evidence.requesterUserId,
      sessionId: evidence.chatSessionId,
      idempotencyKey: evidence.idempotencyKey,
    };
  }
  return {
    version: PLATFORM_EXECUTION_BINDING_VERSION,
    domain: "commerce",
    actorId: evidence.actorUserId,
    subjectId: evidence.actorUserId,
    idempotencyKey: evidence.idempotencyKey,
  };
}
