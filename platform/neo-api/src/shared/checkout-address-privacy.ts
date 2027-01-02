import { redactSecrets } from "./secret-redaction";

const addressFields = ["recipient_name", "line1", "line2", "city", "state", "country", "landmark", "delivery_instructions"];

// Mask only the place-name token for detection. Never change the submitted address.
const placeToken = /(^|,\s*)((?:behind|beside|near|opposite)\s+|(?:no\.?\s*)?\d+[a-z]?\s+)?(?:pwd?|pin|otp|password)(?=\s+(?:bus\s*stop|estate|filling station|plaza|close|street|road|avenue|junction|roundabout|quarters)(?:\s*(?:,|$)|\s+(?:beside|near|opposite)\s))/giu;
const locatedInitials = /(^|,\s*)((?:behind|beside|near|opposite)\s+)pwd?(?=,\s*\p{L})|^pwd?(?=,\s*\p{L}+\s+\p{L}+\s+(?:road|street|avenue)\b)/giu;

export function sensitiveCheckoutFields(data: Record<string, unknown>): string[] {
  return addressFields.filter((key) => {
    const value = data[key];
    if (typeof value !== "string") return false;
    const text = value.trim();
    const probe = ["line1", "line2", "landmark", "city", "delivery_instructions"].includes(key)
      ? text.replace(placeToken, "$1$2").replace(locatedInitials, "$1$2")
      : text;
    return text.includes("[REDACTED SECRET") || redactSecrets(probe) !== probe;
  });
}
