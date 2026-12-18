import { createHmac, timingSafeEqual } from "node:crypto";

import { sellerSessionContext } from "../commerce/seller-auth";
import { HOMES_MOBILE_SESSION_COOKIE, resolveHomesMobileSession } from "../homes/homes-mobile-auth";
import type { AppDatabase } from "../shared/db";

export type NeoProgrammeSession = { actorUserId: string; sessionId: string };
export type NeoProgrammeSessionResolver = (seller: boolean) => Promise<NeoProgrammeSession | undefined>;

export async function resolveNeoProgrammeSession(
  db: AppDatabase, seller: boolean, cookie: string | undefined, secret: string | undefined,
): Promise<NeoProgrammeSession | undefined> {
  if (seller) {
    const context = await sellerSessionContext(db, cookie, secret);
    return context && { actorUserId: context.user.id, sessionId: context.session.id };
  }
  const token = cookie?.split(";").map((value) => value.trim()).find((value) =>
    value.startsWith(`${HOMES_MOBILE_SESSION_COOKIE}=`),
  )?.slice(HOMES_MOBILE_SESSION_COOKIE.length + 1);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const session = await resolveHomesMobileSession(db, { token });
  if (!session?.userId) return undefined;
  return { actorUserId: session.userId, sessionId: session.sessionId };
}

/** A per-session form token for programme pages; empty when the server has no session secret. */
export function neoProgrammeFormToken(secret: string | undefined, purpose: readonly string[]): string {
  return secret ? createHmac("sha256", secret).update(JSON.stringify(purpose)).digest("base64url") : "";
}

/**
 * Reads a bounded URL-encoded form and checks its token in constant time.
 * "invalid" means the request shape is wrong; "forbidden" means the token does not match.
 */
export function readNeoProgrammeForm(
  request: { body?: string; contentType?: string }, token: string,
): { form: URLSearchParams } | { error: "invalid" | "forbidden" } {
  if (!token || !request.contentType?.toLowerCase().startsWith("application/x-www-form-urlencoded")
    || Buffer.byteLength(request.body ?? "") > 8192) return { error: "invalid" };
  const form = new URLSearchParams(request.body);
  const supplied = Buffer.from(form.get("csrf") ?? "");
  return supplied.length === token.length && timingSafeEqual(supplied, Buffer.from(token)) ? { form } : { error: "forbidden" };
}
