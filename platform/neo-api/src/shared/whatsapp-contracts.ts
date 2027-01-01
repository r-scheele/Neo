import type { ChannelRoute } from "./platform/channel-routing";
import type { MerchantNinVerificationOutcome } from "./nin-verification";

export type MessageType = "text" | "image" | "video" | "audio" | "document" | "location" | "interactive" | "template" | "flow" | "order";

export type WhatsAppInboundWebhookEvent = {
  eventId: string;
  providerMessageId: string;
  fromPhoneNumber: string;
  messageType: MessageType;
  body?: string;
  mediaUrl?: string;
  rawPayload: unknown;
  occurredAt?: string;
  providerSequence?: string;
  forwarded?: boolean;
  referredProduct?: { catalogId: string; retailerId: string };
  catalogOrder?: { catalogId: string; items: { retailerId: string; quantity: number; itemPrice?: number; currency?: string }[] };
  flowResponse?: Record<string, string>;
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  media?: { id: string; kind: "image" | "video" | "audio" | "document"; mimeType?: string; fileName?: string; sha256?: string };
  identityVerificationRequestId?: string;
  identityVerification?: MerchantNinVerificationOutcome;
  closedBetaInviteFingerprint?: string;
  buyerCheckoutFlowSessionId?: string;
  buyerCheckoutFlowResultDigest?: string;
  channelAddress?: { businessAccountId: string; phoneNumberId: string };
  channelRoute?: ChannelRoute;
  /** Id of the message this message quotes (`message.context.id`), when present. */
  quotedMessageId?: string;
  /** Visible label of a tapped template quick reply (`button.text`) or interactive reply title. */
  buttonText?: string;
};

export type WhatsAppInteractiveMessage =
  | {
      type: "button";
      body: string;
      headerText?: string;
      footerText?: string;
      buttons: { id: string; title: string }[];
    }
  | {
      type: "list";
      body: string;
      headerText?: string;
      footerText?: string;
      buttonText: string;
      sections: { title?: string; rows: { id: string; title: string; description?: string }[] }[];
    }
  | {
      type: "cta_url";
      body: string;
      headerText?: string;
      footerText?: string;
      buttonText: string;
      url: string;
    }
  | {
      type: "product";
      body?: string;
      footerText?: string;
      catalogId: string;
      productRetailerId: string;
    }
  | {
      type: "product_list";
      body: string;
      headerText: string;
      footerText?: string;
      catalogId: string;
      sections: { title: string; productRetailerIds: string[] }[];
    }
  | {
      type: "flow";
      body: string;
      headerText?: string;
      footerText?: string;
      buttonText: string;
      flowId: string;
      flowToken: string;
      screen: string;
      flowAction?: "navigate" | "data_exchange";
      flowMode?: "draft";
    };

export type WhatsAppOutboundMessagePayload = {
  messageType: MessageType;
  body?: string;
  template?: {
    name: string;
    languageCode: string;
    components?: Array<Record<string, unknown>>;
  };
  mediaUrl?: string;
  fileName?: string;
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  interactive?: WhatsAppInteractiveMessage;
  /** The reminders and reminder questions a reply acted on or showed, and those it made. Kept with the queued reply, never sent. */
  reminders?: ReminderLinks;
};

export type ReminderLinks = { on: string[]; made: string[] };

export type WhatsAppOutboundMessage = WhatsAppOutboundMessagePayload & {
  toPhoneNumber: string;
  channelAddress?: { businessAccountId: string; phoneNumberId: string; routeId?: string };
  commandContext?: { commandId: string; idempotencyKey: string; attempt: number; timeoutMs: number; traceId: string; statusCallbackData?: string;
    /** What a reply that is never queued answers, for the send guard. It is not sent to the provider. */
    inReplyTo?: { occurredAt?: string; quotedMessageId?: string } };
  deliveryFailureFallback?: WhatsAppOutboundMessagePayload;
};

export type WhatsAppOutboundDelivery = {
  providerMessageId: string;
  rawPayload?: unknown;
};

export type WhatsAppDownloadedMedia = { data: Buffer; contentType: string; fileName: string; sha256?: string };

export type WhatsAppUploadedMedia = { mediaId: string; rawPayload?: unknown };

export type WhatsAppMediaDownloadOptions = { maxBytes?: number };

export type MaybePromise<T> = T | Promise<T>;

export type WhatsAppProvider = {
  name: string;
  verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean;
  parseInboundWebhook(rawBody: string): WhatsAppInboundWebhookEvent;
  /** Parses every message in a Meta webhook delivery, in order, instead of only the first. */
  parseInboundWebhookBatch?(rawBody: string): WhatsAppInboundWebhookEvent[];
  sendMessage(message: WhatsAppOutboundMessage): MaybePromise<WhatsAppOutboundDelivery>;
  prepareMessageSend?(message: WhatsAppOutboundMessage): Promise<() => MaybePromise<WhatsAppOutboundDelivery>>;
  downloadMedia?(media: NonNullable<WhatsAppInboundWebhookEvent["media"]>, options?: WhatsAppMediaDownloadOptions): Promise<WhatsAppDownloadedMedia>;
  uploadMedia?(file: { data: Buffer; contentType: string; fileName: string; toPhoneNumber?: string }): MaybePromise<WhatsAppUploadedMedia>;
};

export type MetaWhatsAppProviderConfig = {
  appSecret: string;
  accessToken: string;
  phoneNumberId: string;
  graphApiVersion?: string;
  graphApiBaseUrl?: string;
  requestTimeoutMs?: number;
  /** Runs before every Meta write, including media uploads, which carry only the recipient. */
  beforeDispatch?: (message: Pick<WhatsAppOutboundMessage, "toPhoneNumber" | "channelAddress">) => void;
};
