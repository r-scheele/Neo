import type { IconName } from "@/components/ui/icons";
import type { Tone } from "@/components/ui/tones";

import type { AccessPassBenefitCode, AccessPassCheckoutStatus } from "./types";

/** Money comes from the backend in minor units and is never re-derived. */
export function formatPassPrice(amountMinorUnits: number, currency: string): string {
  const amount = amountMinorUnits / 100;
  const formatted = new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency,
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(amount);
  return formatted;
}

export function formatPassDuration(durationHours: number): string {
  if (durationHours % 24 === 0) {
    const days = durationHours / 24;
    return days === 1 ? "24 hours" : `${days} days`;
  }
  return `${durationHours} hours`;
}

export function formatPassDate(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

/** How long a pass still has, in the words a person would use. */
export function formatPassRemaining(expiresAt?: string, now: number = Date.now()): string {
  if (!expiresAt) return "";
  const remaining = new Date(expiresAt).getTime() - now;
  if (Number.isNaN(remaining)) return "";
  if (remaining <= 0) return "Expired";
  const minutes = Math.floor(remaining / 60_000);
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m left`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h left`;
}

export function passStatusLabel(status: AccessPassCheckoutStatus): string {
  switch (status) {
    case "pending":
      return "Not started";
    case "awaiting_payment":
      return "Awaiting payment";
    case "paid":
      return "Paid";
    case "active":
      return "Active";
    case "failed":
      return "Failed";
    case "expired":
      return "Expired";
    case "refunded":
      return "Refunded";
  }
}

export function passStatusStyle(status: AccessPassCheckoutStatus): { container: string; tone: Tone } {
  switch (status) {
    case "active":
    case "paid":
      return { container: "bg-success-soft", tone: "success" };
    case "awaiting_payment":
      return { container: "bg-info-soft", tone: "info" };
    case "failed":
      return { container: "bg-danger-soft", tone: "danger" };
    case "pending":
    case "expired":
    case "refunded":
      return { container: "bg-surface-muted", tone: "muted" };
  }
}

/** One glyph per benefit, so the same idea looks the same everywhere. */
export const passBenefitIcons: Record<AccessPassBenefitCode, IconName> = {
  instant_alerts: "bell",
  early_access: "clock",
  priority_processing: "sparkles",
  additional_active_searches: "list",
};

/**
 * The promise a pass makes, and the line it must never cross. The wording
 * matches the backend's own grant summary.
 */
export const PASS_HONESTY_NOTE =
  "Ordinary relevant matching stays free. A pass never makes an irrelevant listing relevant, and it never renews on its own.";

export const PASS_CHECKOUT_HONESTY_NOTE =
  "A pass activates only after the backend confirms your payment. This screen cannot grant access on its own.";
