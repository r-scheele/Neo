import { isWithheldMessage, redactSecrets, redactSecretsDeep, WITHHELD_IDENTITY_MESSAGE, WITHHELD_MESSAGE } from "./secret-redaction";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isErasedPhone } from "./domain";
import { ProviderResponseError } from "./durable-queue";
import type { RuntimeEnv } from "./env";
import { isBuyerCheckoutFlowKey } from "./whatsapp-flow-contracts";
import type { MessageType, WhatsAppProvider, WhatsAppInboundWebhookEvent, MetaWhatsAppProviderConfig, WhatsAppOutboundMessage, WhatsAppInteractiveMessage } from "./whatsapp-contracts";
import type { OpenAiConversationPlannerConfig, ConversationPlannerInput, ConversationPlan, ConversationPlanner, ConversationPlannerCapture } from "./commerce-conversation-contracts";
import { sensitiveCheckoutFields } from "./checkout-address-privacy";
import { sendOnce } from "./send-once";

export function isMetaWhatsAppNonMessageWebhook(rawBody: string): boolean {
  try {
    const payload = recordValue(JSON.parse(rawBody) as unknown);
    return stringValue(payload?.object) === "whatsapp_business_account" && !firstMetaMessage(payload);
  } catch {
    return false;
  }
}

const MOCK_WEBHOOK_SECRET = "mock-whatsapp-webhook-secret";

const DEFAULT_META_GRAPH_API_VERSION = "v25.0";

const DEFAULT_META_GRAPH_API_BASE_URL = "https://graph.facebook.com";

const DEFAULT_META_REQUEST_TIMEOUT_MS = 10_000;
/** A download may be slow, but one that only trickles must not hold the conversation for ever: 2 minutes by default. */
const MEDIA_TOTAL_LIMIT_FACTOR = 12;

export const DEFAULT_OPENAI_API_BASE_URL = "https://api.openai.com/v1";

export const DEFAULT_OPENAI_CONVERSATION_MODEL = "gpt-5.6-luna";

const DEFAULT_OPENAI_REQUEST_TIMEOUT_MS = 10_000;
/** All tries of one plan together, waits included: 25 s by default, less than the 30 s a worker may hold a message. */
const PLANNER_TOTAL_LIMIT_FACTOR = 2.5;

const MESSAGE_TYPES: MessageType[] = ["text", "image", "video", "audio", "document", "location", "interactive", "template", "flow", "order"];

export const mockWhatsAppProvider: WhatsAppProvider = {
  name: "mock",
  verifyWebhookSignature(rawBody, signature) {
    return verifyHmacSha256Signature(MOCK_WEBHOOK_SECRET, rawBody, signature);
  },
  parseInboundWebhook(rawBody) {
    return normalizeMockInboundEvent(JSON.parse(rawBody) as unknown);
  },
  parseInboundWebhookBatch(rawBody) {
    const parsed = JSON.parse(rawBody) as unknown;
    const values = Array.isArray(parsed) ? parsed : [parsed];
    const events: WhatsAppInboundWebhookEvent[] = [];
    let skipped = 0;
    for (const value of values) {
      try {
        events.push(normalizeMockInboundEvent(value));
      } catch {
        skipped += 1;
      }
    }
    if (!events.length) return [normalizeMockInboundEvent(values[0])];
    reportSkippedInboundMessages("Mock WhatsApp inbound webhook", skipped);
    return events;
  },
  sendMessage(message) {
    assertMessageType(message.messageType);
    required(message.toPhoneNumber, "Recipient phone number");
    requireMessageContent(message.body, message.mediaUrl, message.interactive, message.location);

    return {
      providerMessageId: `mock_whatsapp_${randomUUID()}`,
      rawPayload: {
        provider: "mock",
        toPhoneNumber: message.toPhoneNumber,
        messageType: message.messageType,
        body: outboundMessageBody(message),
        mediaUrl: message.mediaUrl,
        fileName: message.fileName,
        location: message.location,
        interactive: message.interactive,
      },
    };
  },
  uploadMedia(file) {
    return {
      mediaId: `mock_media_${randomUUID()}`,
      rawPayload: { provider: "mock", contentType: file.contentType, fileName: file.fileName, byteSize: file.data.byteLength },
    };
  },
};

function normalizeMockInboundEvent(value: unknown): WhatsAppInboundWebhookEvent {
  const event = value as Partial<WhatsAppInboundWebhookEvent>;

  if (!event.eventId || !event.providerMessageId || !event.fromPhoneNumber || !event.messageType) {
    throw new Error("Mock WhatsApp webhook requires eventId, providerMessageId, fromPhoneNumber, and messageType.");
  }

  assertMessageType(event.messageType);

  return {
    eventId: event.eventId,
    providerMessageId: event.providerMessageId,
    fromPhoneNumber: required(event.fromPhoneNumber, "Sender phone number"),
    messageType: event.messageType,
    body: optional(event.body),
    mediaUrl: optional(event.mediaUrl),
    forwarded: event.forwarded,
    referredProduct: event.referredProduct,
    catalogOrder: event.catalogOrder,
    flowResponse: event.flowResponse,
    location: event.location,
    media: event.media,
    identityVerificationRequestId: event.identityVerificationRequestId,
    identityVerification: event.identityVerification,
    occurredAt: event.occurredAt,
    providerSequence: event.providerSequence,
    channelAddress: whatsappChannelAddress(event.channelAddress),
    quotedMessageId: event.quotedMessageId,
    buttonText: event.buttonText,
    rawPayload: event.rawPayload ?? event,
  };
}

export function createMetaWhatsAppProviderFromEnv(env: RuntimeEnv): WhatsAppProvider {
  const phoneNumberId = required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID");
  return createMetaWhatsAppProvider({
    appSecret: required(env.META_APP_SECRET, "META_APP_SECRET"),
    accessToken: required(env.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN"),
    phoneNumberId,
    graphApiVersion: env.META_GRAPH_API_VERSION,
    beforeDispatch: stagingWhatsAppDispatchGuard(env, phoneNumberId),
  });
}

export class StagingWhatsAppDispatchError extends Error {
  constructor() {
    super("Staging WhatsApp dispatch refused by the sender or recipient policy.");
    this.name = "StagingWhatsAppDispatchError";
  }
}

export function stagingWhatsAppDispatchGuard(env: RuntimeEnv, phoneNumberId: string | undefined) {
  if (env.APP_ENV !== "staging") return undefined;
  const recipients = new Set(env.STAGING_ALLOWED_RECIPIENT_PHONES);
  const forbiddenSenders = new Set(env.PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS);
  return (message: Pick<WhatsAppOutboundMessage, "toPhoneNumber" | "channelAddress">) => {
    const value = message.toPhoneNumber.trim();
    const canonicalRecipient = `+${value.replace(/[^\d]/g, "")}`;
    const sender = message.channelAddress?.phoneNumberId ?? phoneNumberId;
    if (!sender || sender !== phoneNumberId || forbiddenSenders.has(sender)
      || !/^\+?[\d ()-]+$/.test(value) || (!env.STAGING_OPEN_ACCESS_ENABLED && !recipients.has(canonicalRecipient))) {
      throw new StagingWhatsAppDispatchError();
    }
  };
}

export function createMetaWhatsAppProvider(config: MetaWhatsAppProviderConfig): WhatsAppProvider {
  const appSecret = required(config.appSecret, "Meta app secret");
  const accessToken = required(config.accessToken, "Meta WhatsApp access token");
  const phoneNumberId = required(config.phoneNumberId, "Meta WhatsApp phone number ID");
  const graphApiVersion = optional(config.graphApiVersion) ?? DEFAULT_META_GRAPH_API_VERSION;
  const graphApiBaseUrl = (optional(config.graphApiBaseUrl) ?? DEFAULT_META_GRAPH_API_BASE_URL).replace(/\/$/, "");
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_META_REQUEST_TIMEOUT_MS;

  async function prepareMessageSend(message: WhatsAppOutboundMessage) {
    config.beforeDispatch?.(message);
    const outboundPhoneNumberId = message.channelAddress?.phoneNumberId ?? phoneNumberId;
    const body = JSON.stringify(metaOutboundPayload(message));
    return async () => {
      const { response, payload } = await fetchWithTimeout(
        `${graphApiBaseUrl}/${graphApiVersion}/${encodeURIComponent(outboundPhoneNumberId)}/messages`,
        {
          method: "POST",
          ...(config.beforeDispatch && { redirect: "error" as const }),
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body,
        },
        message.commandContext?.timeoutMs ?? requestTimeoutMs,
        // WhatsApp already answered, so it may have the message. The queue retries a timeout, and a retry
        // could deliver the message twice; this error is final.
        (response) => readPayload(response).catch((cause) => {
          throw new Error("WhatsApp answered the send but did not finish its answer.", { cause });
        }),
        sendOnce,
      );
      if (!response.ok) {
        throw new ProviderResponseError(
          `Meta WhatsApp send failed with HTTP ${response.status}: ${metaErrorMessage(payload)}`,
          payload,
          response.status,
        );
      }
      return {
        providerMessageId: required(metaMessageId(payload), "Meta WhatsApp message id"),
        rawPayload: payload,
      };
    };
  }

  return {
    name: "meta",
    verifyWebhookSignature(rawBody, signature) {
      return verifyHmacSha256Signature(appSecret, rawBody, signature);
    },
    parseInboundWebhook(rawBody) {
      return parseMetaInboundWebhook(rawBody);
    },
    parseInboundWebhookBatch(rawBody) {
      return parseMetaInboundWebhookBatch(rawBody);
    },
    prepareMessageSend,
    async sendMessage(message) {
      return await (await prepareMessageSend(message))();
    },
    async downloadMedia(media, options) {
      const maximumBytes = options?.maxBytes ?? 5_000_000;
      if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) throw new Error("WhatsApp media download limit must be a positive integer.");
      const { response: metadataResponse, payload: metadata } = await fetchWithTimeout(
        `${graphApiBaseUrl}/${graphApiVersion}/${encodeURIComponent(media.id)}`,
        { headers: { authorization: `Bearer ${accessToken}` } },
        requestTimeoutMs,
        readPayload,
      );
      if (!metadataResponse.ok) throw new Error(`Meta media metadata failed with HTTP ${metadataResponse.status}: ${metaErrorMessage(metadata)}`);
      const record = recordValue(metadata);
      const mediaUrl = assertMetaMediaUrl(required(stringValue(record?.url), "Meta media download URL"));
      const contentType = required(stringValue(record?.mime_type) ?? media.mimeType, "Meta media content type");
      const declaredSize = numberValue(record?.file_size);
      if (declaredSize !== undefined && declaredSize > maximumBytes) throw new Error("WhatsApp media exceeds its private-upload limit.");
      const data = await fetchWithTimeout(
        mediaUrl,
        { headers: { authorization: `Bearer ${accessToken}` }, redirect: "error", signal: AbortSignal.timeout(requestTimeoutMs * MEDIA_TOTAL_LIMIT_FACTOR) },
        requestTimeoutMs,
        async (mediaResponse, restartTimeout) => {
          if (!mediaResponse.ok) throw new Error(`Meta media download failed with HTTP ${mediaResponse.status}.`);
          return await readBoundedResponseBody(mediaResponse, maximumBytes, restartTimeout);
        },
      );
      const expectedHash = stringValue(record?.sha256) ?? media.sha256;
      if (expectedHash && !matchesSha256Digest(data, expectedHash)) throw new Error("WhatsApp media hash did not match Meta metadata.");
      return { data, contentType, fileName: media.fileName ?? `whatsapp-${media.id}${extensionForMediaType(contentType)}`, ...(expectedHash ? { sha256: expectedHash } : {}) };
    },
    async uploadMedia(file) {
      config.beforeDispatch?.({ toPhoneNumber: file.toPhoneNumber ?? "" });
      const form = new FormData();
      form.set("messaging_product", "whatsapp");
      form.set("type", required(file.contentType, "WhatsApp media content type"));
      const data = new Uint8Array(file.data.byteLength);
      data.set(file.data);
      form.set("file", new Blob([data], { type: file.contentType }), required(file.fileName, "WhatsApp media file name"));
      const { response, payload } = await fetchWithTimeout(
        `${graphApiBaseUrl}/${graphApiVersion}/${encodeURIComponent(phoneNumberId)}/media`,
        { method: "POST", headers: { authorization: `Bearer ${accessToken}` }, body: form },
        requestTimeoutMs,
        readPayload,
      );
      if (!response.ok) throw new ProviderResponseError(`Meta WhatsApp media upload failed with HTTP ${response.status}: ${metaErrorMessage(payload)}`, payload, response.status);
      return { mediaId: required(stringValue(recordValue(payload)?.id), "Meta WhatsApp media id"), rawPayload: payload };
    },
  };
}

export class OpenAiJsonPlannerError extends Error {
  constructor(readonly reason: "http_error" | "invalid_output", message: string) {
    super(message);
  }
}

export function createNeoJsonPlannerTransportFromEnv(env: RuntimeEnv, requestTimeoutMs?: number) {
  const apiKey = env.OPENAI_API_KEY ?? env.AI_DRAFT_API_KEY ?? env.DEEPSEEK_API_KEY;
  if (!apiKey) return undefined;
  return createOpenAiJsonPlannerTransport({
    apiKey, model: env.AI_DRAFT_MODEL, baseUrl: env.AI_DRAFT_BASE_URL, maximumAttempts: 1, requestTimeoutMs,
  });
}

// Every hosted planner, reply and check request passes here. Only what came from people is rewritten, not Neo's prompts.
function redactUserInput(payload: unknown): unknown {
  const root = recordValue(payload);
  if (!root || !Array.isArray(root.input)) return payload;
  return { ...root, input: root.input.map((entry) => {
    const item = recordValue(entry);
    if (item?.role !== "user") return entry;
    if (typeof item.content !== "string") return { ...item, content: redactSecretsDeep(item.content) };
    try {
      return { ...item, content: JSON.stringify(redactSecretsDeep(JSON.parse(item.content))) };
    } catch {
      return { ...item, content: redactSecrets(item.content) };
    }
  }) };
}

export function createOpenAiJsonPlannerTransport(config: OpenAiConversationPlannerConfig) {
  const apiKey = required(config.apiKey, "OpenAI API key");
  const model = optional(config.model) ?? DEFAULT_OPENAI_CONVERSATION_MODEL;
  const baseUrl = (optional(config.baseUrl) ?? DEFAULT_OPENAI_API_BASE_URL).replace(/\/$/, "");
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_OPENAI_REQUEST_TIMEOUT_MS;
  const maximumAttempts = config.maximumAttempts ?? 3;
  if (!Number.isSafeInteger(maximumAttempts) || maximumAttempts < 1 || maximumAttempts > 3) {
    throw new Error("OpenAI conversation planner maximum attempts must be an integer from 1 to 3.");
  }

  const generate = async (buildPayload: (model: string) => unknown, signal?: AbortSignal) => {
    const endsBy = performance.now() + requestTimeoutMs * PLANNER_TOTAL_LIMIT_FACTOR;
    let attemptLimitMs = requestTimeoutMs;
    for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
      const { response, payload } = await fetchWithTimeout(
        `${baseUrl}/responses`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(redactUserInput(buildPayload(model))),
          signal,
        },
        attemptLimitMs,
        readPayload,
      );

      if (response.ok) {
        let proposedOutput: Record<string, unknown>;
        try {
          const call = openAiToolCall(payload);
          proposedOutput = call ? { ...parseJsonObject(call.arguments, "OpenAI conversation planner tool call"), tool: call.name }
            : parseJsonObject(openAiOutputText(payload), "OpenAI conversation planner output");
        } catch (error) {
          throw new OpenAiJsonPlannerError("invalid_output", (error as Error).message);
        }
        const providerResponseId = stringValue(recordValue(payload)?.id);
        const providerUsage = openAiPlannerUsage(payload);
        return { proposedOutput, providerResponseId, providerUsage };
      }

      if (attempt < maximumAttempts - 1 && isRetryableOpenAiResponse(response.status, payload)) {
        const delay = openAiRetryDelayMs(response, payload, attempt);
        if (performance.now() + delay < endsBy) {
          await waitFor(delay, signal);
          attemptLimitMs = Math.min(requestTimeoutMs, endsBy - performance.now()); // The wait can end late.
          if (attemptLimitMs > 0) continue;
        }
      }
      throw new OpenAiJsonPlannerError("http_error", `OpenAI conversation planner failed with HTTP ${response.status}: ${openAiErrorMessage(payload)}`);
    }

    throw new Error("OpenAI conversation planner exhausted its retry policy.");
  };

  return { model, maximumAttempts, generate, limitMs: requestTimeoutMs * PLANNER_TOTAL_LIMIT_FACTOR };
}

/** A small first request that either settles the plan or narrows what the second one is asked for. */
export type PlannerFirstStep = {
  /** Undefined when this turn goes straight to the full request. */
  payload: (model: string, input: ConversationPlannerInput) => unknown | undefined;
  next: (output: Record<string, unknown>, input: ConversationPlannerInput) =>
    { plan: ConversationPlan } | { input: ConversationPlannerInput };
  /** The plan that stands when the second request fails. */
  fallback?: (input: ConversationPlannerInput) => ConversationPlan | undefined;
};

export function createOpenAiConversationPlannerProvider(config: OpenAiConversationPlannerConfig, bindings: { first?: PlannerFirstStep; payload: (model: string, input: ConversationPlannerInput) => unknown; interpret: (output: Record<string, unknown>, input: ConversationPlannerInput) => ConversationPlan; promptVersion: string; schemaVersion: string }): ConversationPlanner {
  const { model, maximumAttempts, generate, limitMs } = createOpenAiJsonPlannerTransport(config);
  const capturePlan = async (input: ConversationPlannerInput): Promise<ConversationPlannerCapture> => {
    // Replay capture comes straight here with the stored body, so the webhook's own guard does not cover it.
    if (isWithheldMessage(input.body)) {
      const proposedOutput = { intent: "unknown", roleContext: "unknown", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0,
        needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "The message was withheld before planning" };
      return { proposedOutput, effectiveOutput: bindings.interpret(proposedOutput, input) };
    }
    const first = bindings.first;
    const skips = !first || first.payload(model, input) === undefined;
    const startedAt = performance.now();
    const opening = skips ? undefined : await generate((model) => first.payload(model, input));
    const step = opening && first!.next(opening.proposedOutput, input);
    if (step && "plan" in step) {
      return { proposedOutput: opening.proposedOutput, providerResponseId: opening.providerResponseId, providerUsage: opening.providerUsage,
        effectiveOutput: { ...step.plan, providerResponseId: opening.providerResponseId, providerUsage: opening.providerUsage } };
    }
    const asked = step ? step.input : input;
    try {
      // Both requests share one request's time limit, so a turn cannot outlast the claim on its message.
      const signal = opening && AbortSignal.timeout(Math.max(1, Math.round(limitMs - (performance.now() - startedAt))));
      const { proposedOutput, providerResponseId, providerUsage: answered } = await generate((model) => bindings.payload(model, asked), signal);
      const providerUsage = opening ? addedUsage(opening.providerUsage, answered) : answered;
      return {
        proposedOutput,
        effectiveOutput: { ...bindings.interpret(proposedOutput, asked), providerResponseId, providerUsage },
        providerResponseId,
        providerUsage,
      };
    } catch (error) {
      const kept = opening && first!.fallback?.(asked);
      if (!kept) throw error;
      return { proposedOutput: opening.proposedOutput, providerResponseId: opening.providerResponseId, providerUsage: opening.providerUsage,
        effectiveOutput: { ...kept, providerResponseId: opening.providerResponseId, providerUsage: opening.providerUsage } };
    }
  };
  return {
    name: "openai",
    model,
    promptVersion: bindings.promptVersion,
    schemaVersion: bindings.schemaVersion,
    providerRequestsPerPlan: maximumAttempts * (bindings.first ? 2 : 1),
    capturePlan,
    async plan(input) {
      return (await capturePlan(input)).effectiveOutput;
    },
  };
}

export function createMockWhatsAppSignature(rawBody: string): string {
  return createHmacSignature(MOCK_WEBHOOK_SECRET, rawBody);
}

export function verifyAndParseWhatsAppWebhook(provider: WhatsAppProvider, rawBody: string, signature: string | undefined): WhatsAppInboundWebhookEvent {
  if (!provider.verifyWebhookSignature(rawBody, signature)) throw new Error("Invalid WhatsApp webhook signature.");
  return redactSensitiveIdentityEvent(provider.parseInboundWebhook(rawBody));
}

export function isSensitiveIdentityMessage(body: string | undefined): boolean {
  return /\b(?:nin|bvn|account\s*(?:number|no\.?|#)|otp|one[- ]time\s+(?:password|code)|provider\s+token|verification\s+token)\b/i.test(body ?? "")
    || carriesIdentityNumber(body ?? "");
}

// A national ID or passport number, in the message beside the words that name it. Dates and order numbers are not one.
const NOT_A_DATE = "(?!(?:19|20)\\d\\d-\\d\\d-\\d\\d|\\d\\d-\\d\\d-(?:19|20)\\d\\d)";
const ID_NAME = "(?<!(?:order|tracking|item) )\\b(?:national\\s+id(?:entity|entification)?|identity\\s+(?:number|card)|id\\s+card|my\\s+id|id\\s+(?:number|no\\.?)|passport\\s+(?:number|no\\.?))\\b(?:\\s+(?:card|number|no\\.?))*";
const IDENTITY_NUMBERS = [
  new RegExp(ID_NAME + "[^\\d\\n]{0,25}?\\b" + NOT_A_DATE + "[a-z]?\\d(?:[ -]?\\d){7,}", "i"),
  new RegExp("\\b[a-z]?\\d{8,}\\b[^\\d\\n]{0,25}?" + ID_NAME, "i"),
  /(?<!(?:order|tracking|item) )\bid(?:\s+is)?[\s:#-]*\d{9,}/i,
  /\b(?:driver[’']?s?\s+licen[cs]e|voter[’']?s?\s+card)\b[^\n]{0,30}?\b[a-z]{0,3}\d{5,}[a-z0-9]*/i,
  /\bpassport\b[^\n]{0,30}?\b[a-z]\d{7,9}\b|\b[a-z]\d{7,9}\b[^\n]{0,30}?\bpassport\b/i,
];
function carriesIdentityNumber(body: string): boolean {
  return IDENTITY_NUMBERS.some((pattern) => pattern.test(body));
}

// Neo's own button ids. “pw:” would otherwise read as “password”, and a generated UUID can hold four groups of
// digits that look like a card number. Only an id the current reply really carries is kept.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const DIGEST = "[0-9a-f]{64}";
const CONSENT_ID = `confirm_order:${UUID}:${DIGEST}|(?:dismiss_checkout|(?:confirm|cancel)_(?:acceptance|dispatch)):${UUID}`;
// Every shape Neo emits as a button or list id. Add a new one here; a UUID alone earns no exemption.
const ACTION_ID = new RegExp(`^(?:${[
  CONSENT_ID,
  "pw:(?:(?:rent|edit|replace|activity|allow|which|stop):)?[0-9a-f]{32}",
  `rt:(?:due:(?:done|snooze|reschedule):)?${UUID}:\\d+`,
  `neo-notification:${UUID}:\\d`,
  `confirm_(?:cancel_order|refund_request|group_deal|privacy_request):${UUID}:${DIGEST}`,
  `(?:cancel_privacy_request|edit_checkout|confirm_shop_name|continue_shop|listing):${UUID}`,
  `listing:(?:confirm|keep):${UUID}`,
  `(?:confirm|cancel)_publish:${UUID}`,
  `(?:confirm|edit|cancel)_follow_up:${UUID}`,
  `sale:(?:save|review|photo|discard|keep|cancel):(?:\\d+:)?${UUID}`,
  `delivery:(?:status|cancel):${UUID}`,
  `price-watch:(?:start|stop):${UUID}`,
  `saved-request:(?:offer|confirm|discard|allow):${UUID}`,
  `saved-request:(?:show|edit|pause|resume|fulfil|silence|cancel|each|daily|budget:\\d+):${UUID}:\\d+`,
  `homes:(?:interest|decline|withdraw-interest|lister-decline|connection:not-now|lister-consent(?::${UUID})?):${UUID}`,
  `homes:(?:actions|costs|detail|details|note|note:menu|note:view|save|remove|visit|question|support|visitstatus):${UUID}`,
  `homes:visit:(?:cancel|reschedule|outcome):${UUID}:\\d+`,
  `homes:outcome:${UUID}:\\d+:(?:interested|rejected|needs_answers|unavailable|found_home|no_show)`,
  `homes:media:(?:(?:photos|resend):${UUID}:[a-z0-9_-]+|tour:${UUID}|replay:${UUID}:${UUID}:\\d+)`,
  `homes:listing-relationship:${UUID}:[a-z_]+(?::confirmed)?`,
  `homes:search:(?:confirm|keep):${UUID}(?::${DIGEST})?`,
  `confirm:homes:(?:publish_listing|permit_matched_media|permit_matched_videos|accept_self_visit):${UUID}:${DIGEST}`,
  `cancel:confirm:homes:publish_listing:${UUID}:${DIGEST}`,
].join("|")})$`);
// Handlers read some ids in any letter case, so anything being refused is matched that way too.
const ANY_CASE_ACTION_ID = new RegExp(ACTION_ID.source, "i");
// These act on their text alone. Reminder, property-watch and notification ids already need a tap.
const TYPED_CONSENT_ID = new RegExp(`^(?:${CONSENT_ID})$`, "i");
const REMOVED_BUTTON_CODE = "[BUTTON CODE REMOVED]";

export function redactSensitiveIdentityEvent(event: WhatsAppInboundWebhookEvent): WhatsAppInboundWebhookEvent {
  const isTap = event.messageType === "interactive" || event.messageType === "template";
  const tappedField = isTap && event.body && ACTION_ID.test(event.body) ? currentReplyField(event.rawPayload, event.body) : undefined;
  const tappedId = tappedField && event.body;
  // A button id that was typed, or arrived without being the reply's own id, must not act.
  const unboundId = !tappedId && event.body && (isTap ? ANY_CASE_ACTION_ID : TYPED_CONSENT_ID).test(event.body.trim()) ? event.body.trim() : undefined;
  const dropUnbound = (value: string) => unboundId && value.trim() === unboundId ? REMOVED_BUTTON_CODE : value;
  // Outside the reply's own id field, a string that is only a button id is removed from the stored payload.
  const dropButtonId = (value: string) => ANY_CASE_ACTION_ID.test(value.trim()) ? REMOVED_BUTTON_CODE : value;
  // A passport's leading letter and the spaces inside a long number belong to it, in a message that names one.
  const wholeNumbers = (value: string) => carriesIdentityNumber(value)
    ? value.replace(/\b[a-z]{1,3}\d{5,}[a-z0-9]*\b/gi, "[REDACTED SECRET]").replace(/\b\d{3,6}(?:[ -]\d{3,6}){1,3}\b/g, "[REDACTED SECRET]") : value;
  const redact = (value: string) => dropUnbound(wholeNumbers(redactSecrets(value))
    .replace(/(\b(?:provider\s+|verification\s+)?token\s*(?:(?:is|:|=)\s*)?)[A-Za-z0-9._-]{4,}/gi, "$1[REDACTED SECRET]")
    .replace(/\b(?:Bearer\s+)?(?:tok|sk|pk|access|refresh|provider|verification)[_-](?:live|test)?[_-]?[A-Za-z0-9._-]{4,}\b/gi, "[REDACTED SECRET]")
    .replace(/\b\d{4,12}\b/g, "[REDACTED SECRET]"));

  const clean = (text: string | undefined) => text && (isSensitiveIdentityMessage(text)
    ? redactSecrets(text) === WITHHELD_MESSAGE ? WITHHELD_IDENTITY_MESSAGE : redact(text)
    : dropUnbound(redactSecrets(text)));
  // A display label is never a choice, so one that is only a button id is removed like the raw copy of it.
  const label = (text: string) => clean(dropButtonId(text));

  const buyerCheckoutFlowResponse = isBuyerCheckoutFlowKey(event.flowResponse?.flow_type)
    || isBuyerCheckoutFlowKey(event.flowResponse?.flow_key);
  const blocked = buyerCheckoutFlowResponse && event.flowResponse ? sensitiveCheckoutFields(event.flowResponse) : [];
  const redactedFlowResponse = event.flowResponse
    ? buyerCheckoutFlowResponse
      ? Object.fromEntries(Object.entries(event.flowResponse).map(([key, value]) => [
        key,
        isSensitiveStructuredKey(key) || blocked.includes(key) ? "[REDACTED SECRET]" : value,
      ])) as Record<string, string>
      : redactSensitivePayload(event.flowResponse, redact) as Record<string, string>
    : undefined;
  if (redactedFlowResponse && event.flowResponse?.flow_token) {
    redactedFlowResponse.flow_token = event.flowResponse.flow_token;
  }

  return {
    ...event,
    body: event.body && (tappedId ?? clean(event.body)),
    // The body can be a copy of any of these, and the whole event is stored.
    ...(event.buttonText ? { buttonText: label(event.buttonText) } : {}),
    ...(event.media?.fileName ? { media: { ...event.media, fileName: label(event.media.fileName) } } : {}),
    ...(event.location ? { location: { ...event.location,
      ...(event.location.name ? { name: label(event.location.name) } : {}),
      ...(event.location.address ? { address: label(event.location.address) } : {}) } } : {}),
    flowResponse: redactedFlowResponse,
    // The original nfm_reply also carries an encoded copy of the address.
    rawPayload: blocked.length ? {} : keepTappedId(event.rawPayload,
      redactSensitivePayload(event.rawPayload, (value) => dropButtonId(redact(value))), tappedField),
  };
}

// The one reply the message declares. Two replies, or a kind that disagrees with its type, is neither.
function interactiveReply(interactive: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const button = recordValue(interactive?.button_reply), list = recordValue(interactive?.list_reply);
  const type = stringValue(interactive?.type);
  if ((button && list) || (type && type !== (button ? "button_reply" : "list_reply"))) return undefined;
  return button ?? list;
}

type ReplyField = { holder: Record<string, unknown> | undefined; key: string; id: string };

// The field that carries the current message's own id. Normalized events have no provider reply to compare with.
function currentReplyField(raw: unknown, id: string): ReplyField | undefined {
  const root = recordValue(raw);
  const message = firstMetaMessage(raw) ?? root;
  // A mock event is its own raw payload, so its tapped id sits in the top-level body.
  if (!message?.interactive && !message?.button && !root?.entry) return { holder: root, key: "body", id };
  const isTemplate = message?.type === "button" || !message?.interactive;
  const holder = isTemplate ? recordValue(message?.button) : interactiveReply(recordValue(message?.interactive));
  const key = isTemplate ? "payload" : "id";
  return holder?.[key] === id ? { holder, key, id } : undefined;
}

// Puts the tapped id back in the one field that carried it.
function keepTappedId(original: unknown, redacted: unknown, field: ReplyField | undefined): unknown {
  if (!field) return redacted;
  if (Array.isArray(original) && Array.isArray(redacted)) return original.map((item, index) => keepTappedId(item, redacted[index], field));
  const from = recordValue(original), to = recordValue(redacted);
  if (!from || !to) return redacted;
  return Object.fromEntries(Object.entries(to).map(([key, item]) =>
    [key, from === field.holder && key === field.key && from[key] === field.id ? from[key] : keepTappedId(from[key], item, field)]));
}

function redactSensitivePayload(value: unknown, redact: (value: string) => string, key?: string): unknown {
  if (isSensitiveStructuredKey(key)) return "[REDACTED SECRET]";
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactSensitivePayload(item, redact, key));
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(Object.entries(value).map(([childKey, item]) => [childKey, redactSensitivePayload(item, redact, childKey)]));
}

export function isSensitiveStructuredKey(key: string | undefined): boolean {
  const normalized = (key ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return /^(?:nin|bvn|accountnumber|accountno|otp|onetimepassword|onetimecode|flowtoken|providertoken|verificationtoken|accesstoken|refreshtoken|authorization|secret|secretkey|pin|cardpin|password|passcode|cvv|cvc|securitycode)$/.test(normalized);
}

function openAiOutputText(payload: unknown): string {
  const root = recordValue(payload);
  const outputText = stringValue(root?.output_text);

  if (outputText) {
    return outputText;
  }

  for (const output of arrayValue(root?.output)) {
    const outputRecord = recordValue(output);

    for (const content of arrayValue(outputRecord?.content)) {
      const contentRecord = recordValue(content);
      const text = stringValue(contentRecord?.text);

      if (text) {
        return text;
      }
    }
  }

  throw new Error("OpenAI conversation planner response did not include output text.");
}

function addedUsage(first: ConversationPlan["providerUsage"], second: ConversationPlan["providerUsage"]): ConversationPlan["providerUsage"] {
  if (!first || !second) return second ?? first;
  const add = (a?: number, b?: number) => a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  return { inputTokens: add(first.inputTokens, second.inputTokens), cachedInputTokens: add(first.cachedInputTokens, second.cachedInputTokens),
    outputTokens: add(first.outputTokens, second.outputTokens), totalTokens: add(first.totalTokens, second.totalTokens) };
}

function openAiToolCall(payload: unknown): { name: string; arguments: string } | undefined {
  const output = recordValue(payload)?.output;
  for (const item of Array.isArray(output) ? output : []) {
    const call = recordValue(item);
    if (call?.type === "function_call" && typeof call.name === "string" && typeof call.arguments === "string") {
      return { name: call.name, arguments: call.arguments };
    }
  }
}

function openAiPlannerUsage(payload: unknown): ConversationPlan["providerUsage"] {
  const usage = recordValue(recordValue(payload)?.usage);
  if (!usage) return undefined;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = count(usage.input_tokens);
  const cachedInputTokens = count(recordValue(usage.input_tokens_details)?.cached_tokens);
  const outputTokens = count(usage.output_tokens);
  const totalTokens = count(usage.total_tokens);
  if (inputTokens === undefined && cachedInputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined;
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens };
}

function openAiErrorMessage(payload: unknown): string {
  const error = recordValue(recordValue(payload)?.error);
  return stringValue(error?.message) ?? (typeof payload === "string" ? payload : JSON.stringify(payload)).slice(0, 500);
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  const parsed = JSON.parse(text) as unknown;
  const record = recordValue(parsed);

  if (!record) {
    throw new Error(`${label} must be a JSON object.`);
  }

  return record;
}

function parseMetaInboundWebhook(rawBody: string): WhatsAppInboundWebhookEvent {
  const payload = JSON.parse(rawBody) as unknown;
  const context = firstMetaMessageContext(payload);

  if (!context) {
    throw new Error("Meta WhatsApp webhook does not contain a message event.");
  }

  return normalizeMetaMessageContext(context);
}

type MetaMessageContext = {
  message: Record<string, unknown>;
  channelAddress: WhatsAppInboundWebhookEvent["channelAddress"];
  rawPayload: unknown;
};

/** Template quick replies arrive as a top-level "button"; normalise them to "interactive". */
function normalizeInboundMessageType(type: string): MessageType {
  return type === "button" ? "interactive" : type as MessageType;
}

function normalizeMetaMessageContext(context: MetaMessageContext): WhatsAppInboundWebhookEvent {
  const message = context.message;
  const messageType = normalizeInboundMessageType(stringValue(message.type) ?? "text");
  assertMessageType(messageType);

  const providerMessageId = required(stringValue(message.id), "Meta WhatsApp message id");

  return {
    eventId: providerMessageId,
    providerMessageId,
    fromPhoneNumber: metaInboundPhoneNumber(required(stringValue(message.from), "Meta WhatsApp sender phone number")),
    messageType,
    body: optional(metaMessageBody(message)),
    mediaUrl: optional(metaMediaReference(message, messageType)),
    forwarded: metaForwarded(message),
    referredProduct: metaReferredProduct(message),
    catalogOrder: metaCatalogOrder(message),
    flowResponse: metaFlowResponse(message),
    location: metaLocation(message),
    media: metaInboundMedia(message, messageType),
    rawPayload: context.rawPayload,
    occurredAt: metaOccurredAt(message),
    providerSequence: stringValue(message.timestamp),
    channelAddress: context.channelAddress,
    quotedMessageId: optional(stringValue(recordValue(message.context)?.id)),
    buttonText: optional(metaButtonText(message)),
  };
}

function parseMetaInboundWebhookBatch(rawBody: string): WhatsAppInboundWebhookEvent[] {
  const payload = JSON.parse(rawBody) as unknown;
  const events: WhatsAppInboundWebhookEvent[] = [];
  let skipped = 0;
  const contexts = [...metaMessageContexts(payload)];
  // A payload carrying no message at all is malformed, exactly as the single parser treats it.
  if (!contexts.length) return [parseMetaInboundWebhook(rawBody)];
  for (const context of contexts) {
    try {
      events.push(normalizeMetaMessageContext(context));
    } catch {
      skipped += 1;
    }
  }
  reportSkippedInboundMessages("WhatsApp inbound webhook", skipped);
  return events;
}

function reportSkippedInboundMessages(label: string, skipped: number): void {
  if (skipped === 0) return;
  // Report only the count: never log message content, phone numbers, ids, or any private payload.
  console.warn(`${label} skipped ${skipped} unsupported or malformed message(s).`);
}

export function metaWhatsAppChannelAddress(rawBody: string): WhatsAppInboundWebhookEvent["channelAddress"] {
  const payload = JSON.parse(rawBody) as unknown;
  return firstMetaChannelAddress(payload);
}

export function metaWhatsAppEnvelopeAddresses(rawBody: string) {
  const payload = recordValue(JSON.parse(rawBody) as unknown);
  if (payload?.object !== "whatsapp_business_account") return [];
  return arrayValue(payload.entry).flatMap((entry) => {
    const account = recordValue(entry);
    const changes = arrayValue(account?.changes);
    return changes.length ? changes.map((change) => metaChannelAddress(account, recordValue(recordValue(change)?.value))) : [undefined];
  });
}

export type MetaWhatsAppStatusReceipt = {
  address: NonNullable<WhatsAppInboundWebhookEvent["channelAddress"]>;
  providerReference: string;
  recipient: string;
  callbackData: string;
  status: "sent" | "delivered" | "read" | "failed";
};

export function metaWhatsAppStatusReceipts(rawBody: string) {
  const receipts: MetaWhatsAppStatusReceipt[] = [];
  let payload: Record<string, unknown> | undefined;
  try {
    payload = recordValue(JSON.parse(rawBody) as unknown);
  } catch {
    return receipts;
  }
  if (payload?.object !== "whatsapp_business_account") return receipts;
  for (const entry of arrayValue(payload?.entry)) {
    const account = recordValue(entry);
    for (const change of arrayValue(account?.changes)) {
      const value = recordValue(recordValue(change)?.value);
      const address = metaChannelAddress(account, value);
      if (!address) continue;
      for (const item of arrayValue(value?.statuses)) {
        const status = recordValue(item);
        const providerReference = stringValue(status?.id);
        const recipient = stringValue(status?.recipient_id);
        const callbackData = stringValue(status?.biz_opaque_callback_data);
        if (providerReference && /^[A-Za-z0-9._:=+-]{1,512}$/.test(providerReference)
          && recipient && /^[1-9]\d{7,14}$/.test(recipient) && callbackData
          && (status?.status === "sent" || status?.status === "delivered" || status?.status === "read" || status?.status === "failed")) {
          receipts.push({ address, providerReference, recipient, callbackData, status: status.status });
        }
      }
    }
  }
  return receipts;
}

// Short words only: no digits, so a number or reference can never pass as a pricing value.
const pricingWord = (value: unknown) => {
  const word = stringValue(value);
  return word && /^[A-Za-z_-]{1,40}$/.test(word) ? word : undefined;
};

/**
 * What a status receipt says about pricing, limited to known fields. Covers receipts with or without callback
 * data. `providerReference` is for matching in memory only: it can encode the recipient's number, so store the
 * hash in `pricing`. Evidence only: it states no amount, cost or permission to send.
 * Call only on a signature-verified body.
 */
export function metaWhatsAppPricingEvidence(rawBody: string) {
  const evidence: Array<{
    address: NonNullable<ReturnType<typeof metaChannelAddress>>;
    providerReference: string;
    pricing: {
      providerReferenceSha256: string; status: string; occurredAt?: string;
      billable?: boolean; pricingModel?: string; category: string; type?: string; subtype?: string;
    };
  }> = [];
  let payload: Record<string, unknown> | undefined;
  try {
    payload = recordValue(JSON.parse(rawBody) as unknown);
  } catch {
    return evidence;
  }
  if (payload?.object !== "whatsapp_business_account") return evidence;
  for (const entry of arrayValue(payload.entry)) {
    const account = recordValue(entry);
    for (const change of arrayValue(account?.changes)) {
      const value = recordValue(recordValue(change)?.value);
      const address = metaChannelAddress(account, value);
      if (!address) continue;
      for (const item of arrayValue(value?.statuses)) {
        const status = recordValue(item);
        const pricing = recordValue(status?.pricing);
        const category = pricingWord(pricing?.category);
        const reference = stringValue(status?.id);
        const state = status?.status;
        if (!category || !reference || !/^[A-Za-z0-9._:=+-]{1,512}$/.test(reference)
          || (state !== "sent" && state !== "delivered" && state !== "read" && state !== "failed")) continue;
        const seconds = stringValue(status?.timestamp);
        const billable = pricing?.billable;
        const pricingModel = pricingWord(pricing?.pricing_model);
        const type = pricingWord(pricing?.type);
        const subtype = pricingWord(pricing?.subtype);
        evidence.push({ address, providerReference: reference, pricing: {
          providerReferenceSha256: createHash("sha256").update(reference).digest("hex"), status: state,
          ...(seconds && /^\d{1,11}$/.test(seconds) && { occurredAt: new Date(Number(seconds) * 1000).toISOString() }),
          ...(typeof billable === "boolean" && { billable }),
          ...(pricingModel && { pricingModel }), category, ...(type && { type }), ...(subtype && { subtype }),
        } });
      }
    }
  }
  return evidence;
}

function metaOccurredAt(message: Record<string, unknown>): string | undefined {
  const timestamp = stringValue(message.timestamp);
  if (!timestamp || !/^\d+$/.test(timestamp)) return undefined;
  return new Date(Number(timestamp) * 1000).toISOString();
}

function metaForwarded(message: Record<string, unknown>): boolean {
  const context = recordValue(message.context);
  return context?.forwarded === true || context?.frequently_forwarded === true;
}

// Ordinary chat normalizes punctuation away. A sign-in must come from the exact signed sender.
export function isDirectMetaText(event: WhatsAppInboundWebhookEvent): boolean {
  const message = firstMetaMessage(event.rawPayload);
  const from = stringValue(message?.from);
  return message?.type === "text" && !!from && /^\+?[1-9]\d{6,14}$/.test(from)
    && (from.startsWith("+") ? from : "+" + from) === event.fromPhoneNumber
    && !event.forwarded && event.messageType === "text";
}

function firstMetaMessage(payload: unknown): Record<string, unknown> | undefined {
  return firstMetaMessageContext(payload)?.message;
}

function firstMetaMessageContext(payload: unknown): {
  message: Record<string, unknown>;
  channelAddress: WhatsAppInboundWebhookEvent["channelAddress"];
  rawPayload: unknown;
} | undefined {
  const root = recordValue(payload);

  for (const entry of arrayValue(root?.entry)) {
    const entryRecord = recordValue(entry);

    for (const change of arrayValue(entryRecord?.changes)) {
      const changeRecord = recordValue(change);
      const valueRecord = recordValue(changeRecord?.value);
      const [message] = arrayValue(valueRecord?.messages);
      const messageRecord = recordValue(message);

      if (messageRecord) {
        return {
          message: messageRecord,
          channelAddress: metaChannelAddress(entryRecord, valueRecord),
          rawPayload: {
            object: root?.object,
            entry: [{ id: entryRecord?.id, changes: [{ field: changeRecord?.field, value: {
              messaging_product: valueRecord?.messaging_product, metadata: valueRecord?.metadata, messages: [messageRecord],
            } }] }],
          },
        };
      }
    }
  }

  return undefined;
}

function metaMessageContexts(payload: unknown): MetaMessageContext[] {
  const root = recordValue(payload);
  const contexts: MetaMessageContext[] = [];

  for (const entry of arrayValue(root?.entry)) {
    const entryRecord = recordValue(entry);

    for (const change of arrayValue(entryRecord?.changes)) {
      const changeRecord = recordValue(change);
      const valueRecord = recordValue(changeRecord?.value);

      for (const message of arrayValue(valueRecord?.messages)) {
        const messageRecord = recordValue(message);
        if (!messageRecord) continue;

        contexts.push({
          message: messageRecord,
          channelAddress: metaChannelAddress(entryRecord, valueRecord),
          rawPayload: {
            object: root?.object,
            entry: [{ id: entryRecord?.id, changes: [{ field: changeRecord?.field, value: {
              messaging_product: valueRecord?.messaging_product, metadata: valueRecord?.metadata, messages: [messageRecord],
            } }] }],
          },
        });
      }
    }
  }

  return contexts;
}

function firstMetaChannelAddress(payload: unknown): WhatsAppInboundWebhookEvent["channelAddress"] {
  const root = recordValue(payload);
  for (const entry of arrayValue(root?.entry)) {
    const entryRecord = recordValue(entry);
    for (const change of arrayValue(entryRecord?.changes)) {
      const valueRecord = recordValue(recordValue(change)?.value);
      const address = metaChannelAddress(entryRecord, valueRecord);
      if (address) return address;
    }
  }
  return undefined;
}

function metaChannelAddress(
  entry: Record<string, unknown> | undefined,
  value: Record<string, unknown> | undefined,
): WhatsAppInboundWebhookEvent["channelAddress"] {
  const businessAccountId = stringValue(entry?.id)?.trim();
  const phoneNumberId = stringValue(recordValue(value?.metadata)?.phone_number_id)?.trim();
  return businessAccountId && phoneNumberId ? { businessAccountId, phoneNumberId } : undefined;
}

function whatsappChannelAddress(value: unknown): WhatsAppInboundWebhookEvent["channelAddress"] {
  const record = recordValue(value);
  const businessAccountId = stringValue(record?.businessAccountId)?.trim();
  const phoneNumberId = stringValue(record?.phoneNumberId)?.trim();
  return businessAccountId && phoneNumberId ? { businessAccountId, phoneNumberId } : undefined;
}

function metaMessageBody(message: Record<string, unknown>): string | undefined {
  const messageType = stringValue(message.type);

  if (messageType === "text") {
    return stringValue(recordValue(message.text)?.body);
  }

  if (messageType === "image" || messageType === "video") {
    return stringValue(recordValue(message[messageType])?.caption);
  }

  if (messageType === "document") {
    return stringValue(recordValue(message.document)?.caption) ?? stringValue(recordValue(message.document)?.filename) ?? "document shared";
  }

  if (messageType === "location") {
    const location = recordValue(message.location);
    return stringValue(location?.name) ?? stringValue(location?.address) ?? "location shared";
  }

  if (messageType === "interactive") {
    const interactive = recordValue(message.interactive);
    const reply = interactiveReply(interactive);
    const flow = recordValue(interactive?.nfm_reply);
    return stringValue(reply?.id) ?? replyLabel(reply?.title) ?? (flow ? "flow completed" : undefined);
  }

  if (messageType === "button") {
    // Template quick reply: the control id arrives in button.payload; text is a display-only fallback.
    const button = recordValue(message.button);
    return stringValue(button?.payload) ?? replyLabel(button?.text);
  }

  if (messageType === "order") {
    return "catalog order";
  }

  return undefined;
}

// A label stands in for a missing id, but one shaped like a button id is not a choice.
function replyLabel(value: unknown): string | undefined {
  const label = stringValue(value);
  return label && ANY_CASE_ACTION_ID.test(label.trim()) ? undefined : label;
}

/** The visible label of a tapped template quick reply or interactive reply title. */
function metaButtonText(message: Record<string, unknown>): string | undefined {
  const messageType = stringValue(message.type);

  if (messageType === "button") {
    return stringValue(recordValue(message.button)?.text);
  }

  if (messageType === "interactive") {
    const interactive = recordValue(message.interactive);
    return stringValue(recordValue(interactive?.button_reply)?.title) ?? stringValue(recordValue(interactive?.list_reply)?.title);
  }

  return undefined;
}

function metaReferredProduct(message: Record<string, unknown>): WhatsAppInboundWebhookEvent["referredProduct"] {
  const referredProduct = recordValue(recordValue(message.context)?.referred_product);
  const catalogId = stringValue(referredProduct?.catalog_id);
  const retailerId = stringValue(referredProduct?.product_retailer_id);
  return catalogId && retailerId ? { catalogId, retailerId } : undefined;
}

function metaCatalogOrder(message: Record<string, unknown>): WhatsAppInboundWebhookEvent["catalogOrder"] {
  if (stringValue(message.type) !== "order") return undefined;
  const order = recordValue(message.order);
  const catalogId = stringValue(order?.catalog_id)?.trim() ?? "";
  const items = arrayValue(order?.product_items).flatMap((value) => {
    const item = recordValue(value);
    const retailerId = stringValue(item?.product_retailer_id);
    const quantity = metaCommerceNumberValue(item?.quantity);
    if (!retailerId || !quantity || quantity < 1) return [];
    return [{ retailerId, quantity: Math.floor(quantity), itemPrice: metaCommerceNumberValue(item?.item_price), currency: stringValue(item?.currency) }];
  });
  return { catalogId, items };
}

function metaFlowResponse(message: Record<string, unknown>): Record<string, string> | undefined {
  if (stringValue(message.type) !== "interactive") return undefined;
  const responseJson = stringValue(recordValue(recordValue(message.interactive)?.nfm_reply)?.response_json);
  if (!responseJson) return undefined;
  try {
    const parsed = JSON.parse(responseJson) as unknown;
    const record = recordValue(parsed);
    return record ? Object.fromEntries(Object.entries(record).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : undefined;
  } catch { return undefined; }
}

function metaLocation(message: Record<string, unknown>): WhatsAppInboundWebhookEvent["location"] {
  if (stringValue(message.type) !== "location") return undefined;
  const location = recordValue(message.location);
  const latitude = numberValue(location?.latitude);
  const longitude = numberValue(location?.longitude);
  if (latitude === undefined || longitude === undefined || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return undefined;
  return { latitude, longitude, ...(stringValue(location?.name) ? { name: stringValue(location?.name) } : {}), ...(stringValue(location?.address) ? { address: stringValue(location?.address) } : {}) };
}

function metaInboundMedia(message: Record<string, unknown>, messageType: MessageType): WhatsAppInboundWebhookEvent["media"] {
  if (messageType !== "image" && messageType !== "video" && messageType !== "audio" && messageType !== "document") return undefined;
  const media = recordValue(message[messageType]);
  const id = stringValue(media?.id);
  if (!id) return undefined;
  return {
    id,
    kind: messageType,
    ...(stringValue(media?.mime_type) ? { mimeType: stringValue(media?.mime_type) } : {}),
    ...(stringValue(media?.filename) ? { fileName: stringValue(media?.filename) } : {}),
    ...(stringValue(media?.sha256) ? { sha256: stringValue(media?.sha256) } : {}),
  };
}

function metaMediaReference(message: Record<string, unknown>, messageType: MessageType): string | undefined {
  if (messageType !== "image" && messageType !== "video" && messageType !== "audio" && messageType !== "document") {
    return undefined;
  }

  const media = recordValue(message[messageType]);
  const mediaId = stringValue(media?.id);
  return mediaId ? `meta:${messageType}:${mediaId}` : undefined;
}

function metaInboundPhoneNumber(phoneNumber: string): string {
  const trimmed = required(phoneNumber, "Meta WhatsApp sender phone number");

  if (trimmed.startsWith("+")) {
    return trimmed;
  }

  const digits = trimmed.replace(/\D/g, "");
  return digits ? `+${digits}` : trimmed;
}

function metaRecipientPhoneNumber(phoneNumber: string): string {
  // Its digits can look like a stranger's number.
  if (isErasedPhone(phoneNumber)) throw new Error("WhatsApp recipient was erased; nothing was sent.");
  const digits = required(phoneNumber, "Meta WhatsApp recipient phone number").replace(/\D/g, "");

  if (!digits) {
    throw new Error("Meta WhatsApp recipient phone number must include country code digits.");
  }

  return digits;
}

function metaOutboundPayload(message: WhatsAppOutboundMessage): Record<string, unknown> {
  assertMessageType(message.messageType);
  if (message.messageType !== "template") requireMessageContent(message.body, message.mediaUrl, message.interactive, message.location);

  const base = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: metaRecipientPhoneNumber(message.toPhoneNumber),
    ...(message.commandContext?.statusCallbackData ? { biz_opaque_callback_data: message.commandContext.statusCallbackData } : {}),
  };

  const mediaButtons = (message.messageType === "image" || message.messageType === "video") && message.interactive?.type === "button";
  if ((message.messageType === "interactive" || mediaButtons) && message.interactive) {
    const interactive = metaInteractivePayload(message.interactive);
    if (mediaButtons) {
      if (message.interactive.type !== "button" || message.body !== message.interactive.body || message.interactive.body.length > 1024
        || message.interactive.headerText
        || message.interactive.buttons.some(button => !button.title.trim() || button.title.length > 20 || !button.id.trim() || button.id.length > 256)) {
        throw new Error("WhatsApp media buttons require one matching description and valid reply buttons.");
      }
      const mediaUrl = required(message.mediaUrl, "WhatsApp media header URL");
      const prefix = `meta:${message.messageType}:`;
      interactive.header = { type: message.messageType, [message.messageType]: mediaUrl.startsWith(prefix) ? { id: mediaUrl.slice(prefix.length) } : { link: mediaUrl } };
    }
    return { ...base, type: "interactive", interactive };
  }

  if (message.messageType === "text") {
    return {
      ...base,
      type: "text",
      text: {
        preview_url: false,
        body: required(message.body, "WhatsApp text body"),
      },
    };
  }

  if (message.messageType === "template" && message.template) {
    return {
      ...base,
      type: "template",
      template: {
        name: required(message.template.name, "WhatsApp template name"),
        language: { code: required(message.template.languageCode, "WhatsApp template language") },
        ...(message.template.components?.length ? { components: message.template.components } : {}),
      },
    };
  }

  if (message.messageType === "image") {
    const mediaUrl = required(message.mediaUrl, "WhatsApp image URL");
    const media = mediaUrl.startsWith("meta:image:") ? { id: mediaUrl.slice("meta:image:".length) } : { link: mediaUrl };
    return {
      ...base,
      type: "image",
      image: {
        ...media,
        ...(optional(message.body) ? { caption: optional(message.body) } : {}),
      },
    };
  }

  if (message.messageType === "video") {
    const mediaUrl = required(message.mediaUrl, "WhatsApp video URL");
    const media = mediaUrl.startsWith("meta:video:") ? { id: mediaUrl.slice("meta:video:".length) } : { link: mediaUrl };
    return {
      ...base,
      type: "video",
      video: {
        ...media,
        ...(optional(message.body) ? { caption: optional(message.body) } : {}),
      },
    };
  }


  if (message.messageType === "document") {
    const mediaUrl = required(message.mediaUrl, "WhatsApp document URL");
    const media = mediaUrl.startsWith("meta:document:") ? { id: mediaUrl.slice("meta:document:".length) } : { link: mediaUrl };
    return {
      ...base,
      type: "document",
      document: { ...media, ...(optional(message.body) ? { caption: optional(message.body) } : {}), ...(optional(message.fileName) ? { filename: optional(message.fileName) } : {}) },
    };
  }

  if (message.messageType === "location" && message.location) {
    return {
      ...base,
      type: "location",
      location: {
        latitude: validLatitude(message.location.latitude),
        longitude: validLongitude(message.location.longitude),
        ...(optional(message.location.name) ? { name: optional(message.location.name) } : {}),
        ...(optional(message.location.address) ? { address: optional(message.location.address) } : {}),
      },
    };
  }

  throw new Error(`Meta WhatsApp provider does not support outbound ${message.messageType} messages yet.`);
}

function metaInteractivePayload(interactive: WhatsAppInteractiveMessage): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    type: interactive.type,
  };

  if (interactive.body) payload.body = { text: interactive.body };

  if ("headerText" in interactive && interactive.headerText) {
    payload.header = { type: "text", text: interactive.headerText };
  }

  if (interactive.footerText) {
    payload.footer = { text: shortText(interactive.footerText, 60) };
  }

  if (interactive.type === "button") {
    payload.action = {
      buttons: interactive.buttons.map((button) => ({
        type: "reply",
        reply: { id: required(button.id, "WhatsApp button id"), title: required(button.title, "WhatsApp button title") },
      })),
    };
    return payload;
  }

  if (interactive.type === "list") {
    payload.action = {
      button: required(interactive.buttonText, "WhatsApp list button text"),
      sections: interactive.sections.map((section) => ({
        ...(section.title ? { title: section.title } : {}),
        rows: section.rows.map((row) => ({
          id: required(row.id, "WhatsApp list row id"),
          title: required(row.title, "WhatsApp list row title"),
          ...(row.description ? { description: row.description } : {}),
        })),
      })),
    };
    return payload;
  }

  if (interactive.type === "product") {
    payload.action = { catalog_id: required(interactive.catalogId, "Meta catalog id"), product_retailer_id: required(interactive.productRetailerId, "Meta product retailer id") };
    return payload;
  }

  if (interactive.type === "product_list") {
    payload.action = {
      catalog_id: required(interactive.catalogId, "Meta catalog id"),
      sections: interactive.sections.map((section) => ({
        title: required(section.title, "Meta product section title"),
        product_items: section.productRetailerIds.map((id) => ({ product_retailer_id: required(id, "Meta product retailer id") })),
      })),
    };
    return payload;
  }

  if (interactive.type === "flow") {
    payload.action = {
      name: "flow",
      parameters: {
        flow_message_version: "3",
        flow_token: required(interactive.flowToken, "WhatsApp Flow token"),
        flow_id: required(interactive.flowId, "WhatsApp Flow id"),
        flow_cta: required(interactive.buttonText, "WhatsApp Flow button text"),
        flow_action: interactive.flowAction ?? "navigate",
        ...(interactive.flowMode ? { mode: interactive.flowMode } : {}),
        ...(interactive.flowAction === "data_exchange" ? {} : { flow_action_payload: { screen: required(interactive.screen, "WhatsApp Flow screen") } }),
      },
    };
    return payload;
  }

  payload.action = {
    name: "cta_url",
    parameters: {
      display_text: required(interactive.buttonText, "WhatsApp CTA button text"),
      url: required(interactive.url, "WhatsApp CTA URL"),
    },
  };
  return payload;
}

/** The limit covers the body too: a provider can send its headers and then stall. */
async function fetchWithTimeout<T>(
  url: string, init: RequestInit, timeoutMs: number, read: (response: Response, restartTimeout: () => void) => Promise<T>,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    return await read(await send(url, { ...init, signal }), () => timeout.refresh());
  } catch (error) {
    controller.abort(); // An unread body would keep its connection open.
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function assertMetaMediaUrl(value: string): string {
  const url = new URL(value);
  const hostname = url.hostname.toLowerCase();
  const trusted = ["fbsbx.com", "facebook.com", "fbcdn.net"].some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));
  if (url.protocol !== "https:" || !trusted || url.username || url.password) throw new Error("Meta media download URL is not an approved HTTPS host.");
  return url.toString();
}

function matchesSha256Digest(data: Buffer, expected: string): boolean {
  const normalized = expected.trim();
  let expectedBytes: Buffer;
  if (/^[0-9a-f]{64}$/i.test(normalized)) {
    expectedBytes = Buffer.from(normalized, "hex");
  } else {
    const base64 = normalized.replaceAll("-", "+").replaceAll("_", "/");
    const padded = `${base64}${"=".repeat((4 - (base64.length % 4)) % 4)}`;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) return false;
    expectedBytes = Buffer.from(padded, "base64");
  }
  const actual = createHash("sha256").update(data).digest();
  return expectedBytes.byteLength === actual.byteLength && timingSafeEqual(expectedBytes, actual);
}

async function readBoundedResponseBody(response: Response, maximumBytes: number, restartTimeout: () => void): Promise<Buffer> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) throw new Error("WhatsApp media exceeds Neo's 5 MB private-upload limit.");
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    restartTimeout(); // Limit the silence between pieces: a large file on a slow connection may take longer in total.
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("WhatsApp media exceeds Neo's 5 MB private-upload limit.");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function isRetryableOpenAiResponse(status: number, payload: unknown): boolean {
  if (status === 429 && /(?:exceeded your current quota|billing|insufficient_quota)/i.test(openAiErrorMessage(payload))) return false;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function openAiRetryDelayMs(response: Response, payload: unknown, attempt: number): number {
  const retryAfter = Number(response.headers.get("retry-after") || Number.NaN); // Number(null) is 0, which would mean "do not wait".
  if (Number.isFinite(retryAfter) && retryAfter >= 0) return Math.min(10_000, retryAfter * 1_000);
  const match = openAiErrorMessage(payload).match(/try again in\s+(\d+)ms/i);
  if (match) return Math.min(10_000, Number(match[1]));
  return Math.min(10_000, 500 * (2 ** attempt));
}

/** Ends early when the caller's time is up; the next attempt then fails at once. */
function waitFor(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, milliseconds));
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

async function readPayload(response: Response): Promise<{ response: Response; payload: unknown }> {
  return { response, payload: await responseJsonOrText(response) };
}

async function responseJsonOrText(response: Response): Promise<unknown> {
  const text = await response.text();

  if (!text) {
    return {};
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function metaMessageId(payload: unknown): string | undefined {
  const root = recordValue(payload);
  const [message] = arrayValue(root?.messages);
  return stringValue(recordValue(message)?.id);
}

function metaErrorMessage(payload: unknown): string {
  const error = recordValue(recordValue(payload)?.error);
  const message = stringValue(error?.message) ?? (typeof payload === "string" ? payload : JSON.stringify(payload)).slice(0, 500);
  const details = stringValue(recordValue(error?.error_data)?.details)?.trim();
  return details && !message.includes(details) ? `${message} Details: ${details}` : message;
}

export function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

export function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function metaCommerceNumberValue(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function validLatitude(value: number): number {
  if (!Number.isFinite(value) || value < -90 || value > 90) throw new Error("WhatsApp location latitude is invalid.");
  return value;
}

function validLongitude(value: number): number {
  if (!Number.isFinite(value) || value < -180 || value > 180) throw new Error("WhatsApp location longitude is invalid.");
  return value;
}

function extensionForMediaType(contentType: string): string {
  const extensions: Record<string, string> = {
    "application/pdf": ".pdf", "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "audio/mpeg": ".mp3", "audio/ogg": ".ogg",
  };
  return extensions[contentType.toLowerCase()] ?? ".bin";
}

export function positiveInteger(value: number | undefined): number | undefined {
  if (value === undefined || value <= 0) return undefined;
  return Math.trunc(value);
}

function verifyHmacSha256Signature(secret: string, rawBody: string, signature: string | undefined): boolean {
  const expected = createHmacSignature(secret, rawBody);
  const normalized = signature?.startsWith("sha256=") ? signature : signature ? `sha256=${signature}` : "";
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(normalized);

  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

function createHmacSignature(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

export function assertMessageType(value: string): asserts value is MessageType {
  if (!MESSAGE_TYPES.includes(value as MessageType)) {
    throw new Error(`Unsupported WhatsApp message type: ${value}`);
  }
}

export function requireMessageContent(body: string | undefined, mediaUrl: string | undefined, interactive?: WhatsAppInteractiveMessage, location?: WhatsAppOutboundMessage["location"]): void {
  if (interactive) {
    validateInteractiveMessage(interactive);
  }

  if (!optional(body) && !optional(mediaUrl) && !interactive && !location) {
    throw new Error("WhatsApp message body, media URL, or location is required.");
  }
}

function validateInteractiveMessage(interactive: WhatsAppInteractiveMessage): void {
  if (interactive.type !== "product") required(interactive.body, "WhatsApp interactive body");

  if (interactive.type === "button") {
    if (interactive.buttons.length < 1 || interactive.buttons.length > 3) {
      throw new Error("WhatsApp reply button messages require 1 to 3 buttons.");
    }
    return;
  }

  if (interactive.type === "list") {
    const rowCount = interactive.sections.reduce((count, section) => count + section.rows.length, 0);

    if (interactive.sections.length < 1 || interactive.sections.length > 10 || rowCount < 1 || rowCount > 10) {
      throw new Error("WhatsApp list messages require 1 to 10 sections and 1 to 10 total rows.");
    }
    return;
  }

  if (interactive.type === "product") {
    required(interactive.catalogId, "Meta catalog id");
    required(interactive.productRetailerId, "Meta product retailer id");
    return;
  }

  if (interactive.type === "product_list") {
    const itemCount = interactive.sections.reduce((count, section) => count + section.productRetailerIds.length, 0);
    if (interactive.sections.length < 1 || interactive.sections.length > 10 || itemCount < 1 || itemCount > 30) throw new Error("Meta product lists require 1 to 30 products.");
    required(interactive.catalogId, "Meta catalog id");
    return;
  }

  if (interactive.type === "flow") {
    required(interactive.flowId, "WhatsApp Flow id");
    required(interactive.flowToken, "WhatsApp Flow token");
    required(interactive.screen, "WhatsApp Flow screen");
    return;
  }

  required(interactive.url, "WhatsApp CTA URL");
}

export function outboundMessageBody(message: Pick<WhatsAppOutboundMessage, "body" | "interactive">): string | undefined {
  return optional(message.body) ?? (message.interactive ? optional(message.interactive.body) : undefined);
}

export function required(value: string | undefined, label: string): string {
  const trimmed = optional(value);

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

export function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function shortText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}
