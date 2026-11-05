import { defineDomainProviderRegistration } from "../shared/platform/domain-provider";

export type CommerceProviderCommand = "whatsapp_send" | "payment_initialize" | "payment_refund" | "logistics_quote" | "logistics_book" | "payout_transfer";
export type CommerceProviderEvent = "whatsapp_message" | "whatsapp_status" | "payment_callback" | "payment_adjustment_callback" | "logistics_callback" | "payout_callback";

type CommerceProviderPayload = { kind: string; data: object };
type CommerceProviderInterpretation = { kind: string; data: object };

const commandHandler = async (payload: CommerceProviderPayload, state: "live" | "sandbox" | "test") => ({ state, ...payload });
const eventHandler = (payload: CommerceProviderPayload): CommerceProviderInterpretation => ({ ...payload });

export const COMMERCE_CONVERSATION_PROVIDER_REGISTRATION = defineDomainProviderRegistration<
  "commerce", CommerceProviderCommand, CommerceProviderEvent, CommerceProviderPayload, CommerceProviderPayload,
  { state: "live" | "sandbox" | "test"; kind: string; data: object }, CommerceProviderInterpretation
>({
  schemaVersion: "neo-domain-provider-registration-v1",
  domain: "commerce",
  commandVersion: "neo-commerce-provider-commands-v1",
  eventVersion: "neo-commerce-provider-events-v1",
  commands: {
    whatsapp_send: commandHandler, payment_initialize: commandHandler, payment_refund: commandHandler,
    logistics_quote: commandHandler, logistics_book: commandHandler, payout_transfer: commandHandler,
  },
  events: {
    whatsapp_message: eventHandler, whatsapp_status: eventHandler, payment_callback: eventHandler,
    payment_adjustment_callback: eventHandler, logistics_callback: eventHandler, payout_callback: eventHandler,
  },
});
