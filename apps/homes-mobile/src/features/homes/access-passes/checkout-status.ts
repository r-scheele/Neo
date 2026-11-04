import type { AccessPassCheckoutStatus } from "./types";

export type CheckoutStepState = "done" | "current" | "todo" | "failed";

export type CheckoutStep = { key: string; label: string; hint: string };

/** The steps a checkout moves through, in order. */
export const CHECKOUT_STEPS: CheckoutStep[] = [
  { key: "started", label: "Checkout started", hint: "We opened a checkout for this pass." },
  { key: "paid", label: "Payment confirmed", hint: "The payment provider confirmed the money." },
  { key: "active", label: "Pass active", hint: "Your urgency benefits are now in effect." },
];

/**
 * Which steps are done, current or failed for a checkout status. A paid
 * checkout is deliberately not an active pass: the pass activates only when
 * the participant activates it.
 */
export function checkoutStepStates(status: AccessPassCheckoutStatus): CheckoutStepState[] {
  switch (status) {
    case "pending":
    case "awaiting_payment":
      return ["done", "current", "todo"];
    case "paid":
      return ["done", "done", "current"];
    case "active":
      return ["done", "done", "done"];
    case "failed":
    case "expired":
      return ["done", "failed", "todo"];
    case "refunded":
      return ["done", "done", "failed"];
  }
}
