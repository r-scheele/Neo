import { createHash, randomBytes } from "node:crypto";

/**
 * Scoped web handoff contract.
 *
 * The URL carries only an opaque random id. The claims stay server-side in a caller-supplied
 * store keyed by the id's digest, so nothing is readable from the URL itself. The URL alone is
 * not enough: the page must resolve the viewer's identity server-side, and every load and submit
 * requires it to match the actor and re-checks ownership. A submit consumes the handoff
 * atomically, after which it no longer loads. A submit plans a `prepare` step only, never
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
  isConsumed(digest: string): Promise<boolean>;
}>;

export type ScopedWebHandoffErrorCode = "invalid_claims" | "invalid_token" | "expired_token" | "token_binding_mismatch" | "replayed";

export class ScopedWebHandoffError extends Error {
  constructor(readonly code: ScopedWebHandoffErrorCode) {
    super(`Scoped web handoff rejected: ${code}.`);
    this.name = "ScopedWebHandoffError";
  }
}

export type ScopedWebHandoffAccess = Readonly<{
  token: string;
  store: ScopedWebHandoffStore;
  /** The signed-in viewer, resolved by the server; never taken from the URL or the form. */
  viewerActorId: string;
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

/** Loads the claims of an unconsumed token and revalidates expiry, viewer, page binding and ownership. */
export async function verifyScopedWebHandoff(input: ScopedWebHandoffAccess): Promise<ScopedWebHandoffClaims> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.token)) throw new ScopedWebHandoffError("invalid_token");
  const claims = await input.store.read(digestScopedWebHandoff(input.token));
  if (!claims) throw new ScopedWebHandoffError("invalid_token");
  if (claims.actorId !== input.viewerActorId || claims.purpose !== input.expected.purpose || claims.route !== input.expected.route) {
    throw new ScopedWebHandoffError("token_binding_mismatch");
  }
  const live = (input.now ?? new Date()).getTime() < Date.parse(claims.expiresAt);
  const current = live && await input.isCurrent(claims);
  // Read last: a submit that lands during the ownership check also makes that check fail.
  if (await input.store.isConsumed(digestScopedWebHandoff(input.token))) throw new ScopedWebHandoffError("replayed");
  if (!live) throw new ScopedWebHandoffError("expired_token");
  if (!current) throw new ScopedWebHandoffError("token_binding_mismatch");
  return claims;
}

export function digestScopedWebHandoff(token: string): string {
  return `sha256:${createHash("sha256").update(token).digest("hex")}`;
}

export type ScopedWebHandoffSubmitPlan =
  | { status: "accepted"; claims: ScopedWebHandoffClaims; operationKey: string; effect: "prepare" }
  | { status: "rejected"; reason: ScopedWebHandoffErrorCode };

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
  if (!(await input.store.consume(operationKey))) {
    // Only a completed submit counts as used; a newer handoff can also have closed this one.
    return { status: "rejected", reason: (await input.store.isConsumed(operationKey)) ? "replayed" : "invalid_token" };
  }
  return { status: "accepted", claims, operationKey, effect: "prepare" };
}
