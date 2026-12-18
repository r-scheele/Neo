import { createHmac } from "node:crypto";

import { sellerSessionContext } from "../commerce/seller-auth";
import { HOMES_MOBILE_SESSION_COOKIE, resolveHomesMobileSession } from "../homes/homes-mobile-auth";
import type { AppDatabase } from "../shared/db";
import { verifyNeoWebCsrf } from "./neo-web-csrf";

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

/** Derives the server-side proof, which must be masked separately for each rendered form. */
export function neoProgrammeFormProof(secret: string, purpose: readonly string[]): Buffer {
  return createHmac("sha256", secret).update(JSON.stringify(purpose)).digest();
}

/**
 * Reads a bounded URL-encoded form and checks its token in constant time.
 * "invalid" means the request shape is wrong; "forbidden" means the token does not match.
 */
export function readNeoProgrammeForm(
  request: { body?: string; contentType?: string }, proof: Buffer | undefined,
): { form: URLSearchParams } | { error: "invalid" | "forbidden" } {
  if (!proof || !request.contentType?.toLowerCase().startsWith("application/x-www-form-urlencoded")
    || Buffer.byteLength(request.body ?? "") > 8192) return { error: "invalid" };
  const form = new URLSearchParams(request.body);
  return verifyNeoWebCsrf(proof, form.get("csrf")) ? { form } : { error: "forbidden" };
}
