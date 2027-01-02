import { UploadStorageTimeoutError } from "../../shared/uploads";
import { HomesListingsError } from "./types";

/**
 * Maps a Homes domain failure to a stable mobile error code so the app can
 * explain the cause without leaking the domain's internal wording.
 */
const CONFIRMATION_CODES = new Set([
  "invalid_token",
  "not_open",
  "expired",
  "duplicate",
  "binding_mismatch",
  "not_found",
  "unknown_action",
  "invalid_registration",
]);

export function mapHomesListingsError(error: unknown): HomesListingsError {
  if (error instanceof HomesListingsError) return error;
  if (error instanceof UploadStorageTimeoutError) return new HomesListingsError("server_error", error.message, 503);
  const message = error instanceof Error ? error.message : String(error);
  // The platform confirmation failure carries a stable code, so it is matched
  // on the code rather than on wording that may change.
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && CONFIRMATION_CODES.has(code)) {
    return new HomesListingsError(
      "stale_review",
      "Your listing changed after the review. Review it again before publishing.",
      409,
    );
  }
  if (/outside the exact owner|not available in this owner|is not available in your account/i.test(message)) {
    return new HomesListingsError("not_found", "That listing is not available in your account.", 404);
  }
  if (/changed after review|no longer complete|no longer open|confirmation token is invalid|confirmation has expired|confirmation does not match|already claimed|confirmation has already|already been used|is no longer valid/i.test(message)) {
    return new HomesListingsError("stale_review", "Your listing changed after the review. Review it again before publishing.", 409);
  }
  if (/is incomplete/i.test(message)) {
    return new HomesListingsError("incomplete_listing", message.replace(/^Homes listing /, "Your listing "), 422);
  }
  if (/^Review the complete rental costs/.test(message)) {
    return new HomesListingsError("invalid_request", message, 400);
  }
  if (/must be a supported private photo|Homes media must be between|content does not match|extension does not match|too large/i.test(message)) {
    return new HomesListingsError("upload_denied", message.replace(/^Homes /, "That "), 415);
  }
  if (/changed\. Review the current version/i.test(message)) {
    return new HomesListingsError("conflict", message.replace(/^Homes /, "Your "), 409);
  }
  if (/must |requires |cannot be edited|is required|is invalid/i.test(message)) {
    return new HomesListingsError("invalid_request", message.replace(/^Homes /, "Your "), 400);
  }
  return new HomesListingsError("server_error", "Your listing could not be updated. Refresh and try again.", 500);
}

/**
 * Runs a domain call and converts its failure into a typed lane error. The
 * domain stays the single owner of the Homes rules; the lane only names the
 * failure for the app.
 */
export async function withHomesListingsErrors<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw mapHomesListingsError(error);
  }
}
