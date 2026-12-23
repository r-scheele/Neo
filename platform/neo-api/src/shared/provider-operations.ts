import { measureProviderCall, providerStatusOutcome } from "./observability";
import type { PaymentProvider } from "./payments";
import type { PayoutProvider } from "./payout-provider";
import type { LogisticsProvider } from "./shipments";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "./whatsapp-contracts";

export function observeWhatsAppProvider(provider: WhatsAppProvider): WhatsAppProvider {
  const prepareMessageSend = async (message: WhatsAppOutboundMessage) => {
    const send = provider.prepareMessageSend ? await provider.prepareMessageSend(message) : () => provider.sendMessage(message);
    return () => measureProviderCall("messaging", send, (delivery) => {
      const status = (delivery as { status?: unknown }).status ?? (delivery.rawPayload as { status?: unknown } | undefined)?.status;
      return status === "retry" ? "not_sent" : "accepted_pending";
    });
  };
  return { ...provider, prepareMessageSend, async sendMessage(message) { return await (await prepareMessageSend(message))(); } };
}

export function observePaymentProvider(provider: PaymentProvider): PaymentProvider {
  return {
    ...provider,
    initiatePayment: (request) => provider.name === "flutterwave" && !request.callbackUrl?.trim()
      ? provider.initiatePayment(request)
      : measureProviderCall("payment", () => provider.initiatePayment(request), (result) => providerStatusOutcome(result.status)),
    ...(provider.createRefund && {
      createRefund: (request: Parameters<NonNullable<PaymentProvider["createRefund"]>>[0]) =>
        provider.name === "flutterwave" && !request.providerTransactionId
          ? provider.createRefund!(request)
          : measureProviderCall("payment", () => provider.createRefund!(request), (result) => providerStatusOutcome(result.status)),
    }),
  };
}

export function observeLogisticsProvider(provider: LogisticsProvider): LogisticsProvider {
  return {
    ...provider,
    quoteShipment: (request) => provider.name === "sendbox" && request.currency !== "NGN"
      ? provider.quoteShipment(request)
      : measureProviderCall("logistics", () => provider.quoteShipment(request), () => "succeeded"),
    createShipment: (request) => measureProviderCall("logistics", () => provider.createShipment(request), (result) => providerStatusOutcome(result.status)),
  };
}

export function observePayoutProvider(provider: PayoutProvider): PayoutProvider {
  return {
    ...provider,
    createTransfer: (request) => measureProviderCall("payout", () => provider.createTransfer(request), (result) => providerStatusOutcome(result.status)),
  };
}
