export const MAX_UNTRUSTED_TEXT_BYTES = 2_048;

export type UntrustedTextSource =
  | "user_message"
  | "merchant_reply"
  | "profile_name"
  | "media_caption"
  | "product_text"
  | "forwarded_listing"
  | "voice_transcript"
  | "provider_result";

/** Call after applying the prompt's field and value projection. The envelope grants no authority. */
export function wrapUntrustedData(source: UntrustedTextSource, text: string) {
  let content = "";
  let bytes = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > MAX_UNTRUSTED_TEXT_BYTES) break;
    content += character;
  }
  return { source, trust: "untrusted" as const, content, truncated: content.length !== text.length };
}
