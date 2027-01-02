import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

/**
 * Football fixture questions (§14). No fixtures source is approved (#688), so Neo gives no date or kickoff
 * time and offers no button it cannot act on. It reads and writes nothing.
 */

// A competition needs no “match” beside it. Club names are a small convenience and not meant to grow:
// an unlisted pairing is recognised as “A vs B” only when the message also says it is a match.
const COMPETITION = /\b(?:champions league|europa league|premier league|epl|ucl|la liga|serie a|bundesliga|ligue 1|afcon|world cup|npfl)\b/i;
const FOOTBALL = /\b(?:football|soccer|super eagles|arsenal|chelsea|liverpool|tottenham|man(?:chester)? (?:united|utd|city)|barcelona|real madrid|bayern|psg)\b/i;
const PAIRING = /[\p{L}\p{N}]\s+(?:vs\.?|versus)\s+\p{L}/iu;
const MATCH = /\b(?:match(?:es)?|games?|fixtures?|kick[- ]?off|play(?:s|ing)?|final)\b/i;
const ASKS = /\b(?:when|what time|what day|which day|next|fixtures?|kick[- ]?off|schedule|today|tonight|tomorrow|this week(?:end)?)\b/i;
const FIXTURE_WORD = /\b(?:match|fixture|kick[- ]?off)\b/i;
const FOLLOW = /^(?:(?:please|abeg|can you|i want to) )*(?:follow|track)\b(?!\s+(?:up|my|this|that|it|our|your)\b)/i;
// Shopping, video games, parcels, playing the game yourself, sign-ups, results and other contests belong elsewhere.
const ELSEWHERE = /\b(?:buy|sell|price|jersey|shirts?|kits?|boots?|shoes?|balls?|tickets?|shop|order|delivery|parcel|package|register|registration|video ?games?|cheap|playstation|ps\d|xbox|console|download|who won|score|where (?:can|do|to)\b.*\bplay|(?:can|want to|wanna) (?:(?:i|we) )?play|join|pitch|academy|election|debate)\b/i;
// A message that opens with a reminder request is the reminder's (same opening as `task-conversation.ts`).
// Later in a message, “remind me” is ours only when the time still depends on the fixture.
const REMINDER_FIRST = /^(?:(?:please|abeg) )?(?:remind me\b|every .{1,70}remind me\b|daily.{0,30}remind me\b|remember to ask me\b)/i;
const UNKNOWN_TIME = /\b(?:when|what time|what day|which day|next(?!\s+(?:week|month|year|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b))\b/i;
const GIVEN_TIME = /\b(?:in (?:\w+ ){1,2}(?:mins?|minutes?|hours?|days?|weeks?)|remind me (?:tomorrow|today|tonight)|\d{1,2}(?::\d\d)?\s*[ap]m|\d{1,2}:\d\d|\d{4}-\d\d-\d\d)\b/i;

export function fixtureIntent(event: WhatsAppInboundWebhookEvent): boolean {
  const text = event.messageType === "text" && !event.forwarded ? event.body?.trim() ?? "" : "";
  if (ELSEWHERE.test(text) || REMINDER_FIRST.test(text)) return false;
  if (/\bremind me\b/i.test(text) && (GIVEN_TIME.test(text) || !UNKNOWN_TIME.test(text))) return false;
  const competition = COMPETITION.test(text), pairing = PAIRING.test(text);
  if (!competition && !FOOTBALL.test(text)) return pairing && ASKS.test(text) && FIXTURE_WORD.test(text);
  return FOLLOW.test(text) || (ASKS.test(text) && (competition || pairing || MATCH.test(text)));
}

/** `remindersAvailable` must be true only where the shared reminder works for this person. */
export function fixtureReply(input: { remindersAvailable: boolean }): { body: string } {
  return {
    body: [
      "I can’t give football fixtures yet. I have no approved fixtures source, so I won’t guess a date or kickoff time. I also can’t follow a team or tell you when a match is moved.",
      "Check the competition’s or club’s official website for the fixture.",
      input.remindersAvailable
        ? "Once you have the date and time, you can ask me for a reminder. Send it as year-month-day and time, like “Remind me YYYY-MM-DD at HH:MM to watch the match”. Times are Lagos time unless you’ve saved a different time zone. The reminder will not move if the match does."
        : "",
    ].filter(Boolean).join("\n\n"),
  };
}
