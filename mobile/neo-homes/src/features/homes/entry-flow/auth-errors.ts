import { LocalApiError } from "@/lib/local-api";

export type AuthNotice = { tone: "info" | "danger"; message: string };

function code(caught: unknown): string | undefined {
  return caught instanceof LocalApiError ? caught.code : undefined;
}

/** Sign-in failures: field errors stay under the phone field, the rest above it. */
export function signInFailure(caught: unknown): { field?: string; notice?: AuthNotice } {
  switch (code(caught)) {
    case "invalid_phone_number":
      return { field: "Enter a valid WhatsApp number. Outside Nigeria, start with +." };
    case "challenge_rate_limited":
      return { notice: { tone: "info", message: "Wait a moment before requesting another code." } };
    case "backend_unavailable":
      return { notice: { tone: "danger", message: "Neo is not reachable right now. Please try again." } };
    default:
      return { notice: { tone: "danger", message: "Couldn’t send the code. Try again." } };
  }
}

/** Verify failures: wrong/expired codes stay under the cells, the rest above them. */
export function verifyFailure(caught: unknown): {
  invalid?: boolean;
  expired?: boolean;
  notice?: AuthNotice;
} {
  switch (code(caught)) {
    case "invalid_verification_code":
      return { invalid: true };
    case "challenge_expired":
      return { expired: true };
    case "challenge_consumed":
      return { expired: true };
    case "challenge_rate_limited":
      return { notice: { tone: "info", message: "Wait a moment before requesting another code." } };
    case "backend_unavailable":
      return { notice: { tone: "danger", message: "Neo is not reachable right now. Please try again." } };
    default:
      return { notice: { tone: "danger", message: "Couldn’t verify that code. Try again." } };
  }
}

/** Resend failures: the expiry means the old code is gone, so offer a new one. */
export function resendFailure(caught: unknown): { notice?: AuthNotice; expired?: boolean } {
  const failure = verifyFailure(caught);
  if (failure.expired) return { expired: true };
  return { notice: failure.notice };
}
