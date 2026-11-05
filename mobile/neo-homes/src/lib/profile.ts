import type { LocalUser } from "@/lib/auth/user";

export const MAX_NAME = 50;
export const MAX_LOCATION = 60;

export function displayName(user: LocalUser | null | undefined) {
  return user?.fullName?.trim() || user?.firstName?.trim() || maskedPhone(user) || "Neo guest";
}

export function guestLocation(user: LocalUser | null | undefined) {
  return user?.location?.trim() || null;
}

/** The canonical number is only ever shown masked in the app. */
export function maskedPhone(user: LocalUser | null | undefined) {
  const digits = (user?.canonicalPhone ?? "").replace(/\D/g, "");
  if (!digits) return "";
  return `\u2022\u2022\u2022\u2022 ${digits.slice(-4)}`;
}
