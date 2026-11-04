import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { COMMERCE_CONVERSATION_PROVIDER_REGISTRATION } from "../src/commerce/commerce-conversation-provider";
import {
  createDomainCommand,
  defineDomainProviderRegistration,
  deliverDomainCommand,
  interpretDomainEvent,
  PlatformDomainProviderError,
} from "../src/shared/platform/domain-provider";

const calls: string[] = [];
const referenceProvider = defineDomainProviderRegistration({
  schemaVersion: "neo-domain-provider-registration-v1",
  domain: "reference",
  commandVersion: "reference-provider-commands-v1",
  eventVersion: "reference-provider-events-v1",
  commands: {
    simulate_operation: async (payload: { operationId: string }, state: "live" | "sandbox" | "test") => {
      calls.push(`${state}:${payload.operationId}`);
      return { accepted: true };
    },
  },
  events: {
    operation_simulated: (payload: { operationId: string }) => ({ operationId: payload.operationId, status: "simulated" as const }),
  },
});

test("arbitrary domains register typed provider commands and event interpretation", async () => {
  calls.length = 0;
  const command = createDomainCommand({
    tenantId: "tenant-a", domain: "reference", contractVersion: "reference-provider-commands-v1",
    command: "simulate_operation", idempotencyKey: "operation-1", traceId: "trace-1", payload: { operationId: "operation-1" },
  });
  assert.deepEqual(await deliverDomainCommand(referenceProvider, command, { providerState: "test", replay: false }), { accepted: true });
  assert.deepEqual(calls, ["test:operation-1"]);
  assert.deepEqual(interpretDomainEvent(referenceProvider, {
    version: "neo-domain-event-envelope-v1", tenantId: "tenant-a", domain: "reference",
    contractVersion: "reference-provider-events-v1", event: "operation_simulated", providerEventId: "event-1",
    traceId: "trace-1", payload: { operationId: "operation-1" },
  }), { operationId: "operation-1", status: "simulated" });
});

test("provider delivery is impossible in replay or disabled mode", async () => {
  calls.length = 0;
  const command = createDomainCommand({
    tenantId: "tenant-a", domain: "reference", contractVersion: "reference-provider-commands-v1",
    command: "simulate_operation", idempotencyKey: "operation-1", traceId: "trace-1", payload: { operationId: "operation-1" },
  });
  await assert.rejects(
    () => deliverDomainCommand(referenceProvider, command, { providerState: "test", replay: true }),
    (error: Error) => error instanceof PlatformDomainProviderError && error.code === "replay_forbidden",
  );
  await assert.rejects(
    () => deliverDomainCommand(referenceProvider, command, { providerState: "disabled", replay: false }),
    (error: Error) => error instanceof PlatformDomainProviderError && error.code === "provider_disabled",
  );
  assert.deepEqual(calls, []);
});

test("Core provider contracts contain no domain-specific provider meaning", async () => {
  assert.deepEqual(Object.keys(COMMERCE_CONVERSATION_PROVIDER_REGISTRATION.commands).sort(), [
    "logistics_book", "logistics_quote", "payment_initialize", "payment_refund", "payout_transfer", "whatsapp_send",
  ]);
  assert.deepEqual(Object.keys(COMMERCE_CONVERSATION_PROVIDER_REGISTRATION.events).sort(), [
    "logistics_callback", "payment_adjustment_callback", "payment_callback", "payout_callback", "whatsapp_message", "whatsapp_status",
  ]);
  const source = await readFile(new URL("../src/shared/platform/domain-provider.ts", import.meta.url), "utf8");
  for (const term of ["commerce", "whatsapp", "payment", "logistics", "payout", "operation"]) {
    assert.doesNotMatch(source, new RegExp(`\\b${term}\\b`, "i"));
  }
});
