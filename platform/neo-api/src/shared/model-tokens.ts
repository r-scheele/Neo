import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

/** The most one model request may carry, instructions, chat, message and tool results together. */
export const MAXIMUM_REQUEST_TOKENS = 200_000;

/** Tokens as OpenAI's current models count them. Words that look like a control token, such as "<|endoftext|>", are counted as ordinary text. */
export const modelTokens = (text: string) => countTokens(text, { disallowedSpecial: new Set() });

/** True when a request must not be sent because it is too large. Says so in the log, without any of its words. */
export function overRequestCeiling(body: string): boolean {
  // A token is at least one byte, so an ordinary request needs no counting. The chat is JSON inside the request's JSON; a model sees one layer.
  if (Buffer.byteLength(body) <= MAXIMUM_REQUEST_TOKENS || modelTokens(body.replace(/\\(["\\])/g, "$1")) <= MAXIMUM_REQUEST_TOKENS) return false;
  console.warn(`A model request over ${MAXIMUM_REQUEST_TOKENS} tokens was not sent.`);
  return true;
}
