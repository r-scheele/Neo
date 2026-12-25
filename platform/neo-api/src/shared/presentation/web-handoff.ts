import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Scoped web handoff contract.
 *
 * A bounded, opaque, signed token that hands a WhatsApp participant off to a scoped web
 * surface. The token binds the server-resolved actor, goal, subject and subject version,
 * purpose, and channel/route, and carries an expiry. The token payload contains only opaque
 * server-owned identifiers — never a phone number, name, amount, or other private data — so
 * nothing private is recoverable from a URL that carries it.
 *
 * The module is pure: minting and verification write nothing. Ownership is revalidated at
 * load and again at submit by calling {@link verifyScopedWebHandoff} with the current
 * server-resolved actor. A forwarded, expired, replayed, or foreign token fails closed.
 * Submitting a form plans a `prepare` (non-consequential) step — never an approval — so a
 * form submission cannot itself authorise a consequential action. Consequential execution
 * remains on the existing capability/approval boundary.
 *
 * There is no migration: replay/idempotency storage is caller-supplied (see
 * {@link planScopedWebHandoffSubmit}). Callers that persist a handoff should store only the
 * digest returned by {@link digestScopedWebHandoff}, matching the hash-only storage of the
 * public access tokens in `src/neo-core/public-access.ts` (#137).
 */

export const SCOPED_WEB_HANDOFF_SCHEMA_VERSION = "neo-scoped-web-handoff-v1" as const;

export type ScopedWebHandoffClaims = Readonly<{
  schemaVersion: typeof SCOPED_WEB_HANDOFF_SCHEMA_VERSION;
  /** Server-resolved opaque actor id; never a phone number or display name. */
  actorId: string;
  /** Opaque goal id the handoff serves. */
  goalId: string;
  /** Opaque subject id the handoff is bound to. */
  subjectId: string;
  /** Subject version; a version change invalidates the handoff. */
  subjectVersion: string;
  /** What the page is for, e.g. a capability operation id. */
  purpose: string;
  /** Channel/route the handoff belongs to, e.g. "whatsapp.homes". */
  route: string;
  issuedAt: string;
  expiresAt: string;
}>;

export type ScopedWebHandoffExpectation = Pick<
  ScopedWebHandoffClaims,
  "actorId" | "goalId" | "subjectId" | "subjectVersion" | "purpose" | "route"
>;

export type ScopedWebHandoffErrorCode =
  | "malformed_token"
  | "invalid_signature"
  | "unsupported_token_schema"
  | "expired_token"
  | "token_not_yet_valid"
  | "token_binding_mismatch";

export class ScopedWebHandoffError extends Error {
  constructor(readonly code: ScopedWebHandoffErrorCode, message: string) {
    super(message);
    this.name = "ScopedWebHandoffError";
  }
}

export function issueScopedWebHandoff(input: {
  secret: string;
  claims: Omit<ScopedWebHandoffClaims, "schemaVersion">;
}): string {
  const secret = required(input.secret, "Scoped web handoff secret");
  const claims = validateClaims({ schemaVersion: SCOPED_WEB_HANDOFF_SCHEMA_VERSION, ...input.claims });
  const encoded = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `wh1.${encoded}.${sign(secret, encoded)}`;
}

/** Verifies signature, expiry, schema, and every binding against the expected values. */
export function verifyScopedWebHandoff(input: {
  token: string;
  secret: string;
  expected: ScopedWebHandoffExpectation;
  now?: Date;
}): ScopedWebHandoffClaims {
  const token = required(input.token, "Scoped web handoff token");
  const secret = required(input.secret, "Scoped web handoff secret");
  const [prefix, encodedPayload, suppliedSignature, trailing] = token.split(".");
  if (prefix !== "wh1" || !encodedPayload || !suppliedSignature || trailing !== undefined) {
    throw new ScopedWebHandoffError("malformed_token", "Scoped web handoff token is malformed.");
  }
  const expectedSignature = sign(secret, encodedPayload);
  const suppliedBytes = Buffer.from(suppliedSignature, "utf8");
  const expectedBytes = Buffer.from(expectedSignature, "utf8");
  if (suppliedBytes.length !== expectedBytes.length || !timingSafeEqual(suppliedBytes, expectedBytes)) {
    throw new ScopedWebHandoffError("invalid_signature", "Scoped web handoff token signature is invalid.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new ScopedWebHandoffError("malformed_token", "Scoped web handoff token payload is malformed.");
  }
  const claims = validateClaims(parsed);
  const now = input.now ?? new Date();
  if (now.getTime() < Date.parse(claims.issuedAt)) {
    throw new ScopedWebHandoffError("token_not_yet_valid", "Scoped web handoff token is not valid yet.");
  }
  if (now.getTime() >= Date.parse(claims.expiresAt)) {
    throw new ScopedWebHandoffError("expired_token", "Scoped web handoff token has expired.");
  }

  for (const field of ["actorId", "goalId", "subjectId", "subjectVersion", "purpose", "route"] as const) {
    if (claims[field] !== input.expected[field]) {
      throw new ScopedWebHandoffError("token_binding_mismatch", `Scoped web handoff token ${field} binding does not match the active context.`);
    }
  }
  return claims;
}

export function digestScopedWebHandoff(token: string): string {
  return `sha256:${createHash("sha256").update(token).digest("hex")}`;
}

export type ScopedWebHandoffRejectionReason =
  | ScopedWebHandoffErrorCode
  | "invalid_operation"
  | "replayed";

export type ScopedWebHandoffSubmitPlan =
  | { status: "accepted"; claims: ScopedWebHandoffClaims; operationKey: string; effect: "prepare" }
  | { status: "rejected"; reason: ScopedWebHandoffRejectionReason };

/**
 * Plans a form submission for a scoped handoff. Revalidates the token (ownership, bindings,
 * expiry) and checks the caller-supplied replay guard before accepting. The accepted plan is
 * a `prepare` step only — a form submission never approves or executes a consequential action.
 */
export function planScopedWebHandoffSubmit(input: {
  token: string;
  secret: string;
  expected: ScopedWebHandoffExpectation;
  operationKey: string;
  /** Caller-supplied replay storage (no migration): true when the key was already consumed. */
  isConsumed: (operationKey: string) => boolean;
  now?: Date;
}): ScopedWebHandoffSubmitPlan {
  const operationKey = typeof input.operationKey === "string" ? input.operationKey.trim() : "";
  if (!operationKey || operationKey.length > 200 || /[\u0000-\u001f\u007f]/.test(operationKey)) {
    return { status: "rejected", reason: "invalid_operation" };
  }
  if (input.isConsumed(operationKey)) return { status: "rejected", reason: "replayed" };
  let claims: ScopedWebHandoffClaims;
  try {
    claims = verifyScopedWebHandoff({ token: input.token, secret: input.secret, expected: input.expected, now: input.now });
  } catch (error) {
    if (error instanceof ScopedWebHandoffError) return { status: "rejected", reason: error.code };
    throw error;
  }
  return { status: "accepted", claims, operationKey, effect: "prepare" };
}

function validateClaims(value: unknown): ScopedWebHandoffClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ScopedWebHandoffError("malformed_token", "Scoped web handoff token claims must be an object.");
  }
  const claims = value as Partial<Record<keyof ScopedWebHandoffClaims, unknown>>;
  const allowed = new Set<keyof ScopedWebHandoffClaims>([
    "schemaVersion", "actorId", "goalId", "subjectId", "subjectVersion", "purpose", "route", "issuedAt", "expiresAt",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key as keyof ScopedWebHandoffClaims)) {
      throw new ScopedWebHandoffError("malformed_token", `Unknown scoped web handoff claim: ${key}.`);
    }
  }
  if (claims.schemaVersion !== SCOPED_WEB_HANDOFF_SCHEMA_VERSION) {
    throw new ScopedWebHandoffError("unsupported_token_schema", "Scoped web handoff token schema is unsupported.");
  }
  const issuedAt = requiredString(claims.issuedAt, "issuedAt");
  const expiresAt = requiredString(claims.expiresAt, "expiresAt");
  if (!Number.isFinite(Date.parse(issuedAt)) || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.parse(issuedAt)) {
    throw new ScopedWebHandoffError("malformed_token", "Scoped web handoff token timestamps are invalid.");
  }
  return {
    schemaVersion: SCOPED_WEB_HANDOFF_SCHEMA_VERSION,
    actorId: requiredString(claims.actorId, "actorId"),
    goalId: requiredString(claims.goalId, "goalId"),
    subjectId: requiredString(claims.subjectId, "subjectId"),
    subjectVersion: requiredString(claims.subjectVersion, "subjectVersion"),
    purpose: requiredString(claims.purpose, "purpose"),
    route: requiredString(claims.route, "route"),
    issuedAt,
    expiresAt,
  };
}

function sign(secret: string, encodedPayload: string): string {
  return createHmac("sha256", secret).update(`wh1.${encodedPayload}`).digest("base64url");
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ScopedWebHandoffError("malformed_token", `Scoped web handoff token ${label} claim is required.`);
  }
  return value.trim();
}

function required(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new ScopedWebHandoffError("malformed_token", `${label} is required.`);
  return normalized;
}
