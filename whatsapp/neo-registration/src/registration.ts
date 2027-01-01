import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { NeoApplicationLifecycleError } from "../../../platform/neo-api/src/neo-core/application-lifecycle";
import { createPublicNeoFormDraft, NeoFormDraftError, readNeoPublicRegistrationStatus } from "../../../platform/neo-api/src/neo-core/form-drafts";
import { NeoProgrammeRuntimeError } from "../../../platform/neo-api/src/neo-core/programme-runtime";
import { NeoPublicAccessError, readNeoWhatsAppCorrectionAccess, readNeoWhatsAppRegistrationAccess } from "../../../platform/neo-api/src/neo-core/public-access";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { AmbiguousProviderError, completeOutboxCommand, enqueueOutboxCommand, getInboxEvent, getOutboxCommand, ProviderResponseError, TemporaryRegistrationRejection, resolveOutboxReconciliation, TransientProviderError, type InboxEvent, type OutboxCommand } from "../../../platform/neo-api/src/shared/durable-queue";
import type { ChannelRoute } from "../../../platform/neo-api/src/shared/platform/channel-routing";
import { defineDomainQueueRegistration } from "../../../platform/neo-api/src/shared/platform/domain-queue";
import { ProviderCertificationRequiredError } from "../../../platform/neo-api/src/shared/provider-certification";
import { requireWhatsAppMessageAllowance } from "../../../platform/neo-api/src/shared/whatsapp-message-allowance";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessage, WhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

export const NEO_REGISTRATION_DOMAIN = "neo-registration";
export const NEO_REGISTRATION_EVENTS = "neo-registration-provider-events-v1";
export const NEO_REGISTRATION_COMMANDS = "neo-registration-provider-commands-v1";
export const NEO_REGISTRATION_TURN = "neo-registration-whatsapp-turn-v1";

const LINK_MS = 10 * 60_000;
const CHAT_WINDOW_MS = 24 * 60 * 60_000;
const KEY = "[a-z][a-z0-9_-]{0,63}";
const COMMAND = new RegExp(`^(register|resume|status) +(${KEY})$`, "i");
const PROGRAMME_KEY = new RegExp(`^${KEY}$`);
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;
const CODE = /^([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/;
const RECEIPT_KEY = /^neo-reg:([a-f0-9-]{36}):[a-f0-9-]{36}$/;
const UNAVAILABLE = "This registration is unavailable. Check the programme name or contact the organiser.";
const HELP = "Send REGISTER, RESUME or STATUS followed by the programme name you were given.";

type Scope = { workspaceId: string; instanceId: string; submissionId: string };
type Delivery =
  | { kind: "link"; sourceId: string; instanceId: string; submissionId: string; statusOnly: boolean }
  | { kind: "confirmation"; sourceId: string; instanceId: string; submissionId: string }
  | { kind: "unavailable" | "help"; sourceId: string };
type Inbound = InboxEvent<WhatsAppInboundWebhookEvent, string>;
type AcceptanceReceipt = { commandId: string; providerReference: string; recipient: string; receiptDigest: string };
type SendMarker = { registrationSendStarted?: true; receiptDigest?: string };
type Programme = { routeId: string; programmeKey: string; instanceId: string; pageKey: string; formKey: string; programmeToken: string };

export function parseNeoRegistrationProgrammes(value: string | undefined): Programme[] {
  if (!value) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error("NEO_WHATSAPP_REGISTRATION must be valid JSON."); }
  if (!Array.isArray(parsed)) throw new Error("NEO_WHATSAPP_REGISTRATION must be an array.");
  const keys = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || !["routeId", "programmeKey", "instanceId", "pageKey", "formKey", "programmeToken"]
      .every((key) => typeof entry[key] === "string") || !IDENTIFIER.test(entry.routeId) || !IDENTIFIER.test(entry.instanceId)
      || ![entry.programmeKey, entry.pageKey, entry.formKey].every((key) => PROGRAMME_KEY.test(key))
      || !/^[A-Za-z0-9_-]{43}$/.test(entry.programmeToken)) throw new Error("WhatsApp registration programme binding is invalid.");
    const key = `${entry.routeId}:${entry.programmeKey}`;
    if (keys.has(key)) throw new Error("WhatsApp registration programme binding is duplicated.");
    keys.add(key);
  }
  return parsed as Programme[];
}

export function sanitizeNeoRegistrationInbound(event: WhatsAppInboundWebhookEvent, programmes: readonly Programme[]): WhatsAppInboundWebhookEvent {
  const text = event.messageType === "text" ? event.body?.trim().toLowerCase() ?? "" : "";
  const match = COMMAND.exec(text);
  const body = match && programmes.some((item) => item.routeId === event.channelRoute?.routeId && item.programmeKey === match[2])
    ? `${match[1]} ${match[2]}`
    : match || text === "unavailable" ? "unavailable" : undefined;
  return {
    eventId: event.eventId, providerMessageId: event.providerMessageId, fromPhoneNumber: event.fromPhoneNumber,
    messageType: event.messageType, body, channelAddress: event.channelAddress,
    channelRoute: event.channelRoute, occurredAt: event.occurredAt, providerSequence: event.providerSequence, rawPayload: null,
    quotedMessageId: event.quotedMessageId,
  };
}

export function registrationAcceptanceReceipts(receipts: { providerReference: string; recipient: string; callbackData: string }[]): AcceptanceReceipt[] {
  return receipts.flatMap(({ callbackData, providerReference, recipient }) => {
    const commandId = RECEIPT_KEY.exec(callbackData)?.[1];
    return commandId ? [{ commandId, providerReference, recipient, receiptDigest: receiptDigest(callbackData) }] : [];
  });
}

function receiptDigest(callbackData: string): string {
  return createHash("sha256").update(callbackData).digest("hex");
}

function digest(secret: string, ...parts: string[]): string {
  return createHmac("sha256", secret).update(JSON.stringify(parts)).digest("base64url");
}

function inboundRoute(event: Inbound): ChannelRoute | undefined {
  const route = event.payload.channelRoute;
  const address = event.payload.channelAddress;
  const phone = event.payload.fromPhoneNumber;
  if (event.eventType !== "whatsapp_message" || event.domain !== NEO_REGISTRATION_DOMAIN
    || event.eventContractVersion !== NEO_REGISTRATION_EVENTS || !route?.enabled || route.channel !== "whatsapp"
    || route.turnContractVersion !== NEO_REGISTRATION_TURN || route.domain !== event.domain || route.tenantId !== event.tenantId || route.provider !== event.provider
    || address?.businessAccountId !== route.accountId || address?.phoneNumberId !== route.addressId
    || !/^\+[1-9]\d{7,14}$/.test(phone) || event.conversationKey !== `${route.routeId}:${phone}`) return undefined;
  return route;
}

function participantKey(secret: string, event: Inbound, route: ChannelRoute): string {
  return digest(secret, "registration-participant-v1", route.tenantId, route.routeId, route.provider, route.accountId,
    route.addressId, route.environment, event.payload.fromPhoneNumber);
}

async function findSource(db: AppDatabase, id: string) {
  if (!await db.queryOne("SELECT id FROM inbox_events WHERE id = $1", [id])) return undefined;
  const event = await getInboxEvent<WhatsAppInboundWebhookEvent>(db, id);
  const route = inboundRoute(event);
  return route ? { event, route } : undefined;
}

function deliveryKey(delivery: Delivery): string {
  return delivery.kind === "confirmation"
    ? `neo-registration-confirmation:${delivery.submissionId}`
    : `neo-registration-reply:${delivery.sourceId}`;
}

async function enqueueDelivery(db: AppDatabase, source: Inbound, delivery: Delivery) {
  const key = deliveryKey(delivery);
  await enqueueOutboxCommand<Delivery>(db, {
    tenantId: source.tenantId, domain: NEO_REGISTRATION_DOMAIN, commandContractVersion: NEO_REGISTRATION_COMMANDS,
    // An uncertain old reply must not block a fresh, explicit request in the same chat.
    commandType: "whatsapp_send", aggregateType: "neo_registration_delivery", aggregateId: key,
    provider: source.provider, payload: delivery, idempotencyKey: key, orderingSequence: 0, traceId: source.traceId,
  });
}

export async function enqueueNeoRegistrationConfirmation(db: AppDatabase, scope: Scope) {
  const receipt = await db.queryOne<{ whatsapp_origin_event_id: string }>(
    `SELECT whatsapp_origin_event_id FROM neo_public_registration_starts
     WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3 AND whatsapp_origin_event_id IS NOT NULL`,
    [scope.workspaceId, scope.instanceId, scope.submissionId],
  );
  if (!receipt) return;
  const source = await findSource(db, receipt.whatsapp_origin_event_id);
  if (!source || source.event.tenantId !== scope.workspaceId) return;
  await enqueueDelivery(db, source.event, { kind: "confirmation", sourceId: source.event.id, instanceId: scope.instanceId,
    submissionId: scope.submissionId });
}

function unavailableError(error: unknown): boolean {
  return error instanceof NeoPublicAccessError || error instanceof NeoFormDraftError
    || error instanceof NeoProgrammeRuntimeError || error instanceof NeoApplicationLifecycleError;
}

function handoffProof(secret: string, scope: Scope, commandId: string) {
  return digest(secret, "registration-web-handoff-v1", scope.workspaceId, scope.instanceId, scope.submissionId, commandId);
}

export async function exchangeNeoWhatsAppRegistration(db: AppDatabase, scope: Scope, code: string, secret: string, issueCorrection = true) {
  const parsed = CODE.exec(code);
  if (!parsed) return undefined;
  const id = parsed[1]!;
  const proof = parsed[2]!;
  if (!timingSafeEqual(Buffer.from(proof, "ascii"), Buffer.from(handoffProof(secret, scope, id), "ascii"))) return undefined;
  if (!await db.queryOne("SELECT id FROM outbox_commands WHERE id = $1", [id])) return undefined;
  const command = await getOutboxCommand<Delivery>(db, id);
  if (command.domain !== NEO_REGISTRATION_DOMAIN || command.tenantId !== scope.workspaceId || command.commandType !== "whatsapp_send"
    || command.commandContractVersion !== NEO_REGISTRATION_COMMANDS || command.payload.kind !== "link"
    || command.idempotencyKey !== deliveryKey(command.payload)
    || command.payload.instanceId !== scope.instanceId || command.payload.submissionId !== scope.submissionId
    || Date.now() >= Date.parse(command.createdAt) + LINK_MS) return undefined;
  const source = await findSource(db, command.payload.sourceId);
  if (!source || source.event.tenantId !== scope.workspaceId || source.event.provider !== command.provider) return undefined;
  const statusOnly = command.payload.statusOnly === true;
  const credentials = { ...scope, secret, operationKey: participantKey(secret, source.event, source.route) };
  const access = await readChatRegistrationAccess(db, credentials);
  if (access && (statusOnly || access.formToken)) return { ...access, statusOnly, formToken: statusOnly ? null : access.formToken };
  if (!statusOnly) {
    const correction = await readNeoWhatsAppCorrectionAccess(db, {
      ...credentials, handoff: { commandId: id, expiresAt: new Date(Date.parse(command.createdAt) + LINK_MS).toISOString(), issue: issueCorrection },
    });
    if (correction?.statusToken) return { ...correction, statusToken: correction.statusToken, statusOnly };
  }
  return access ? { ...access, statusOnly } : undefined;
}

async function readChatRegistrationAccess(db: AppDatabase, input: Parameters<typeof readNeoWhatsAppRegistrationAccess>[1]) {
  try {
    return await readNeoWhatsAppRegistrationAccess(db, input);
  } catch (error) {
    if (!(error instanceof NeoPublicAccessError && error.code === "invalid_token")) throw error;
    const correction = await readNeoWhatsAppCorrectionAccess(db, input);
    if (!correction) throw error;
    return undefined;
  }
}

export function createNeoRegistrationQueue(input: {
  origin: string; secret: string; programmes: readonly Programme[];
  routes: ReadonlyMap<string, ChannelRoute>; providers: ReadonlyMap<string, WhatsAppProvider>;
}) {
  const origin = new URL(input.origin);
  if (input.secret.length < 32 || (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))) {
    throw new Error("WhatsApp registration requires a configured secret and a secure application origin.");
  }
  const currentRoute = (event: Inbound) => {
    const received = inboundRoute(event);
    if (!received) return undefined;
    const current = input.routes.get(received.routeId);
    if (!current?.enabled || current.tenantId !== received.tenantId || current.domain !== received.domain
      || current.provider !== received.provider || current.accountId !== received.accountId || current.addressId !== received.addressId
      || current.environment !== received.environment) return undefined;
    return current;
  };

  return defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: NEO_REGISTRATION_DOMAIN, eventContractVersion: NEO_REGISTRATION_EVENTS, commandContractVersion: NEO_REGISTRATION_COMMANDS,
    inbox: {
      whatsapp_status: async (db, event) => {
        const { channelRoute, receipts } = event.payload as { channelRoute: ChannelRoute; receipts?: AcceptanceReceipt[] };
        let accepted = 0;
        for (const receipt of receipts ?? []) {
          const { commandId } = receipt;
          const settled = await db.transaction(async (tx) => {
            const locked = await tx.queryOne(
              `SELECT id FROM outbox_commands WHERE id = $1 AND tenant_id = $2 AND domain = $3
               AND provider = $4 AND command_contract_version = $5 AND command_type = 'whatsapp_send'
               AND status IN ('processing', 'reconciling') FOR UPDATE`,
              [commandId, event.tenantId, NEO_REGISTRATION_DOMAIN, event.provider, NEO_REGISTRATION_COMMANDS],
            );
            if (!locked) return false;
            const command = await getOutboxCommand<Delivery>(tx, commandId);
            const marker = command.response as SendMarker | undefined;
            if (!marker?.registrationSendStarted || marker.receiptDigest !== receipt.receiptDigest
              || (command.providerReference && command.providerReference !== receipt.providerReference)) return false;
            const source = await findSource(tx, command.payload.sourceId);
            if (source?.event.tenantId !== command.tenantId) return false;
            const route = currentRoute(source.event);
            if (!route || route.routeId !== channelRoute.routeId || route.accountId !== channelRoute.accountId
              || route.addressId !== channelRoute.addressId || route.environment !== channelRoute.environment
              || source.event.payload.fromPhoneNumber !== `+${receipt.recipient}`) return false;
            const providerReference = receipt.providerReference;
            if (command.status === "reconciling") {
              await resolveOutboxReconciliation(tx, command.id, {
                outcome: "succeeded", providerReference,
                evidence: { verified: true, contractVersion: NEO_REGISTRATION_COMMANDS, providerReference },
                actor: { actorType: "system", actorId: "neo-registration" }, note: "Verified WhatsApp acceptance receipt",
              });
            } else {
              await completeOutboxCommand(tx, command.id, { providerReference, response: { ...marker, accepted: true } });
            }
            return true;
          });
          if (settled) accepted += 1;
        }
        return { outcome: accepted ? "registration_acceptance_recorded" : "registration_status_ignored", accepted };
      },
      whatsapp_message: async (db, queued) => {
        const event = queued as Inbound;
        const route = currentRoute(event);
        if (!route) return { outcome: "registration_route_unavailable" };
        if (!event.writeEligible || Date.now() >= Date.parse(event.occurredAt) + CHAT_WINDOW_MS) {
          return { outcome: "registration_event_expired" };
        }
        const match = COMMAND.exec(event.payload.body ?? "");
        const programme = input.programmes.find((entry) => entry.routeId === route.routeId && entry.programmeKey === match?.[2]?.toLowerCase());
        const reply = async (delivery: Delivery, database = db) => {
          await enqueueDelivery(database, event, delivery);
          return { outcome: `registration_${delivery.kind}` };
        };
        if (!match) return await reply({ kind: event.payload.body === "unavailable" ? "unavailable" : "help", sourceId: event.id });
        if (!programme) return await reply({ kind: "unavailable", sourceId: event.id });
        const scope = { workspaceId: event.tenantId, instanceId: programme.instanceId };
        const operationKey = participantKey(input.secret, event, route);
        try {
          return await db.transaction(async (tx) => {
            const credentials = { ...scope, operationKey, secret: input.secret };
            const statusOnly = match[1]?.toLowerCase() === "status";
            const existing = await readChatRegistrationAccess(tx, credentials);
            const correction = !statusOnly && !existing?.formToken ? await readNeoWhatsAppCorrectionAccess(tx, credentials) : undefined;
            const registration = correction ?? existing ?? (match[1]?.toLowerCase() === "register"
              ? await createPublicNeoFormDraft(tx, { ...scope, pageKey: programme.pageKey, formKey: programme.formKey,
                token: programme.programmeToken, operationKey, secret: input.secret, whatsappOriginEventId: event.id })
              : undefined);
            if (!registration) return await reply({ kind: "unavailable", sourceId: event.id }, tx);
            if (registration.statusToken) await readNeoPublicRegistrationStatus(tx, { ...scope, submissionId: registration.submissionId, token: registration.statusToken });
            return await reply({ kind: "link", sourceId: event.id, instanceId: scope.instanceId, submissionId: registration.submissionId,
              statusOnly }, tx);
          });
        } catch (error) {
          if (!unavailableError(error)) throw error;
          return await reply({ kind: "unavailable", sourceId: event.id });
        }
      },
    },
    outbox: {
      whatsapp_send: async (db, queued) => {
        const command = queued as OutboxCommand<Delivery>;
        if (command.response) throw new AmbiguousProviderError("WhatsApp registration delivery requires reconciliation.", undefined, command.response);
        const skipped = { providerReference: `superseded:${command.id}`, response: { superseded: true } };
        const source = await findSource(db, command.payload.sourceId);
        if (!source || source.event.tenantId !== command.tenantId || command.idempotencyKey !== deliveryKey(command.payload)) return skipped;
        const route = currentRoute(source.event);
        const provider = route && input.providers.get(route.routeId);
        if (!route || !provider || provider.name !== command.provider) return skipped;
        const channelAddress = { businessAccountId: route.accountId, phoneNumberId: route.addressId, routeId: route.routeId };
        const now = Date.now();
        if (now >= Date.parse(source.event.occurredAt) + CHAT_WINDOW_MS) {
          const binding = {
            channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId },
            channelRoute: {
              routeId: route.routeId, accountId: route.accountId, addressId: route.addressId, tenantId: route.tenantId,
              provider: route.provider, domain: route.domain, environment: route.environment, enabled: true,
              channel: route.channel, turnContractVersion: route.turnContractVersion,
            },
            fromPhoneNumber: source.event.payload.fromPhoneNumber,
          };
          if (command.payload.kind !== "confirmation" || !await db.queryOne(
            `SELECT id FROM inbox_events WHERE tenant_id = $1 AND domain = $2 AND provider = $3 AND conversation_key = $4
             AND event_type = 'whatsapp_message' AND occurred_at > $5 AND occurred_at <= $6
             AND event_contract_version = $7 AND payload_json::jsonb @> $8::jsonb LIMIT 1`,
            [command.tenantId, command.domain, command.provider, source.event.conversationKey,
              new Date(now - CHAT_WINDOW_MS).toISOString(), new Date(now).toISOString(), NEO_REGISTRATION_EVENTS, JSON.stringify(binding)],
          )) return skipped;
        }
        let body = command.payload.kind === "help" ? HELP : UNAVAILABLE;
        let code: string | undefined;
        if (command.payload.kind === "link") {
          if (now >= Date.parse(command.createdAt) + LINK_MS) return skipped;
          const { instanceId, submissionId } = command.payload;
          const scope = { workspaceId: command.tenantId, instanceId, submissionId };
          code = `${command.id}.${handoffProof(input.secret, scope, command.id)}`;
          try {
            if (!await exchangeNeoWhatsAppRegistration(db, scope, code, input.secret, false)) return skipped;
            const url = new URL(`/register/${scope.workspaceId}/${instanceId}/draft/${submissionId}/whatsapp`, origin);
            url.searchParams.set("handoff", code);
            const instruction = command.payload.statusOnly ? "Check your registration status." : "Open your registration to continue or check its status.";
            body = `${instruction} This link expires in 10 minutes.\n${url.href}`;
          } catch (error) {
            if (!unavailableError(error)) throw error;
            return skipped;
          }
        } else if (command.payload.kind === "confirmation") {
          body = "We received your registration. Reply STATUS followed by the programme name to check it.";
        }
        const statusCallbackData = `neo-reg:${command.id}:${randomUUID()}`;
        const started = { registrationSendStarted: true, receiptDigest: receiptDigest(statusCallbackData) };
        const message: WhatsAppOutboundMessage = {
          messageType: "text", body, toPhoneNumber: source.event.payload.fromPhoneNumber, channelAddress,
          commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts,
            timeoutMs: 10_000, traceId: command.traceId, statusCallbackData },
        };
        let send = () => provider.sendMessage(message);
        try {
          if (provider.prepareMessageSend) send = await provider.prepareMessageSend(message);
        } catch (error) {
          if (error instanceof ProviderCertificationRequiredError) {
            throw new TransientProviderError("WhatsApp registration is waiting for provider certification.");
          }
          throw error;
        }
        await db.transaction(async tx => {
          await requireWhatsAppMessageAllowance(tx, command);
          const marked = await tx.execute(
            `UPDATE outbox_commands SET response_json = $1 WHERE id = $2 AND tenant_id = $3 AND status = 'processing'
             AND lease_owner = $4 AND attempts = $5 AND lease_expires_at > $6 AND response_json IS NULL`,
            [JSON.stringify(started), command.id, command.tenantId, command.leaseOwner, command.attempts, new Date().toISOString()],
          );
          if (Number(marked.changes) !== 1) throw new Error("WhatsApp registration send claim was lost.");
        });
        try {
          const delivery = await send();
          if (!/^[A-Za-z0-9._:=+-]{1,512}$/.test(delivery.providerMessageId)
            || (code && delivery.providerMessageId.includes(code.split(".")[1]!))) throw new Error("Invalid provider delivery receipt.");
          return { providerReference: delivery.providerMessageId, response: { ...started, accepted: true } };
        } catch (error) {
          if (error instanceof ProviderResponseError) {
            const status = error.status ?? 0;
            const providerError = error.response as { error?: { code?: unknown } } | null | undefined;
            // A gateway failure alone cannot tell us whether Meta accepted the message.
            const explicitServerRejection = status >= 500 && status < 600 && typeof providerError?.error?.code === "number";
            if (status === 429 || explicitServerRejection) {
              throw new TemporaryRegistrationRejection("WhatsApp registration was temporarily rejected.");
            } else if (status >= 400 && status < 500 && status !== 408) {
              throw new ProviderResponseError("WhatsApp registration was rejected.", { rejected: true }, status);
            }
          }
          throw new AmbiguousProviderError("WhatsApp registration delivery outcome is unknown.", undefined, started);
        }
      },
    },
  });
}
