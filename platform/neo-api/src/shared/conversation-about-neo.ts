import type { OpenAiConversationPlannerConfig } from "./commerce-conversation-contracts";
import { createOpenAiJsonPlannerTransport } from "./whatsapp-provider";

export const CONVERSATIONAL_REPLY_PROMPT_VERSION = "neo-conversational-reply-prompt-v1" as const;

const CONVERSATIONAL_REPLY_TIMEOUT_MS = 6_000;
// A full answer is an intro, one line per capability and an invitation; anything much longer is not that answer.
// WhatsApp allows 4096 characters, far above these bounds.
const ABOUT_NEO_EXTRA_LINES = 6;
const ABOUT_NEO_EXTRA_LENGTH = 400;
const CLOSING_MAX_LENGTH = 160;

/** Something Neo can do in this chat right now, described as one plain phrase. */
export type NeoCapability = { id: string; summary: string };

/** What the planner decided the customer is doing when the turn is conversation rather than a task. */
export type ConversationalAct = "none" | "about_neo" | "closing";
export const CONVERSATIONAL_ACTS: readonly ConversationalAct[] = ["none", "about_neo", "closing"];

export type ConversationalReplyContext = {
  kind: Exclude<ConversationalAct, "none">;
  /** The customer's own message. */
  body: string;
  /** Only the capabilities that are switched on for this chat at this moment. */
  capabilities: readonly NeoCapability[];
};

export type ConversationalReplyWriter = (input: ConversationalReplyContext) => Promise<string>;

export type ConversationalReply = {
  body: string;
  source: "model" | "fallback";
  /** Why the model reply was not used; absent when the model answered or no model is configured. */
  failure?: "provider_error" | "rejected_text";
  latencyMs?: number;
};

/** Answers a question about Neo from the live capability list, or acknowledges a polite closing. Falls back to deterministic wording when the model is absent, slow, failing or returns unusable text. */
export async function composeConversationalReply(writer: ConversationalReplyWriter | undefined, input: ConversationalReplyContext): Promise<ConversationalReply> {
  if (!writer) return { body: fallbackConversationalReply(input), source: "fallback" };
  const startedAt = performance.now();
  let failure: ConversationalReply["failure"];
  try {
    const accepted = acceptableConversationalReply(input, await writer(input));
    if (accepted) return { body: accepted, source: "model", latencyMs: Math.round(performance.now() - startedAt) };
    failure = "rejected_text";
  } catch {
    // A conversational reply must never fail a turn; use the deterministic reply instead.
    failure = "provider_error";
  }
  return { body: fallbackConversationalReply(input), source: "fallback", failure, latencyMs: Math.round(performance.now() - startedAt) };
}

/**
 * Rejects model output that is empty, too long, or carries links, markup, numbers or currency: prices, phone numbers,
 * dates and quantities only ever come from records. A closing must not ask anything or pitch a service.
 */
export function acceptableConversationalReply(input: Pick<ConversationalReplyContext, "kind" | "capabilities">, value: unknown): string | undefined {
  // Zero-width joiners stay allowed so composed emoji survive; every other format or control character is refused.
  if (typeof value !== "string" || /(?!\u200D)\p{Cf}|[\u2028\u2029]|(?!\n)\p{Cc}/u.test(value)) return undefined;
  const text = value.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
  if (!text) return undefined;
  if (/https?:|www\.|\b[\w-]+\.(?:com|ng|org|net|io|app|co|me|ly)\b|[<>`[\]{}#]|\p{Nd}|[₦$€£%]/iu.test(text)) return undefined;
  // Benefits and promises only ever come from records, so an answer about Neo may describe abilities but never perks.
  if (/\b(?:(?<!feel\s)free|discounts?|promo(?:tion)?s?|cashback|bonus(?:es)?|rewards?|guarantee\w*|cheap\w*|lowest|best\s+prices?|instant\w*|same[-\s]day)\b/i.test(text)) return undefined;
  if (input.kind === "about_neo") {
    // Saying plainly that Neo cannot do something is welcome; claiming an ability that is unwired or switched off is not.
    const live = new Set(input.capabilities.map((capability) => capability.id));
    if (claims(text, UNWIRED_ABILITY)) return undefined;
    if (SWITCHED_ABILITIES.some(([id, wording]) => !live.has(id) && claims(text, wording))) return undefined;
    const maxLines = input.capabilities.length + ABOUT_NEO_EXTRA_LINES;
    const maxLength = input.capabilities.reduce((total, capability) => total + capability.summary.length + 4, ABOUT_NEO_EXTRA_LENGTH);
    return text.length <= maxLength && text.split("\n").length <= maxLines ? text : undefined;
  }
  if (text.length > CLOSING_MAX_LENGTH || text.split("\n").length > 2 || text.includes("?")) return undefined;
  if (/\b(?:deals?|offers?|sales?|deliver\w*|prices?|naira|buy\w*|bought|sell\w*|sold|purchas\w*|shop\w*|stores?|orders?|products?|track\w*|pay\w*|checkout|cart|catalog\w*|catalogu\w*)\b/i.test(text)) return undefined;
  return text;
}

/** Abilities that exist in code but are not wired at runtime: availability alerts, group-deal creation and payout transfers. */
const UNWIRED_ABILITY = /\b(?:alert\w*|notif\w*|remind\w*|back\s+in\s+stock|group[-\s]?(?:deals?|buy\w*)|transfer\w*)\b/i;
/** Wording that names a switchable ability, so it may appear only while that capability is live. */
const SWITCHED_ABILITIES: ReadonlyArray<readonly [string, RegExp]> = [
  ["buyer_checkout", /\b(?:check\s*out|checkout|pay|paying|payments?)\b/i],
  ["reorder", /\b(?:reorder\w*|(?:order|buy)\s+(?:it\s+|them\s+)?again)\b/i],
  ["seller_catalog_import", /\bimport\w*\b|\bconnect\w*\s+(?:your\s+)?(?:existing\s+)?(?:product\s+)?catalog/i],
  ["post_purchase_support", /\breschedul\w*|\bchange\s+(?:a\s+|your\s+|the\s+)?delivery\s+address|\breport\s+(?:a\s+)?delay/i],
  ["external_supply", /\boutside\s+(?:of\s+)?neo\b/i],
  ["seller_attention", /\bneeds?\s+(?:your\s+)?attention\b/i],
];
const NEGATION = /\b(?:can['’]?t|cannot|can\s+not|don['’]?t|do\s+not|won['’]?t|isn['’]?t|aren['’]?t|not|unable|unavailable)\b/i;
/**
 * True when some clause states the wording without negating it: "I can't set alerts yet" and "Payment isn't available
 * here" are not claims, but "Not only can I find products, I can also let you check out" is, because the negation sits
 * in another clause.
 */
function claims(text: string, wording: RegExp): boolean {
  return text.split(/[.!?\n,;:]|\b(?:but|however|though|although|also)\b/i).some((clause) => wording.test(clause) && !NEGATION.test(clause));
}

export function fallbackConversationalReply(input: ConversationalReplyContext): string {
  if (input.kind === "closing") {
    return /\b(?:thanks?|thank\s+(?:you|u)|thx|tnx|tanks|appreciate\w*)\b/i.test(input.body)
      ? "You’re welcome! I’m here whenever you need me."
      : "No problem. I’m here whenever you need me.";
  }
  if (!input.capabilities.length) return "I’m Neo. Tell me what you need and I’ll say plainly whether I can help with it here.";
  return [
    "I’m Neo. Here’s what I can do for you in this chat right now:",
    ...input.capabilities.map((capability) => `• ${capability.summary}`),
    "Just tell me what you need.",
  ].join("\n");
}

/** A model-written conversational reply using the same OpenAI-compatible Responses transport as the planner, with one short attempt. */
export function createOpenAiConversationalReplyWriter(config: OpenAiConversationPlannerConfig): ConversationalReplyWriter {
  const timeoutMs = Math.min(config.requestTimeoutMs ?? CONVERSATIONAL_REPLY_TIMEOUT_MS, CONVERSATIONAL_REPLY_TIMEOUT_MS);
  const { generate } = createOpenAiJsonPlannerTransport({ ...config, maximumAttempts: 1, requestTimeoutMs: timeoutMs });
  return async (input) => {
    // The transport's own timer stops at the response headers; this signal also bounds reading the body.
    const { proposedOutput } = await generate((model) => openAiConversationalReplyPayload(model, input), AbortSignal.timeout(timeoutMs));
    return String(proposedOutput.reply ?? "");
  };
}

export function openAiConversationalReplyPayload(model: string, input: ConversationalReplyContext): Record<string, unknown> {
  const instructions = input.kind === "about_neo"
    ? [
        "You are Neo, a warm, helpful assistant people in Nigeria chat with on WhatsApp.",
        "The person is asking about you: who you are, what you can do, or whether you can do something.",
        "capabilities lists everything you can do in this chat right now. It is complete, and it is the only truth about your abilities.",
        "Answer their actual question from that list alone. If they ask generally what you can do, give a one-line intro and then every capability on its own line starting with •, in plain words.",
        "If they ask about something that is not in the list, say plainly that you can't do that here yet, then mention the closest thing you can do, if any.",
        "Never claim, imply or invent any other ability, and never mention prices, numbers, dates, links, discounts, offers or guarantees.",
        "Reply in concise Nigerian English, mirroring their tone, and end by inviting them to tell you what they need. Do not use headings.",
        "Return only a JSON object with the field reply.",
      ]
    : [
        "You are Neo, a warm, helpful assistant people in Nigeria chat with on WhatsApp.",
        "The person is wrapping up for now: thanking you, saying goodbye, or saying they will come back later.",
        "Reply with one short, friendly acknowledgement in their tone that leaves the door open.",
        "Do not ask a question, do not suggest any task, product or service, and do not mention buying, selling, orders, prices, numbers, links or offers.",
        "Use at most one emoji, and only if their message feels casual.",
        "Return only a JSON object with the field reply.",
      ];
  return {
    model,
    input: [
      { role: "system", content: instructions.join(" ") },
      {
        role: "user",
        content: JSON.stringify({
          message: Array.from(input.body.trim()).slice(0, 400).join(""),
          ...(input.kind === "about_neo" ? { capabilities: input.capabilities.map((capability) => capability.summary) } : {}),
        }),
      },
    ],
    text: {
      format: {
        type: "json_schema",
        name: "neo_conversational_reply",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { reply: { type: "string" } },
          required: ["reply"],
        },
      },
    },
  };
}
