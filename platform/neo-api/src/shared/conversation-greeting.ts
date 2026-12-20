import type { OpenAiConversationPlannerConfig } from "./commerce-conversation-contracts";
import { createOpenAiJsonPlannerTransport } from "./whatsapp-provider";

export const GREETING_PROMPT_VERSION = "neo-greeting-prompt-v1" as const;

const GREETING_REQUEST_TIMEOUT_MS = 5_000;
const GREETING_MAX_LENGTH = 240;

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

export type GreetingReply = { body: string; source: "model" | "fallback" };

/** Writes a friendly reply that mirrors how the customer greeted Neo. Falls back to deterministic wording when the model is absent, slow, failing or returns unusable text. */
export async function composeGreetingReply(writer: GreetingWriter | undefined, input: GreetingContext): Promise<GreetingReply> {
  if (writer) {
    try {
      const accepted = acceptableGreeting(await writer(input));
      if (accepted) return { body: accepted, source: "model" };
    } catch {
      // The greeting must never fail a turn; use the deterministic reply instead.
    }
  }
  return { body: fallbackGreeting(input), source: "fallback" };
}

/** Rejects model output that is empty, too long, multi-paragraph, or contains links, markup or numbers (prices, phone numbers, times) Neo did not verify. */
export function acceptableGreeting(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[ \t]+/g, " ").trim();
  if (!text || text.length > GREETING_MAX_LENGTH) return undefined;
  if (text.split("\n").length > 2) return undefined;
  if (/https?:|www\.|[<>`*_[\]{}]|\d/i.test(text)) return undefined;
  return text;
}

type GreetingStyle = { opener: string; pidgin: boolean };

/** Mirrors the customer's own greeting: "Good evening" gets "Good evening!", "How far" gets Pidgin, "Hey" gets "Hey!". */
export function greetingStyle(body: string, now: string): GreetingStyle {
  const text = body.trim().toLowerCase().replace(/[!.?,]+/g, " ").replace(/\s+/g, " ").trim();
  if (/\b(?:how\s+far|you\s+dey|how\s+body)\b/.test(text)) return { opener: "How far!", pidgin: true };
  const dayPart = /\b(?:(good)\s+)?(morning|afternoon|evening|day)\b/.exec(text);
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
      ? ["Make we continue from where we stop.", "Your last step still dey here.", "We fit continue where you stop."]
      : ["We can pick up where you left off.", "Good to see you again—your last step is still here.", "Welcome back—let’s continue where you left off."])[index]}`;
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
  const { generate } = createOpenAiJsonPlannerTransport({ ...config, maximumAttempts: 1, requestTimeoutMs: GREETING_REQUEST_TIMEOUT_MS });
  return async (input) => {
    const { proposedOutput } = await generate((model) => openAiGreetingPayload(model, input));
    return String(proposedOutput.reply ?? "");
  };
}

export function openAiGreetingPayload(model: string, input: GreetingContext): Record<string, unknown> {
  const local = new Intl.DateTimeFormat("en-NG", { weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Africa/Lagos" }).format(new Date(input.now));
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
          "Use one or two short sentences. Do not list services or mention buying, selling, prices, numbers, times, links or promises. Use at most one emoji, and only if their message feels casual.",
          "Return only a JSON object with the field reply.",
        ].join(" "),
      },
      {
        role: "user",
        content: JSON.stringify({ greeting: input.body.slice(0, 80), localTimeInNigeria: local }),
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
