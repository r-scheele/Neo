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
