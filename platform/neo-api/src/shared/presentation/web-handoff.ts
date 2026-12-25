import { createHash, randomBytes } from "node:crypto";

/**
 * Scoped web handoff contract.
 *
 * The URL carries only an opaque random id. The claims stay server-side in a caller-supplied
 * store keyed by the id's digest, so a page holding only the URL can load the handoff while
 * nothing is readable from the URL itself. Ownership is re-checked on every load and submit,
 * and a submit consumes the handoff atomically. A submit plans a `prepare` step only, never
 * an approval.
 *
 * `neo-core/public-access.ts` cannot hold these without a migration: its rows require a Neo
 * workspace and a staff user, restrict `scope_type`, and have no column for these bindings.
 */

export const MAX_SCOPED_WEB_HANDOFF_MS = 60 * 60 * 1000;

export type ScopedWebHandoffClaims = Readonly<{
  /** Server-resolved opaque actor id. */
  actorId: string;
  goalId: string;
  subjectId: string;
  subjectVersion: string;
  /** What the page is for, e.g. a capability operation id. */
  purpose: string;
  /** Channel/route the handoff belongs to, e.g. "whatsapp.homes". */
  route: string;
  issuedAt: string;
  expiresAt: string;
}>;

/** Caller-supplied storage. `consume` must be atomic: true for exactly one caller per digest. */
export type ScopedWebHandoffStore = Readonly<{
  insert(digest: string, claims: ScopedWebHandoffClaims): Promise<void>;
  read(digest: string): Promise<ScopedWebHandoffClaims | undefined>;
  consume(digest: string): Promise<boolean>;
}>;

export type ScopedWebHandoffErrorCode = "invalid_claims" | "invalid_token" | "expired_token" | "token_binding_mismatch";

export class ScopedWebHandoffError extends Error {
  constructor(readonly code: ScopedWebHandoffErrorCode) {
    super(`Scoped web handoff rejected: ${code}.`);
    this.name = "ScopedWebHandoffError";
  }
}

export type ScopedWebHandoffAccess = Readonly<{
  token: string;
  store: ScopedWebHandoffStore;
  /** What the serving page route is for. */
  expected: Pick<ScopedWebHandoffClaims, "purpose" | "route">;
  /** Re-reads server records: the actor still owns the subject at this version and the goal is open. */
  isCurrent: (claims: ScopedWebHandoffClaims) => Promise<boolean>;
  now?: Date;
}>;

export async function issueScopedWebHandoff(input: {
  store: ScopedWebHandoffStore;
  claims: ScopedWebHandoffClaims;
  now?: Date;
}): Promise<string> {
  const { actorId, goalId, subjectId, subjectVersion, purpose, route, issuedAt, expiresAt } = input.claims;
  const claims = { actorId, goalId, subjectId, subjectVersion, purpose, route, issuedAt, expiresAt };
  const issued = Date.parse(issuedAt);
  const lifetime = Date.parse(expiresAt) - issued;
  if (Object.values(claims).some((value) => typeof value !== "string" || !value.trim())
    || !(issued <= (input.now ?? new Date()).getTime()) || !(lifetime > 0 && lifetime <= MAX_SCOPED_WEB_HANDOFF_MS)) {
    throw new ScopedWebHandoffError("invalid_claims");
  }
  const token = randomBytes(32).toString("base64url");
  await input.store.insert(digestScopedWebHandoff(token), Object.freeze(claims));
  return token;
}

/** Loads the claims for a token and revalidates expiry, page binding and current ownership. */
export async function verifyScopedWebHandoff(input: ScopedWebHandoffAccess): Promise<ScopedWebHandoffClaims> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.token)) throw new ScopedWebHandoffError("invalid_token");
  const claims = await input.store.read(digestScopedWebHandoff(input.token));
  if (!claims) throw new ScopedWebHandoffError("invalid_token");
  if (!((input.now ?? new Date()).getTime() < Date.parse(claims.expiresAt))) throw new ScopedWebHandoffError("expired_token");
  if (claims.purpose !== input.expected.purpose || claims.route !== input.expected.route || !(await input.isCurrent(claims))) {
    throw new ScopedWebHandoffError("token_binding_mismatch");
  }
  return claims;
}

export function digestScopedWebHandoff(token: string): string {
  return `sha256:${createHash("sha256").update(token).digest("hex")}`;
}

export type ScopedWebHandoffSubmitPlan =
  | { status: "accepted"; claims: ScopedWebHandoffClaims; operationKey: string; effect: "prepare" }
  | { status: "rejected"; reason: ScopedWebHandoffErrorCode | "replayed" };

/** Revalidates, then consumes the handoff. `operationKey` is the stable key for the prepare step. */
export async function planScopedWebHandoffSubmit(input: ScopedWebHandoffAccess): Promise<ScopedWebHandoffSubmitPlan> {
  let claims: ScopedWebHandoffClaims;
  try {
    claims = await verifyScopedWebHandoff(input);
  } catch (error) {
    if (error instanceof ScopedWebHandoffError) return { status: "rejected", reason: error.code };
    throw error;
  }
  const operationKey = digestScopedWebHandoff(input.token);
  if (!(await input.store.consume(operationKey))) return { status: "rejected", reason: "replayed" };
  return { status: "accepted", claims, operationKey, effect: "prepare" };
}
