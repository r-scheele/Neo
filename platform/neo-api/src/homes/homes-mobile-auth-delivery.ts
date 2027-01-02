import { homesClosedBetaPolicy, isClosedBetaPhoneAuthorized } from "../shared/closed-beta";
import type { AppDatabase } from "../shared/db";
import { AmbiguousProviderError, ProviderResponseError, type OutboxCommand } from "../shared/durable-queue";
import { isRemoteDeployedEnv, type RuntimeEnv } from "../shared/env";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../shared/whatsapp-contracts";
import { StagingWhatsAppDispatchError } from "../shared/whatsapp-provider";
import { HOMES_MOBILE_DEFAULT_ROUTE_ID, HOMES_MOBILE_DEFAULT_TENANT_ID, pendingHomesMobileAuthCode } from "./homes-mobile-auth";

export type HomesMobileAuthDeliveryPayload = {
  kind: "homes_mobile_auth_v1";
  challengeId: string;
  routeId: string;
  sourceEventId: string;
  message: WhatsAppOutboundMessage;
};

export function homesMobileAuthRouteAvailable(route: ChannelRoute | undefined, env: RuntimeEnv, provider: WhatsAppProvider | undefined): route is ChannelRoute {
  return Boolean(env.AUTH_SESSION_SECRET?.trim() && route?.enabled && route.channel === "whatsapp" && route.domain === "homes"
    && route.routeId === HOMES_MOBILE_DEFAULT_ROUTE_ID && route.tenantId === HOMES_MOBILE_DEFAULT_TENANT_ID
    && route.environment === env.APP_ENV && provider && provider.name !== "mock" && provider.name === route.provider);
}

export function homesMobileAuthMessage(phone: string, code: string): WhatsAppOutboundMessage {
  return { toPhoneNumber: phone, messageType: "template", template: { name: "neo_homes_auth_v1", languageCode: "en_US", components: [
    { type: "body", parameters: [{ type: "text", text: code }] },
    { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
  ] } };
}

export async function deliverHomesMobileAuthCommand(db: AppDatabase, command: OutboxCommand<HomesMobileAuthDeliveryPayload>, input: { env: RuntimeEnv; route?: ChannelRoute; provider?: WhatsAppProvider }) {
  const skip = () => ({ providerReference: `superseded:${command.id}`, response: { superseded: true } });
  if (command.domain !== "homes" || command.tenantId !== HOMES_MOBILE_DEFAULT_TENANT_ID || command.commandType !== "whatsapp_send"
    || command.commandContractVersion !== "neo-homes-provider-commands-v1" || command.payload.kind !== "homes_mobile_auth_v1") return skip();
  if (command.providerReference && !command.providerReference.startsWith("superseded:")) {
    return { providerReference: command.providerReference, response: { accepted: true } };
  }
  const started = { authSendStarted: true };
  const reconcile = () => new AmbiguousProviderError("WhatsApp verification delivery requires reconciliation.", undefined, started);
  // A started send may have reached the person, so an expired code or changed setting cannot make it a skip.
  if ((command.response as { authSendStarted?: unknown } | undefined)?.authSendStarted) throw reconcile();
  if (!homesMobileAuthRouteAvailable(input.route, input.env, input.provider) || !input.env.HOMES_ENABLED
    || command.provider !== input.provider!.name || command.payload.routeId !== input.route.routeId
    || (isRemoteDeployedEnv(input.env) && input.env.WHATSAPP_DELIVERY_MODE !== "outbox")) return skip();
  if (isRemoteDeployedEnv(input.env) && !input.env.HOMES_OPEN_BETA_ENABLED
    && !await isClosedBetaPhoneAuthorized(db, homesClosedBetaPolicy(input.env), command.payload.message.toPhoneNumber)) return skip();
  const code = await pendingHomesMobileAuthCode(db, { tenantId: command.tenantId, routeId: input.route.routeId,
    phone: command.payload.message.toPhoneNumber, challengeId: command.payload.challengeId, secret: input.env.AUTH_SESSION_SECRET!, now: new Date().toISOString() });
  if (!code) return skip();
  // A reclaimed or manually replayed attempt needs reconciliation, never a blind second send.
  if (command.response) throw reconcile();
  const message: WhatsAppOutboundMessage = { ...homesMobileAuthMessage(command.payload.message.toPhoneNumber, code),
    channelAddress: { businessAccountId: input.route.accountId, phoneNumberId: input.route.addressId, routeId: input.route.routeId },
    commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10_000, traceId: command.traceId } };
  let dispatch: () => ReturnType<WhatsAppProvider["sendMessage"]>;
  try {
    // Certification and recipient checks happen here. A refusal means nothing was sent.
    dispatch = input.provider!.prepareMessageSend ? await input.provider!.prepareMessageSend(message) : () => input.provider!.sendMessage(message);
  } catch (error) {
    if (error instanceof StagingWhatsAppDispatchError) throw error;
    throw new Error("WhatsApp verification was not sent.");
  }
  const marked = await db.execute("UPDATE outbox_commands SET response_json=$1 WHERE id=$2 AND status='processing' AND lease_owner=$3 AND response_json IS NULL", [JSON.stringify(started), command.id, command.leaseOwner]);
  if (Number(marked.changes) !== 1) throw reconcile();
  try {
    const delivery = await dispatch();
    if (!/^[A-Za-z0-9._:=+-]{1,512}$/.test(delivery.providerMessageId) || delivery.providerMessageId.includes(code)) throw new Error("Invalid delivery receipt.");
    return { providerReference: delivery.providerMessageId, response: { ...started, accepted: true } };
  } catch (error) {
    if (error instanceof StagingWhatsAppDispatchError) throw error;
    if (error instanceof ProviderResponseError) throw new ProviderResponseError("WhatsApp verification was not accepted by the provider.", started, error.status);
    throw new AmbiguousProviderError("WhatsApp verification delivery outcome is unknown.", undefined, started);
  }
}
