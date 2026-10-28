import type { LocalUser } from "@/lib/auth/user";
import { homesBackendUrl } from "./homes-backend";
import { HttpError } from "./http";

/**
 * The app has one identity: the canonical Neo Homes WhatsApp participant. The
 * server side reads that session from the Homes backend instead of keeping a
 * second account store, so a signed-out device has no local identity at all.
 */
export async function homesSessionUser(request: Request): Promise<LocalUser | null> {
  const authorization = request.headers.get("authorization");
  const cookie = request.headers.get("cookie");
  if (!authorization && !cookie) return null;
  const headers: Record<string, string> = {};
  if (authorization) headers.authorization = authorization;
  if (cookie) headers.cookie = cookie;
  try {
    const response = await fetch(`${homesBackendUrl()}/api/homes/auth/session`, { headers });
    if (!response.ok) return null;
    const body = (await response.json()) as { user?: LocalUser | null };
    return body.user ?? null;
  } catch (error) {
    console.error("homes.session.unreachable", error instanceof Error ? error.message : String(error));
    return null;
  }
}

export async function requireHomesUser(request: Request): Promise<LocalUser> {
  const user = await homesSessionUser(request);
  if (!user) throw new HttpError(401, "unauthorized");
  return user;
}
