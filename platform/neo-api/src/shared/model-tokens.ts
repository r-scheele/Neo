import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

/** The most one model request may carry, instructions, chat, message and tool results together. */
export const MAXIMUM_REQUEST_TOKENS = 200_000;

/** Tokens as OpenAI's current models count them. Words that look like a control token, such as "<|endoftext|>", are counted as ordinary text. */
export const modelTokens = (text: string) => countTokens(text, { disallowedSpecial: new Set() });

/** What a model is given: every field name and text in the request, decoded, with a little for the structure around each. */
const requestTokens = (value: unknown): number => typeof value === "string" ? modelTokens(value) + 2
  : value && typeof value === "object" ? Object.entries(value).reduce((sum, [name, inner]) => sum + (Array.isArray(value) ? 0 : modelTokens(name)) + requestTokens(inner), 2) : 2;

/**
 * True when a request must not be sent because it is too large. Says so in the log, without any of its words. `apart` is an
 * allowance for content that is not text, such as a photo.
 */
export function overRequestCeiling(body: string, apart = 0): boolean {
  const most = MAXIMUM_REQUEST_TOKENS - apart;
  // A token is at least one byte, so an ordinary request needs no counting.
  if (Buffer.byteLength(body) <= most || requestTokens(JSON.parse(body)) <= most) return false;
  console.warn(`A model request over ${MAXIMUM_REQUEST_TOKENS} tokens was not sent.`);
  return true;
}
