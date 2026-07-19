import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import type { WhatsAppFlowKey, WhatsAppFlowSubjectType } from "./whatsapp-flow-contracts";

export const WHATSAPP_FLOW_TOKEN_SCHEMA_VERSION = "neo-whatsapp-flow-token-v1" as const;

export type WhatsAppFlowTokenClaims = {
  schemaVersion: typeof WHATSAPP_FLOW_TOKEN_SCHEMA_VERSION;
  tenantId: string;
  domain: string;
  flowKey: WhatsAppFlowKey;
  flowVersion: string;
  screen: string;
  actorUserId: string;
  chatSessionId: string;
  subjectType: WhatsAppFlowSubjectType;
  subjectId: string;
  pendingActionId?: string;
  issuedAt: string;
  expiresAt: string;
};

export type WhatsAppFlowTokenExpectation = Pick<
  WhatsAppFlowTokenClaims,
  "tenantId" | "domain" | "flowKey" | "flowVersion" | "screen" | "actorUserId" | "chatSessionId" | "subjectType" | "subjectId"
> & { pendingActionId?: string };

export type WhatsAppFlowTokenErrorCode =
  | "malformed_token"
  | "invalid_signature"
  | "unsupported_token_schema"
  | "expired_token"
  | "token_not_yet_valid"
  | "token_binding_mismatch";

export class WhatsAppFlowTokenError extends Error {
  constructor(readonly code: WhatsAppFlowTokenErrorCode, message: string) {
    super(message);
    this.name = "WhatsAppFlowTokenError";
  }
}

export function issueWhatsAppFlowToken(input: {
  secret: string;
  claims: Omit<WhatsAppFlowTokenClaims, "schemaVersion">;
}): string {
  const secret = required(input.secret, "WhatsApp Flow token secret");
  const claims = validateClaims({ schemaVersion: WHATSAPP_FLOW_TOKEN_SCHEMA_VERSION, ...input.claims });
  const encodedPayload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = sign(secret, encodedPayload);
  return `wft1.${encodedPayload}.${signature}`;
}

export function verifyWhatsAppFlowToken(input: {
  token: string;
  secret: string;
  expected: WhatsAppFlowTokenExpectation;
  now?: Date;
}): WhatsAppFlowTokenClaims {
  const token = required(input.token, "WhatsApp Flow token");
  const secret = required(input.secret, "WhatsApp Flow token secret");
  const [prefix, encodedPayload, suppliedSignature, trailing] = token.split(".");
  if (prefix !== "wft1" || !encodedPayload || !suppliedSignature || trailing !== undefined) {
    throw new WhatsAppFlowTokenError("malformed_token", "WhatsApp Flow token is malformed.");
  }

  const expectedSignature = sign(secret, encodedPayload);
  const suppliedBytes = Buffer.from(suppliedSignature, "utf8");
  const expectedBytes = Buffer.from(expectedSignature, "utf8");
  if (suppliedBytes.length !== expectedBytes.length || !timingSafeEqual(suppliedBytes, expectedBytes)) {
    throw new WhatsAppFlowTokenError("invalid_signature", "WhatsApp Flow token signature is invalid.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new WhatsAppFlowTokenError("malformed_token", "WhatsApp Flow token payload is malformed.");
  }
  const claims = validateClaims(parsed);
  const now = input.now ?? new Date();
  if (now.getTime() < Date.parse(claims.issuedAt)) {
    throw new WhatsAppFlowTokenError("token_not_yet_valid", "WhatsApp Flow token is not valid yet.");
  }
  if (now.getTime() >= Date.parse(claims.expiresAt)) {
    throw new WhatsAppFlowTokenError("expired_token", "WhatsApp Flow token has expired.");
  }

  for (const field of ["tenantId", "domain", "flowKey", "flowVersion", "screen", "actorUserId", "chatSessionId", "subjectType", "subjectId"] as const) {
    if (claims[field] !== input.expected[field]) {
      throw new WhatsAppFlowTokenError("token_binding_mismatch", `WhatsApp Flow token ${field} binding does not match the active workflow.`);
    }
  }
  if ((claims.pendingActionId ?? undefined) !== (input.expected.pendingActionId ?? undefined)) {
    throw new WhatsAppFlowTokenError("token_binding_mismatch", "WhatsApp Flow token pendingActionId binding does not match the active workflow.");
  }
  return claims;
}

export function digestWhatsAppFlowToken(token: string): string {
  return `sha256:${createHash("sha256").update(token).digest("hex")}`;
}

function validateClaims(value: unknown): WhatsAppFlowTokenClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WhatsAppFlowTokenError("malformed_token", "WhatsApp Flow token claims must be an object.");
  }
  const claims = value as Partial<Record<keyof WhatsAppFlowTokenClaims, unknown>>;
  const allowed = new Set<keyof WhatsAppFlowTokenClaims>([
    "schemaVersion", "tenantId", "domain", "flowKey", "flowVersion", "screen", "actorUserId", "chatSessionId",
    "subjectType", "subjectId", "pendingActionId", "issuedAt", "expiresAt",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key as keyof WhatsAppFlowTokenClaims)) {
      throw new WhatsAppFlowTokenError("malformed_token", `Unknown WhatsApp Flow token claim: ${key}.`);
    }
  }
  if (claims.schemaVersion !== WHATSAPP_FLOW_TOKEN_SCHEMA_VERSION) {
    throw new WhatsAppFlowTokenError("unsupported_token_schema", "WhatsApp Flow token schema is unsupported.");
  }
  const issuedAt = requiredString(claims.issuedAt, "issuedAt");
  const expiresAt = requiredString(claims.expiresAt, "expiresAt");
  if (!Number.isFinite(Date.parse(issuedAt)) || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.parse(issuedAt)) {
    throw new WhatsAppFlowTokenError("malformed_token", "WhatsApp Flow token timestamps are invalid.");
  }
  const pendingActionId = claims.pendingActionId === undefined ? undefined : requiredString(claims.pendingActionId, "pendingActionId");
  return {
    schemaVersion: WHATSAPP_FLOW_TOKEN_SCHEMA_VERSION,
    tenantId: requiredString(claims.tenantId, "tenantId"),
    domain: requiredString(claims.domain, "domain"),
    flowKey: requiredString(claims.flowKey, "flowKey") as WhatsAppFlowKey,
    flowVersion: requiredString(claims.flowVersion, "flowVersion"),
    screen: requiredString(claims.screen, "screen"),
    actorUserId: requiredString(claims.actorUserId, "actorUserId"),
    chatSessionId: requiredString(claims.chatSessionId, "chatSessionId"),
    subjectType: requiredString(claims.subjectType, "subjectType") as WhatsAppFlowSubjectType,
    subjectId: requiredString(claims.subjectId, "subjectId"),
    ...(pendingActionId ? { pendingActionId } : {}),
    issuedAt,
    expiresAt,
  };
}

function sign(secret: string, encodedPayload: string): string {
  return createHmac("sha256", secret).update(`wft1.${encodedPayload}`).digest("base64url");
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new WhatsAppFlowTokenError("malformed_token", `WhatsApp Flow token ${label} claim is required.`);
  }
  return value.trim();
}

function required(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new WhatsAppFlowTokenError("malformed_token", `${label} is required.`);
  return normalized;
}
