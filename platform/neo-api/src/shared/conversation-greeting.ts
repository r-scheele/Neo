import type { OpenAiConversationPlannerConfig } from "./commerce-conversation-contracts";
import { wrapUntrustedData } from "./context/untrusted-text";
import { createOpenAiJsonPlannerTransport } from "./whatsapp-provider";

export const GREETING_PROMPT_VERSION = "neo-greeting-prompt-v2" as const;

export const GREETING_REQUEST_TIMEOUT_MS = 5_000;
// Short enough that a greeting line plus a checkpoint stays well inside WhatsApp's 1024-character interactive body.
const GREETING_MAX_LENGTH = 160;

export type GreetingContext = {
  /** The customer's greeting, already confirmed to be a pure greeting. */
  body: string;
  now: string;
  firstContact: boolean;
  /** The customer has unfinished work; a separate checkpoint follows the greeting. */
  activeWorkflow: boolean;
  /** 1-based count of greetings in this conversation, used to vary fallback wording. */
  sequence: number;
};

export type GreetingWriter = (input: GreetingContext) => Promise<string>;

export type GreetingReply = {
  body: string;
  source: "model" | "fallback";
  /** Why the model reply was not used; absent when the model answered or no model is configured. */
  failure?: "provider_error" | "rejected_text";
  latencyMs?: number;
};

/** Writes a friendly reply that mirrors how the customer greeted Neo. Falls back to deterministic wording when the model is absent, slow, failing or returns unusable text. */
export async function composeGreetingReply(writer: GreetingWriter | undefined, input: GreetingContext): Promise<GreetingReply> {
  if (!writer) return { body: fallbackGreeting(input), source: "fallback" };
  const startedAt = performance.now();
  let failure: GreetingReply["failure"];
  try {
    const accepted = acceptableGreeting(await writer(input));
    if (accepted) return { body: accepted, source: "model", latencyMs: Math.round(performance.now() - startedAt) };
    failure = "rejected_text";
  } catch {
    // The greeting must never fail a turn; use the deterministic reply instead.
    failure = "provider_error";
  }
  return { body: fallbackGreeting(input), source: "fallback", failure, latencyMs: Math.round(performance.now() - startedAt) };
}

/** Rejects model output that is empty, too long, multi-paragraph, or contains links, domains, markup, numbers (prices, phone numbers, times) or offers Neo did not verify. */
export function acceptableGreeting(value: unknown): string | undefined {
  // Control and format characters (CR, NEL, zero-width, bidi overrides, line separators) are never needed in a greeting.
  if (typeof value !== "string" || /[\p{Cf}\u2028\u2029]|(?!\n)\p{Cc}/u.test(value)) return undefined;
  const text = value.replace(/[ \t]+/g, " ").trim();
  if (!text || text.length > GREETING_MAX_LENGTH) return undefined;
  if (text.split("\n").length > 2) return undefined;
  if (/https?:|www\.|\b[\w-]+\.(?:[a-z]{2,})\b|[<>`*_~[\]{}]|\p{Nd}|[₦$€£%]/iu.test(text)) return undefined;
  if (/\b(?:free|discounts?|deals?|offers?|promo(?:tion)?s?|sales?|deliver\w*|prices?|naira|cheap\w*|guarantee\w*|buy\w*|bought|sell\w*|sold|purchas\w*|shop\w*|stores?|orders?)\b/i.test(text)) return undefined;
  // Other text (a recap or checkpoint) may follow the greeting, so it must end as a sentence.
  return /[\p{L}\p{N}]$/u.test(text) ? `${text}.` : text;
}

/** Greeting gestures and faces that may trail a greeting. Any other emoji (👟, 📦) may carry a request, so it keeps the message away from the greeting path. */
const GREETING_EMOJI = new Set(Array.from("👋🙏😊🙂☺❤😁🤗😀😃😄🥰😍✌🤝💯🔥😎"));
const GREETING_EMOJI_MODIFIERS = new Set(["\uFE0F", "\u200D", ...Array.from("🏻🏼🏽🏾🏿")]);

/** Normalises how people type greetings on phones: smart apostrophes, greeting emoji anywhere and repeated spaces. Linear time. */
export function normalizeGreetingText(body: string): string {
  const kept = Array.from(body.replace(/[’‘`]/g, "'"))
    .map((character) => (GREETING_EMOJI.has(character) ? " " : GREETING_EMOJI_MODIFIERS.has(character) ? "" : character))
    .join("");
  return kept.replace(/\s+/g, " ").replace(/ ([!.?,])/g, "$1").trim();
}

type GreetingStyle = { opener: string; pidgin: boolean };

/** Mirrors the customer's own greeting: "Good evening" gets "Good evening!", "How far" gets Pidgin, "Hey" gets "Hey!". */
export function greetingStyle(body: string, now: string): GreetingStyle {
  const text = normalizeGreetingText(body).toLowerCase().replace(/[!.?,]+/g, " ").replace(/\s+/g, " ").trim();
  if (/\b(?:how\s+far|you\s+dey|how\s+body)\b/.test(text)) return { opener: "How far!", pidgin: true };
  const dayPart = /\b(?:(good)\s+)?(morning|afternoon|evening|night|day)\b/.exec(text);
  if (dayPart) {
    const part = dayPart[2]!;
    return { opener: dayPart[1] || part === "day" ? `Good ${part}!` : `${capitalise(part)}!`, pidgin: false };
  }
  if (/\b(?:how\s+are\s+(?:you|u)|how'?s\s+it\s+going)\b/.test(text)) return { opener: "I’m doing well, thanks for asking!", pidgin: false };
  if (/\b(?:what'?s\s+up|wass?up|sup)\b/.test(text)) return { opener: "Hey! All good here.", pidgin: false };
  const word = /^(hi+|hello+|helo+|hey+|yo+|greetings)\b/.exec(text)?.[1];
  if (word) {
    const base = word.startsWith("greet") ? "Hello" : capitalise(word.replace(/(.)\1{2,}$/, "$1$1$1"));
    return { opener: `${base.replace(/^Helo/, "Hello")}!`, pidgin: false };
  }
  return { opener: `${lagosSalutation(now)}!`, pidgin: false };
}

export function fallbackGreeting(input: GreetingContext): string {
  const { opener, pidgin } = greetingStyle(input.body, input.now);
  const index = (Math.max(1, Math.trunc(input.sequence)) - 1) % 3;
  if (input.activeWorkflow) {
    return `${opener} ${(pidgin
      ? ["Make we continue from where we stop.", "E good to see you again.", "We fit continue where you stop."]
      : ["We can pick up where you left off.", "Good to see you again.", "Welcome back—let’s continue where you left off."])[index]}`;
  }
  if (input.firstContact) {
    return pidgin
      ? `${opener} Na Neo be this. Wetin you need make I help you do?`
      : `${opener} I’m Neo. Tell me what you need, and I’ll help you get it done.`;
  }
  return `${opener} ${(pidgin
    ? ["Wetin I fit help you with today?", "Wetin you need make I sort for you?", "Talk am—wetin you need?"]
    : ["What can I help you with today?", "Good to hear from you. What do you need?", "Tell me what you need, and I’ll get on it."])[index]}`;
}

function lagosSalutation(now: string): string {
  const hour = Number.parseInt(new Intl.DateTimeFormat("en-NG", { hour: "2-digit", hourCycle: "h23", timeZone: "Africa/Lagos" }).format(new Date(now)), 10);
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  if (hour >= 17 && hour < 22) return "Good evening";
  return "Hi";
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** A model-written greeting using the same OpenAI-compatible Responses transport as the conversation planner, with one short attempt. */
export function createOpenAiGreetingWriter(config: OpenAiConversationPlannerConfig): GreetingWriter {
  const timeoutMs = Math.min(config.requestTimeoutMs ?? GREETING_REQUEST_TIMEOUT_MS, GREETING_REQUEST_TIMEOUT_MS);
  const { generate } = createOpenAiJsonPlannerTransport({ ...config, maximumAttempts: 1, requestTimeoutMs: timeoutMs });
  return async (input) => {
    // The transport's own timer stops at the response headers; this signal also bounds reading the body.
    const { proposedOutput } = await generate((model) => openAiGreetingPayload(model, input), AbortSignal.timeout(timeoutMs));
    return String(proposedOutput.reply ?? "");
  };
}

export function openAiGreetingPayload(model: string, input: GreetingContext): Record<string, unknown> {
  const local = new Intl.DateTimeFormat("en-NG", { weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Africa/Lagos" }).format(new Date(input.now));
  const originalGreeting = input.body.trim();
  const greeting = wrapUntrustedData("user_message", Array.from(originalGreeting).slice(0, 80).join(""));
  return {
    model,
    input: [
      {
        role: "system",
        content: [
          "You are Neo, a warm, friendly personal assistant that people in Nigeria chat with on WhatsApp.",
          "The person has just greeted you. Reply to their greeting the way a friendly person would, mirroring their language, tone and energy: answer Pidgin in Pidgin, 'good morning' with a morning greeting, 'how are you' by saying how you are, casual with casual and formal with formal.",
          input.firstContact
            ? "This is the first time they have messaged you, so briefly say you are Neo."
            : "You have chatted before, so do not introduce yourself again.",
          input.activeWorkflow
            ? "They have something unfinished; a separate message will show where they left off, so do not ask what they need."
            : "End by inviting them, in their own style, to tell you what they need.",
          "Use one or two short sentences. Do not list services or mention buying, selling, prices, numbers, times, links, offers or promises. Use at most one emoji, and only if their message feels casual.",
          "Return only a JSON object with the field reply.",
        ].join(" "),
      },
      {
        role: "user",
        content: JSON.stringify({
          greeting: { ...greeting, truncated: greeting.content.length < originalGreeting.length },
          localTimeInNigeria: local,
        }),
      },
    ],
    text: {
      format: {
        type: "json_schema",
        name: "neo_greeting_reply",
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
