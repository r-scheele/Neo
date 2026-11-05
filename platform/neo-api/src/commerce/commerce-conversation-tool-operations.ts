import {
  COMMERCE_CONVERSATION_TOOL_RESULT_SCHEMA_VERSION,
  CONVERSATION_TOOL_REGISTRY,
  CONVERSATION_TOOL_REGISTRY_VERSION,
  type ConversationToolAuthorization,
  type ConversationToolConfirmation,
  type ConversationToolIdempotency,
  type ConversationToolKind,
} from "./commerce-conversation-tools";
import { CONVERSATION_TOOL_NAMES, type ConversationToolName } from "../shared/conversation-state";
import type { VersionedContractId } from "../shared/platform/domain-tools";

export const CONVERSATION_TOOL_OPERATIONAL_REGISTRY_VERSION = "neo-conversation-tool-operations-v1" as const;
export const CONVERSATION_TOOL_ARGUMENT_SCHEMA_VERSION = "neo-conversation-tool-arguments-v1" as const;

export type ConversationToolRetryPolicy = "never" | "transient_before_effect";
export type ConversationToolRecoveryPolicy = "reask" | "retry" | "review" | "reconcile";

export type ConversationToolOperationalContract = {
  tool: ConversationToolName;
  kind: ConversationToolKind;
  authorization: ConversationToolAuthorization;
  confirmation: ConversationToolConfirmation;
  idempotency: ConversationToolIdempotency;
  argumentSchemaVersion: typeof CONVERSATION_TOOL_ARGUMENT_SCHEMA_VERSION;
  resultSchemaVersion: VersionedContractId;
  timeoutMs: number;
  maxAttempts: number;
  retryPolicy: ConversationToolRetryPolicy;
  safeErrorCode: string;
  telemetryCode: string;
  recoveryPolicy: ConversationToolRecoveryPolicy;
};

export type ConversationToolInvocation = {
  tool: ConversationToolName;
  actorId: string;
  sessionId?: string;
  subjectId?: string;
  payload: Record<string, unknown>;
};

export type ConversationToolContractValidation =
  | { valid: true; contract: ConversationToolOperationalContract }
  | { valid: false; code: "unknown_tool" | "invalid_binding" | "invalid_payload" | "sensitive_payload"; safeMessage: string };

export const CONVERSATION_TOOL_OPERATIONAL_REGISTRY: Readonly<Record<ConversationToolName, ConversationToolOperationalContract>> =
  Object.freeze(Object.fromEntries(CONVERSATION_TOOL_NAMES.map((name) => {
    const semantic = CONVERSATION_TOOL_REGISTRY[name];
    const providerAdjacent = new Set<ConversationToolName>([
      "get_delivery_options",
      "initiate_payment",
      "request_refund",
      "seller_order_request_dispatch",
      "seller_order_confirm_dispatch",
      "queue_seller_customer_follow_up",
    ]).has(name);
    const retryPolicy: ConversationToolRetryPolicy = semantic.kind === "read" || providerAdjacent
      ? "transient_before_effect"
      : "never";
    const recoveryPolicy: ConversationToolRecoveryPolicy = providerAdjacent
      ? "reconcile"
      : semantic.kind === "action"
        ? "review"
        : "reask";
    const contract: ConversationToolOperationalContract = {
      tool: name,
      kind: semantic.kind,
      authorization: semantic.authorization,
      confirmation: semantic.confirmation,
      idempotency: semantic.idempotency,
      argumentSchemaVersion: CONVERSATION_TOOL_ARGUMENT_SCHEMA_VERSION,
      resultSchemaVersion: semantic.resultSchemaVersion,
      timeoutMs: providerAdjacent ? 10_000 : semantic.kind === "read" ? 3_000 : 5_000,
      maxAttempts: retryPolicy === "transient_before_effect" ? 2 : 1,
      retryPolicy,
      safeErrorCode: `tool_${name}_unavailable`,
      telemetryCode: `commerce.tool.${name}`,
      recoveryPolicy,
    };
    return [name, contract];
  })) as Record<ConversationToolName, ConversationToolOperationalContract>);

export function validateConversationToolOperationalRegistry(): void {
  const names = Object.keys(CONVERSATION_TOOL_OPERATIONAL_REGISTRY);
  if (names.length !== CONVERSATION_TOOL_NAMES.length || new Set(names).size !== names.length) {
    throw new Error("Conversation tool operational registry must cover every tool exactly once.");
  }
  for (const name of CONVERSATION_TOOL_NAMES) {
    const contract = CONVERSATION_TOOL_OPERATIONAL_REGISTRY[name];
    const semantic = CONVERSATION_TOOL_REGISTRY[name];
    if (!contract || contract.tool !== name || contract.kind !== semantic.kind
      || contract.authorization !== semantic.authorization
      || contract.confirmation !== semantic.confirmation
      || contract.idempotency !== semantic.idempotency
      || contract.resultSchemaVersion !== semantic.resultSchemaVersion
      || !Number.isInteger(contract.timeoutMs) || contract.timeoutMs <= 0
      || !Number.isInteger(contract.maxAttempts) || contract.maxAttempts <= 0
      || !contract.safeErrorCode || !contract.telemetryCode) {
      throw new Error(`Operational contract is incomplete or incompatible for ${name}.`);
    }
    if (contract.maxAttempts > 1 && contract.retryPolicy !== "transient_before_effect") {
      throw new Error(`Tool ${name} cannot retry after an unbounded or potentially consequential effect.`);
    }
  }
}

export function validateConversationToolInvocation(input: unknown): ConversationToolContractValidation {
  if (!isRecord(input) || typeof input.tool !== "string" || !CONVERSATION_TOOL_NAMES.includes(input.tool as ConversationToolName)) {
    return invalid("unknown_tool", "That operation is not available.");
  }
  const contract = CONVERSATION_TOOL_OPERATIONAL_REGISTRY[input.tool as ConversationToolName];
  if (typeof input.actorId !== "string" || !input.actorId.trim()
    || (input.sessionId !== undefined && (typeof input.sessionId !== "string" || !input.sessionId.trim()))
    || (input.subjectId !== undefined && (typeof input.subjectId !== "string" || !input.subjectId.trim()))) {
    return invalid("invalid_binding", "This operation is not bound to the current verified user and session.");
  }
  if (!isRecord(input.payload) || Buffer.byteLength(JSON.stringify(input.payload), "utf8") > 32_768 || containsPrototypeKey(input.payload)) {
    return invalid("invalid_payload", "The operation details are invalid. Review them and try again.");
  }
  if (containsSensitiveKey(input.payload)) {
    return invalid("sensitive_payload", "Sensitive credentials cannot be passed through a conversation tool.");
  }
  return { valid: true, contract };
}

export function conversationToolOperationalSnapshot(): {
  registryVersion: typeof CONVERSATION_TOOL_OPERATIONAL_REGISTRY_VERSION;
  semanticRegistryVersion: typeof CONVERSATION_TOOL_REGISTRY_VERSION;
  toolCount: number;
  contracts: ConversationToolOperationalContract[];
} {
  validateConversationToolOperationalRegistry();
  return {
    registryVersion: CONVERSATION_TOOL_OPERATIONAL_REGISTRY_VERSION,
    semanticRegistryVersion: CONVERSATION_TOOL_REGISTRY_VERSION,
    toolCount: CONVERSATION_TOOL_NAMES.length,
    contracts: CONVERSATION_TOOL_NAMES.map((name) => ({ ...CONVERSATION_TOOL_OPERATIONAL_REGISTRY[name] })),
  };
}

function invalid(
  code: Extract<ConversationToolContractValidation, { valid: false }>["code"],
  safeMessage: string,
): ConversationToolContractValidation {
  return { valid: false, code, safeMessage };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function containsPrototypeKey(value: Record<string, unknown>): boolean {
  return walkKeys(value, (key) => key === "__proto__" || key === "prototype" || key === "constructor");
}

function containsSensitiveKey(value: Record<string, unknown>): boolean {
  return walkKeys(value, (key) => /(?:authorization|password|secret|access[_-]?token|private[_-]?key|cookie)/i.test(key));
}

function walkKeys(value: Record<string, unknown>, matches: (key: string) => boolean, seen = new WeakSet<object>()): boolean {
  if (seen.has(value)) return true;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (matches(key)) return true;
    if (isRecord(child) && walkKeys(child, matches, seen)) return true;
    if (Array.isArray(child) && child.some((item) => isRecord(item) && walkKeys(item, matches, seen))) return true;
  }
  return false;
}
