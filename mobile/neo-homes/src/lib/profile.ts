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

/** Arrival greeting follows the device clock, never a server timezone. */
export function arrivalGreeting(user: Pick<LocalUser, "firstName" | "fullName"> | null | undefined, now = new Date()) {
  const hour = now.getHours();
  const greeting = hour >= 5 && hour < 12 ? "Good morning" : hour >= 12 && hour < 17 ? "Good afternoon" : "Good evening";
  const name = user?.firstName?.trim() || user?.fullName?.trim() || "";
  return name && !name.includes("@") && !/^[+\d\s().-]+$/.test(name) ? `${greeting}, ${name}.` : `${greeting}.`;
}
